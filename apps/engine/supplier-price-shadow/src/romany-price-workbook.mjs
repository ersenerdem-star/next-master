import { createWriteStream } from 'node:fs';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { once } from 'node:events';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { normalizeRomanyCode } from './romany-brand-code.mjs';
import { pathToFileURL } from 'node:url';
import { readSupplierPriceWorksheets } from './streaming-xlsx.mjs';

const bmwLeadingZeroCodes = new Map([
  ['1402720257', '01402720257'],
  ['7148905084', '07148905084'],
  ['7149626259', '07149626259'],
]);

function euroCents(value) {
  if (value === null || value === undefined || value === '') return null;
  const parts = String(value).trim().match(/^(\d+)(?:[.,](\d+))?(?:e([+-]?\d+))?$/i);
  if (!parts) throw Error('ROMANY_INVALID_PRICE');
  const [, whole, fraction = '', exponent = '0'] = parts;
  const shift = 2 + Number(exponent) - fraction.length;
  if (!Number.isSafeInteger(shift) || Math.abs(shift) > 400) throw Error('ROMANY_INVALID_PRICE');
  const digits = BigInt(whole + fraction);
  const place = 10n ** BigInt(Math.abs(shift));
  const cents = shift >= 0 ? digits * place : (digits + place / 2n) / place;
  if (cents > BigInt(Number.MAX_SAFE_INTEGER)) throw Error('ROMANY_PRICE_OUT_OF_RANGE');
  return Number(cents);
}

