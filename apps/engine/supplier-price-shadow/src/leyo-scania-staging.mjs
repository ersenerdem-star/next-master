import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { prepareLeyoWorkbook } from './leyo-price-workbook.mjs';
import { romanyStagingReview } from './romany-staging-review.mjs';

const staging = 'https://kaxsqafdevabkxofwdod.supabase.co';
const slug = 'scania';
const brand = 'Scania';
export const leyoScaniaTargets = new Map([[slug, {
  name: brand, supplier: '139c4256-92f1-4493-bc13-3dcdbca31b97', brand: 'ef62f70a-d5e5-4cab-891e-d98e7da4a16d',
}]]);

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const [object] = process.argv.slice(2);
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (process.env.SUPABASE_URL !== staging || process.env.NM_PRODUCTION_TARGET ||
      process.env.SUPPLIER_PRICE_TARGET_ENVIRONMENT === 'production' || !key ||
      !/^leyo-scania-[a-z0-9-]+\.json$/.test(object ?? '')) throw Error('LEYO_STAGING_TARGET_REQUIRED');

  const signal = AbortSignal.timeout(10 * 60_000);
  const endpoint = `${staging}/storage/v1/object/authenticated/supplier-release-review/${object}`;
  const response = await fetch(endpoint, {
    headers: { apikey: key, ...(key.startsWith('sb_secret_') ? {} : { Authorization: `Bearer ${key}` }) },
    redirect: 'error', signal,
  });
  if (!response.ok) throw Error(`LEYO_STAGING_SOURCE_${response.status}`);
  const { workbook, baseline, manifest, sourceDate, sha256 } = await response.json();
  if (!/^p-[0-9a-f-]{36}$/.test(manifest?.version ?? '') || manifest.kind !== 'published' ||
      !/^\d{4}-\d{2}-\d{2}$/.test(manifest.date) || !Number.isSafeInteger(manifest.rowCount) || manifest.rowCount < 1 ||
      typeof workbook !== 'string' || typeof baseline !== 'string' || workbook.length > 10_000_000 ||
      baseline.length > 10_000_000) throw Error('LEYO_STAGING_INVALID_INPUT');
  const file = Buffer.from(workbook, 'base64');
  if (createHash('sha256').update(file).digest('hex') !== sha256) throw Error('LEYO_STAGING_SOURCE_CHECKSUM');

  const root = await mkdtemp(join(tmpdir(), 'leyo-scania-'));
  try {
    const snapshot = join(root, slug, sha256);
    await mkdir(snapshot, { recursive: true, mode: 0o700 });
    const xlsx = join(snapshot, 'source.xlsx');
    await writeFile(xlsx, file, { mode: 0o600 });
    const receipt = await prepareLeyoWorkbook(xlsx, { brand, sourceDate, outputDirectory: join(snapshot, 'review') });
    if (!receipt.candidateRows) throw Error('LEYO_STAGING_NO_VALID_ROWS');
    await writeFile(join(snapshot, 'receipt.json'), JSON.stringify({ sha256, ...receipt }), { mode: 0o600 });
    await writeFile(join(root, slug, 'latest.json'), JSON.stringify({ sha256 }), { mode: 0o600 });
    const review = romanyStagingReview({
      ...process.env, ROMANY_STAGING_REVIEW_ENABLED: '1', ROMANY_CONFIRMED_FULL_LIST_SHA256: '',
      ROMANY_AUTOMATIC_IMPACT_ENABLED: '1',
    }, fetch, {
      reviewTargets: leyoScaniaTargets, verifyIdentity: true, sourceName: 'Leyo',
      suppliedBaseline: { slug, manifest, body: new Blob([Buffer.from(baseline, 'base64')]) },
    });
    await review(root, signal);
    const status = JSON.parse(await readFile(join(snapshot, 'staging-review.json'), 'utf8'));
    if (!status.releaseId || status.published !== false) throw Error('LEYO_STAGING_QUEUE_UNCONFIRMED');
    console.log(JSON.stringify({ stage: 'leyo-scania-staging', candidateRows: receipt.candidateRows,
      duplicates: receipt.duplicateCodes, conflicts: receipt.conflictingCodes, ...status }));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}
