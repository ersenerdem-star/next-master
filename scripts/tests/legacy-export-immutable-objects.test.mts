import test from 'node:test';
import assert from 'node:assert/strict';
import {runAdminPriceListExportJob,runPortalPriceListExportJob,downloadExportArtifact,createExportArtifactSignedDownload} from '../../netlify/functions/_shared/export-jobs.mts';
import {createHash} from 'node:crypto';
import { PGlite } from '@electric-sql/pglite';
import { readFile } from 'node:fs/promises';

const schema = new URL('../../supabase/migrations/20261014091652_app_export_jobs_schema_contract.sql', import.meta.url);
const ownership = new URL('../../supabase/migrations/20261203102323_price_export_job_single_owner.sql', import.meta.url);

async function fixtureDatabase(job: Record<string, unknown>) {
 const db = new PGlite();
 await db.exec(`create role anon; create role authenticated; create role service_role;
   create table public.organizations (id uuid primary key);
   create table public.profiles (id uuid primary key);`);
 await db.exec(await readFile(schema, 'utf8'));
 await db.exec(await readFile(ownership, 'utf8'));
 await db.query('insert into public.organizations values ($1)', [job.organization_id]);
 const fields = Object.keys(job);
 await db.query(`insert into public.app_export_jobs (${fields.join(',')})
  values (${fields.map((_, i) => '$' + (i + 1)).join(',')})`, fields.map(field => job[field]));
 return db;
}

async function queryJobFixture(path: string, method: string | undefined, body: string | undefined, db: PGlite) {
 if (path.endsWith('/app_export_jobs')) {
  assert.notEqual(method, 'PATCH', 'price workers cannot directly update a job');
  return Response.json((await db.query('select * from public.app_export_jobs')).rows);
 }
 if (path.endsWith('/rpc/claim_price_export_job')) {
  const values = JSON.parse(body!);
  return Response.json((await db.query('select * from public.claim_price_export_job($1,$2,$3,$4)',
   [values.p_organization_id, values.p_job_id, values.p_expected_audience, values.p_expected_export_type])).rows);
 }
 if (path.endsWith('/rpc/patch_price_export_job')) {
  const values = JSON.parse(body!);
  return Response.json((await db.query('select * from public.patch_price_export_job($1,$2,$3,$4)',
   [values.p_organization_id, values.p_job_id, values.p_owner_token, values.p_patch])).rows);
 }
}

