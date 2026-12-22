import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { gzipSync } from 'node:zlib';
import test from 'node:test';
import { discoverLeyoBrands, hasPublishedContent, leyoFolderUrl, selectLeyoWorkbook } from './leyo-price-watch.mjs';
import { prepareRomanyImpact } from './romany-price-impact.mjs';

test('recognizes only the newest unambiguous Scania workbook at the folder root', () => {
  const file = path => ({ path, uncompressedSize: 100 });
  const latest = file('Scania_2026-12-12.xlsx');
  const candidates = [
    file('Scania_2026-12-10.xlsx'), latest, file('Last Minute Offer_2026-12-13.xlsx'),
    file('Other/Scania_2026-12-24.xlsx'), file('Scania_2026-02-30.xlsx'),
  ];
  assert.equal(selectLeyoWorkbook(candidates, 'Scania').entry, latest);
  assert.throws(() => selectLeyoWorkbook([...candidates,file('SCANIA_2026-12-12.xlsx')], 'Scania'), /LEYO_SCANNED_FILE_UNCLEAR/);
  assert.throws(() => selectLeyoWorkbook([file('Daf_2026-12-12.xlsx')], 'Scania'), /LEYO_SCANNED_FILE_UNCLEAR/);
  const truck = file('Volvo Truck_2026-12-12.xlsx');
  assert.equal(selectLeyoWorkbook([truck, file('Volvo_2026-12-13.xlsx')], 'Volvo Truck').entry, truck);
  assert.throws(() => selectLeyoWorkbook([file('Mann_2026-12-13.xlsx')], 'MAN Truck'), /LEYO_SCANNED_FILE_UNCLEAR/);
  const url = leyoFolderUrl('https://www.dropbox.com/scl/fo/folder/hash?rlkey=key&dl=0');
  assert.equal(url.searchParams.get('dl'), '1');
  assert.throws(() => leyoFolderUrl('https://example.test/scl/fo/folder/hash?rlkey=key'), /LEYO_FOLDER_URL_REQUIRED/);
});

test('keeps Leyo groups and similarly named passenger and truck lists in their own scope', () => {
  const file = (brand, uncompressedSize = 100) => ({ path: brand + '_2026-12-11.xlsx', uncompressedSize });
  const entries = ['Renault', 'Renault Truck', 'Hyundai&Kia', 'Last Minute Offer'].map(brand => file(brand));
  const vag = file('Vag', 30_000_000);
  entries.push(vag);
  assert.equal(selectLeyoWorkbook(entries, 'Renault').entry, entries[0]);
  assert.equal(selectLeyoWorkbook(entries, 'Renault Truck').entry, entries[1]);
  assert.equal(selectLeyoWorkbook(entries, 'Hyundai&Kia').entry, entries[2]);
  assert.equal(selectLeyoWorkbook(entries, 'VAG').entry, vag);
  assert.throws(() => selectLeyoWorkbook(entries, 'Kia'), /LEYO_SCANNED_FILE_UNCLEAR/);
});

test('discovers new brands in PriceLists and ignores root and SpecialOffer workbooks', () => {
  const file = path => ({ path, uncompressedSize: 100 });
  const current = file('PriceLists/Ford_2026-12-21.xlsx');
  const entries = [
    file('Ford_2026-12-24.xlsx'), current, file('PriceLists/Chery_2026-12-21.xlsx'),
    file('PriceLists/Geely_2026-12-21.xlsx'), file('PriceLists/Ford_2026-12-20.xlsx'),
    file('SpecialOffer/Ford_2026-12-26.xlsx'), file('PriceLists/nested/Toyota_2026-12-21.xlsx'),
  ];
  assert.deepEqual(discoverLeyoBrands(entries), ['Ford', 'Chery', 'Geely']);
  assert.equal(selectLeyoWorkbook(entries, 'Ford').entry, current);
  assert.throws(() => selectLeyoWorkbook([...entries, file('PriceLists/FORD_2026-12-21.xlsx')], 'Ford'),
    /LEYO_SCANNED_FILE_UNCLEAR/);
  assert.throws(() => selectLeyoWorkbook(entries, 'Toyota'), /LEYO_SCANNED_FILE_UNCLEAR/);
});

test('a newer workbook with identical published prices does not require a second upload', () => {
  const checksum = 'a'.repeat(64);
  const manifest = { kind: 'published', sourceDate: '2026-12-08', sourceSha256: checksum, rowCount: 18443 };
  const receipt = { sourceDate: '2026-12-10', candidateRows: 18443, requiresReview: false };
  assert.ok(hasPublishedContent(receipt, checksum, manifest));
  assert.equal(hasPublishedContent(receipt, 'b'.repeat(64), manifest), false);
  assert.equal(hasPublishedContent({ ...receipt, requiresReview: true }, checksum, manifest), false);
});

test('includes only affected manual codes in a published snapshot comparison', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'leyo-manual-impact-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const candidate = join(dir, 'candidate.csv');
  await writeFile(candidate, 'Product_Code,Buy_Price_EUR\nA,2.00\nB,1.00\nD,1.00\n');
  const baseline = gzipSync('A\tA\t100\nB\tB\t100\nC\tC\t100\n');
  const impact = await prepareRomanyImpact({
    slug: 'scania', expectedBaseline: 3, baselineKind: 'published', baseline: new Blob([baseline]).stream(),
    candidate, receipt: {candidateRows: 3}, directory: dir, signal: new AbortController().signal,
    manualCodes: new Set(['A','B','D']),
  });
  assert.equal(impact.summary.uncertain_manual_count, 2);
  assert.ok(impact.summary.manual_review_required);
  assert.equal(impact.summary.removed_count, 1);
});

test('a first list reports new products and marks overlapping manual prices', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'leyo-first-impact-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const candidate = join(dir, 'candidate.csv');
  await writeFile(candidate, 'Product_Code,Buy_Price_EUR\nA,2.00\nB,1.00\n');
  const { summary } = await prepareRomanyImpact({
    slug: 'mercedes-benz', expectedBaseline: 0, baselineKind: 'first',
    baseline: new Blob([gzipSync('')]).stream(), candidate, receipt: { candidateRows: 2 },
    directory: dir, signal: new AbortController().signal, manualCodes: new Set(['A']),
  });
  assert.equal(summary.added_count, 2);
  assert.equal(summary.removed_count, 0);
  assert.equal(summary.uncertain_manual_count, 1);
  assert.equal(summary.manual_review_required, true);
});
