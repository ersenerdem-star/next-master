import { createHash } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { mkdir, mkdtemp, readFile, rename, rm, statfs, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { pathToFileURL } from 'node:url';
import { gzipSync } from 'node:zlib';
import unzipper from 'unzipper';
import { leyoScaniaTargets } from './leyo-scania-staging.mjs';
import { prepareLeyoWorkbook } from './leyo-price-workbook.mjs';
import { normalizeRomanyCode } from './romany-brand-code.mjs';
import { romanyStagingReview } from './romany-staging-review.mjs';
import { prepareRomanyImpact } from './romany-price-impact.mjs';
import { runDailySupplierSource } from './supplier-daily-source.mjs';

const staging = 'https://kaxsqafdevabkxofwdod.supabase.co';
const production = 'https://zjgueqijumzlfioihnkt.supabase.co';
const stagingOrganization = 'b0000000-0000-4000-8000-000000000001';
const supplier = leyoScaniaTargets.get('scania').supplier;
const additionalBrands = [
  ['aston-martin', 'Aston Martin', '585e4d3e-3ec1-5671-a01a-97056e933fa0'],
  ['bentley', 'Bentley', '1e38ce2b-e6d4-5e49-90d1-69aa3c95e0e3'],
  ['byd', 'BYD', '877ef1ad-20c2-504a-aa57-d7e7e1427405'],
  ['daihatsu', 'Daihatsu', '65b4a8ea-63bd-52bc-bf71-af30194c6b15'],
  ['fca', 'FCA', '202b8d14-8ab7-50bf-9884-b0a030f20105'],
  ['ferrari', 'Ferrari', '61cae84d-eb87-5b34-bf89-584f7c38c1ed'],
  ['honda', 'Honda', '165a5182-2f43-51a6-96d2-0378122faf98'],
  ['hyundai-kia', 'Hyundai&Kia', '4d263307-befc-575d-8934-00ab012befdf'],
  ['jaguar', 'Jaguar', '0adf7c05-40a6-5e7e-a435-b21d8d84ab5f'],
  ['lamborghini', 'Lamborghini', '5d035a1b-15dc-5cfa-8508-8a1bef0459ef'],
  ['land-rover', 'Land Rover', 'f5876f86-b650-5e1e-8f5a-ad3dce9e495c'],
  ['ligier', 'Ligier', '56ac6489-0abe-5b2a-92cb-3ef9340f4c78'],
  ['lynk-co', 'Lynk & Co', '6ef32590-2b3b-5815-9848-4c0409151d99'],
  ['maserati', 'Maserati', '83cbe729-f341-5407-b4f2-54ceeb2ed26f'],
  ['maxus', 'Maxus', '0eb219bb-ff59-5cc1-b37c-019934927658'],
  ['mazda', 'Mazda', 'e176c20d-118b-5900-a1c0-60eeedfcc6e6'],
  ['mg', 'MG', '4a19afa5-6f01-54bc-8c27-b46c2156ce9f'],
  ['mitsubishi', 'Mitsubishi', 'b23ebb9b-5541-56ca-b2d5-83e1592b8c0d'],
  ['nissan', 'Nissan', 'ae8870f9-b569-50d7-8a6a-051fa46368f5'],
  ['opel', 'Opel', '3a6a4235-0681-5945-8b97-b502b1077a12'],
  ['ora', 'Ora', '7999ebac-4c5a-5bee-9819-446a44e8dd45'],
  ['psa', 'PSA', '7f517891-9293-5c75-aae2-b5285eb51989'],
  ['renault-truck', 'Renault Truck', 'ebada714-c54a-5f54-aafd-debff48cbc8c'],
  ['renault', 'Renault', 'dcd85072-2e13-57bc-8f7e-1832bda94584'],
  ['seres', 'Seres', '68cf91a8-8d6a-575d-92d1-8811e9944d60'],
  ['ssangyong', 'SsangYong', '77f53451-9584-53d3-a081-cfe0c7e7477e'],
  ['subaru', 'Subaru', '3ac4b559-e749-5a03-85f5-b991874538cb'],
  ['suzuki', 'Suzuki', 'dd6090ba-a733-5c35-8c0f-7efaa065e3e2'],
  ['toyota', 'Toyota', 'b233cbd8-d05e-5365-9e10-f3a1a7a84c7b'],
  ['vag', 'VAG', 'b0261209-0000-4000-8000-000000000004'],
  ['volvo', 'Volvo', '1f0a0374-bf6c-5065-9d44-c9a1e723bb10'],
  ['xpeng', 'Xpeng', '7aa18dce-1d65-5609-ac72-47fcba78530c'],
];

const sources = new Map([
  ...additionalBrands.map(([slug, name, brand]) => [slug, { name, supplier, brand, allowFirstList: true }]),
  ['bmw', { name: 'BMW', supplier, brand: 'f4545541-f718-4c97-b894-25ee59633cfa', allowFirstList: true }],
  ['ford', { name: 'Ford', supplier, brand: 'b805aef2-0b00-45ab-b89b-419a0b1cb8ca', allowFirstList: true }],
  ['isuzu', { name: 'Isuzu', supplier, brand: '6e661df7-6038-4f96-b96a-187df55e4761', allowFirstList: true }],
  ['daf', { name: 'DAF', supplier, brand: '0f635d98-a96e-4145-a8c8-3dcd3b9a3665' }],
  ['iveco', { name: 'Iveco', supplier, brand: '4fc24bfd-17f8-4eea-b945-a79e9e97f55b' }],
  ['man-truck', { name: 'MAN Truck', supplier, brand: '6590f62e-6d38-43b3-8769-b2a0dcbde3c7' }],
  ['mercedes-benz', { name: 'Mercedes-Benz', supplier, brand: 'b0261209-0000-4000-8000-000000000005', allowFirstList: true }],
  ...leyoScaniaTargets,
  ['volvo-truck', { name: 'Volvo Truck', supplier, brand: '8c29da00-4a94-49d5-9c82-42eb08a7c099' }],
]);
const maxArchive = 350_000_000;
const maxWorkbook = 40_000_000;
const datePattern = /^\d{4}-\d{2}-\d{2}$/;
const shaPattern = /^[0-9a-f]{64}$/;
const byBytes = (a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b));

