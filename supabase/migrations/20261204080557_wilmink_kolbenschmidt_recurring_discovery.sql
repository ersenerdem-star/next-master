-- Recurring Kolbenschmidt discovery uses the existing Wilmink page worker.
-- The schedule has no initial rows and new schedules default to disabled.
set local lock_timeout = '2s';
set local statement_timeout = '10s';

create table public.catalog_wilmink_discovery_schedule (
  organization_id uuid primary key references public.organizations(id),
  created_by uuid not null references public.profiles(id),
  enabled boolean not null default false,
  interval_days integer not null default 7 check (interval_days in (1, 7)),
  next_at timestamptz not null default now(),
  page integer not null default 1 check (page between 1 and 9999),
  last_job_id uuid,
  foreign key (last_job_id, organization_id) references public.catalog_brand_jobs(id, organization_id)
);
create index catalog_wilmink_discovery_schedule_due
  on public.catalog_wilmink_discovery_schedule (next_at, organization_id)
  where enabled;
alter table public.catalog_wilmink_discovery_schedule enable row level security;
revoke all on public.catalog_wilmink_discovery_schedule from public, anon, authenticated;
grant select, insert, update on public.catalog_wilmink_discovery_schedule to service_role;

alter table public.catalog_brand_jobs add constraint catalog_wilmink_recurring_stage_only
  check (manifest->'wilmink_recurring' is distinct from 'true'::jsonb or mode = 'stage') not valid;

create function public.admit_catalog_wilmink_recurring_discovery()
returns uuid
language plpgsql security invoker set search_path = ''
set lock_timeout = '250ms' set statement_timeout = '4s'
as $$
declare
  schedule_row public.catalog_wilmink_discovery_schedule%rowtype;
  listing_url constant text := 'https://www.wilminkengineparts.com/en/brands/kolbenschmidt';
  adapter constant text := 'wilmink-kolbenschmidt-discovery.v1';
  source_key_value constant text := 'wilmink_kolbenschmidt_v1';
  prior_page jsonb;
  following_url text;
  target_page integer;
  request_key uuid;
  job_id uuid;
begin
  if auth.role() is distinct from 'service_role' then
    raise exception 'WILMINK_SERVICE_REQUIRED';
  end if;

  select q.* into schedule_row
  from public.catalog_wilmink_discovery_schedule q
  join public.profiles p on p.id = q.created_by and p.organization_id = q.organization_id
  join public.catalog_external_sources s on s.organization_id = q.organization_id
    and s.source_key = source_key_value
  where q.enabled and q.next_at <= now() and p.role = 'superadmin' and p.is_active
    and s.is_active and s.license_posture in ('allowed', 'internal_review_required')
    and s.credential_boundary = 'none' and s.rate_limit_posture = 'bounded'
    and s.metadata->'brand_engine_read_allowed' = 'true'::jsonb
    and s.metadata->'allowed_brands' = '["Kolbenschmidt"]'::jsonb
    and exists (
      select 1 from public.brands b
      where b.organization_id = q.organization_id and b.name = 'Kolbenschmidt'
    )
    and (q.last_job_id is null or exists (
      select 1 from public.catalog_brand_jobs previous
      where previous.id = q.last_job_id and previous.organization_id = q.organization_id
        and previous.manifest->'wilmink_recurring' = 'true'::jsonb
        and previous.manifest->>'adapter' = adapter
        and previous.manifest->>'brand' = 'Kolbenschmidt'
        and previous.manifest->>'source_key' = source_key_value
        and previous.status = 'reviewed' and previous.mode = 'stage'
    ))
    and not exists (
      select 1 from public.catalog_brand_jobs active
      where active.organization_id = q.organization_id
        and active.manifest->>'source_key' = source_key_value
        and active.status in ('queued', 'running', 'paused')
    )
  order by q.next_at, q.organization_id
  limit 1 for update of q skip locked;
  if not found then return null; end if;

  target_page := schedule_row.page;
  if schedule_row.last_job_id is not null then
    -- Reuse the sealed source receipt and its verified next URL. A blocked,
    -- incomplete or corrupt receipt must keep the existing job reference.
    select i.observation->'page' into prior_page
    from public.catalog_brand_job_items i
    where i.organization_id = schedule_row.organization_id and i.job_id = schedule_row.last_job_id
      and i.item_index = 0 and i.state = 'reviewed';
    if jsonb_typeof(prior_page) is distinct from 'object'
      or prior_page->>'pageUrl' is distinct from
        (case when target_page = 1 then listing_url else listing_url || '?page=' || target_page::text end)
      or coalesce(prior_page->>'pageFingerprint', '') !~ '^[a-f0-9]{64}$'
      or not (prior_page ? 'nextUrl') then
      return null;
    end if;
    following_url := prior_page->>'nextUrl';
    if following_url is null then
      if prior_page->>'lastPage' is distinct from target_page::text then return null; end if;
      target_page := 1;
    elsif target_page < 9999 and following_url = listing_url || '?page=' || (target_page + 1)::text then
      target_page := target_page + 1;
    else
      return null;
    end if;
  end if;

  request_key := md5('wilmink-kolbenschmidt-recurring.v1:' || schedule_row.organization_id::text || ':'
    || extract(epoch from schedule_row.next_at)::text || ':' || target_page::text)::uuid;
  insert into public.catalog_brand_jobs (organization_id, created_by, idempotency_key, manifest, total_items)
  values (schedule_row.organization_id, schedule_row.created_by, request_key, jsonb_build_object(
    'adapter', adapter, 'brand', 'Kolbenschmidt', 'source_key', source_key_value,
    'page_url', case when target_page = 1 then listing_url else listing_url || '?page=' || target_page::text end,
    'scan_id', request_key, 'wilmink_recurring', true
  ), 1)
  on conflict (organization_id, idempotency_key) do nothing
  returning id into job_id;
  if not found then return null; end if;

  insert into public.catalog_brand_job_items (job_id, organization_id, item_index, product_code)
  values (job_id, schedule_row.organization_id, 0, 'WILMINK-PAGE-' || target_page::text);

  update public.catalog_wilmink_discovery_schedule
  set last_job_id = job_id, page = target_page,
    next_at = now() + make_interval(hours => 24 * schedule_row.interval_days)
  where organization_id = schedule_row.organization_id;
  return job_id;
