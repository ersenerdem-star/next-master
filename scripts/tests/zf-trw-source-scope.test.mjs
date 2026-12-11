import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {PGlite} from '@electric-sql/pglite';

const migration = readFileSync(new URL('../../supabase/migrations/20261211112142_zf_trw_source_scope_selection.sql', import.meta.url), 'utf8');
const org = '00000000-0000-0000-0000-000000000001';
const otherOrg = '00000000-0000-0000-0000-000000000002';

test('TRW scheduling retains genuine and unresolved candidates while holding exact Motorservice identities', async () => {
  const db = new PGlite();
  try {
    await db.exec(`
      create schema auth;
      create function auth.role() returns text language sql as $$
        select current_setting('request.jwt.claim.role',true)
      $$;
      create table public.brands (id integer primary key, organization_id uuid, name text);
      create table public.catalog_external_sources (organization_id uuid, source_key text, is_active boolean, metadata jsonb);
      create table public.catalog_products (id integer primary key, organization_id uuid, brand_id integer, product_code text);
      create table public.catalog_product_source_records
        (organization_id uuid, catalog_product_id integer, source_key text, source_product_id text);
      create table public.catalog_zf_jobs (id integer primary key, manifest jsonb);
      create table public.catalog_zf_job_items (job_id integer, organization_id uuid, product_code text);
      insert into public.brands values
        (1,'${org}','TRW'), (2,'${org}','TRW Engine Components'), (3,'${org}','Boge'),
        (4,'${otherOrg}','TRW Engine Components'), (5,'${otherOrg}','TRW');
      insert into public.catalog_external_sources values
        ('${org}','zf_group_official_v2',true,'{"allowed_brands":["TRW","Boge"]}');
      insert into public.catalog_products values
        (1,'${org}',1,'539029'), (2,'${org}',2,'539029'),
        (3,'${org}',1,'81-11110'), (4,'${org}',2,'81-11110'),
        (5,'${org}',1,'JTE1060'), (6,'${org}',1,'GDB1330'),
        (7,'${org}',1,'00300'), (8,'${org}',1,'00999'), (9,'${otherOrg}',4,'00999'),
        (10,'${org}',3,'03-100'), (11,'${org}',3,'ALPHA-001'),
        (12,'${org}',1,'00600'), (13,'${org}',2,'00600'),
        (14,'${org}',1,'00500'), (15,'${org}',2,'00500'),
        (16,'${otherOrg}',5,'GDB-OTHER'),
        (17,'${org}',1,'88800'), (18,'${org}',2,'88800'), (19,'${org}',1,'AAA-001');
      alter table public.catalog_products add column ean text;
      update public.catalog_products set ean='3322937241712' where id=6;
      update public.catalog_products set ean='3322937462667' where id=5;
      insert into public.catalog_product_source_records values
        ('${org}',2,'motorservice-official-catalog-pdf','539029'),
        ('${org}',4,'motorservice-msicd','81-11110'),
        ('${otherOrg}',9,'motorservice-msicd','00999'),
        ('${org}',13,'motorservice-official-catalog-pdf','00600'),
        ('${org}',12,'zf_group_official_v2','00600'),
        ('${org}',15,'motorservice-msicd','00500'),
        ('${org}',14,'zf_group_official_v2','00501'),
        ('${org}',18,'motorservice-msicd','88801');
      insert into public.catalog_zf_jobs values
        (1,'{"brand":"TRW","scope":"lifecycle"}'),
        (2,'{"brand":"Boge","scope":"lifecycle"}');
      insert into public.catalog_zf_job_items values
        (1,'${org}','00300'), (2,'${org}','GDB1330'), (1,'${otherOrg}','JTE1060');
      set request.jwt.claim.role='service_role';
    `);
    await db.exec(migration);
    const next = async (brand, limit, organization = org) => {
      const {rows} = await db.query('select public.next_catalog_zf_lifecycle_codes($1,$2,$3) as codes', [organization, brand, limit]);
      return rows[0].codes;
    };
    assert.deepEqual(await next('TRW', 2), ['GDB1330', 'JTE1060']);
    assert.deepEqual(await next('TRW', 100), ['GDB1330', 'JTE1060', 'AAA-001', '00600', '00999', '88800']);
    assert.deepEqual(await next('Boge', 100), ['03-100', 'ALPHA-001']);
    await assert.rejects(next('TRW', 100, otherOrg), /ZF source unavailable/);
    await db.exec("set request.jwt.claim.role='anon'");
    await assert.rejects(next('TRW', 100), /Service role required/);
  } finally {
    await db.close();
  }
});
