import { once } from 'node:events';
import { createReadStream, createWriteStream } from 'node:fs';
import { createInterface } from 'node:readline';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { createGunzip, createGzip } from 'node:zlib';
import { join } from 'node:path';
import { parseCsvRows } from './streaming-csv.mjs';
import { normalizeRomanyCode } from './romany-brand-code.mjs';

export const baselineDate = '2026-12-09';
const baselineRows = { nissens: 9589, vag: 1615023, mercedes: 1443855 };
const headings = 'Durum;Parça kodu;Mevcut EUR;Aday EUR;Fark EUR\n';
const labels = { added: 'Yeni ürün', removed: 'Yeni dosyada bulunmuyor', increased: 'Fiyat artışı', decreased: 'Fiyat düşüşü' };
const compare = (left, right) => Buffer.compare(Buffer.from(left), Buffer.from(right));
const decimal = value => value === null ? null : (value / 100).toFixed(2);
const csv = value => `"${String(value ?? '').replaceAll('"', '""')}"`;
const safeCell = value => /^[\s]*[=+@-]/.test(value) ? "'" + value : value;

async function* readBaseline(body, expected, signal, slug) {
  const gunzip = createGunzip();
  const reading = pipeline(Readable.fromWeb(body), gunzip, { signal });
  reading.catch(() => {});
  const lines = createInterface({ input: gunzip, crlfDelay: Infinity });
  let previous = null;
  let count = 0;
  try {
    for await (const line of lines) {
      signal.throwIfAborted();
      const [key, code, price, extra] = line.split('\t');
      const cents = Number(price);
      if (!code || key !== normalizeRomanyCode(code, slug) || !/^\d+$/.test(price ?? '') || extra !== undefined ||
          !Number.isSafeInteger(cents) || cents <= 0 || (previous !== null && compare(previous, key) >= 0)) {
        throw Error('ROMANY_REVIEW_BASELINE_FORMAT');
      }
      previous = key;
      count += 1;
      yield { key, code, cents };
    }
    await reading;
    if (count !== expected) throw Error('ROMANY_REVIEW_BASELINE_INCOMPLETE');
  } finally {
    lines.close();
    gunzip.destroy();
    await reading.catch(() => {});
  }
}

async function* readCandidate(path, expected, signal, slug) {
  let previous = null;
  let count = 0;
  const input = createReadStream(path, { signal });
  try {
    for await (const { row } of parseCsvRows(input)) {
      signal.throwIfAborted();
      const code = row.product_code;
      const key = normalizeRomanyCode(code, slug);
      const cents = Number(row.buy_price.replace('.', ''));
      if (!key || !/^\d+\.\d{2}$/.test(row.buy_price) || !Number.isSafeInteger(cents) ||
          cents <= 0 || (previous !== null && compare(previous, key) >= 0)) throw Error('ROMANY_REVIEW_CANDIDATE_FORMAT');
      previous = key;
      count += 1;
      yield { key, code, cents };
    }
    if (count !== expected) throw Error('ROMANY_REVIEW_CANDIDATE_INCOMPLETE');
  } finally {
    input.destroy();
  }
}

function gzipFile(path, signal) {
  const gzip = createGzip();
  const done = pipeline(gzip, createWriteStream(path, { mode: 0o600, flags: 'wx' }), { signal });
  done.catch(() => {});
  return { gzip, done };
}

async function write(stream, data) {
  if (!stream.write(data)) await once(stream, 'drain');
}

export async function prepareRomanyImpact({
  slug, baseline, candidate, receipt, directory, signal, manualCodes, candidateScopeOnly = false,
  expectedBaseline = baselineRows[slug], baselineKind = slug === 'nissens' ? 'legacy' : 'published', comparedOn = baselineDate,
}) {
  const legacy = baselineKind === 'legacy';
  const paths = { differences: join(directory, 'differences.csv.gz'), manual: legacy || manualCodes?.size ? join(directory, 'manual-review.csv.gz') : null };
  const differences = gzipFile(paths.differences, signal);
  const manual = paths.manual && gzipFile(paths.manual, signal);
  const oldRows = readBaseline(baseline, expectedBaseline, signal, slug);
  const newRows = readCandidate(candidate, receipt.candidateRows, signal, slug);
  const counts = { added: 0, removed: 0, increased: 0, decreased: 0 };
  const previews = { removed: [], increased: [], decreased: [], added: [] };
  let uncertain = 0;
  try {
    await write(differences.gzip, '\uFEFF' + headings);
    if (manual) await write(manual.gzip, '\uFEFF' + headings);
    let old = await oldRows.next();
    let next = await newRows.next();
    while (!old.done || !next.done) {
      const order = old.done ? 1 : next.done ? -1 : compare(old.value.key, next.value.key);
      const before = order <= 0 ? old.value : null;
      const after = order >= 0 ? next.value : null;
      const change = before && after
        ? after.cents === before.cents ? null : after.cents > before.cents ? 'increased' : 'decreased'
        : before ? 'removed' : 'added';
      if (change && (change !== 'removed' || !candidateScopeOnly)) {
        const item = { code: (after ?? before).code, change, previous: decimal(before?.cents ?? null), candidate: decimal(after?.cents ?? null) };
        const delta = before && after ? decimal(after.cents - before.cents) : null;
        const line = [labels[change], safeCell(item.code), item.previous, item.candidate, delta]
          .map((value, index) => csv(index >= 2 ? value?.replace('.', ',') : value)).join(';') + '\n';
        counts[change] += 1;
        if (previews[change].length < 3) previews[change].push(item);
        await write(differences.gzip, line);
        if (manual && (legacy && before || manualCodes?.has((after ?? before).key))) { await write(manual.gzip, line); uncertain += 1; }
      }
      if (order <= 0) old = await oldRows.next();
      if (order >= 0) next = await newRows.next();
    }
    differences.gzip.end();
    manual?.gzip.end();
    await Promise.all([differences.done, manual?.done]);
    return { paths, summary: {
      compared_on: comparedOn, baseline_kind: baselineKind,
      added_count: counts.added, removed_count: counts.removed, increased_count: counts.increased, decreased_count: counts.decreased,
      excluded_count: receipt.excludedRows ?? 0,
      uncertain_manual_count: uncertain, manual_review_required: uncertain > 0,
      file_format: 'csv_gzip', preview_rows: Object.values(previews).flat(),
    } };
  } finally {
    differences.gzip.destroy();
    manual?.gzip.destroy();
    await Promise.allSettled([oldRows.return(), newRows.return(), differences.done, manual?.done]);
  }
}
