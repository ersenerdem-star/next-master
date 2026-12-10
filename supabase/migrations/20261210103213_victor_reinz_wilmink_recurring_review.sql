-- Add an opt-in Victor Reinz lane. Source approval and schedule activation are separate.
set local lock_timeout = '2s';
set local statement_timeout = '10s';

alter table public.catalog_wilmink_support_schedule
  drop constraint catalog_wilmink_support_schedule_brand_check,
  add constraint catalog_wilmink_support_schedule_brand_check
    check (brand in ('Elring', 'Mahle', 'Glyco', 'Goetze', 'Victor Reinz'));

-- Both the discovery parent and its reviewed child are fenced to stage mode.
alter table public.catalog_brand_jobs add constraint catalog_victor_reinz_wilmink_review_scope
  check (
    (manifest->>'source_key' is distinct from 'wilmink_victor_reinz_product_catalog'
      and (manifest->>'brand' is distinct from 'Victor Reinz'
        or manifest->>'adapter' is distinct from 'wilmink-support-discovery.v1'))
    or coalesce((
      mode = 'stage'
      and manifest->>'source_key' = 'wilmink_victor_reinz_product_catalog'
      and manifest->>'brand' = 'Victor Reinz'
      and manifest->'wilmink_recurring' = 'true'::jsonb
      and manifest->>'scan_id' ~ '^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$'
      and not (manifest ? 'urls')
      and (
        (manifest->>'adapter' = 'wilmink-support-discovery.v1' and total_items = 1
          and manifest->>'page_url' ~ '^https://www[.]wilminkengineparts[.]com/en/brands/victor-reinz([?]page=([2-9]|[1-9][0-9]{1,3}))?$'
          and not (manifest ?| array['codes', 'discovery_job']))
        or (manifest->>'adapter' = 'brand-exact.v1'
          and manifest->>'discovery_job' ~ '^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$'
          and not (manifest ? 'page_url')
          and case when jsonb_typeof(manifest->'codes') = 'array'
            then jsonb_array_length(manifest->'codes') = total_items else false end)
      )
    ), false)
  ) not valid;

create function public.guard_victor_reinz_wilmink_job_identity()
returns trigger language plpgsql security invoker set search_path = '' as $$
begin
  if old.manifest->>'source_key' is distinct from 'wilmink_victor_reinz_product_catalog'
    or new.id is distinct from old.id or new.organization_id is distinct from old.organization_id
    or new.created_by is distinct from old.created_by or new.idempotency_key is distinct from old.idempotency_key
    or new.manifest is distinct from old.manifest or new.total_items is distinct from old.total_items
    or new.mode is distinct from 'stage' then
    raise exception 'VICTOR_REINZ_WILMINK_REVIEW_JOB_IMMUTABLE';
  end if;
  return new;
end
$$;

revoke all on function public.guard_victor_reinz_wilmink_job_identity() from public, anon, authenticated;

create trigger catalog_victor_reinz_wilmink_job_identity_guard
before update on public.catalog_brand_jobs
for each row when (
  old.manifest->>'source_key' = 'wilmink_victor_reinz_product_catalog'
  or new.manifest->>'source_key' = 'wilmink_victor_reinz_product_catalog'
)
execute function public.guard_victor_reinz_wilmink_job_identity();

create or replace function public.admit_catalog_wilmink_support_recurring_discovery()
returns uuid
language plpgsql security invoker set search_path = ''
set lock_timeout = '250ms' set statement_timeout = '4s'
as $$
declare
  scheduled record;
  request_key uuid;
  scan_id uuid;
  job_id uuid;
