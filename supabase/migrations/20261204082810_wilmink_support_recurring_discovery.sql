-- Each configured schedule runs one verified listing page in review mode.
set local lock_timeout = '2s';
set local statement_timeout = '10s';

create table public.catalog_wilmink_support_schedule (
  organization_id uuid not null references public.organizations(id),
  brand text not null check (brand in ('Elring', 'Mahle', 'Glyco', 'Goetze')),
  created_by uuid not null references public.profiles(id),
  enabled boolean not null default false,
  interval_days integer not null default 7 check (interval_days in (1, 7)),
  next_at timestamptz not null default now(),
  page integer not null default 1 check (page between 1 and 9999),
  last_job_id uuid,
  primary key (organization_id, brand),
  foreign key (last_job_id, organization_id) references public.catalog_brand_jobs(id, organization_id)
);
create index catalog_wilmink_support_schedule_due
  on public.catalog_wilmink_support_schedule (next_at, organization_id, brand)
  where enabled;
alter table public.catalog_wilmink_support_schedule enable row level security;
revoke all on public.catalog_wilmink_support_schedule from public, anon, authenticated;
grant select, insert, update on public.catalog_wilmink_support_schedule to service_role;

create function public.admit_catalog_wilmink_support_recurring_discovery()
returns uuid
language plpgsql security invoker set search_path = ''
set lock_timeout = '250ms' set statement_timeout = '4s'
as $$
declare
  scheduled record;
  request_key uuid;
  job_id uuid;
