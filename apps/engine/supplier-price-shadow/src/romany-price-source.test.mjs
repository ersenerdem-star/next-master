import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import ExcelJS from 'exceljs';
import { normalizeRomanyCode } from './romany-brand-code.mjs';
import { prepareRomanyWorkbook } from './romany-price-workbook.mjs';
import { collectRomanySources, romanyExpandedStagingWatch, romanySourceConfig } from './romany-webdav.mjs';
import { parseNormalizedSupplierPriceRowsFromXlsx } from './streaming-xlsx.mjs';
import { selectRomanyFolderSources } from './romany-folder.mjs';
import { romanyBrandRecipes, romanyFolderProfiles, romanySourceArchive, watchedRomanyBrandRecipes } from './romany-brand-profiles.mjs';
import { romanyStagingReview } from './romany-staging-review.mjs';
import { createRomanyBaselineSync } from './romany-baseline-sync.mjs';
import { gzipSync, gunzipSync } from 'node:zlib';

test('new Materom layouts bind the verified code and EUR columns', async t => {
  const root = await mkdtemp(join(tmpdir(), 'romany-current-layouts-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const fixture = [
    ['mann', 'Mann', ['MANN-FILTER', 'CODE', 'PRICE_EUR'], ['BF 1018/1', 'BF10181', 3.124], 'BF10181,3.12'],
    ['elring', 'Elring', ['Elring Reference', 'Elring Reference', 'MOQ', 'PRICE_EUR'], ['000.162', '000162', 2, 3.126], '000.162,3.13,2'],
    ['filtron', 'Filtron', ['Part No', 'Part No', 'Filter type', 'MOQ', 'PRICE_EUR'], ['AD 785/1', 'AD7851', 'AIR DRYER', 4, 3.126], 'AD7851,3.13,4'],
    ['nissan', 'Nissan', ['Part', 'PRICE_EUR'], ['AY00AUJ50R', 3.126], 'AY00AUJ50R,3.13'],
  ];
  for (const [slug, brand, headers, values, expected] of fixture) {
    const profile = romanyFolderProfiles.get(slug) ?? romanyBrandRecipes.find(([key]) => slug === key)[4];
    const workbook = new ExcelJS.Workbook();
    workbook.addWorksheet('Sheet1').addRows([headers, values]);
    const input = join(root, slug + '.xlsx');
    const outputDirectory = join(root, slug);
    await workbook.xlsx.writeFile(input);
    const result = await prepareRomanyWorkbook(input, { brand, profile, sourceDate: '2026-12-21', outputDirectory });
    assert.equal(result.candidateRows, 1);
    assert.equal((await readFile(join(outputDirectory, 'candidate.csv'), 'utf8')).trimEnd().split('\n')[1], expected);
  }
});

test('December Romany layouts keep original codes, split brands, and require EUR', async t => {
  const root = await mkdtemp(join(tmpdir(), 'romany-december-layouts-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const collection = new URL('https://example.com/share/');
  const variants = [
    ['CORTECO_2026.xlsx', ['DGP', 'CODE', 'Description ', 'PRICE_EUR', 'MOQ'],
      [['82037032', '20037032B', 'Seal', 7.125, 2]], { Corteco: ['20037032B,7.13,2'] }],
    ['MAHLE_2026.xlsx', ['Catalog description', 'Catalog description', 'MOQ', 'PRICE_EUR'],
      [['AL 12', 'AL12', 2, 7.125]], { Mahle: ['AL 12,7.13,2'] }],
    ['NRF_2026.xlsx', ['Article Number', 'Articlegroup', 'PRICE_EUR'],
      [['00034', 'Radiator', 7.125]], { NRF: ['00034,7.13'] }],
    ['Schaeffler Luk Ina Fag Vitesco_2026.xlsx', ['TecDoc No.', 'TecDoc No.', 'BRAND', 'MOQ', 'PRICE_EUR'],
      [['11 10', '1110', 'LuK', 1, 7.125], ['21 20', '2120', 'INA', 2, 7.125],
        ['31 30', '3130', 'FAG', 3, 7.125], ['41 40', '4140', 'VITESCO', 4, 7.125],
        ['51 50', '5150', 'LuK', 1, 0]],
      { LUK: ['11 10,7.13,1'], INA: ['21 20,7.13,2'], FAG: ['31 30,7.13,3'], Vitesco: ['41 40,7.13,4'] }],
    ['BILSTEIN_2026.xlsx', ['CODE', 'NORMALIZED_CODE', 'DESCRIPTION', 'PRICE_EUR'],
      [['19-012', '19012', 'Shock absorber', 7.125]], { BILSTEIN: ['19-012,7.13'] }],
    ['DELPHI_2026.xlsx', ['Part Number', 'CODE', 'Minimum order quantity (qty)', 'PRICE_EUR'],
      [['A-001', 'A001', 2, 7.125]], { DELPHI: ['A-001,7.13,2'] }],
    ['HELLA_2026.xlsx', ['P/N long', 'CODE', 'MOQ', 'PRICE_EUR'],
      [['8DX 355 370-001', '8DX355370001', 2, 7.125]], { HELLA: ['8DX 355 370-001,7.13,2'] }],
    ['METZGER_2026.xlsx', ['TECDOC', 'Metzger', ' description EN', 'MOQ', 'PRICE_EUR'],
      [['A-005', 'A005', 'Joint', 2, 7.125]], { METZGER: ['A-005,7.13,2'] }],
    ['SPIDAN LOBRO_2026.xlsx', ['SPIDAN', 'LÖBRO', 'MOQ', 'PRICE_EUR'],
      [['111', '222', 2, 7.125], ['333', null, 1, 6]],
      { SPIDAN: ['111,7.13,2', '333,6.00,1'], LOBRO: ['222,7.13,2'] }],
  ];
  for (const [name, headers, rows, expected] of variants) {
    const sources = selectRomanyFolderSources(folderXml([[collection.pathname + encodeURIComponent(name),
      'Wed, 30 Dec 2026 11:00:00 GMT']]), collection, romanyBrandRecipes, true);
    assert.deepEqual(sources.map(source => source.brand).sort(), Object.keys(expected).sort());
    const input = join(root, name);
    const workbook = new ExcelJS.Workbook();
    const sheet = workbook.addWorksheet('Price list');
    sheet.addRows([headers, ...rows]);
    await workbook.xlsx.writeFile(input);
    for (const { slug, brand, profile } of sources) {
      const outputDirectory = join(root, slug);
      const receipt = await prepareRomanyWorkbook(input, { brand, profile, sourceDate: '2026-12-30', outputDirectory });
      assert.equal(receipt.candidateRows, expected[brand].length);
      const csv = await readFile(join(outputDirectory, 'candidate.csv'), 'utf8');
      assert.deepEqual(csv.trimEnd().split('\n').slice(1), expected[brand]);
    }
    sheet.getRow(1).values = headers.map(header => header === 'PRICE_EUR' ? 'PRICE_USD' : header);
    await workbook.xlsx.writeFile(input);
    const [{ brand, profile, slug }] = sources;
    await assert.rejects(prepareRomanyWorkbook(input, { brand, profile, sourceDate: '2026-12-30',
      outputDirectory: join(root, slug + '-wrong-currency') }), /ROMANY_UNRECOGNIZED_HEADER/);
  }
});

test('a shared workbook yields only the selected brand and preserves MOQ on the candidate', async t => {
  const root = await mkdtemp(join(tmpdir(), 'romany-brand-split-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const workbook = new ExcelJS.Workbook();
  const sheet = workbook.addWorksheet('Price list');
  sheet.addRows([['TecDoc No.','Brand','MOQ','PRICE_EUR'],['0003','LUK',2,7.125],['X','FAG',4,18],['0004','LUK',1,0]]);
  const source = join(root, 'source.xlsx');
  await workbook.xlsx.writeFile(source);
  const profile = {
    headers: ['TECDOC NO.', 'BRAND', 'MOQ', 'PRICE_EUR'],
    code: 'TECDOC NO.', moq: 'MOQ', brandValues: ['LUK'], allowedBrands: ['LUK', 'FAG'],
  };
  const outputDirectory = join(root, 'review');
  const result = await prepareRomanyWorkbook(source, { profile, brand: 'LUK', sourceDate: '2026-12-09', outputDirectory });
  assert.equal(result.candidateRows, 1);
  assert.equal(result.excludedRows, 1);
  assert.equal(await readFile(join(outputDirectory, 'candidate.csv'), 'utf8'), 'Product_Code,Buy_Price_EUR,MOQ\n0003,7.13,2\n');
  sheet.addRow(['UNKNOWN','DS',1,3]);
  await workbook.xlsx.writeFile(source);
  await assert.rejects(prepareRomanyWorkbook(source, { profile, brand: 'LUK', sourceDate: '2026-12-09', outputDirectory: join(root, 'wrong') }), /ROMANY_UNEXPECTED_BRAND/);
});

test('BMW format binds the catalog code, EUR price and minimum quantity', async t => {
  const root = await mkdtemp(join(tmpdir(), 'romany-bmw-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const workbook = new ExcelJS.Workbook();
  workbook.addWorksheet('Price list').addRows([
    ['CODE', 'ORDER_CODE', 'MOQ', 'PRICE_EUR'],
    ['000123', 'SUPPLIER123', 3, 8.25],
    ['000124', 'SUPPLIER124', 0, 1.35],
    ['000124', 'SUPPLIER124', 1, 1.35],
    ['000125', 'SUPPLIER125', 1, 'not a price'],
  ]);
  const source = join(root, 'source.xlsx');
  await workbook.xlsx.writeFile(source);
  const outputDirectory = join(root, 'review');
  const result = await prepareRomanyWorkbook(source, { brand: 'BMW', sourceDate: '2026-12-14',
    outputDirectory, profile: { discoverColumns: true, reviewMalformedRows: true } });
  assert.equal(result.candidateRows, 1);
  assert.equal(result.invalidRows, 2);
  assert.equal(result.requiresReview, true);
  assert.equal(await readFile(join(outputDirectory, 'candidate.csv'), 'utf8'), 'Product_Code,Buy_Price_EUR,MOQ\n000123,8.25,3\n');
  assert.match(await readFile(join(outputDirectory, 'excluded.csv'), 'utf8'), /000124,Price list,3,invalid_minimum_quantity/);
});

test('Romany BMW restores only the three confirmed zeroes and holds conflicting offers', async t => {
  const root = await mkdtemp(join(tmpdir(), 'romany-bmw-zeroes-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const collection = new URL('https://supplier.example/prices/');
  const [bmw, mini] = selectRomanyFolderSources(folderXml([
    [collection.pathname + 'BMW_2027.xlsx', fileDate],
    [collection.pathname + 'MINI_2027.xlsx', fileDate],
  ]), collection, [], true);
  assert.equal(romanySourceArchive(bmw.slug, bmw.profile), 'folder-bmw-leading-zero-codes');
  const workbook = new ExcelJS.Workbook();
  const sheet = workbook.addWorksheet('Price list');
  sheet.addRows([
    ['CODE', 'MOQ', 'PRICE_EUR'],
    [1402720257, 1, 38.22],
    ['7148905084', 10, 3.31], ['07148905084', 10, 3.31],
    ['7149626259', 5, 3.30], ['07149626259', 5, 3.30],
    ['000123', 2, 6.10], ['9876543210', 1, 8.00],
  ]);
  const source = join(root, 'source.xlsx');
  await workbook.xlsx.writeFile(source);
  const prepare = async (brand, profile, folder) => prepareRomanyWorkbook(source, {
    brand, profile, sourceDate: '2026-12-24', outputDirectory: join(root, folder),
  });
  const accepted = await prepare(bmw.brand, bmw.profile, 'accepted');
  assert.equal(accepted.requiresReview, false);
  assert.equal(accepted.duplicateCodes, 2);
  assert.equal(await readFile(join(root, 'accepted', 'candidate.csv'), 'utf8'),
    'Product_Code,Buy_Price_EUR,MOQ\n000123,6.10,2\n01402720257,38.22,1\n07148905084,3.31,10\n07149626259,3.30,5\n9876543210,8.00,1\n');
  await prepare(mini.brand, mini.profile, 'mini');
  assert.match(await readFile(join(root, 'mini', 'candidate.csv'), 'utf8'), /\n1402720257,38\.22,1\n/);
  await prepare('BMW', {discoverColumns: true}, 'other-source');
  assert.match(await readFile(join(root, 'other-source', 'candidate.csv'), 'utf8'), /\n1402720257,38\.22,1\n/);

  sheet.addRows([
    ['01402720257', 1, 39.00],
    ['07148905084', 11, 3.31],
    ['07149626259', 5, 0],
  ]);
  await workbook.xlsx.writeFile(source);
  const held = await prepare(bmw.brand, bmw.profile, 'held');
  assert.equal(held.requiresReview, true);
  assert.equal(held.candidateRows, 2);
  assert.equal(held.conflictingCodes, 2);
  assert.equal(held.excludedCodes, 1);
  assert.doesNotMatch(await readFile(join(root, 'held', 'candidate.csv'), 'utf8'), /01402720257|07148905084|07149626259/);
  assert.match(await readFile(join(root, 'held', 'duplicates.csv'), 'utf8'), /7148905084,3\.31,Price list,3,bmw_code_price_or_moq_conflict/);
});

test('Sachs comparison preserves variant identifiers and leading zeroes', () => {
  assert.equal(normalizeRomanyCode('00.1878 010329:809', 'sachs'), '001878010329:809');
  assert.notEqual(normalizeRomanyCode('1878010329', 'Sachs'), normalizeRomanyCode('1878010329:809', 'Sachs'));
});

test('Romany Sachs uses the base code only when its priced variant agrees', async t => {
  const root = await mkdtemp(join(tmpdir(), 'romany-sachs-base-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const [, brand, , , profile] = romanyBrandRecipes.find(([slug]) => slug === 'sachs');
  const workbook = new ExcelJS.Workbook();
  workbook.addWorksheet('Price list').addRows([
    ['CODE', 'PRICE_EUR', 'BRAND'],
    ['001:809', 8.25, 'SACHS'], ['001', 8.25, 'SACHS'],
    ['002:809', 9, 'SACHS'], ['002', 10, 'SACHS'],
    ['003:809', 11, 'SACHS'],
    ['004:810', 12, 'SACHS'], ['001:809', 20, 'LEMFORDER'],
  ]);
  const file = join(root, 'source.xlsx');
  await workbook.xlsx.writeFile(file);
  const outputDirectory = join(root, 'review');
  const result = await prepareRomanyWorkbook(file, { brand, sourceDate: '2026-12-15', outputDirectory, profile });
  assert.equal(result.conflictingCodes, 1);
  assert.equal(result.excludedCodes, 1);
  assert.equal(await readFile(join(outputDirectory, 'candidate.csv'), 'utf8'), 'Product_Code,Buy_Price_EUR\n001,8.25\n004:810,12.00\n');
  assert.match(await readFile(join(outputDirectory, 'excluded.csv'), 'utf8'), /003:809,Price list,6,missing_priced_base_code/);
});

test('OSRAM and NEOLUX bind the verified unlabelled brand column and retain the short catalog code', async t => {
  const root = await mkdtemp(join(tmpdir(), 'romany-lighting-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const collection = new URL('https://supplier.example/prices/');
  const sources = selectRomanyFolderSources(folderXml([[collection.pathname + 'OSRAM%20-%20NEOLUX_2026.xlsx', fileDate]]),
    collection, [], true);
  const source = sources.find(({ brand }) => brand === 'OSRAM');
  const workbook = new ExcelJS.Workbook();
  workbook.addWorksheet('Price list').addRows([
    ['EAN', 'Short Code', 'Minimum Order Quantity', null, 'PRICE_EUR'],
    ['400831', '0001', 2, 'OSRAM', 8.25],
    ['400832', '0002', 3, 'NEOLUX', 9.25],
    ['400833', null, 2, 'OSRAM', 1.25],
  ]);
  const file = join(root, 'source.xlsx');
  await workbook.xlsx.writeFile(file);
  const outputDirectory = join(root, 'review');
  const result = await prepareRomanyWorkbook(file, { brand: source.brand, sourceDate: '2026-12-10', outputDirectory, profile: source.profile });
  assert.equal(result.invalidRows, 1);
  assert.equal(result.requiresReview, true);
  assert.equal(await readFile(join(outputDirectory, 'candidate.csv'), 'utf8'), 'Product_Code,Buy_Price_EUR,MOQ\n0001,8.25,2\n');
  assert.match(await readFile(join(outputDirectory, 'excluded.csv'), 'utf8'), /,4,missing_product_code/);
});

test('confirmed Romany EUR layouts keep Elring dots and separate NGK from NTK', async t => {
  const root = await mkdtemp(join(tmpdir(), 'romany-eur-layouts-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const collection = new URL('https://supplier.example/prices/');
  const sources = selectRomanyFolderSources(folderXml([
    [collection.pathname + 'ELRING_2026.xlsx', fileDate],
    [collection.pathname + 'NGK%20-%20NTK_2026.xlsx', fileDate],
  ]), collection, [], true);
  for (const [name, rows, candidate] of [
    ['ELRING', [['Elring Reference', 'COD', 'Packing Unit', 'Net Price'], ['000.162', '000162', 5, 2.50]],
      'Product_Code,Buy_Price_EUR\n000.162,2.50\n'],
    ['NTK', [['Brand\nSplit', 'Product', 'Stock', 'Net Price', 'MOQ'], ['NGK', 'Spark Plug', '0005', 4, 2],
      ['NTK', 'O2 Sensor', '0007', 18, 1]], 'Product_Code,Buy_Price_EUR,MOQ\n0007,18.00,1\n'],
  ]) {
    const workbook = new ExcelJS.Workbook();
    workbook.addWorksheet('Price list').addRows(rows);
    const file = join(root, name + '.xlsx');
    await workbook.xlsx.writeFile(file);
    const outputDirectory = join(root, name);
    const source = sources.find(({ brand }) => brand === name);
    await prepareRomanyWorkbook(file, { brand: name, sourceDate: '2026-12-15', outputDirectory, profile: source.profile });
    assert.equal(await readFile(join(outputDirectory, 'candidate.csv'), 'utf8'), candidate);
  }
});

test('all sheets are scanned and competing prices retain both source locations', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'romany-workbook-test-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const workbook = new ExcelJS.Workbook();
  workbook.addWorksheet('First').addRows([['CODE','PRICE_EUR'], ['01',1.005], ['02',2], ['03',0]]);
  workbook.addWorksheet('Second').addRows([['COD','PRICE_EUR'], ['01',1.01], ['02',2.25], ['04',null], ['05',4.125]]);
  const source = join(directory, 'source.xlsx');
  await workbook.xlsx.writeFile(source);
  const outputDirectory = join(directory, 'result');
  const receipt = await prepareRomanyWorkbook(source, { brand: 'VAG', sourceDate: '2026-12-02', outputDirectory });
  assert.equal(receipt.sourceRows, 7);
  assert.equal(receipt.duplicateCodes, 2);
  assert.equal(receipt.conflictingCodes, 1);
  assert.equal(receipt.excludedRows, 2);
  assert.equal(receipt.candidateRows, 2);
  assert.equal(receipt.requiresReview, true);
  assert.equal(receipt.sourceDate,'2026-12-02');
  assert.match(await readFile(join(outputDirectory,'candidate.csv'),'utf8'), /01,1\.01\n05,4\.13/);
  assert.match(await readFile(join(outputDirectory,'duplicates.csv'),'utf8'), /02,2\.00,First,3,conflicting_prices\n02,2\.25,Second,3,conflicting_prices/);
});

test('a second worksheet with the wrong currency blocks candidate creation', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'romany-currency-test-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const workbook = new ExcelJS.Workbook();
  workbook.addWorksheet('First').addRows([['CODE','PRICE_EUR'], ['01',1]]);
  workbook.addWorksheet('Second').addRows([['CODE','PRICE_USD'], ['02',2]]);
  const source = join(directory, 'source.xlsx');
  await workbook.xlsx.writeFile(source);
  await assert.rejects(prepareRomanyWorkbook(source, { brand: 'VAG', sourceDate: '2026-12-02', outputDirectory: join(directory,'result') }), /ROMANY_UNRECOGNIZED_HEADER:Second/);
  await assert.rejects(readFile(join(directory,'result','candidate.csv')), {code:'ENOENT'});
});

test('the standard supplier parser still reads only its selected worksheet', async () => {
  const workbook = new ExcelJS.Workbook();
  workbook.addWorksheet('One').addRows([['Product_Code','Buy_Price_EUR'], ['A1',1]]);
  workbook.addWorksheet('Two').addRows([['Product_Code','Buy_Price_EUR'], ['B1',2]]);
  const file = await workbook.xlsx.writeBuffer();
  const selected = [];
  for await (const row of parseNormalizedSupplierPriceRowsFromXlsx(file, {worksheetName:'Two'})) {
    selected.push([row.product_code,row.currency,row.buy_price]);
  }
  assert.deepEqual(selected, [['B1','EUR',2]]);
});

test('WebDAV refuses HTTP and keeps the reviewed snapshot on incomplete downloads', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'romany-webdav-test-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const env = { ROMANY_WEBDAV_URL:'https://supplier.example/remote.php/dav/files/reader/Share%20Folder/', ROMANY_WEBDAV_USERNAME:'reader', ROMANY_WEBDAV_PASSWORD:'password', ROMANY_SOURCE_DIRECTORY:directory };
  assert.throws(() => romanySourceConfig({...env, ROMANY_WEBDAV_URL:env.ROMANY_WEBDAV_URL.replace('https:', 'http:')}), /ROMANY_HTTPS_WEBDAV_REQUIRED/);
  const config = romanySourceConfig(env);
  let preparations = 0;
  const prepare = async (file, {brand,sourceDate}) => {
    assert.equal(await readFile(file,'utf8'), 'example');
    assert.equal(sourceDate,'2026-12-02');
    preparations += 1;
    return {brand,sourceDate};
  };
  const fetchFile = (etag, length, contents = 'example') => async (url, options) => {
    assert.equal(url.origin, 'https://supplier.example');
    assert.equal(options.redirect, 'error');
    return new Response(contents, {headers:{etag, 'content-length':length, 'last-modified':'Wed, 02 Dec 2026 09:38:00 GMT'}});
  };
  assert.ok((await collectRomanySources(config,{prepare,fetchFile:fetchFile('"version-1"','7')})).every(row=>row.status==='prepared_for_review'));
  assert.ok((await collectRomanySources(config,{prepare,fetchFile:fetchFile('"version-2"','7')})).every(row=>row.status==='unchanged'));
  const pointer = await readFile(join(directory,'vag','latest.json'),'utf8');
  assert.ok((await collectRomanySources(config,{prepare,fetchFile:fetchFile('"version-3"','7','partial'.slice(0,3))})).every(row=>row.error==='ROMANY_DOWNLOAD_INCOMPLETE'));
  assert.equal(await readFile(join(directory,'vag','latest.json'),'utf8'),pointer);
  assert.equal(preparations,3);
});

test('the HTTP exception accepts only the approved Materom folder and app password', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'romany-http-test-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const url = 'http://109.96.101.208:8080/remote.php/dav/files/reader/Share%20Folder/';
  const settings = {
    ROMANY_WEBDAV_URL: url, ROMANY_ALLOW_MATEROM_HTTP: '1', ROMANY_SOURCE_DIRECTORY: directory,
    ROMANY_WEBDAV_USERNAME: 'reader', ROMANY_WEBDAV_APP_PASSWORD: 'test-only-app-secret',
  };
  assert.throws(() => romanySourceConfig({ ...settings, ROMANY_ALLOW_MATEROM_HTTP: '0' }), /ROMANY_HTTPS_WEBDAV_REQUIRED/);
  assert.throws(() => romanySourceConfig({ ...settings, ROMANY_WEBDAV_URL: url.replace(':8080', ':8081') }), /ROMANY_HTTPS_WEBDAV_REQUIRED/);
  assert.throws(() => romanySourceConfig({ ...settings, ROMANY_WEBDAV_USERNAME: 'other' }), /ROMANY_HTTPS_WEBDAV_REQUIRED/);
  assert.throws(() => romanySourceConfig({ ...settings, ROMANY_WEBDAV_URL: url.replace('Share%20Folder', 'other') }), /ROMANY_HTTPS_WEBDAV_REQUIRED/);
  assert.throws(() => romanySourceConfig({ ...settings, ROMANY_WEBDAV_APP_PASSWORD: '', ROMANY_WEBDAV_PASSWORD: 'main-password' }), /ROMANY_WEBDAV_CREDENTIALS_REQUIRED/);
  const requests = [];
  const results = await collectRomanySources(romanySourceConfig(settings), {
    fetchFile: async (target, options) => {
      requests.push(target.href);
      assert.equal(options.redirect, 'error');
      return new Response(null, { status: 302, headers: { location: 'http://other.example/' } });
    },
  });
  assert.equal(requests.length, 3);
  assert.ok(requests.every(request => request.startsWith(url)));
  assert.ok(results.every(result => result.error === 'ROMANY_DOWNLOAD_HTTP_302'));
});

const folderXml = files => `<d:multistatus xmlns:d="DAV:">${files.map(([href, modified]) =>
  `<d:response><d:href>${href}</d:href><d:propstat><d:prop><d:getlastmodified>${modified}</d:getlastmodified></d:prop></d:propstat></d:response>`).join('')}</d:multistatus>`;
const fileDate = 'Wed, 02 Dec 2026 09:38:00 GMT';
const updateDate = 'Thu, 03 Dec 2026 09:38:00 GMT';

test('folder discovery selects current approved files and applies each shared workbook profile', () => {
  const collection = new URL('https://supplier.example/remote.php/dav/files/reader/Share%20Folder/');
  const path = collection.pathname;
  const xml = folderXml([
    [path + 'BOSCH_2026.xlsx', fileDate], [path + 'Bosch_2027.xlsx', updateDate],
    [path + 'BOSCH_2027_PROMO.xlsx', updateDate], [path + 'other/BOSCH_2028.xlsx', updateDate],
    ['https://other.example' + path + 'BOSCH_2028.xlsx', updateDate], [path + 'GATES_2026.xlsx', updateDate],
    [path + 'FEBI%20BLUEPRINT_2026.xlsx', fileDate],
  ]);
  const sources = selectRomanyFolderSources(xml, collection, watchedRomanyBrandRecipes);
  assert.equal(watchedRomanyBrandRecipes.length, 20);
  assert.deepEqual(sources.map(({ slug, name }) => [slug, name]), [
    ['bosch', 'Bosch_2027.xlsx'], ['febi', 'FEBI BLUEPRINT_2026.xlsx'], ['blue-print', 'FEBI BLUEPRINT_2026.xlsx'],
  ]);
  assert.deepEqual(sources[2].profile.brandValues, ['BLUE PRINT', 'BLUE PRINT CAR']);
});

test('folder-wide discovery follows BMW and new brands without including offers or duplicate OE sources', () => {
  const collection = new URL('https://supplier.example/remote.php/dav/files/reader/Share%20Folder/');
  const files = [
    ['BMW_2026.xlsx', fileDate], ['BMW_2027.xlsx', updateDate],
    ['New%20Brand_2026.xlsx', updateDate], ['BMW_2027_PROMO.xlsx', updateDate],
    ['RENAULT%20OE_lead%20time%203%20weeks_2026.xlsx', updateDate],
    ['VW%20VAG%20Audi%203%20Weeks_2026.xlsx', updateDate], ['Mercedes%20Benz-3%20weeks_2026.xlsx', updateDate],
  ];
  const found = selectRomanyFolderSources(folderXml(files.map(([name, date]) => [collection.pathname + name, date])),
    collection, watchedRomanyBrandRecipes, true);
  assert.deepEqual(found.map(({ slug, name }) => [slug, name]), [
    ['folder-bmw', 'BMW_2027.xlsx'], ['folder-new-brand', 'New Brand_2026.xlsx'],
    ['folder-renault', 'RENAULT OE_lead time 3 weeks_2026.xlsx'],
  ]);
});

test('Materom shared workbooks create candidates under each listed brand', () => {
  const collection = new URL('https://supplier.example/remote.php/dav/files/reader/Share%20Folder/');
  const xml = folderXml([[collection.pathname + 'SNR%20NTN_2026.xlsx', fileDate]]);
  const found = selectRomanyFolderSources(xml, collection, watchedRomanyBrandRecipes, true);
  assert.deepEqual(found.map(({ slug, profile }) => [slug, profile.brandValues]), [
    ['folder-snr', ['SNR']], ['folder-ntn', ['NTN']],
  ]);
});

test('expanded staging watch gives new versions to review and does not recreate identical content', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'romany-watch-test-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const env = { ROMANY_STAGING_REVIEW_ENABLED: '1', SUPABASE_URL: 'https://kaxsqafdevabkxofwdod.supabase.co',
    ROMANY_CONFIRMED_FULL_LIST_SHA256: 'f'.repeat(64) };
  const collection = new URL('https://supplier.example/remote.php/dav/files/reader/Share%20Folder/');
  const config = { directory, collection, authorization: 'test', sourceCalendar: new Intl.DateTimeFormat('en-CA') };
  const signal = new AbortController().signal;
  let fileName = 'BOSCH_2026.xlsx';
  let contents = 'first';
  let modified = fileDate;
  let preparations = 0;
  let reviews = 0;
  let previousEtag;
  let downloads = 0;
  const run = romanyExpandedStagingWatch(config, env, {
    fetchSource: async (url, options) => {
      if (options.method === 'PROPFIND') {
        assert.equal(options.headers.depth, '1');
        return new Response(folderXml([[collection.pathname + fileName, modified]]), { status: 207 });
      }
      previousEtag = options.headers['if-none-match'];
      downloads += 1;
      assert.equal(url.href, collection.href + fileName);
      return new Response(contents, { headers: { 'last-modified': modified, etag: '"test"' } });
    },
    prepare: async (_file, { brand }) => {
      preparations += 1;
      return { brand, candidateRows: 5 };
    },
    reviewFactory: (settings, _fetch, options) => {
      assert.equal(settings.ROMANY_CONFIRMED_FULL_LIST_SHA256, '');
      assert.equal(settings.ROMANY_LIVE_BASELINE_ENABLED, '1');
      assert.equal(options.reviewTargets.size, 1);
      return async batchDirectory => {
        const root = join(batchDirectory, 'bosch');
        const latest = JSON.parse(await readFile(join(root, 'latest.json'), 'utf8'));
        await writeFile(join(root, latest.sha256, 'staging-review.json'),
          JSON.stringify({ status: 'queued', releaseId: 'reviewed', published: false }));
        reviews += 1;
      };
    },
  });
  assert.equal(romanyExpandedStagingWatch(config, { ...env, NM_PRODUCTION_TARGET: '1' }), null);
  assert.equal((await run(signal))[0].status, 'prepared_for_review');
  assert.equal((await run(signal))[0].status, 'unchanged');
  assert.equal(downloads, 1);
  fileName = 'BOSCH_2027.xlsx';
  modified = updateDate;
  contents = 'second';
  assert.equal((await run(signal))[0].status, 'prepared_for_review');
  assert.equal(previousEtag, undefined);
  modified = fileDate;
  assert.equal((await run(signal))[0].status, 'newer_candidate_retained');
  assert.equal(preparations, 2);
  assert.equal(reviews, 2);
});

test('the BMW nightly review uses the rebuilt candidate and retains the BMW baseline scope', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'romany-bmw-nightly-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const batch = join(directory, 'brand-review-batch');
  const oldArchive = join(batch, 'folder-bmw');
  await mkdir(oldArchive, { recursive: true });
  await writeFile(join(oldArchive, 'latest.json'), JSON.stringify({ etag: '"before-zero-rule"', sha256: 'a'.repeat(64) }));
  const workbook = new ExcelJS.Workbook();
  workbook.addWorksheet('Prices').addRows([['CODE', 'PRICE_EUR', 'MOQ'], [7148905084, 3.31, 10]]);
  const bytes = await workbook.xlsx.writeBuffer();
  const collection = new URL('https://supplier.example/prices/');
  const config = { directory, collection, authorization: 'test', sourceCalendar: new Intl.DateTimeFormat('en-CA') };
  const env = { ROMANY_STAGING_REVIEW_ENABLED: '1', SUPABASE_URL: 'https://kaxsqafdevabkxofwdod.supabase.co', SUPABASE_SERVICE_ROLE_KEY: 'test' };
  let checked = false;
  const run = romanyExpandedStagingWatch(config, env, {
    fetchSource: async (url, options) => {
      if (options.method === 'PROPFIND') {
        return new Response(folderXml([[collection.pathname + 'BMW_2026.xlsx', fileDate]]), { status: 207 });
      }
      if (String(url).endsWith('/rpc/ensure_romany_folder_staging_brand')) {
        assert.deepEqual(JSON.parse(options.body), { input_name: 'BMW' });
        return Response.json({ id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' });
      }
      assert.equal(url.href, collection.href + 'BMW_2026.xlsx');
      assert.equal(options.headers['if-none-match'], undefined);
      return new Response(bytes, { headers: { 'last-modified': fileDate, etag: '"after-zero-rule"' } });
    },
    reviewFactory: (_env, _fetch, { reviewTargets }) => async reviewDir => {
      const target = reviewTargets.get('folder-bmw');
      assert.equal(target.archive, 'folder-bmw-leading-zero-codes');
      assert.equal(target.baseline, undefined);
      const root = join(reviewDir, target.archive);
      const latest = JSON.parse(await readFile(join(root, 'latest.json'), 'utf8'));
      assert.equal(await readFile(join(root, latest.sha256, 'review', 'candidate.csv'), 'utf8'),
        'Product_Code,Buy_Price_EUR,MOQ\n07148905084,3.31,10\n');
      await writeFile(join(root, latest.sha256, 'staging-review.json'),
        JSON.stringify({ status: 'queued', releaseId: 'reviewed', published: false }));
      checked = true;
    },
  });
  assert.equal((await run(new AbortController().signal))[0].status, 'prepared_for_review');
  assert.equal(checked, true);
});

test('staging review reuses validated sources and holds incomplete candidates without calling intake', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'romany-staging-review-test-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const known = '5a36b6b7395554f7e8b88b5c96605e35a792962e2aef743a56c25d88c839ee29';
  const other = 'd'.repeat(64);
  for (const [slug, brand, checksum] of [['nissens', 'Nissens', known], ['vag', 'VAG', other]]) {
    const root = join(directory, slug);
    await mkdir(join(root, checksum), { recursive: true });
    await writeFile(join(root, 'latest.json'), JSON.stringify({ sha256: checksum }));
    await writeFile(join(root, checksum, 'receipt.json'), JSON.stringify({ brand, sha256: checksum, requiresReview: true }));
  }
  const env = { ROMANY_STAGING_REVIEW_ENABLED: '1', ROMANY_AUTOMATIC_IMPACT_ENABLED: '0', SUPABASE_URL: 'https://kaxsqafdevabkxofwdod.supabase.co', SUPABASE_SERVICE_ROLE_KEY: 'test-key' };
  assert.throws(() => romanyStagingReview({ ...env, SUPPLIER_PRICE_TARGET_ENVIRONMENT: 'production' }), /ROMANY_REVIEW_STAGING_TARGET_REQUIRED/);
  let requests = 0;
  const run = romanyStagingReview(env, async () => { requests += 1; throw Error('unexpected request'); });
  await run(directory, new AbortController().signal);
  await run(directory, new AbortController().signal);
  assert.equal(requests, 0);
  assert.deepEqual(JSON.parse(await readFile(join(directory, 'nissens', known, 'staging-review.json'), 'utf8')), {
    status: 'already_reviewed_in_staging', releaseId: '39fe2b58-f6b5-473e-9664-9d3ff8403fbc', published: false,
  });
  assert.deepEqual(JSON.parse(await readFile(join(directory, 'vag', other, 'staging-review.json'), 'utf8')), {
    status: 'held_for_source_review', published: false,
  });
});

test('a new complete candidate uses verified staging intake and stops at the queue', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'romany-new-review-test-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const checksum = 'c'.repeat(64);
  const root = join(directory, 'nissens');
  const snapshot = join(root, checksum);
  await mkdir(join(snapshot, 'review'), { recursive: true });
  await writeFile(join(root, 'latest.json'), JSON.stringify({ sha256: checksum }));
  await writeFile(join(snapshot, 'receipt.json'), JSON.stringify({ brand: 'Nissens', sha256: checksum, candidateRows: 1, sourceDate: '2026-12-09' }));
  await writeFile(join(snapshot, 'review/candidate.csv'), 'Product_Code,Buy_Price_EUR\n001,1.50\n');
  const origin = 'https://kaxsqafdevabkxofwdod.supabase.co';
  const release = '11111111-1111-4111-8111-111111111111';
  const session = '22222222-2222-4222-8222-222222222222';
  const claims = { sub: 'c945231b-af64-486d-8ac4-f733ec906bd2', iss: `${origin}/auth/v1`, session_id: session };
  const replies = new Map([
    ['/rest/v1/rpc/start_supplier_price_verified_upload_session', { session_id: session, release_id: release,
      storage_bucket: 'supplier-price-imports', storage_object_path: `b0000000-0000-4000-8000-000000000001/supplier-price/${session}/test.csv` }],
    [`/storage/v1/object/supplier-price-imports/b0000000-0000-4000-8000-000000000001/supplier-price/${session}/test.csv`, {}],
    ['/auth/v1/admin/generate_link', { hashed_token: 'test' }],
    ['/auth/v1/verify', { access_token: `test.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.test` }],
    ['/rest/v1/rpc/request_supplier_price_upload_verification', { status: 'queued', release_id: release, published: false }],
  ]);
  const env = { ROMANY_STAGING_REVIEW_ENABLED: '1', ROMANY_AUTOMATIC_IMPACT_ENABLED: '0', SUPABASE_URL: origin, SUPABASE_SERVICE_ROLE_KEY: 'test' };
  const unconfirmed = romanyStagingReview(env, async () => assert.fail('Unconfirmed list reached staging intake'));
  await unconfirmed(directory, new AbortController().signal);
  assert.deepEqual(JSON.parse(await readFile(join(snapshot, 'staging-review.json'), 'utf8')), {
    status: 'held_for_source_review', reason: 'full_list_unconfirmed', published: false,
  });

  const requests = [];
  const run = romanyStagingReview({ ...env, ROMANY_CONFIRMED_FULL_LIST_SHA256: checksum }, async (url, options) => {
    const target = new URL(url);
    assert.equal(target.origin, origin);
    assert.equal(options.redirect, 'error');
    requests.push(target.pathname);
    assert.ok(replies.has(target.pathname));
    return Response.json(replies.get(target.pathname));
  });
  await run(directory, new AbortController().signal);
  await run(directory, new AbortController().signal);
  assert.deepEqual(requests, [...replies.keys()]);
  assert.deepEqual(JSON.parse(await readFile(join(snapshot, 'staging-review.json'), 'utf8')), { status: 'queued', releaseId: release, published: false });
});

test('a new Romany file is registered as a merge, keeps missing prices and saves review evidence before queueing', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'romany-automatic-impact-test-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const checksum = 'e'.repeat(64);
  const root = join(directory, 'nissens');
  const snapshot = join(root, checksum);
  await mkdir(join(snapshot, 'review'), { recursive: true });
  await writeFile(join(root, 'latest.json'), JSON.stringify({ sha256: checksum }));
  const catalog = Array.from({ length: 9589 }, (_, index) => String(index + 1).padStart(5, '0'));
  const baseline = gzipSync(catalog.map(code => `${code}\t${code}\t150\n`).join(''));
  const candidate = ['00001,2.00', ...catalog.slice(2).map(code => `${code},1.50`), '99999,3.00'];
  await writeFile(join(snapshot, 'receipt.json'), JSON.stringify({
    brand: 'Nissens', sha256: checksum, candidateRows: candidate.length, excludedRows: 2,
    requiresReview: true, sourceDate: '2026-12-10',
  }));
  await writeFile(join(snapshot, 'review/candidate.csv'), `Product_Code,Buy_Price_EUR\n${candidate.join('\n')}\n`);
  const origin = 'https://kaxsqafdevabkxofwdod.supabase.co';
  const releaseId = '11111111-1111-4111-8111-111111111111';
  const session = '22222222-2222-4222-8222-222222222222';
  const storagePath = `b0000000-0000-4000-8000-000000000001/supplier-price/${session}/test.csv`;
  let report;
  let requestCount = 0;
  let files = 0;
  const run = romanyStagingReview({
    ROMANY_STAGING_REVIEW_ENABLED: '1', ROMANY_LIVE_BASELINE_ENABLED: '0', SUPABASE_URL: origin, SUPABASE_SERVICE_ROLE_KEY: 'test',
  }, async (url, options) => {
    requestCount += 1;
    const { pathname } = new URL(url);
    if (pathname.endsWith('/start_supplier_price_verified_upload_session')) {
      assert.equal(JSON.parse(options.body).input_mode, 'merge');
      return Response.json({ session_id: session, release_id: releaseId, storage_bucket: 'supplier-price-imports', storage_object_path: storagePath });
    }
    if (pathname.endsWith('/test.csv')) return Response.json({});
    if (pathname.endsWith('/nissens.tsv.gz')) return new Response(baseline);
    if (pathname.endsWith('.csv.gz')) {
      files += 1;
      const file = gunzipSync(Buffer.from(await options.body.arrayBuffer())).toString();
      assert.match(file, /"00001";"1,50";"2,00"/);
      assert.match(file, /"00002";"1,50";""/);
      return Response.json({});
    }
    if (pathname.endsWith('/supplier_release_review_impacts')) {
      if (options.method === 'GET') return Response.json([]);
      assert.equal(files, 2);
      report = JSON.parse(options.body);
      return new Response(null, { status: 201 });
    }
    if (pathname.endsWith('/generate_link')) return Response.json({ hashed_token: 'test' });
    if (pathname.endsWith('/verify')) {
      const claims = { sub: 'c945231b-af64-486d-8ac4-f733ec906bd2', iss: `${origin}/auth/v1`, session_id: session };
      return Response.json({ access_token: `test.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.test` });
    }
    assert.match(pathname, /\/request_supplier_price_upload_verification$/);
    assert.ok(report);
    return Response.json({ status: 'queued', release_id: releaseId, published: false });
  });
  await run(directory, new AbortController().signal);
  assert.deepEqual([report.added_count, report.removed_count, report.increased_count, report.decreased_count], [1, 1, 1, 0]);
  assert.equal(report.excluded_count, 2);
  assert.equal(report.uncertain_manual_count, 2);
  assert.ok(report.scope_review_required && report.manual_review_required);
  const firstCount = requestCount;
  await run(directory, new AbortController().signal);
  assert.equal(requestCount, firstCount);
});

test('production pointer changes refresh only that staging snapshot and incomplete snapshots remain inactive', async () => {
  const snapshots = new Map();
  const reads = [];
  const writes = [];
  const p1 = 'p-11111111-1111-4111-8111-111111111111';
  const p2 = 'p-22222222-2222-4222-8222-222222222222';
  const p3 = 'p-33333333-3333-4333-8333-333333333333';
  const versions = { nissens: 'l-2026-12-09-2-3', mercedes: p1, vag: p1 };
  let expireAfterRead = false;
  const sync = createRomanyBaselineSync(async (path, options) => {
    if (path.startsWith('/rest/')) return Response.json([{ reader_secret: 'a'.repeat(64), production_public_key: 'eyJtest' }]);
    const id = path.match(/baselines\/live\/(.*)$/)[1];
    if (options.method === 'GET') return snapshots.has(id) ? new Response(snapshots.get(id)) : new Response(null, { status: 404 });
    const bytes = Buffer.from(await options.body.arrayBuffer());
    snapshots.set(id, bytes);
    writes.push(id);
    return new Response(null, { status: 200 });
  }, async (url, options) => {
    assert.equal(new URL(url).origin, 'https://zjgueqijumzlfioihnkt.supabase.co');
    assert.equal(options.headers['x-romany-baseline-key'], 'a'.repeat(64));
    assert.equal(options.redirect, 'error');
    const { input_source: slug, input_version: version, input_after_code: after } = JSON.parse(options.body);
    reads.push([slug, version]);
    if (!version) return Response.json({ version: versions[slug], rowCount: 2, date: '2026-12-09', kind: slug === 'nissens' ? 'legacy' : 'published' });
    assert.equal(version, versions[slug]);
    if (expireAfterRead && slug === 'vag') {
      versions.vag = p3;
      return Response.json([['012', '012', 123], ['023', '023', 234]]);
    }
    return Response.json(after ? [['023', '023', 234]] : [['012', '012', 123]]);
  });
  const signal = new AbortController().signal;
  assert.equal((await sync(signal)).size, 3);
  assert.equal(writes.length, 6);
  assert.equal(gunzipSync(snapshots.get(`vag/${p1}.tsv.gz`)).toString(), '012\t012\t123\n023\t023\t234\n');
  writes.length = reads.length = 0;
  assert.equal((await sync(signal)).size, 3);
  assert.equal(writes.length, 0);
  assert.deepEqual(reads.map(([slug]) => slug), ['nissens', 'vag', 'mercedes']);
  versions.vag = p2;
  expireAfterRead = true;
  assert.equal((await sync(signal)).has('vag'), false);
  assert.equal(JSON.parse(snapshots.get('vag/manifest.json')).version, p1);
  expireAfterRead = false;
  assert.equal((await sync(signal)).get('vag').version, p3);
  assert.equal(JSON.parse(snapshots.get('vag/manifest.json')).version, p3);
});