begin
  if auth.role() is distinct from 'service_role' then
    raise exception 'WILMINK_SERVICE_REQUIRED';
  end if;

  -- Retain the existing serialized admission and worker lease.
  if not pg_try_advisory_xact_lock(hashtextextended('wilmink-support-recurring-dispatch', 0)) then
    return null;
  end if;

  select q.organization_id, q.brand, q.created_by, q.next_at, q.interval_days,
    q.last_job_id, j.status as previous_status, j.manifest->>'scan_id' as previous_scan_id,
    lane.source_key, listing.url as listing_url, cursor_page.target_page
  into scheduled
  from public.catalog_wilmink_support_schedule q
  join (values
    ('Elring', 'wilmink_elring_support_v1', 'elring'),
    ('Mahle', 'wilmink_mahle_support_v1', 'mahle'),
    ('Glyco', 'wilmink_glyco_support_v1', 'glyco'),
    ('Goetze', 'wilmink_goetze_support_v1', 'goetze'),
    ('Victor Reinz', 'wilmink_victor_reinz_product_catalog', 'victor-reinz')
  ) lane(brand, source_key, listing_slug) on lane.brand = q.brand
  cross join lateral (
    select 'https://www.wilminkengineparts.com/en/brands/' || lane.listing_slug as url
  ) listing
  join public.profiles p on p.id = q.created_by and p.organization_id = q.organization_id
  join public.catalog_external_sources s on s.organization_id = q.organization_id
    and s.source_key = lane.source_key
  left join public.catalog_brand_jobs j on j.id = q.last_job_id and j.organization_id = q.organization_id
    and j.mode = 'stage'
    and j.manifest->'wilmink_recurring' = 'true'::jsonb
    and j.manifest->>'adapter' = 'wilmink-support-discovery.v1'
    and j.manifest->>'brand' = q.brand and j.manifest->>'source_key' = lane.source_key
    and (j.status = 'reviewed' or (q.brand = 'Victor Reinz' and j.status = 'failed'))
  left join public.catalog_brand_job_items i on i.job_id = j.id and i.organization_id = j.organization_id
    and i.item_index = 0 and i.state = 'reviewed'
  cross join lateral (select i.observation->'page' as data) receipt
  cross join lateral (
    select case
      when q.last_job_id is null then q.page
      when q.brand = 'Victor Reinz' and j.status = 'failed' and j.next_index = 0
        and j.updated_at <= now() - interval '30 minutes'
        and j.manifest->>'page_url' =
          case when q.page = 1 then listing.url else listing.url || '?page=' || q.page::text end
        and j.error_message ~* '(^WILMINK_HTTP_(429|5[0-9]{2})$|timeout|timed out|abort|fetch failed|ECONN|network)'
        then q.page
      when jsonb_typeof(receipt.data) = 'object'
        and receipt.data->>'pageUrl' =
          case when q.page = 1 then listing.url else listing.url || '?page=' || q.page::text end
        and receipt.data->>'page' = q.page::text
        and receipt.data->>'pageFingerprint' ~ '^[a-f0-9]{64}$'
        and receipt.data ? 'nextUrl'
      then case
        when q.page < 9999
          and receipt.data->>'nextUrl' = listing.url || '?page=' || (q.page + 1)::text
          then q.page + 1
        when receipt.data->'nextUrl' = 'null'::jsonb and receipt.data->>'lastPage' = q.page::text
          then 1
      end
    end as target_page
  ) cursor_page
  where q.enabled and q.next_at <= now() and cursor_page.target_page is not null
    and p.role = 'superadmin' and p.is_active
    and s.is_active and s.base_url = listing.url
    and s.license_posture in ('allowed', 'internal_review_required')
    and s.robots_posture = 'allowed' and s.credential_boundary = 'none'
    and s.rate_limit_posture = 'bounded'
    and s.metadata->'brand_engine_read_allowed' = 'true'::jsonb
    and s.metadata->'listing_available' = 'true'::jsonb
    and s.metadata->'allowed_brands' = jsonb_build_array(q.brand)
    and (q.brand <> 'Victor Reinz' or s.metadata @> '{
      "automated_read_only_approved": true,
      "automatic_apply": false,
      "brand_engine_enrichment_allowed": false,
      "internal_observation_allowed": true,
      "public_republication": false,
      "victor_reinz_discovery_approved": true
    }'::jsonb)
    and exists (
      select 1 from public.brands b
      where b.organization_id = q.organization_id and b.name = q.brand
    )
    and not exists (
      select 1 from public.catalog_brand_jobs active
      where active.organization_id = q.organization_id
        and active.manifest->>'adapter' = 'wilmink-support-discovery.v1'
        and active.status in ('queued', 'running', 'paused')
    )
  order by q.next_at, q.organization_id, q.brand
  limit 1 for update of q skip locked;
  if not found then return null; end if;

  if scheduled.brand = 'Victor Reinz' and scheduled.previous_status = 'failed' then
    -- Retrying the same job preserves its checkpoint and the pass identity.
    perform public.schedule_catalog_brand_job(scheduled.organization_id, scheduled.last_job_id, false);
    return scheduled.last_job_id;
  end if;

  request_key := md5('wilmink-support-recurring.v1:' || scheduled.organization_id::text || ':'
    || scheduled.source_key || ':' || extract(epoch from scheduled.next_at)::text
    || ':' || scheduled.target_page::text)::uuid;
  scan_id := case when scheduled.brand = 'Victor Reinz' and scheduled.target_page > 1
      and scheduled.previous_status = 'reviewed' then scheduled.previous_scan_id::uuid
    else request_key end;

  insert into public.catalog_brand_jobs (organization_id, created_by, idempotency_key, manifest, total_items)
  values (scheduled.organization_id, scheduled.created_by, request_key, jsonb_build_object(
    'adapter', 'wilmink-support-discovery.v1', 'brand', scheduled.brand, 'source_key', scheduled.source_key,
    'page_url', case when scheduled.target_page = 1 then scheduled.listing_url
      else scheduled.listing_url || '?page=' || scheduled.target_page::text end,
    'scan_id', scan_id, 'wilmink_recurring', true
  ), 1)
  on conflict (organization_id, idempotency_key) do nothing
  returning id into job_id;
  if not found then return null; end if;

  insert into public.catalog_brand_job_items (job_id, organization_id, item_index, product_code)
  values (job_id, scheduled.organization_id, 0, 'WILMINK-PAGE-' || scheduled.target_page::text);

  update public.catalog_wilmink_support_schedule
  set last_job_id = job_id, page = scheduled.target_page,
    next_at = now() + case when scheduled.brand = 'Victor Reinz' then interval '15 minutes'
      else make_interval(hours => 24 * scheduled.interval_days) end
  where organization_id = scheduled.organization_id and brand = scheduled.brand;
  return job_id;
