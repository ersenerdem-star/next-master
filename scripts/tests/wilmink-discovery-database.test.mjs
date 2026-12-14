import {test} from 'node:test';import assert from 'node:assert/strict';import {readFileSync} from 'node:fs';import {PGlite} from '@electric-sql/pglite';
import {parseWilminkProduct,wilminkReview,WILMINK_BRAND_URL} from '../../netlify/functions/_shared/catalog/wilmink-kolbenschmidt.mjs';
const org='00000000-0000-4000-8000-000000000001',actor='00000000-0000-4000-8000-000000000002',brand='00000000-0000-4000-8000-000000000003';
const html=readFileSync(new URL('./fixtures/wilmink-kolbenschmidt-41504600.html',import.meta.url),'utf8'),url='https://www.wilminkengineparts.com/en/piston/wg1380527';
const rpc=async(db,name,args=[])=> (await db.query(`select ${name}(${args.map((_,i)=>'$'+(i+1)).join(',')}) r`,args)).rows[0].r;
async function setup(){const db=new PGlite();await db.exec(`create role anon;create role authenticated;create role service_role;create schema auth;
create function auth.role()returns text language sql as $$select current_setting('request.jwt.claim.role',true)$$;
create function current_profile_org_id()returns uuid language sql as $$select '${org}'::uuid$$;create function current_profile_role()returns text language sql as $$select 'superadmin'$$;
create function normalize_part_code(text)returns text language sql immutable as $$select upper(regexp_replace($1,'[^a-zA-Z0-9]','','g'))$$;
create table organizations(id uuid primary key);create table profiles(id uuid primary key,organization_id uuid,role text,is_active boolean);create table brands(id uuid primary key,organization_id uuid,name text);
create table catalog_external_sources(id uuid default gen_random_uuid(),organization_id uuid,source_key text,is_active boolean,license_posture text,credential_boundary text,rate_limit_posture text,metadata jsonb);
create table catalog_products(id uuid primary key default gen_random_uuid(),organization_id uuid,brand_id uuid,product_code text,normalized_code text generated always as(normalize_part_code(product_code))stored,description text,description_tr text,weight_kg numeric,ean text,origin text,hs_code text,oem_no text,vehicle text,vehicle_model text,market_segment text,dimensions jsonb,updated_at timestamptz default now());
create table catalog_product_source_records(organization_id uuid,catalog_product_id uuid,source_key text,source_url text,source_product_id text,source_version text,payload_fingerprint text,unique(organization_id,catalog_product_id,source_key,payload_fingerprint));
create table catalog_observation_audit_ledger(organization_id uuid,actor_id uuid,action text,evidence_reference text,payload jsonb);
create table price_guard(value numeric);insert into price_guard values(99.25);
insert into organizations values('${org}');insert into profiles values('${actor}','${org}','superadmin',true);insert into brands values('${brand}','${org}','Kolbenschmidt');
insert into catalog_products(organization_id,brand_id,product_code,description,ean,origin,hs_code,oem_no)values('${org}','${brand}','41504600','Owner description','4028977841316','TR','001234','OLD');
insert into catalog_external_sources(organization_id,source_key,is_active,license_posture,credential_boundary,rate_limit_posture,metadata)values('${org}','wilmink_kolbenschmidt_v1',true,'internal_review_required','none','bounded','{"brand_engine_read_allowed":true,"brand_engine_enrichment_allowed":true,"allowed_brands":["Kolbenschmidt"],"allowed_evidence_hosts":["www.wilminkengineparts.com"],"approval_actor":"owner","publication_approval_reference":"request"}');`);
 for(const file of ['20261019225343_catalog_brand_engine.sql','20261019230301_catalog_brand_retry_checkpoints.sql','20261021191250_kolbenschmidt_wilmink_discovery.sql','20261021192534_wilmink_ean_hold_reporting.sql'])await db.exec(readFileSync(new URL('../../supabase/migrations/'+file,import.meta.url),'utf8'));
 await db.exec("set request.jwt.claim.role='service_role'");return db;}
