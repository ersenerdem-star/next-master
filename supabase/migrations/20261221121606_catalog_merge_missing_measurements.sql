set local lock_timeout = '2s';
-- Extend existing measurement objects without overwriting any populated keys.
-- Legacy, non-object dimensions are kept as whole values.
create function public.catalog_merge_missing_dimensions(existing_value jsonb, incoming_value jsonb)
returns jsonb
language plpgsql immutable security invoker
set search_path = ''
as $merge$
declare
  existing_object jsonb;
  additions jsonb;
begin
  if incoming_value is null or incoming_value = 'null'::jsonb then
    return existing_value;
  end if;

  if existing_value is null or existing_value = 'null'::jsonb then
    if jsonb_typeof(incoming_value) <> 'object' then
      return incoming_value;
    end if;
    existing_object := '{}'::jsonb;
  elsif jsonb_typeof(existing_value) = 'object' and jsonb_typeof(incoming_value) = 'object' then
    existing_object := existing_value;
  else
    return existing_value;
  end if;

  select jsonb_object_agg(entry.key, entry.value)
    into additions
    from jsonb_each(incoming_value) as entry(key, value)
   where entry.value <> 'null'::jsonb
     and coalesce(existing_object->entry.key, 'null'::jsonb) = 'null'::jsonb;

  if additions is null then
    return existing_value;
  end if;

  return existing_object || additions;
end;
$merge$;

revoke all on function public.catalog_merge_missing_dimensions(jsonb, jsonb) from public, anon, authenticated;
grant execute on function public.catalog_merge_missing_dimensions(jsonb, jsonb) to service_role;


