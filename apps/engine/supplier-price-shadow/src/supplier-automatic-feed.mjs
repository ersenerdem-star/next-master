const staging = 'https://kaxsqafdevabkxofwdod.supabase.co';
const production = 'https://zjgueqijumzlfioihnkt.supabase.co';
const outcomes = new Set(['pending','published','no_changes','review']);

export async function dispatchAutomaticSupplierFeed({ supplier, key, signal, fetchSource = fetch, log = console.log }) {
  const headers = { apikey:key, ...(key.startsWith('sb_secret_') ? {} : { Authorization:`Bearer ${key}` }) };
  async function request(url, credentials, payload, timeout = 15_000) {
    const response = await fetchSource(url, {
      method:'POST', headers:{ ...credentials,'content-type':'application/json' },
      body:JSON.stringify(payload),redirect:'error',signal:AbortSignal.any([signal,AbortSignal.timeout(timeout)]),
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw Error('SUPPLIER_FEED_REQUEST_FAILED');
    }
    return response.json();
  }
  const rpc = (name,payload) => request(`${staging}/rest/v1/rpc/${name}`,headers,payload);
  const claim = await rpc('claim_staging_automatic_supplier_feed',{input_provider:supplier});
  if (!claim.enabled || !claim.feed) return claim.enabled === true;
  const path = claim.path.split('/').map(encodeURIComponent).join('/');
  const link = await request(`${staging}/storage/v1/object/sign/supplier-price-imports/${path}`,headers,{expiresIn:600});
  const download = new URL('/storage/v1' + link.signedURL,staging);
  if (download.origin !== staging || !download.pathname.startsWith('/storage/v1/object/sign/supplier-price-imports/') ||
      !download.searchParams.get('token')) throw Error('SUPPLIER_FEED_SIGNED_LINK_INVALID');
  const result = await request(`${production}/functions/v1/automatic-supplier-feed`,
    {'x-supplier-feed-key':claim.bridgeKey},{...claim.feed,downloadUrl:download.href},125_000);
  if (!outcomes.has(result.status) || (result.status==='published') !== Boolean(result.publicationId)) {
    throw Error('SUPPLIER_FEED_RESULT_INVALID');
  }
  const saved = await rpc('finish_staging_automatic_supplier_feed',{
    input_release:claim.feed.stageReleaseId,input_lease:claim.leaseId,input_status:result.status,
    input_code:result.code??null,input_publication:result.publicationId??null,
  });
  if (!saved) throw Error('SUPPLIER_FEED_RECEIPT_MISSING');
  log(JSON.stringify({stage:'supplier-automatic-publication',supplier,brand:claim.feed.brand,status:result.status,code:result.code}));
  return true;
}
