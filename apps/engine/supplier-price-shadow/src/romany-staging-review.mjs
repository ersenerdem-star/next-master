import { createHash } from 'node:crypto';
import { createReadStream, openAsBlob } from 'node:fs';
import { mkdtemp, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { baselineDate, prepareRomanyImpact } from './romany-price-impact.mjs';
import { baselineObject, createRomanyBaselineSync } from './romany-baseline-sync.mjs';

const origin = 'https://kaxsqafdevabkxofwdod.supabase.co';
const org = 'b0000000-0000-4000-8000-000000000001';
const actor = 'c945231b-af64-486d-8ac4-f733ec906bd2';
const bucket = 'supplier-price-imports';
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const sha = /^[0-9a-f]{64}$/;
// The original workbooks below already passed the same staging workflow.
const previouslyReviewed = new Map([
  ['5a36b6b7395554f7e8b88b5c96605e35a792962e2aef743a56c25d88c839ee29', '39fe2b58-f6b5-473e-9664-9d3ff8403fbc'],
  ['bf70ca2a441cc13c8c16a0904a5bfc9e491f9d3938d400d98d4a5aab935d3498', '89f4b2d3-a0e4-4edb-ae81-dc34f1c728a5'],
  ['38276c0afcde57923afd0bcc34e82338e3c031767b1ed7888c56b14a18b7cb5e', '9dd916d0-a38d-47ee-a06e-3df0acb7c67f'],
]);
const targets = new Map([
  ['nissens', { name: 'Nissens', supplier: 'b0261209-0000-4000-8000-000000000001', brand: 'b0261209-0000-4000-8000-000000000002' }],
  ['vag', { name: 'VAG', supplier: 'b0261209-0000-4000-8000-000000000003', brand: 'b0261209-0000-4000-8000-000000000004' }],
  ['mercedes', { name: 'Mercedes-Benz', supplier: 'b0261209-0000-4000-8000-000000000003', brand: 'b0261209-0000-4000-8000-000000000005' }],
]);

async function readJson(file) {
  try { return JSON.parse(await readFile(file, 'utf8')); }
  catch (error) { if (error.code !== 'ENOENT') throw error; return null; }
}

async function hashFile(path) {
  const digest = createHash('sha256');
  for await (const chunk of createReadStream(path)) digest.update(chunk);
  return digest.digest('hex');
}

export function romanyStagingReview(env, fetchRequest = fetch, { reviewTargets = targets, verifyIdentity = false, retryArchived = false, suppliedBaseline, firstList = false, sourceName = 'Romany' } = {}) {
  if (env.ROMANY_STAGING_REVIEW_ENABLED !== '1') return null;
  if (env.SUPABASE_URL !== origin || !env.SUPABASE_SERVICE_ROLE_KEY || env.NM_PRODUCTION_TARGET ||
      env.SUPPLIER_PRICE_TARGET_ENVIRONMENT === 'production') throw Error('ROMANY_REVIEW_STAGING_TARGET_REQUIRED');
  const confirmedFullLists = new Set((env.ROMANY_CONFIRMED_FULL_LIST_SHA256 ?? '').split(/[\s,]+/).filter(value => sha.test(value)));
  const automaticImpact = env.ROMANY_AUTOMATIC_IMPACT_ENABLED !== '0';
  const syncBaselines = suppliedBaseline
    ? async () => new Map([[suppliedBaseline.slug, suppliedBaseline.manifest]])
    : automaticImpact && env.ROMANY_LIVE_BASELINE_ENABLED !== '0'
      ? createRomanyBaselineSync(request, fetchRequest, [...new Set([...reviewTargets].map(([slug, target]) => target.baseline ?? slug))])
      : null;
  const key = env.SUPABASE_SERVICE_ROLE_KEY;
  const headers = { apikey: key, ...(key.startsWith('sb_secret_') ? {} : { Authorization: `Bearer ${key}` }) };

  async function request(path, { method = 'POST', body, contentType = 'application/json', signal, additionalHeaders = {} } = {}) {
    const result = await fetchRequest(origin + path, {
      method, headers: { ...headers, ...(body ? { 'content-type': contentType } : {}), ...(body instanceof Blob ? { 'x-upsert': 'false' } : {}), ...additionalHeaders },
      ...(body ? { body: body instanceof Blob ? body : JSON.stringify(body) } : {}),
      redirect: 'error', signal: AbortSignal.any([signal, AbortSignal.timeout(120_000)]),
    });
    return result;
  }

  async function rpc(name, body, signal) {
    const result = await request(`/rest/v1/rpc/${name}`, { body, signal });
    const json = await result.json().catch(() => ({}));
    if (!result.ok) throw Error(result.status === 409 ? 'ROMANY_REVIEW_EXISTING_SOURCE' : `ROMANY_REVIEW_RPC_${result.status}`);
    return json;
  }

  async function recordImpact({ slug, path, receipt, releaseId, confirmedFullList, manifest, signal }) {
    const metadataPath = '/rest/v1/supplier_release_review_impacts';
    const existing = await request(`${metadataPath}?release_id=eq.${releaseId}&select=release_id`, { method: 'GET', signal });
    if (!existing.ok) throw Error(`ROMANY_REVIEW_IMPACT_${existing.status}`);
    if ((await existing.json()).length) return;
    const dir = await mkdtemp(join(tmpdir(), 'romany-price-impact-'));
    try {
      const destination = 'supplier-release-review';
      const impact = await calculateImpact({ slug, path, receipt, manifest, dir, signal });
      for (const [kind, filePath] of Object.entries(impact.paths)) {
        if (!filePath || (kind === 'manual' && !impact.summary.uncertain_manual_count)) continue;
        const name = kind === 'manual' ? 'manual-review' : 'differences';
        const file = await openAsBlob(filePath, { type: 'application/gzip' });
        if (file.size > 20_000_000) throw Error('ROMANY_REVIEW_IMPACT_FILE_LIMIT');
        const uploaded = await request(`/storage/v1/object/${destination}/${releaseId}/${name}.csv.gz`, {
          body: file, contentType: 'application/gzip', additionalHeaders: { 'x-upsert': 'true' }, signal,
        });
        if (!uploaded.ok) throw Error(`ROMANY_REVIEW_IMPACT_STORAGE_${uploaded.status}`);
      }
      const result = await request(`${metadataPath}?on_conflict=release_id`, {
        body: { ...impact.summary, release_id: releaseId, scope_review_required: !confirmedFullList,
          ...(manifest && { baseline_version: manifest.version }) },
        additionalHeaders: { Prefer: 'resolution=ignore-duplicates,return=minimal' }, signal,
      });
      if (!result.ok) throw Error(`ROMANY_REVIEW_IMPACT_${result.status}`);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }

  async function calculateImpact({ slug, path, receipt, manifest, dir, signal }) {
    let baseline;
    if (suppliedBaseline?.slug === slug) {
      baseline = suppliedBaseline.body.stream();
    } else {
      const key = manifest ? baselineObject(reviewTargets.get(slug)?.baseline ?? slug, manifest.version) : `baselines/${baselineDate}/${slug}.tsv.gz`;
      const response = await request(`/storage/v1/object/authenticated/supplier-release-review/${key}`, { method: 'GET', signal });
      if (!response.ok || !response.body) throw Error(`ROMANY_REVIEW_BASELINE_${response.status}`);
      baseline = response.body;
    }
    return prepareRomanyImpact({
      slug, baseline, candidate: path, receipt, directory: dir, signal, manualCodes: suppliedBaseline?.manualCodes,
      candidateScopeOnly: Boolean(reviewTargets.get(slug)?.baseline),
      ...(manifest && { expectedBaseline: manifest.rowCount, baselineKind: manifest.kind, comparedOn: manifest.date }),
    });
  }

  async function requireMatchingBaseline({ slug, path, receipt, manifest, signal }) {
    if (!manifest) throw Error('ROMANY_REVIEW_BASELINE_NOT_CURRENT');
    const dir = await mkdtemp(join(tmpdir(), 'romany-identity-check-'));
    try {
      const { summary } = await calculateImpact({ slug, path, receipt, manifest, dir, signal });
      if ((sourceName === 'Romany' || firstList && sourceName === 'Leyo') && manifest.rowCount === 0 &&
          summary.added_count === receipt.candidateRows) return summary;
      // Two source files cover only manufacturer fluid SKUs. Their verified workbook profiles
      // identify the brand independently of how many all-brand prices the subset overlaps.
      if (reviewTargets.get(slug)?.baseline) return summary;
      const matched = manifest.rowCount - summary.removed_count;
      if (matched < Math.ceil(manifest.rowCount / 2) || matched < Math.ceil(receipt.candidateRows / 2)) {
        console.log(JSON.stringify({ stage: 'romany-identity', brand: slug, matched, baselineRows: manifest.rowCount,
          candidateRows: receipt.candidateRows, published: false }));
        throw Error('ROMANY_REVIEW_BRAND_IDENTITY_UNCONFIRMED');
      }
      return summary;
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }

  async function equivalentStagingReview(checksum, target, receipt, manifest, signal) {
    const query = new URLSearchParams({
      select: 'release_id,supplier_price_releases!inner(id)',
      organization_id: 'eq.' + org, checksum_sha256: 'eq.' + checksum, status: 'eq.uploaded',
      'supplier_price_releases.supplier_id': 'eq.' + target.supplier,
      'supplier_price_releases.brand_id': 'eq.' + target.brand,
      'supplier_price_releases.total_rows': 'eq.' + receipt.candidateRows,
      'supplier_price_releases.status': 'in.(uploaded,parsing,validated)',
      limit: '5',
    });
    const response = await request('/rest/v1/supplier_price_upload_sessions?' + query, { method: 'GET', signal });
    if (!response.ok) throw Error('ROMANY_REVIEW_EQUIVALENT_LOOKUP');
    for (const { release_id: id } of await response.json()) {
      if (!uuid.test(id)) continue;
      const response = await request('/rest/v1/supplier_release_review_impacts?release_id=eq.' + id +
        '&select=baseline_kind,baseline_version', { method: 'GET', signal });
      if (!response.ok) throw Error('ROMANY_REVIEW_EQUIVALENT_LOOKUP');
      const [impact] = await response.json();
      if (impact && (impact.baseline_version === manifest?.version ||
          (manifest?.kind === 'first' && manifest.rowCount === 0 && impact.baseline_kind === 'first'))) {
        return { status: 'already_reviewed_in_staging', releaseId: id, published: false };
      }
    }
    throw Error('ROMANY_REVIEW_EXISTING_SOURCE');
  }

  async function reviewSnapshot(root, slug, target, fileSha, baselines, signal) {
    const snapshot = join(root, fileSha);
    const receipt = await readJson(join(snapshot, 'receipt.json'));
    const reviewFile = join(snapshot, 'staging-review.json');
    if (!receipt || receipt.brand !== target.name || receipt.sha256 !== fileSha) return;
    const previous = await readJson(reviewFile);
    const confirmedFullList = !target.baseline && confirmedFullLists.has(fileSha) && !receipt.requiresReview;
    const manifest = baselines?.get(target.baseline ?? slug);
    const reconsider = (previous?.status === 'held_for_source_review' &&
      (automaticImpact || (previous.reason === 'full_list_unconfirmed' && confirmedFullList))) ||
      (previous?.status === 'unchanged_against_romany' && manifest && previous.baselineVersion !== manifest.version);
    if (previous && !reconsider) return;
    const known = previouslyReviewed.get(fileSha);
    let review;
    if (known) {
      review = { status: 'already_reviewed_in_staging', releaseId: known, published: false };
    } else if (!receipt.candidateRows || (!automaticImpact && receipt.requiresReview)) {
      review = { status: 'held_for_source_review', published: false };
    } else if (!confirmedFullList && !automaticImpact) {
      review = { status: 'held_for_source_review', reason: 'full_list_unconfirmed', published: false };
    } else {
      if (syncBaselines && !manifest) throw Error('ROMANY_REVIEW_BASELINE_NOT_CURRENT');
      const path = join(snapshot, 'review', 'candidate.csv');
      const impact = verifyIdentity ? await requireMatchingBaseline({ slug, path, receipt, manifest, signal }) : null;
      const unchanged = slug.startsWith('folder-') && impact && !receipt.hasMoq && !receipt.requiresReview &&
        ![impact.added_count, impact.removed_count, impact.increased_count, impact.decreased_count].some(Boolean);
      if (unchanged) {
        review = { status: 'unchanged_against_romany', baselineVersion: manifest.version, published: false };
      } else {
        const file = await openAsBlob(path, { type: 'text/csv' });
        // Large candidates are retained for explicit review instead of retrying impossible uploads.
        if (file.size > 50_000_000) throw Error('ROMANY_REVIEW_FILE_LIMIT');
        const checksum = await hashFile(path);
        const session = await rpc('start_supplier_price_verified_upload_session', {
          input_organization_id: org, input_actor_id: actor, input_supplier_id: target.supplier, input_brand_id: target.brand,
          input_file_name: `${sourceName}-${target.name}-${receipt.sourceDate}.csv`, input_content_type: 'text/csv', input_total_bytes: file.size,
          input_checksum_sha256: checksum, input_idempotency_key: verifyIdentity
            ? `${sourceName.toLowerCase()}-source:${slug}:${fileSha}:${checksum}` : `romany-source:${fileSha}:${checksum}`,
          input_mode: confirmedFullList ? 'replace' : 'merge', input_source_date: receipt.sourceDate,
        }, signal).catch(async error => {
          if (error.message !== 'ROMANY_REVIEW_EXISTING_SOURCE' || !verifyIdentity || sourceName !== 'Romany') throw error;
          review = await equivalentStagingReview(checksum, target, receipt, manifest, signal);
          return null;
        });
        if (session) {
          if (!uuid.test(session.session_id ?? '') || !uuid.test(session.release_id ?? '') || session.storage_bucket !== bucket ||
              !session.storage_object_path?.startsWith(`${org}/supplier-price/${session.session_id}/`)) throw Error('ROMANY_REVIEW_SCOPE');
          const objectPath = session.storage_object_path.split('/').map(encodeURIComponent).join('/');
          const storagePath = `/storage/v1/object/${bucket}/${objectPath}`;
          const upload = await request(storagePath, { body: file, contentType: 'text/csv', signal });
          if (!upload.ok) {
            const existing = await request(`/storage/v1/object/authenticated/${bucket}/${objectPath}`, { method: 'GET', signal });
            if (!existing.ok || createHash('sha256').update(Buffer.from(await existing.arrayBuffer())).digest('hex') !== checksum) {
              throw Error(`ROMANY_REVIEW_STORAGE_${upload.status}`);
            }
          }
          if (automaticImpact) await recordImpact({ slug, path, receipt, releaseId: session.release_id, confirmedFullList, manifest, signal });
          const link = await request('/auth/v1/admin/generate_link', {
            body: { type: 'magiclink', email: 'staging-test-20261006@example.com' }, signal,
          });
          if (!link.ok) throw Error('ROMANY_REVIEW_AUTH_LINK');
          const { hashed_token: tokenHash } = await link.json();
          const auth = await request('/auth/v1/verify', { body: { type: 'magiclink', token_hash: tokenHash }, signal });
          if (!auth.ok) throw Error('ROMANY_REVIEW_AUTH_VERIFY');
          const { access_token: token } = await auth.json();
          const claims = JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString());
          if (claims.sub !== actor || claims.iss !== `${origin}/auth/v1` || !uuid.test(claims.session_id ?? '')) throw Error('ROMANY_REVIEW_AUTH_SCOPE');
          const queued = await rpc('request_supplier_price_upload_verification', {
            input_session_id: session.session_id, input_actor_id: actor, input_organization_id: org,
            input_auth_session_id: claims.session_id, input_token_iat: claims.iat, input_token_exp: claims.exp,
          }, signal);
          if (queued.release_id !== session.release_id || queued.published !== false) throw Error('ROMANY_REVIEW_QUEUE_SCOPE');
          review = { status: queued.status, releaseId: session.release_id, published: false };
        }
      }
    }
    if (reconsider) {
      const updatedReview = join(snapshot, 'staging-review.pending.json');
      await writeFile(updatedReview, JSON.stringify(review), { mode: 0o600 });
      await rename(updatedReview, reviewFile);
    } else {
      await writeFile(reviewFile, JSON.stringify(review), { mode: 0o600, flag: 'wx' });
    }
    console.log(JSON.stringify({ stage: 'romany-staging-review', brand: target.name, ...review }));
  }

  function reportReviewError(brand, error) {
    const code = /^ROMANY_REVIEW_[A-Z0-9_]+$/.test(error.message) ? error.message : 'ROMANY_REVIEW_FAILED';
    console.log(JSON.stringify({ stage: 'romany-staging-review', brand, status: 'needs_attention', error: code, published: false }));
  }

  return async (directory, signal) => {
    const baselines = syncBaselines && await syncBaselines(signal).catch(() => {
      console.log(JSON.stringify({ stage: 'romany-baseline', status: 'needs_attention', error: 'ROMANY_BASELINE_CONFIG_UNAVAILABLE', published: false }));
      return new Map();
    });
    for (const [slug, target] of reviewTargets) {
      signal.throwIfAborted();
      try {
        const root = join(directory, target.archive ?? slug);
        const current = await readJson(join(root, 'latest.json'));
        if (!sha.test(current?.sha256 ?? '')) continue;
        const snapshots = new Set([current.sha256]);
        if (retryArchived && !slug.startsWith('folder-')) {
          for (const entry of await readdir(root, { withFileTypes: true })) {
            if (entry.isDirectory() && sha.test(entry.name)) snapshots.add(entry.name);
          }
        }
        for (const fileSha of snapshots) {
          signal.throwIfAborted();
          try {
            await reviewSnapshot(root, slug, target, fileSha, baselines, signal);
          } catch (error) {
            reportReviewError(target.name, error);
          }
        }
      } catch (error) {
        reportReviewError(target.name, error);
      }
    }
  };
}
