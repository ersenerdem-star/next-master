create function public.complete_victor_reinz_existing_catalog(input_org uuid, input_rows jsonb)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, public, pg_temp
as $$
declare
  source_type constant text := 'victor_reinz_existing_completion_v1';
  source_pattern constant text := '^https://(www[.]victorreinz[.]com|victorreinz[.]us|www[.]danaaftermarket[.]com|dana[.]com[.]br|spicer[.]com[.]ec|files[.]porsche[.]com)/[^[:space:]]+$';
  permitted constant text[] := array['description','oem_no','ean','vehicle','vehicle_model','weight_kg','origin','hs_code','image_url','dimensions','replacement_code','lifecycle_status'];
  resolved_brand uuid;
  candidate record;
  item record;
  observed record;
  current_value jsonb;
  new_value jsonb;
  replacement text;
  manufacturer_url text;
  source_record uuid;
  evidence_reference text;
  replacement_count integer := 0;
  accepted jsonb;
  provenance jsonb;
  updates jsonb := '[]';
  results jsonb := '[]';
  result jsonb;
  skipped integer := 0;
  input_count integer;
begin
  if coalesce(auth.role(), '') <> 'service_role' then
    raise exception 'Victor Reinz catalogue completion requires service role';
  end if;
  if jsonb_typeof(input_rows) is distinct from 'array' then
    raise exception 'Expected an array of existing Victor Reinz cards';
  end if;
  input_count := jsonb_array_length(input_rows);
  if input_count not between 1 and 120 then
    raise exception 'Expected between 1 and 120 verified cards';
  end if;

  select id into strict resolved_brand from public.brands
  where organization_id = input_org and name = 'Victor Reinz';
  if (select count(distinct entry->>'product_id') from jsonb_array_elements(input_rows) entry) <> input_count then
    raise exception 'Expected unique existing product IDs';
  end if;

  -- A fixed lock order keeps resumed or overlapping runs consistent.
  for candidate in
    select entry from jsonb_array_elements(input_rows) entry order by (entry->>'product_id')::uuid
  loop
    if jsonb_typeof(candidate.entry->'fields') is distinct from 'object'
      or jsonb_typeof(candidate.entry->'evidence') is distinct from 'object'
      or candidate.entry->'fields' = '{}'::jsonb then
      raise exception 'Expected fields and corresponding manufacturer evidence';
    end if;
    select p.* into item from public.catalog_products p
    where p.organization_id = input_org and p.brand_id = resolved_brand
      and p.id = (candidate.entry->>'product_id')::uuid
      and p.product_code = candidate.entry->>'product_code'
    for update;
    if not found then
      raise exception 'Product does not exist under the exact Victor Reinz identity';
    end if;

    accepted := '{}';
    provenance := '{}';
    for observed in
      select key as field, value,
        case jsonb_typeof(candidate.entry->'evidence'->key)
          when 'string' then jsonb_build_array(candidate.entry->'evidence'->key)
          when 'array' then candidate.entry->'evidence'->key
          else '[]'::jsonb
        end as source_urls
      from jsonb_each(candidate.entry->'fields')
    loop
      if not (observed.field = any(permitted))
        or jsonb_array_length(observed.source_urls) not between 1 and 24
        or exists (
          select from jsonb_array_elements_text(observed.source_urls) url
          where url is null or url !~ source_pattern or length(url) > 280
        ) then
        raise exception 'Invalid Victor Reinz field or manufacturer source: %', observed.field;
      end if;
      if observed.field = 'dimensions' then
        if jsonb_typeof(observed.value) <> 'object' or observed.value = '{}'::jsonb then
          raise exception 'Verified dimensions must be a non-empty object';
        end if;
      elsif jsonb_typeof(observed.value) not in ('string', 'number')
        or nullif(btrim(observed.value #>> '{}'), '') is null then
        raise exception 'Verified attribute must have a non-empty value: %', observed.field;
      end if;

      select string_agg(url, ' | ' order by url), min(url)
      into evidence_reference, manufacturer_url from jsonb_array_elements_text(observed.source_urls) url;
      if observed.field = 'replacement_code' then
        replacement := observed.value #>> '{}';
        if replacement !~ '^[0-9]{2}-[0-9]{5}-[0-9]{2}$' or replacement = item.product_code
          or exists (
            select from public.catalog_product_relations r
            where r.organization_id = input_org and r.catalog_product_id = item.id
              and r.relation_type in ('replacement','replaced_by')
          )
          or not exists (
            select from public.catalog_products p where p.organization_id = input_org and p.brand_id = resolved_brand
              and p.product_code = replacement
          ) then
          skipped := skipped + 1;
          continue;
        end if;
        insert into public.catalog_product_source_records (
          organization_id,catalog_product_id,source_key,source_url,source_product_id,source_product_type,payload_fingerprint
        ) values (
          input_org,item.id,source_type,manufacturer_url,item.product_code,'manufacturer_replacement',
          encode(sha256(convert_to(manufacturer_url || ':' || item.product_code, 'UTF8')), 'hex')
        ) on conflict (organization_id,catalog_product_id,source_key,payload_fingerprint) do nothing;
        select s.id into strict source_record from public.catalog_product_source_records s
        where s.organization_id = input_org and s.catalog_product_id = item.id and s.source_key = source_type
          and s.payload_fingerprint = encode(sha256(convert_to(manufacturer_url || ':' || item.product_code, 'UTF8')), 'hex');
        insert into public.catalog_product_relations(
          organization_id,catalog_product_id,relation_type,related_brand,related_product_code,source_record_id,relation_fingerprint
        ) values (
          input_org,item.id,'replaced_by','Victor Reinz',replacement,source_record,
          encode(sha256(convert_to('replaced_by:Victor Reinz:' || replacement, 'UTF8')), 'hex')
        );
        insert into catalog_enrichment_internal.evidence(
          organization_id,brand_id,product_id,product_code,field_name,outcome,
          observed_value,applied_value,source_type,source_reference,receipt_key
        ) values (
          input_org,resolved_brand,item.id,item.product_code,observed.field,'applied',
          observed.value,observed.value,source_type,evidence_reference,
          source_type || ':' || item.id || ':replacement_code:' || replacement
        ) on conflict (receipt_key) do nothing;
        replacement_count := replacement_count + 1;
        continue;
      end if;
      if observed.field = 'lifecycle_status' and observed.value <> '"discontinued"'::jsonb then
        raise exception 'Only explicitly discontinued products can enter this completion lane';
      end if;

      current_value := to_jsonb(item)->observed.field;
      if observed.field <> 'dimensions' and (
        nullif(btrim(current_value #>> '{}'), '') is not null
        or (observed.field = 'description' and nullif(btrim(item.description_tr), '') is not null)
      ) then
        skipped := skipped + 1;
        continue;
      end if;
      if observed.field = 'ean' and exists (
        select 1 from public.catalog_products p where p.organization_id = input_org and p.id <> item.id
          and p.normalized_ean = public.normalize_part_code(observed.value #>> '{}')
      ) then
        skipped := skipped + 1;
        continue;
      end if;
      if observed.field = 'weight_kg' then
        if (observed.value #>> '{}') !~ '^[0-9]+([.][0-9]+)?$' or (observed.value #>> '{}')::numeric <= 0 then
          raise exception 'Verified weight must be positive';
        end if;
      end if;
      if observed.field = 'origin' and (observed.value #>> '{}') !~ '^[A-Z]{2,3}$' then
        raise exception 'Expected a country-of-origin code';
      end if;
      if observed.field = 'hs_code' and (observed.value #>> '{}') !~ '^[0-9]{6,12}$' then
        raise exception 'Expected a verified numerical tariff code';
      end if;

      accepted := accepted || jsonb_build_object(observed.field, observed.value);
      provenance := provenance || jsonb_build_object(observed.field, evidence_reference);
    end loop;
    if accepted = '{}'::jsonb then continue; end if;
    updates := updates || jsonb_build_array(jsonb_build_object(
      'organization_id', input_org, 'brand_id', resolved_brand, 'product_code', item.product_code,
      'source_reference', provenance->>'dimensions'
    ) || accepted);
    results := results || jsonb_build_array(jsonb_build_object(
      'product_id', item.id, 'product_code', item.product_code,
      'fields', accepted, 'evidence', provenance, 'before', to_jsonb(item)
    ));
  end loop;

  if updates <> '[]'::jsonb then
    result := public.apply_catalog_provider_enrichment_protocol(updates, source_type, 'Verified Victor Reinz manufacturer published evidence');
    for candidate in select entry from jsonb_array_elements(results) entry loop
      select p.* into strict item from public.catalog_products p
      where p.id = (candidate.entry->>'product_id')::uuid and p.organization_id = input_org;
      for observed in select key as field, value from jsonb_each(candidate.entry->'fields') where key <> 'dimensions' loop
        current_value := candidate.entry->'before'->observed.field;
        new_value := to_jsonb(item)->observed.field;
        if new_value is not distinct from current_value then
          skipped := skipped + 1;
          continue;
        end if;
        insert into catalog_enrichment_internal.evidence (
          organization_id, brand_id, product_id, product_code, field_name, outcome,
          previous_value, observed_value, applied_value, source_type, source_reference, receipt_key
        ) values (
          input_org, resolved_brand, item.id, item.product_code, observed.field, 'applied',
          current_value, observed.value, new_value, source_type, candidate.entry->'evidence'->>observed.field,
          source_type || ':' || item.id || ':' || observed.field || ':' ||
            encode(sha256(convert_to(observed.value::text || ':' || (candidate.entry->'evidence'->>observed.field), 'UTF8')), 'hex')
        ) on conflict (receipt_key) do nothing;
      end loop;
    end loop;
  end if;
  return jsonb_build_object('processed_cards', input_count, 'skipped_fields', skipped, 'replacement_links', replacement_count, 'application', result);
end;
$$;

revoke all on function public.complete_victor_reinz_existing_catalog(uuid,jsonb) from public, anon, authenticated;
grant execute on function public.complete_victor_reinz_existing_catalog(uuid,jsonb) to service_role;