begin
  if auth.role() is distinct from 'service_role' then
    raise exception 'WILMINK_SERVICE_REQUIRED';
  end if;

  -- Serialize concurrent admissions before checking for an outstanding job.
  -- The existing organization lease continues to serialize actual execution.
  if not pg_try_advisory_xact_lock(hashtextextended('wilmink-support-recurring-dispatch', 0)) then
    return null;
  end if;

  select q.organization_id, q.brand, q.created_by, q.next_at, q.interval_days,
    lane.source_key, listing.url as listing_url, cursor_page.target_page
  into scheduled
  from public.catalog_wilmink_support_schedule q
  join (values
    ('Elring', 'wilmink_elring_support_v1'),
    ('Mahle', 'wilmink_mahle_support_v1'),
    ('Glyco', 'wilmink_glyco_support_v1'),
    ('Goetze', 'wilmink_goetze_support_v1')
  ) lane(brand, source_key) on lane.brand = q.brand
  cross join lateral (
    select 'https://www.wilminkengineparts.com/en/brands/' || lower(q.brand) as url
  ) listing
  join public.profiles p on p.id = q.created_by and p.organization_id = q.organization_id
  join public.catalog_external_sources s on s.organization_id = q.organization_id
    and s.source_key = lane.source_key
  left join public.catalog_brand_jobs j on j.id = q.last_job_id and j.organization_id = q.organization_id
    and j.status = 'reviewed' and j.mode = 'stage'
    and j.manifest->'wilmink_recurring' = 'true'::jsonb
    and j.manifest->>'adapter' = 'wilmink-support-discovery.v1'
    and j.manifest->>'brand' = q.brand and j.manifest->>'source_key' = lane.source_key
  left join public.catalog_brand_job_items i on i.job_id = j.id and i.organization_id = j.organization_id
    and i.item_index = 0 and i.state = 'reviewed'
  cross join lateral (select i.observation->'page' as data) receipt
  cross join lateral (
    select case
      when q.last_job_id is null then q.page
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

  request_key := md5('wilmink-support-recurring.v1:' || scheduled.organization_id::text || ':'
    || scheduled.source_key || ':' || extract(epoch from scheduled.next_at)::text
    || ':' || scheduled.target_page::text)::uuid;
  insert into public.catalog_brand_jobs (organization_id, created_by, idempotency_key, manifest, total_items)
  values (scheduled.organization_id, scheduled.created_by, request_key, jsonb_build_object(
    'adapter', 'wilmink-support-discovery.v1', 'brand', scheduled.brand, 'source_key', scheduled.source_key,
    'page_url', case when scheduled.target_page = 1 then scheduled.listing_url
      else scheduled.listing_url || '?page=' || scheduled.target_page::text end,
    'scan_id', request_key, 'wilmink_recurring', true
  ), 1)
  on conflict (organization_id, idempotency_key) do nothing
  returning id into job_id;
  if not found then return null; end if;

  insert into public.catalog_brand_job_items (job_id, organization_id, item_index, product_code)
  values (job_id, scheduled.organization_id, 0, 'WILMINK-PAGE-' || scheduled.target_page::text);

  update public.catalog_wilmink_support_schedule
  set last_job_id = job_id, page = scheduled.target_page,
    next_at = now() + make_interval(hours => 24 * scheduled.interval_days)
  where organization_id = scheduled.organization_id and brand = scheduled.brand;
  return job_id;
end
$$;

revoke all on function public.admit_catalog_wilmink_support_recurring_discovery() from public, anon, authenticated;
grant execute on function public.admit_catalog_wilmink_support_recurring_discovery() to service_role;

-- Reuse the deployed stage-only fence and publisher exclusion for all marked
-- Wilmink jobs. These changes propagate the marker to the new review child.
do $$
declare
  start_fn text := pg_get_functiondef('public.start_catalog_wilmink_support(uuid,uuid,uuid,text,jsonb)'::regprocedure);
  done_fn text := pg_get_functiondef('public.complete_catalog_wilmink_support(uuid,uuid,uuid,jsonb,jsonb)'::regprocedure);
  status_fn text := pg_get_functiondef('public.get_catalog_wilmink_support_status(uuid,text)'::regprocedure);
  dispatch_fn text := pg_get_functiondef('public.next_catalog_brand_dispatch()'::regprocedure);
  manual_selection text := $anchor$and status in('queued','running','paused','failed')$anchor$;
  child_link text := $anchor$'discovery_job',j.id);$anchor$;
  follow_up text := 'if next_url is not null then';
  validation text := 'select * into it from public.catalog_brand_job_items';
  status_projection text := $anchor$select jsonb_build_object('pages',count(*)filter$anchor$;
  failed_dispatch text := $anchor$and j.manifest->>'adapter' in('wilmink-kolbenschmidt-discovery.v1','wilmink-support-discovery.v1')$anchor$;
begin
  if position(manual_selection in start_fn) = 0 or position(child_link in done_fn) = 0
    or position(follow_up in done_fn) = 0 or position(validation in done_fn) = 0
    or position(status_projection in status_fn) = 0 or position(failed_dispatch in dispatch_fn) = 0 then
    raise exception 'WILMINK_SUPPORT_RECURRING_BASELINE_MISMATCH';
  end if;

  start_fn := replace(start_fn, manual_selection, manual_selection || $replacement$
    and manifest->'wilmink_recurring' is distinct from 'true'::jsonb$replacement$);
  done_fn := replace(done_fn, child_link, $replacement$'discovery_job',j.id)
    || case when j.manifest->'wilmink_recurring'='true'::jsonb then '{"wilmink_recurring":true}'::jsonb else '{}'::jsonb end;$replacement$);
  done_fn := replace(done_fn, follow_up, $replacement$if next_url is not null and j.manifest->'wilmink_recurring' is distinct from 'true'::jsonb then$replacement$);
  done_fn := replace(done_fn, validation, $replacement$if j.manifest->'wilmink_recurring'='true'::jsonb and (
  j.manifest ? 'urls' or s.base_url is distinct from 'https://www.wilminkengineparts.com/en/brands/'||lower(brand_name)
  or s.robots_posture is distinct from 'allowed' or s.metadata->'listing_available' is distinct from 'true'::jsonb
 ) then raise exception 'WILMINK_SOURCE_UNAVAILABLE';end if;
 select * into it from public.catalog_brand_job_items$replacement$);
  status_fn := replace(status_fn, status_projection, $replacement$select jsonb_build_object(
    'recurring',coalesce(bool_or(j.manifest->'wilmink_recurring'='true'::jsonb),false),
    'currentPage',max(coalesce(substring(j.manifest->>'page_url' from '[?]page=([0-9]+)$'),'1')::integer)
      filter(where j.manifest->'wilmink_recurring'='true'::jsonb),
    'pages',count(*)filter$replacement$);
  -- Paused jobs already retry in the worker. A terminal failed recurring job
  -- must not re-enter the queue alongside the next eligible brand.
  dispatch_fn := replace(dispatch_fn, failed_dispatch, failed_dispatch || $replacement$
    and (j.manifest->>'adapter'<>'wilmink-support-discovery.v1'
      or j.manifest->'wilmink_recurring' is distinct from 'true'::jsonb)$replacement$);
  execute start_fn;
  execute done_fn;
  execute status_fn;
  execute dispatch_fn;
end
$$;
notify pgrst, 'reload schema';
