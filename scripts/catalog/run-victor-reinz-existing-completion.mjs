// This lane applies producer-verified observations to existing cards. Discovery has its own scheduler.
import { createHash } from 'node:crypto';
import { appendFile, readFile } from 'node:fs/promises';
import { parseArgs } from 'node:util';

const { values } = parseArgs({ options: {
  organization: { type: 'string' },
  manifest: { type: 'string' },
  receipts: { type: 'string' },
  apply: { type: 'boolean', default: false },
} });
const id = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
const part = /^\d{2}-\d{5}-\d{2}$/;
if (!id.test(values.organization ?? '') || !values.manifest || (values.apply && !values.receipts)) {
  throw new Error('Provide --organization and --manifest, plus --receipts for --apply.');
}
const manifest = await readFile(values.manifest, 'utf8');
const cards = JSON.parse(manifest);
if (!Array.isArray(cards) || new Set(cards.map(row => row.product_id)).size !== cards.length) {
  throw new Error('Expected a manifest of unique existing cards.');
}
for (const row of cards) {
  if (!id.test(row.product_id) || !part.test(row.product_code) || !Object.keys(row.fields ?? {}).length ||
      Object.keys(row.fields).some(field => !row.evidence?.[field])) {
    throw new Error('Each exact existing card requires one or more fields with manufacturer evidence.');
  }
}
console.log(JSON.stringify({ cards: cards.length, writesEnabled: values.apply }));
if (!values.apply) process.exit(0);

const endpoint = new URL('/rest/v1/rpc/complete_victor_reinz_existing_catalog', process.env.SUPABASE_URL);
const runId = createHash('sha256').update(JSON.stringify([endpoint.origin, values.organization, manifest])).digest('hex');
let receipts;
try {
  receipts = await readFile(values.receipts, 'utf8');
} catch (error) {
  if (error.code !== 'ENOENT') throw error;
  receipts = '';
}
let index = 0;
for (const line of receipts.trim().split('\n').filter(Boolean)) {
  const previous = JSON.parse(line);
  if (previous.runId !== runId || previous.offset !== index ||
      !Number.isInteger(previous.processed_cards) || previous.processed_cards < 1) {
    throw new Error('Receipts do not describe a contiguous run of this manifest.');
  }
  index += previous.processed_cards;
}
if (index > cards.length) throw new Error('Receipts exceed the verified manifest.');
const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
if (!key || endpoint.protocol !== 'https:') throw new Error('A secure catalogue database connection is required.');

async function apply(batch) {
  const response = await fetch(endpoint, {
    method: 'POST',
    headers: { apikey: key, Authorization: 'Bearer ' + key, 'Content-Type': 'application/json' },
    body: JSON.stringify({ input_org: values.organization, input_rows: batch }),
    signal: AbortSignal.timeout(50_000),
  });
  const result = await response.json();
  if (!response.ok) {
    const error = new Error('Catalog completion RPC failed (' + response.status + '): ' + String(result.code || 'unknown'));
    error.retryable = response.status >= 500 || ['57014', '40P01', '55P03'].includes(result.code);
    throw error;
  }
  if (result.processed_cards !== batch.length) throw new Error('Catalogue receipt does not match the submitted batch.');
  return result;
}

let limit = 90;
while (index < cards.length) {
  const batch = cards.slice(index, index + limit);
  try {
    const result = await apply(batch);
    await appendFile(values.receipts, JSON.stringify({ runId, offset: index, ...result }) + '\n', { mode: 0o600 });
    index += batch.length;
    console.log(JSON.stringify({ checked: index, total: cards.length }));
  } catch (error) {
    if (!error.retryable || limit <= 5) throw error;
    limit = Math.max(5, Math.floor(limit / 2));
  }
}
