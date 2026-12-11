-- Read access is limited to the configured Leyo scopes and manual
-- price codes needed for staging comparisons. Reuse the existing
-- comparison capability without exposing any additional table privileges.
create or replace function public.read_leyo_comparison_snapshot(
  input_source text, input_version text default null, input_after_code text default '', input_manual boolean default false
)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  supplied text := coalesce(nullif(pg_catalog.current_setting('request.headers', true), ''), '{}')::jsonb ->> 'x-romany-baseline-key';
  target_org constant uuid := '1e4c5e99-e387-41aa-a6d3-cbe74558f766';
  target_supplier constant uuid := '0df46e18-05e9-4425-b7c8-800ab7369b0a';
  target_brand uuid;
  first_brand text;
  source_date date;
  source_sha256 text;
  release uuid;
  publication uuid;
  total integer;
  revision text;
  response_rows jsonb;
  as_of date := (pg_catalog.statement_timestamp() at time zone 'Asia/Dubai')::date;
begin
  if supplied is null or supplied !~ '^[0-9a-f]{64}$' or not exists (
    select 1 from supplier_price_ingestion_internal.romany_baseline_reader_key k
    where k.singleton and k.secret_hash = pg_catalog.sha256(pg_catalog.convert_to(supplied, 'UTF8'))
  ) then
    raise exception using errcode = '42501', message = 'LEYO_BASELINE_ACCESS_DENIED';
  end if;
  target_brand := case input_source
    when 'daf' then '0f635d98-a96e-4145-a8c8-3dcd3b9a3665'::uuid
    when 'iveco' then '4fc24bfd-17f8-4eea-b945-a79e9e97f55b'::uuid
    when 'man-truck' then '6590f62e-6d38-43b3-8769-b2a0dcbde3c7'::uuid
    when 'scania' then '37589403-7cb0-40c8-8acc-5a0fdbecb5c8'::uuid
    when 'volvo-truck' then '8c29da00-4a94-49d5-9c82-42eb08a7c099'::uuid
  end;
  first_brand := case input_source
    when 'bmw' then 'BMW'
    when 'ford' then 'Ford'
    when 'isuzu' then 'Isuzu'
    when 'mercedes-benz' then 'Mercedes-Benz'
    when 'aston-martin' then 'Aston Martin'
    when 'bentley' then 'Bentley'
    when 'byd' then 'BYD'
    when 'daihatsu' then 'Daihatsu'
    when 'fca' then 'FCA'
    when 'ferrari' then 'Ferrari'
    when 'honda' then 'Honda'
    when 'hyundai-kia' then 'Hyundai&Kia'
    when 'jaguar' then 'Jaguar'
    when 'lamborghini' then 'Lamborghini'
    when 'land-rover' then 'Land Rover'
    when 'ligier' then 'Ligier'
    when 'lynk-co' then 'Lynk & Co'
    when 'maserati' then 'Maserati'
    when 'maxus' then 'Maxus'
    when 'mazda' then 'Mazda'
    when 'mg' then 'MG'
    when 'mitsubishi' then 'Mitsubishi'
    when 'nissan' then 'Nissan'
    when 'opel' then 'Opel'
    when 'ora' then 'Ora'
    when 'psa' then 'PSA'
    when 'renault-truck' then 'Renault Truck'
    when 'renault' then 'Renault'
    when 'seres' then 'Seres'
    when 'ssangyong' then 'SsangYong'
    when 'subaru' then 'Subaru'
    when 'suzuki' then 'Suzuki'
    when 'toyota' then 'Toyota'
    when 'vag' then 'VAG'
    when 'volvo' then 'Volvo'
    when 'xpeng' then 'Xpeng'
  end;
  if first_brand is not null then
    select b.id into target_brand
    from public.brands b
    where b.organization_id=target_org and lower(b.name)=lower(first_brand);
  end if;
  if (target_brand is null and first_brand is null) or input_after_code is null or length(input_after_code) > 200 or input_manual is null then
    raise exception using errcode = '22023', message = 'LEYO_BASELINE_INVALID_INPUT';
  end if;
  select p.publication_id, p.release_id, r.accepted_rows, r.source_date, r.source_file_sha256
    into publication, release, total, source_date, source_sha256
  from public.supplier_current_price_pointers p
  join public.supplier_price_publications x
    on x.id=p.publication_id and x.status='published'
    and (x.organization_id,x.supplier_id,x.brand_id,x.release_id)=(p.organization_id,p.supplier_id,p.brand_id,p.release_id)
  join public.supplier_price_releases r
    on r.id=p.release_id and r.status='published'
    and (r.organization_id,r.supplier_id,r.brand_id)=(p.organization_id,p.supplier_id,p.brand_id)
  where (p.organization_id,p.supplier_id,p.brand_id)=(target_org,target_supplier,target_brand);
  if publication is null and (first_brand is null or exists (
    select 1 from public.supplier_prices pr
    where (pr.organization_id,pr.supplier_id,pr.brand_id)=(target_org,target_supplier,target_brand)
      and pr.is_active and pr.valid_from <= as_of and (pr.valid_to is null or pr.valid_to >= as_of)
  )) then
    raise exception 'LEYO_BASELINE_NO_CURRENT_PUBLICATION';
  end if;

  revision := case when publication is null then 'first-' || input_source else 'p-' || publication::text end;
  if input_version is null then
    if input_manual then raise exception 'LEYO_BASELINE_VERSION_REQUIRED'; end if;
    return pg_catalog.jsonb_build_object('version',revision,'kind',case when publication is null then 'first' else 'published' end,'rowCount',coalesce(total,0),'date',as_of,'sourceDate',source_date,'sourceSha256',source_sha256);
  end if;
  if input_version <> revision then raise exception 'LEYO_BASELINE_CHANGED'; end if;

  if input_manual then
    select pg_catalog.jsonb_agg(p.code order by p.code collate "C") into response_rows
    from (
      select pr.normalized_code collate "C" as code
      from public.supplier_prices pr
      where (pr.organization_id,pr.supplier_id,pr.brand_id)=(target_org,target_supplier,target_brand)
        and pr.is_active and pr.valid_from <= as_of and (pr.valid_to is null or pr.valid_to >= as_of)
        and pr.normalized_code collate "C" > input_after_code collate "C"
      union
      select i.normalized_code collate "C" as code
      from public.customer_price_list_items i
      join public.customer_price_lists l on l.id=i.price_list_id and l.organization_id=i.organization_id
      where (i.organization_id,i.brand_id)=(target_org,target_brand) and l.is_active and l.is_manual
        and i.normalized_code collate "C" > input_after_code collate "C"
      order by code limit 10000
    ) p;
  else
    select pg_catalog.jsonb_agg(pg_catalog.jsonb_build_array(p.key,p.product_code,p.cents) order by p.key collate "C")
      into response_rows
    from (
      select r.normalized_code as key,r.product_code,round(r.buy_price*100)::bigint as cents
      from public.supplier_price_release_rows r
      where r.release_id=release and r.row_status='accepted' and r.currency='EUR' and r.buy_price>0
        and r.normalized_code collate "C">input_after_code collate "C"
      order by r.normalized_code collate "C",r.id limit 10000
    ) p;
  end if;
  return coalesce(response_rows,'[]'::jsonb);
end;
$$;

revoke all on function public.read_leyo_comparison_snapshot(text,text,text,boolean) from public, anon, authenticated, service_role;
grant execute on function public.read_leyo_comparison_snapshot(text,text,text,boolean) to anon;
