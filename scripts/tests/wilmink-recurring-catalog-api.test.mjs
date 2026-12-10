import assert from 'node:assert/strict';
import {test} from 'node:test';
import handler from '../../netlify/functions/catalog-brand.mts';
import reviewHandler from '../../netlify/functions/catalog-engine-review.mts';

const organization = '11111111-1111-1111-1111-111111111111';
const account = '22222222-2222-2222-2222-222222222222';
const jobId = '33333333-3333-3333-3333-333333333333';

function mockCatalog(t, {brand, sourceKey, recurring, selectedSource = sourceKey}) {
 const previous = globalThis.Netlify;
 globalThis.Netlify = {env:{get:name=>name==='SUPABASE_URL'?'https://catalog-test.example.invalid':'test-key'}};
 t.after(()=>{if(previous===undefined)delete globalThis.Netlify;else globalThis.Netlify=previous;});

 const source = {
  source_key:sourceKey,is_active:true,license_posture:'allowed',credential_boundary:'none',rate_limit_posture:'bounded',
  metadata:{allowed_brands:[brand],brand_engine_read_allowed:true,brand_engine_enrichment_allowed:true,approval_actor:account,publication_approval_reference:'fixture'},
 };
 const manifest = {brand,source_key:selectedSource,adapter:'brand-exact.v1',codes:['AB100'],wilmink_recurring:recurring};
 const job = {id:jobId,mode:'stage',status:'reviewed',total_items:1,next_index:1,manifest,created_at:'2026-12-04T08:00:00Z',updated_at:'2026-12-04T08:01:00Z'};
 const scheduled = [];
 t.mock.method(globalThis,'fetch',async(input,init)=>{
  const url=new URL(String(input));
  assert.equal(url.hostname,'catalog-test.example.invalid');
  switch(url.pathname) {
   case '/auth/v1/user': return Response.json({id:account});
   case '/rest/v1/profiles': return Response.json([{id:account,role:'superadmin',organization_id:organization,is_active:true}]);
   case '/rest/v1/brands': return Response.json([{id:'brand-id',name:brand}]);
   case '/rest/v1/catalog_external_sources':
    assert.equal(url.searchParams.get('organization_id'),`eq.${organization}`);
    assert.equal(url.searchParams.get('source_key'),`eq.${sourceKey}`);
    return Response.json([source]);
   case '/rest/v1/catalog_brand_jobs':
    assert.equal(url.searchParams.get('organization_id'),`eq.${organization}`);
    return Response.json([job]);
   case '/rest/v1/catalog_brand_review_items': return Response.json([]);
   case '/rest/v1/rpc/get_catalog_wilmink_support_status':
    assert.deepEqual(JSON.parse(init.body),{input_org:organization,input_brand:brand});
    return Response.json({recurring:true,currentPage:42,pages:1,failed:0,observed:12,matched:6,held:6});
   case '/rest/v1/rpc/get_catalog_wilmink_application_progress':
    assert.deepEqual(JSON.parse(init.body),{input_org:organization,input_source:sourceKey});
    return Response.json({updatedProducts:0,pendingProducts:0,heldProducts:6});
   case '/rest/v1/rpc/schedule_catalog_brand_job':
    scheduled.push(JSON.parse(init.body));
    return Response.json({...job,mode:'publish',status:'queued'});
   default: throw Error('Unexpected request '+url.pathname);
  }
 });
 return scheduled;
}

function publish(brand,sourceKey) {
 return handler(new Request('https://portal.example/api/catalog-brand',{
  method:'POST',headers:{authorization:'Bearer test-token','content-type':'application/json'},
  body:JSON.stringify({brand,sourceKey,action:'publish',jobId,wilmink_recurring:false}),
 }));
}

test('the publication endpoint rejects recurring Wilmink support as well as Kolbenschmidt jobs',async t=>{
 for(const [brand,sourceKey] of [['Elring','wilmink_elring_support_v1'],['Kolbenschmidt','wilmink_kolbenschmidt_v1']]) {
  await t.test(brand,async st=>{
   const scheduled=mockCatalog(st,{brand,sourceKey,recurring:true});
   const response=await publish(brand,sourceKey);
   assert.equal(response.status,409);
   assert.deepEqual(await response.json(),{error:'WILMINK_RECURRING_REVIEW_ONLY'});
   assert.deepEqual(scheduled,[]);
  });
 }
});

test('a normal authorized manual Wilmink support review can still be submitted for publication',async t=>{
 const brand='Elring',sourceKey='wilmink_elring_support_v1';
 const scheduled=mockCatalog(t,{brand,sourceKey,recurring:false});
 const response=await publish(brand,sourceKey);
 assert.equal(response.status,202);
 assert.deepEqual(scheduled,[{input_org:organization,input_job:jobId,input_publish:true}]);
});

test('support status exposes the real recurring page and the review-only child marker',async t=>{
 const brand='Elring',sourceKey='wilmink_elring_support_v1';
 mockCatalog(t,{brand,sourceKey,recurring:true});
 const params=new URLSearchParams({brand,sourceKey,jobId});
 const response=await handler(new Request(`https://portal.example/api/catalog-brand?${params}`,{headers:{authorization:'Bearer test-token'}}));
 assert.equal(response.status,200);
 const payload=await response.json();
 assert.equal(payload.discovery.recurring,true);
 assert.equal(payload.discovery.currentPage,42);
 assert.equal(payload.jobs[0].manifest.wilmink_recurring,true);
});


test('Victor Reinz discovery exposes an evidence review without a catalog approval action',async t=>{
 const previous=globalThis.Netlify;
 globalThis.Netlify={env:{get:name=>name==='SUPABASE_URL'?'https://catalog-test.example.invalid':'test-key'}};
 t.after(()=>{if(previous===undefined)delete globalThis.Netlify;else globalThis.Netlify=previous;});
 const sourceKey='wilmink_victor_reinz_product_catalog';
 t.mock.method(globalThis,'fetch',async(input)=>{
  const url=new URL(String(input));
  assert.equal(url.hostname,'catalog-test.example.invalid');
  if(url.pathname==='/auth/v1/user')return Response.json({id:account});
  if(url.pathname==='/rest/v1/profiles')return Response.json([{id:account,role:'superadmin',organization_id:organization,is_active:true}]);
  if(url.pathname==='/rest/v1/rpc/get_catalog_engine_review_queue')return Response.json({total:2,items:[
   {sourceKey,canApprove:true},{sourceKey:'another_source',canApprove:true},
  ]});
  throw Error('Unexpected request '+url.pathname);
 });
 const response=await reviewHandler(new Request('https://portal.example/api/catalog/engine-review?brand=Victor%20Reinz',{
  headers:{authorization:'Bearer test-token'},
 }));
 assert.equal(response.status,200);
 assert.deepEqual((await response.json()).items.map(item=>item.canApprove),[false,true]);
});