async function ready(db){
 const j=await rpc(db,'start_catalog_wilmink_scan',[org,actor,crypto.randomUUID()]),claim=await rpc(db,'claim_catalog_brand_job',[org,j.id]);
 const before=(await db.query('select to_jsonb(p)b from catalog_products p')).rows[0].b;
 const product=wilminkReview(parseWilminkProduct(html,{sourceUrl:url}),before),page={pageUrl:WILMINK_BRAND_URL,page:1,pageFingerprint:'a'.repeat(64),urls:[url],nextUrl:WILMINK_BRAND_URL+'?page=2',lastPage:349};
 const cp={page,captured:[product]};await rpc(db,'checkpoint_catalog_brand_job',[org,j.id,claim.lease_token,0,null,cp,'pending',null,false,null]);return {j:claim,page,product};
}
test('source scan is idempotent, seals a reviewed child and next page atomically without changing catalog or prices',async()=>{const db=await setup();try{
 const {j,page,product}=await ready(db),again=await rpc(db,'start_catalog_wilmink_scan',[org,actor,crypto.randomUUID()]);assert.equal(again.id,j.id);
 const before=(await db.query('select to_jsonb(p)b from catalog_products p')).rows[0].b;
 const result=await rpc(db,'complete_catalog_wilmink_discovery',[org,j.id,j.lease_token,page,[product]]);assert.equal(result.matched,1);assert.equal(result.observed,1);
 assert.deepEqual((await db.query('select to_jsonb(p)b from catalog_products p')).rows[0].b,before);assert.equal((await db.query('select value::float from price_guard')).rows[0].value,99.25);
 const child=(await db.query('select status,next_index,manifest from catalog_brand_jobs where id=$1',[result.review_job])).rows[0];assert.equal(child.status,'reviewed');assert.equal(child.next_index,1);assert.deepEqual(child.manifest.codes,['41504600']);
 const receipt=(await db.query('select source_product_id,source_url from catalog_product_source_records')).rows[0];assert.deepEqual(receipt,{source_product_id:'WG1380527',source_url:url});
 const status=await rpc(db,'get_catalog_wilmink_status',[org]);assert.equal(status.pages,1);assert.equal(status.lastPage,349);assert.equal(status.matched,1);assert.equal(status.active,1);
 await rpc(db,'schedule_catalog_brand_job',[org,result.review_job,true]);const apply=await rpc(db,'claim_catalog_brand_job',[org,result.review_job]);
 const applied=await rpc(db,'apply_catalog_brand_job_item',[org,apply.id,apply.lease_token,0]);assert.equal(applied.fields.origin,'source_missing');assert.equal(applied.fields.description,'source_missing');assert(applied.changes.oem_no.startsWith('OLD; '));
 assert.equal((await db.query('select origin,hs_code,description from catalog_products')).rows[0].description,'Owner description');assert.equal((await db.query('select value::float from price_guard')).rows[0].value,99.25);
}finally{await db.close();}});
test('wrong source URL, immutable checkpoint, current tenant, actor and lease are enforced before any stage receipt',async()=>{const db=await setup();try{
 const {j,page,product}=await ready(db),args=[org,j.id,j.lease_token,page,[product]];
 await assert.rejects(rpc(db,'complete_catalog_wilmink_discovery',[actor,...args.slice(1)]),/LEASE_INVALID/);
 await assert.rejects(rpc(db,'complete_catalog_wilmink_discovery',[org,j.id,crypto.randomUUID(),page,[product]]),/LEASE_INVALID/);
 await assert.rejects(rpc(db,'complete_catalog_wilmink_discovery',[org,j.id,j.lease_token,{...page,nextUrl:WILMINK_BRAND_URL+'?page=3'},[product]]),/RECEIPT_INVALID/);
 const evil={...product,sourceUrl:'https://evil.invalid/en/piston/wg1380527'},badpage={...page,urls:[evil.sourceUrl]};await db.query('update catalog_brand_job_items set checkpoint=$1 where job_id=$2',[JSON.stringify({page:badpage,captured:[evil]}),j.id]);
 await assert.rejects(rpc(db,'complete_catalog_wilmink_discovery',[org,j.id,j.lease_token,badpage,[evil]]),/PRODUCT_URL_INVALID/);
 await db.exec("set request.jwt.claim.role='anon'");await assert.rejects(rpc(db,'start_catalog_wilmink_scan',[org,actor,crypto.randomUUID()]),/SERVICE_REQUIRED/);
 assert.equal((await db.query("select has_function_privilege('authenticated','complete_catalog_wilmink_discovery(uuid,uuid,uuid,jsonb,jsonb)','execute') allowed")).rows[0].allowed,false);
 assert.equal((await db.query('select count(*)::int n from catalog_product_source_records')).rows[0].n,0);
}finally{await db.close();}});
test('source revocation preserves pending work and an out-of-assortment signal never changes canonical lifecycle',async()=>{const db=await setup();try{
 const {j,page,product}=await ready(db);await db.exec('update catalog_external_sources set is_active=false');
 await assert.rejects(rpc(db,'complete_catalog_wilmink_discovery',[org,j.id,j.lease_token,page,[product]]),/SOURCE_UNAVAILABLE/);
 assert.equal((await db.query('select next_index from catalog_brand_jobs where id=$1',[j.id])).rows[0].next_index,0);
 assert.equal((await db.query('select count(*)::int n from catalog_product_source_records')).rows[0].n,0);
}finally{await db.close();}});

test('EAN conflicts are visible holds while exact article matches remain counted separately',async()=>{const db=await setup();try{
 await db.exec("update catalog_products set ean='9999999999999'");const {j,page,product}=await ready(db);assert.deepEqual(product.fields,{});await rpc(db,'complete_catalog_wilmink_discovery',[org,j.id,j.lease_token,page,[product]]);const status=await rpc(db,'get_catalog_wilmink_status',[org]);assert.equal(status.matched,1);assert.equal(status.held,1);assert.equal((await db.query('select ean from catalog_products')).rows[0].ean,'9999999999999');
}finally{await db.close();}});

