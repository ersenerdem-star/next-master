import { createHash } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { mkdir, mkdtemp, readFile, rename, rm, statfs, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { gzipSync } from 'node:zlib';
import unzipper from 'unzipper';
import { leyoScaniaTargets } from './leyo-scania-staging.mjs';
import { prepareLeyoWorkbook } from './leyo-price-workbook.mjs';
import { normalizeRomanyCode } from './romany-brand-code.mjs';
import { romanyStagingReview } from './romany-staging-review.mjs';

const staging = 'https://kaxsqafdevabkxofwdod.supabase.co';
const production = 'https://zjgueqijumzlfioihnkt.supabase.co';
const slug = 'scania';
const maxArchive = 350_000_000;
const maxWorkbook = 25_000_000;
const pollInterval = 6 * 60 * 60_000;
const sourcePattern = /^Scania_(\d{4}-\d{2}-\d{2})\.xlsx$/i;
const shaPattern = /^[0-9a-f]{64}$/;
const byBytes = (a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b));

export function leyoFolderUrl(raw) {
  const url = new URL(raw);
  if (url.origin !== 'https://www.dropbox.com' || url.username || url.password || url.hash ||
      !/^\/scl\/fo\/[A-Za-z0-9_-]+\/[A-Za-z0-9_-]+\/?$/.test(url.pathname) ||
      !/^[A-Za-z0-9]+$/.test(url.searchParams.get('rlkey') ?? '')) throw Error('LEYO_FOLDER_URL_REQUIRED');
  url.search = new URLSearchParams({ rlkey: url.searchParams.get('rlkey'), dl: '1' }).toString();
  return url;
}

export function selectScaniaWorkbook(entries) {
  const found = entries.flatMap(entry => {
    const match = sourcePattern.exec(entry.path);
    if (!match) return [];
    const date = match[1];
    if (!Number.isFinite(Date.parse(date)) || new Date(date).toISOString().slice(0, 10) !== date) return [];
    return [{ entry, date }];
  }).sort((a, b) => b.date.localeCompare(a.date));
  if (!found.length || found[1]?.date === found[0].date) throw Error('LEYO_SCANNED_FILE_UNCLEAR');
  if (found[0].entry.uncompressedSize > maxWorkbook || found[0].entry.uncompressedSize <= 0) throw Error('LEYO_FILE_SIZE');
  return found[0];
}

function log(status, details = {}) {
  console.log(JSON.stringify({ stage: 'leyo-scania-watch', status, ...details, published: false }));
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
  return async path => {
    const response = await fetch(staging + path, {
      headers: { apikey: key, ...(key.startsWith('sb_secret_') ? {} : { Authorization: `Bearer ${key}` }) },
      redirect: 'error', signal,
    });
    if (!response.ok) throw Error(`LEYO_STAGING_READ_${response.status}`);
    return response.json();
  };
}

