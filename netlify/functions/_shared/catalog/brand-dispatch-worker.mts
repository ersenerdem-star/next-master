import {brandDispatchSignature} from './brand-dispatch.mts';

type DispatchJob = {id: string; organization_id: string; status: string};
type DispatchDb = {
 rpc: (name: string, args?: Record<string, unknown>) => PromiseLike<{
  data: DispatchJob | null;
  error?: {code?: string} | null;
 }>;
};
type DispatchOptions = {
 db: DispatchDb;
 target: {portal: string; key: string};
 send?: typeof fetch;
 now?: () => number;
};

const admissions = [
 'admit_catalog_knorr_recurring_discovery',
 'admit_catalog_wilmink_recurring_discovery',
 'admit_catalog_wilmink_support_recurring_discovery',
 'admit_catalog_monroe_discovery',
 'admit_catalog_wilmink_application',
 'admit_catalog_knorr_application',
 'admit_catalog_monroe_image_application',
 'admit_catalog_monroe_fitment_application',
 'admit_catalog_gkn_approved_snapshot',
 'admit_catalog_victor_reinz_spareto_review',
 'admit_catalog_victor_reinz_spareto_followup',
] as const;

export async function continueCatalogBrand({
 result, ...input
}: DispatchOptions & {result?: {claimed?: boolean; status?: string}}) {
 // Chain one signed selection after a finished worker releases its lease.
 // Only the scheduled tick runs admissions, independent of job completion.
 if(result?.claimed===false||!['reviewed','completed'].includes(result?.status??''))return {status:'continuation_not_ready'};
 return dispatchCatalogBrand(input);
}

export async function dispatchCatalogBrand({db,target,send=fetch,now=Date.now}:DispatchOptions){
 const selected=await db.rpc('next_catalog_brand_dispatch',{});
 if(selected.error)throw Error('BRAND_DISPATCH_SELECTION_FAILED');
 const job=selected.data;if(!job)return {status:'idle'};
 if(['paused','failed'].includes(job.status)){
  const resumed=await db.rpc('schedule_catalog_brand_job',{input_org:job.organization_id,input_job:job.id,input_publish:false});
  if(resumed.error)throw Error('BRAND_DISPATCH_RESUME_FAILED');
 }
 const time=String(now());
 const response=await send(target.portal+'/api/catalog-brand-worker-v2-background',{method:'POST',redirect:'error',
  headers:{'content-type':'application/json','x-catalog-time':time,'x-catalog-signature':brandDispatchSignature(target.key,job.id,job.organization_id,time)},
  body:JSON.stringify({jobId:job.id,organizationId:job.organization_id}),signal:AbortSignal.timeout(8000)});
 if(response.status!==202)throw Error('BRAND_DISPATCH_HTTP_'+response.status);
 return {status:'dispatched',jobId:job.id};
}

async function dispatchElring({db,target,send=fetch,now=Date.now}:DispatchOptions){
 const selected=await db.rpc('next_catalog_elring_budget_dispatch',{});
 if(selected.error)throw Error('ELRING_BUDGET_SELECTION_FAILED');
 const job=selected.data;
 if(!job)return;
 if(job.status==='paused'){
  const ready=await db.rpc('schedule_catalog_elring_job',{input_org:job.organization_id,input_job:job.id,input_publish:false});
  if(ready.error)throw Error('ELRING_BUDGET_RESUME_FAILED');
 }
 const time=String(now());
 const response=await send(target.portal+'/api/catalog-elring-worker-background',{
  method:'POST',redirect:'error',signal:AbortSignal.timeout(8000),
  headers:{'content-type':'application/json','x-catalog-time':time,
   'x-catalog-signature':brandDispatchSignature(target.key,job.id,job.organization_id,time,'catalog-elring-engine-v1')},
  body:JSON.stringify({jobId:job.id,organizationId:job.organization_id}),
 });
 if(!response.ok)throw Error('ELRING_BUDGET_DISPATCH_HTTP_'+response.status);
}

export async function runCatalogBrandSchedule(options:DispatchOptions){
 // Dispatch work already queued before making optional source-admission calls.
 // New admissions remain durable for selection by the next watchdog tick.
 try{
  console.info(JSON.stringify({event:'BRAND_DISPATCH_RESULT',...await dispatchCatalogBrand(options)}));
 }catch(error){
  console.error('BRAND_DISPATCH_FAILED',error instanceof Error?error.message:undefined);
 }
 try{
  await dispatchElring(options);
 }catch(error){
  console.error('ELRING_BUDGET_DISPATCH_FAILED',error instanceof Error?error.message:undefined);
 }
 for(const name of admissions){
  try{
   const result=await options.db.rpc(name,{});
   if(result.error)console.error('CATALOG_BRAND_ADMISSION_FAILED',name,result.error.code);
  }catch{
   console.error('CATALOG_BRAND_ADMISSION_FAILED',name);
  }
 }
}
