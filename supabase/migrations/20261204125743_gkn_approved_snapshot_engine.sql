-- Approved manufacturer-file facts only. Production admission is opt-in.
set local lock_timeout = '2s';
set local statement_timeout = '10s';

create schema catalog_gkn_internal;
revoke all on schema catalog_gkn_internal from public, anon, authenticated;
grant usage on schema catalog_gkn_internal to service_role;

create table catalog_gkn_internal.snapshot_versions (
  organization_id uuid not null references public.organizations(id),
  id uuid not null default gen_random_uuid(),
  approved_by uuid not null references public.profiles(id),
  source_name text not null check (length(btrim(source_name)) between 1 and 500),
  source_sha256 text not null check (source_sha256 ~ '^[0-9a-f]{64}$'),
  expected_facts integer not null check (expected_facts between 1 and 100000),
  sealed_at timestamptz,
  primary key (organization_id, id)
);

create function catalog_gkn_internal.valid_gtin(input_ean text)
returns boolean language sql immutable strict set search_path = ''
as $$
  select case
    when input_ean ~ '^(\d{8}|\d{12}|\d{13}|\d{14})$' and input_ean ~ '[1-9]' then (
      select sum(substring(input_ean from n for 1)::integer *
        case when (length(input_ean) - n) % 2 = 1 then 3 else 1 end) % 10 = 0
      from generate_series(1, length(input_ean)) n
    )
    else false
  end
$$;

create function catalog_gkn_internal.gtin_forms(input_ean text)
returns text[] language sql immutable strict set search_path = ''
as $$
  select array_agg(right(full_gtin,n) order by n)
  from (select lpad(input_ean,14,'0') as full_gtin) source
  cross join unnest(array[8,12,13,14]) n
  where lpad(right(full_gtin,n),14,'0') = full_gtin
$$;
revoke all on function catalog_gkn_internal.gtin_forms(text) from public, anon, authenticated, service_role;

create table catalog_gkn_internal.snapshot_facts (
  organization_id uuid not null,
  snapshot_id uuid not null,
  product_code text not null check (length(btrim(product_code)) between 1 and 100),
  exact_code text generated always as (public.normalize_catalog_product_code(product_code)) stored,
  source_product_code text not null check (length(btrim(source_product_code)) between 1 and 103),
  description text check (length(btrim(description)) between 1 and 500),
  ean text check (catalog_gkn_internal.valid_gtin(ean)),
  origin text check (origin ~ '^[A-Z]{2}$' and origin not in ('XX','ZZ','QU')),
  hs_code text check (hs_code ~ '^[0-9]{6,12}$'),
  oem_no text check (length(btrim(oem_no)) between 1 and 12000),
  evidence jsonb not null default '{}'::jsonb
    check (jsonb_typeof(evidence) = 'object' and octet_length(evidence::text) <= 12000),
  primary key (organization_id, snapshot_id, exact_code),
  foreign key (organization_id, snapshot_id)
    references catalog_gkn_internal.snapshot_versions(organization_id, id),
  check (exact_code ~ '[A-Z0-9]'),
  check (public.normalize_catalog_product_code(source_product_code) in (exact_code, 'GKN' || exact_code)),
  check (not (evidence ? 'held_fields') or (
    jsonb_typeof(evidence->'held_fields') = 'array'
    and evidence->'held_fields' <@ '["description","ean","origin","hs_code","oem_no"]'::jsonb
    and evidence->'held_fields' <> '[]'::jsonb
    and nullif(btrim(evidence->>'hold_reason'),'') is not null
    and (description is null or not (evidence->'held_fields' ? 'description'))
    and (ean is null or not (evidence->'held_fields' ? 'ean'))
    and (origin is null or not (evidence->'held_fields' ? 'origin'))
    and (hs_code is null or not (evidence->'held_fields' ? 'hs_code'))
    and (oem_no is null or not (evidence->'held_fields' ? 'oem_no'))
  )),
  check (num_nonnulls(description, ean, origin, hs_code, oem_no) > 0 or evidence ? 'held_fields')
);
create index gkn_snapshot_facts_ean
  on catalog_gkn_internal.snapshot_facts(organization_id, snapshot_id, ean) where ean is not null;

