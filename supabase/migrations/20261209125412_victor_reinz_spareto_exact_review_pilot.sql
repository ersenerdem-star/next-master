-- This pilot observes user-approved, exact Victor Reinz product pages only.
-- The schedule and pool start empty; this migration never starts a job.
set local lock_timeout = '2s';
set local statement_timeout = '10s';

create table public.catalog_victor_reinz_spareto_schedule (
  organization_id uuid primary key references public.organizations(id),
  created_by uuid not null references public.profiles(id),
  enabled boolean not null default false,
  next_at timestamptz not null default now(),
  interval_days integer not null default 7 check (interval_days = 7),
  evidence_sha256 text not null check (evidence_sha256 ~ '^[a-f0-9]{64}$'),
  evidence_reference text not null check (length(trim(evidence_reference)) between 1 and 255),
  last_job_id uuid,
  unique (organization_id, evidence_sha256, evidence_reference),
  foreign key (last_job_id, organization_id) references public.catalog_brand_jobs(id, organization_id)
);

create table public.catalog_victor_reinz_spareto_products (
  organization_id uuid not null references public.organizations(id),
  product_code text not null check (product_code ~ '^[0-9]{2}-[0-9]{5}-[0-9]{2}$'),
  source_url text not null check (
    length(source_url) <= 250
    and source_url ~ '^https://spareto[.]com/products/reinz-[a-z0-9-]+/[0-9]{2}-[0-9]{5}-[0-9]{2}$'
    and regexp_replace(source_url, '^.*/', '') = product_code
  ),
  evidence_sha256 text not null check (evidence_sha256 ~ '^[a-f0-9]{64}$'),
  evidence_reference text not null check (length(trim(evidence_reference)) between 1 and 255),
  enabled boolean not null default false,
  next_at timestamptz not null default now(),
  last_job_id uuid,
  primary key (organization_id, product_code),
  unique (organization_id, source_url),
  foreign key (organization_id, evidence_sha256, evidence_reference)
    references public.catalog_victor_reinz_spareto_schedule (organization_id, evidence_sha256, evidence_reference),
  foreign key (last_job_id, organization_id) references public.catalog_brand_jobs(id, organization_id)
);
create index catalog_victor_reinz_spareto_products_due
  on public.catalog_victor_reinz_spareto_products(organization_id, next_at, product_code)
  where enabled;
alter table public.catalog_victor_reinz_spareto_schedule enable row level security;
alter table public.catalog_victor_reinz_spareto_products enable row level security;
revoke all on public.catalog_victor_reinz_spareto_schedule, public.catalog_victor_reinz_spareto_products from public, anon, authenticated;
grant select, insert, update on public.catalog_victor_reinz_spareto_schedule, public.catalog_victor_reinz_spareto_products to service_role;

-- All jobs referring to this source or adapter are exact, stage-only jobs.
-- This guards the existing generic schedule/apply RPCs as well as this worker.
alter table public.catalog_brand_jobs add constraint catalog_victor_reinz_spareto_stage_only
  check (
    (manifest->>'source_key' is distinct from 'spareto_victor_reinz_product_catalog'
      and manifest->>'adapter' is distinct from 'victor-reinz-spareto-exact-review.v1')
    or coalesce((
      mode = 'stage'
      and manifest->>'source_key' = 'spareto_victor_reinz_product_catalog'
      and manifest->>'adapter' = 'victor-reinz-spareto-exact-review.v1'
      and manifest->>'brand' = 'Victor Reinz'
      and case when jsonb_typeof(manifest->'products') = 'array'
        then jsonb_array_length(manifest->'products') between 1 and 12
          and jsonb_array_length(manifest->'products') = total_items else false end
    ), false)
  ) not valid;