const admitRecurring=db=>rpc(db,'admit_catalog_wilmink_recurring_discovery');
const scheduleTable='catalog_wilmink_discovery_schedule';
const currentSchedule=async db=>(await db.query(`select * from ${scheduleTable} where organization_id=$1`,[org])).rows[0];

const supportTable='catalog_wilmink_support_schedule';
const elringListing='https://www.wilminkengineparts.com/en/brands/elring';
const victorListing='https://www.wilminkengineparts.com/en/brands/victor-reinz';
const elringUrl='https://www.wilminkengineparts.com/en/shaft-seal-crankshaft/wg1194774';
const elringHtml=readFileSync(new URL('./fixtures/wilmink-elring-product.html',import.meta.url),'utf8');
const supportCompletionRepair=readFileSync(new URL('../../supabase/migrations/20261204090945_wilmink_support_completion_brands.sql',import.meta.url),'utf8');

async function setupRecurring({support=false,repair=true}={}){
 const db=await setup();
 try{
  await db.exec(`update catalog_external_sources set metadata=metadata||'{"approval_reference":"user-kolbenschmidt-engine-from-wilmink-2026-10-21"}'::jsonb;`);
  const migrate=async(...files)=>{for(const file of files)await db.exec(readFileSync(new URL('../../supabase/migrations/'+file,import.meta.url),'utf8'));};
  if(support){
   await db.exec(`alter table catalog_external_sources add column display_name text, add column base_url text,
      add column robots_posture text, add unique (organization_id,source_key);`);
   for(const name of ['Elring','Mahle','Glyco','Goetze']){
    const id=crypto.randomUUID();
    await db.query('insert into brands values($1,$2,$3)',[id,org,name]);
    await db.query(`insert into catalog_products (organization_id,brand_id,product_code,ean,oem_no)
      values($1,$2,$3,$4,'OLD')`,[org,id,...(name==='Elring'?['750.330','4041248525906']:['41504600','4028977841316'])]);
    if(!['Elring','Mahle'].includes(name))continue;
    const slug=name.toLowerCase();
    const metadata={brand_engine_read_allowed:true,brand_engine_enrichment_allowed:true,listing_available:true,
      allowed_brands:[name],approval_actor:'owner',publication_approval_reference:'request',
      approval_reference:'user-wilmink-support-elring-ina-continue-2026-10-22'};
    await db.query(`insert into catalog_external_sources (organization_id,source_key,display_name,base_url,is_active,
      license_posture,robots_posture,credential_boundary,rate_limit_posture,metadata)
      values($1,$2,$3,$4,true,'internal_review_required','allowed','none','bounded',$5)`,
     [org,`wilmink_${slug}_support_v1`,name,`https://www.wilminkengineparts.com/en/brands/${slug}`,JSON.stringify(metadata)]);
   }
   await migrate('20261022105853_wilmink_elring_ina_support.sql','20261022111100_wilmink_support_hold_details.sql');
  }
  await migrate('20261023114529_catalog_wilmink_autonomous_completion.sql','20261023120415_catalog_wilmink_progress.sql');
  if(support)await migrate('20261023193751_mahle_wilmink_support.sql','20261024193000_catalog_dispatch_source_gate.sql',
    '20261024200000_wilmink_glyco_goetze_nural_support.sql');
  await db.exec(`create function public.admit_catalog_knorr_application() returns jsonb language plpgsql as $$begin perform 1 from public.catalog_brand_jobs child join public.catalog_brand_jobs parent on parent.id::text=child.manifest->>'discovery_job' where false;return null;end$$;`);
  await migrate('20261117122504_catalog_dispatch_parent_lookup_performance.sql','20261204080557_wilmink_kolbenschmidt_recurring_discovery.sql');
  if(support)await migrate('20261204083528_wilmink_support_recurring_discovery.sql');
  if(support&&repair)await db.exec(supportCompletionRepair);
  return db;
 }catch(error){await db.close();throw error;}
}

async function schedulePilot(db,enabled=true){
 await db.query(`insert into ${scheduleTable} (organization_id,created_by,enabled,next_at,interval_days)
  values ($1,$2,$3,now()-interval '1 minute',1)`,[org,actor,enabled]);
}
const immediatelyDue=db=>db.query(`update ${scheduleTable} set next_at=now()-interval '1 second' where organization_id=$1`,[org]);

async function finishPilot(db,id,{nextPage=2,lastPage}={}){
 const claim=await rpc(db,'claim_catalog_brand_job',[org,id]);
 assert(claim);
 const before=(await db.query('select to_jsonb(p)b from catalog_products p')).rows[0].b;
 const sourceProduct=parseWilminkProduct(html,{sourceUrl:url});
 const product=wilminkReview(sourceProduct,before);
 const sourcePage=parseInt(new URL(claim.manifest.page_url).searchParams.get('page')||'1',10);
 const page={pageUrl:claim.manifest.page_url,page:sourcePage,pageFingerprint:'a'.repeat(64),urls:[url],
  nextUrl:nextPage===null?null:WILMINK_BRAND_URL+'?page='+nextPage,lastPage:lastPage??(nextPage===null?sourcePage:349)};
 await rpc(db,'checkpoint_catalog_brand_job',[org,claim.id,claim.lease_token,0,null,{page,captured:[product]},'pending',null,false,null]);
 return {before,product,result:await rpc(db,'complete_catalog_wilmink_discovery',[org,claim.id,claim.lease_token,page,[product]])};
}

