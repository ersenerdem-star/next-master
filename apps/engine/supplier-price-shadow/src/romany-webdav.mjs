import { createHash } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { mkdir, mkdtemp, readFile, rename, rm, statfs, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { pathToFileURL } from 'node:url';
import { prepareRomanyWorkbook } from './romany-price-workbook.mjs';
import { romanyStagingReview } from './romany-staging-review.mjs';
import { romanyBatchSupplier, romanyBrandRecipes, romanySourceArchive } from './romany-brand-profiles.mjs';
import { discoverRomanyFolderSources } from './romany-folder.mjs';
import { runDailySupplierSource } from './supplier-daily-source.mjs';

const sources = [
  { slug: 'nissens', brand: 'Nissens', name: 'NISSENS_2026.xlsx' },
  { slug: 'vag', brand: 'VAG', name: 'VW VAG Audi 3 Weeks_2026.xlsx' },
  { slug: 'mercedes', brand: 'Mercedes-Benz', name: 'Mercedes Benz-3 weeks_2026.xlsx' },
];
const maxBytes = 128 * 1024 * 1024;
const approvedHttpOrigin = 'http://109.96.101.208:8080';

export function romanySourceConfig(env) {
  let collection;
  try {
    collection = new URL(env.ROMANY_WEBDAV_URL);
  } catch {
    throw Error('ROMANY_WEBDAV_URL_REQUIRED');
  }
  if (collection.username || collection.password || collection.search || collection.hash) {
    throw Error('ROMANY_HTTPS_WEBDAV_REQUIRED');
  }
  if (!collection.pathname.endsWith('/')) collection.pathname += '/';
  const username = env.ROMANY_WEBDAV_USERNAME;
  const approvedHttp = env.ROMANY_ALLOW_MATEROM_HTTP === '1' && collection.origin === approvedHttpOrigin &&
    Boolean(username) && collection.pathname === `/remote.php/dav/files/${encodeURIComponent(username)}/Share%20Folder/`;
  if (collection.protocol !== 'https:' && !approvedHttp) throw Error('ROMANY_HTTPS_WEBDAV_REQUIRED');
  if (!/\/remote\.php\/dav\/(?:files|public-files)\//.test(collection.pathname)) throw Error('ROMANY_WEBDAV_COLLECTION_REQUIRED');
  const password = approvedHttp ? env.ROMANY_WEBDAV_APP_PASSWORD : env.ROMANY_WEBDAV_APP_PASSWORD || env.ROMANY_WEBDAV_PASSWORD;
  if (!username || username.includes(':') || !password) {
    throw Error('ROMANY_WEBDAV_CREDENTIALS_REQUIRED');
  }
  if (!env.ROMANY_SOURCE_DIRECTORY) throw Error('ROMANY_SOURCE_DIRECTORY_REQUIRED');
  return {
    collection,
    directory: resolve(env.ROMANY_SOURCE_DIRECTORY),
    sourceCalendar: new Intl.DateTimeFormat('en-CA', {
      year: 'numeric', month: '2-digit', day: '2-digit', timeZone: env.ROMANY_SOURCE_TIME_ZONE || 'Asia/Dubai',
    }),
    authorization: `Basic ${Buffer.from(`${username}:${password}`).toString('base64')}`,
  };
}

async function priorReceipt(file) {
  try {
    return JSON.parse(await readFile(file, 'utf8'));
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return null;
  }
}

async function collectFile(config, source, { fetchFile, prepare, signal }) {
  const directory = join(config.directory, romanySourceArchive(source.slug, source.profile));
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const marker = join(directory, 'latest.json');
  const previous = await priorReceipt(marker);
  const previousSource = source.sourceModified !== undefined && /^[a-f0-9]{64}$/.test(previous?.sha256 ?? '')
    ? await priorReceipt(join(directory, previous.sha256, 'receipt.json'))
    : null;
  const previousModified = Date.parse(previous?.modifiedAt ?? previousSource?.modifiedAt ?? '');
  if (source.sourceModified < previousModified) return { status: 'newer_candidate_retained', brand: source.brand };
  const sameName = source.sourceModified === undefined || (previous?.fileName ?? previousSource?.fileName) === source.name;
  const response = await fetchFile(new URL(encodeURIComponent(source.name), config.collection), {
    headers: {
      authorization: config.authorization,
      'accept-encoding': 'identity',
      ...(sameName && previous?.etag ? { 'if-none-match': previous.etag } : {}),
    },
    redirect: 'error',
    signal: AbortSignal.any([signal, AbortSignal.timeout(300_000)]),
  });
  if (response.status === 304 && previous) return { status: 'unchanged', brand: source.brand };
  if (response.status !== 200 || !response.body) {
    await response.body?.cancel();
    throw Error(`ROMANY_DOWNLOAD_HTTP_${response.status}`);
  }
  const modified = Date.parse(response.headers.get('last-modified') ?? '');
  const contentLength = response.headers.get('content-length');
  if (!Number.isFinite(modified) || (contentLength && (!/^\d+$/.test(contentLength) || Number(contentLength) > maxBytes))) {
    await response.body.cancel();
    throw Error('ROMANY_DOWNLOAD_METADATA_REQUIRED');
  }
  if (source.sourceModified !== undefined && modified < previousModified) {
    await response.body.cancel();
    return { status: 'newer_candidate_retained', brand: source.brand };
  }
  const etag = response.headers.get('etag');
  const estimatedBytes = contentLength ? Number(contentLength) : maxBytes;
  const free = await statfs(directory);
  if (free.bavail * free.bsize < estimatedBytes + 8 * 1024 * 1024) {
    await response.body.cancel();
    throw Error('ROMANY_REVIEW_DISK_SPACE');
  }
  const working = await mkdtemp(join(directory, '.incoming-'));
  let scratch;
  try {
    if (config.discardSourceWorkbook) scratch = await mkdtemp(join(tmpdir(), 'romany-workbook-'));
    const file = join(scratch ?? working, 'source.xlsx');
    const hash = createHash('sha256');
    let bytes = 0;
    await pipeline(Readable.fromWeb(response.body), new Transform({
      transform(chunk, _encoding, done) {
        bytes += chunk.length;
        if (bytes > maxBytes) return done(Error('ROMANY_DOWNLOAD_TOO_LARGE'));
        hash.update(chunk);
        done(null, chunk);
      },
    }), createWriteStream(file, { flags: 'wx', mode: 0o600 }), { signal });
    if (bytes === 0 || (contentLength && bytes !== Number(contentLength))) throw Error('ROMANY_DOWNLOAD_INCOMPLETE');
    const sha256 = hash.digest('hex');
    const snapshot = join(directory, sha256);
    let receipt = await priorReceipt(join(snapshot, 'receipt.json'));
    if (!receipt) {
      const modifiedAt = new Date(modified).toISOString();
      const calendar = Object.fromEntries(config.sourceCalendar.formatToParts(modified).map(({ type, value }) => [type, value]));
      const sourceDate = `${calendar.year}-${calendar.month}-${calendar.day}`;
      const prepared = await prepare(file, {
        brand: source.brand, sourceDate, outputDirectory: join(working, 'review'), retainInspectionDatabase: false, profile: source.profile,
      });
      receipt = { fileName: source.name, modifiedAt, sha256, bytes, ...prepared };
      await writeFile(join(working, 'receipt.json'), JSON.stringify(receipt), { mode: 0o600, flag: 'wx' });
      try {
        await rename(working, snapshot);
      } catch (error) {
        if (!['EEXIST', 'ENOTEMPTY'].includes(error.code)) throw error;
        receipt = await priorReceipt(join(snapshot, 'receipt.json'));
        if (!receipt) throw error;
      }
    }
    const pointerDirectory = await mkdtemp(join(directory, '.pointer-'));
    try {
      const next = join(pointerDirectory, 'latest.json');
      await writeFile(next, JSON.stringify({ sha256, etag, fileName: source.name, modifiedAt: new Date(modified).toISOString() }),
        { mode: 0o600, flag: 'wx' });
      await rename(next, marker);
    } finally {
      await rm(pointerDirectory, { recursive: true, force: true });
    }
    return { status: previous?.sha256 === sha256 ? 'unchanged' : 'prepared_for_review', ...receipt };
  } finally {
    await rm(working, { recursive: true, force: true });
    if (scratch) await rm(scratch, { recursive: true, force: true });
  }
}

export async function collectRomanySources(config, {
  fetchFile = fetch, prepare = prepareRomanyWorkbook, signal = new AbortController().signal, sourceList = sources,
} = {}) {
  const results = [];
  for (const source of sourceList) {
    signal.throwIfAborted();
    try {
      results.push(await collectFile(config, source, { fetchFile, prepare, signal }));
    } catch (error) {
      const code = /^[A-Z0-9_]+/.exec(error.message)?.[0];
      results.push({ brand: source.brand, status: 'needs_attention', error: code?.startsWith('ROMANY_') ? code : 'ROMANY_SOURCE_CHECK_FAILED' });
    }
  }
  return results;
}

export function romanyExpandedStagingWatch(config, env, {
  fetchSource = fetch, prepare = prepareRomanyWorkbook, reviewFactory = romanyStagingReview,
  onlyBrands, automaticFeed = false,
} = {}) {
  if (env.ROMANY_STAGING_REVIEW_ENABLED !== '1' || env.SUPABASE_URL !== 'https://kaxsqafdevabkxofwdod.supabase.co' ||
      env.NM_PRODUCTION_TARGET || env.SUPPLIER_PRICE_TARGET_ENVIRONMENT === 'production') return null;
  const archiveRoot = join(config.directory, 'brand-review-batch');
  const allowed = onlyBrands && new Set(onlyBrands.map(brand => brand.toUpperCase()));
  const settings = { ...env, ROMANY_CONFIRMED_FULL_LIST_SHA256: '', ROMANY_AUTOMATIC_IMPACT_ENABLED: '1',
    ROMANY_LIVE_BASELINE_ENABLED: '1' };
  const targets = new Map(romanyBrandRecipes.map(([slug, name, , brand]) => [slug, { name, brand, supplier: romanyBatchSupplier }]));

  async function reviewSource(source, signal) {
    const archive = romanySourceArchive(source.slug, source.profile);
    const savedRoot = join(archiveRoot, archive);
    const completedPath = join(savedRoot, 'admitted-source.json');
    const completed = await priorReceipt(completedPath);
    const last = completed ?? await priorReceipt(join(savedRoot, 'latest.json'));
    const modifiedAt = new Date(source.sourceModified).toISOString();
    if (Date.parse(last?.modifiedAt) > source.sourceModified) return { brand: source.brand, status: 'newer_candidate_retained' };
    if (completed?.modifiedAt === modifiedAt && completed.fileName === source.name) {
      return { brand: source.brand, status: 'unchanged', releaseId: completed.releaseId };
    }

    // Existing review artifacts stay on the persistent disk. For fresh work,
    // only the admission receipt is persisted locally. The immutable candidate
    // and its difference report live in Supabase once review finishes.
    const scratch = await mkdtemp(join(tmpdir(), 'romany-review-'));
    try {
      const [result] = await collectRomanySources({ ...config, directory: scratch, discardSourceWorkbook: true },
        { fetchFile: fetchSource, prepare, signal, sourceList: [source] });
      if (result.status === 'needs_attention') return result;
      let target = targets.get(source.slug);
      if (!target) {
        const key = env.SUPABASE_SERVICE_ROLE_KEY;
        const response = await fetchSource(env.SUPABASE_URL + '/rest/v1/rpc/ensure_romany_folder_staging_brand', {
          method: 'POST', redirect: 'error',
          headers: { apikey: key, 'content-type': 'application/json',
            ...(key.startsWith('sb_secret_') ? {} : { Authorization: 'Bearer ' + key }) },
          body: JSON.stringify({ input_name: source.brand }), signal: AbortSignal.any([signal, AbortSignal.timeout(30_000)]),
        });
        if (!response.ok) throw Error('ROMANY_FOLDER_STAGING_BRAND_REQUIRED');
        const brand = await response.json();
        if (!/^[a-f0-9-]{36}$/.test(brand?.id ?? '')) throw Error('ROMANY_FOLDER_STAGING_BRAND_REQUIRED');
        target = { name: source.brand, brand: brand.id, supplier: romanyBatchSupplier, baseline: source.profile.baseline };
      }
      const review = reviewFactory(settings, fetchSource, {
        reviewTargets: new Map([[source.slug, { ...target, archive }]]), verifyIdentity: true, automaticFeed,
      });
      const previousReview = await priorReceipt(join(savedRoot, result.sha256, 'staging-review.json'));
      if (previousReview?.releaseId) {
        await writeFile(join(scratch, archive, result.sha256, 'staging-review.json'), JSON.stringify(previousReview), { mode: 0o600, flag: 'wx' });
      } else {
        await review(scratch, signal);
      }
      const admission = await priorReceipt(join(scratch, archive, result.sha256, 'staging-review.json'));
      if (!admission || admission.published !== false || (!admission.releaseId && admission.status !== 'unchanged_against_romany')) {
        throw Error('ROMANY_REVIEW_PENDING');
      }
      await mkdir(savedRoot, { recursive: true, mode: 0o700 });
      const pending = completedPath + '.pending';
      await writeFile(pending, JSON.stringify({ modifiedAt, fileName: source.name, sha256: result.sha256,
        releaseId: admission.releaseId, status: admission.status }), { mode: 0o600 });
      await rename(pending, completedPath);
      return { ...result, releaseId: admission.releaseId, reviewStatus: admission.status };
    } finally {
      await rm(scratch, { recursive: true, force: true });
    }
  }

  return async signal => {
    let discovered;
    try {
      discovered = (await discoverRomanyFolderSources(config, romanyBrandRecipes, signal, fetchSource, true))
        .filter(source => !allowed || allowed.has(source.brand.toUpperCase()))
        .map(source => ({ ...source, profile: { ...source.profile, reviewMalformedRows: true } }));
    } catch (error) {
      const code = /^ROMANY_FOLDER_[A-Z0-9_]+$/.test(error.message) ? error.message : 'ROMANY_FOLDER_LISTING_FAILED';
      console.log(JSON.stringify({ stage: 'romany-expanded-download', status: 'needs_attention', error: code, published: false }));
      throw Error(code);
    }
    const found = new Set(discovered.map(source => source.brand.toUpperCase()));
    const results = [...(allowed ?? [])].filter(brand => !found.has(brand))
      .map(brand => ({ brand, status: 'needs_attention', error: 'ROMANY_FOLDER_BRAND_MISSING' }));
    for (const source of discovered) {
      signal.throwIfAborted();
      try {
        results.push(await reviewSource(source, signal));
      } catch (error) {
        const code = error.code === 'ENOSPC' ? 'ROMANY_REVIEW_DISK_SPACE' : error.message;
        results.push({ brand: source.brand, status: 'needs_attention',
          error: /^ROMANY_[A-Z0-9_]+$/.test(code) ? code : 'ROMANY_SOURCE_CHECK_FAILED' });
      }
    }
    console.log(JSON.stringify({ stage: 'romany-expanded-download', foundBrands: discovered.length,
      results: results.map(({ brand, status, error, candidateRows, invalidRows, releaseId, reviewStatus }) =>
        ({ brand, status, error, candidateRows, invalidRows, releaseId, reviewStatus })), published: false }));
    return results;
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const controller = new AbortController();
  process.once('SIGTERM', () => controller.abort());
  process.once('SIGINT', () => controller.abort());
  try {
    const config = romanySourceConfig(process.env);
    const requested = process.argv.find(value => value.startsWith('--review-brands='));
    if (requested) {
      const names = requested.slice('--review-brands='.length).split(',').filter(Boolean);
      const review = names.length && romanyExpandedStagingWatch(config, process.env, { onlyBrands: names });
      if (!review) throw Error('ROMANY_STAGING_TARGET_REQUIRED');
      process.exitCode = Number((await review(controller.signal)).some(result => result.status === 'needs_attention'));
    } else {
      const watch = process.argv.includes('--watch');
      const stageReview = romanyStagingReview(process.env, fetch, { verifyIdentity:watch, automaticFeed:watch });
      const expandedWatch = watch && romanyExpandedStagingWatch(config, process.env, { automaticFeed:true });
      const scan = async () => {
        const signal = controller.signal;
        const sourceList = watch
          ? await discoverRomanyFolderSources(config, sources.map(({ slug, brand, name }) => [slug, brand, name]), signal)
          : sources;
        const results = await collectRomanySources(config, { signal, sourceList });
        console.log(JSON.stringify({ stage: 'romany-download', results, published: false }));
        if (stageReview) await stageReview(config.directory, controller.signal);
        const expanded = expandedWatch ? await expandedWatch(controller.signal) : [];
        if ([...results, ...expanded].some(result => result.status === 'needs_attention')) throw Error('ROMANY_PRICE_LISTS_NEED_ATTENTION');
        return results;
      };
      if (watch) await runDailySupplierSource({ supplier: 'Romany', env: process.env, signal: controller.signal, scan, enableAutomaticFeed:true });
      else await scan();
    }
  } catch (error) {
    if (!controller.signal.aborted) {
      console.error(error.message);
      process.exitCode = 1;
    }
  }
}
