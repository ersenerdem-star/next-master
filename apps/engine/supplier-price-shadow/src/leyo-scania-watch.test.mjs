import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { gzipSync } from 'node:zlib';
import test from 'node:test';
import { leyoFolderUrl, selectScaniaWorkbook } from './leyo-scania-watch.mjs';
import { prepareRomanyImpact } from './romany-price-impact.mjs';

test('recognizes only the newest unambiguous Scania workbook at the folder root', () => {
  const file = path => ({ path, uncompressedSize: 100 });
  const latest = file('Scania_2026-12-12.xlsx');
  const candidates = [
    file('Scania_2026-12-10.xlsx'), latest, file('Last Minute Offer_2026-12-13.xlsx'),
    file('Other/Scania_2026-12-24.xlsx'), file('Scania_2026-02-30.xlsx'),
  ];
  assert.equal(selectScaniaWorkbook(candidates).entry, latest);
  assert.throws(() => selectScaniaWorkbook([...candidates,file('SCANIA_2026-12-12.xlsx')]), /LEYO_SCANNED_FILE_UNCLEAR/);
  assert.throws(() => selectScaniaWorkbook([file('Daf_2026-12-12.xlsx')]), /LEYO_SCANNED_FILE_UNCLEAR/);
  const url = leyoFolderUrl('https://www.dropbox.com/scl/fo/folder/hash?rlkey=key&dl=0');
  assert.equal(url.searchParams.get('dl'), '1');
  assert.throws(() => leyoFolderUrl('https://example.test/scl/fo/folder/hash?rlkey=key'), /LEYO_FOLDER_URL_REQUIRED/);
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
