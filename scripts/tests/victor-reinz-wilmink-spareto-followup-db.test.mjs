import assert from 'node:assert/strict';
import {readdirSync,readFileSync} from 'node:fs';
import {test} from 'node:test';
import {PGlite} from '@electric-sql/pglite';

const org='10000000-0000-4000-8000-000000000001';
const actor='10000000-0000-4000-8000-000000000002';
const brand='10000000-0000-4000-8000-000000000003';
const article='10000000-0000-4000-8000-000000000004';
const disputedArticle='10000000-0000-4000-8000-000000000005';
const wilminkJob='10000000-0000-4000-8000-000000000006';
const spareto='spareto_victor_reinz_product_catalog';
const wilmink='wilmink_victor_reinz_product_catalog';
const listing='https://www.wilminkengineparts.com/en/brands/victor-reinz';
const indexShard='https://spareto.com/sitemaps/spareto.com/products/sitemap1.xml.gz';
const ean='4026634106501';
const code='01-12612-53';
const disputedCode='71-34087-00';
const itemUrl=`https://spareto.com/products/reinz-full-gasket-set-engine-1/${code}`;
const migrations=new URL('../../supabase/migrations/',import.meta.url);

function migration(name){
 const file=readdirSync(migrations).find(nameMatching=>nameMatching.endsWith(`_${name}.sql`));
 assert(file,`Missing migration ${name}`);
 return readFileSync(new URL(file,migrations),'utf8');
}

