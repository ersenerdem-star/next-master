set local lock_timeout = '2s';
set local statement_timeout = '10s';

create function public.complete_victor_reinz_wilmink_range_recovery(
  input_org uuid,
  input_job uuid,
  input_token uuid
)
returns jsonb
language plpgsql security definer set search_path = ''
set lock_timeout = '500ms' set statement_timeout = '4s'
as $$
declare
  listing constant text := 'https://www.wilminkengineparts.com/en/brands/victor-reinz';
  job public.catalog_brand_jobs%rowtype;
  schedule_page integer;
  probe jsonb;
  outside_page jsonb;
  first_page jsonb;
  terminal_page jsonb;
  last_page integer;
  checked_at timestamptz;
begin
  if auth.role() is distinct from 'service_role' then
    raise exception 'WILMINK_SERVICE_REQUIRED';
  end if;

  select * into job from public.catalog_brand_jobs
  where id = input_job and organization_id = input_org
    and lease_token = input_token and mode = 'stage' and total_items = 1
    and manifest @> '{
      "adapter": "wilmink-support-discovery.v1",
      "brand": "Victor Reinz",
      "source_key": "wilmink_victor_reinz_product_catalog",
      "wilmink_recurring": true
    }'::jsonb
  for update;
  if not found then raise exception 'WILMINK_RANGE_LEASE_INVALID'; end if;

  -- A response lost after commit can be replayed with the same lease token.
  if job.status = 'reviewed' then
    select observation->'paginationRecovery' into probe
    from public.catalog_brand_job_items
    where job_id = job.id and organization_id = input_org and item_index = 0 and state = 'reviewed';
    if probe is not null then
      return jsonb_build_object('restartPage', 1, 'verifiedLastPage', probe->'terminal'->'lastPage');
    end if;
  end if;
  if job.status <> 'running' or job.next_index <> 0 or job.lease_expires_at <= clock_timestamp() then
    raise exception 'WILMINK_RANGE_LEASE_INVALID';
  end if;

  perform 1 from public.catalog_external_sources s
  where s.organization_id = input_org and s.source_key = 'wilmink_victor_reinz_product_catalog'
    and s.is_active and s.base_url = listing
    and s.license_posture in ('allowed', 'internal_review_required')
    and s.robots_posture = 'allowed' and s.credential_boundary = 'none'
    and s.rate_limit_posture = 'bounded'
    and s.metadata @> '{
      "allowed_brands": ["Victor Reinz"],
      "automated_read_only_approved": true,
      "automatic_apply": false,
      "brand_engine_enrichment_allowed": false,
      "brand_engine_read_allowed": true,
      "internal_observation_allowed": true,
      "listing_available": true,
      "public_republication": false,
      "victor_reinz_discovery_approved": true
    }'::jsonb
    and s.metadata->'allowed_brands' = '["Victor Reinz"]'::jsonb
  for share;
  if not found then raise exception 'WILMINK_SOURCE_UNAVAILABLE'; end if;

  select q.page into schedule_page
  from public.catalog_wilmink_support_schedule q
  where q.organization_id = input_org and q.brand = 'Victor Reinz' and q.enabled
    and q.last_job_id = job.id and q.created_by = job.created_by and q.page > 1
    and job.manifest->>'page_url' = listing || '?page=' || q.page
  for update;
  if not found then raise exception 'WILMINK_SCHEDULE_UNAVAILABLE'; end if;

  select checkpoint->'rangeProbe' into probe from public.catalog_brand_job_items
  where job_id = job.id and organization_id = input_org and item_index = 0
    and state = 'pending' and observation is null and not (checkpoint ? 'page')
    and product_code = 'WILMINK-PAGE-' || schedule_page
  for update;
  outside_page := probe->'outOfRange';
  first_page := probe->'first';
  terminal_page := probe->'terminal';
  if not coalesce(
    jsonb_typeof(probe) = 'object'
    and outside_page->>'lastPage' ~ '^[1-9][0-9]{0,3}$'
    and probe->>'checkedAt' ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}[.][0-9]{3}Z$'
    and outside_page->>'pageFingerprint' ~ '^[a-f0-9]{64}$'
    and first_page->>'pageFingerprint' ~ '^[a-f0-9]{64}$'
    and terminal_page->>'pageFingerprint' ~ '^[a-f0-9]{64}$',
    false
  ) then raise exception 'WILMINK_BRAND_PAGE_RANGE_UNCONFIRMED'; end if;

  last_page := (outside_page->>'lastPage')::integer;
  checked_at := (probe->>'checkedAt')::timestamptz;
  if not coalesce(
    last_page < schedule_page
    and checked_at between clock_timestamp() - interval '30 minutes' and clock_timestamp() + interval '1 minute'
    and outside_page->>'pageUrl' = job.manifest->>'page_url'
    and outside_page->>'page' = schedule_page::text
    and outside_page->>'displayedPage' = last_page::text
    and outside_page->'hasProductCards' = 'false'::jsonb
    and first_page->>'pageUrl' = listing and first_page->>'page' = '1' and first_page->>'displayedPage' = '1'
    and first_page->>'lastPage' = last_page::text and first_page->'hasProductCards' = 'true'::jsonb
    and first_page->'nextUrl' = case when last_page > 1 then to_jsonb(listing || '?page=2') else 'null'::jsonb end
    and terminal_page->>'pageUrl' = case when last_page = 1 then listing else listing || '?page=' || last_page end
    and terminal_page->>'page' = last_page::text and terminal_page->>'displayedPage' = last_page::text
    and terminal_page->>'lastPage' = last_page::text and terminal_page->'hasProductCards' = 'true'::jsonb
    and terminal_page->'nextUrl' = 'null'::jsonb
    and outside_page->>'pageFingerprint' <> terminal_page->>'pageFingerprint'
    and (last_page = 1 or first_page->>'pageFingerprint' <> terminal_page->>'pageFingerprint'),
    false
  ) then raise exception 'WILMINK_BRAND_PAGE_RANGE_UNCONFIRMED'; end if;

  -- This receipt accounts for the exhausted cursor without counting it as a
  -- product page or emitting products to the enrichment or Spareto queues.
  perform public.checkpoint_catalog_brand_job(input_org, input_job, input_token, 0,
    jsonb_build_object('paginationRecovery', probe), '{}'::jsonb, 'reviewed', null, true, null);
  update public.catalog_wilmink_support_schedule
  set page = 1, last_job_id = null, next_at = clock_timestamp()
  where organization_id = input_org and brand = 'Victor Reinz';

  return jsonb_build_object('restartPage', 1, 'verifiedLastPage', last_page);
