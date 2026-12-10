import { gunzipSync } from 'node:zlib';
import type { Config } from '@netlify/functions';
import { createClient } from '@supabase/supabase-js';
import { supplierCatalogTarget } from './_shared/catalog/supplier-enrichment-worker.mts';
import { budgetedCatalogFetch, CatalogSourceDeferred } from './_shared/catalog/source-request-budget.mts';

const sitemapIndex = 'https://spareto.com/sitemaps/spareto.com/products/sitemap.xml.gz';
const shardUrl = /^https:\/\/spareto\.com\/sitemaps\/spareto\.com\/products\/sitemap[1-9][0-9]{0,2}\.xml\.gz$/;
const productUrl = /^https:\/\/spareto\.com\/products\/reinz-[a-z0-9-]+\/([0-9]{2}-[0-9]{5}-[0-9]{2})$/;
const compressedLimit = 12 * 1024 * 1024;
const xmlLimit = 50 * 1024 * 1024;
const maxShards = 128;
const maxLinks = 6000;
const maxSitemapEntries = 50000;

type SitemapKind = 'index' | 'shard';
type Link = { code: string; sourceUrl: string };
type SitemapReceipt = { shards: string[]; links: null } | { shards: null; links: Link[] };
type SitemapDb = {
  rpc(name: string, args: Record<string, unknown>): PromiseLike<{ data: any; error: any }>;
};

class SitemapFailure extends Error {
  readonly transient: boolean;

  constructor(code: string, transient = false) {
    super(code);
    this.transient = transient;
  }
}

function sitemapLocations(xml: string, kind: SitemapKind): string[] {
  const root = kind === 'index' ? 'sitemapindex' : 'urlset';
  const entry = kind === 'index' ? 'sitemap' : 'url';
  const opening = new RegExp(`^\\s*(?:<\\?xml\\s+[^<>]*\\?>\\s*)?<${root}(?:\\s+[^<>]*)?>\\s*`).exec(xml);
  const closing = new RegExp(`</${root}>\\s*$`).exec(xml);
  if (!opening || !closing || closing.index < opening[0].length) throw new SitemapFailure('SPARETO_SITEMAP_XML_INVALID');

  const entries = new RegExp(`<${entry}>\\s*<loc>\\s*([^<>]+?)\\s*</loc>([\\s\\S]*?)</${entry}>\\s*`, 'y');
  entries.lastIndex = opening[0].length;
  const locations: string[] = [];
  const maximum = kind === 'index' ? maxShards : maxSitemapEntries;
  while (entries.lastIndex < closing.index) {
    const matched = entries.exec(xml);
    if (!matched || entries.lastIndex > closing.index || /<\/?(?:loc|url|sitemap)(?:\s|>)/.test(matched[2])) {
      throw new SitemapFailure('SPARETO_SITEMAP_XML_INVALID');
    }
    locations.push(matched[1]);
    if (locations.length > maximum) throw new SitemapFailure('SPARETO_SITEMAP_ENTRY_LIMIT');
  }
  if (locations.length === 0) throw new SitemapFailure('SPARETO_SITEMAP_XML_EMPTY');
  return locations;
}

export function parseVictorReinzSparetoSitemap(body: Buffer, kind: SitemapKind): SitemapReceipt {
  let bytes = body;
  if (body[0] === 0x1f && body[1] === 0x8b) {
    try {
      bytes = gunzipSync(body, { maxOutputLength: xmlLimit });
    } catch {
      throw new SitemapFailure('SPARETO_SITEMAP_GZIP_INVALID');
    }
  }
  if (bytes.length > xmlLimit) throw new SitemapFailure('SPARETO_SITEMAP_XML_LIMIT');
  let xml: string;
  try {
    xml = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    throw new SitemapFailure('SPARETO_SITEMAP_XML_INVALID');
  }
  const locations = sitemapLocations(xml, kind);

  if (kind === 'index') {
    if (locations.some(url => !shardUrl.test(url)) || new Set(locations).size !== locations.length) {
      throw new SitemapFailure('SPARETO_SITEMAP_INDEX_SCOPE_INVALID');
    }
    return { shards: locations, links: null };
  }
  const links: Link[] = [];
  for (const sourceUrl of new Set(locations)) {
    const code = productUrl.exec(sourceUrl)?.[1];
    if (code && sourceUrl.length <= 250) links.push({ code, sourceUrl });
    if (links.length > maxLinks) throw new SitemapFailure('SPARETO_SITEMAP_LINK_LIMIT');
  }
  return { shards: null, links };
}

