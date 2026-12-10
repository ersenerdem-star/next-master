-- Resolve the tenant's brand before the ordered catalog scan so PostgreSQL
-- can read the existing organization, brand and product-code index directly.
set local lock_timeout = '2s';
set local statement_timeout = '10s';

create or replace function public.next_catalog_zf_lifecycle_codes(input_org uuid,input_brand text,input_limit integer default 100)
returns jsonb language plpgsql security definer set search_path=public,pg_temp
set statement_timeout='8s' as $$
declare codes jsonb;
begin
 if coalesce(auth.role(),'')<>'service_role' then raise exception 'Service role required'; end if;
 if input_brand not in ('Sachs','Boge','Lemforder','TRW') or input_limit not between 1 and 100 then raise exception 'Invalid ZF lifecycle package'; end if;
 if not exists(select 1 from public.catalog_external_sources s where s.organization_id=input_org and s.source_key='zf_group_official_v2'
   and s.is_active and s.metadata->'allowed_brands' ? input_brand) then raise exception 'ZF source unavailable'; end if;
 with next_codes as (
  select p.product_code
  from public.catalog_products p
  where p.organization_id=input_org and p.brand_id=(
    select b.id from public.brands b where b.organization_id=input_org and b.name=input_brand
  )
    and p.product_code ~ '^[A-Za-z0-9][A-Za-z0-9 ./-]{1,59}$'
    and not exists (
      select 1 from public.catalog_zf_job_items i join public.catalog_zf_jobs j on j.id=i.job_id
      where i.organization_id=input_org and i.product_code=p.product_code
        and j.manifest->>'brand'=input_brand and j.manifest->>'scope'='lifecycle'
    )
  order by p.product_code limit input_limit
 ) select coalesce(jsonb_agg(product_code order by product_code),'[]'::jsonb) into codes from next_codes;
 return codes;
end $$;

notify pgrst, 'reload schema';