-- A stage-only job cannot be converted to a generic job by simultaneously
-- replacing its manifest and enabling publish. Lease/status checkpoints stay
-- writable; product scope, identity and source remain immutable.
create function public.guard_victor_reinz_spareto_job_identity()
returns trigger language plpgsql security invoker set search_path = '' as $$
declare
  old_target boolean := old.manifest->>'source_key' = 'spareto_victor_reinz_product_catalog'
    or old.manifest->>'adapter' = 'victor-reinz-spareto-exact-review.v1';
  new_target boolean := new.manifest->>'source_key' = 'spareto_victor_reinz_product_catalog'
    or new.manifest->>'adapter' = 'victor-reinz-spareto-exact-review.v1';
begin
  if coalesce(old_target, false) then
    if new.id is distinct from old.id or new.organization_id is distinct from old.organization_id
      or new.created_by is distinct from old.created_by or new.idempotency_key is distinct from old.idempotency_key
      or new.manifest is distinct from old.manifest or new.total_items is distinct from old.total_items
      or new.mode is distinct from 'stage' then raise exception 'VICTOR_REINZ_REVIEW_JOB_IMMUTABLE'; end if;
  elsif coalesce(new_target, false) then
    raise exception 'VICTOR_REINZ_REVIEW_JOB_SCOPE_IMMUTABLE';
  end if;
  return new;
end $$;
revoke all on function public.guard_victor_reinz_spareto_job_identity() from public, anon, authenticated;
create trigger catalog_victor_reinz_spareto_job_identity_guard
before update on public.catalog_brand_jobs
for each row execute function public.guard_victor_reinz_spareto_job_identity();

-- Tighten only the existing explicitly referenced source; no new tenant,
-- generic reader, product publication or fallback authorization is granted.
update public.catalog_external_sources
set metadata = metadata || jsonb_build_object(
    'brand_engine_read_allowed', true,
    'brand_engine_enrichment_allowed', false,
    'automatic_apply', false,
    'exact_product_review_only', true,
    'victor_reinz_spareto_exact_review', true
  ), updated_at = now()
where source_key = 'spareto_victor_reinz_product_catalog'
  and base_url = 'https://spareto.com/products?utf8=%E2%9C%93&sort_by=&brand%5B%5D=VICTOR%20REINZ'
  and metadata->>'source_links_reference' = 'user-elring-victor-reinz-official-and-spareto-links-2026-09-22'
  and metadata->'allowed_brands' = '["Victor Reinz"]'::jsonb
  and metadata->'automated_read_only_approved' = 'true'::jsonb;

create function public.admit_catalog_victor_reinz_spareto_review()
returns uuid
language plpgsql security invoker set search_path = ''
set lock_timeout = '250ms' set statement_timeout = '4s'
as $$
declare
  schedule_row public.catalog_victor_reinz_spareto_schedule%rowtype;
  chosen_codes text[];
  product_manifest jsonb;
  request_key uuid;
  job_id uuid;
