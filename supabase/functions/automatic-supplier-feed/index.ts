const stage = 'https://kaxsqafdevabkxofwdod.supabase.co';
const production = 'https://zjgueqijumzlfioihnkt.supabase.co';
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const hex = /^[0-9a-f]{64}$/;
const maxBytes = 50_000_000;
const json = (result: unknown, status = 200) => Response.json(result, { status });
const reviewErrors = new Set([
  'AUTOMATIC_FEED_SOURCE_CHECKSUM','PRODUCTION_PUBLICATION_STALE_BASELINE',
  'PRODUCTION_PUBLICATION_STALE_REVIEW','PRODUCTION_PUBLICATION_BASELINE_NOT_VERIFIED',
  'PRODUCTION_PUBLICATION_RELEASE_NOT_VALIDATED','FEED_SOURCE_CHANGED',
]);

function serviceHeaders(key: string, token?: string) {
  return { apikey:key, ...(token ? { Authorization:`Bearer ${token}` } :
    !key.startsWith('sb_secret_') ? { Authorization:`Bearer ${key}` } : {}) };
}

async function sha256(bytes: ArrayBuffer) {
  return Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',bytes)),
    n=>n.toString(16).padStart(2,'0')).join('');
}

export function createAutomaticFeedHandler({ origin, key, fetcher = fetch }: {
  origin: string; key: string; fetcher?: typeof fetch;
}) {
  async function post(path: string, body: unknown, token?: string) {
    const response = await fetcher(origin+path, {
      method:'POST',headers:{...serviceHeaders(key,token),'content-type':'application/json'},
      body:JSON.stringify(body),redirect:'error',signal:AbortSignal.timeout(22_000),
    });
    if (!response.ok) {
      const error = await response.json().catch(()=>null);
      if (error?.code==='P0001' && reviewErrors.has(error.message)) throw Error(error.message);
      throw Error('AUTOMATIC_FEED_RPC_FAILED');
    }
    return response.json();
  }
  const rpc = (name: string, body: unknown, token?: string) => post('/rest/v1/rpc/'+name,body,token);

  async function authenticateActor(email: string, expectedId: string) {
    const login = await post('/auth/v1/admin/generate_link',{type:'magiclink',email});
    if (login.id !== expectedId || typeof login.hashed_token !== 'string') throw Error('AUTOMATIC_FEED_AUTH_IDENTITY');
    const result = await post('/auth/v1/verify',{type:'magiclink',token_hash:login.hashed_token});
    if (typeof result.access_token !== 'string' || result.user?.id !== expectedId) throw Error('AUTOMATIC_FEED_AUTH_IDENTITY');
    const payload = result.access_token.split('.')[1];
    if (!payload) throw Error('AUTOMATIC_FEED_AUTH_IDENTITY');
    const claims = JSON.parse(atob(payload.replaceAll('-','+').replaceAll('_','/')));
    if (claims.sub!==expectedId || claims.iss!==origin+'/auth/v1' || !uuid.test(claims.session_id ?? '') ||
        !Number.isSafeInteger(claims.iat) || !Number.isSafeInteger(claims.exp)) throw Error('AUTOMATIC_FEED_AUTH_IDENTITY');
    return { token:result.access_token,claims };
  }

  async function transfer(path: string, download: URL, bytesExpected: number, sha: string) {
    const source = await fetcher(download,{
      method:'GET',redirect:'error',signal:AbortSignal.timeout(80_000),
    });
    if (!source.ok || Number(source.headers.get('content-length')) !== bytesExpected || !source.body) {
      await source.body?.cancel();
      throw Error('AUTOMATIC_FEED_SOURCE_LENGTH');
    }
    const reader = source.body.getReader();
    const bytes = new Uint8Array(bytesExpected);
    let offset = 0;
    try {
      for (;;) {
        const chunk = await reader.read();
        if (chunk.done) break;
        if (offset + chunk.value.byteLength > bytesExpected) throw Error('AUTOMATIC_FEED_SOURCE_LENGTH');
        bytes.set(chunk.value,offset);
        offset += chunk.value.byteLength;
      }
      if (offset !== bytesExpected || await sha256(bytes.buffer) !== sha) throw Error('AUTOMATIC_FEED_SOURCE_CHECKSUM');
    } finally {
      await reader.cancel().catch(()=>{});
    }
    const object = path.split('/').map(encodeURIComponent).join('/');
    const uploaded = await fetcher(origin+'/storage/v1/object/supplier-price-imports/'+object,{
      method:'POST',headers:{...serviceHeaders(key),'content-type':'text/csv','x-upsert':'false'},
      body:bytes,redirect:'error',signal:AbortSignal.timeout(30_000),
    });
    if (!uploaded.ok && uploaded.status!==409 && uploaded.status!==400) throw Error('AUTOMATIC_FEED_TRANSFER_FAILED');
    await uploaded.body?.cancel();
  }

  return async (request: Request) => {
    if (origin!==production || !key) return json({status:'blocked'},503);
    if (request.method!=='POST') return json({status:'invalid'},405);
    const bridgeKey = request.headers.get('x-supplier-feed-key');
    if (!bridgeKey || !hex.test(bridgeKey)) return json({status:'denied'},403);
    try {
      const actor = await rpc('authenticate_automatic_supplier_feed',{input_key:bridgeKey});
      if (!actor || !uuid.test(actor.actorId) || typeof actor.email!=='string') return json({status:'denied'},403);
      const body = await request.text();
      if (body.length>6000) return json({status:'invalid'},413);
      const {downloadUrl,...feed} = JSON.parse(body);
      if (!uuid.test(feed.stageReleaseId ?? '') || !hex.test(feed.csvSha256 ?? '') ||
          !Number.isSafeInteger(feed.bytes) || feed.bytes<1 || feed.bytes>maxBytes || typeof downloadUrl!=='string') {
        return json({status:'invalid'},400);
      }
      const download = new URL(downloadUrl);
      if (download.origin!==stage || download.username || download.password || download.hash ||
          !download.pathname.startsWith('/storage/v1/object/sign/supplier-price-imports/') ||
          download.pathname.slice('/storage/v1/object/sign/supplier-price-imports/'.length).split('/').length!==4 ||
          !download.searchParams.get('token')) return json({status:'invalid'},400);
      const admission = await rpc('admit_automatic_supplier_feed',{input_feed:feed});
      if (admission.status==='review' || admission.status==='no_changes') return json(admission);
      const phase = await rpc('inspect_automatic_supplier_feed',{input_stage_release:feed.stageReleaseId});
      if (phase.status==='transfer') {
        const prefix = '1e4c5e99-e387-41aa-a6d3-cbe74558f766/supplier-price/'+phase.sessionId+'/';
        if (!uuid.test(phase.sessionId) || phase.releaseId!==admission.release_id || !phase.path.startsWith(prefix) ||
            phase.path!==admission.storage_object_path || !/^[a-zA-Z0-9._-]+\.csv$/.test(phase.path.slice(prefix.length))) {
          throw Error('AUTOMATIC_FEED_PATH_INVALID');
        }
        await transfer(phase.path,download,feed.bytes,feed.csvSha256);
        const {claims} = await authenticateActor(actor.email,actor.actorId);
        const queued = await rpc('request_supplier_price_upload_verification',{
          input_session_id:phase.sessionId,input_actor_id:actor.actorId,
          input_organization_id:'1e4c5e99-e387-41aa-a6d3-cbe74558f766',
          input_auth_session_id:claims.session_id,input_token_iat:claims.iat,input_token_exp:claims.exp,
        });
        if (queued.release_id!==phase.releaseId || queued.published!==false) throw Error('AUTOMATIC_FEED_INTAKE_RECEIPT');
        return json({status:'pending'});
      }
      if (phase.status==='ready') {
        if (phase.releaseId!==admission.release_id || !uuid.test(phase.releaseId)) throw Error('AUTOMATIC_FEED_RELEASE_CHANGED');
        const {token} = await authenticateActor(actor.email,actor.actorId);
        const preview = await rpc('preview_supplier_price_delta_production',{input_candidate:phase.releaseId},token);
        if (preview.candidateId!==phase.releaseId || preview.preserveMissing!==true || preview.published!==false ||
            preview.currencyConflicts!==0 || preview.added!==phase.expectedAdded ||
            preview.changed!==phase.expectedChanged || preview.missing!==phase.expectedMissing) {
          return json({status:'review',code:'FEED_COMPARISON_CHANGED'});
        }
        const queued = await rpc('decide_supplier_price_delta_production',{
          input_candidate:phase.releaseId,input_decision:feed.stageReleaseId,input_action:'publish',
          input_baseline:preview.baselineId,input_previous_publication:preview.previousPublicationId,
          input_revision:preview.reviewRevision,input_missing_count:preview.missing,input_approval:null,
        },token);
        if (queued.decisionId!==feed.stageReleaseId) throw Error('AUTOMATIC_FEED_PUBLICATION_RECEIPT');
        return queued.published===true && uuid.test(queued.publicationId)
          ? json({status:'published',publicationId:queued.publicationId}) : json({status:'pending'});
      }
      if (!['pending','published','review'].includes(phase.status)) throw Error('AUTOMATIC_FEED_PHASE_INVALID');
      return json(phase);
    } catch (error) {
      if (error instanceof Error && reviewErrors.has(error.message)) {
        return json({status:'review',code:error.message});
      }
      return json({status:'retry'},502);
    }
  };
}

if (import.meta.main) {
  Deno.serve(createAutomaticFeedHandler({
    origin:Deno.env.get('SUPABASE_URL') ?? '',key:Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '',
  }));
}
