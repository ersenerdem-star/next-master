-- Follow verified Wilmink catalog matches into the existing Spareto review worker.
set local lock_timeout = '2s';
set local statement_timeout = '10s';

create table public.catalog_victor_reinz_spareto_followup_pages (
  organization_id uuid not null references public.organizations(id),
  wilmink_job_id uuid not null,
  primary key (organization_id, wilmink_job_id),
  foreign key (wilmink_job_id, organization_id) references public.catalog_brand_jobs(id, organization_id)
);
create table public.catalog_victor_reinz_spareto_followups (
  organization_id uuid not null references public.organizations(id),
  product_code text not null check (product_code ~ '^[0-9]{2}-[0-9]{5}-[0-9]{2}$'),
  expected_ean text not null check (expected_ean ~ '^([0-9]{8}|[0-9]{12,14})$'),
  catalog_product_id uuid not null,
  wilmink_job_id uuid not null,
  identity_conflict boolean not null default false,
  next_at timestamptz not null default now(),
  last_job_id uuid,
  primary key (organization_id, product_code),
  foreign key (wilmink_job_id, organization_id) references public.catalog_brand_jobs(id, organization_id),
  foreign key (last_job_id, organization_id) references public.catalog_brand_jobs(id, organization_id)
);
create index catalog_victor_reinz_spareto_followups_due
  on public.catalog_victor_reinz_spareto_followups (organization_id, next_at, product_code)
  where not identity_conflict;
alter table public.catalog_victor_reinz_spareto_followup_pages enable row level security;
alter table public.catalog_victor_reinz_spareto_followups enable row level security;
revoke all on public.catalog_victor_reinz_spareto_followup_pages, public.catalog_victor_reinz_spareto_followups from public, anon, authenticated;
grant select, insert on public.catalog_victor_reinz_spareto_followup_pages to service_role;
grant select, insert, update on public.catalog_victor_reinz_spareto_followups to service_role;

create function public.admit_catalog_victor_reinz_spareto_followup()
returns uuid language plpgsql security invoker set search_path = ''
set lock_timeout = '250ms' set statement_timeout = '4s'
as $$
declare
  lane record;
  source_page record;
  products jsonb;
  admitted_job_id uuid;