async function getBaseline(requestStage, signal) {
  const [credential] = await requestStage('/rest/v1/romany_production_baseline_config?singleton=eq.true&select=reader_secret,production_public_key');
  if (!shaPattern.test(credential?.reader_secret ?? '') || !/^(?:eyJ|sb_publishable_)/.test(credential?.production_public_key ?? '')) {
    throw Error('LEYO_BASELINE_CONFIG');
  }
  async function source(body = {}) {
    const result = await fetch(production + '/rest/v1/rpc/read_leyo_scania_comparison_snapshot', {
      method: 'POST', headers: { apikey: credential.production_public_key, 'x-romany-baseline-key': credential.reader_secret,
        'content-type': 'application/json' }, body: JSON.stringify(body), redirect: 'error',
      signal: AbortSignal.any([signal, AbortSignal.timeout(30_000)]),
    });
    if (!result.ok) throw Error(`LEYO_BASELINE_READ_${result.status}`);
    return result.json();
  }
  const manifest = await source();
  if (!/^p-[0-9a-f-]{36}$/.test(manifest.version ?? '') || manifest.kind !== 'published' ||
      !/^\d{4}-\d{2}-\d{2}$/.test(manifest.date) || !Number.isSafeInteger(manifest.rowCount) ||
      manifest.rowCount <= 0 || manifest.rowCount > 150_000) throw Error('LEYO_BASELINE_MANIFEST');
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

async function collect(env, url, root, signal) {
  const scratchLocation = tmpdir();
  const free = await statfs(scratchLocation);
  if (free.bavail * free.bsize < maxArchive + maxWorkbook * 2) throw Error('LEYO_INSUFFICIENT_DISK');
  const scratch = await mkdtemp(join(scratchLocation, 'leyo-folder-'));
  try {
    const archivePath = join(scratch, 'folder.zip');
    await downloadFolder(url, archivePath, signal);
    const archive = await unzipper.Open.file(archivePath);
    const { entry, date } = selectScaniaWorkbook(archive.files);
    const bytes = await entry.buffer();
    if (bytes.length !== entry.uncompressedSize) throw Error('LEYO_FILE_INCOMPLETE');
    const sourceSha = createHash('sha256').update(bytes).digest('hex');
    const brandRoot = join(root, slug);
    const latestPath = join(brandRoot, 'latest.json');
    const latest = await readJson(latestPath);
    if (latest?.sourceDate > date) return log('older_source_ignored', { sourceDate: date });
    const snapshot = join(brandRoot, sourceSha);
    if (await readJson(join(snapshot, 'staging-review.json'))) return log('unchanged', { sourceDate: date });

    await mkdir(brandRoot, { recursive: true, mode: 0o700 });
    async function rememberLatest() {
      await writeFile(latestPath + '.pending', JSON.stringify({ sha256: sourceSha, sourceDate: date }), { mode: 0o600 });
      await rename(latestPath + '.pending', latestPath);
    }
    let receipt = await readJson(join(snapshot, 'receipt.json'));
    if (!receipt) {
      const incoming = await mkdtemp(join(brandRoot, '.incoming-'));
      try {
        const xlsx = join(incoming, 'source.xlsx');
        await writeFile(xlsx, bytes, { mode: 0o600 });
        receipt = await prepareLeyoWorkbook(xlsx, { brand: 'Scania', sourceDate: date, outputDirectory: join(incoming, 'review') });
        if (!receipt.candidateRows) throw Error('LEYO_NO_VALID_ROWS');
        await writeFile(join(incoming, 'receipt.json'), JSON.stringify({ sha256: sourceSha, ...receipt }), { mode: 0o600 });
        await rename(incoming, snapshot);
      } finally {
        await rm(incoming, { recursive: true, force: true });
      }
    }
    const checksum = createHash('sha256').update(await readFile(join(snapshot, 'review', 'candidate.csv'))).digest('hex');
    const requestStage = stagingRequest(env.SUPABASE_SERVICE_ROLE_KEY, signal);
    const receiptKey = encodeURIComponent(`leyo-source:${slug}:${sourceSha}:${checksum}`);
    const matches = await requestStage(`/rest/v1/supplier_price_upload_sessions?idempotency_key=eq.${receiptKey}&select=release_id,status`);
    if (matches.length > 1) throw Error('LEYO_EXISTING_UPLOAD_SCOPE');
    if (matches[0]?.status === 'uploaded') {
      const [existing] = await requestStage(`/rest/v1/supplier_price_releases?id=eq.${matches[0].release_id}&select=id,status,mode,published_at`);
      if (existing && ['uploaded', 'parsing', 'validated', 'published', 'superseded'].includes(existing.status) && existing.mode === 'merge') {
        await rememberLatest();
        await writeFile(join(snapshot, 'staging-review.json'), JSON.stringify({ status: 'already_reviewed', releaseId: existing.id }), { mode: 0o600 });
        return log('unchanged', { sourceDate: date });
      }
    }

    const suppliedBaseline = await getBaseline(requestStage, signal);
    await rememberLatest();
    const review = romanyStagingReview({
      ...env, ROMANY_STAGING_REVIEW_ENABLED: '1', ROMANY_AUTOMATIC_IMPACT_ENABLED: '1', ROMANY_CONFIRMED_FULL_LIST_SHA256: '',
    }, fetch, { reviewTargets: leyoScaniaTargets, verifyIdentity: true, sourceName: 'Leyo', suppliedBaseline });
    await review(root, signal);
    const queued = await readJson(join(snapshot, 'staging-review.json'));
    if (!queued?.releaseId || queued.published !== false) throw Error('LEYO_REVIEW_PENDING');
    log('staged', { sourceDate: date, releaseId: queued.releaseId, candidateRows: receipt.candidateRows });
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const env = process.env;
  if (env.SUPABASE_URL !== staging || !env.SUPABASE_SERVICE_ROLE_KEY || !env.LEYO_SOURCE_DIRECTORY ||
      env.NM_PRODUCTION_TARGET || env.SUPPLIER_PRICE_TARGET_ENVIRONMENT === 'production') throw Error('LEYO_STAGING_TARGET_REQUIRED');
  if (process.argv.includes('--check-baseline')) {
    const signal = AbortSignal.timeout(120_000);
    const { manifest, manualCodes } = await getBaseline(stagingRequest(env.SUPABASE_SERVICE_ROLE_KEY, signal), signal);
    log('production_comparison_ready', { rows: manifest.rowCount, manualCodes: manualCodes.size });
    process.exit(0);
  }
  const url = leyoFolderUrl(env.LEYO_DROPBOX_URL);
  const controller = new AbortController();
  process.once('SIGTERM', () => controller.abort());
  process.once('SIGINT', () => controller.abort());
  do {
    try {
      await collect(env, url, resolve(env.LEYO_SOURCE_DIRECTORY), AbortSignal.any([controller.signal, AbortSignal.timeout(20 * 60_000)]));
    } catch (error) {
      if (!controller.signal.aborted) log('needs_attention', { error: /^LEYO_[A-Z0-9_]+$/.test(error.message) ? error.message : 'LEYO_SOURCE_CHECK_FAILED' });
    }
    if (process.argv.includes('--once') || controller.signal.aborted) break;
    await delay(pollInterval, undefined, { signal: controller.signal }).catch(error => {
      if (!controller.signal.aborted) throw error;
    });
  } while (!controller.signal.aborted);
}