export function leyoFolderUrl(raw) {
  let url;
  try { url = new URL(raw); } catch { throw Error('LEYO_FOLDER_URL_REQUIRED'); }
  if (url.origin !== 'https://www.dropbox.com' || url.username || url.password || url.hash ||
      !/^\/scl\/fo\/[A-Za-z0-9_-]+\/[A-Za-z0-9_-]+\/?$/.test(url.pathname) ||
      !/^[A-Za-z0-9]+$/.test(url.searchParams.get('rlkey') ?? '')) throw Error('LEYO_FOLDER_URL_REQUIRED');
  url.search = new URLSearchParams({ rlkey: url.searchParams.get('rlkey'), dl: '1' }).toString();
  return url;
}

function priceListEntries(entries) {
  const hasPriceLists = entries.some(entry => /^(?:\/)?PriceLists(?:\/|$)/i.test(entry.path));
  return entries.flatMap(entry => {
    const path = entry.path.replace(/^\//, '');
    const match = (hasPriceLists ? /^PriceLists\/([^/\\]+)$/i : /^([^/\\]+)$/).exec(path);
    return match ? [{ entry, filename: match[1] }] : [];
  });
}

function workbookIdentity(filename) {
  const match = /^([^/\\]+)_(\d{4}-\d{2}-\d{2})\.xlsx$/i.exec(filename);
  if (!match) return null;
  const [, brand, date] = match;
  if (!Number.isFinite(Date.parse(date)) || new Date(date).toISOString().slice(0, 10) !== date) return null;
  return { brand, date };
}

export function discoverLeyoBrands(entries) {
  const brands = new Map();
  for (const { filename } of priceListEntries(entries)) {
    const identity = workbookIdentity(filename);
    if (identity) brands.set(identity.brand.toUpperCase(), identity.brand);
  }
  return [...brands.values()];
}

export function selectLeyoWorkbook(entries, brand) {
  const found = priceListEntries(entries).flatMap(({ entry, filename }) => {
    const identity = workbookIdentity(filename);
    if (identity?.brand.toUpperCase() !== brand.toUpperCase()) return [];
    return [{ entry, date: identity.date }];
  }).sort((a, b) => b.date.localeCompare(a.date));
  if (!found.length || found[1]?.date === found[0].date) throw Error('LEYO_SCANNED_FILE_UNCLEAR');
  if (found[0].entry.uncompressedSize > maxWorkbook || found[0].entry.uncompressedSize <= 0) throw Error('LEYO_FILE_SIZE');
  return found[0];
}

function log(status, details = {}) {
  console.log(JSON.stringify({ stage: 'leyo-price-watch', status, ...details, published: false }));
}

async function downloadFolder(url, output, signal) {
  let target = url;
  for (let redirects = 0; redirects < 6; redirects += 1) {
    const response = await fetch(target, { redirect: 'manual', headers: { 'accept-encoding': 'identity' }, signal });
    if ([301, 302, 303, 307, 308].includes(response.status)) {
      await response.body?.cancel();
      const next = new URL(response.headers.get('location') ?? '', target);
      if (next.protocol !== 'https:' || next.username || next.password || next.port ||
          !/(?:^|\.)(?:dropbox\.com|dropboxusercontent\.com)$/.test(next.hostname)) throw Error('LEYO_DOWNLOAD_REDIRECT');
      target = next;
      continue;
    }
    const length = response.headers.get('content-length');
    if (!response.ok || !response.body || !/^application\/(?:zip|octet-stream|binary)\b/i.test(response.headers.get('content-type') ?? '') ||
        (length && (!/^\d+$/.test(length) || Number(length) > maxArchive))) {
      await response.body?.cancel();
      throw Error(`LEYO_FOLDER_DOWNLOAD_${response.status}`);
    }
    let bytes = 0;
    await pipeline(Readable.fromWeb(response.body), new Transform({
      transform(chunk, _encoding, done) {
        bytes += chunk.length;
        if (bytes > maxArchive) return done(Error('LEYO_FOLDER_SIZE'));
        done(null, chunk);
      },
    }), createWriteStream(output, { flags: 'wx', mode: 0o600 }), { signal });
    if (!bytes || length && bytes !== Number(length)) throw Error('LEYO_FOLDER_INCOMPLETE');
    return;
  }
  throw Error('LEYO_DOWNLOAD_REDIRECT');
}

async function readJson(path) {
  try { return JSON.parse(await readFile(path, 'utf8')); }
  catch (error) { if (error.code !== 'ENOENT') throw error; return null; }
}

function stagingRequest(key, signal) {
  return async (path, body) => {
    const response = await fetch(staging + path, {
      ...(body && { method: 'POST', body: JSON.stringify(body) }),
      headers: { apikey: key, ...(body && { 'content-type': 'application/json' }),
        ...(key.startsWith('sb_secret_') ? {} : { Authorization: `Bearer ${key}` }) },
      redirect: 'error', signal,
    });
    if (!response.ok) throw Error(`LEYO_STAGING_READ_${response.status}`);
    return response.json();
  };
}

async function getBaselineReader(slug, requestStage, signal) {
  const [credential] = await requestStage('/rest/v1/romany_production_baseline_config?singleton=eq.true&select=reader_secret,production_public_key');
  if (!shaPattern.test(credential?.reader_secret ?? '') || !/^(?:eyJ|sb_publishable_)/.test(credential?.production_public_key ?? '')) {
    throw Error('LEYO_BASELINE_CONFIG');
  }
  async function source(body = {}) {
    const result = await fetch(production + '/rest/v1/rpc/read_leyo_comparison_snapshot', {
      method: 'POST', headers: { apikey: credential.production_public_key, 'x-romany-baseline-key': credential.reader_secret,
        'content-type': 'application/json' }, body: JSON.stringify({ input_source: slug, ...body }), redirect: 'error',
      signal: AbortSignal.any([signal, AbortSignal.timeout(30_000)]),
    });
    if (!result.ok) throw Error(`LEYO_BASELINE_READ_${result.status}`);
    return result.json();
  }
  return source;
}

async function getBaseline(slug, source, manifest, target = sources.get(slug)) {
  const firstList = target?.allowFirstList &&
    manifest.version === 'first-' + slug && manifest.kind === 'first' && manifest.rowCount === 0;
  const published = /^p-[0-9a-f-]{36}$/.test(manifest.version ?? '') && manifest.kind === 'published' &&
    Number.isSafeInteger(manifest.rowCount) && manifest.rowCount > 0 && manifest.rowCount <= 3_000_000;
  if ((!firstList && !published) || !datePattern.test(manifest.date)) throw Error('LEYO_BASELINE_MANIFEST');
  const lines = [];
  let after = '';
  while (lines.length < manifest.rowCount) {
    const batch = await source({ input_version: manifest.version, input_after_code: after });
    if (!Array.isArray(batch) || !batch.length || batch.length > 10000) throw Error('LEYO_BASELINE_ROWS');
    for (const [key, code, cents] of batch) {
      if (typeof key !== 'string' || typeof code !== 'string' || /[\t\r\n]/.test(code) ||
          byBytes(after, key) >= 0 || key !== normalizeRomanyCode(code, slug) ||
          !Number.isSafeInteger(cents) || cents <= 0) throw Error('LEYO_BASELINE_ROW');
      lines.push(`${key}\t${code}\t${cents}\n`);
      after = key;
    }
  }
  const manualCodes = new Set();
  after = '';
  for (;;) {
    const rows = await source({ input_version: manifest.version, input_after_code: after, input_manual: true });
    if (!Array.isArray(rows) || rows.length > 10000 || manualCodes.size + rows.length > 150_000) throw Error('LEYO_MANUAL_ROWS');
    for (const code of rows) {
      if (typeof code !== 'string' || !code || byBytes(after, code) >= 0) throw Error('LEYO_MANUAL_CODE');
      manualCodes.add(normalizeRomanyCode(code, slug));
      after = code;
    }
    if (rows.length < 10000) break;
  }
  const current = await source();
  if (lines.length !== manifest.rowCount || current.version !== manifest.version ||
      current.rowCount !== manifest.rowCount) throw Error('LEYO_BASELINE_CHANGED');
  return { slug, manifest, body: new Blob([gzipSync(lines.join(''))]), manualCodes };
}

function discoveredSource(brand, catalogBrands) {
  if (!/^[a-z0-9]+(?:[ &.-]+[a-z0-9]+)*$/i.test(brand) || brand.length > 80) return null;
  const key = brand.toLowerCase().replace(/[^a-z0-9]+/g, '-');
  const matching = catalogBrands.filter(item =>
    item.name.toLowerCase().replace(/[^a-z0-9]+/g, '-') === key);
  if (matching.length !== 1 || matching[0].name.toUpperCase() !== brand.toUpperCase()) return null;
  return [`discovered-${key}`, { name: matching[0].name, supplier, brand: matching[0].id, allowFirstList: true }];
}

async function scanArchive(env, archive, root, signal) {
  const discovered = discoverLeyoBrands(archive.files);
  if (!discovered.length) throw Error('LEYO_NO_PRICE_LISTS');
  const known = new Map([...sources].map(source => [source[1].name.toUpperCase(), source]));
  const catalogBrands = discovered.some(brand => !known.has(brand.toUpperCase()))
    ? await stagingRequest(env.SUPABASE_SERVICE_ROLE_KEY, signal)(
      `/rest/v1/brands?organization_id=eq.${stagingOrganization}&select=id,name`)
    : [];
  let failed = false;
  for (const brand of discovered) {
    signal.throwIfAborted();
    const resolved = known.get(brand.toUpperCase()) ?? discoveredSource(brand, catalogBrands);
    if (!resolved) {
      log('needs_attention', { brand, error: 'LEYO_CATALOG_BRAND_UNCONFIRMED' });
      failed = true;
      continue;
    }
    const [slug, target] = resolved;
    try {
      await prepareSource({ slug, target, archive, env, root, signal: AbortSignal.any([signal, AbortSignal.timeout(12 * 60_000)]) });
    } catch (error) {
      log('needs_attention', { brand: target.name, error: errorCode(error) });
      failed = true;
    }
  }
  if (failed) throw Error('LEYO_PRICE_LISTS_NEED_ATTENTION');
}

async function collect(env, url, root, signal) {
  const scratchLocation = tmpdir();
  const free = await statfs(scratchLocation);
  if (free.bavail * free.bsize < maxArchive + maxWorkbook * 2) throw Error('LEYO_INSUFFICIENT_DISK');
  const scratch = await mkdtemp(join(scratchLocation, 'leyo-folder-'));
  try {
    const archivePath = join(scratch, 'folder.zip');
    await downloadFolder(url, archivePath, AbortSignal.any([signal, AbortSignal.timeout(10 * 60_000)]));
    const archive = await unzipper.Open.file(archivePath);
    await scanArchive(env, archive, root, signal);
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

function errorCode(error) {
  if (error.code === 'ENOSPC') return 'LEYO_INSUFFICIENT_DISK';
  return /^[A-Z0-9_]+$/.test(error.message) && /^(?:LEYO|ROMANY)_/.test(error.message)
    ? error.message : 'LEYO_SOURCE_CHECK_FAILED';
}

export function hasPublishedContent(receipt, checksum, manifest) {
  return manifest.kind === 'published' && !receipt.requiresReview && shaPattern.test(checksum) &&
    checksum === manifest.sourceSha256 && receipt.candidateRows === manifest.rowCount;
}

async function prepareSource({ slug, target, archive, env, root, signal }) {
  const { entry, date } = selectLeyoWorkbook(archive.files, target.name);
  const bytes = await entry.buffer();
  if (bytes.length !== entry.uncompressedSize) throw Error('LEYO_FILE_INCOMPLETE');
  const sourceSha = createHash('sha256').update(bytes).digest('hex');
  const brandRoot = join(root, slug);
  const latestPath = join(brandRoot, 'latest.json');
  const latest = await readJson(latestPath);
  if (latest?.sourceDate > date) return log('older_source_ignored', { brand: target.name, sourceDate: date });
  if ((latest?.sha256 === sourceSha && latest.review) ||
      await readJson(join(brandRoot, sourceSha, 'staging-review.json'))) {
    return log('unchanged', { brand: target.name, sourceDate: date });
  }
  await mkdir(brandRoot, { recursive: true, mode: 0o700 });
  const metadata = { sha256: sourceSha, sourceDate: date };
  async function rememberLatest(review) {
    await writeFile(latestPath + '.pending', JSON.stringify({ ...metadata, review }), { mode: 0o600 });
    await rename(latestPath + '.pending', latestPath);
  }
  // Supabase holds the verified upload and report. Keep only receipt metadata
  // on the persistent disk, and clean up workbooks and CSVs after each brand.
  const scratch = await mkdtemp(join(tmpdir(), 'leyo-workbook-'));
  try {
    const snapshot = join(scratch, slug, sourceSha);
    await mkdir(snapshot, { recursive: true, mode: 0o700 });
    const xlsx = join(snapshot, 'source.xlsx');
    await writeFile(xlsx, bytes, { mode: 0o600 });
    const receipt = await prepareLeyoWorkbook(xlsx, { brand: target.name, sourceDate: date, outputDirectory: join(snapshot, 'review') });
    if (!receipt.candidateRows) throw Error('LEYO_NO_VALID_ROWS');
    await writeFile(join(snapshot, 'receipt.json'), JSON.stringify({ sha256: sourceSha, ...receipt }), { mode: 0o600 });
    await reviewPreparedLeyoSource({ slug, target, env, snapshot, scratch, sourceSha, date, receipt, metadata, rememberLatest, signal });
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

async function reviewPreparedLeyoSource({ slug, target, env, snapshot, scratch, sourceSha, date, receipt, metadata, rememberLatest, signal }) {
  const checksum = createHash('sha256').update(await readFile(join(snapshot, 'review', 'candidate.csv'))).digest('hex');
  const requestStage = stagingRequest(env.SUPABASE_SERVICE_ROLE_KEY, signal);
  const existing = await requestStage('/rest/v1/rpc/find_leyo_staging_receipt', {
    input_source: slug, input_idempotency_key: `leyo-source:${slug}:${sourceSha}:${checksum}`,
  });
  if (existing?.releaseId) {
    await rememberLatest({ status: 'already_reviewed', releaseId: existing.releaseId });
    return log('unchanged', { brand: target.name, sourceDate: date, releaseId: existing.releaseId });
  }
  const productionReader = await getBaselineReader(slug, requestStage, signal);
  const manifest = await productionReader();
  if (datePattern.test(manifest.sourceDate) && date < manifest.sourceDate) {
    return log('older_than_production', { brand: target.name, sourceDate: date });
  }
  if (hasPublishedContent(receipt, checksum, manifest)) {
    await rememberLatest({ status: 'already_current_in_production', baselineVersion: manifest.version });
    return log('already_current_in_production', { brand: target.name, sourceDate: date, rows: manifest.rowCount });
  }
  const suppliedBaseline = await getBaseline(slug, productionReader, manifest, target);
  if (receipt.candidateRows === manifest.rowCount && !receipt.requiresReview &&
      await matchesPublishedPrices(slug, snapshot, receipt, suppliedBaseline, signal)) {
    await rememberLatest({ status: 'already_current_in_production', baselineVersion: manifest.version });
    return log('already_current_in_production', { brand: target.name, sourceDate: date, rows: manifest.rowCount });
  }
  await writeFile(join(scratch, slug, 'latest.json'), JSON.stringify(metadata), { mode: 0o600 });
  const review = romanyStagingReview({
    ...env, ROMANY_STAGING_REVIEW_ENABLED: '1', ROMANY_AUTOMATIC_IMPACT_ENABLED: '1', ROMANY_CONFIRMED_FULL_LIST_SHA256: '',
  }, fetch, { reviewTargets: new Map([[slug, target]]), verifyIdentity: true, sourceName: 'Leyo', suppliedBaseline,
    firstList: manifest.kind === 'first', automaticFeed: env.LEYO_SCHEDULED_SCAN === '1' });
  await review(scratch, signal);
  const queued = await readJson(join(snapshot, 'staging-review.json'));
  if (!queued?.releaseId || queued.published !== false) throw Error('LEYO_REVIEW_PENDING');
  await rememberLatest(queued);
  log('staged', { brand: target.name, sourceDate: date, releaseId: queued.releaseId, candidateRows: receipt.candidateRows });
}

async function matchesPublishedPrices(slug, snapshot, receipt, baseline, signal) {
  const dir = await mkdtemp(join(tmpdir(), 'leyo-current-check-'));
  try {
    const { summary } = await prepareRomanyImpact({
      slug, baseline: baseline.body.stream(), candidate: join(snapshot, 'review', 'candidate.csv'), receipt,
      directory: dir, signal, expectedBaseline: baseline.manifest.rowCount, baselineKind: 'published',
    });
    return summary.added_count + summary.removed_count + summary.increased_count + summary.decreased_count === 0;
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const env = process.env;
  if (env.SUPABASE_URL !== staging || !env.SUPABASE_SERVICE_ROLE_KEY || !env.LEYO_SOURCE_DIRECTORY ||
      env.NM_PRODUCTION_TARGET || env.SUPPLIER_PRICE_TARGET_ENVIRONMENT === 'production') throw Error('LEYO_STAGING_TARGET_REQUIRED');
  if (process.argv.includes('--check-baseline')) {
    const requested = process.argv[process.argv.indexOf('--check-baseline') + 1];
    if (requested && !sources.has(requested)) throw Error('LEYO_UNKNOWN_BRAND');
    const signal = AbortSignal.timeout(10 * 60_000);
    const requestStage = stagingRequest(env.SUPABASE_SERVICE_ROLE_KEY, signal);
    for (const [slug, target] of sources) {
      if (requested && slug !== requested) continue;
      const readProduction = await getBaselineReader(slug, requestStage, signal);
      const { manifest, manualCodes } = await getBaseline(slug, readProduction, await readProduction());
      log('production_comparison_ready', { brand: target.name, rows: manifest.rowCount, manualCodes: manualCodes.size });
    }
    process.exit(0);
  }
  const controller = new AbortController();
  process.once('SIGTERM', () => controller.abort());
  process.once('SIGINT', () => controller.abort());
  const root = resolve(env.LEYO_SOURCE_DIRECTORY);
  const archiveArg = process.argv.indexOf('--archive');
  const once = process.argv.includes('--once');
  const scan = archiveArg === -1
    ? () => collect({ ...env, LEYO_SCHEDULED_SCAN: once ? '0' : '1' }, leyoFolderUrl(env.LEYO_DROPBOX_URL), root, controller.signal)
    : async () => {
      if (!process.argv.includes('--once') || !process.argv[archiveArg + 1]) throw Error('LEYO_LOCAL_ARCHIVE_REQUIRES_ONCE');
      await scanArchive(env, await unzipper.Open.file(resolve(process.argv[archiveArg + 1])), root, controller.signal);
    };
  if (once) {
    try { await scan(); }
    catch (error) {
      if (!controller.signal.aborted) {
        log('needs_attention', { error: errorCode(error) });
        process.exitCode = 1;
      }
    }
  } else await runDailySupplierSource({ supplier: 'Leyo', env, signal: controller.signal, scan, enableAutomaticFeed:true });
}