end
$$;

revoke all on function public.complete_victor_reinz_wilmink_range_recovery(uuid,uuid,uuid) from public, anon, authenticated;
grant execute on function public.complete_victor_reinz_wilmink_range_recovery(uuid,uuid,uuid) to service_role;

-- The original job and checkpoint are retained for re-admission. An unreadable
-- layout is retried with the existing cooldown and cannot by itself reset the schedule.
do $migration$
declare
  admit_fn text := pg_get_functiondef('public.admit_catalog_wilmink_support_recurring_discovery()'::regprocedure);
  status_fn text := pg_get_functiondef('public.get_catalog_wilmink_support_status(uuid,text)'::regprocedure);
  old_retry text := '^WILMINK_HTTP_(429|5[0-9]{2})$';
  new_retry text := '^WILMINK_(HTTP_(429|5[0-9]{2})|BRAND_PAGE_(EMPTY_OR_INVALID|NEXT_MISSING|RANGE_UNCONFIRMED))$';
  old_reviewed_count text := 'count(*)filter(where j.status=''reviewed'')';
begin
  if strpos(admit_fn, old_retry) = 0 or strpos(status_fn, old_retry) = 0
    or strpos(status_fn, old_reviewed_count) = 0 then
    raise exception 'VICTOR_REINZ_WILMINK_RECOVERY_BASELINE_MISMATCH';
  end if;
  execute replace(admit_fn, old_retry, new_retry);
  status_fn := replace(status_fn, old_retry, new_retry);
  execute replace(status_fn, old_reviewed_count,
    'count(*)filter(where j.status=''reviewed'' and (i.observation ? ''paginationRecovery'') is not true)');
end
$migration$;

notify pgrst, 'reload schema';