test('Wilmink pages enter a deduplicated Spareto stage batch only after a unique exact link is indexed',async()=>{
 const db=new PGlite();
 try{
  await db.exec(`create role anon; create role authenticated; create role service_role bypassrls;
   create schema auth;
   create function auth.role() returns text language sql as $$select current_setting('request.jwt.claim.role',true)$$;
   create table public.organizations(id uuid primary key);
   create table public.profiles(id uuid primary key,organization_id uuid,role text,is_active boolean);
   create table public.brands(id uuid primary key,organization_id uuid,name text);
   create table public.catalog_external_sources(id uuid default gen_random_uuid(),organization_id uuid,source_key text,base_url text,license_posture text,robots_posture text,credential_boundary text,rate_limit_posture text,is_active boolean,metadata jsonb,updated_at timestamptz default now());
   create table public.catalog_products(id uuid primary key,organization_id uuid,brand_id uuid,product_code text,ean text);
   create table public.catalog_wilmink_support_schedule(organization_id uuid,brand text,enabled boolean);
   create table public.catalog_brand_jobs(id uuid primary key default gen_random_uuid(),organization_id uuid not null,created_by uuid not null,idempotency_key uuid not null,manifest jsonb not null,mode text not null default 'stage',status text not null default 'queued',total_items integer not null,next_index integer not null default 0,created_at timestamptz default now(),updated_at timestamptz default now(),unique(organization_id,idempotency_key),unique(id,organization_id));
   create table public.catalog_brand_job_items(job_id uuid,organization_id uuid,item_index int,product_code text,state text default 'pending',observation jsonb,primary key(job_id,item_index),foreign key(job_id,organization_id) references public.catalog_brand_jobs(id,organization_id));
   grant select on public.profiles,public.brands,public.catalog_external_sources,public.catalog_products,public.catalog_wilmink_support_schedule to service_role;
   grant select,insert,update on public.catalog_brand_jobs,public.catalog_brand_job_items to service_role;
   insert into public.organizations values('${org}');
   insert into public.profiles values('${actor}','${org}','superadmin',true);
   insert into public.brands values('${brand}','${org}','Victor Reinz');
   insert into public.catalog_wilmink_support_schedule values('${org}','Victor Reinz',true);
   insert into public.catalog_products values('${article}','${org}','${brand}','${code}',null),('${disputedArticle}','${org}','${brand}','${disputedCode}',null);`);
  const safety={allowed_brands:['Victor Reinz'],automated_read_only_approved:true,internal_observation_allowed:true,automatic_apply:false,public_republication:false};
  const sparetoMetadata={...safety,source_links_reference:'user-elring-victor-reinz-official-and-spareto-links-2026-09-22'};
  const wilminkMetadata={...safety,brand_engine_read_allowed:true,brand_engine_enrichment_allowed:false,victor_reinz_discovery_approved:true};
  for(const [key,base,metadata] of [[spareto,'https://spareto.com/products?utf8=%E2%9C%93&sort_by=&brand%5B%5D=VICTOR%20REINZ',sparetoMetadata],[wilmink,listing,wilminkMetadata]]){
   await db.query("insert into public.catalog_external_sources(organization_id,source_key,base_url,license_posture,robots_posture,credential_boundary,rate_limit_posture,is_active,metadata) values($1,$2,$3,'allowed','allowed','none','bounded',true,$4)",[org,key,base,JSON.stringify(metadata)]);
  }
  await db.exec(migration('victor_reinz_spareto_exact_review_pilot'));
  await db.exec(migration('victor_reinz_spareto_sitemap_index'));
  await db.exec(migration('victor_reinz_wilmink_spareto_followup'));
  await db.exec(migration('victor_reinz_spareto_sitemap_readonly_source_policy'));
  const admit=async()=>(await db.query('select public.admit_catalog_victor_reinz_spareto_followup() id')).rows[0].id;
  await assert.rejects(admit(),/SERVICE_REQUIRED/);
  await db.exec(`insert into public.catalog_victor_reinz_spareto_schedule(organization_id,created_by,enabled,evidence_sha256,evidence_reference) values('${org}','${actor}',true,repeat('a',64),'seed.csv');
    insert into public.catalog_victor_reinz_spareto_sitemap_state(organization_id,enabled) values('${org}',true);`);
  const manifest={brand:'Victor Reinz',source_key:wilmink,adapter:'wilmink-support-discovery.v1',wilmink_recurring:true,page_url:listing};
  await db.query("insert into public.catalog_brand_jobs(id,organization_id,created_by,idempotency_key,manifest,total_items,next_index,status) values($1,$2,$3,gen_random_uuid(),$4,1,1,'reviewed')",[wilminkJob,org,actor,JSON.stringify(manifest)]);
  const products=[[article,code],[disputedArticle,disputedCode]].map(([id,codeValue])=>({
   before:{id},code:codeValue,exactIdentity:true,brand:'Victor Reinz',sourceKey:wilmink,authority:'distributor',
   fingerprint:'b'.repeat(64),sourceUrl:'https://www.wilminkengineparts.com/en/full-gasket-kit-engine/wg1238550',sourceFields:{ean},
  }));
  await db.query("insert into public.catalog_brand_job_items values($1,$2,0,'WILMINK-PAGE-1','reviewed',$3)",[wilminkJob,org,JSON.stringify({products})]);
  await db.exec("set role service_role; set request.jwt.claim.role='service_role'");
  assert.equal(await admit(),null);
  assert.equal((await db.query('select count(*)::int n from public.catalog_victor_reinz_spareto_followups')).rows[0].n,0);
  await db.exec(`reset role; update public.catalog_external_sources set metadata=metadata||'{"victor_reinz_wilmink_bridge_approved":true}' where source_key='${spareto}'; set role service_role`);
  assert.equal(await admit(),null);
  assert.equal((await db.query('select count(*)::int n from public.catalog_victor_reinz_spareto_followups')).rows[0].n,2);
  const claim=async()=>(await db.query('select public.claim_catalog_victor_reinz_spareto_sitemap() job')).rows[0].job;
  const checkpoint=async(job,shards,links,error=null,retryAt=null)=>(await db.query(
   'select public.checkpoint_catalog_victor_reinz_spareto_sitemap($1,$2,$3,$4,$5,$6,$7) saved',
   [org,job.token,job.url,shards==null?null:JSON.stringify(shards),links==null?null:JSON.stringify(links),error,retryAt],
  )).rows[0].saved;
  const due=()=>db.exec("update public.catalog_victor_reinz_spareto_sitemap_state set next_at=now()");
  assert.equal((await db.query("select has_table_privilege(current_user,'public.catalog_external_sources','UPDATE') permitted")).rows[0].permitted,false);
  assert.equal(await checkpoint(await claim(),null,null,'CATALOG_SOURCE_BUDGET_WAIT','2026-12-11T01:00:00Z'),true);
  assert.equal(await claim(),null);
  await due();
  assert.equal(await checkpoint(await claim(),[indexShard],null),true);
  await due();
  const shard=await claim();
  assert.equal(shard.url,indexShard);
  assert.equal(await checkpoint(shard,null,[
   {code,sourceUrl:itemUrl},
   {code:disputedCode,sourceUrl:`https://spareto.com/products/reinz-gasket-oil-sump/${disputedCode}`},
   {code:disputedCode,sourceUrl:`https://spareto.com/products/reinz-gasket/${disputedCode}`},
  ]),true);
  const job=await admit();
  assert(job);
  const created=(await db.query('select mode,manifest,total_items from public.catalog_brand_jobs where id=$1',[job])).rows[0];
  assert.equal(created.mode,'stage');
  assert.equal(created.total_items,1);
  assert.equal(created.manifest.wilmink_spareto_followup,true);
  assert.deepEqual(created.manifest.products,[{code,sourceUrl:itemUrl,expectedEan:ean,catalogProductId:article,wilminkJobId:wilminkJob}]);
  assert.equal(await admit(),null);
  await assert.rejects(db.query("update public.catalog_brand_jobs set mode='publish' where id=$1",[job]),/IMMUTABLE/);
  assert.equal((await db.query('select count(*)::int n from public.catalog_victor_reinz_spareto_followup_pages')).rows[0].n,1);
  assert.equal((await db.query('select ean from public.catalog_products where id=$1',[article])).rows[0].ean,null);
 }finally{await db.close();}
});
