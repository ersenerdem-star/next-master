import { TextDecoder } from 'node:util';
import { posix as path } from 'node:path';
import { SaxesParser } from 'saxes';
import unzipper from 'unzipper';
import { prepareRomanyWorkbook } from './romany-price-workbook.mjs';

const spreadsheet = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';
const sheetRelations = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const packageRelations = 'http://schemas.openxmlformats.org/package/2006/relationships';
const profile = { headers: ['BRAND NAME', 'PART NUMBER', 'PRICE €', 'PL ID'], brand: 'BRAND NAME', code: 'PART NUMBER', price: 'PRICE €' };
const parser = () => new SaxesParser({ xmlns: true });
const fail = reason => { throw Error(`LEYO_${reason}`); };

async function readMetadata(entries, entryName, onTag) {
  const entry = entries.get(entryName);
  if (!entry || entry.uncompressedSize > 1024 * 1024) fail('WORKBOOK_METADATA_REQUIRED');
  const xml = parser();
  xml.on('doctype', () => fail('XML_DOCTYPE'));
  xml.on('opentag', onTag);
  xml.write((await entry.buffer()).toString('utf8')).close();
}

async function* readRows(entry, sourceDate) {
  const xml = parser();
  const decoder = new TextDecoder('utf-8', { fatal: true });
  const ready = [];
  let row;
  let cell;
  let capture = false;
  let previousRow = 0;
  let intro = false;
  xml.on('doctype', () => fail('XML_DOCTYPE'));
  xml.on('opentag', tag => {
    if (tag.uri !== spreadsheet) return;
    if (tag.local === 'row') {
      const number = Number(tag.attributes.r?.value ?? previousRow + 1);
      if (!Number.isSafeInteger(number) || number <= previousRow || number > 1048576) fail('INVALID_ROW_NUMBER');
      row = { number, values: [undefined] };
      previousRow = number;
    } else if (row && tag.local === 'c') {
      const ref = tag.attributes.r?.value;
      const type = tag.attributes.t?.value ?? 'n';
      if (!['inlineStr', 'n', 'str'].includes(type)) fail('UNSUPPORTED_CELL_TYPE');
      const explicit = ref && /^([A-D])(\d+)$/.exec(ref);
      const column = ref ? explicit?.[1].charCodeAt(0) - 64 : row.values.length;
      if (!Number.isInteger(column) || column < row.values.length || column > 4 ||
          (explicit && Number(explicit[2]) !== row.number)) fail('INVALID_COLUMN');
      cell = { column, value: '' };
    } else if (cell && tag.local === 'f') {
      fail('FORMULA_CELL');
    } else if (cell && ['v', 't'].includes(tag.local)) {
      capture = true;
    }
  });
  xml.on('text', text => {
    if (capture && cell) {
      cell.value += text;
      if (cell.value.length > 32767) fail('CELL_TOO_LONG');
    }
  });
  xml.on('closetag', tag => {
    if (tag.uri !== spreadsheet) return;
    if (['v', 't'].includes(tag.local)) capture = false;
    if (tag.local === 'c' && cell && row) {
      row.values[cell.column] = cell.value;
      cell = undefined;
    }
    if (tag.local === 'row' && row) {
      if (!intro) {
        const match = /^Created: (\d{2})\.(\d{2})\.(\d{4}) (?:[01]\d|2[0-3]):[0-5]\d$/.exec(row.values[1] ?? '');
        if (row.number !== 1 || row.values.slice(2).some(Boolean) || !match ||
            `${match[3]}-${match[2]}-${match[1]}` !== sourceDate) fail('SOURCE_DATE_MISMATCH');
        intro = true;
      } else {
        // Explicitly represent omitted cells without shifting later columns.
        row.values = Array.from(row.values);
        ready.push(row);
      }
      row = undefined;
    }
  });
  for await (const chunk of entry.stream()) {
    xml.write(decoder.decode(chunk, { stream: true }));
    yield* ready.splice(0);
  }
  xml.write(decoder.decode()).close();
  yield* ready;
  if (!intro) fail('MISSING_SOURCE_DATE');
}

async function* readLeyoSheets(input, sourceDate) {
  const archive = await unzipper.Open.file(input);
  const entries = new Map(archive.files.map(entry => [entry.path, entry]));
  if (entries.size !== archive.files.length) fail('DUPLICATE_ARCHIVE_ENTRY');
  const defined = new Map();
  const sheets = [];
  await readMetadata(entries, 'xl/_rels/workbook.xml.rels', tag => {
    if (tag.uri !== packageRelations || tag.local !== 'Relationship' ||
        tag.attributes.Type?.value !== sheetRelations + '/worksheet') return;
    const id = tag.attributes.Id?.value;
    const raw = tag.attributes.Target?.value ?? '';
    const target = raw.startsWith('/') ? raw.slice(1) : path.join('xl', raw);
    if (!id || tag.attributes.TargetMode || !/^xl\/worksheets\/sheet\d+\.xml$/.test(target) ||
        defined.has(id)) fail('INVALID_WORKSHEET_RELATIONSHIP');
    defined.set(id, target);
  });
  await readMetadata(entries, 'xl/workbook.xml', tag => {
    if (tag.uri !== spreadsheet || tag.local !== 'sheet') return;
    const id = Object.values(tag.attributes).find(a => a.uri === sheetRelations && a.local === 'id')?.value;
    const name = tag.attributes.name?.value;
    const entry = entries.get(defined.get(id));
    if (!name || !entry || sheets.some(sheet => sheet.name === name || sheet.entry === entry)) fail('INVALID_WORKSHEET');
    if (entry.uncompressedSize > 500_000_000) fail('WORKSHEET_SIZE');
    sheets.push({ name, entry });
  });
  if (!sheets.length) fail('EMPTY_WORKBOOK');
  for (const {name, entry} of sheets) {
    yield { name, [Symbol.asyncIterator]: () => readRows(entry, sourceDate) };
  }
}

export function prepareLeyoWorkbook(input, { brand, sourceDate, outputDirectory }) {
  const expected = brand.toUpperCase();
  return prepareRomanyWorkbook(input, {
    brand, sourceDate, outputDirectory, retainInspectionDatabase: false,
    profile: { ...profile, brandValues: [expected], allowedBrands: [expected] },
    workbookReader: () => readLeyoSheets(input, sourceDate),
  });
}