revoke all on catalog_gkn_internal.snapshot_versions, catalog_gkn_internal.snapshot_facts
  from public, anon, authenticated, service_role;
grant select on catalog_gkn_internal.snapshot_versions, catalog_gkn_internal.snapshot_facts to service_role;
grant insert (organization_id,id,approved_by,source_name,source_sha256,expected_facts)
  on catalog_gkn_internal.snapshot_versions to service_role;
grant insert (organization_id,snapshot_id,product_code,source_product_code,description,ean,origin,hs_code,oem_no,evidence)
  on catalog_gkn_internal.snapshot_facts to service_role;
revoke all on function catalog_gkn_internal.valid_gtin(text) from public, anon, authenticated;
grant execute on function catalog_gkn_internal.valid_gtin(text) to service_role;

create function catalog_gkn_internal.guard_fact_insert()
returns trigger language plpgsql security definer set search_path = ''
as $$
declare
  sealed timestamptz;
begin
  select v.sealed_at into sealed
  from catalog_gkn_internal.snapshot_versions v
  where v.organization_id = new.organization_id and v.id = new.snapshot_id
  for update;
  if not found or sealed is not null then
    raise exception 'GKN_SNAPSHOT_FACTS_IMMUTABLE';
  end if;
  return new;
end
$$;
revoke all on function catalog_gkn_internal.guard_fact_insert() from public, anon, authenticated, service_role;
create trigger gkn_guard_fact_insert before insert on catalog_gkn_internal.snapshot_facts
  for each row execute function catalog_gkn_internal.guard_fact_insert();

create function public.seal_catalog_gkn_approved_snapshot(input_org uuid,input_snapshot uuid)
returns timestamptz language plpgsql security definer set search_path = ''
set lock_timeout = '2s' set statement_timeout = '8s'
as $$
declare
  v catalog_gkn_internal.snapshot_versions%rowtype;
begin
  if auth.role() is distinct from 'service_role' then raise exception 'GKN_SERVICE_REQUIRED'; end if;
  select * into v from catalog_gkn_internal.snapshot_versions
    where organization_id = input_org and id = input_snapshot for update;
  if not found then raise exception 'GKN_SNAPSHOT_UNAVAILABLE'; end if;
  if v.sealed_at is not null then return v.sealed_at; end if;
  if not exists (
    select 1 from public.profiles p where p.organization_id = input_org and p.id = v.approved_by
      and p.role = 'superadmin' and p.is_active
  ) or v.expected_facts <> (
    select count(*) from catalog_gkn_internal.snapshot_facts f
    where f.organization_id = input_org and f.snapshot_id = input_snapshot
  ) then raise exception 'GKN_SNAPSHOT_SEAL_INVALID'; end if;
  update catalog_gkn_internal.snapshot_versions set sealed_at = clock_timestamp()
    where organization_id = input_org and id = input_snapshot returning sealed_at into v.sealed_at;
  return v.sealed_at;
end
$$;
revoke all on function public.seal_catalog_gkn_approved_snapshot(uuid,uuid) from public, anon, authenticated;
grant execute on function public.seal_catalog_gkn_approved_snapshot(uuid,uuid) to service_role;

create table public.catalog_gkn_snapshot_schedule (
  organization_id uuid primary key references public.organizations(id),
  brand_id uuid not null references public.brands(id),
  supplier_id uuid not null references public.suppliers(id),
  snapshot_id uuid not null,
  created_by uuid not null references public.profiles(id),
  enabled boolean not null default false,
  interval_days integer not null default 7 check (interval_days between 1 and 30),
  next_at timestamptz not null default now(),
  pass_snapshot_id uuid,
  pass_release_id uuid,
  cursor_code text not null default '',
  last_job_id uuid,
  last_checked_at timestamptz,
  last_outcome text check (last_outcome in ('queued','idle','completed','scope_changed')),
  foreign key (organization_id, snapshot_id) references catalog_gkn_internal.snapshot_versions(organization_id, id),
  foreign key (last_job_id, organization_id) references public.catalog_brand_jobs(id, organization_id)
);
alter table public.catalog_gkn_snapshot_schedule enable row level security;
revoke all on public.catalog_gkn_snapshot_schedule from public, anon, authenticated, service_role;
grant select on public.catalog_gkn_snapshot_schedule to service_role;
grant insert (organization_id,brand_id,supplier_id,snapshot_id,created_by,enabled,interval_days,next_at),
  update (brand_id,supplier_id,snapshot_id,created_by,enabled,interval_days,next_at)
  on public.catalog_gkn_snapshot_schedule to service_role;

