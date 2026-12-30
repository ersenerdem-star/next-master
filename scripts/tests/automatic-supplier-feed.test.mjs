import assert from 'node:assert/strict';
import test from 'node:test';
import { build } from 'esbuild';
import { createAutomaticFeedHandler } from '../../supabase/functions/automatic-supplier-feed/index.ts';

const production = 'https://zjgueqijumzlfioihnkt.supabase.co';
const staging = 'https://kaxsqafdevabkxofwdod.supabase.co';
const stageId = '56ffc28c-0a80-4a7e-8065-4257580cc805';
const actorId = 'b8efc9ed-54d3-4ce2-a8a1-27c8acba3040';
const releaseId = '6fb04dbe-4c87-4989-8ce6-0c952d57c21b';
const sessionId = 'fcf6105d-bb10-46a9-b85a-be8fc5937548';
const pubId = '26823689-833a-423f-a87a-9fd214cd69f2';
const key = '0'.repeat(64);
const sourceUrl = staging + '/storage/v1/object/sign/supplier-price-imports/org/supplier-price/session/file.csv?token=fixture';
const feed = { stageReleaseId:stageId,csvSha256:'a'.repeat(64),bytes:32,downloadUrl:sourceUrl };
const token = 'header.'+Buffer.from(JSON.stringify({sub:actorId,iss:production+'/auth/v1',session_id:sessionId,iat:1,exp:2})).toString('base64url')+'.sig';

function setup({ verified = true, preserve = true, changed = 4, phase = 'ready' } = {}) {
  const calls = [];
  const handler = createAutomaticFeedHandler({origin:production,key:'production-service-role',fetcher:async (url,options) => {
    const action=String(url).split('/').at(-1);
    const body=JSON.parse(options.body);
    calls.push({action,body,headers:options.headers});
    const payloads = {
      authenticate_automatic_supplier_feed: verified ? {actorId,email:'feed@example.invalid'} : null,
      admit_automatic_supplier_feed: {release_id:releaseId},
      inspect_automatic_supplier_feed: {status:phase,releaseId,expectedAdded:2,expectedChanged:4,expectedMissing:3},
      generate_link: {id:actorId,hashed_token:'fixture'},
      verify: {access_token:token,user:{id:actorId}},
      preview_supplier_price_delta_production: {candidateId:releaseId,preserveMissing:preserve,published:false,
        currencyConflicts:0,added:2,changed,missing:3,baselineId:releaseId,previousPublicationId:pubId,reviewRevision:1},
      decide_supplier_price_delta_production: {decisionId:stageId,published:false,status:'queued'},
    };
    assert.ok(Object.hasOwn(payloads,action), 'unexpected request: '+action);
    return Response.json(payloads[action]);
  }});
  const submit = (body=feed,bridge=key) => handler(new Request('https://example.test/feed',{
    method:'POST',headers:{'x-supplier-feed-key':bridge},body:JSON.stringify(body),
  }));
  return {calls,submit};
}

test('requests without a valid bridge token do not access any candidate',async () => {
  const {calls,submit}=setup({verified:false});
  assert.equal((await submit(feed,'bad')).status,403);
  assert.deepEqual(calls,[]);
  assert.equal((await submit()).status,403);
  assert.deepEqual(calls.map(x=>x.action),['authenticate_automatic_supplier_feed']);
});

test('foreign file links are rejected before production admission',async () => {
  const {calls,submit}=setup();
  assert.equal((await submit({...feed,downloadUrl:sourceUrl.replace('.supabase.co','.example.test')})).status,400);
  assert.deepEqual(calls.map(x=>x.action),['authenticate_automatic_supplier_feed']);
});

test('only the exact positive differences are queued under the authenticated feed actor',async () => {
  const {calls,submit}=setup();
  assert.deepEqual(await (await submit()).json(),{status:'pending'});
  const decision=calls.find(x=>x.action==='decide_supplier_price_delta_production');
  assert.equal(decision.headers.Authorization,'Bearer '+token);
  assert.equal(decision.body.input_decision,stageId);
  assert.equal(decision.body.input_action,'publish');
  assert.equal(decision.body.input_approval,null);
  assert.equal(decision.body.input_missing_count,3);
  assert.equal(decision.body.input_previous_publication,pubId);
});

test('a mismatch or unprotected removals stay in review',async () => {
  for(const options of [{preserve:false},{changed:5}]) {
    const {calls,submit}=setup(options);
    assert.deepEqual(await (await submit()).json(),{status:'review',code:'FEED_COMPARISON_CHANGED'});
    assert.equal(calls.some(x=>x.action==='decide_supplier_price_delta_production'),false);
  }
});

test('the admin UI distinguishes a matching previous overlap receipt from publication',async () => {
  const module=await build({entryPoints:['apps/web/src/shared/supplierReleaseReview.ts'],
    bundle:true,write:false,format:'esm',platform:'node'});
  const {parseReleaseAudit,releaseReviewState}=await import('data:text/javascript;base64,'+
    Buffer.from(module.outputFiles[0].contents).toString('base64'));
  const brand=releaseId;
  const evidence={policy:'cross-brand-v3',checked:true,review_required:false,original_review_required:true,
    selected_brand_id:brand,distinct_incoming_codes:100,ratio_threshold_percent:5,historical_brands:[],
    brands:[{brand_id:stageId,brand_name:'Associated brand',matching_codes:20,sample_codes:[]}],
    reused_overlap_decision_id:pubId};
  const audit=parseReleaseAudit(evidence,brand);
  assert.equal(audit.overlapApprovalReused,true);
  assert.equal(releaseReviewState({status:'validated',audit}),'awaiting_publication');
  assert.equal(parseReleaseAudit({...evidence,reused_overlap_decision_id:'unverified'},brand).reviewRequired,true);
  assert.equal(parseReleaseAudit({...evidence,review_required:true},brand).reviewRequired,true);
});
