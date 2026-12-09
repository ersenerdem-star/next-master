import assert from 'node:assert/strict';
import { createWriteStream } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { once } from 'node:events';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import archiver from 'archiver';
import { prepareLeyoWorkbook } from './leyo-price-workbook.mjs';

const spreadsheet = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';
const worksheetRels = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const text = (value, ref = '') => `<x:c ${ref} t="inlineStr"><x:is><x:t>${value}</x:t></x:is></x:c>`;
const money = value => `<x:c><x:v>${value}</x:v></x:c>`;
function worksheet(rows, currency = '€') {
  const fields = ['Brand Name', 'Part Number', `Price ${currency}`, 'PL ID'];
  const header = [text('Created: 08.12.2026 13:00'), fields.map(value => text(value)).join('')];
  const xml = [...header, ...rows].map((cells, ix) => `<x:row r="${ix + 1}">${cells}</x:row>`).join('');
  return `<x:worksheet xmlns:x="${spreadsheet}"><x:sheetData>${xml}</x:sheetData></x:worksheet>`;
}

async function workbook(file, sheets) {
  const archive = archiver('zip');
  const output = createWriteStream(file);
  const finished = once(output, 'close');
  archive.pipe(output);
  const entry = (name, xml) => archive.append(xml, { name });
  const metadata = [];
  const relationships = [];
  for (const [index, xml] of sheets.entries()) {
    const name = `sheet${index + 1}.xml`;
    entry(`xl/worksheets/${name}`, xml);
    metadata.push(`<x:sheet name="Prices ${index + 1}" r:id="s${index}"/>`);
    relationships.push(`<Relationship Id="s${index}" Target="/xl/worksheets/${name}" Type="${worksheetRels}/worksheet"/>`);
  }
  entry('xl/workbook.xml', `<x:workbook xmlns:x="${spreadsheet}" xmlns:r="${worksheetRels}"><x:sheets>${metadata.join('')}</x:sheets></x:workbook>`);
  entry('xl/_rels/workbook.xml.rels', `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${relationships.join('')}</Relationships>`);
  await archive.finalize();
  await finished;
}

test('reads namespaced inline cells across all Leyo sheets and withholds conflicting and missing prices', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'leyo-reader-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, 'scania.xlsx');
  const product = (code, price) => text('Scania') + text(code) + money(price);
  await workbook(file, [
    worksheet([product('01', '1.005'), product('02', '2'), product('03', '0'), text('Scania') + text('04') + text('ID', 'r="D6"')]),
    worksheet([product('02', '2.20'), product('05', '0.995')]),
  ]);
  const outputDirectory = join(dir, 'review');
  const read = await prepareLeyoWorkbook(file, { brand: 'Scania', sourceDate: '2026-12-08', outputDirectory });
  assert.equal(read.candidateRows, 2);
  assert.equal(read.conflictingCodes, 1);
  assert.equal(read.excludedRows, 2);
  assert.deepEqual(read.worksheets.map(x => x.name), ['Prices 1','Prices 2']);
  assert.equal(await readFile(join(outputDirectory, 'candidate.csv'), 'utf8'), 'Product_Code,Buy_Price_EUR\n01,1.01\n05,1.00\n');
});

test('rejects mismatched source dates, currency and brand', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'leyo-invalid-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, 'scania.xlsx');
  await workbook(file, [worksheet([text('Volvo') + text('01') + money('1')])]);
  const prepare = (sourceDate, folder) => prepareLeyoWorkbook(file, { brand: 'Scania', sourceDate, outputDirectory: join(dir, folder) });
  await assert.rejects(prepare('2026-12-09', 'date'), /LEYO_SOURCE_DATE_MISMATCH/);
  await assert.rejects(prepare('2026-12-08', 'brand'), /ROMANY_UNEXPECTED_BRAND/);
  await workbook(file, [worksheet([text('Scania') + text('01') + money('1')], '$')]);
  await assert.rejects(prepare('2026-12-08', 'currency'), /ROMANY_UNRECOGNIZED_HEADER/);
});
