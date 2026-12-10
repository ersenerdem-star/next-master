import {test} from 'node:test';import assert from 'node:assert/strict';
import {dispatchCatalogBrand,continueCatalogBrand,runCatalogBrandSchedule} from '../../netlify/functions/_shared/catalog/brand-dispatch-worker.mts';
import {requireBrandDispatch} from '../../netlify/functions/_shared/catalog/brand-dispatch.mts';
const target={portal:'https://portal.next-master.com',key:'test-only-key'},job={id:crypto.randomUUID(),organization_id:crypto.randomUUID(),status:'queued'};
test('a selected job is signed for its exact organization and leaves claiming to the worker',async()=>{
 const calls=[];const db={rpc:async(name,args)=>{calls.push([name,args]);return {data:job};}};
 const result=await dispatchCatalogBrand({db,target,send:async(url,options)=>{assert.equal(url,target.portal+'/api/catalog-brand-worker-v2-background');const body=JSON.parse(options.body);assert.deepEqual(body,{jobId:job.id,organizationId:job.organization_id});requireBrandDispatch(new Request(url,options),target.key,job.id,job.organization_id);assert.equal(options.redirect,'error');return new Response(null,{status:202});}});
 assert.equal(result.jobId,job.id);assert.deepEqual(calls,[['next_catalog_brand_dispatch',{}]]);
});
test('a paused job resumes its existing cursor without enabling publication',async()=>{
 const calls=[];await dispatchCatalogBrand({db:{rpc:async(name,args)=>{calls.push([name,args]);return {data:{...job,status:'paused'}};}},target,send:async()=>new Response(null,{status:202})});
 assert.deepEqual(calls.at(-1),['schedule_catalog_brand_job',{input_org:job.organization_id,input_job:job.id,input_publish:false}]);
});
test('a busy organization or an empty queue causes no worker request',async()=>{
 const result=await dispatchCatalogBrand({db:{rpc:async()=>({data:null})},target,send:async()=>{throw Error('must not send');}});assert.equal(result.status,'idle');
});
test('database and HTTP dispatch failures are reported without fabricating a successful run',async()=>{
 await assert.rejects(dispatchCatalogBrand({db:{rpc:async()=>({error:{message:'unavailable'}})},target,send:async()=>{throw Error('must not send');}}),/SELECTION_FAILED/);
 await assert.rejects(dispatchCatalogBrand({db:{rpc:async()=>({data:job})},target,send:async()=>new Response(null,{status:403})}),/HTTP_403/);
 await assert.rejects(dispatchCatalogBrand({db:{rpc:async()=>({data:job})},target,send:async()=>new Response(null,{status:200})}),/HTTP_200/);
});
test('completed work chains exactly one signed selection; a duplicate, pause or failure never self-retries',async()=>{
 let sent=0;const calls=[];
 const input={db:{rpc:async(name)=>{calls.push(name);return {data:job};}},target,send:async()=>{sent++;return new Response(null,{status:202});}};
 assert.equal((await continueCatalogBrand({...input,result:{status:'reviewed'}})).status,'dispatched');assert.equal(sent,1);
 for(const result of [{claimed:false},{status:'paused'},{status:'failed'},{status:'running'}])assert.equal((await continueCatalogBrand({...input,result})).status,'continuation_not_ready');
 assert.equal(sent,1);
 assert.deepEqual(calls,['next_catalog_brand_dispatch']);
});

test('queued brand and Elring jobs dispatch before failed or delayed admissions', async (t) => {
 const reported=t.mock.method(console,'error',()=>{});
 t.mock.method(console,'info',()=>{});
 const calls=[];
 const elring={...job,id:crypto.randomUUID(),status:'paused'};
 const blocked=Promise.withResolvers();
 const reached=Promise.withResolvers();
 const db={rpc:async(name,args)=>{
  calls.push(name);
  if(name==='next_catalog_brand_dispatch')return {data:job};
  if(name==='next_catalog_elring_budget_dispatch')return {data:elring};
  if(name==='schedule_catalog_elring_job'){
   assert.deepEqual(args,{input_org:elring.organization_id,input_job:elring.id,input_publish:false});
   return {data:elring};
  }
  if(name==='admit_catalog_monroe_discovery'){
   reached.resolve();
   await blocked.promise;
   return {error:{code:'57014'}};
  }
  if(name==='admit_catalog_wilmink_support_recurring_discovery')return {error:{code:'57014'}};
  if(name==='admit_catalog_wilmink_application')return {error:{code:'57014'}};
  if(name==='admit_catalog_knorr_application')throw Error('timeout');
  if(name==='admit_catalog_monroe_image_application')return {error:{code:'57014'}};
  return {data:null};
 }};
 const sent=[];
 const tick=runCatalogBrandSchedule({db,target,send:async(url,options)=>{
  const isElring=url.endsWith('/catalog-elring-worker-background');
  const selected=isElring?elring:job;
  requireBrandDispatch(new Request(url,options),target.key,selected.id,selected.organization_id,isElring?'catalog-elring-engine-v1':undefined);
  sent.push(selected.id);
  return new Response(null,{status:202});
 }});
 await reached.promise;
 assert.deepEqual(sent,[job.id,elring.id]);
 blocked.resolve();
 await tick;
 assert.deepEqual(calls,[
  'next_catalog_brand_dispatch','next_catalog_elring_budget_dispatch','schedule_catalog_elring_job',
  'admit_catalog_knorr_recurring_discovery','admit_catalog_wilmink_recurring_discovery','admit_catalog_wilmink_support_recurring_discovery',
  'admit_catalog_monroe_discovery','admit_catalog_wilmink_application',
  'admit_catalog_knorr_application','admit_catalog_monroe_image_application','admit_catalog_monroe_fitment_application',
  'admit_catalog_gkn_approved_snapshot',
  'admit_catalog_victor_reinz_spareto_review',
 'admit_catalog_victor_reinz_spareto_followup',
 ]);
 assert.deepEqual(reported.mock.calls.map(call=>call.arguments),[
  ['CATALOG_BRAND_ADMISSION_FAILED','admit_catalog_wilmink_support_recurring_discovery','57014'],
  ['CATALOG_BRAND_ADMISSION_FAILED','admit_catalog_monroe_discovery','57014'],
  ['CATALOG_BRAND_ADMISSION_FAILED','admit_catalog_wilmink_application','57014'],
  ['CATALOG_BRAND_ADMISSION_FAILED','admit_catalog_knorr_application'],
  ['CATALOG_BRAND_ADMISSION_FAILED','admit_catalog_monroe_image_application','57014'],
 ]);
});

test('a failed brand selection does not block Elring or scheduled admissions',async(t)=>{
 const reported=t.mock.method(console,'error',()=>{});
 const calls=[];
 await runCatalogBrandSchedule({db:{rpc:async(name)=>{
  calls.push(name);
  if(name==='next_catalog_brand_dispatch')return {error:{code:'57014'}};
  return {data:name==='next_catalog_elring_budget_dispatch'?job:null};
 }},target,send:async(url)=>{assert(url.endsWith('/catalog-elring-worker-background'));return new Response(null,{status:202});}});
 assert.equal(calls.at(-1),'admit_catalog_victor_reinz_spareto_followup');
 assert.deepEqual(reported.mock.calls[0].arguments,['BRAND_DISPATCH_FAILED','BRAND_DISPATCH_SELECTION_FAILED']);
});
