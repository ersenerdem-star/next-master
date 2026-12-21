set local lock_timeout = '2s';

create schema catalog_enrichment_internal;
revoke all on schema catalog_enrichment_internal from public, anon, authenticated;
grant usage on schema catalog_enrichment_internal to service_role;

-- Evidence follows the same transaction as the decision, including a blocked write.
create table catalog_enrichment_internal.evidence (
  id bigint generated always as identity primary key,
  organization_id uuid not null,
  brand_id uuid not null,
  product_id uuid not null,
  product_code text not null,
  field_name text not null,
  outcome text not null check (outcome in ('applied', 'conflict', 'invalid', 'review_required', 'historical')),
  observed_value jsonb,
  previous_value jsonb,
  applied_value jsonb,
  source_type text not null,
  source_reference text,
  job_id uuid,
  fingerprint text,
  receipt_key text unique,
  recorded_at timestamptz not null default now()
);

create index catalog_enrichment_evidence_product_idx
  on catalog_enrichment_internal.evidence (organization_id, product_id, recorded_at desc);
alter table catalog_enrichment_internal.evidence enable row level security;
revoke all on catalog_enrichment_internal.evidence from public, anon, authenticated;
grant select on catalog_enrichment_internal.evidence to service_role;

create function catalog_enrichment_internal.measurement_conflict(existing_value jsonb, observed_value jsonb)
returns boolean
language sql immutable
set search_path = ''
as $sql$
  select case
    when existing_value is null or existing_value = 'null'::jsonb
      or observed_value is null or observed_value = 'null'::jsonb then false
    when jsonb_typeof(existing_value) = 'object' and jsonb_typeof(observed_value) = 'object' then
      exists (
        select 1
          from jsonb_each(observed_value) as observation(key, value)
         where observation.value <> 'null'::jsonb
           and existing_value->observation.key <> 'null'::jsonb
           and existing_value->observation.key <> observation.value
      )
    else existing_value <> observed_value
  end;
$sql$;

-- Supported catalog GTIN lengths share one canonical lock key across formats.
create function catalog_enrichment_internal.barcode_issue(
  target_org uuid, target_product uuid, observed text
) returns text
language plpgsql
set search_path = ''
as $sql$
declare
  canonical text;
  formats text[];
begin
  if observed is null then
    return null;
  end if;

  if observed !~ '^[0-9]+$' or length(observed) not in (8, 12, 13, 14) or observed ~ '^0+$' then
    return 'invalid';
  end if;

  canonical := lpad(observed, 14, '0');
  if (select sum(substr(canonical, i, 1)::integer * case when i % 2 = 1 then 3 else 1 end)
        from generate_series(1, 14) as digits(i)) % 10 <> 0 then
    return 'invalid';
  end if;

  perform pg_advisory_xact_lock(hashtextextended('catalog-gtin:' || target_org::text || ':' || canonical, 0));
  select array_agg(right(canonical, n)) into formats
    from generate_series(length(ltrim(canonical, '0')), 14) as widths(n);

  if exists (
    select 1 from public.catalog_products cp
    where cp.organization_id = target_org
      and cp.id <> target_product
      and cp.normalized_ean <> ''
      and cp.normalized_ean = any(formats)
  ) then
    return 'conflict';
  end if;

  return null;
end;
$sql$;