create function catalog_gkn_internal.approved_source(input_org uuid)
returns boolean language sql stable set search_path = ''
as $$
  select exists (
    select 1 from public.catalog_external_sources s
    where s.organization_id = input_org and s.source_key = 'gkn_manufacturer_snapshot_v1'
      and s.is_active and s.license_posture in ('allowed','internal_review_required')
      and s.credential_boundary = 'none' and s.rate_limit_posture = 'bounded'
      and s.metadata->'allowed_brands' = '["GKN"]'::jsonb
      and s.metadata->'brand_engine_read_allowed' = 'true'::jsonb
      and s.metadata->'brand_engine_enrichment_allowed' = 'true'::jsonb
      and nullif(btrim(s.metadata->>'approval_actor'),'') is not null
      and nullif(btrim(s.metadata->>'publication_approval_reference'),'') is not null
  )
$$;
revoke all on function catalog_gkn_internal.approved_source(uuid) from public, anon, authenticated, service_role;

create function catalog_gkn_internal.held_field_gap(input_evidence jsonb,input_product public.catalog_products)
returns boolean language sql stable set search_path = ''
as $$
  select coalesce((
    ((input_evidence->'held_fields') ? 'description' and nullif(btrim(input_product.description),'') is null)
    or ((input_evidence->'held_fields') ? 'ean' and nullif(btrim(input_product.ean),'') is null)
    or ((input_evidence->'held_fields') ? 'origin' and nullif(btrim(input_product.origin),'') is null)
    or ((input_evidence->'held_fields') ? 'hs_code' and nullif(btrim(input_product.hs_code),'') is null)
    or ((input_evidence->'held_fields') ? 'oem_no' and nullif(btrim(input_product.oem_no),'') is null)
  ),false)
$$;
revoke all on function catalog_gkn_internal.held_field_gap(jsonb,public.catalog_products) from public, anon, authenticated, service_role;

create function public.admit_catalog_gkn_approved_snapshot()
returns uuid language plpgsql security definer set search_path = ''
set lock_timeout = '250ms' set statement_timeout = '5s'
as $$
declare
  scheduled record;
  after_code text;
  codes text[];
  job_id uuid;
