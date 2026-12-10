import assert from 'node:assert/strict';
import { test } from 'node:test';
import { gzipSync } from 'node:zlib';
import {
  parseVictorReinzSparetoSitemap,
  runVictorReinzSparetoSitemap,
} from '../../netlify/functions/catalog-victor-reinz-spareto-sitemap.mts';

const root = 'https://spareto.com/sitemaps/spareto.com/products/';
const indexUrl = root + 'sitemap.xml.gz';
const first = root + 'sitemap1.xml.gz';
const second = root + 'sitemap2.xml.gz';
const exact = 'https://spareto.com/products/reinz-gasket-cylinder-head/61-53350-00';
const alias = 'https://spareto.com/products/reinz-cylinder-head-gasket/61-53350-00';
const org = '00000000-0000-0000-0000-000000000001';
const token = '00000000-0000-0000-0000-000000000002';
const now = () => Date.parse('2026-12-10T12:00:00Z');

function xml(kind: 'index' | 'shard', locations: string[]) {
  const [container, entry] = kind === 'index' ? ['sitemapindex', 'sitemap'] : ['urlset', 'url'];
  return `<?xml version="1.0" encoding="UTF-8"?>
<${container} xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
  ${locations.map(url => `<${entry}><loc>${url}</loc><lastmod>2026-12-09</lastmod></${entry}>`).join('\n  ')}
</${container}>\n`;
}

function database(claim: unknown, permit = { granted: true } as Record<string, unknown>) {
  const calls: Array<{ name: string; args: Record<string, unknown> }> = [];
  return {
    calls,
    async rpc(name: string, args: Record<string, unknown>) {
      calls.push({ name, args });
      if (name === 'claim_catalog_victor_reinz_spareto_sitemap') return { data: claim, error: null };
      if (name === 'acquire_catalog_source_request') return { data: permit, error: null };
      if (name === 'checkpoint_catalog_victor_reinz_spareto_sitemap') return { data: true, error: null };
      assert.fail(`Unexpected RPC ${name}`);
    },
  };
}

test('reads ordered gzip shard URLs and preserves distinct exact product links for DB ambiguity checks', () => {
  assert.deepEqual(parseVictorReinzSparetoSitemap(gzipSync(xml('index', [second, first])), 'index'), {
    shards: [second, first], links: null,
  });
  assert.deepEqual(parseVictorReinzSparetoSitemap(Buffer.from(xml('shard', [
    exact,
    alias,
    exact,
    exact + '?tracking=1',
    exact.replace('spareto.com', 'elsewhere.example'),
    exact.replace('reinz-', 'other-brand-'),
    exact.replace('61-53350-00', '615335000'),
  ])), 'shard'), {
    shards: null,
    links: [{ code: '61-53350-00', sourceUrl: exact }, { code: '61-53350-00', sourceUrl: alias }],
  });
});

test('rejects wrong, invalid, repeated or oversized sitemap indexes and malformed shard documents', () => {
  assert.throws(() => parseVictorReinzSparetoSitemap(Buffer.from(xml('index', [first, first])), 'index'), /INDEX_SCOPE_INVALID/);
  assert.throws(() => parseVictorReinzSparetoSitemap(Buffer.from(xml('index', [first.replace('spareto.com', 'example.com')])), 'index'), /INDEX_SCOPE_INVALID/);
  assert.throws(() => parseVictorReinzSparetoSitemap(Buffer.from(xml('index', Array.from({ length: 129 }, (_, i) => root + `sitemap${i + 1}.xml.gz`))), 'index'), /ENTRY_LIMIT/);
  assert.throws(() => parseVictorReinzSparetoSitemap(Buffer.from('<html>error</html>'), 'shard'), /XML_INVALID/);
  assert.throws(() => parseVictorReinzSparetoSitemap(Buffer.from(xml('shard', [exact]).replace('</url>', '')), 'shard'), /XML_INVALID/);
  assert.throws(() => parseVictorReinzSparetoSitemap(Buffer.from([0x1f, 0x8b, 0]), 'index'), /GZIP_INVALID/);
});

test('leases and checkpoints a single index request using the shared Spareto budget', async () => {
  const db = database({ organization_id: org, token, kind: 'index', url: indexUrl });
  const responses: string[] = [];
  const sender: typeof fetch = async (url, init) => {
    responses.push(String(url));
    assert.equal(init?.redirect, 'manual');
    assert.equal(init?.credentials, 'omit');
    return new Response(gzipSync(xml('index', [first, second])));
  };
  assert.deepEqual(await runVictorReinzSparetoSitemap(db, sender, now), {
    status: 'indexed', kind: 'index', shards: 2, links: 0,
  });
  assert.deepEqual(responses, [indexUrl]);
  assert.deepEqual(db.calls[1].args, { input_group: 'spareto' });
  assert.deepEqual(db.calls[2].args, {
    input_org: org, input_token: token, input_url: indexUrl, input_shards: [first, second],
    input_links: null, input_error: null, input_retry_at: null,
  });
});

test('preserves retry time when the current budget disallows a source request', async () => {
  const retryAt = '2026-12-10T13:00:00.000Z';
  const db = database({ organization_id: org, token, kind: 'shard', url: first }, {
    granted: false, retryAt, retryAfterMs: 3600000,
  });
  const sender: typeof fetch = async () => assert.fail('budget denial must stop source request');
  assert.deepEqual(await runVictorReinzSparetoSitemap(db, sender, now), {
    status: 'deferred', error: 'CATALOG_SOURCE_BUDGET_WAIT', kind: 'shard',
  });
  assert.deepEqual(db.calls[2].args, {
    input_org: org, input_token: token, input_url: first, input_shards: null, input_links: null,
    input_error: 'CATALOG_SOURCE_BUDGET_WAIT', input_retry_at: retryAt,
  });
});

test('parks access denials, redirects and malformed bodies and retains the cursor on a transient failure', async () => {
  for (const [expected, status, body] of [
    ['SPARETO_SITEMAP_HTTP_403', 403, ''],
    ['SPARETO_SITEMAP_HTTP_302', 302, ''],
    ['SPARETO_SITEMAP_HTTP_206', 206, xml('shard', [exact])],
    ['SPARETO_SITEMAP_XML_INVALID', 200, '<html>error</html>'],
    ['SPARETO_SITEMAP_HTTP_502', 502, ''],
  ] as const) {
    const db = database({ organization_id: org, token, kind: 'shard', url: first });
    const sender: typeof fetch = async () => new Response(body, { status });
    const outcome = await runVictorReinzSparetoSitemap(db, sender, now);
    const retryAt = status === 502 ? '2026-12-10T12:05:00.000Z' : null;
    assert.equal(outcome.status, retryAt ? 'deferred' : 'blocked');
    assert.equal(db.calls[2].args.input_error, expected);
    assert.equal(db.calls[2].args.input_retry_at, retryAt);
    assert.equal(db.calls[2].args.input_links, null);
  }
});

test('never fetches an unexpected claim URL or sends a budget request when no work is due', async () => {
  const sender: typeof fetch = async () => assert.fail('unexpected source request');
  const idle = database(null);
  assert.deepEqual(await runVictorReinzSparetoSitemap(idle, sender, now), { status: 'idle' });
  assert.equal(idle.calls.length, 1);
  const rejected = database({ organization_id: org, token, kind: 'index', url: first });
  assert.equal((await runVictorReinzSparetoSitemap(rejected, sender, now)).status, 'blocked');
  assert.equal(rejected.calls.length, 2);
  assert.equal(rejected.calls[1].args.input_error, 'SPARETO_SITEMAP_CLAIM_SCOPE_INVALID');
});