const base='https://fixture.invalid',key='fixture',org='11111111-1111-4111-8111-111111111111',id='22222222-2222-4222-8222-222222222222';
const baseJob={id,organization_id:org,audience:'admin',export_type:'admin_price_list',status:'queued',updated_at:'2020-01-01T00:00:00Z',expires_at:'2099-01-01T00:00:00Z',scope:{brandId:'brand',brandName:'TEST',priceListType:'A',marginPercent:0},cache_key:'shared-cache',data_version:'fixture-version'};
const real=globalThis.fetch;
test('two real admin workers allow one upload and preserve the existing shared download',async()=>{
 let state:any={...baseJob},firstUploadEntered!:()=>void,releaseFirst!:()=>void;
 const entered=new Promise<void>(r=>firstUploadEntered=r),release=new Promise<void>(r=>releaseFirst=r);
 const originalPath=`/storage/v1/object/app-exports/${org}/admin-price-list/shared-cache/old.xlsx`,original=Buffer.from('existing XLSX');
 const objects=new Map<string,Buffer>([[originalPath,original]]);let page=0,uploads=0;
 const db = await fixtureDatabase(state);
 try{globalThis.fetch=async(raw:any,init:any={})=>{const u=new URL(String(raw));
  const jobResponse = await queryJobFixture(u.pathname, init.method, init.body, db);
  if (jobResponse) return jobResponse;
  if(u.pathname.endsWith('/rpc/get_admin_price_list_export_version'))return Response.json('fixture-version');
  if(u.pathname.endsWith('/rpc/cloud_admin_price_list_page_fast')){page++;return Response.json([{normalized_code:'00001',product_code:'00001',brand:'TEST',description:'Part',price_list_type:'A',sales_price:page,total_count:1}]);}
  if(u.pathname.endsWith('/storage/v1/object/sign/app-exports')){const b=JSON.parse(init.body);return Response.json(b.paths.map((path:string)=>({path,signedURL:'/object/sign/app-exports/'+path+'?token=fixture'})));}
  if(u.pathname.includes('/storage/v1/object/')){
   if(init.method==='POST'){assert.equal(init.headers['x-upsert'],'false');assert.ok(!objects.has(u.pathname));objects.set(u.pathname,Buffer.from(init.body));
    uploads++;if(uploads===1){firstUploadEntered();await release;}return Response.json({});}
   const data=objects.get(u.pathname);return data?new Response(data):new Response(null,{status:404});
  }
  throw Error('unexpected fixture call '+u.pathname);};
  const oldJob={...baseJob,id:'33333333-3333-4333-8333-333333333333',status:'finalized',storage_bucket:'app-exports',storage_path:originalPath.split('/app-exports/')[1],file_name:'old.xlsx',content_type:'application/xlsx',row_count:1,progress_total:1,progress_done:1,byte_size:original.length,progress_message:'ready'} as any;
  const first=runAdminPriceListExportJob(base,key,id);first.catch(()=>{});await entered;await runAdminPriceListExportJob(base,key,id);releaseFirst();await first;
  assert.equal(uploads,1);assert.equal(objects.size,2);assert.deepEqual(objects.get(originalPath),original);
  const result=await downloadExportArtifact(base,key,oldJob);assert.deepEqual(Buffer.from(await result.arrayBuffer()),original);
  state = (await db.query('select * from public.app_export_jobs')).rows[0];
  assert.equal(state.status, 'finalized');
  const fresh=await downloadExportArtifact(base,key,state);assert.deepEqual(Buffer.from(await fresh.arrayBuffer()),objects.get('/storage/v1/object/app-exports/'+state.storage_path));
  const signed=await createExportArtifactSignedDownload(base,key,state);assert.equal(new URL(signed.signedUrl).pathname,'/storage/v1/object/sign/app-exports/'+state.storage_path);assert.equal(new URL(signed.signedUrl).searchParams.get('token'),'fixture');
  for(const [path,bytes] of objects)if(path!==originalPath){assert.match(path,new RegExp(`^/storage/v1/object/app-exports/${org}/admin-price-list/${id}/[a-f0-9-]{36}/[^/]+\\.xlsx$`));assert.ok(bytes.length>0);}
 }finally{releaseFirst?.();globalThis.fetch=real;await db.close();}
});
test('two real portal workers allow one upload and preserve a shared prior download',async()=>{
 const stable=(v:any):string=>v===null||typeof v!=='object'?JSON.stringify(v):Array.isArray(v)?`[${v.map(stable).join(',')}]`:`{${Object.keys(v).sort().map(k=>`${JSON.stringify(k)}:${stable(v[k])}`).join(',')}}`;
 const version=createHash('sha256').update(stable({baseDataVersion:'fixture-version',customerId:'customer-1',priceListType:'A',currency:'EUR',effectiveMargin:10})).digest('hex');
 const invite={id:'invite-1',organization_id:org,party_type:'customer',party_name:'Customer',customer_id:'customer-1',vendor_id:null,email:'customer@example.invalid',contact_name:'Customer',status:'active',access_can_view_account:true,access_can_view_invoices:true,access_can_view_payments:true,access_can_view_orders:true,allowed_brand_ids:['brand-1'],expires_at:'2099-01-01T00:00:00Z'};
 let state:any={...baseJob,audience:'portal',export_type:'portal_price_list',data_version:version,scope:{inviteId:'invite-1',customerId:'customer-1',brandId:'brand-1',brandName:'Clevite',priceListType:'A',marginPercent:10,currency:'EUR',schemaVersion:4,versionContract:'publication-v1'}};
 let firstUploadEntered!:()=>void,releaseFirst!:()=>void;const entered=new Promise<void>(r=>firstUploadEntered=r),release=new Promise<void>(r=>releaseFirst=r);
 const originalPath=`/storage/v1/object/app-exports/${org}/portal-price-list/shared-cache/old.xlsx`,original=Buffer.from('previous customer XLSX');
 const objects=new Map<string,Buffer>([[originalPath,original]]);let page=0,uploads=0;
 const db = await fixtureDatabase(state);
 try{globalThis.fetch=async(raw:any,init:any={})=>{const u=new URL(String(raw));
  const jobResponse = await queryJobFixture(u.pathname, init.method, init.body, db);
  if (jobResponse) return jobResponse;
  if(u.pathname.endsWith('/portal_invites'))return Response.json([invite]);
  if(u.pathname.endsWith('/customers'))return Response.json([{id:'customer-1',organization_id:org,display_name:'Customer',currency:'EUR',price_list_type:'A',price_list_margin_percent:null}]);
  if(u.pathname.endsWith('/company_profiles'))return Response.json([]);
  if(u.pathname.endsWith('/customer_price_lists'))return Response.json([{list_type:'A',margin_percent:10},{list_type:'B',margin_percent:15}]);
  if(u.pathname.endsWith('/brands'))return Response.json([{id:'brand-1',name:'Clevite'}]);
  if(u.pathname.endsWith('/rpc/get_prepared_price_list_export_version'))return Response.json('fixture-version');
  if(u.pathname.endsWith('/rpc/cloud_portal_customer_price_list_page_fast')){page++;return Response.json([{normalized_code:'00001',product_code:'00001',brand:'Clevite',description:'Part',price_list_type:'A',sales_price:page,total_count:1}]);}
  if(u.pathname.endsWith('/storage/v1/object/sign/app-exports')){const b=JSON.parse(init.body);return Response.json(b.paths.map((path:string)=>({path,signedURL:'/object/sign/app-exports/'+path+'?token=fixture'})));}
  if(u.pathname.includes('/storage/v1/object/')){
   if(init.method==='POST'){assert.equal(init.headers['x-upsert'],'false');assert.ok(!objects.has(u.pathname));objects.set(u.pathname,Buffer.from(init.body));uploads++;if(uploads===1){firstUploadEntered();await release;}return Response.json({});}
   const data=objects.get(u.pathname);return data?new Response(data):new Response(null,{status:404});}
  throw Error('unexpected fixture call '+u.pathname);};
  const oldJob={...state,id:'33333333-3333-4333-8333-333333333333',status:'finalized',storage_bucket:'app-exports',storage_path:originalPath.split('/app-exports/')[1],file_name:'old.xlsx',content_type:'application/xlsx',row_count:1,progress_total:1,progress_done:1,byte_size:original.length,progress_message:'ready'};
  const first=runPortalPriceListExportJob(base,key,id);first.catch(()=>{});await Promise.race([entered,first.then(()=>{throw Error('worker did not reach upload')})]);
  await runPortalPriceListExportJob(base,key,id);releaseFirst();await first;
  assert.equal(uploads,1);assert.equal(objects.size,2);assert.deepEqual(objects.get(originalPath),original);
  const result=await downloadExportArtifact(base,key,oldJob);assert.deepEqual(Buffer.from(await result.arrayBuffer()),original);
  state = (await db.query('select * from public.app_export_jobs')).rows[0];
  assert.equal(state.status, 'finalized');
  const fresh=await downloadExportArtifact(base,key,state);assert.deepEqual(Buffer.from(await fresh.arrayBuffer()),objects.get('/storage/v1/object/app-exports/'+state.storage_path));
  const signed=await createExportArtifactSignedDownload(base,key,state);assert.equal(new URL(signed.signedUrl).pathname,'/storage/v1/object/sign/app-exports/'+state.storage_path);assert.equal(new URL(signed.signedUrl).searchParams.get('token'),'fixture');
  for(const [path,bytes] of objects)if(path!==originalPath){assert.match(path,new RegExp(`^/storage/v1/object/app-exports/${org}/portal-price-list/${id}/[a-f0-9-]{36}/[^/]+\\.xlsx$`));assert.ok(bytes.length>0);}
 }finally{releaseFirst?.();globalThis.fetch=real;await db.close();}
});
