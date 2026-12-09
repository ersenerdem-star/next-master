import { createHash } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { mkdir, mkdtemp, readFile, rename, rm, statfs, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { prepareRomanyWorkbook } from './romany-price-workbook.mjs';
import { romanyStagingReview } from './romany-staging-review.mjs';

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
  const directory = join(config.directory, source.slug);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const marker = join(directory, 'latest.json');
  const previous = await priorReceipt(marker);
  const response = await fetchFile(new URL(encodeURIComponent(source.name), config.collection), {
    headers: {
      authorization: config.authorization,
      'accept-encoding': 'identity',
      ...(previous?.etag ? { 'if-none-match': previous.etag } : {}),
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
  const etag = response.headers.get('etag');
  const free = await statfs(directory);
  if (free.bavail * free.bsize < 3 * maxBytes) {
    await response.body.cancel();
    throw Error('ROMANY_REVIEW_DISK_SPACE');
  }
  const working = await mkdtemp(join(directory, '.incoming-'));
  try {
    const file = join(working, 'source.xlsx');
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
      await writeFile(next, JSON.stringify({ sha256, etag }), { mode: 0o600, flag: 'wx' });
      await rename(next, marker);
    } finally {
      await rm(pointerDirectory, { recursive: true, force: true });
    }
    return { status: previous?.sha256 === sha256 ? 'unchanged' : 'prepared_for_review', ...receipt };
  } finally {
    await rm(working, { recursive: true, force: true });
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

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const controller = new AbortController();
  process.once('SIGTERM', () => controller.abort());
  process.once('SIGINT', () => controller.abort());
  try {
    const config = romanySourceConfig(process.env);
    const stageReview = romanyStagingReview(process.env);
    do {
      const results = await collectRomanySources(config, { signal: controller.signal });
      console.log(JSON.stringify({ stage: 'romany-download', results, published: false }));
      if (stageReview) await stageReview(config.directory, controller.signal);
      if (!process.argv.includes('--watch')) {
        process.exitCode = Number(results.some(result => result.status === 'needs_attention'));
        break;
      }
      await delay(30 * 60_000, undefined, { signal: controller.signal });
    } while (!controller.signal.aborted);
  } catch (error) {
    if (!controller.signal.aborted) {
      console.error(error.message);
      process.exitCode = 1;
    }
  }
}