async function readSitemapResponse(response: Response) {
  if (response.status !== 200) {
    await response.body?.cancel().catch(() => {});
    throw new SitemapFailure(`SPARETO_SITEMAP_HTTP_${response.status}`, response.status === 408 || response.status >= 500);
  }
  if (Number(response.headers.get('content-length')) > compressedLimit) {
    await response.body?.cancel().catch(() => {});
    throw new SitemapFailure('SPARETO_SITEMAP_RESPONSE_LIMIT');
  }
  const reader = response.body?.getReader();
  if (!reader) throw new SitemapFailure('SPARETO_SITEMAP_RESPONSE_INVALID');
  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      length += value.byteLength;
      if (length > compressedLimit) throw new SitemapFailure('SPARETO_SITEMAP_RESPONSE_LIMIT');
      chunks.push(value);
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
  return Buffer.concat(chunks, length);
}

export async function runVictorReinzSparetoSitemap(db: SitemapDb, fetchImpl = fetch, now = Date.now) {
  const claim = await db.rpc('claim_catalog_victor_reinz_spareto_sitemap', {});
  if (claim.error) throw new Error('SPARETO_SITEMAP_CLAIM_FAILED');
  if (!claim.data) return { status: 'idle' };

  const { organization_id, token, kind, url } = claim.data;
  const scope = { input_org: organization_id, input_token: token, input_url: url };
  const checkpoint = async (receipt: SitemapReceipt | null, error: string | null, retryAt: string | null) => {
    const result = await db.rpc('checkpoint_catalog_victor_reinz_spareto_sitemap', {
      ...scope, input_shards: receipt?.shards ?? null, input_links: receipt?.links ?? null,
      input_error: error, input_retry_at: retryAt,
    });
    if (result.error || result.data !== true) throw new Error('SPARETO_SITEMAP_CHECKPOINT_FAILED');
  };

  let receipt: SitemapReceipt;
  try {
    if ((kind !== 'index' && kind !== 'shard') || typeof url !== 'string'
        || (kind === 'index' ? url !== sitemapIndex : !shardUrl.test(url))) {
      throw new SitemapFailure('SPARETO_SITEMAP_CLAIM_SCOPE_INVALID');
    }
    const response = await budgetedCatalogFetch(db, 'spareto', fetchImpl)(url, {
      headers: { accept: 'application/gzip, application/xml, text/xml' },
      redirect: 'manual', credentials: 'omit', signal: AbortSignal.timeout(12000),
    });
    receipt = parseVictorReinzSparetoSitemap(await readSitemapResponse(response), kind);
  } catch (error) {
    const code = error instanceof SitemapFailure || error instanceof CatalogSourceDeferred
      ? error.message : 'SPARETO_SITEMAP_TRANSPORT_FAILED';
    const retryAt = error instanceof CatalogSourceDeferred ? error.retryAt
      : !(error instanceof SitemapFailure) || error.transient ? new Date(now() + 300000).toISOString() : null;
    await checkpoint(null, code, retryAt);
    return { status: retryAt ? 'deferred' : 'blocked', error: code, kind };
  }

  await checkpoint(receipt, null, null);
  return { status: 'indexed', kind, shards: receipt.shards?.length ?? 0, links: receipt.links?.length ?? 0 };
}

export default async () => {
  const target = supplierCatalogTarget(name => Netlify.env.get(name) ?? process.env[name]);
  if (!target || target.portal !== 'https://portal.next-master.com') return new Response(null, { status: 204 });
  const db = createClient(target.url, target.key, {
    auth: { persistSession: false },
    global: { fetch: (url, init) => fetch(url, { ...init, signal: AbortSignal.timeout(9000) }) },
  });
  try {
    console.info(JSON.stringify({ event: 'VICTOR_REINZ_SPARETO_SITEMAP', ...await runVictorReinzSparetoSitemap(db) }));
  } catch (error) {
    console.error('VICTOR_REINZ_SPARETO_SITEMAP_FAILED', error instanceof Error ? error.message : 'UNKNOWN_ERROR');
  }
  return new Response(null, { status: 204 });
};

export const config: Config = { schedule: '* * * * *' };