test('recurring Wilmink scheduling is opt-in, organization-scoped and continuously checks source authorization',async()=>{
 const db=await setupRecurring();try{
  assert.equal(await admitRecurring(db),null);
  await schedulePilot(db,false);assert.equal(await admitRecurring(db),null);
  await db.query(`update ${scheduleTable} set enabled=true,next_at=now()+interval '1 day' where organization_id=$1`,[org]);
  assert.equal(await admitRecurring(db),null);
  await immediatelyDue(db);
  await db.exec('update profiles set is_active=false');assert.equal(await admitRecurring(db),null);
  await db.exec('update profiles set is_active=true;update catalog_external_sources set is_active=false');assert.equal(await admitRecurring(db),null);
  await db.exec('update catalog_external_sources set is_active=true');
  const unauthorizedOrg=crypto.randomUUID();
  await db.query('insert into organizations values($1)',[unauthorizedOrg]);
  await db.query(`update ${scheduleTable} set organization_id=$1 where organization_id=$2`,[unauthorizedOrg,org]);
  assert.equal(await admitRecurring(db),null);
  assert.equal((await db.query('select count(*)::int n from catalog_brand_jobs')).rows[0].n,0);
  for(const role of ['anon','authenticated']){
   const rights=(await db.query(`select has_function_privilege($1,'admit_catalog_wilmink_recurring_discovery()','execute') rpc,
    has_table_privilege($1,'${scheduleTable}','insert') scheduling`,[role])).rows[0];
   assert.deepEqual(rights,{rpc:false,scheduling:false});
  }
  await db.exec("set request.jwt.claim.role='authenticated'");
  await assert.rejects(admitRecurring(db),/WILMINK_SERVICE_REQUIRED/);
 }finally{await db.close();}
});

test('recurring Wilmink seals one read-only page and advances only from its verified next URL',async()=>{
 const db=await setupRecurring();try{
  await schedulePilot(db);
  const scheduled=await admitRecurring(db);assert(scheduled);
  const first=await currentSchedule(db);
  assert.equal(first.last_job_id,scheduled);assert.equal(first.page,1);assert(new Date(first.next_at)>new Date());
  assert.equal(await admitRecurring(db),null);await immediatelyDue(db);assert.equal(await admitRecurring(db),null);

  const {before,product,result}=await finishPilot(db,scheduled);
  assert.equal(result.next_job,null);assert.equal(result.matched,1);
  const receipt=(await db.query('select manifest,mode,status from catalog_brand_jobs where id=$1',[result.review_job])).rows[0];
  assert.equal(receipt.manifest.wilmink_recurring,true);assert.equal(receipt.manifest.discovery_job,scheduled);
  assert.equal(receipt.mode,'stage');assert.equal(receipt.status,'reviewed');assert.deepEqual(receipt.manifest.codes,['41504600']);
  assert.equal((await db.query("select metadata->'automatic_apply' granted from catalog_external_sources")).rows[0].granted,true);
  assert.equal(await rpc(db,'admit_catalog_wilmink_application'),null);
  await assert.rejects(rpc(db,'schedule_catalog_brand_job',[org,result.review_job,true]),/catalog_wilmink_recurring_stage_only/);
  assert.equal((await rpc(db,'get_catalog_wilmink_application_progress',[org,'wilmink_kolbenschmidt_v1'])).pendingProducts,0);
  const progress=await rpc(db,'get_catalog_wilmink_status',[org]);
  assert.equal(progress.recurring,true);assert.equal(progress.pages,1);assert.equal(progress.currentPage,1);

  const next=await admitRecurring(db);assert(next);assert.notEqual(next,scheduled);
  const pageTwo=(await db.query("select manifest->>'page_url' url from catalog_brand_jobs where id=$1",[next])).rows[0];
  assert.equal(pageTwo.url,WILMINK_BRAND_URL+'?page=2');assert.equal((await currentSchedule(db)).page,2);
  assert.equal((await rpc(db,'get_catalog_wilmink_status',[org])).currentPage,2);
  assert.equal(await admitRecurring(db),null);
  await finishPilot(db,next,{nextPage:null});await immediatelyDue(db);
  assert(await admitRecurring(db));assert.equal((await currentSchedule(db)).page,1);
  assert.equal(product.code,'41504600');
  assert.deepEqual((await db.query('select to_jsonb(p)b from catalog_products p')).rows[0].b,before);
  assert.equal((await db.query('select value::float from price_guard')).rows[0].value,99.25);
  assert.equal((await db.query('select count(*)::int n from catalog_brand_item_applications')).rows[0].n,0);
 }finally{await db.close();}
});

