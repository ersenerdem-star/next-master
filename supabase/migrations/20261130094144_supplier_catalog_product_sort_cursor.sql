-- The existing statement revision trigger joins old/new by UUID and cannot
-- observe an ID change. A single global epoch advances only on statements
-- that target the ID column, so routine enrichment avoids per-row overhead.
set local lock_timeout = '2s';
create schema if not exists catalog_comparison_private;
revoke all on schema catalog_comparison_private from public,anon,authenticated,service_role;
create table catalog_comparison_private.identity_uuid_versions (
  singleton boolean primary key default true check (singleton),
  revision bigint not null default 1
);
insert into catalog_comparison_private.identity_uuid_versions(singleton) values(true);
alter table catalog_comparison_private.identity_uuid_versions enable row level security;
revoke all on catalog_comparison_private.identity_uuid_versions from public,anon,authenticated,service_role;
create function catalog_comparison_private.touch_changed_uuid() returns trigger
language plpgsql security definer set search_path='' as $fn$
begin
  update catalog_comparison_private.identity_uuid_versions set revision=revision+1 where singleton;
  return null;
end;
$fn$;
revoke all on function catalog_comparison_private.touch_changed_uuid() from public,anon,authenticated,service_role;
create trigger catalog_comparison_uuid_revision after update of id on public.catalog_products
  for each statement execute function catalog_comparison_private.touch_changed_uuid();

-- Catalog product-code sorting reads only one index page, then enriches its
-- exact codes using the same rules as cloud_master_page_fast. It does not
-- modify catalog, prices, suppliers or commercial documents.
create or replace function public.report_catalog_product_sort_page(
  input_brand_id uuid, input_direction text default 'asc',
  input_after_code text default null, input_after_id uuid default null,
  input_expected_version text default null, input_page_size integer default 50,
  input_margin_a numeric default 0.1, input_margin_b numeric default 0.15
) returns jsonb language plpgsql stable security definer set search_path = '' as $fn$
declare
  v_org uuid := public.current_profile_org_id();
  v_brand text;
  v_version text;
  v_rows jsonb;
  v_has_more boolean;
