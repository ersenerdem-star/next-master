import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { test } from 'node:test';
import { PGlite } from '@electric-sql/pglite';

const migrations = new URL('../../supabase/migrations/', import.meta.url);
const retryMigration = readdirSync(migrations).find(name => name.endsWith('_zf_bounded_lifecycle_transport_retry.sql'));
const org = '00000000-0000-4000-8000-000000000001';
const otherOrg = '00000000-0000-4000-8000-000000000002';
const job = '00000000-0000-4000-8000-000000000003';
const initialLease = '00000000-0000-4000-8000-000000000004';

async function setup() {
  const db = new PGlite();
  await db.exec(`
    create role anon; create role authenticated; create role service_role;
    create schema auth;
    create function auth.role() returns text language sql as $$
      select current_setting('request.jwt.claim.role',true)
    $$;
    create table public.catalog_zf_jobs (
      id uuid primary key, organization_id uuid, manifest jsonb, mode text, status text,
      next_index integer, lease_token uuid, lease_expires_at timestamptz, source_retry_after timestamptz,
      error_message text, updated_at timestamptz
    );
    create table public.catalog_zf_job_items (
      job_id uuid, organization_id uuid, item_index integer, product_code text, state text,
      observation jsonb, checkpoint jsonb not null, error_message text, updated_at timestamptz,
      primary key (job_id,item_index)
    );
    insert into public.catalog_zf_jobs values (
      '${job}','${org}','{"scope":"lifecycle","brand":"Boge"}','stage','running',
      1,'${initialLease}',now()+interval '1 minute',null,null,now()
    );
    insert into public.catalog_zf_job_items (job_id,organization_id,item_index,product_code,state,observation,checkpoint)
    values ('${job}','${org}',0,'REVIEWED','reviewed','{"receipt":"sealed"}','{}'),
      ('${job}','${org}',1,'27-B70-0','pending',null,'{"existing":"retained"}');
    set request.jwt.claim.role='service_role';
  `);
  await db.exec(readFileSync(new URL(retryMigration, migrations), 'utf8'));
  return db;
}

async function retry(db, lease = initialLease, organization = org) {
  const result = await db.query(
    'select public.retry_catalog_zf_lifecycle_timeout($1,$2,$3) status',
    [organization, job, lease],
  );
  return result.rows[0].status;
}

test('lifecycle timeout defers the same item twice, then stops only that job and preserves its sealed prefix', async () => {
  const db = await setup();
  try {
    await assert.rejects(retry(db, initialLease, otherOrg), /lease lost/);
    let lease = initialLease;
    for (const [expected, delay, retries] of [['paused',120,1],['paused',300,2],['failed',null,2]]) {
      assert.equal(await retry(db, lease), expected);
      const result = await db.query(`
        select j.status,j.next_index,round(extract(epoch from j.source_retry_after-now()))::int retry_in,
          j.error_message,i.state,i.checkpoint
        from public.catalog_zf_jobs j join public.catalog_zf_job_items i on i.job_id=j.id and i.item_index=j.next_index
      `);
      const saved = result.rows[0];
      assert.equal(saved.status, expected);
      assert.equal(saved.next_index, 1);
      assert.equal(saved.retry_in, delay);
      assert.equal(saved.state, expected==='paused'?'pending':'failed');
      assert.match(saved.error_message, /Boge \/ 27-B70-0:/);
      assert.deepEqual(saved.checkpoint, {existing:'retained',lifecycle_timeout_retries:retries});
      await assert.rejects(retry(db, lease), /lease lost/);
      if (expected==='paused') {
        const renewed=await db.query(`
          update public.catalog_zf_jobs set status='running',lease_token=gen_random_uuid(),
            lease_expires_at=now()+interval '1 minute' returning lease_token
        `);
        lease=renewed.rows[0].lease_token;
      }
    }
    const prefix=await db.query('select state,observation from public.catalog_zf_job_items where item_index=0');
    assert.deepEqual(prefix.rows,[{state:'reviewed',observation:{receipt:'sealed'}}]);
  } finally {
    await db.close();
  }
});

test('retry cannot act on a sealed item, publication, or an unauthenticated caller', async () => {
  const db = await setup();
  try {
    await db.exec("set request.jwt.claim.role='anon'");
    await assert.rejects(retry(db), /Service role required/);
    await db.exec("set request.jwt.claim.role='service_role'; update public.catalog_zf_jobs set mode='publish'");
    await assert.rejects(retry(db), /lease lost/);
    await db.exec(`update public.catalog_zf_jobs set mode='stage';
      update public.catalog_zf_job_items set observation='{}' where item_index=1`);
    await assert.rejects(retry(db), /already sealed or missing/);
  } finally {
    await db.close();
  }
});