test('terminal source failure keeps the recurring job reference for diagnosis',async()=>{
 const db=await setupRecurring();try{
  await schedulePilot(db);
  const job=await admitRecurring(db);
  await db.query("update catalog_brand_jobs set status='failed',error_message='WILMINK_HTTP_403' where id=$1",[job]);
  await immediatelyDue(db);assert.equal(await admitRecurring(db),null);
  assert.equal((await currentSchedule(db)).last_job_id,job);
  assert.equal((await db.query('select count(*)::int n from catalog_brand_jobs')).rows[0].n,1);
 }finally{await db.close();}
});


test('recurring Wilmink does not restart a sweep when later pages lack the verified next link',async()=>{
 const db=await setupRecurring();try{
  await schedulePilot(db);
  const job=await admitRecurring(db);
  await finishPilot(db,job,{nextPage:null,lastPage:3});
  await immediatelyDue(db);assert.equal(await admitRecurring(db),null);
  assert.equal((await currentSchedule(db)).last_job_id,job);
 }finally{await db.close();}
});

test('ordinary Wilmink scan still has its existing continuation and approved publish mode',async()=>{
 const db=await setupRecurring();try{
  await schedulePilot(db);
  const pilot=await admitRecurring(db);assert(pilot);
  const {j,page,product}=await ready(db);
  assert.notEqual(j.id,pilot);assert.notEqual(j.manifest.wilmink_recurring,true);
  const result=await rpc(db,'complete_catalog_wilmink_discovery',[org,j.id,j.lease_token,page,[product]]);
  assert(result.next_job);
  const next=(await db.query("select manifest->>'page_url' url from catalog_brand_jobs where id=$1",[result.next_job])).rows[0];
  assert.equal(next.url,WILMINK_BRAND_URL+'?page=2');
  const admitted=await rpc(db,'admit_catalog_wilmink_application');
  assert.equal(admitted.id,result.review_job);
  assert.equal((await db.query('select mode from catalog_brand_jobs where id=$1',[admitted.id])).rows[0].mode,'publish');
 }finally{await db.close();}
});

const admitSupport=db=>rpc(db,'admit_catalog_wilmink_support_recurring_discovery');
const supportStatus=(db,name='Elring')=>rpc(db,'get_catalog_wilmink_support_status',[org,name]);

async function scheduleSupport(db,name,{enabled=true,minutesAgo=1}={}){
 await db.query(`insert into ${supportTable} (organization_id,brand,created_by,enabled,next_at,interval_days)
  values ($1,$2,$3,$4,now()-make_interval(mins=>$5),1)`,[org,name,actor,enabled,minutesAgo]);
}

async function readySupport(db,id,{nextPage=2,lastPage}={}){
 const claim=await rpc(db,'claim_catalog_brand_job',[org,id]);
 assert(claim);
 const name=claim.manifest.brand;
 const before=(await db.query('select to_jsonb(p)b from catalog_products p join brands b on b.id=p.brand_id where b.name=$1',[name])).rows[0].b;
 const sourceUrl=name==='Elring'?elringUrl:url;
 const productHtml=name==='Elring'?elringHtml:html.replaceAll('Kolbenschmidt',name);
 const product=wilminkReview(parseWilminkProduct(productHtml,{sourceUrl,expectedBrand:name}),before);
 const sourcePage=Number(new URL(claim.manifest.page_url).searchParams.get('page')||1);
 const listing=name==='Victor Reinz'?victorListing:elringListing.replace('elring',name.toLowerCase());
 const page={pageUrl:claim.manifest.page_url,page:sourcePage,pageFingerprint:'b'.repeat(64),urls:[sourceUrl],
  nextUrl:nextPage===null?null:`${listing}?page=${nextPage}`,lastPage:lastPage??(nextPage===null?sourcePage:349)};
 await rpc(db,'checkpoint_catalog_brand_job',[org,claim.id,claim.lease_token,0,null,{page,captured:[product]},'pending',null,false,null]);
 return ()=>rpc(db,'complete_catalog_wilmink_support',[org,claim.id,claim.lease_token,page,[product]]);
}

