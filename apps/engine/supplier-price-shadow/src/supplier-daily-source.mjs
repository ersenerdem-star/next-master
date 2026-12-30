import { setTimeout as delay } from 'node:timers/promises';
import { dispatchAutomaticSupplierFeed } from './supplier-automatic-feed.mjs';

const staging = 'https://kaxsqafdevabkxofwdod.supabase.co';
const production = 'https://zjgueqijumzlfioihnkt.supabase.co';
const hour = 60 * 60_000;
const day = 24 * hour;
const dubaiOffset = 4 * hour;
const morning = 7 * hour;
const retryInterval = 10 * 60_000;

export function nextSupplierWake(now, retry = false) {
  const dubaiTime = (now + dubaiOffset) % day;
  const next = (dubaiTime < morning ? morning : day) - dubaiTime;
  return retry ? Math.min(next, retryInterval) : next;
}

export async function runDailySupplierSource({ supplier, env, signal, scan, fetchSource = fetch,
  now = Date.now, sleep = delay, log = console.log, enableAutomaticFeed = false }) {
  const key = env.SUPABASE_SERVICE_ROLE_KEY;
  if (!['Romany', 'Leyo'].includes(supplier) || env.SUPABASE_URL !== staging || !key) {
    throw Error('SUPPLIER_DAILY_STAGING_REQUIRED');
  }

  async function post(origin, name, credentials, payload) {
    const response = await fetchSource(origin + '/rest/v1/rpc/' + name, {
      method: 'POST', redirect: 'error', headers: { ...credentials, 'content-type': 'application/json' },
      body: JSON.stringify(payload), signal: AbortSignal.any([signal, AbortSignal.timeout(30_000)]),
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw Error(name + ':' + response.status);
    }
    return response.json();
  }
  const headers = { apikey: key, ...(key.startsWith('sb_secret_') ? {} : { Authorization: 'Bearer ' + key }) };
  const rpc = (name, payload) => post(staging, name, headers, { input_supplier: supplier, ...payload });

  while (!signal.aborted) {
    let retry = false;
    try {
      const claim = await rpc('claim_supplier_daily_source_run');
      if (claim.token) {
        let checked = false;
        try {
          log(JSON.stringify({ stage: 'supplier-daily-source', supplier, day: claim.sourceDay, status: 'started' }));
          await scan();
          checked = true;
        } catch {
          if (!signal.aborted) {
            log(JSON.stringify({ stage: 'supplier-daily-source', supplier, day: claim.sourceDay, status: 'check_failed' }));
          }
        }
        if (signal.aborted) return;
        const saved = await rpc('finish_supplier_daily_source_run', {
          input_day: claim.sourceDay, input_token: claim.token, input_ok: checked,
        });
        if (!saved) throw Error('SUPPLIER_DAILY_RUN_RECEIPT_MISSING');
        log(JSON.stringify({ stage: 'supplier-daily-source', supplier, day: claim.sourceDay,
          status: checked ? 'completed' : 'completed_with_errors', checked }));
      }

      const notice = await rpc('prepare_supplier_daily_source_notice');
      if (notice?.pending) retry = true;
      else if (notice) {
        const delivered = await post(production, 'receive_supplier_daily_source_notice',
          { apikey: notice.publicKey, 'x-supplier-notice-key': notice.noticeKey }, {
            input_supplier: supplier, input_day: notice.sourceDay,
            input_brands: notice.brands, input_candidate_count: notice.candidateCount,
          });
        if (delivered !== true) throw Error('SUPPLIER_DAILY_NOTICE_UNCONFIRMED');
        await rpc('ack_supplier_daily_source_notice', { input_day: notice.sourceDay });
        log(JSON.stringify({ stage: 'supplier-daily-source', supplier, day: notice.sourceDay, status: 'notice_delivered' }));
      }
    } catch {
      if (signal.aborted) return;
      retry = true;
      log(JSON.stringify({ stage: 'supplier-daily-source', supplier, status: 'coordination_retry' }));
    }
    let automatic = false;
    if (enableAutomaticFeed) {
      try {
        automatic = await dispatchAutomaticSupplierFeed({ supplier, key, signal, fetchSource, log });
      } catch {
        if (signal.aborted) return;
        automatic = true;
        log(JSON.stringify({stage:'supplier-automatic-publication',supplier,status:'retry'}));
      }
    }
    const wait = Math.min(nextSupplierWake(now(), retry), automatic ? 60_000 : Infinity);
    log(JSON.stringify({ stage: 'supplier-daily-source', supplier, status: 'waiting', nextCheckAt: new Date(now() + wait).toISOString() }));
    await sleep(wait, undefined, { signal }).catch(error => {
      if (!signal.aborted) throw error;
    });
  }
}
