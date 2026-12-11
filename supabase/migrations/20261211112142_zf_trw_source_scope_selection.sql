-- ZF TRW and Motorservice TRW Engine Components are separate catalog sources.
-- Only hold an exact same-tenant Motorservice identity supported by its source
-- receipt. A matching ZF receipt on the TRW product keeps that product eligible.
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

 if input_brand='TRW' then
  with motorservice_codes as materialized (
   select engine.product_code
   from public.catalog_products engine
   where engine.organization_id=input_org and engine.brand_id=(
     select b.id from public.brands b where b.organization_id=input_org and b.name='TRW Engine Components'
   ) and exists (
    select 1 from public.catalog_product_source_records source
    where source.organization_id=input_org and source.catalog_product_id=engine.id
     and source.source_key in ('motorservice-official-catalog-pdf','motorservice-msicd')
     and source.source_product_id=engine.product_code
   )
  ), next_codes as (
   select p.product_code,coalesce(p.ean ~ '^332293[0-9]{7}$',false) as known_gtin_series
   from public.catalog_products p
   where p.organization_id=input_org and p.brand_id=(
     select b.id from public.brands b where b.organization_id=input_org and b.name='TRW'
   )
    and p.product_code ~ '^[A-Za-z0-9][A-Za-z0-9 ./-]{1,59}$'
    and (
     not exists (select 1 from motorservice_codes m where m.product_code=p.product_code)
     or exists (
      select 1 from public.catalog_product_source_records source
      where source.organization_id=input_org and source.catalog_product_id=p.id
       and source.source_key='zf_group_official_v2' and source.source_product_id=p.product_code
     )
    )
    and not exists (
     select 1 from public.catalog_zf_job_items i join public.catalog_zf_jobs j on j.id=i.job_id
     where i.organization_id=input_org and i.product_code=p.product_code
      and j.manifest->>'brand'='TRW' and j.manifest->>'scope'='lifecycle'
    )
   -- The catalog's verified TRW samples use this GTIN series. It is a priority
   -- signal only; the official reader still verifies the full brand and code.
   -- Other letter-leading codes precede numeric ones, which remain eligible.
   order by known_gtin_series desc,p.product_code ~ '^[0-9]',p.product_code limit input_limit
  )
  select coalesce(jsonb_agg(product_code order by known_gtin_series desc,product_code ~ '^[0-9]',product_code),'[]'::jsonb)
    into codes from next_codes;
  return codes;
 end if;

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