test('recurring support seals Elring review receipts and continues from the next source page without publishing',async()=>{
 const db=await setupRecurring({support:true});try{
  const before=(await db.query('select to_jsonb(p)b from catalog_products p order by p.id')).rows;
  const price=(await db.query('select * from price_guard')).rows;
  assert.equal(await admitSupport(db),null);
  await scheduleSupport(db,'Elring');
  const first=await admitSupport(db);assert(first);
  assert.equal(await admitSupport(db),null);
  const queued=await supportStatus(db);
  assert.equal(queued.active,1);assert.equal(queued.currentPage,1);assert.equal(queued.recurring,true);

  const finish=await readySupport(db,first);
  await db.exec("update catalog_external_sources set robots_posture='unknown' where source_key='wilmink_elring_support_v1'");
  await assert.rejects(finish(),/WILMINK_SOURCE_UNAVAILABLE/);
  await db.exec("update catalog_external_sources set robots_posture='allowed' where source_key='wilmink_elring_support_v1'");
  const result=await finish();
  assert.equal(result.next_job,null);assert.equal(result.matched,1);
  const child=(await db.query('select manifest,mode,status from catalog_brand_jobs where id=$1',[result.review_job])).rows[0];
  assert.equal(child.manifest.wilmink_recurring,true);assert.equal(child.manifest.discovery_job,first);
  assert.equal(child.mode,'stage');assert.equal(child.status,'reviewed');assert.deepEqual(child.manifest.codes,['750.330']);
  assert.equal((await db.query("select metadata->'automatic_apply' granted from catalog_external_sources where source_key='wilmink_elring_support_v1'")).rows[0].granted,true);
  assert.equal(await rpc(db,'admit_catalog_wilmink_application'),null);
  await assert.rejects(rpc(db,'schedule_catalog_brand_job',[org,result.review_job,true]),/catalog_wilmink_recurring_stage_only/);
  assert.equal((await rpc(db,'get_catalog_wilmink_application_progress',[org,'wilmink_elring_support_v1'])).pendingProducts,0);
  const done=await supportStatus(db);
  assert.equal(done.pages,1);assert.equal(done.matched,1);assert.equal(done.currentPage,1);

  assert.equal(await admitSupport(db),null);
  await db.query(`update ${supportTable} set next_at=now()-interval '1 second' where brand='Elring'`);
  const substituteNext=next=>db.query(`update catalog_brand_job_items
   set observation=jsonb_set(observation,'{page,nextUrl}',to_jsonb($1::text)) where job_id=$2`,[next,first]);
  await substituteNext('https://www.wilminkengineparts.com/en/brands/mahle?page=2');
  assert.equal(await admitSupport(db),null);
  await substituteNext(`${elringListing}?page=2`);
  const second=await admitSupport(db);assert(second);assert.notEqual(second,first);
  assert.equal((await db.query("select manifest->>'page_url' url from catalog_brand_jobs where id=$1",[second])).rows[0].url,`${elringListing}?page=2`);
  assert.equal((await supportStatus(db)).currentPage,2);
  await (await readySupport(db,second,{nextPage:null}))();
  await db.query(`update ${supportTable} set next_at=now()-interval '1 second' where brand='Elring'`);
  const restart=await admitSupport(db);assert(restart);
  assert.equal((await supportStatus(db)).currentPage,1);
  assert.deepEqual((await db.query('select to_jsonb(p)b from catalog_products p order by p.id')).rows,before);
  assert.deepEqual((await db.query('select * from price_guard')).rows,price);
  assert.equal((await db.query('select count(*)::int n from catalog_brand_item_applications')).rows[0].n,0);
 }finally{await db.close();}
});

test('recurring support excludes unauthorized listings and admits one brand until the outstanding job finishes',async()=>{
 const db=await setupRecurring({support:true});try{
  await scheduleSupport(db,'Elring',{enabled:false,minutesAgo:3});
  assert.equal(await admitSupport(db),null);
  await db.exec(`update ${supportTable} set enabled=true;update catalog_external_sources
   set base_url='https://example.invalid/en/brands/elring' where source_key='wilmink_elring_support_v1'`);
  assert.equal(await admitSupport(db),null);
  await db.query('update catalog_external_sources set base_url=$1,robots_posture=null where source_key=$2',[elringListing,'wilmink_elring_support_v1']);
  assert.equal(await admitSupport(db),null);
  await db.exec("update catalog_external_sources set robots_posture='allowed',metadata=metadata||'{\"listing_available\":false}'::jsonb where source_key='wilmink_elring_support_v1'");
  assert.equal(await admitSupport(db),null);
  await db.exec("update catalog_external_sources set metadata=metadata||'{\"listing_available\":true}'::jsonb where source_key='wilmink_elring_support_v1';update profiles set is_active=false");
  assert.equal(await admitSupport(db),null);
  await db.exec('update profiles set is_active=true');
  const otherOrg=crypto.randomUUID();
  await db.query('insert into organizations values($1)',[otherOrg]);
  await db.query(`update ${supportTable} set organization_id=$1`,[otherOrg]);
  assert.equal(await admitSupport(db),null);
  await db.query(`update ${supportTable} set organization_id=$1`,[org]);
  for(const role of ['anon','authenticated']){
   const rights=(await db.query(`select has_function_privilege($1,'admit_catalog_wilmink_support_recurring_discovery()','execute') rpc,
    has_table_privilege($1,'${supportTable}','insert') scheduling`,[role])).rows[0];
   assert.deepEqual(rights,{rpc:false,scheduling:false});
  }
  await db.exec("set request.jwt.claim.role='authenticated'");
  await assert.rejects(admitSupport(db),/WILMINK_SERVICE_REQUIRED/);
  await db.exec("set request.jwt.claim.role='service_role'");
  await scheduleSupport(db,'Mahle');
  const elring=await admitSupport(db);assert(elring);
  assert.equal(await admitSupport(db),null);
  await db.query("update catalog_brand_jobs set status='paused' where id=$1",[elring]);
  assert.equal(await admitSupport(db),null);
  await db.query("update catalog_brand_jobs set status='failed',error_message='WILMINK_HTTP_503',updated_at=now()-interval '20 minutes' where id=$1",[elring]);
  assert.equal(await rpc(db,'next_catalog_brand_dispatch'),null);
  await db.query(`update ${supportTable} set next_at=now()-interval '2 minutes' where brand='Elring'`);
  const mahle=await admitSupport(db);assert(mahle);assert.notEqual(mahle,elring);
  assert.equal((await supportStatus(db,'Mahle')).currentPage,1);
  assert.equal((await db.query(`select last_job_id from ${supportTable} where brand='Elring'`)).rows[0].last_job_id,elring);
 }finally{await db.close();}
});