end
$$;

revoke all on function public.admit_catalog_wilmink_recurring_discovery() from public, anon, authenticated;
grant execute on function public.admit_catalog_wilmink_recurring_discovery() to service_role;

-- Limit any change to the recurring marker. An ordinary scan still chains
-- pages and uses its existing source approval policy.
do $$
declare
  start_fn text := pg_get_functiondef('public.start_catalog_wilmink_scan(uuid,uuid,uuid)'::regprocedure);
  done_fn text := pg_get_functiondef('public.complete_catalog_wilmink_discovery(uuid,uuid,uuid,jsonb,jsonb)'::regprocedure);
  status_fn text := pg_get_functiondef('public.get_catalog_wilmink_status(uuid)'::regprocedure);
  progress_fn text := pg_get_functiondef('public.get_catalog_wilmink_application_progress(uuid,text)'::regprocedure);
  publish_fn text := pg_get_functiondef('public.admit_catalog_wilmink_application()'::regprocedure);
  manual_selection text := $anchor$and status in('queued','running','paused','failed')$anchor$;
  child_link text := $anchor$'discovery_job',j.id);$anchor$;
  status_projection text := $anchor$select jsonb_build_object('pages',count(*)filter$anchor$;
  pending_count text := $anchor$'pendingProducts',count(*)filter(where a.job_id is null$anchor$;
  follow_up text := 'if next_url is not null then';
  publish_filter text := $anchor$where j.status='reviewed' and j.mode='stage'$anchor$;
begin
  if position(manual_selection in start_fn) = 0 or position(child_link in done_fn) = 0
    or position(status_projection in status_fn) = 0 or position(pending_count in progress_fn) = 0
    or position(follow_up in done_fn) = 0 or position(publish_filter in publish_fn) = 0 then
    raise exception 'Wilmink discovery definition changed';
  end if;

  start_fn := replace(start_fn, manual_selection, manual_selection || $replacement$
    and manifest->'wilmink_recurring' is distinct from 'true'::jsonb$replacement$);
  done_fn := replace(done_fn, child_link, $replacement$'discovery_job',j.id)
    || case when j.manifest->'wilmink_recurring'='true'::jsonb then '{"wilmink_recurring":true}'::jsonb else '{}'::jsonb end;$replacement$);
  done_fn := replace(done_fn, follow_up, $replacement$if next_url is not null and j.manifest->'wilmink_recurring' is distinct from 'true'::jsonb then$replacement$);
  publish_fn := replace(publish_fn, publish_filter, publish_filter || $replacement$
    and j.manifest->'wilmink_recurring' is distinct from 'true'::jsonb
    and parent.manifest->'wilmink_recurring' is distinct from 'true'::jsonb$replacement$);

  status_fn := replace(status_fn, status_projection, $replacement$select jsonb_build_object(
    'recurring',coalesce(bool_or(j.manifest->'wilmink_recurring'='true'::jsonb),false),
    'currentPage',max(coalesce(substring(j.manifest->>'page_url' from '[?]page=([0-9]+)$'),'1')::integer)
      filter(where j.manifest->'wilmink_recurring'='true'::jsonb),
    'pages',count(*)filter$replacement$);
  progress_fn := replace(progress_fn, pending_count, pending_count || $replacement$
    and j.manifest->'wilmink_recurring' is distinct from 'true'::jsonb$replacement$);
  execute start_fn;
  execute done_fn;
  execute publish_fn;
  execute status_fn;
  execute progress_fn;
end
$$;
notify pgrst, 'reload schema';
