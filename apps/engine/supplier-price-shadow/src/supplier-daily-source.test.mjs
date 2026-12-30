import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { nextSupplierWake, runDailySupplierSource } from './supplier-daily-source.mjs';

test('Render ships the scheduler imported by both source watchers', () => {
  const allowlist = readFileSync(new URL('../.dockerignore', import.meta.url), 'utf8').split(/\r?\n/);
  for (const entry of ['romany-webdav.mjs', 'leyo-price-watch.mjs', 'supplier-daily-source.mjs', 'supplier-automatic-feed.mjs']) {
    assert.ok(allowlist.includes('!src/' + entry), entry);
  }
});

test('source watch wakes at midnight and 07:00 Dubai time', () => {
  assert.equal(nextSupplierWake(Date.parse('2026-12-14T19:59:00Z')), 60_000);
  assert.equal(nextSupplierWake(Date.parse('2026-12-14T20:00:00Z')), 7 * 3_600_000);
  assert.equal(nextSupplierWake(Date.parse('2026-12-15T03:00:00Z')), 17 * 3_600_000);
  assert.equal(nextSupplierWake(Date.parse('2026-12-15T03:01:00Z'), true), 600_000);
});

test('midnight intake and morning notice are separate, with durable claims', async () => {
  const controller = new AbortController();
  const env = { SUPABASE_URL: 'https://kaxsqafdevabkxofwdod.supabase.co', SUPABASE_SERVICE_ROLE_KEY: 'unit-test' };
  let now = Date.parse('2026-12-14T20:00:00Z');
  let claimed = false;
  let completed = false;
  let scans = 0;
  let delivered = 0;
  let acknowledged = 0;
  let sleeps = 0;
  const sourceDay = '2026-12-15';
  const fetchSource = async (url, options) => {
    const rpc = url.split('/').at(-1);
    const data = JSON.parse(options.body);
    let reply;
    switch (rpc) {
      case 'claim_supplier_daily_source_run':
        assert.equal(data.input_supplier, 'Leyo');
        reply = { sourceDay, token: claimed ? null : 'one-run' };
        claimed = true;
        break;
      case 'finish_supplier_daily_source_run':
        assert.equal(data.input_token, 'one-run');
        assert.equal(data.input_ok, true);
        completed = true;
        reply = true;
        break;
      case 'prepare_supplier_daily_source_notice':
        reply = completed && now >= Date.parse('2026-12-15T03:00:00Z') && !acknowledged
          ? { sourceDay, brands: ['Scania'], candidateCount: 1, noticeKey: 'notice-only', publicKey: 'public' }
          : null;
        break;
      case 'receive_supplier_daily_source_notice':
        assert.equal(new URL(url).hostname, 'zjgueqijumzlfioihnkt.supabase.co');
        assert.equal(options.headers['x-supplier-notice-key'], 'notice-only');
        assert.equal(options.headers.Authorization, undefined);
        assert.deepEqual(data, { input_supplier: 'Leyo', input_day: sourceDay, input_brands: ['Scania'], input_candidate_count: 1 });
        assert.equal(now, Date.parse('2026-12-15T03:00:00Z'));
        delivered++;
        reply = true;
        break;
      case 'ack_supplier_daily_source_notice':
        assert.equal(data.input_day, sourceDay);
        acknowledged++;
        reply = true;
        break;
      default:
        assert.fail(rpc);
    }
    return Response.json(reply);
  };
  await runDailySupplierSource({ supplier: 'Leyo', env, signal: controller.signal, fetchSource,
    now: () => now, log: () => {}, scan: () => { scans++; }, sleep: async (ms) => {
      now += ms;
      if (++sleeps === 2) controller.abort();
    } });
  assert.deepEqual({ scans, delivered, acknowledged }, { scans: 1, delivered: 1, acknowledged: 1 });
});

test('a failed brand scan persists and logs a failed daily result', async () => {
  const controller = new AbortController();
  const env = { SUPABASE_URL: 'https://kaxsqafdevabkxofwdod.supabase.co', SUPABASE_SERVICE_ROLE_KEY: 'unit-test' };
  const logs = [];
  const fetchSource = async (url, options) => {
    const rpc = url.split('/').at(-1);
    if (rpc === 'claim_supplier_daily_source_run') return Response.json({ sourceDay: '2026-12-30', token: 'run' });
    if (rpc === 'finish_supplier_daily_source_run') {
      assert.equal(JSON.parse(options.body).input_ok, false);
      return Response.json(true);
    }
    assert.equal(rpc, 'prepare_supplier_daily_source_notice');
    return Response.json(null);
  };
  await runDailySupplierSource({ supplier: 'Leyo', env, signal: controller.signal, fetchSource,
    scan: async () => { throw Error('LEYO_PRICE_LISTS_NEED_ATTENTION'); },
    log: line => logs.push(JSON.parse(line)), sleep: async () => controller.abort() });
  assert.equal(logs.find(entry => entry.status === 'completed_with_errors')?.checked, false);
  assert.equal(logs.some(entry => entry.status === 'completed'), false);
});