function csvCell(value) {
  const text = String(value ?? '');
  return /[",\r\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
}

async function writeCsv(file, header, rows) {
  const output = createWriteStream(file, { flags: 'wx', mode: 0o600 });
  const finished = once(output, 'finish');
  try {
    output.write(`${header.join(',')}\n`);
    for (const row of rows) {
      if (!output.write(`${Object.values(row).map(csvCell).join(',')}\n`)) await once(output, 'drain');
    }
    output.end();
    await finished;
  } catch (error) {
    output.destroy(error);
    await finished.catch(() => {});
    throw error;
  }
}

export async function prepareRomanyWorkbook(input, { brand, sourceDate, outputDirectory, retainInspectionDatabase = true, profile, workbookReader = readSupplierPriceWorksheets }) {
  if (!/^[A-Za-z0-9][A-Za-z0-9 &+-]*$/.test(brand ?? '')) throw Error('ROMANY_INVALID_BRAND');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(sourceDate ?? '') ||
      Number.isNaN(Date.parse(sourceDate)) || new Date(sourceDate).toISOString().slice(0, 10) !== sourceDate) {
    throw Error('ROMANY_INVALID_SOURCE_DATE');
  }
  await mkdir(outputDirectory, { mode: 0o700 });
  const scratch = retainInspectionDatabase ? null : await mkdtemp(join(tmpdir(), 'romany-prepare-'));
  let db;
  try {
    db = new DatabaseSync(join(scratch ?? outputDirectory, 'source.sqlite'));
    db.exec(`create table observations (
      code text, product_code text not null, cents integer, sheet text not null,
      source_row integer not null, excluded_reason text, moq integer); begin`);
    const insert = db.prepare('insert into observations values (?,?,?,?,?,?,?)');
    const restoreBmwCodes = profile?.restoreBmwLeadingZeroes === true && brand.toUpperCase() === 'BMW';
    const canonicalBmwCodes = restoreBmwCodes ? [...bmwLeadingZeroCodes.values()] : [];
    const canonicalBmwCodeList = canonicalBmwCodes.map(code => "'" + code + "'").join(',');
    const worksheets = [];
    let alternateMoq = false;
    let partialReview = false;
    for await (const worksheet of workbookReader(input)) {
      const result = { name: worksheet.name, rows: 0, excluded: 0 };
      worksheets.push(result);
      let columns;
      for await (const row of worksheet) {
        const values = row.values.slice(1);
        if (values.every(value => value == null || String(value).trim() === '')) continue;
        if (!columns) {
          const headers = values.map(value => String(value ?? '').trim().toUpperCase().replace(/\s+/g, ' ')).map(value => value === 'COD' ? 'CODE' : value);
          const layout = profile?.alternateLayout;
          if (layout && layout.headers.every((name, index) => headers[index] === name) &&
              headers.filter(Boolean).length === layout.headers.length) {
            alternateMoq ||= layout.moq !== undefined;
            partialReview ||= layout.partialReview === true;
            columns = { code: layout.code, price: layout.price, moq: layout.moq ?? -1, brand: layout.brand ?? -1,
              mapped: new Set(layout.headers.map((_, index) => index)) };
            continue;
          }
          const brandIndex = profile?.inferredBrandColumn;
          if (brandIndex !== undefined && profile.headers.every((name, index) => index === brandIndex
            ? !headers[index] || headers[index] === name
            : headers[index] === name)) headers[brandIndex] = 'BRAND';
          const optional = profile?.discoverColumns ? ['MOQ', 'BRAND', 'ORDER_CODE'] : [];
          const expected = profile?.headers ?? ['CODE', 'PRICE_EUR', ...optional.filter(header => headers.includes(header))];
          if (expected.some(header => headers.filter(value => value === header).length !== 1) ||
              headers.filter(Boolean).length !== expected.length) throw Error(`ROMANY_UNRECOGNIZED_HEADER:${worksheet.name}`);
          columns = { code: headers.indexOf(profile?.code ?? 'CODE'), price: headers.indexOf(profile?.price ?? 'PRICE_EUR'),
            moq: headers.indexOf(profile?.moq ?? (profile?.discoverColumns ? 'MOQ' : undefined)), brand: headers.indexOf(profile?.brand ?? 'BRAND'), mapped: new Set(expected.map(value => headers.indexOf(value))) };
          continue;
        }
        if (values.some((value, index) => !columns.mapped.has(index) &&
          value != null && String(value).trim() !== '')) {
          throw Error(`ROMANY_UNMAPPED_COLUMN:${worksheet.name}:${row.number}`);
        }
        if (profile?.brandValues) {
          const label = String(values[columns.brand] ?? '').trim().toUpperCase();
          if (!profile.allowedBrands.includes(label)) throw Error(`ROMANY_UNEXPECTED_BRAND:${worksheet.name}:${row.number}`);
          if (!profile.brandValues.includes(label)) continue;
        }
        if (profile?.discoverColumns && !profile.brandValues && columns.brand >= 0) {
          const key = value => String(value ?? '').toUpperCase().replace(/[^A-Z0-9]/g, '');
          if (key(values[columns.brand]) !== key(brand)) throw Error('ROMANY_FOLDER_BRAND_MISMATCH');
        }
        const rawCode = values[columns.code];
        if (!String(rawCode ?? '').trim()) {
          if (profile?.reportMissingCode) {
            result.rows += 1;
            result.excluded += 1;
            insert.run(null, '', null, worksheet.name, row.number, 'missing_product_code', null);
            continue;
          }
          if (profile?.skipBlankCode) continue;
        }
        if (typeof rawCode !== 'string' && !Number.isSafeInteger(rawCode)) {
          throw Error(`ROMANY_INVALID_CODE:${worksheet.name}:${row.number}`);
        }
        const productCode = String(rawCode).trim();
        const sourceCode = normalizeRomanyCode(productCode, brand);
        const code = restoreBmwCodes ? (bmwLeadingZeroCodes.get(sourceCode) ?? sourceCode) : sourceCode;
        if (!/[A-Z0-9]/.test(code) || /^[=+@-]/.test(productCode) || /[\r\n\t]/.test(productCode)) throw Error(`ROMANY_INVALID_CODE:${worksheet.name}:${row.number}`);
        let cents = null;
        let malformed = null;
        try {
          cents = euroCents(values[columns.price]);
        } catch (error) {
          if (!profile?.reviewMalformedRows) throw Error(`${error.message}:${worksheet.name}:${row.number}`);
          malformed = 'invalid_price';
        }
        const rawMoq = String(values[columns.moq] ?? '').trim();
        let moq = rawMoq ? Number(rawMoq) : null;
        if (moq !== null && (!/^\d+$/.test(rawMoq) || !Number.isSafeInteger(moq) || moq <= 0 || moq > 2147483647)) {
          if (!profile?.reviewMalformedRows) throw Error(`ROMANY_INVALID_MINIMUM_QUANTITY:${worksheet.name}:${row.number}`);
          malformed ??= 'invalid_minimum_quantity';
          moq = null;
        }
        const excluded = malformed ?? (cents === null ? 'missing_price' : cents === 0 ? 'zero_price' : null);
        result.rows += 1;
        result.excluded += Number(excluded !== null);
        insert.run(code, productCode, excluded ? null : cents, worksheet.name, row.number, excluded, moq);
      }
    }
    if (!worksheets.some(sheet => sheet.rows > 0)) throw Error('ROMANY_EMPTY_WORKBOOK');
    db.exec('create index observations_code on observations(code)');
    if (profile?.coalesce809) {
      // Prefer the existing base article. A variant without a priced base row is held for review.
      db.exec(`update observations as variant set
          excluded_reason = coalesce(variant.excluded_reason, case when not exists (
            select 1 from observations base where base.code=substr(variant.code,1,length(variant.code)-4)
              and instr(base.product_code, ':')=0 and base.cents is not null
          ) then 'missing_priced_base_code' end)
        where substr(variant.code,-4)=':809';
        update observations set code=substr(code,1,length(code)-4),
          cents=case when excluded_reason is not null then null else cents end
        where substr(code,-4)=':809';`);
    }
    db.exec(`commit;
      create table grouped as select code, count(*) occurrences, count(cents) priced_rows,
        case when count(*) filter(where excluded_reason in ('invalid_price','invalid_minimum_quantity')) > 0 then 0
          ${restoreBmwCodes ? `when code in (${canonicalBmwCodeList}) and count(*) > 1 and count(cents) < count(*) then 0` : ''}
          else count(distinct case when cents is not null then printf('%d:%s', cents, coalesce(moq, '')) end) end price_count,
        min(cents) cents, min(moq) filter(where cents is not null) moq
      from observations where code is not null group by code;
      create unique index grouped_code on grouped(code);`);
    const counts = db.prepare(`select count(*) codes, coalesce(sum(occurrences),0) sourceRows,
      coalesce(sum(occurrences-priced_rows),0) excludedRows,
      count(*) filter(where occurrences>1) duplicateCodes,
      count(*) filter(where price_count>1) conflictingCodes,
      count(*) filter(where price_count=1) candidateRows,
      count(*) filter(where price_count=0) excludedCodes from grouped`).get();
    await writeCsv(join(outputDirectory, 'duplicates.csv'), ['Code','Price_EUR','Sheet','Row','Diagnosis'], db.prepare(`
      select o.product_code, case when o.cents is null then '' else printf('%d.%02d',o.cents/100,o.cents%100) end,
        o.sheet,o.source_row,case
          ${restoreBmwCodes ? `when g.code in (${canonicalBmwCodeList}) and g.price_count<>1 then 'bmw_code_price_or_moq_conflict'` : ''}
          when g.price_count>1 then 'conflicting_prices' else 'repeat' end
      from observations o join grouped g using(code) where g.occurrences>1 order by o.code,o.rowid`).iterate());
    await writeCsv(join(outputDirectory, 'excluded.csv'), ['Code','Sheet','Row','Diagnosis'], db.prepare(`
      select product_code,sheet,source_row,excluded_reason from observations where excluded_reason is not null order by rowid`).iterate());
    // The verified intake binds the brand and source date once on the upload
    // session. Keeping them in the receipt also keeps large candidates compact.
    const hasMoq = Boolean(alternateMoq || profile?.moq || (profile?.discoverColumns && db.prepare('select 1 from observations where moq is not null limit 1').get()));
    await writeCsv(join(outputDirectory, 'candidate.csv'), ['Product_Code','Buy_Price_EUR', ...(hasMoq ? ['MOQ'] : [])], db.prepare(`
      select ${restoreBmwCodes ? `case when g.code in (${canonicalBmwCodeList}) then g.code else` : ''}
        (select o.product_code from observations o where o.code=g.code and o.cents is not null
        order by ${profile?.coalesce809 ? "instr(o.product_code, ':') <> 0, " : ''}o.rowid limit 1)${restoreBmwCodes ? ' end' : ''},
        printf('%d.%02d',g.cents/100,g.cents%100) as price ${hasMoq ? ', moq' : ''}
      from grouped g where price_count=1 order by code`).iterate());
    const missingCodes = db.prepare("select count(*) as rows from observations where excluded_reason='missing_product_code'").get().rows;
    counts.sourceRows += missingCodes;
    counts.excludedRows += missingCodes;
    const invalidRows = missingCodes + db.prepare("select count(*) as rows from observations where excluded_reason in ('invalid_price','invalid_minimum_quantity')").get().rows;
    const requiresReview = partialReview || invalidRows > 0 || counts.conflictingCodes > 0 || counts.excludedCodes > 0 || worksheets.some(sheet => sheet.rows === 0);
    return { brand, sourceDate, worksheets, ...counts, requiresReview, invalidRows,
      ...(partialReview ? { partialReview } : {}), ...(profile?.discoverColumns ? { hasMoq } : {}) };
  } finally {
    db?.close();
    if (scratch) await rm(scratch, { recursive: true, force: true });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const [input, brand, sourceDate, outputDirectory] = process.argv.slice(2);
  prepareRomanyWorkbook(input, { brand, sourceDate, outputDirectory })
    .then(result => console.log(JSON.stringify(result)))
    .catch(error => { console.error(error.message); process.exitCode = 1; });
}
