import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import pg from "pg";

const target = new URL(process.env.PRICE_EXPORT_TEST_POSTGRES || "postgresql://invalid/");
if (target.protocol !== "postgresql:" || target.hostname !== "127.0.0.1" ||
    target.pathname !== "/postgres" || !target.port || target.search || target.hash) {
  throw new Error("Provide a disposable local PostgreSQL connection.");
}

const root = new pg.Client({ connectionString: target.toString() });
const database = "price_export_test_" + randomUUID().replaceAll("-", "");
const org = randomUUID();
const job = randomUUID();
const loadSql = (name) => readFile(new URL("../../supabase/migrations/" + name, import.meta.url), "utf8");
let first;
let second;
try {
  await root.connect();
  await root.query(`create database "${database}"`);
  target.pathname = "/" + database;
  first = new pg.Client({ connectionString: target.toString() });
  second = new pg.Client({ connectionString: target.toString() });
  await Promise.all([first.connect(), second.connect()]);

  await first.query(`
    create role anon;
    create role authenticated;
    create role service_role bypassrls;
    create table public.organizations (id uuid primary key);
    create table public.profiles (id uuid primary key);
  `);
  await first.query(await loadSql("20261014091652_app_export_jobs_schema_contract.sql"));
  await first.query(await loadSql("20261203102323_price_export_job_single_owner.sql"));
  await first.query(await loadSql("20261203102530_price_export_job_old_writer_fence.sql"));
  await first.query("insert into public.organizations values ($1)", [org]);
  await first.query(`insert into public.app_export_jobs(id, organization_id, audience, export_type, cache_key)
    values($1,$2,'admin','admin_price_list','fixture')`, [job, org]);
  await Promise.all([first.query("set role service_role"), second.query("set role service_role")]);
  const claim = async (client) => (await client.query(
    "select * from public.claim_price_export_job($1,$2,'admin','admin_price_list')", [org, job])).rows;
  const patch = async (client, owner, values) => (await client.query(
    "select * from public.patch_price_export_job($1,$2,$3,$4)", [org, job, owner, values])).rows;

  await first.query("begin");
  const [winner] = await claim(first);
  assert.ok(winner.worker_lease_owner);
  await assert.rejects(claim(second), { code: "55P03" });
  await first.query("commit");
  assert.deepEqual(await claim(second), []);
  await assert.rejects(second.query("update public.app_export_jobs set progress_done=123 where id=$1", [job]), { code: "42501" });

  await first.query("begin");
  assert.equal((await patch(first, winner.worker_lease_owner, { progress_done: 3 }))[0].progress_done, 3);
  await assert.rejects(patch(second, winner.worker_lease_owner, {}), { code: "55P03" });
  await first.query("commit");
  assert.deepEqual(await patch(second, randomUUID(), { status: "failed" }), []);

  await first.query("begin");
  await first.query("select set_config('next_master.price_export_job_mutator',$1,true)", [job]);
  await first.query("update public.app_export_jobs set worker_lease_expires_at=clock_timestamp()-interval '1 second' where id=$1", [job]);
  await first.query("commit");
  const [replacement] = await claim(second);
  assert.notEqual(replacement.worker_lease_owner, winner.worker_lease_owner);
  assert.deepEqual(await patch(first, winner.worker_lease_owner, {}), []);
  assert.deepEqual(await patch(first, winner.worker_lease_owner, { status: "failed" }), []);
  assert.deepEqual(await patch(first, winner.worker_lease_owner, { status: "finalized", storage_path: "stale.xlsx" }), []);

  const ready = {
    status: "finalized", finalized_at: new Date().toISOString(), row_count: 1, byte_size: 53,
    storage_bucket: "app-exports", storage_path: `${org}/new.xlsx`, file_name: "new.xlsx",
    content_type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    progress_total: 1, progress_done: 1,
  };
  const [finished] = await patch(second, replacement.worker_lease_owner, ready);
  assert.equal(finished.storage_path, ready.storage_path);
  assert.equal(finished.worker_lease_owner, null);
  await assert.rejects(first.query("update public.app_export_jobs set storage_path='stale.xlsx' where id=$1", [job]), { code: "42501" });
  assert.deepEqual(await claim(first), []);

  await second.query("reset role");
  await second.query("set role authenticated");
  await assert.rejects(claim(second), { code: "42501" });
  console.log("Price export claim, lock contention, takeover, finalization, and old writer fence passed.");
} finally {
  await Promise.allSettled([first?.end(), second?.end()]);
  if (root._connected) {
    await root.query(`drop database if exists "${database}"`);
    await root.end();
  }
}
