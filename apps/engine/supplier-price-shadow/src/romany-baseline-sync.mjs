import { once } from 'node:events';
import { createWriteStream, openAsBlob } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { createGzip } from 'node:zlib';
import { normalizeRomanyCode } from './romany-brand-code.mjs';

const production = 'https://zjgueqijumzlfioihnkt.supabase.co';
const bucket = 'supplier-release-review';
const sources = ['nissens', 'vag', 'mercedes'];
const versionFormat = /^(?:p-[\da-f-]{36}|l-\d{4}-\d{2}-\d{2}-\d+-\d+|f-\d{4}-\d{2}-\d{2})$/;
const dateFormat = /^\d{4}-\d{2}-\d{2}$/;
export const baselineObject = (slug, version) => `baselines/live/${slug}/${version}.tsv.gz`;
const manifestObject = slug => `baselines/live/${slug}/manifest.json`;
const storagePath = (object, authenticated = false) =>
  `/storage/v1/object/${authenticated ? 'authenticated/' : ''}${bucket}/${object}`;

function validManifest(value) {
  return value && versionFormat.test(value.version) && dateFormat.test(value.date) &&
    (value.kind === 'published' ? value.version.startsWith('p-') :
      value.kind === 'legacy' ? value.version.startsWith('l-') : value.kind === 'first' && value.version.startsWith('f-') && value.rowCount === 0) &&
    Number.isSafeInteger(value.rowCount) && value.rowCount >= 0;
}


export function createRomanyBaselineSync(requestStage, fetchProduction = fetch, sourceList = sources) {
  return async (signal) => {
    const config = await requestStage('/rest/v1/romany_production_baseline_config?singleton=eq.true&select=reader_secret,production_public_key',
      { method: 'GET', signal });
    if (!config.ok) throw Error(`ROMANY_BASELINE_CONFIG_${config.status}`);
    const [credential] = await config.json();
    if (!/^[\da-f]{64}$/.test(credential?.reader_secret ?? '') ||
        !/^(?:eyJ|sb_publishable_)/.test(credential?.production_public_key ?? '')) throw Error('ROMANY_BASELINE_CONFIG_INVALID');

    async function readProduction(body) {
      for (let attempt = 1; ; attempt += 1) {
        let response;
        try {
          response = await fetchProduction(production + '/rest/v1/rpc/read_romany_comparison_snapshot', {
            method: 'POST', headers: {
              apikey: credential.production_public_key, 'x-romany-baseline-key': credential.reader_secret,
              'content-type': 'application/json',
            },
            body: JSON.stringify(body), redirect: 'error',
            signal: AbortSignal.any([signal, AbortSignal.timeout(30_000)]),
          });
          if (response.ok) return await response.json();
        } catch (error) {
          if (attempt === 3 || signal.aborted) throw error;
        }
        if (response) {
          await response.body?.cancel();
          if (attempt === 3 || (response.status < 500 && response.status !== 429)) {
            throw Error(`ROMANY_BASELINE_SOURCE_${response.status}`);
          }
        }
        await delay(attempt * 1000, undefined, { signal });
      }
    }

    async function writeObject(path, body, type) {
      const response = await requestStage(storagePath(path), {
        body, contentType: type, additionalHeaders: { 'x-upsert': 'true' }, signal,
      });
      if (!response.ok) throw Error(`ROMANY_BASELINE_STORAGE_${response.status}`);
    }

    async function download(slug, manifest) {
      const temp = await mkdtemp(join(tmpdir(), 'romany-production-baseline-'));
      const path = join(temp, 'baseline.tsv.gz');
      const gzip = createGzip();
      const done = pipeline(gzip, createWriteStream(path, { mode: 0o600, flags: 'wx' }), { signal });
      done.catch(() => {});
      try {
        let after = '';
        let count = 0;
        while (count < manifest.rowCount) {
          const rows = await readProduction({ input_source: slug, input_version: manifest.version, input_after_code: after });
          if (!Array.isArray(rows) || rows.length === 0 || rows.length > 16000) throw Error('ROMANY_BASELINE_ROW_COUNT');
          for (const [key, code, cents] of rows) {
            if (typeof key !== 'string' || typeof code !== 'string' || !key || key.length > 200 ||
                /[\r\n\t]/.test(code) || key !== normalizeRomanyCode(code, slug) ||
                Buffer.compare(Buffer.from(after), Buffer.from(key)) >= 0 ||
                !Number.isSafeInteger(cents) || cents <= 0) throw Error('ROMANY_BASELINE_ROW_INVALID');
            if (!gzip.write(`${key}\t${code}\t${cents}\n`)) await once(gzip, 'drain');
            after = key;
          }
          count += rows.length;
        }
        gzip.end();
        await done;
        if (count !== manifest.rowCount) throw Error('ROMANY_BASELINE_ROW_COUNT');
        const object = await openAsBlob(path, { type: 'application/gzip' });
        if (object.size > 20_000_000) throw Error('ROMANY_BASELINE_SIZE');
        await writeObject(baselineObject(slug, manifest.version), object, 'application/gzip');
        const latest = await readProduction({ input_source: slug });
        if (!validManifest(latest) || latest.version !== manifest.version || latest.rowCount !== count) {
          throw Error('ROMANY_BASELINE_VERSION_CHANGED');
        }
        await writeObject(manifestObject(slug),
          new Blob([JSON.stringify(manifest)], { type: 'application/json' }), 'application/json');
      } finally {
        gzip.destroy();
        await done.catch(() => {});
        await rm(temp, { recursive: true, force: true });
      }
    }

    const usable = new Map();
    for (const slug of sourceList) {
      signal.throwIfAborted();
      try {
        const current = await readProduction({ input_source: slug });
        if (!validManifest(current)) throw Error('ROMANY_BASELINE_MANIFEST_INVALID');
        const saved = await requestStage(storagePath(manifestObject(slug), true), { method: 'GET', signal });
        if (!saved.ok && ![400, 404].includes(saved.status)) throw Error(`ROMANY_BASELINE_MANIFEST_${saved.status}`);
        const previous = saved.ok ? await saved.json() : null;
        const unchanged = validManifest(previous) && previous.version === current.version && previous.rowCount === current.rowCount;
        if (!unchanged) await download(slug, current);
        usable.set(slug, unchanged ? previous : current);
        console.log(JSON.stringify({ stage: 'romany-baseline', brand: slug, status: unchanged ? 'unchanged' : 'refreshed',
          rows: current.rowCount, published: false }));
      } catch (error) {
        const code = /^ROMANY_BASELINE_[A-Z0-9_]+$/.test(error.message) ? error.message : 'ROMANY_BASELINE_SYNC_FAILED';
        console.log(JSON.stringify({ stage: 'romany-baseline', brand: slug, status: 'needs_attention', error: code, published: false }));
      }
    }
    return usable;
  };
}
