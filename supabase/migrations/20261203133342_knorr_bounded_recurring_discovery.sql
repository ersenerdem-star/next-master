-- Explicit opt-in for one official Knorr page per daily or weekly run.
-- Installation does not register or enable a tenant schedule.
set local lock_timeout = '2s';
set local statement_timeout = '10s';

create table public.catalog_knorr_discovery_schedule (
  organization_id uuid primary key references public.organizations(id),
  created_by uuid not null references public.profiles(id),
  enabled boolean not null default false,
  interval_days integer not null default 7 check (interval_days in (1, 7)),
  next_at timestamptz not null default now(),
  page integer not null default 0 check (page between 0 and 100000),
  last_job_id uuid,
  foreign key (last_job_id, organization_id) references public.catalog_brand_jobs(id, organization_id)
);
create index catalog_knorr_discovery_schedule_due
  on public.catalog_knorr_discovery_schedule (next_at, organization_id)
  where enabled;
alter table public.catalog_knorr_discovery_schedule enable row level security;
revoke all on public.catalog_knorr_discovery_schedule from public, anon, authenticated;
grant select, insert, update on public.catalog_knorr_discovery_schedule to service_role;

-- Only new recurring jobs carry this marker. Keep existing rows and manual
-- publication behavior unchanged, and enforce the stage boundary at storage.
alter table public.catalog_brand_jobs add constraint catalog_knorr_recurring_stage_only
  check (manifest->'knorr_recurring' is distinct from 'true'::jsonb or mode = 'stage') not valid;

create function public.admit_catalog_knorr_recurring_discovery()
returns uuid
language plpgsql security invoker set search_path = ''
set lock_timeout = '250ms' set statement_timeout = '4s'
as $$
declare
  schedule_row public.catalog_knorr_discovery_schedule%rowtype;
  target_page integer;
  prior_receipt jsonb;
  started_job jsonb;
  job_id uuid;
  request_key uuid;
begin
  if auth.role() is distinct from 'service_role' then raise exception 'KNORR_SERVICE_REQUIRED'; end if;

  select q.* into schedule_row
  from public.catalog_knorr_discovery_schedule q
  join public.profiles p on p.id = q.created_by and p.organization_id = q.organization_id
  join public.catalog_external_sources s on s.organization_id = q.organization_id
    and s.source_key = 'knorr_bremse_aftermarket'
  where q.enabled and q.next_at <= now()
    and p.role = 'superadmin' and p.is_active
    and s.is_active and s.license_posture in ('allowed', 'internal_review_required')
    and s.credential_boundary = 'none' and s.rate_limit_posture = 'bounded'
    and s.metadata->'brand_engine_read_allowed' = 'true'::jsonb
    and s.metadata->'allowed_brands' ? 'Knorr-Bremse'
    and exists (
      select 1 from public.brands b where b.organization_id = q.organization_id and b.name = 'Knorr-Bremse'
    )
    and not exists (
      select 1 from public.catalog_brand_jobs active
      where active.organization_id = q.organization_id and active.status in ('queued', 'running', 'paused')
        and active.manifest->>'source_key' = 'knorr_bremse_aftermarket'
    )
  order by q.next_at, q.organization_id
  limit 1 for update of q skip locked;
  if not found then return null; end if;

  target_page := schedule_row.page;
  -- The preceding page may finish with no next page. Start the next sweep
  -- at page zero only after its cadence; a failed page retains its cursor.
  if schedule_row.last_job_id is not null then
    select item.checkpoint into prior_receipt
    from public.catalog_brand_jobs prior
    join public.catalog_brand_job_items item on item.job_id = prior.id and item.organization_id = prior.organization_id
    where prior.organization_id = schedule_row.organization_id and prior.id = schedule_row.last_job_id
      and prior.manifest->'knorr_recurring' = 'true'::jsonb
      and prior.status = 'reviewed' and prior.mode = 'stage' and item.item_index = 0 and item.state = 'reviewed';

    if found and prior_receipt->>'status' = 'review_required' then
      target_page := coalesce((prior_receipt->>'nextPage')::integer, 0);
    end if;
  end if;

  request_key := md5('knorr-recurring-page.v1:' || schedule_row.organization_id::text || ':'
    || extract(epoch from schedule_row.next_at)::text || ':' || target_page::text)::uuid;

  started_job := public.start_catalog_knorr_discovery(
    schedule_row.organization_id, schedule_row.created_by, request_key, target_page
  );
  job_id := (started_job->>'id')::uuid;
  update public.catalog_brand_jobs
  set manifest = manifest || '{"knorr_recurring":true}'::jsonb
  where id = job_id and organization_id = schedule_row.organization_id and mode = 'stage' and status = 'queued';
  if not found then raise exception 'KNORR_RECURRING_ADMISSION_CHANGED'; end if;

  update public.catalog_knorr_discovery_schedule
  set last_job_id = job_id, page = target_page,
    next_at = now() + make_interval(hours => 24 * schedule_row.interval_days)
  where organization_id = schedule_row.organization_id;
  return job_id;
end
$$;
revoke all on function public.admit_catalog_knorr_recurring_discovery() from public, anon, authenticated;
grant execute on function public.admit_catalog_knorr_recurring_discovery() to service_role;

-- Keep the existing signed, budgeted page worker and its evidence validation.
-- Modify only the two continuation points and the publication selector.
do $$
declare
  done_fn text := pg_get_functiondef('public.complete_catalog_knorr_discovery(uuid,uuid,uuid,jsonb)'::regprocedure);
  publish_fn text := pg_get_functiondef('public.admit_catalog_knorr_application()'::regprocedure);
  child_link text := $replacement$jsonb_build_object('discovery_job',j.id,'scan_id',scan_id)$replacement$;
  follow_up text := 'if next_page is not null then';
  publish_filter text := $replacement$where child.status='reviewed' and child.mode='stage'$replacement$;
begin
  if position(child_link in done_fn) = 0 or position(follow_up in done_fn) = 0
     or position(publish_filter in publish_fn) = 0 then
    raise exception 'Knorr discovery definition changed';
  end if;

  done_fn := replace(done_fn, child_link, child_link || $replacement$
    || case when j.manifest->'knorr_recurring'='true'::jsonb then '{"knorr_recurring":true}'::jsonb else '{}'::jsonb end$replacement$);
  done_fn := replace(done_fn, follow_up, $replacement$if next_page is not null and j.manifest->'knorr_recurring' is distinct from 'true'::jsonb then$replacement$);
  publish_fn := replace(publish_fn, publish_filter, publish_filter || $replacement$
 and child.manifest->'knorr_recurring' is distinct from 'true'::jsonb
 and parent.manifest->'knorr_recurring' is distinct from 'true'::jsonb$replacement$);
  execute done_fn;
  execute publish_fn;
end
$$;
notify pgrst, 'reload schema';