test('Victor Reinz retries a stale cursor, seals valid range evidence and starts a fresh scan without writing products',async()=>{
 const db=await setupRecurring({support:true});
 try{
  for(const file of ['20261210103213_victor_reinz_wilmink_recurring_review.sql','20261214104827_victor_reinz_wilmink_page_range_recovery.sql']){
   await db.exec(readFileSync(new URL('../../supabase/migrations/'+file,import.meta.url),'utf8'));
  }
  const brandId=crypto.randomUUID();
  const sourceKey='wilmink_victor_reinz_product_catalog';
  await db.query("insert into brands values($1,$2,'Victor Reinz')",[brandId,org]);
  await db.query("insert into catalog_products(organization_id,brand_id,product_code) values($1,$2,'41504600')",[org,brandId]);
  await db.query(`insert into catalog_external_sources
   (organization_id,source_key,base_url,is_active,license_posture,robots_posture,credential_boundary,rate_limit_posture,metadata)
   values($1,$2,$3,true,'allowed','allowed','none','bounded',$4)`,
   [org,sourceKey,victorListing,JSON.stringify({
    allowed_brands:['Victor Reinz'],automated_read_only_approved:true,automatic_apply:false,
    brand_engine_enrichment_allowed:false,brand_engine_read_allowed:true,internal_observation_allowed:true,
    listing_available:true,public_republication:false,victor_reinz_discovery_approved:true,
   })]);
  const productsBefore=(await db.query('select to_jsonb(p)b from catalog_products p order by p.id')).rows;
  const pricesBefore=(await db.query('select * from price_guard')).rows;
  const schedule=async()=>(await db.query(`select page,last_job_id,next_at from ${supportTable} where brand='Victor Reinz'`)).rows[0];
  const due=()=>db.query(`update ${supportTable} set next_at=now()-interval '1 second' where brand='Victor Reinz'`);
  await scheduleSupport(db,'Victor Reinz');
  await db.query(`update ${supportTable} set page=218 where brand='Victor Reinz'`);

  const oldJob=await admitSupport(db);
  const oldClaim=await rpc(db,'claim_catalog_brand_job',[org,oldJob]);
  const checkpoint=(claim,value={},error=null)=>rpc(db,'checkpoint_catalog_brand_job',[
   org,claim.id,claim.lease_token,0,null,value,'pending',error,false,error?'failed':null,
  ]);
  await checkpoint(oldClaim,{},'WILMINK_BRAND_PAGE_EMPTY_OR_INVALID');
  await due();
  assert.equal(await admitSupport(db),null);
  assert(new Date((await supportStatus(db,'Victor Reinz')).nextAt)>new Date());
  await db.query("update catalog_brand_jobs set updated_at=now()-interval '31 minutes' where id=$1",[oldJob]);
  assert.equal(await admitSupport(db),oldJob);
  const claim=await rpc(db,'claim_catalog_brand_job',[org,oldJob]);

  const rangeProbe={
   checkedAt:new Date().toISOString(),
   outOfRange:{pageUrl:victorListing+'?page=218',page:218,displayedPage:130,lastPage:130,pageFingerprint:'a'.repeat(64),hasProductCards:false},
   first:{pageUrl:victorListing,page:1,displayedPage:1,lastPage:130,pageFingerprint:'b'.repeat(64),hasProductCards:true,nextUrl:victorListing+'?page=2'},
   terminal:{pageUrl:victorListing+'?page=130',page:130,displayedPage:130,lastPage:130,pageFingerprint:'c'.repeat(64),hasProductCards:true,nextUrl:null},
  };
  const recover=async(token=claim.lease_token)=>rpc(db,'complete_victor_reinz_wilmink_range_recovery',[org,oldJob,token]);
  await assert.rejects(recover(crypto.randomUUID()),/WILMINK_RANGE_LEASE_INVALID/);
  await checkpoint(claim,{rangeProbe:{...rangeProbe,terminal:{...rangeProbe.terminal,hasProductCards:false}}});
  await assert.rejects(recover(),/WILMINK_BRAND_PAGE_RANGE_UNCONFIRMED/);
  assert.equal((await schedule()).page,218);
  await checkpoint(claim,{rangeProbe});
  await db.query('update catalog_external_sources set is_active=false where source_key=$1',[sourceKey]);
  await assert.rejects(recover(),/WILMINK_SOURCE_UNAVAILABLE/);
  await db.query('update catalog_external_sources set is_active=true where source_key=$1',[sourceKey]);
  const recovery={restartPage:1,verifiedLastPage:130};
  assert.deepEqual(await recover(),recovery);
  assert.deepEqual(await recover(),recovery);
  const receipt=(await db.query('select observation,state from catalog_brand_job_items where job_id=$1',[oldJob])).rows[0];
  assert.deepEqual(receipt,{state:'reviewed',observation:{paginationRecovery:rangeProbe}});
  assert.equal((await schedule()).page,1);
  assert.equal((await schedule()).last_job_id,null);
  assert.equal((await supportStatus(db,'Victor Reinz')).pages,0);

  const first=await admitSupport(db);
  assert(first);
  const firstScan=async id=>(await db.query("select manifest->>'scan_id' scan from catalog_brand_jobs where id=$1",[id])).rows[0].scan;
  assert.notEqual(await firstScan(first),await firstScan(oldJob));
  await (await readySupport(db,first,{lastPage:2}))();
  await due();
  const second=await admitSupport(db);
  assert(second);
  assert.equal((await schedule()).page,2);
  assert.equal(await firstScan(first),await firstScan(second));
  await (await readySupport(db,second,{nextPage:null}))();
  assert.equal((await supportStatus(db,'Victor Reinz')).pages,2);
  assert(new Date((await schedule()).next_at).getTime()>Date.now()+6*24*60*60*1000);
  assert.equal(await admitSupport(db),null);
  assert.deepEqual((await db.query('select to_jsonb(p)b from catalog_products p order by p.id')).rows,productsBefore);
  assert.deepEqual((await db.query('select * from price_guard')).rows,pricesBefore);
  assert.equal((await db.query('select count(*)::int n from catalog_brand_item_applications')).rows[0].n,0);
 }finally{await db.close();}
});