begin
  if auth.role() is distinct from 'service_role' then raise exception 'VICTOR_REINZ_SERVICE_REQUIRED'; end if;
  if not pg_try_advisory_xact_lock(hashtextextended('victor-reinz-spareto-admission', 0)) then return null; end if;

  select q.organization_id, q.created_by, b.id as brand_id into lane
  from public.catalog_victor_reinz_spareto_schedule q
  join public.catalog_victor_reinz_spareto_sitemap_state index_state on index_state.organization_id=q.organization_id and index_state.enabled
  join public.catalog_wilmink_support_schedule scan on scan.organization_id=q.organization_id and scan.brand='Victor Reinz' and scan.enabled
  join public.profiles p on p.id=q.created_by and p.organization_id=q.organization_id and p.role='superadmin' and p.is_active
  join public.brands b on b.organization_id=q.organization_id and b.name='Victor Reinz'
  join public.catalog_external_sources spareto on spareto.organization_id=q.organization_id and spareto.source_key='spareto_victor_reinz_product_catalog'
  join public.catalog_external_sources wilmink on wilmink.organization_id=q.organization_id and wilmink.source_key='wilmink_victor_reinz_product_catalog'
  where q.enabled
    and not exists (select 1 from public.brands duplicate where duplicate.organization_id=q.organization_id and duplicate.name=b.name and duplicate.id<>b.id)
    and spareto.is_active and spareto.base_url='https://spareto.com/products?utf8=%E2%9C%93&sort_by=&brand%5B%5D=VICTOR%20REINZ'
    and spareto.license_posture in ('allowed','internal_review_required') and spareto.robots_posture='allowed'
    and spareto.credential_boundary='none' and spareto.rate_limit_posture='bounded'
    and spareto.metadata->'allowed_brands'='["Victor Reinz"]'::jsonb
    and spareto.metadata @> '{"brand_engine_read_allowed":true,"brand_engine_enrichment_allowed":false,"automatic_apply":false,"exact_product_review_only":true,"automated_read_only_approved":true,"internal_observation_allowed":true,"public_republication":false,"victor_reinz_wilmink_bridge_approved":true}'::jsonb
    and wilmink.is_active and wilmink.base_url='https://www.wilminkengineparts.com/en/brands/victor-reinz'
    and wilmink.license_posture in ('allowed','internal_review_required') and wilmink.robots_posture='allowed'
    and wilmink.credential_boundary='none' and wilmink.rate_limit_posture='bounded'
    and wilmink.metadata->'allowed_brands'='["Victor Reinz"]'::jsonb
    and wilmink.metadata @> '{"brand_engine_read_allowed":true,"brand_engine_enrichment_allowed":false,"automatic_apply":false,"automated_read_only_approved":true,"internal_observation_allowed":true,"public_republication":false,"victor_reinz_discovery_approved":true}'::jsonb
  order by q.organization_id limit 1 for update of q skip locked;
  if not found then return null; end if;

  -- Consume completed pages in order. This stays outside the Wilmink worker's
  -- transaction, so index lag or a Spareto problem cannot stop discovery.
  select j.id, i.observation->'products' as products into source_page
  from public.catalog_brand_jobs j
  join public.catalog_brand_job_items i on i.job_id=j.id and i.organization_id=j.organization_id and i.item_index=0 and i.state='reviewed'
  where j.organization_id=lane.organization_id and j.status='reviewed' and j.mode='stage'
    and j.total_items=1 and j.next_index=1
    and j.manifest @> '{"brand":"Victor Reinz","source_key":"wilmink_victor_reinz_product_catalog","adapter":"wilmink-support-discovery.v1","wilmink_recurring":true}'::jsonb
    and j.manifest->>'page_url' ~ '^https://www[.]wilminkengineparts[.]com/en/brands/victor-reinz([?]page=[1-9][0-9]{0,3})?$'
    and not exists (select 1 from public.catalog_victor_reinz_spareto_followup_pages seen where seen.organization_id=j.organization_id and seen.wilmink_job_id=j.id)
  order by j.created_at,j.id limit 1;
  if found then
    with candidates as (
      select v->>'code' as product_code, v->'sourceFields'->>'ean' as expected_ean, c.id as catalog_product_id
      from jsonb_array_elements(case when jsonb_typeof(source_page.products)='array' then source_page.products else '[]'::jsonb end) v
      join public.catalog_products c on c.id=case when v->'before'->>'id' ~ '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$' then (v->'before'->>'id')::uuid end
        and c.organization_id=lane.organization_id and c.brand_id=lane.brand_id
        and upper(regexp_replace(c.product_code,'[[:space:]]','','g'))=v->>'code'
        and (nullif(trim(c.ean),'') is null or trim(c.ean)=v->'sourceFields'->>'ean')
      where v @> '{"brand":"Victor Reinz","sourceKey":"wilmink_victor_reinz_product_catalog","authority":"distributor","exactIdentity":true}'::jsonb
        and v->>'unavailable' is null and not coalesce((v->'issues') @> '[{"code":"EAN_IDENTITY_CONFLICT"}]'::jsonb,false)
        and v->>'fingerprint' ~ '^[0-9a-f]{64}$'
        and v->>'sourceUrl' ~ '^https://www[.]wilminkengineparts[.]com/en/[a-z0-9-]+/wg[0-9]+$'
        and v->>'code' ~ '^[0-9]{2}-[0-9]{5}-[0-9]{2}$'
        and v->'sourceFields'->>'ean' ~ '^([0-9]{8}|[0-9]{12,14})$'
    ), unique_candidates as (
      select product_code, min(expected_ean) as expected_ean, min(catalog_product_id::text)::uuid as catalog_product_id
      from candidates group by product_code having count(distinct expected_ean)=1 and count(distinct catalog_product_id)=1
    )
    insert into public.catalog_victor_reinz_spareto_followups as followup
      (organization_id,product_code,expected_ean,catalog_product_id,wilmink_job_id)
    select lane.organization_id,product_code,expected_ean,catalog_product_id,source_page.id from unique_candidates
    on conflict (organization_id,product_code) do update set identity_conflict=true
    where not followup.identity_conflict and (followup.expected_ean<>excluded.expected_ean or followup.catalog_product_id<>excluded.catalog_product_id);

    insert into public.catalog_victor_reinz_spareto_followup_pages values (lane.organization_id,source_page.id)
    on conflict do nothing;
  end if;

  if exists (select 1 from public.catalog_brand_jobs active where active.organization_id=lane.organization_id
     and active.manifest->>'source_key'='spareto_victor_reinz_product_catalog' and active.status in ('queued','running','paused'))
  then return null; end if;

  select jsonb_agg(jsonb_build_object('code',item.product_code,'sourceUrl',item.source_url,
     'expectedEan',item.expected_ean,'wilminkJobId',item.wilmink_job_id,'catalogProductId',item.catalog_product_id)
     order by item.next_at,item.product_code) into products
  from (
    select followup.*,link.source_url
    from public.catalog_victor_reinz_spareto_followups followup
    cross join lateral (
      select min(idx.source_url) as source_url from public.catalog_victor_reinz_spareto_sitemap_links idx
      where idx.organization_id=followup.organization_id and idx.product_code=followup.product_code
        and idx.verified_at>=now()-interval '21 days'
      having count(distinct idx.source_url)=1
    ) link
    where followup.organization_id=lane.organization_id and not followup.identity_conflict and followup.next_at<=now()
    order by followup.next_at,followup.product_code limit 12 for update of followup skip locked
  ) item;
  if products is null then return null; end if;

  insert into public.catalog_brand_jobs (organization_id,created_by,idempotency_key,manifest,total_items)
  values (lane.organization_id,lane.created_by,gen_random_uuid(),jsonb_build_object(
    'adapter','victor-reinz-spareto-exact-review.v1','brand','Victor Reinz','source_key','spareto_victor_reinz_product_catalog',
    'wilmink_spareto_followup',true,'products',products),jsonb_array_length(products)) returning id into admitted_job_id;
  insert into public.catalog_brand_job_items (job_id,organization_id,item_index,product_code)
  select admitted_job_id,lane.organization_id,(v.ordinality-1)::integer,v.value->>'code'
  from jsonb_array_elements(products) with ordinality v(value,ordinality);
  update public.catalog_victor_reinz_spareto_followups f set last_job_id=admitted_job_id,next_at=now()+interval '30 days'
  where f.organization_id=lane.organization_id and f.product_code in (select v->>'code' from jsonb_array_elements(products) v);
  return admitted_job_id;