end
$$;

do $migration$
declare
  done_fn text := pg_get_functiondef('public.complete_catalog_wilmink_support(uuid,uuid,uuid,jsonb,jsonb)'::regprocedure);
  status_fn text := pg_get_functiondef('public.get_catalog_wilmink_support_status(uuid,text)'::regprocedure);
  lease_brand_guard text := $anchor$coalesce(j.manifest->>'brand','') not in('Elring','INA','Mahle','Glyco','Goetze')$anchor$;
  source_mapping text := $anchor$when 'Goetze' then 'wilmink_goetze_support_v1'$anchor$;
  listing_brand_guard text := $anchor$brand_name not in('Elring','Mahle','Glyco','Goetze','Nural')$anchor$;
  listing_slug text := 'lower(brand_name)';
  row_validation text := 'select * into it from public.catalog_brand_job_items';
  completion_result text := 'return result_value;';
  status_brand_guard text := $anchor$input_brand not in('Elring','INA','Mahle','Glyco','Goetze','Nural')$anchor$;
  status_declaration text := 'declare scan text;result_value jsonb;';
  status_scan text := $anchor$select manifest->>'scan_id' into scan$anchor$;
  empty_status text := 'if scan is null then return null;end if;';
begin
  if position(lease_brand_guard in done_fn) = 0 or position(source_mapping in done_fn) = 0
    or position(listing_brand_guard in done_fn) = 0 or position(listing_slug in done_fn) = 0
    or position(row_validation in done_fn) = 0 or position(completion_result in done_fn) = 0
    or position(status_brand_guard in status_fn) = 0 or position(status_declaration in status_fn) = 0
    or position(status_scan in status_fn) = 0 or position(empty_status in status_fn) = 0
    or position(completion_result in status_fn) = 0 then
    raise exception 'VICTOR_REINZ_WILMINK_SUPPORT_BASELINE_MISMATCH';
  end if;

  done_fn := replace(done_fn, lease_brand_guard,
    $replacement$coalesce(j.manifest->>'brand','') not in('Elring','INA','Mahle','Glyco','Goetze','Victor Reinz')$replacement$);
  done_fn := replace(done_fn, source_mapping, source_mapping ||
    $replacement$ when 'Victor Reinz' then 'wilmink_victor_reinz_product_catalog'$replacement$);
  done_fn := replace(done_fn, listing_brand_guard,
    $replacement$brand_name not in('Elring','Mahle','Glyco','Goetze','Nural','Victor Reinz')$replacement$);
  done_fn := replace(done_fn, listing_slug,
    $replacement$(case when brand_name = 'Victor Reinz' then 'victor-reinz' else lower(brand_name) end)$replacement$);
  done_fn := replace(done_fn, row_validation, $replacement$if brand_name = 'Victor Reinz' then
  if j.manifest->'wilmink_recurring' is distinct from 'true'::jsonb or j.manifest ? 'urls' then
   raise exception 'WILMINK_SOURCE_UNAVAILABLE';
  end if;
  -- Lock the approved source policy through the completion transaction.
  perform 1 from public.catalog_external_sources approved
  where approved.id = s.id and approved.is_active
    and approved.base_url = 'https://www.wilminkengineparts.com/en/brands/victor-reinz'
    and approved.license_posture in ('allowed', 'internal_review_required')
    and approved.robots_posture = 'allowed' and approved.credential_boundary = 'none'
    and approved.rate_limit_posture = 'bounded'
    and approved.metadata @> '{
      "automated_read_only_approved": true,
      "automatic_apply": false,
      "brand_engine_enrichment_allowed": false,
      "brand_engine_read_allowed": true,
      "internal_observation_allowed": true,
      "listing_available": true,
      "public_republication": false,
      "victor_reinz_discovery_approved": true
    }'::jsonb
    and approved.metadata->'allowed_brands' = '["Victor Reinz"]'::jsonb
  for share;
  if not found then raise exception 'WILMINK_SOURCE_UNAVAILABLE'; end if;
 end if;
 select * into it from public.catalog_brand_job_items$replacement$);
  done_fn := replace(done_fn, completion_result, $replacement$if brand_name = 'Victor Reinz' then
  if input_page->>'page' is distinct from page_no::text
    or not (input_page ? 'nextUrl')
    or coalesce(input_page->>'lastPage', '') !~ '^[1-9][0-9]{0,3}$'
    or (next_url is null and input_page->>'lastPage' is distinct from page_no::text)
    or (next_url is not null and (input_page->>'lastPage')::integer <= page_no) then
    raise exception 'WILMINK_PAGE_RECEIPT_INVALID';
  end if;
  update public.catalog_wilmink_support_schedule q
  set next_at = clock_timestamp() + case when next_url is null then interval '7 days' else interval '15 minutes' end
  where q.organization_id = input_org and q.brand = brand_name and q.enabled
    and q.last_job_id = j.id and q.page = page_no;
  if not found then raise exception 'VICTOR_REINZ_WILMINK_SCHEDULE_SCOPE_INVALID'; end if;
 end if;
 return result_value;$replacement$);

  status_fn := replace(status_fn, status_brand_guard,
    $replacement$input_brand not in('Elring','INA','Mahle','Glyco','Goetze','Nural','Victor Reinz')$replacement$);
  status_fn := replace(status_fn, status_declaration, status_declaration ||
    $replacement$ schedule_state jsonb;$replacement$);
  status_fn := replace(status_fn, status_scan, $replacement$if input_brand = 'Victor Reinz' then
  select jsonb_build_object(
    'scheduleEnabled', q.enabled,
    'nextAt', case when q.enabled then
      case when j.status = 'failed' then
        case when j.error_message ~* '(^WILMINK_HTTP_(429|5[0-9]{2})$|timeout|timed out|abort|fetch failed|ECONN|network)'
          then greatest(q.next_at, j.updated_at + interval '30 minutes') end
        when j.status = 'paused' then j.retry_after
        when j.status = 'reviewed' or j.id is null then q.next_at end
      end,
    'lastJobStatus', j.status, 'lastError', j.error_message
   ) into schedule_state
  from public.catalog_wilmink_support_schedule q
  left join public.catalog_brand_jobs j on j.id = q.last_job_id and j.organization_id = q.organization_id
    and j.manifest->>'adapter' = 'wilmink-support-discovery.v1'
    and j.manifest->>'brand' = q.brand
    and j.manifest->>'source_key' = 'wilmink_victor_reinz_product_catalog'
  where q.organization_id = input_org and q.brand = input_brand;
 end if;
 select manifest->>'scan_id' into scan$replacement$);
  status_fn := replace(status_fn, empty_status,
    $replacement$if scan is null then
  if schedule_state is null then return null; end if;
  return jsonb_build_object('recurring', schedule_state->'scheduleEnabled',
    'pages', 0, 'currentPage', null, 'lastPage', null,
    'observed', 0, 'matched', 0, 'held', 0, 'heldItems', '[]'::jsonb, 'failed', 0, 'active', 0
   ) || schedule_state;
 end if;$replacement$);
  status_fn := replace(status_fn, completion_result,
    'return result_value || coalesce(schedule_state, ''{}''::jsonb);');

  execute done_fn;
  execute status_fn;
end
$migration$;

notify pgrst, 'reload schema';