test('manual Wilmink support retains its existing chain and approved publication',async()=>{
 const db=await setupRecurring({support:true});try{
  await scheduleSupport(db,'Elring');
  const recurring=await admitSupport(db);assert(recurring);
  const manual=await rpc(db,'start_catalog_wilmink_support',[org,actor,crypto.randomUUID(),'Elring',[]]);
  assert.notEqual(manual.id,recurring);assert.notEqual(manual.manifest.wilmink_recurring,true);
  const result=await (await readySupport(db,manual.id))();
  assert(result.next_job);
  assert.equal((await supportStatus(db)).recurring,false);
  const admitted=await rpc(db,'admit_catalog_wilmink_application');
  assert.equal(admitted.id,result.review_job);
  assert.equal((await db.query('select mode from catalog_brand_jobs where id=$1',[admitted.id])).rows[0].mode,'publish');
 }finally{await db.close();}
});

for(const name of ['Glyco','Goetze']){
 test(`${name} resumes a saved review and admits its verified second page after the completion repair`,async()=>{
  const db=await setupRecurring({support:true,repair:false});try{
   await scheduleSupport(db,name);
   const first=await admitSupport(db);assert(first);
   const finish=await readySupport(db,first);
   await assert.rejects(finish(),/WILMINK_LEASE_INVALID/);
   const saved=(await db.query('select checkpoint from catalog_brand_job_items where job_id=$1',[first])).rows[0].checkpoint;
   const previous=(await db.query('select lease_token from catalog_brand_jobs where id=$1',[first])).rows[0].lease_token;
   await rpc(db,'checkpoint_catalog_brand_job',[org,first,previous,0,null,saved,'pending','WILMINK_LEASE_INVALID',false,'failed']);

   await db.exec(supportCompletionRepair);
   await rpc(db,'schedule_catalog_brand_job',[org,first,false]);
   const resumed=await rpc(db,'claim_catalog_brand_job',[org,first]);assert(resumed);
   assert.notEqual(resumed.lease_token,previous);
   assert.deepEqual((await db.query('select checkpoint from catalog_brand_job_items where job_id=$1',[first])).rows[0].checkpoint,saved);
   await assert.rejects(finish(),/WILMINK_LEASE_INVALID/);
   const result=await rpc(db,'complete_catalog_wilmink_support',[org,first,resumed.lease_token,saved.page,saved.captured]);
   assert.equal(result.matched,1);assert.equal(result.next_job,null);
   const child=(await db.query('select manifest,mode,status from catalog_brand_jobs where id=$1',[result.review_job])).rows[0];
   assert.equal(child.manifest.wilmink_recurring,true);assert.equal(child.manifest.discovery_job,first);
   assert.equal(child.mode,'stage');assert.equal(child.status,'reviewed');
   assert.equal(await rpc(db,'admit_catalog_wilmink_application'),null);
   assert.equal(await admitSupport(db),null);

   await db.query(`update ${supportTable} set next_at=now()-interval '1 second' where brand=$1`,[name]);
   const second=await admitSupport(db);assert(second);assert.notEqual(second,first);
   const secondPage=(await db.query("select manifest->>'page_url' url from catalog_brand_jobs where id=$1",[second])).rows[0].url;
   assert.equal(secondPage,saved.page.nextUrl);
   const secondResult=await (await readySupport(db,second,{nextPage:null}))();
   assert.equal(secondResult.matched,1);assert.equal(secondResult.next_job,null);
   assert.equal((await supportStatus(db,name)).currentPage,2);
   assert.equal((await db.query('select count(*)::int n from catalog_brand_item_applications')).rows[0].n,0);
  }finally{await db.close();}
 });
}