begin
  if auth.role() is distinct from 'service_role' then raise exception 'GKN_SERVICE_REQUIRED'; end if;
  select q.*, ptr.release_id into scheduled
  from public.catalog_gkn_snapshot_schedule q
  join public.brands b on b.id = q.brand_id and b.organization_id = q.organization_id and b.name = 'GKN'
  join public.profiles actor on actor.id = q.created_by and actor.organization_id = q.organization_id
    and actor.role = 'superadmin' and actor.is_active
  join catalog_gkn_internal.snapshot_versions v on v.organization_id = q.organization_id and v.id = q.snapshot_id
    and v.sealed_at is not null
  join public.profiles approver on approver.id = v.approved_by and approver.organization_id = q.organization_id
    and approver.role = 'superadmin' and approver.is_active
  join public.supplier_current_price_pointers ptr on ptr.organization_id = q.organization_id
    and ptr.supplier_id = q.supplier_id and ptr.brand_id = q.brand_id
  join public.supplier_price_publications pub on pub.id = ptr.publication_id and pub.release_id = ptr.release_id
    and pub.organization_id = q.organization_id and pub.supplier_id = q.supplier_id
    and pub.brand_id = q.brand_id and pub.status = 'published'
  where q.enabled and public.supplier_price_usage_enabled(q.organization_id,q.supplier_id)
    and catalog_gkn_internal.approved_source(q.organization_id)
    and (q.next_at <= now() or q.pass_release_id is distinct from ptr.release_id
      or q.pass_snapshot_id is distinct from q.snapshot_id)
    and not exists (
      select 1 from public.catalog_brand_jobs j
      where j.organization_id = q.organization_id and j.manifest->>'adapter' = 'gkn-approved-snapshot.v1'
        and j.status in ('queued','running','paused')
    )
  order by q.next_at, q.organization_id
  limit 1 for update of q skip locked;
  if not found then return null; end if;

  after_code := case when scheduled.pass_release_id = scheduled.release_id
    and scheduled.pass_snapshot_id = scheduled.snapshot_id then scheduled.cursor_code else '' end;
  select array_agg(candidate.product_code order by candidate.exact_code collate "C") into codes
  from (
    select p.product_code, f.exact_code
    from catalog_gkn_internal.snapshot_facts f
    join public.catalog_products p on p.organization_id = f.organization_id and p.brand_id = scheduled.brand_id
      and p.normalized_code = public.normalize_part_code(f.product_code)
      and public.normalize_catalog_product_code(p.product_code) = f.exact_code
    where f.organization_id = scheduled.organization_id and f.snapshot_id = scheduled.snapshot_id
      and f.exact_code collate "C" > after_code collate "C"
      and (
        (f.description is not null and nullif(btrim(p.description),'') is null)
        or (f.ean is not null and nullif(btrim(p.ean),'') is null)
        or (f.origin is not null and nullif(btrim(p.origin),'') is null)
        or (f.hs_code is not null and nullif(btrim(p.hs_code),'') is null)
        or (f.oem_no is not null and nullif(btrim(p.oem_no),'') is null)
        or catalog_gkn_internal.held_field_gap(f.evidence,p)
      )
      and exists (
        select 1 from public.supplier_price_release_rows r where r.release_id = scheduled.release_id
          and r.normalized_code = f.exact_code and public.normalize_catalog_product_code(r.product_code) = f.exact_code
          and r.row_status = 'accepted' and r.buy_price > 0 and r.currency = 'EUR'
          and r.valid_from <= current_date and (r.valid_to is null or r.valid_to >= current_date)
      )
    order by f.exact_code collate "C" limit 100
  ) candidate;

  if coalesce(cardinality(codes),0) = 0 then
    update public.catalog_gkn_snapshot_schedule set pass_snapshot_id = scheduled.snapshot_id,
      pass_release_id = scheduled.release_id, cursor_code = '', last_checked_at = now(),
      last_outcome = 'idle', next_at = now() + make_interval(days => scheduled.interval_days)
    where organization_id = scheduled.organization_id;
    return null;
  end if;

  insert into public.catalog_brand_jobs(organization_id, created_by, idempotency_key, manifest, mode, total_items)
  values (scheduled.organization_id, scheduled.created_by, gen_random_uuid(), jsonb_build_object(
    'adapter','gkn-approved-snapshot.v1','brand','GKN','source_key','gkn_manufacturer_snapshot_v1',
    'snapshot_id',scheduled.snapshot_id,'release_id',scheduled.release_id,
    'brand_id',scheduled.brand_id,'supplier_id',scheduled.supplier_id
  ), 'publish', cardinality(codes)) returning id into job_id;
  insert into public.catalog_brand_job_items(job_id, organization_id, item_index, product_code)
  select job_id, scheduled.organization_id, (x.ordinality - 1)::integer, x.code
  from unnest(codes) with ordinality x(code,ordinality);
  update public.catalog_gkn_snapshot_schedule set pass_snapshot_id = scheduled.snapshot_id,
    pass_release_id = scheduled.release_id, cursor_code = after_code, last_job_id = job_id,
    last_checked_at = now(), last_outcome = 'queued'
  where organization_id = scheduled.organization_id;
  return job_id;
end
$$;
revoke all on function public.admit_catalog_gkn_approved_snapshot() from public, anon, authenticated;
grant execute on function public.admit_catalog_gkn_approved_snapshot() to service_role;

create function public.run_catalog_gkn_approved_snapshot_batch(input_org uuid,input_job uuid,input_token uuid)
returns jsonb language plpgsql security definer set search_path = ''
set lock_timeout = '2s' set statement_timeout = '20s'
as $$
declare
  j public.catalog_brand_jobs%rowtype;
  q public.catalog_gkn_snapshot_schedule%rowtype;
  version catalog_gkn_internal.snapshot_versions%rowtype;
  fact catalog_gkn_internal.snapshot_facts%rowtype;
  item public.catalog_brand_job_items%rowtype;
  product public.catalog_products%rowtype;
  current_release uuid;
  item_result jsonb;
  patch jsonb;
  gtin_keys text[];
  last_code text;
  reason text;
  processed integer := 0;
  changed integer := 0;
  held integer := 0;
  end_index integer;