begin
  if current_user is distinct from 'service_role' then raise exception 'VICTOR_REINZ_SERVICE_REQUIRED'; end if;
  select q.* into schedule_row
  from public.catalog_victor_reinz_spareto_schedule q
  join public.profiles p on p.id = q.created_by and p.organization_id = q.organization_id
  join public.catalog_external_sources s on s.organization_id = q.organization_id
    and s.source_key = 'spareto_victor_reinz_product_catalog'
  where q.enabled and q.next_at <= now() and p.role = 'superadmin' and p.is_active
    and s.base_url = 'https://spareto.com/products?utf8=%E2%9C%93&sort_by=&brand%5B%5D=VICTOR%20REINZ'
    and s.is_active and s.license_posture in ('allowed', 'internal_review_required')
    and s.robots_posture = 'allowed' and s.credential_boundary = 'none' and s.rate_limit_posture = 'bounded'
    and s.metadata->'brand_engine_read_allowed' = 'true'::jsonb
    and s.metadata->'brand_engine_enrichment_allowed' = 'false'::jsonb
    and s.metadata->'automatic_apply' = 'false'::jsonb
    and s.metadata->'exact_product_review_only' = 'true'::jsonb
    and s.metadata->'automated_read_only_approved' = 'true'::jsonb
    and s.metadata->'public_republication' = 'false'::jsonb
    and s.metadata->'allowed_brands' = '["Victor Reinz"]'::jsonb
    and (select count(*) from public.brands b where b.organization_id = q.organization_id and b.name = 'Victor Reinz') = 1
    and not exists (
      select 1 from public.catalog_brand_jobs j where j.organization_id = q.organization_id
        and (j.manifest->>'source_key' = 'spareto_victor_reinz_product_catalog'
          or j.manifest->>'adapter' = 'victor-reinz-spareto-exact-review.v1')
        and j.status in ('queued','running','paused')
    )
    and (q.last_job_id is null or exists (
      select 1 from public.catalog_brand_jobs previous
      where previous.id = q.last_job_id and previous.organization_id = q.organization_id
        and previous.manifest->>'adapter' = 'victor-reinz-spareto-exact-review.v1'
        and previous.manifest->>'brand' = 'Victor Reinz'
        and previous.manifest->>'source_key' = 'spareto_victor_reinz_product_catalog'
        and previous.mode = 'stage'
        and (previous.status = 'reviewed' or (previous.status = 'failed' and previous.updated_at <= now() - interval '1 day'))
    ))
  order by q.next_at, q.organization_id
  limit 1 for update of q skip locked;
  if not found then return null; end if;

  select array_agg(selected.product_code order by selected.next_at, selected.product_code) into chosen_codes
  from (
    select item.product_code, item.next_at from public.catalog_victor_reinz_spareto_products item
    where item.organization_id = schedule_row.organization_id and item.enabled and item.next_at <= now()
    order by item.next_at, item.product_code limit 12 for update skip locked
  ) selected;
  if chosen_codes is null or cardinality(chosen_codes) = 0 then return null; end if;

  select jsonb_agg(jsonb_build_object('code', item.product_code, 'sourceUrl', item.source_url) order by seq.ordinality)
    into product_manifest
  from unnest(chosen_codes) with ordinality seq(code, ordinality)
  join public.catalog_victor_reinz_spareto_products item
    on item.organization_id = schedule_row.organization_id and item.product_code = seq.code;

  request_key := md5('victor-reinz-spareto-review.v1:' || schedule_row.organization_id::text || ':'
    || extract(epoch from schedule_row.next_at)::text || ':' || product_manifest::text)::uuid;
  insert into public.catalog_brand_jobs (organization_id, created_by, idempotency_key, manifest, total_items)
  values (schedule_row.organization_id, schedule_row.created_by, request_key, jsonb_build_object(
    'adapter', 'victor-reinz-spareto-exact-review.v1', 'brand', 'Victor Reinz',
    'source_key', 'spareto_victor_reinz_product_catalog', 'products', product_manifest
  ), cardinality(chosen_codes))
  on conflict (organization_id, idempotency_key) do nothing returning id into job_id;
  if job_id is null then return null; end if;

  insert into public.catalog_brand_job_items (job_id, organization_id, item_index, product_code)
  select job_id, schedule_row.organization_id, (seq.ordinality - 1)::integer, seq.code
  from unnest(chosen_codes) with ordinality seq(code, ordinality);
  update public.catalog_victor_reinz_spareto_products
  set last_job_id = job_id, next_at = now() + interval '7 days'
  where organization_id = schedule_row.organization_id and product_code = any(chosen_codes);
  update public.catalog_victor_reinz_spareto_schedule
  set last_job_id = job_id,
    next_at = coalesce((select min(item.next_at) from public.catalog_victor_reinz_spareto_products item
      where item.organization_id = schedule_row.organization_id and item.enabled), now() + interval '7 days')
  where organization_id = schedule_row.organization_id;
  return job_id;
end
$$;
revoke all on function public.admit_catalog_victor_reinz_spareto_review() from public, anon, authenticated;
grant execute on function public.admit_catalog_victor_reinz_spareto_review() to service_role;
notify pgrst, 'reload schema';
