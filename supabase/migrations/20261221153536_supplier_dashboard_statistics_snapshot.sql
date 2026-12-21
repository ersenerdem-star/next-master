-- Count effective prices once per source version, outside dashboard requests.
create table supplier_price_validation_internal.dashboard_price_statistics (
  organization_id uuid primary key,
  source_signature text not null,
  statistics jsonb not null
);
alter table supplier_price_validation_internal.dashboard_price_statistics enable row level security;
revoke all on supplier_price_validation_internal.dashboard_price_statistics from public, anon, authenticated, service_role;

create function supplier_price_validation_internal.dashboard_price_statistics_source(input_organization_id uuid)
returns text
language sql stable
set search_path = ''
as $$
  select md5(jsonb_build_array(
    current_date,
    (select source_revision from public.supplier_price_source_global_version where singleton),
    (select jsonb_agg(jsonb_build_array(v.brand_id,v.source_revision) order by v.brand_id)
       from public.supplier_price_source_versions v where v.organization_id=input_organization_id),
    (select jsonb_agg(b.id order by b.id) from public.brands b where b.organization_id=input_organization_id),
    (select jsonb_agg(jsonb_build_array(p.supplier_id,p.brand_id,p.release_id,p.publication_id,pub.status)
       order by p.supplier_id,p.brand_id)
       from public.supplier_current_price_pointers p
       left join public.supplier_price_publications pub on pub.id=p.publication_id
         and pub.release_id=p.release_id and pub.organization_id=p.organization_id
         and pub.supplier_id=p.supplier_id and pub.brand_id=p.brand_id
       where p.organization_id=input_organization_id)
  )::text)
$$;

create function supplier_price_validation_internal.compute_dashboard_price_statistics(input_organization_id uuid)
returns jsonb
language sql stable
set search_path = ''
as $$
with pointers as materialized (
  select ptr.* from public.supplier_current_price_pointers ptr where ptr.organization_id=input_organization_id
 ), current_releases as materialized (
  select ptr.release_id,ptr.brand_id from pointers ptr
  join public.supplier_price_publications pub on pub.id=ptr.publication_id and pub.release_id=ptr.release_id
   and pub.organization_id=ptr.organization_id and pub.supplier_id=ptr.supplier_id and pub.brand_id=ptr.brand_id and pub.status='published'
 ), current_parts as (
  select p.brand_id,rr.normalized_code collate "C" as code
  from current_releases p join public.supplier_price_release_rows rr on rr.release_id=p.release_id
  join public.brands b on b.id=p.brand_id and b.organization_id=input_organization_id
  where rr.row_status='accepted' and rr.buy_price>0 and rr.currency='EUR'
   and rr.valid_from<=current_date and (rr.valid_to is null or rr.valid_to>=current_date)
   and rr.normalized_code=upper(pg_catalog.regexp_replace(rr.product_code,'[[:space:]]+','','g'))
   and rr.normalized_code<>''
  union
  select sp.brand_id,upper(pg_catalog.regexp_replace(pg_catalog.btrim(sp.product_code),'[[:space:]]+','','g')) collate "C" as code
  from public.supplier_prices sp join public.brands b on b.id=sp.brand_id and b.organization_id=input_organization_id
  where sp.organization_id=input_organization_id and sp.is_active and sp.buy_price>0 and sp.currency='EUR'
   and sp.valid_from<=current_date and (sp.valid_to is null or sp.valid_to>=current_date)
   and pg_catalog.btrim(sp.product_code)<>''
   and not exists(select 1 from pointers ptr where ptr.supplier_id=sp.supplier_id and ptr.brand_id=sp.brand_id)
 )
 select jsonb_build_object(
  'totalBrands',(select count(*) from public.brands b where b.organization_id=input_organization_id),
  'pricedBrands',count(*),'pricedParts',coalesce(sum(part_count),0),'asOf',statement_timestamp()
 ) from (select brand_id,count(*) part_count from current_parts group by brand_id) brand_counts;
$$;

create function supplier_price_validation_internal.refresh_dashboard_price_statistics()
returns integer
language plpgsql
set search_path = ''
as $$
declare
  next_organization uuid;
begin
  if not pg_catalog.pg_try_advisory_xact_lock(
    pg_catalog.hashtextextended('supplier-dashboard-price-statistics', 0)
  ) then return 0; end if;

  select o.organization_id into next_organization
  from (select distinct p.organization_id from public.supplier_current_price_pointers p
        union
        select s.organization_id from supplier_price_validation_internal.dashboard_price_statistics s) o
  left join supplier_price_validation_internal.dashboard_price_statistics s using (organization_id)
  where s.source_signature is distinct from
    supplier_price_validation_internal.dashboard_price_statistics_source(o.organization_id)
  order by s.statistics->>'asOf' nulls first, o.organization_id
  limit 1;
  if not found then return 0; end if;

  -- Both functions read the same statement snapshot, including the effective
  -- date and the publication pointers. A concurrent update is picked up later.
  insert into supplier_price_validation_internal.dashboard_price_statistics as stored
    (organization_id, source_signature, statistics)
  values (next_organization,
    supplier_price_validation_internal.dashboard_price_statistics_source(next_organization),
    supplier_price_validation_internal.compute_dashboard_price_statistics(next_organization))
  on conflict (organization_id) do update
    set source_signature=excluded.source_signature, statistics=excluded.statistics;
  return 1;
end
$$;

revoke all on function supplier_price_validation_internal.dashboard_price_statistics_source(uuid)
  from public, anon, authenticated, service_role;
revoke all on function supplier_price_validation_internal.compute_dashboard_price_statistics(uuid)
  from public, anon, authenticated, service_role;
revoke all on function supplier_price_validation_internal.refresh_dashboard_price_statistics()
  from public, anon, authenticated, service_role;

create or replace function public.get_supplier_current_price_statistics()
returns jsonb
language plpgsql stable security definer
set search_path = ''
set statement_timeout = '30s'
as $$
declare
  v_org uuid;
  v_result jsonb;
begin
  if auth.uid() is null then raise exception 'Authentication required' using errcode='42501'; end if;
  v_org:=public.current_profile_org_id();
  if v_org is null or not coalesce(public.profile_has_permission('supplier_prices.manage'),false) then
    raise exception 'Supplier price access required' using errcode='42501';
  end if;
  select s.statistics into v_result
  from supplier_price_validation_internal.dashboard_price_statistics s where s.organization_id=v_org;
  if found then return v_result; end if;
  return supplier_price_validation_internal.compute_dashboard_price_statistics(v_org);
end
$$;

-- Hosted projects preload pg_cron. Local test databases can invoke the refresh
-- directly when the extension is not present.
do $schedule$
begin
  if exists (select 1 from pg_extension where extname='pg_cron') then
    perform cron.schedule('supplier-dashboard-price-statistics', '*/5 * * * *', $job$
      set statement_timeout='8min';
      set lock_timeout='4s';
      set work_mem='16MB';
      set hash_mem_multiplier=1;
      set jit=off;
      set max_parallel_workers_per_gather=0;
      select supplier_price_validation_internal.refresh_dashboard_price_statistics();
    $job$);
  end if;
end
$schedule$;
