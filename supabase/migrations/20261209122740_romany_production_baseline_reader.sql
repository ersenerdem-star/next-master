create table supplier_price_ingestion_internal.romany_baseline_reader_key (
  singleton boolean primary key default true check (singleton),
  secret_hash bytea not null check (octet_length(secret_hash) = 32)
);

alter table supplier_price_ingestion_internal.romany_baseline_reader_key enable row level security;
revoke all on supplier_price_ingestion_internal.romany_baseline_reader_key from public, anon, authenticated, service_role;

create function public.read_romany_comparison_snapshot(
  input_source text, input_version text default null, input_after_code text default ''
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
  target_supplier constant uuid := '61879f2b-b0a2-493e-b7c4-0aabba63752c';
  target_brand uuid;
  release uuid;
  publication uuid;
  pointer_exists boolean;
  revision text;
  source_kind text;
  total integer;
  response_rows jsonb;
  as_of date := (pg_catalog.statement_timestamp() at time zone 'Asia/Dubai')::date;
begin
  if supplied is null or supplied !~ '^[0-9a-f]{64}$' or not exists (
    select 1 from supplier_price_ingestion_internal.romany_baseline_reader_key k
    where k.singleton and k.secret_hash = pg_catalog.sha256(pg_catalog.convert_to(supplied, 'UTF8'))
  ) then
    raise exception using errcode = '42501', message = 'ROMANY_BASELINE_ACCESS_DENIED';
  end if;
  target_brand := case input_source
    when 'nissens' then 'c412b370-80da-4d94-ab93-696dd38d8f70'::uuid
    when 'vag' then 'ad11b51b-74f6-4d18-8782-889f76085a29'::uuid
    when 'mercedes' then '6eec8132-2dd9-4dc8-b0ce-4149edb2eefa'::uuid
  end;
  if target_brand is null or input_after_code is null or length(input_after_code) > 200 then
    raise exception using errcode = '22023', message = 'ROMANY_BASELINE_INVALID_INPUT';
  end if;

  select p.publication_id, p.release_id, r.accepted_rows
    into publication, release, total
  from public.supplier_current_price_pointers p
  join public.supplier_price_publications x on x.id = p.publication_id and x.status = 'published'
    and (x.organization_id, x.supplier_id, x.brand_id, x.release_id) = (p.organization_id, p.supplier_id, p.brand_id, p.release_id)
  join public.supplier_price_releases r on r.id = p.release_id and r.status = 'published'
    and (r.organization_id, r.supplier_id, r.brand_id) = (p.organization_id, p.supplier_id, p.brand_id)
  where (p.organization_id,p.supplier_id,p.brand_id) = (target_org,target_supplier,target_brand);
  if found then
    revision := 'p-' || publication::text;
    source_kind := 'published';
  else
    select exists (
      select 1 from public.supplier_current_price_pointers p
      where (p.organization_id,p.supplier_id,p.brand_id) = (target_org,target_supplier,target_brand)
    ) into pointer_exists;
    if pointer_exists then
      raise exception 'ROMANY_BASELINE_INCONSISTENT_POINTER';
    end if;
    revision := 'l-' || as_of::text || '-' || coalesce((
      select v.source_revision::text from public.supplier_price_source_global_version v where v.singleton
    ),'0') || '-' || coalesce((
      select v.source_revision::text from public.supplier_price_source_versions v
      where (v.organization_id,v.brand_id) = (target_org,target_brand)
    ),'0');
    source_kind := 'legacy';
  end if;

  if input_version is null then
    if source_kind = 'legacy' then
      select count(distinct p.normalized_code)::integer into total
      from public.supplier_prices p
      where (p.organization_id,p.supplier_id,p.brand_id) = (target_org,target_supplier,target_brand)
        and p.is_active and p.buy_price > 0 and p.currency = 'EUR'
        and p.valid_from <= as_of and (p.valid_to is null or p.valid_to >= as_of);
    end if;
    return pg_catalog.jsonb_build_object('version', revision, 'kind', source_kind, 'rowCount', total, 'date', as_of);
  end if;
  if input_version <> revision then
    raise exception 'ROMANY_BASELINE_CHANGED';
  end if;

  if source_kind = 'published' then
    select pg_catalog.jsonb_agg(pg_catalog.jsonb_build_array(q.key,q.product_code,q.cents) order by q.key collate "C")
      into response_rows
    from (
      select r.normalized_code key, r.product_code, round(r.buy_price * 100)::bigint cents
      from public.supplier_price_release_rows r
      where r.release_id = release and r.row_status = 'accepted' and r.buy_price > 0 and r.currency = 'EUR'
        and r.normalized_code collate "C" > input_after_code collate "C"
      order by r.normalized_code collate "C", r.id
      limit 16000
    ) q;
  else
    select pg_catalog.jsonb_agg(pg_catalog.jsonb_build_array(q.key,q.product_code,q.cents) order by q.key collate "C")
      into response_rows
    from (
      select distinct on (p.normalized_code collate "C")
        p.normalized_code key,p.product_code,round(p.buy_price * 100)::bigint cents
      from public.supplier_prices p
      where (p.organization_id,p.supplier_id,p.brand_id) = (target_org,target_supplier,target_brand)
        and p.is_active and p.buy_price > 0 and p.currency = 'EUR'
        and p.valid_from <= as_of and (p.valid_to is null or p.valid_to >= as_of)
        and p.normalized_code collate "C" > input_after_code collate "C"
      order by p.normalized_code collate "C",p.valid_from desc,p.updated_at desc,p.id
      limit 16000
    ) q;
  end if;
  return coalesce(response_rows, '[]'::jsonb);
end;
$$;

revoke all on function public.read_romany_comparison_snapshot(text,text,text) from public, anon, authenticated, service_role;
grant execute on function public.read_romany_comparison_snapshot(text,text,text) to anon;