revoke all on function catalog_enrichment_internal.measurement_conflict(jsonb,jsonb) from public;
revoke all on function catalog_enrichment_internal.barcode_issue(uuid,uuid,text) from public;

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

  if exists (
    select 1
    from jsonb_array_elements(input_rows) as candidate(item)
    where nullif(candidate.item->>'dimensions','') is not null
    group by candidate.item->>'organization_id', candidate.item->>'brand_id',
      public.normalize_part_code(candidate.item->>'product_code')
    having count(*) > 1
  ) then
    raise exception 'Submit one combined dimensions proposal per catalog product';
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

    if catalog_enrichment_internal.measurement_conflict(v_product.dimensions, v_incoming) then
      insert into public.product_attribute_conflicts (
        organization_id, product_id, brand_id, product_code, field_name,
        existing_value, incoming_value, normalized_incoming_value,
        source_type, source_reference
      ) values (
        v_org_id, v_product.id, v_brand_id, v_product.product_code, 'dimensions',
        v_product.dimensions::text, v_incoming::text, public.product_conflict_index_key(v_incoming::text),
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
      insert into catalog_enrichment_internal.evidence(
        organization_id, brand_id, product_id, product_code, field_name, outcome,
        previous_value, observed_value, source_type, source_reference)
      values (v_org_id,v_brand_id,v_product.id,v_product.product_code,'dimensions','conflict',
        v_product.dimensions,v_incoming,v_source_type,v_source_reference);
      v_unchanged := v_unchanged + 1;
      continue;
    end if;

    v_merged := public.catalog_merge_missing_dimensions(v_product.dimensions, v_incoming);
    update public.catalog_products cp
       set dimensions = v_merged,
           updated_at = now()
     where cp.id = v_product.id
       and cp.dimensions is distinct from v_merged;

    if found then
      insert into catalog_enrichment_internal.evidence(
        organization_id, brand_id, product_id, product_code, field_name, outcome,
        previous_value, observed_value, applied_value, source_type, source_reference)
      values (v_org_id,v_brand_id,v_product.id,v_product.product_code,'dimensions','applied',
        v_product.dimensions,v_incoming,v_merged,v_source_type,v_source_reference);
      v_applied := v_applied + 1;
    else
      v_unchanged := v_unchanged + 1;
    end if;
  end loop;

  return jsonb_build_object(
    'applied_count', v_applied,
    'unchanged_count', v_unchanged,
    'conflict_count', v_conflicts,
    'affected_product_ids', to_jsonb(v_affected)
  );
end;
$function$;

CREATE OR REPLACE FUNCTION public.apply_catalog_product_enrichment_guarded(input_rows jsonb, input_source_type text, input_source_reference text DEFAULT NULL::text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare
  v_row jsonb;
  v_product public.catalog_products%rowtype;
  v_after public.catalog_products%rowtype;
  v_barcode_issue text;
  v_org_id uuid;
  v_brand_id uuid;
  v_product_code text;
  v_source_type text := nullif(trim(coalesce(input_source_type, '')), '');
  v_source_reference text;
  v_current text;
  v_incoming text;
  v_field text;
  v_applied integer := 0;
  v_unchanged integer := 0;
  v_conflicts integer := 0;
  v_updated integer := 0;
  v_conflict_fields text[];
  v_affected_product_ids uuid[] := array[]::uuid[];
begin
  if jsonb_typeof(input_rows) <> 'array' then
    raise exception 'Catalog enrichment rows must be a JSON array';
  end if;

  if v_source_type is null then
    raise exception 'Catalog enrichment source type is required';
  end if;

  if coalesce(auth.role(), '') <> 'service_role'
     and coalesce(public.current_profile_role(), '') <> 'superadmin' then
    raise exception 'Catalog enrichment guard requires service role or superadmin';
  end if;

  for v_row in select value from jsonb_array_elements(input_rows)
  loop
    v_org_id := nullif(v_row->>'organization_id', '')::uuid;
    v_brand_id := nullif(v_row->>'brand_id', '')::uuid;
    v_product_code := trim(coalesce(v_row->>'product_code', ''));
    v_source_reference := coalesce(nullif(trim(v_row->>'source_reference'), ''), nullif(trim(input_source_reference), ''));

    if v_org_id is null or v_brand_id is null or v_product_code = '' then
      raise exception 'Catalog enrichment row requires organization_id, brand_id, and product_code';
    end if;

    if coalesce(auth.role(), '') <> 'service_role'
       and v_org_id is distinct from public.current_profile_org_id() then
      raise exception 'Cross-organization catalog enrichment is not allowed';
    end if;

    select cp.*
    into v_product
    from public.catalog_products cp
    where cp.organization_id = v_org_id
      and cp.brand_id = v_brand_id
      and cp.normalized_code = public.normalize_part_code(v_product_code)
    for update;

    if not found then
      raise exception 'Existing catalog product was not found for guarded enrichment: %', v_product_code;
    end if;

    v_conflict_fields := array[]::text[];
    if nullif(trim(v_product.ean), '') is null then
      v_incoming := nullif(trim(v_row->>'ean'), '');
      v_barcode_issue := catalog_enrichment_internal.barcode_issue(v_org_id,v_product.id,v_incoming);
      if v_barcode_issue is not null then
        insert into catalog_enrichment_internal.evidence(
          organization_id, brand_id, product_id, product_code, field_name, outcome,
          previous_value, observed_value, source_type, source_reference)
        values (v_org_id,v_brand_id,v_product.id,v_product.product_code,'ean',v_barcode_issue,
          to_jsonb(v_product.ean),to_jsonb(v_incoming),v_source_type,v_source_reference);
        v_row := v_row - 'ean';
        v_conflict_fields := array_append(v_conflict_fields, 'ean');
        v_conflicts := v_conflicts + 1;
      end if;
    end if;

    foreach v_field in array array['description', 'origin', 'hs_code', 'weight_kg', 'ean']
    loop
      v_current := case v_field
        when 'description' then v_product.description
        when 'origin' then v_product.origin
        when 'hs_code' then v_product.hs_code
        when 'weight_kg' then v_product.weight_kg::text
        when 'ean' then v_product.ean
      end;
      v_incoming := nullif(trim(coalesce(v_row->>v_field, '')), '');

      if nullif(trim(coalesce(v_current, '')), '') is not null
         and v_incoming is not null
         and public.normalize_product_conflict_value(v_field, v_current)
             <> public.normalize_product_conflict_value(v_field, v_incoming) then
        insert into public.product_attribute_conflicts (
          organization_id,
          product_id,
          brand_id,
          product_code,
          field_name,
          existing_value,
          incoming_value,
          normalized_incoming_value,
          source_type,
          source_reference
        ) values (
          v_org_id,
          v_product.id,
          v_brand_id,
          v_product.product_code,
          v_field,
          v_current,
          v_incoming,
          public.normalize_product_conflict_value(v_field, v_incoming),
          v_source_type,
          v_source_reference
        )
        on conflict (organization_id, product_id, field_name, normalized_incoming_value)
          where status = 'pending_review'
        do update set
          existing_value = excluded.existing_value,
          last_detected_at = now(),
          detection_count = public.product_attribute_conflicts.detection_count + 1,
          source_type = excluded.source_type,
          source_reference = coalesce(excluded.source_reference, public.product_attribute_conflicts.source_reference);

        v_conflict_fields := array_append(v_conflict_fields, v_field);
        v_conflicts := v_conflicts + 1;
      end if;
    end loop;

    update public.catalog_products cp
    set description = case
          when nullif(trim(coalesce(cp.description, '')), '') is null then nullif(trim(v_row->>'description'), '')
          else cp.description
        end,
        origin = case
          when nullif(trim(coalesce(cp.origin, '')), '') is null then nullif(trim(v_row->>'origin'), '')
          else cp.origin
        end,
        hs_code = case
          when nullif(trim(coalesce(cp.hs_code, '')), '') is null then nullif(trim(v_row->>'hs_code'), '')
          else cp.hs_code
        end,
        weight_kg = case
          when cp.weight_kg is null then nullif(v_row->>'weight_kg', '')::numeric
          else cp.weight_kg
        end,
        ean = case
          when nullif(trim(coalesce(cp.ean, '')), '') is null then nullif(trim(v_row->>'ean'), '')
          else cp.ean
        end,
        oem_no = coalesce(nullif(trim(v_row->>'oem_no'), ''), cp.oem_no),
        vehicle = coalesce(nullif(trim(v_row->>'vehicle'), ''), cp.vehicle),
        image_url = coalesce(nullif(trim(v_row->>'image_url'), ''), cp.image_url),
        lifecycle_status = coalesce(nullif(trim(v_row->>'lifecycle_status'), ''), cp.lifecycle_status),
        lifecycle_note = coalesce(nullif(trim(v_row->>'lifecycle_note'), ''), cp.lifecycle_note),
        updated_at = now()
    where cp.id = v_product.id
      and (
        (nullif(trim(coalesce(cp.description, '')), '') is null and nullif(trim(v_row->>'description'), '') is not null)
        or (nullif(trim(coalesce(cp.origin, '')), '') is null and nullif(trim(v_row->>'origin'), '') is not null)
        or (nullif(trim(coalesce(cp.hs_code, '')), '') is null and nullif(trim(v_row->>'hs_code'), '') is not null)
        or (cp.weight_kg is null and nullif(trim(v_row->>'weight_kg'), '') is not null)
        or (nullif(trim(coalesce(cp.ean, '')), '') is null and nullif(trim(v_row->>'ean'), '') is not null)
        or (nullif(trim(v_row->>'oem_no'), '') is not null and cp.oem_no is distinct from nullif(trim(v_row->>'oem_no'), ''))
        or (nullif(trim(v_row->>'vehicle'), '') is not null and cp.vehicle is distinct from nullif(trim(v_row->>'vehicle'), ''))
        or (nullif(trim(v_row->>'image_url'), '') is not null and cp.image_url is distinct from nullif(trim(v_row->>'image_url'), ''))
        or (nullif(trim(v_row->>'lifecycle_status'), '') is not null and cp.lifecycle_status is distinct from nullif(trim(v_row->>'lifecycle_status'), ''))
        or (nullif(trim(v_row->>'lifecycle_note'), '') is not null and cp.lifecycle_note is distinct from nullif(trim(v_row->>'lifecycle_note'), ''))
      )
    returning cp.* into v_after;

    get diagnostics v_updated = row_count;
    if v_updated > 0 then
      insert into catalog_enrichment_internal.evidence(
        organization_id, brand_id, product_id, product_code, field_name, outcome,
        previous_value, observed_value, applied_value, source_type, source_reference)
      select v_org_id,v_brand_id,v_product.id,v_product.product_code,field.name,'applied',
        to_jsonb(v_product)->field.name,v_row->field.name,to_jsonb(v_after)->field.name,
        v_source_type,v_source_reference
      from (values ('description'),('ean')) as field(name)
      where to_jsonb(v_product)->field.name is distinct from to_jsonb(v_after)->field.name;
      v_applied := v_applied + 1;
    else
      v_unchanged := v_unchanged + 1;
    end if;

    if cardinality(v_conflict_fields) > 0
       and not (v_product.id = any(v_affected_product_ids))
       and cardinality(v_affected_product_ids) < 50 then
      v_affected_product_ids := array_append(v_affected_product_ids, v_product.id);
    end if;
  end loop;

  return jsonb_build_object(
    'applied_count', v_applied,
    'unchanged_count', v_unchanged,
    'conflict_count', v_conflicts,
    'affected_product_ids', to_jsonb(v_affected_product_ids)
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
 raw_dimensions jsonb; ean_issue text;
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
 if field='dimensions' and not ean_conflict then
  raw_dimensions:=coalesce(nullif(obs#>'{sourceFields,dimensions}','null'::jsonb),value);
  if catalog_enrichment_internal.measurement_conflict(live,raw_dimensions) then
   insert into catalog_enrichment_internal.evidence(
    organization_id,brand_id,product_id,product_code,field_name,outcome,
    previous_value,observed_value,source_type,source_reference,job_id,fingerprint)
   values(input_org,p.brand_id,p.id,p.product_code,field,'conflict',
    live,raw_dimensions,src.source_key,obs->>'sourceUrl',j.id,obs->>'fingerprint');
   outcomes:=outcomes||jsonb_build_object(field,'measurement_conflict');continue;
  end if;
 end if;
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
 if field='ean' then
  ean_issue:=catalog_enrichment_internal.barcode_issue(input_org,p.id,value#>>'{}');
  if ean_issue is not null then
   insert into catalog_enrichment_internal.evidence(
    organization_id,brand_id,product_id,product_code,field_name,outcome,
    previous_value,observed_value,source_type,source_reference,job_id,fingerprint)
   values(input_org,p.brand_id,p.id,p.product_code,field,ean_issue,
    live,value,src.source_key,obs->>'sourceUrl',j.id,obs->>'fingerprint');
   outcomes:=outcomes||jsonb_build_object(field,'ean_'||ean_issue);continue;
  end if;
 end if;
 changes:=changes||jsonb_build_object(field,value);outcomes:=outcomes||jsonb_build_object(field,'applied');
 end loop;
 for field,value in select key,v.value from jsonb_each(changes)v loop
 if field='weight_kg' then assignments:=array_append(assignments,format('%I=($1->>%L)::numeric',field,field));
 elsif field='dimensions' then assignments:=array_append(assignments,'dimensions=$1->''dimensions''');
 else assignments:=array_append(assignments,format('%I=$1->>%L',field,field));end if;
 end loop;
 if cardinality(assignments)>0 then
  execute 'update public.catalog_products set '||array_to_string(assignments,',')||',updated_at=now() where id=$2' using changes,p.id;
  insert into catalog_enrichment_internal.evidence(
   organization_id,brand_id,product_id,product_code,field_name,outcome,
   previous_value,observed_value,applied_value,source_type,source_reference,job_id,fingerprint)
  select input_org,p.brand_id,p.id,p.product_code,entry.key,'applied',
   to_jsonb(p)->entry.key,
   coalesce(nullif(obs->'sourceFields'->entry.key,'null'::jsonb),vals->entry.key),entry.value,
   src.source_key,obs->>'sourceUrl',j.id,obs->>'fingerprint'
  from jsonb_each(changes) as entry(key,value)
  where entry.key in ('description','description_tr','ean','dimensions');
 end if;
 result_value:=jsonb_build_object('status','completed','fields',outcomes,'changes',changes,'before',before_values,'sourceUrl',obs->>'sourceUrl','source_fingerprint',obs->>'fingerprint');
 end if;
 insert into public.catalog_brand_item_applications(job_id,item_index,organization_id,catalog_product_id,result)values(j.id,input_index,input_org,p.id,result_value);
 return result_value;
end$function$;

revoke all on function public.apply_catalog_product_dimensions_guarded_bulk(jsonb,text,text) from public,anon,authenticated;
revoke all on function public.apply_catalog_brand_job_item(uuid,uuid,uuid,integer) from public,anon,authenticated;
revoke all on function public.apply_catalog_product_enrichment_guarded(jsonb,text,text) from public,anon;
grant execute on function public.apply_catalog_product_dimensions_guarded_bulk(jsonb,text,text) to service_role;
grant execute on function public.apply_catalog_brand_job_item(uuid,uuid,uuid,integer) to service_role;
grant execute on function public.apply_catalog_product_enrichment_guarded(jsonb,text,text) to authenticated,service_role;
