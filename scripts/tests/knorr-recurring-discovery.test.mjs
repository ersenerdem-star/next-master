import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {test} from 'node:test';
import {PGlite} from '@electric-sql/pglite';

const org = '00000000-0000-0000-0000-000000000001';
const actor = '00000000-0000-0000-0000-000000000002';
const manualKey = '00000000-0000-0000-0000-000000000003';
const sourceMetadata = {
  allowed_brands: ['Knorr-Bremse'],
  brand_engine_read_allowed: true,
  brand_engine_enrichment_allowed: true,
  approval_actor: 'owner',
  publication_approval_reference: 'fixture',
  automatic_apply: true,
  automatic_application_policy: 'knorr-official-missing-only.v1',
  automatic_application_approval_reference: 'fixture',
};

const migration = (name) => readFile(new URL(`../../supabase/migrations/${name}.sql`, import.meta.url), 'utf8');
const rpc = async (db, name, values=[]) => {
  const args = values.map((_, index) => `$${index + 1}`).join(',');
  return (await db.query(`select public.${name}(${args}) as data`, values)).rows[0].data;
};
const admit = (db) => rpc(db, 'admit_catalog_knorr_recurring_discovery');
const count = async (db, relation) => (await db.query(`select count(*)::int as n from ${relation}`)).rows[0].n;
const setDue = (db) => db.exec("update catalog_knorr_discovery_schedule set enabled=true, next_at=now()-interval '5 seconds'");

async function setup(t) {
  const db = new PGlite();
  t.after(() => db.close());
  await db.exec(`
    create role anon; create role authenticated; create role service_role bypassrls;
    create schema auth;
    create function auth.role() returns text language sql as $$select current_setting('request.jwt.claim.role', true)$$;
    grant usage on schema auth to service_role;
    create function current_profile_org_id() returns uuid language sql as $$select null::uuid$$;
    create function current_profile_role() returns text language sql as $$select null::text$$;
    create table organizations(id uuid primary key);
    create table profiles(id uuid primary key, organization_id uuid, role text, is_active bool);
    create table brands(id uuid default gen_random_uuid(), organization_id uuid, name text);
    create table catalog_external_sources (
      id uuid default gen_random_uuid(), organization_id uuid, source_key text, is_active bool,
      license_posture text, credential_boundary text, rate_limit_posture text, metadata jsonb
    );
    create table catalog_products(id uuid primary key);
    create table fixture_prices(value numeric);
    insert into fixture_prices values(99.95);
    grant select on profiles, brands, catalog_external_sources to service_role;
    set request.jwt.claim.role='service_role';
  `);
  for (const name of [
    '20261019225343_catalog_brand_engine',
    '20261019230301_catalog_brand_retry_checkpoints',
    '20261117115941_knorr_discovery_admission',
    '20261117115945_knorr_discovery_continuation',
    '20261117115949_knorr_discovery_automatic_application',
  ]) await db.exec(await migration(name));

  await db.exec(`create function public.admit_catalog_wilmink_application() returns jsonb language plpgsql as $$
    begin
      perform 1 from public.catalog_brand_jobs j join public.catalog_brand_jobs parent
        on parent.id::text=j.manifest->>'discovery_job' where false;
      return null;
    end$$;`);
  await db.exec(await migration('20261117122504_catalog_dispatch_parent_lookup_performance'));
  await db.exec(await migration('20261203132804_knorr_bounded_recurring_discovery'));

  await db.query('insert into organizations values($1)', [org]);
  await db.query("insert into profiles values($1,$2,'superadmin',true)", [actor, org]);
  await db.query("insert into brands(organization_id,name) values($1,'Knorr-Bremse')", [org]);
  await db.query(`insert into catalog_external_sources(organization_id,source_key,is_active,license_posture,credential_boundary,rate_limit_posture,metadata)
    values($1,'knorr_bremse_aftermarket',true,'allowed','none','bounded',$2)`, [org, sourceMetadata]);
  return db;
}

function pageReceipt(page) {
  const candidates = Array.from({length: page === 0 ? 100 : 1}, (_, index) => {
    const code = 'K' + (page * 100 + index).toString().padStart(5, '0');
    return {sourceCode:code, canonicalCode:code, requiresCollisionReview:false, eligible:true};
  });
  return {
    page, totalResults:101, totalPages:2, nextPage:page===0 ? 1 : null, candidates,
    canonicalWrite:false, complete:false, coverage:'best_effort_live_pagination', sourceFingerprint:'a'.repeat(64),
  };
}

async function complete(db, jobId, page) {
  const claimed = await rpc(db, 'claim_catalog_brand_job', [org, jobId]);
  assert.ok(claimed?.lease_token);
  return rpc(db, 'complete_catalog_knorr_discovery', [org, jobId, claimed.lease_token, pageReceipt(page)]);
}

async function sealReview(db, jobId) {
  await db.query(`update catalog_brand_job_items
    set state='reviewed', observation='{"brand":"Knorr-Bremse","sourceKey":"knorr_bremse_aftermarket"}'
    where job_id=$1`, [jobId]);
  await db.query("update catalog_brand_jobs set status='reviewed', next_index=total_items where id=$1", [jobId]);
}

