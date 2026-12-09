const { PGlite } = require('@electric-sql/pglite');
const fs = require('fs');
const path = require('path');
const assert = require('assert');
const sql = fs.readFileSync(path.resolve(__dirname,'../../supabase/migrations/20261209125412_victor_reinz_spareto_exact_review_pilot.sql'),'utf8');
const org='10000000-0000-4000-8000-000000000001', actor='20000000-0000-4000-8000-000000000001';
async function fails(p,match){ let error; try { await p; } catch(e){ error=e; } assert(error && match.test(error.message), String(error?.message||'expected failure')); }
(async()=>{
 const db = new PGlite();
 await db.exec(`create role anon; create role authenticated; create role service_role bypassrls;
 create table public.organizations(id uuid primary key);
 create table public.profiles(id uuid primary key,organization_id uuid,role text,is_active boolean);
 create table public.brands(id uuid primary key default gen_random_uuid(),organization_id uuid,name text);
 create table public.catalog_external_sources(organization_id uuid,source_key text,base_url text,license_posture text,robots_posture text,credential_boundary text,rate_limit_posture text,is_active boolean,metadata jsonb,updated_at timestamptz default now());
 create table public.catalog_brand_jobs(id uuid primary key default gen_random_uuid(),organization_id uuid not null,created_by uuid not null,idempotency_key uuid not null,manifest jsonb not null,mode text not null default 'stage',status text not null default 'queued',total_items integer not null,next_index integer not null default 0,created_at timestamptz default now(),updated_at timestamptz default now(),unique(organization_id,idempotency_key),unique(id,organization_id));
 create table public.catalog_brand_job_items(job_id uuid,organization_id uuid,item_index int,product_code text,primary key(job_id,item_index),foreign key(job_id,organization_id) references public.catalog_brand_jobs(id,organization_id));
 grant select on public.profiles,public.brands,public.catalog_external_sources to service_role;
 grant select,insert,update on public.catalog_brand_jobs,public.catalog_brand_job_items to service_role;
 insert into public.organizations values('${org}');
 insert into public.profiles values('${actor}','${org}','superadmin',true);
 insert into public.brands(organization_id,name) values('${org}','Victor Reinz');
 insert into public.catalog_external_sources(organization_id,source_key,base_url,license_posture,robots_posture,credential_boundary,rate_limit_posture,is_active,metadata)
 values('${org}','spareto_victor_reinz_product_catalog','https://spareto.com/products?utf8=%E2%9C%93&sort_by=&brand%5B%5D=VICTOR%20REINZ','allowed','allowed','none','bounded',true,'{"source_links_reference":"user-elring-victor-reinz-official-and-spareto-links-2026-09-22","allowed_brands":["Victor Reinz"],"automated_read_only_approved":true,"public_republication":false}');`);
 await db.exec(sql);
 await fails(db.query('select public.admit_catalog_victor_reinz_spareto_review()'),/VICTOR_REINZ_SERVICE_REQUIRED/);
 await db.exec(`set role service_role; insert into public.catalog_victor_reinz_spareto_schedule(organization_id,created_by,enabled,evidence_sha256,evidence_reference) values('${org}','${actor}',true,repeat('a',64),'user-file.csv');`);
 await fails(db.exec(`insert into public.catalog_victor_reinz_spareto_products(organization_id,product_code,source_url,evidence_sha256,evidence_reference) values('${org}','12-12345-00','https://evil.example/products/reinz-product/12-12345-00',repeat('a',64),'user-file.csv');`),/check constraint/);
 await fails(db.exec(`insert into public.catalog_victor_reinz_spareto_products(organization_id,product_code,source_url,evidence_sha256,evidence_reference) values('${org}','12-12345-00','https://spareto.com/products/reinz-product/12-12345-01',repeat('a',64),'user-file.csv');`),/check constraint/);
 await fails(db.exec(`insert into public.catalog_victor_reinz_spareto_products(organization_id,product_code,source_url,evidence_sha256,evidence_reference) values('${org}','12-12345-00','https://spareto.com/products/reinz-Product/12-12345-00',repeat('a',64),'user-file.csv');`),/check constraint/);
 await fails(db.exec(`insert into public.catalog_victor_reinz_spareto_products(organization_id,product_code,source_url,evidence_sha256,evidence_reference) values('${org}','12-12345-00','https://spareto.com/products/reinz-product/12-12345-00',repeat('b',64),'user-file.csv');`),/foreign key/);
 for(let i=0;i<13;i++){const code=`12-${String(i).padStart(5,'0')}-00`;await db.exec(`insert into public.catalog_victor_reinz_spareto_products(organization_id,product_code,source_url,evidence_sha256,evidence_reference,enabled) values('${org}','${code}','https://spareto.com/products/reinz-product/${code}',repeat('a',64),'user-file.csv',true)`)}
 const first=(await db.query('select public.admit_catalog_victor_reinz_spareto_review() as id')).rows[0].id; assert(first);
 const j=(await db.query(`select * from public.catalog_brand_jobs where id='${first}'`)).rows[0];assert.equal(j.mode,'stage');assert.equal(j.total_items,12);assert.equal(j.manifest.products.length,12);
 assert.equal((await db.query(`select count(*) as n from public.catalog_brand_job_items where job_id='${first}'`)).rows[0].n,12);
 assert.equal((await db.query('select public.admit_catalog_victor_reinz_spareto_review() as id')).rows[0].id,null);
 await fails(db.exec(`update public.catalog_brand_jobs set mode='publish' where id='${first}'`),/IMMUTABLE|check constraint/);
 await fails(db.exec(`update public.catalog_brand_jobs set manifest='{"source_key":"some-other-source","adapter":"brand-exact.v1"}',mode='publish' where id='${first}'`),/IMMUTABLE|check constraint/);
 await fails(db.exec(`insert into public.catalog_brand_jobs(organization_id,created_by,idempotency_key,manifest,total_items,mode) values('${org}','${actor}',gen_random_uuid(),'{"source_key":"spareto_victor_reinz_product_catalog"}',1,'publish')`),/check constraint/);
 await fails(db.exec(`insert into public.catalog_brand_jobs(organization_id,created_by,idempotency_key,manifest,total_items,mode) values('${org}','${actor}',gen_random_uuid(),'{"source_key":"spareto_victor_reinz_product_catalog","adapter":"victor-reinz-spareto-exact-review.v1","brand":"Victor Reinz","products":[{}]}',2,'stage')`),/check constraint/);
 await db.exec(`update public.catalog_brand_jobs set status='failed', updated_at=now() where id='${first}'`);
 assert.equal((await db.query('select public.admit_catalog_victor_reinz_spareto_review() as id')).rows[0].id,null);
 await db.exec(`update public.catalog_brand_jobs set updated_at=now()-interval '2 days' where id='${first}'`);
 const second=(await db.query('select public.admit_catalog_victor_reinz_spareto_review() as id')).rows[0].id;assert(second&&second!==first);
 assert.equal((await db.query(`select total_items from public.catalog_brand_jobs where id='${second}'`)).rows[0].total_items,1);
 await db.close(); console.log('PASS: service scope, source URL and evidence, 12 limit, serial admission, stage-only and failed backoff');
})().catch(e=>{console.error(e);process.exit(1)});
