import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import test from 'node:test';
import {PGlite} from '@electric-sql/pglite';

const file = (path) => readFile(new URL(`../../${path}`, import.meta.url), 'utf8');
const schema = await file('supabase/migrations/20261014091652_app_export_jobs_schema_contract.sql');
const followers = await file('supabase/migrations/20261115131645_shared_portal_cold_export_coalescing.sql');
const ownership = await file('supabase/migrations/20261203102323_price_export_job_single_owner.sql');
const fence = await file('supabase/migrations/20261203102530_price_export_job_old_writer_fence.sql');
const id = (number) => `73594900-0000-4000-8000-${String(number).padStart(12, '0')}`;
const [org, actor, admin, leader, follower, orphan, other, incomplete, brand] = Array.from({length: 9}, (_, index) => id(index + 1));
const isFenced = (error) => error.code === '42501' && error.message === 'PRICE_EXPORT_JOB_REQUIRES_FENCED_UPDATE';

async function fixture(t) {
  const db = new PGlite();
  t.after(() => db.close());
  await db.exec(`
    create role anon;
    create role authenticated;
    create role service_role bypassrls;
    create table public.organizations(id uuid primary key);
    create table public.profiles(id uuid primary key);
    create function public.get_prepared_price_list_export_version(uuid,uuid) returns text
      language sql as $$select 'test-version'::text$$;
  `);
  await db.exec(schema);
  await db.exec(followers);
  await db.query('insert into public.organizations values ($1)', [org]);
  await db.query('insert into public.profiles values ($1)', [actor]);
  const insert = (jobId, audience, type, scope) => db.query(`
    insert into public.app_export_jobs(id, organization_id, requested_by, audience, export_type, cache_key, scope)
    values($1::uuid, $2, $3, $4, $5, $1::uuid::text, $6)`, [jobId, org, actor, audience, type, scope]);
  await insert(admin, 'admin', 'admin_price_list', {});
  await insert(leader, 'portal', 'portal_price_list', {brandId: brand, sourceVersion: 'test-version'});
  await insert(follower, 'portal', 'portal_price_list', {sharedLeaderJobId: leader});
  await insert(orphan, 'portal', 'portal_price_list', {sharedLeaderJobId: id(99)});
  await insert(other, 'admin', 'catalog_master', {});
  await insert(incomplete, 'admin', 'admin_price_list', {});
  await db.query("update public.app_export_jobs set status='finalized' where id=$1", [incomplete]);
  await db.exec(ownership);
  await db.exec(fence);
  return db;
}

async function guarded(db, jobId, query, values) {
  return db.transaction(async (tx) => {
    await tx.query("select set_config('next_master.price_export_job_mutator',$1,true)", [jobId]);
    return tx.query(query, values);
  });
}

test('blocks unmodified worker updates before and after a claim or publication', async (t) => {
  const db = await fixture(t);
  await db.exec('set role service_role');
  const oldStart = "update public.app_export_jobs set status='running',started_at=clock_timestamp() where id=$1";
  await assert.rejects(db.query(oldStart, [admin]), isFenced);
  await assert.rejects(guarded(db, leader, oldStart, [admin]), isFenced);
  await guarded(db, admin, oldStart, [admin]);
  await assert.rejects(db.query("update public.app_export_jobs set worker_lease_owner='old',worker_lease_expires_at=clock_timestamp()+interval '2 minutes' where id=$1", [admin]), isFenced);
  await assert.rejects(db.query('update public.app_export_jobs set progress_done=123 where id=$1', [admin]), isFenced);
  await guarded(db, admin, `update public.app_export_jobs set status='finalized',row_count=1,byte_size=53,
    storage_bucket='app-exports',storage_path='fixture.xlsx',file_name='fixture.xlsx',content_type='xlsx',
    progress_total=1,progress_done=1, finalized_at=clock_timestamp() where id=$1`, [admin]);
  await assert.rejects(db.query("update public.app_export_jobs set status='failed',storage_path='old.xlsx' where id=$1", [admin]), isFenced);
  await db.query(oldStart, [other]);
  const {rows} = await db.query('select status,storage_path,progress_done from public.app_export_jobs where id=$1', [admin]);
  assert.deepEqual(rows[0], {status: 'finalized', storage_path: 'fixture.xlsx', progress_done: 1});
});

test('the owner RPC preserves actual follower propagation, orphan failure, and actor removal', async (t) => {
  const db = await fixture(t);
  await db.exec('set role service_role');
  await assert.rejects(db.query("update public.app_export_jobs set status='failed' where id=$1", [follower]), isFenced);
  const { rows: claimed } = await db.query(
    "select * from public.claim_price_export_job($1,$2,'portal','portal_price_list')", [org, leader]);
  const owner = claimed[0].worker_lease_owner;
  assert.ok(owner);
  const { rows: finalized } = await db.query('select * from public.patch_price_export_job($1,$2,$3,$4)',
    [org, leader, owner, {
      status: 'finalized', finalized_at: new Date().toISOString(), row_count: 1, byte_size: 53,
      storage_bucket: 'app-exports', storage_path: `${org}/fixture.xlsx`, file_name: 'fixture.xlsx',
      content_type: 'xlsx', progress_total: 1, progress_done: 1,
    }]);
  assert.equal(finalized[0].worker_lease_owner, null);
  const {rows: shared} = await db.query('select status,storage_path,scope from public.app_export_jobs where id=$1', [follower]);
  assert.deepEqual(shared[0], {
    status: 'finalized', storage_path: `${org}/fixture.xlsx`, scope: {sharedLeaderJobId: leader}
  });
  const {rows: failed} = await db.query('select (public.fail_orphan_shared_portal_follower($1,$2))->>\'status\' status', [org, orphan]);
  assert.equal(failed[0].status, 'failed');
  await db.exec('reset role');
  await db.query('delete from public.profiles where id=$1', [actor]);
  const {rows: afterRemoval} = await db.query('select requested_by,storage_path from public.app_export_jobs where id=$1', [leader]);
  assert.deepEqual(afterRemoval[0], {requested_by: null, storage_path: `${org}/fixture.xlsx`});
});

test('allows incomplete cache expiry only without editing the existing file', async (t) => {
  const db = await fixture(t);
  await db.exec('set role service_role');
  const expiry = `update public.app_export_jobs set status='expired',expires_at=clock_timestamp(),
    progress_message='Expired incomplete export cache; regenerating full export.'`;
  await assert.rejects(db.query(`${expiry},storage_path='replacement.xlsx' where id=$1`, [incomplete]), isFenced);
  await db.query(`${expiry} where id=$1`, [incomplete]);
  await guarded(db, admin, `update public.app_export_jobs set status='finalized',row_count=1,byte_size=53,
    storage_bucket='app-exports',storage_path='existing.xlsx',file_name='existing.xlsx',content_type='xlsx',
    progress_total=1,progress_done=1,finalized_at=clock_timestamp() where id=$1`, [admin]);
  await assert.rejects(db.query(`${expiry} where id=$1`, [admin]), isFenced);
  const {rows} = await db.query('select status,storage_path from public.app_export_jobs where id=$1 or id=$2 order by id', [admin, incomplete]);
  assert.deepEqual(rows, [{status: 'finalized',storage_path: 'existing.xlsx'}, {status: 'expired',storage_path: null}]);
});