test('empty, disabled, future, unauthorized and revoked schedules create no jobs', async (t) => {
  const db = await setup(t);
  assert.equal(await count(db, 'catalog_knorr_discovery_schedule'), 0);
  await db.exec('set role service_role');
  try {
    assert.equal(await admit(db), null);
    await db.query('insert into catalog_knorr_discovery_schedule(organization_id,created_by) values($1,$2)', [org, actor]);
    assert.equal(await admit(db), null);
    await db.exec("update catalog_knorr_discovery_schedule set enabled=true,next_at=now()+interval '1 hour'");
    assert.equal(await admit(db), null);
    await setDue(db);
  } finally {
    await db.exec('reset role');
  }
  await db.exec("update profiles set is_active=false");
  assert.equal(await admit(db), null);
  await db.exec("update profiles set is_active=true; update catalog_external_sources set is_active=false");
  assert.equal(await admit(db), null);
  await db.exec("set request.jwt.claim.role='authenticated'");
  await assert.rejects(admit(db), /KNORR_SERVICE_REQUIRED/);
  assert.equal((await db.query("select has_function_privilege('authenticated','public.admit_catalog_knorr_recurring_discovery()','execute') as yes")).rows[0].yes, false);
  assert.equal(await count(db, 'catalog_brand_jobs'), 0);
});

test('a due schedule admits one review-only page, waits for active work, and advances from the sealed receipt', async (t) => {
  const db = await setup(t);
  const other = (await db.query(`insert into catalog_brand_jobs(organization_id,created_by,idempotency_key,manifest,total_items)
    values($1,$2,gen_random_uuid(),'{"source_key":"other","brand":"Other"}',1) returning id`, [org, actor])).rows[0].id;
  await db.query("insert into catalog_knorr_discovery_schedule(organization_id,created_by,enabled) values($1,$2,true)", [org, actor]);
  await db.exec('set role service_role');
  let results;
  try {
    results = await Promise.all([admit(db), admit(db)]);
  } finally {
    await db.exec('reset role');
  }
  assert.equal(results.filter(Boolean).length, 1);
  const first = results.find(Boolean);
  assert.equal(await count(db, 'catalog_brand_jobs'), 2);
  assert.equal((await db.query('select next_at >= now()+\'6 days\'::interval as yes from catalog_knorr_discovery_schedule')).rows[0].yes, true);
  await setDue(db);
  assert.equal(await admit(db), null);
  await db.query("update catalog_brand_jobs set status='paused' where id=$1", [first]);
  assert.equal(await admit(db), null);
  await db.query("update catalog_brand_jobs set status='queued' where id=$1", [first]);
  const firstDone = await complete(db, first, 0);
  assert.equal(firstDone.nextJob, null);
  assert.equal(firstDone.nextPage, 1);
  assert.equal(await count(db, 'catalog_brand_jobs'), 3);
  const child = firstDone.articleJob;
  assert.equal(await admit(db), null);
  await sealReview(db, child);
  assert.equal(await rpc(db, 'admit_catalog_knorr_application'), null);
  await assert.rejects(rpc(db, 'schedule_catalog_brand_job', [org, child, true]), /catalog_knorr_recurring_stage_only/);
  assert.deepEqual((await db.query('select mode, status, manifest from catalog_brand_jobs where id=$1', [child])).rows.map(({mode,status,manifest}) => ({
    mode,status,parent:manifest.discovery_job,recurring:manifest.knorr_recurring,
  })), [{mode:'stage',status:'reviewed',parent:first,recurring:true}]);
  const next = await admit(db);
  assert.equal((await db.query("select manifest->>'page' as page from catalog_brand_jobs where id=$1", [next])).rows[0].page, '1');
  const lastDone = await complete(db, next, 1);
  assert.equal(lastDone.nextPage, null);
  assert.equal(lastDone.nextJob, null);
  await sealReview(db, lastDone.articleJob);
  await setDue(db);
  const nextSweep = await admit(db);
  assert.equal((await db.query("select manifest->>'page' as page from catalog_brand_jobs where id=$1", [nextSweep])).rows[0].page, '0');
  assert.equal((await db.query('select status from catalog_brand_jobs where id=$1', [other])).rows[0].status, 'queued');
  assert.equal(await count(db, 'catalog_products'), 0);
  assert.equal((await db.query('select value from fixture_prices')).rows[0].value, '99.95');
});

test('manual scan still chains and admits its already authorized article reviews', async (t) => {
  const db = await setup(t);
  const manual = await rpc(db, 'start_catalog_knorr_discovery', [org, actor, manualKey, 0]);
  const done = await complete(db, manual.id, 0);
  assert.ok(done.nextJob);
  await sealReview(db, done.articleJob);
  assert.equal((await rpc(db, 'admit_catalog_knorr_application')).id, done.articleJob);
  assert.equal((await db.query('select mode from catalog_brand_jobs where id=$1', [done.articleJob])).rows[0].mode, 'publish');
});