begin
  if auth.role() is distinct from 'service_role' then raise exception 'GKN_SERVICE_REQUIRED'; end if;
  select * into j from public.catalog_brand_jobs
    where id = input_job and organization_id = input_org and status = 'running'
      and lease_token = input_token and lease_expires_at > clock_timestamp()
      and mode = 'publish' and manifest->>'adapter' = 'gkn-approved-snapshot.v1'
      and manifest->>'source_key' = 'gkn_manufacturer_snapshot_v1' and manifest->>'brand' = 'GKN'
    for update;
  if not found then raise exception 'GKN_LEASE_INVALID'; end if;

  select * into q from public.catalog_gkn_snapshot_schedule where organization_id = input_org for update;
  select * into version from catalog_gkn_internal.snapshot_versions v
    where v.organization_id = input_org and v.id = q.snapshot_id and v.sealed_at is not null;
  select ptr.release_id into current_release
  from public.supplier_current_price_pointers ptr
  join public.supplier_price_publications pub on pub.id = ptr.publication_id and pub.release_id = ptr.release_id
    and pub.organization_id = input_org and pub.supplier_id = q.supplier_id and pub.brand_id = q.brand_id
    and pub.status = 'published'
  join public.suppliers s on s.id = q.supplier_id and s.organization_id = input_org and s.price_usage_enabled
  where ptr.organization_id = input_org and ptr.supplier_id = q.supplier_id and ptr.brand_id = q.brand_id
  for share of ptr, pub, s;

  if q.enabled is distinct from true or q.last_job_id is distinct from j.id
    or q.snapshot_id::text is distinct from j.manifest->>'snapshot_id'
    or q.supplier_id::text is distinct from j.manifest->>'supplier_id'
    or q.brand_id::text is distinct from j.manifest->>'brand_id'
    or current_release is null or current_release::text is distinct from j.manifest->>'release_id'
    or version.id is null or not catalog_gkn_internal.approved_source(input_org)
    or not exists (select 1 from public.brands b where b.id = q.brand_id and b.organization_id = input_org and b.name = 'GKN')
    or not exists (
      select 1 from public.profiles p where p.organization_id = input_org and p.role = 'superadmin' and p.is_active
        and p.id = q.created_by and p.id = j.created_by
    )
    or not exists (
      select 1 from public.profiles p where p.organization_id = input_org and p.role = 'superadmin' and p.is_active
        and p.id = version.approved_by
    ) then
    update public.catalog_brand_jobs set status = 'failed', error_message = 'GKN_SNAPSHOT_SCOPE_CHANGED',
      lease_expires_at = now(), updated_at = now()
    where id = j.id and organization_id = input_org;
    update public.catalog_gkn_snapshot_schedule set last_checked_at = now(), last_outcome = 'scope_changed'
    where organization_id = input_org and last_job_id = j.id;
    return jsonb_build_object('status','failed','processed',0,'changed',0,'held',0,'error','GKN_SNAPSHOT_SCOPE_CHANGED',
      'nextIndex',j.next_index,'total',j.total_items);
  end if;

  end_index := least(j.next_index + 20, j.total_items);
  for item in
    select * from public.catalog_brand_job_items
    where job_id = j.id and organization_id = input_org
      and item_index >= j.next_index and item_index < end_index
    order by item_index for update
  loop
    last_code := public.normalize_catalog_product_code(item.product_code);
    select * into fact from catalog_gkn_internal.snapshot_facts f
      where f.organization_id = input_org and f.snapshot_id = version.id and f.exact_code = last_code;
    if not found then raise exception 'GKN_SNAPSHOT_FACT_MISSING'; end if;
    select * into product from public.catalog_products p
      where p.organization_id = input_org and p.brand_id = q.brand_id
        and p.normalized_code = public.normalize_part_code(item.product_code)
        and public.normalize_catalog_product_code(p.product_code) = last_code
      for update;

    reason := null;
    patch := '{}'::jsonb;
    gtin_keys := catalog_gkn_internal.gtin_forms(fact.ean);
    if product.id is null then
      reason := 'CATALOG_PRODUCT_MISSING';
    elsif not exists (
      select 1 from public.supplier_price_release_rows r
      where r.release_id = current_release and r.normalized_code = last_code
        and public.normalize_catalog_product_code(r.product_code) = last_code
        and r.row_status = 'accepted' and r.buy_price > 0 and r.currency = 'EUR'
        and r.valid_from <= current_date and (r.valid_to is null or r.valid_to >= current_date)
    ) then
      reason := 'CURRENT_SUPPLIER_PRICE_MISSING';
    elsif fact.ean is not null and (
      (nullif(btrim(product.ean),'') is not null and not (product.normalized_ean = any(gtin_keys)))
      or exists (
        select 1 from public.catalog_products p where p.organization_id = input_org and p.brand_id = q.brand_id
          and p.id <> product.id and p.normalized_ean = any(gtin_keys)
      )
      or exists (
        select 1 from catalog_gkn_internal.snapshot_facts f where f.organization_id = input_org
          and f.snapshot_id = version.id and f.ean = any(gtin_keys) and f.exact_code <> last_code
      )
    ) then
      reason := 'GTIN_IDENTITY_CONFLICT';
    elsif catalog_gkn_internal.held_field_gap(fact.evidence,product) then
      reason := 'SOURCE_FACT_REVIEW_REQUIRED';
    else
      patch := jsonb_strip_nulls(jsonb_build_object(
        'description',case when nullif(btrim(product.description),'') is null then fact.description end,
        'ean',case when nullif(btrim(product.ean),'') is null then fact.ean end,
        'origin',case when nullif(btrim(product.origin),'') is null then fact.origin end,
        'hs_code',case when nullif(btrim(product.hs_code),'') is null then fact.hs_code end,
        'oem_no',case when nullif(btrim(product.oem_no),'') is null then fact.oem_no end
      ));
      if patch <> '{}'::jsonb then
        update public.catalog_products
        set description = coalesce(patch->>'description',description),
          ean = coalesce(patch->>'ean',ean), origin = coalesce(patch->>'origin',origin),
          hs_code = coalesce(patch->>'hs_code',hs_code), oem_no = coalesce(patch->>'oem_no',oem_no),
          updated_at = now()
        where id = product.id and organization_id = input_org and brand_id = q.brand_id;
        changed := changed + 1;
      end if;
    end if;
    if reason is not null then held := held + 1; end if;
    item_result := jsonb_strip_nulls(jsonb_build_object(
      'status',case when reason is not null then 'held' when patch = '{}'::jsonb then 'unchanged' else 'updated' end,
      'reason',reason,'catalog_product_id',product.id,'code',item.product_code,
      'source_code',fact.source_product_code,'source_name',version.source_name,'source_sha256',version.source_sha256,
      'snapshot_id',version.id,'price_release_id',current_release,'fields',patch,'evidence',fact.evidence
    ));
    insert into public.catalog_brand_item_applications(job_id,item_index,organization_id,catalog_product_id,result)
    values (j.id,item.item_index,input_org,product.id,item_result);
    perform public.checkpoint_catalog_brand_job(input_org,j.id,input_token,item.item_index,
      item_result,jsonb_build_object('status',item_result->>'status'),'completed',null,true,null);
    processed := processed + 1;
  end loop;
  if processed <> end_index - j.next_index then raise exception 'GKN_SNAPSHOT_ITEM_COUNT_INVALID'; end if;
  if end_index = j.total_items then
    update public.catalog_gkn_snapshot_schedule
    set cursor_code = last_code, last_checked_at = now(), last_outcome = 'completed', next_at = now()
    where organization_id = input_org and last_job_id = j.id;
  end if;
  return jsonb_build_object('status',case when end_index = j.total_items then 'completed' else 'running' end,
    'processed',processed,'changed',changed,'held',held,'nextIndex',end_index,'total',j.total_items);
end
$$;
revoke all on function public.run_catalog_gkn_approved_snapshot_batch(uuid,uuid,uuid) from public, anon, authenticated;
grant execute on function public.run_catalog_gkn_approved_snapshot_batch(uuid,uuid,uuid) to service_role;

notify pgrst, 'reload schema';