CREATE OR REPLACE FUNCTION public.apply_catalog_product_dimensions_guarded_bulk(input_rows jsonb, input_source_type text, input_source_reference text DEFAULT NULL::text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
declare
  v_row jsonb;
  v_product public.catalog_products%rowtype;
  v_org_id uuid;
  v_brand_id uuid;
  v_product_code text;
  v_incoming jsonb;
  v_merged jsonb;
  v_source_type text := nullif(trim(coalesce(input_source_type, '')), '');
  v_source_reference text;
  v_applied integer := 0;
  v_unchanged integer := 0;
  v_conflicts integer := 0;
  v_affected uuid[] := array[]::uuid[];
begin
  if coalesce(auth.role(), '') <> 'service_role' then
    raise exception 'Catalog dimensions enrichment requires service role';
  end if;
  if jsonb_typeof(input_rows) <> 'array' then
    raise exception 'Catalog dimensions rows must be a JSON array';
  end if;
  if v_source_type is null then
    raise exception 'Catalog dimensions source type is required';
  end if;

  for v_row in select value from jsonb_array_elements(input_rows)
  loop
    v_org_id := nullif(v_row->>'organization_id', '')::uuid;
    v_brand_id := nullif(v_row->>'brand_id', '')::uuid;
    v_product_code := trim(coalesce(v_row->>'product_code', ''));
    v_source_reference := coalesce(
      nullif(trim(v_row->>'source_reference'), ''),
      nullif(trim(input_source_reference), '')
    );
    v_incoming := case
      when jsonb_typeof(v_row->'dimensions') in ('object', 'array') then v_row->'dimensions'
      when nullif(trim(v_row->>'dimensions'), '') is not null then (v_row->>'dimensions')::jsonb
      else null
    end;

    if v_org_id is null or v_brand_id is null or v_product_code = '' then
      raise exception 'Catalog dimensions row requires organization_id, brand_id, and product_code';
    end if;
    if v_incoming is null or v_incoming = 'null'::jsonb then
      continue;
    end if;

    select cp.*
      into v_product
      from public.catalog_products cp
     where cp.organization_id = v_org_id
       and cp.brand_id = v_brand_id
       and cp.normalized_code = public.normalize_part_code(v_product_code)
     for update;

    if not found then
      raise exception 'Existing catalog product was not found for dimensions enrichment: %', v_product_code;
    end if;

    v_merged := public.catalog_merge_missing_dimensions(v_product.dimensions, v_incoming);
    if v_product.dimensions is not null and v_product.dimensions <> 'null'::jsonb
       and (case when jsonb_typeof(v_product.dimensions) = 'object' and jsonb_typeof(v_incoming) = 'object' then
         exists (
           select 1
             from jsonb_each(v_incoming) as entry(key, value)
            where entry.value <> 'null'::jsonb
              and v_product.dimensions->entry.key <> 'null'::jsonb
              and v_product.dimensions->entry.key <> entry.value
         )
       else v_product.dimensions <> v_incoming end) then
      insert into public.product_attribute_conflicts (
        organization_id, product_id, brand_id, product_code, field_name,
        existing_value, incoming_value, normalized_incoming_value,
        source_type, source_reference
      ) values (
        v_org_id, v_product.id, v_brand_id, v_product.product_code, 'dimensions',
        v_product.dimensions::text, v_incoming::text, v_incoming::text,
        v_source_type, v_source_reference
      )
      on conflict (organization_id, product_id, field_name, normalized_incoming_value)
        where status = 'pending_review'
      do update set
        existing_value = excluded.existing_value,
        last_detected_at = now(),
        detection_count = public.product_attribute_conflicts.detection_count + 1,
        source_type = excluded.source_type,
        source_reference = coalesce(excluded.source_reference, public.product_attribute_conflicts.source_reference);
      v_conflicts := v_conflicts + 1;
      if cardinality(v_affected) < 50 and not (v_product.id = any(v_affected)) then
        v_affected := array_append(v_affected, v_product.id);
      end if;
    end if;

    update public.catalog_products cp
       set dimensions = v_merged,
           updated_at = now()
     where cp.id = v_product.id
       and cp.dimensions is distinct from v_merged;

    if found then v_applied := v_applied + 1; else v_unchanged := v_unchanged + 1; end if;
  end loop;

  return jsonb_build_object(
    'applied_count', v_applied,
    'unchanged_count', v_unchanged,
    'conflict_count', v_conflicts,
    'affected_product_ids', to_jsonb(v_affected)
  );
end;
$function$;

CREATE OR REPLACE FUNCTION public.apply_catalog_brand_job_item(input_org uuid, input_job uuid, input_token uuid, input_index integer)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
 SET statement_timeout TO '4s'
 SET lock_timeout TO '250ms'
AS $function$
declare j public.catalog_brand_jobs%rowtype; it public.catalog_brand_job_items%rowtype; p public.catalog_products%rowtype;
 src public.catalog_external_sources%rowtype; obs jsonb; vals jsonb; before_values jsonb;
 outcomes jsonb:='{}'; changes jsonb:='{}'; result_value jsonb; prior jsonb; field text; value jsonb; live jsonb;
 brand_value uuid; n integer; host text; ean_conflict boolean; assignments text[]:=array[]::text[];
begin
 if coalesce(auth.role(),'')<>'service_role' then raise exception 'Service role required';end if;
 select * into j from public.catalog_brand_jobs where id=input_job and organization_id=input_org and mode='publish' and status='running' and lease_token=input_token and lease_expires_at>now() for update;
 if j.id is null or j.next_index is distinct from input_index then raise exception 'Brand worker lease or cursor lost';end if;
 select result into prior from public.catalog_brand_item_applications where job_id=j.id and item_index=input_index;if found then return prior;end if;
 select * into src from public.catalog_external_sources where organization_id=input_org and source_key=j.manifest->>'source_key';
 if src.id is null or not src.is_active or src.license_posture not in ('allowed','internal_review_required') or src.credential_boundary is distinct from 'none'
 or src.rate_limit_posture<>'bounded' or src.metadata->>'brand_engine_read_allowed' is distinct from 'true' or src.metadata->>'brand_engine_enrichment_allowed' is distinct from 'true'
 or not(src.metadata->'allowed_brands' ? (j.manifest->>'brand')) or nullif(src.metadata->>'approval_actor','') is null or nullif(src.metadata->>'publication_approval_reference','') is null then raise exception 'Brand source authorization unavailable';end if;
 select * into it from public.catalog_brand_job_items where job_id=j.id and organization_id=input_org and item_index=input_index;
 obs:=it.observation;vals:=obs->'fields';before_values:=obs->'before';
 if obs->>'unavailable' is not null then result_value:=jsonb_build_object('status','source_unavailable','reason',obs->>'unavailable');
 else
 host:=(regexp_match(obs->>'sourceUrl','^https://([a-zA-Z0-9.-]+)(?:/|$)'))[1];
 if obs is null or obs->>'brand' is distinct from j.manifest->>'brand' or obs->>'sourceKey' is distinct from j.manifest->>'source_key'
 or upper(regexp_replace(obs->>'code','\s','','g')) is distinct from upper(regexp_replace(it.product_code,'\s','','g'))
 or host is null or not(src.metadata->'allowed_evidence_hosts' ? lower(host)) then raise exception 'Brand exact source identity mismatch';end if;
 select id into brand_value from public.brands where organization_id=input_org and name=j.manifest->>'brand';
 select count(*) into n from public.catalog_products where organization_id=input_org and brand_id=brand_value and normalized_code=public.normalize_part_code(it.product_code);
 if n<>1 then raise exception 'Brand catalog identity missing or ambiguous';end if;
 select * into p from public.catalog_products where organization_id=input_org and brand_id=brand_value and normalized_code=public.normalize_part_code(it.product_code) for update;
 if before_values->>'id' is distinct from p.id::text or upper(regexp_replace(p.product_code,'\s','','g')) is distinct from upper(regexp_replace(it.product_code,'\s','','g')) then raise exception 'Brand catalog identity changed';end if;
 ean_conflict:=nullif(trim(p.ean),'') is not null and nullif(trim(coalesce(obs->'sourceFields'->>'ean',vals->>'ean')),'') is not null
  and regexp_replace(p.ean,'\s','','g')<>regexp_replace(coalesce(obs->'sourceFields'->>'ean',vals->>'ean'),'\s','','g');
 foreach field in array array['description','description_tr','ean','weight_kg','origin','hs_code','oem_no','vehicle','vehicle_model','market_segment','dimensions'] loop
 value:=vals->field;live:=to_jsonb(p)->field;
 if value is null or value in ('null'::jsonb,'""'::jsonb) then outcomes:=outcomes||jsonb_build_object(field,'source_missing');continue;end if;
 if ean_conflict then outcomes:=outcomes||jsonb_build_object(field,'ean_identity_conflict');continue;end if;
 if live is distinct from before_values->field then outcomes:=outcomes||jsonb_build_object(field,'changed_since_review');continue;end if;
 if live=value then outcomes:=outcomes||jsonb_build_object(field,'unchanged');continue;end if;
 if live is not null and live not in ('null'::jsonb,'""'::jsonb) and field not in ('oem_no','vehicle','vehicle_model','dimensions') then outcomes:=outcomes||jsonb_build_object(field,'existing_value_preserved');continue;end if;
 if field='weight_kg' and (jsonb_typeof(value)<>'number' or (value#>>'{}')::numeric<=0 or (value#>>'{}')::numeric>100000) then raise exception 'Invalid official weight';end if;
 if field not in ('weight_kg','dimensions') and (jsonb_typeof(value)<>'string' or length(value#>>'{}')>12000) then raise exception 'Invalid official text field';end if;
 if field='dimensions' then
  if jsonb_typeof(value)<>'object' then raise exception 'Invalid official dimensions';end if;
  value:=public.catalog_merge_missing_dimensions(live,value);
  if value is not distinct from live then
   outcomes:=outcomes||jsonb_build_object(field,'existing_value_preserved');continue;
  end if;
 end if;
 if field='origin' and value#>>'{}' !~ '^[A-Z]{2}$' then raise exception 'Invalid official origin';end if;
 if field='hs_code' and value#>>'{}' !~ '^\d[\d.\s-]{1,30}\d$' then raise exception 'Invalid official tariff';end if;
 if field='ean' and value#>>'{}' !~ '^[0-9]{8,14}$' then raise exception 'Invalid official EAN';end if;
 changes:=changes||jsonb_build_object(field,value);outcomes:=outcomes||jsonb_build_object(field,'applied');
 end loop;
 for field,value in select key,v.value from jsonb_each(changes)v loop
 if field='weight_kg' then assignments:=array_append(assignments,format('%I=($1->>%L)::numeric',field,field));
 elsif field='dimensions' then assignments:=array_append(assignments,'dimensions=$1->''dimensions''');
 else assignments:=array_append(assignments,format('%I=$1->>%L',field,field));end if;
 end loop;
 if cardinality(assignments)>0 then execute 'update public.catalog_products set '||array_to_string(assignments,',')||',updated_at=now() where id=$2' using changes,p.id;end if;
 result_value:=jsonb_build_object('status','completed','fields',outcomes,'changes',changes,'before',before_values,'sourceUrl',obs->>'sourceUrl','source_fingerprint',obs->>'fingerprint');
 end if;
 insert into public.catalog_brand_item_applications(job_id,item_index,organization_id,catalog_product_id,result)values(j.id,input_index,input_org,p.id,result_value);
 return result_value;
end$function$;

-- Match the service-only ACL on existing production installations and fresh replays.
revoke all on function public.apply_catalog_product_dimensions_guarded_bulk(jsonb, text, text) from public, anon, authenticated;
grant execute on function public.apply_catalog_product_dimensions_guarded_bulk(jsonb, text, text) to service_role;