begin
  if auth.uid() is null or v_org is null or
     not coalesce(public.is_superadmin() or public.profile_has_permission('reports.view'), false) then
    raise exception 'SUPPLIER_COMPARISON_ACCESS_DENIED' using errcode='42501';
  end if;
  if input_brand_id is null or coalesce(input_direction,'') not in ('asc','desc')
     or input_page_size is null or input_page_size not between 1 and 50
     or (input_after_code is null) <> (input_after_id is null)
     or length(coalesce(input_after_code,'')) > 256
     or length(coalesce(input_expected_version,'')) > 128
     or input_margin_a is null or input_margin_a not between -1 and 10
     or input_margin_b is null or input_margin_b not between -1 and 10 then
    raise exception 'SUPPLIER_COMPARISON_SORT_INPUT_INVALID' using errcode='22023';
  end if;
  select b.name into v_brand from public.brands b where b.id=input_brand_id and b.organization_id=v_org;
  if v_brand is null then raise exception 'SUPPLIER_COMPARISON_BRAND_INVALID' using errcode='22023'; end if;

  -- Existing statement-level revisions cover catalog insert/delete, identity,
  -- brand and truncation. Search is intentionally excluded by the API/UI:
  -- description/OEM changes do not advance that identity revision.
  v_version := pg_catalog.md5(pg_catalog.jsonb_build_array(
    'catalog-product-sort-v1', v_org, input_brand_id, input_direction,
    public.get_prepared_price_list_export_version(v_org,input_brand_id),
    (select pg_catalog.jsonb_agg(pg_catalog.jsonb_build_array(s.id,s.name,s.price_usage_enabled) order by s.id)
      from public.suppliers s where s.organization_id=v_org),
    (select revision from public.prepared_price_catalog_global_version where singleton),
    (select revision from public.prepared_price_catalog_versions where organization_id=v_org and brand_id=input_brand_id),
    (select revision from catalog_comparison_private.identity_uuid_versions where singleton),
    current_date
  )::text);
  if input_expected_version is not null and input_expected_version<>v_version then
    return jsonb_build_object('stale',true,'rows','[]'::jsonb);
  end if;

  with catalog_candidates as materialized (
    (select cp.* from public.catalog_products cp where input_direction='asc' and input_after_code is null
       and cp.organization_id=v_org and cp.brand_id=input_brand_id
       order by cp.product_code collate "C" asc,cp.id asc limit input_page_size+1)
    union all
    (select cp.* from public.catalog_products cp where input_direction='asc' and input_after_code is not null
       and cp.organization_id=v_org and cp.brand_id=input_brand_id
       and (cp.product_code collate "C",cp.id) > (input_after_code collate "C",input_after_id)
       order by cp.product_code collate "C" asc,cp.id asc limit input_page_size+1)
    union all
    (select cp.* from public.catalog_products cp where input_direction='desc' and input_after_code is null
       and cp.organization_id=v_org and cp.brand_id=input_brand_id
       order by cp.product_code collate "C" desc,cp.id desc limit input_page_size+1)
    union all
    (select cp.* from public.catalog_products cp where input_direction='desc' and input_after_code is not null
       and cp.organization_id=v_org and cp.brand_id=input_brand_id
       and (cp.product_code collate "C",cp.id) < (input_after_code collate "C",input_after_id)
       order by cp.product_code collate "C" desc,cp.id desc limit input_page_size+1)
  ), catalog_page as materialized (
    select * from catalog_candidates cp order by
      case when input_direction='asc' then cp.product_code end collate "C" asc,
      case when input_direction='asc' then cp.id end asc,
      case when input_direction='desc' then cp.product_code end collate "C" desc,
      case when input_direction='desc' then cp.id end desc limit input_page_size
  ), pointers as materialized (
    select ptr.* from public.supplier_current_price_pointers ptr where ptr.organization_id=v_org and ptr.brand_id=input_brand_id
  ), releases as materialized (
    select ptr.release_id,ptr.supplier_id from pointers ptr join public.supplier_price_publications pub
      on pub.id=ptr.publication_id and pub.release_id=ptr.release_id and pub.organization_id=ptr.organization_id
      and pub.supplier_id=ptr.supplier_id and pub.brand_id=ptr.brand_id and pub.status='published'
      and public.supplier_price_usage_enabled(pub.organization_id,pub.supplier_id)
  ), legacy as not materialized (
    select sp.*,public.normalize_catalog_product_code(sp.product_code) collate "C" exact_code
    from public.supplier_prices sp where sp.organization_id=v_org and sp.brand_id=input_brand_id and sp.is_active
      and exists(select 1 from public.suppliers u where u.organization_id=sp.organization_id and u.id=sp.supplier_id and u.price_usage_enabled)
      and sp.buy_price>0 and sp.currency='EUR' and sp.valid_from<=current_date and (sp.valid_to is null or sp.valid_to>=current_date)
      and public.normalize_catalog_product_code(sp.product_code) ~ '[A-Z0-9]'
      and not exists(select 1 from pointers ptr where ptr.supplier_id=sp.supplier_id)
      and not exists(select 1 from supplier_manual_price_internal.entries m where m.organization_id=sp.organization_id
        and m.supplier_id=sp.supplier_id and m.brand_id=sp.brand_id and m.exact_code=public.normalize_catalog_product_code(sp.product_code)
        and m.active and m.valid_from<=current_date)
  ), page_codes as materialized (
    select distinct public.normalize_catalog_product_code(cp.product_code) normalized_code from catalog_page cp
  ), published_best as materialized (
    select distinct on (r.normalized_code,rel.supplier_id)
      r.normalized_code,rel.supplier_id,r.product_code,r.description,r.oem_no,r.buy_price,r.valid_from,r.notes,r.id
    from page_codes pc cross join releases rel
    join public.supplier_price_release_rows r on r.release_id=rel.release_id and r.normalized_code=pc.normalized_code
    where r.row_status='accepted' and r.normalized_code=public.normalize_catalog_product_code(r.product_code)
      and r.buy_price>0 and r.currency='EUR' and r.valid_from<=current_date and (r.valid_to is null or r.valid_to>=current_date)
      and not exists(select 1 from supplier_manual_price_internal.entries m where m.organization_id=v_org and m.brand_id=input_brand_id
        and m.supplier_id=rel.supplier_id and m.exact_code=r.normalized_code and m.active and m.valid_from<=current_date)
    order by r.normalized_code,rel.supplier_id,r.buy_price,r.id
  ), legacy_best as materialized (
    select distinct on (l.exact_code,l.supplier_id) l.exact_code normalized_code,l.supplier_id,l.product_code,l.description,l.oem_no,
      l.buy_price,l.valid_from,l.notes,l.id from page_codes pc join legacy l on l.exact_code=pc.normalized_code
    order by l.exact_code,l.supplier_id,l.valid_from desc,l.id::text desc
  ), supplier_best as materialized (
    select pb.normalized_code,pb.supplier_id,pb.buy_price,pb.valid_from,pb.notes,pb.id published_order_id from published_best pb
    union all select lb.normalized_code,lb.supplier_id,lb.buy_price,lb.valid_from,lb.notes,null from legacy_best lb
    union all select m.exact_code,m.supplier_id,m.buy_price,m.valid_from,m.notes,null
    from supplier_manual_price_internal.entries m join page_codes pc on pc.normalized_code=m.exact_code
    join public.suppliers su on su.id=m.supplier_id and su.organization_id=m.organization_id and su.price_usage_enabled
    where m.organization_id=v_org and m.brand_id=input_brand_id and m.active and m.valid_from<=current_date
  ), offers as materialized (
    select sb.*,row_number() over(partition by sb.normalized_code order by sb.buy_price,sb.published_order_id asc nulls last,sb.valid_from desc,sb.supplier_id) rank,
      s.name supplier_name from supplier_best sb left join public.suppliers s on s.id=sb.supplier_id and s.organization_id=v_org
  ), summary as materialized (
    select o.normalized_code,max(o.supplier_name) filter(where rank=1) cheapest_supplier,
      max(o.buy_price) filter(where rank=1) cheapest_price,max(o.supplier_name) filter(where rank=2) second_supplier_name,
      max(o.buy_price) filter(where rank=2) second_price,max(o.valid_from) filter(where rank=1) price_date,
      max(o.notes) filter(where rank=1) notes,count(*)::bigint supplier_count,
      bool_or(nullif(btrim(coalesce(o.notes,'')),'') is not null) has_notes
    from offers o group by o.normalized_code
  )
  select coalesce(jsonb_agg(jsonb_build_object(
    'total_count',null,'product_id',cp.id,'product_code',cp.product_code,'brand',v_brand,
    'description',coalesce(cp.description,''),'oem_no',coalesce(cp.oem_no,''),'hs_code',cp.hs_code,
    'origin',cp.origin,'weight_kg',cp.weight_kg,'cheapest_supplier',coalesce(s.cheapest_supplier,''),
    'cheapest_price',s.cheapest_price,'second_supplier_name',coalesce(s.second_supplier_name,''),
    'second_price',s.second_price,'price_gap',s.second_price-s.cheapest_price,
    'price_gap_percent',case when s.cheapest_price>0 then round((s.second_price-s.cheapest_price)*100/s.cheapest_price,2) else null end,
    'price_date',s.price_date,'sales_a',round(s.cheapest_price*(1+input_margin_a),2),
    'sales_b',round(s.cheapest_price*(1+input_margin_b),2),'supplier_count',coalesce(s.supplier_count,0),
    'catalog_status','In Catalog','notes',s.notes,'has_notes',coalesce(s.has_notes,false)
  ) order by case when input_direction='asc' then cp.product_code end collate "C" asc,
    case when input_direction='asc' then cp.id end asc,
    case when input_direction='desc' then cp.product_code end collate "C" desc,
    case when input_direction='desc' then cp.id end desc),'[]'::jsonb),
    (select count(*) > input_page_size from catalog_candidates)
  into v_rows,v_has_more from catalog_page cp left join summary s on s.normalized_code=public.normalize_catalog_product_code(cp.product_code);
  return jsonb_build_object('source_version',v_version,'rows',v_rows,'has_more',v_has_more);
end;
$fn$;
revoke all on function public.report_catalog_product_sort_page(uuid,text,text,uuid,text,integer,numeric,numeric) from public,anon,authenticated,service_role;
grant execute on function public.report_catalog_product_sort_page(uuid,text,text,uuid,text,integer,numeric,numeric) to authenticated;
notify pgrst, 'reload schema';