end
$$;
revoke all on function public.admit_catalog_victor_reinz_spareto_followup() from public, anon, authenticated;
grant execute on function public.admit_catalog_victor_reinz_spareto_followup() to service_role;

-- Manual and Wilmink-derived batches must not be admitted concurrently.
do $migration$
declare
  original text := pg_get_functiondef('public.admit_catalog_victor_reinz_spareto_review()'::regprocedure);
  anchor text := '  select q.* into schedule_row';
begin
  if position(anchor in original)=0 then raise exception 'VICTOR_REINZ_SPARETO_ADMISSION_BASELINE_MISMATCH'; end if;
  execute replace(original,anchor,$replacement$  if not pg_try_advisory_xact_lock(hashtextextended('victor-reinz-spareto-admission', 0)) then return null; end if;
  select q.* into schedule_row$replacement$);
end
$migration$;
create function public.get_catalog_victor_reinz_spareto_followup_status(input_org uuid)
returns jsonb language plpgsql stable security invoker set search_path = '' set statement_timeout = '4s'
as $$
declare result jsonb;
begin
  if auth.role() is distinct from 'service_role' then raise exception 'VICTOR_REINZ_SERVICE_REQUIRED'; end if;
  select jsonb_build_object('enabled', s.enabled, 'indexedShards', s.completed_shards, 'totalShards', s.total_shards,
    'indexError',s.last_error, 'nextAt',case when s.blocked_at is null then s.next_at end,
    'tracked',counts.tracked, 'queued',counts.admitted, 'identityConflicts',counts.conflicts) into result
  from public.catalog_victor_reinz_spareto_sitemap_state s
  cross join lateral (
    select count(*) as tracked, count(*) filter (where f.last_job_id is not null) as admitted,
      count(*) filter (where f.identity_conflict) as conflicts
    from public.catalog_victor_reinz_spareto_followups f where f.organization_id=s.organization_id
  ) counts where s.organization_id=input_org;
  return result;
end
$$;
revoke all on function public.get_catalog_victor_reinz_spareto_followup_status(uuid) from public, anon, authenticated;
grant execute on function public.get_catalog_victor_reinz_spareto_followup_status(uuid) to service_role;

notify pgrst, 'reload schema';
