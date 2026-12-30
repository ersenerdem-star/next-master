-- The existing discovery and exact-review readers retain their stage-only contracts.
set local lock_timeout = '4s';

alter table public.catalog_victor_reinz_spareto_products
  drop constraint catalog_victor_reinz_spareto_products_check,
  add constraint catalog_victor_reinz_spareto_products_check check (
    length(source_url)<=250
    and source_url ~ '^https://spareto[.]com/products/(victor-)?reinz-[a-z0-9-]+/[0-9]{2}-[0-9]{5}-[0-9]{2}$'
    and split_part(source_url,'/',6)=product_code
  );

create table catalog_enrichment_internal.victor_reinz_publication_receipts (
  job_id uuid not null,
  item_index integer not null,
  product_id uuid not null,
  recorded_at timestamptz not null default now(),
  applied_fields integer not null,
  image_status text,
  failure_reason text,
  primary key (job_id,item_index)
);
alter table catalog_enrichment_internal.victor_reinz_publication_receipts enable row level security;
revoke all on catalog_enrichment_internal.victor_reinz_publication_receipts from public, anon, authenticated;

create function catalog_enrichment_internal.publish_victor_reinz_review(input_org uuid, input_limit integer default 12)
returns jsonb
language plpgsql
security invoker
set search_path = ''
set lock_timeout = '2s'
as $fn$
declare
  brand uuid;
  policies jsonb;
  candidate record;
  card public.catalog_products%rowtype;
  after_card public.catalog_products%rowtype;
  source_fields jsonb;
  attributes jsonb;
  measurements jsonb;
  request_row jsonb;
  field record;
  result jsonb;
  product_url text;
  fingerprint text;
  verified_asset_url text;
  image_status text;
  observed_ean text;
  shipping text;
  approved_weight text;
  replacement jsonb;
  target_code text;
  target_url text;
  source_record uuid;
  applied integer;
  cards integer := 0;
  fields integer := 0;
  checked integer := 0;
  blocked integer := 0;
begin
  if current_user <> 'postgres' then raise exception 'Victor Reinz publication requires the catalog scheduler'; end if;
  if input_limit is null or input_limit not between 1 and 12 then raise exception 'Expected 1 to 12 receipts'; end if;
  if not pg_try_advisory_xact_lock(hashtextextended('victor-reinz-verified-publication:'||input_org,0)) then
    return '{"status":"busy"}'::jsonb;
  end if;
  select b.id into strict brand from public.brands b
  where b.organization_id=input_org and b.name='Victor Reinz';

  select coalesce(jsonb_object_agg(policy.field,s.source_key),'{}') into policies
  from public.catalog_external_sources s
  cross join lateral jsonb_array_elements_text(s.metadata->'field_policy') policy(field)
  where s.organization_id=input_org and s.is_active and s.license_posture='allowed'
  and s.source_key in ('spareto_victor_reinz_image_description_publication','spareto_victor_reinz_fitment_publication',
    'spareto_victor_reinz_logistics_publication','spareto_victor_reinz_replacement_publication','spareto_victor_reinz_identity_dimensions_publication')
  and s.metadata @> '{"source_role":"verified_catalog_publication","automatic_apply":true,"existing_cards_only":true,"missing_fields_only":true,"public_republication":true,"allowed_brands":["Victor Reinz"],"publication_parent_source_key":"spareto_victor_reinz_product_catalog","automatic_application_policy":"victor-reinz-receipt-missing-only.v1"}'
  and nullif(btrim(s.metadata->>'publication_approval_reference'),'') is not null
  and case s.source_key
    when 'spareto_victor_reinz_image_description_publication' then policy.field in ('image_url','description')
    when 'spareto_victor_reinz_fitment_publication' then policy.field in ('oem_no','vehicle')
    when 'spareto_victor_reinz_logistics_publication' then policy.field in ('weight_kg','hs_code','origin')
    when 'spareto_victor_reinz_replacement_publication' then policy.field='replacement_code'
    when 'spareto_victor_reinz_identity_dimensions_publication' then policy.field in ('ean','dimensions')
    else false end;
  if policies='{}' then return '{"status":"disabled"}'::jsonb; end if;
  if not exists (
    select from public.catalog_external_sources s where s.organization_id=input_org
      and s.source_key='spareto_victor_reinz_product_catalog' and s.is_active
      and s.license_posture='allowed' and s.robots_posture='allowed'
      and s.metadata @> '{"allowed_brands":["Victor Reinz"],"exact_product_review_only":true,"automated_read_only_approved":true}'
  ) then return '{"status":"source_unavailable"}'::jsonb; end if;

  perform set_config('request.jwt.claim.role','service_role',true);
  for candidate in
    with latest as (
      select distinct on (i.product_code) i.job_id,i.item_index,i.product_code,i.observation,i.updated_at,p.id product_id
      from public.catalog_brand_jobs j
      join public.catalog_brand_job_items i on i.job_id=j.id and i.organization_id=j.organization_id
      join public.catalog_products p on p.organization_id=i.organization_id and p.brand_id=brand and p.product_code=i.product_code
      where j.organization_id=input_org and j.mode='stage' and j.status='reviewed' and i.state='reviewed'
      and j.updated_at>=now()-interval '30 days'
      and j.manifest @> '{"adapter":"victor-reinz-spareto-exact-review.v1","brand":"Victor Reinz","source_key":"spareto_victor_reinz_product_catalog"}'
      and i.observation @> '{"brand":"Victor Reinz","sourceKey":"spareto_victor_reinz_product_catalog","canonicalWrite":false}'
      and not (i.observation ? 'unavailable') and i.observation->>'code'=i.product_code
      and upper(i.observation->>'sourceBrand')='VICTOR REINZ'
      and i.product_code ~ '^[0-9]{2}-[0-9]{5}-[0-9]{2}$'
      and i.observation->>'sourceUrl' ~ '^https://spareto[.]com/products/(victor-)?reinz-[a-z0-9-]+/[0-9]{2}-[0-9]{5}-[0-9]{2}$'
      and split_part(i.observation->>'sourceUrl','/',6)=i.product_code
      and i.observation->>'fingerprint' ~ '^[a-f0-9]{64}$'
      and jsonb_typeof(i.observation->'sourceFields')='object'
      order by i.product_code,i.updated_at desc,i.job_id desc
    )
    select l.* from latest l
    where not exists (select from catalog_enrichment_internal.victor_reinz_publication_receipts r
      where r.job_id=l.job_id and r.item_index=l.item_index)
    order by l.updated_at desc,l.product_id limit input_limit
  loop
    checked := checked + 1;
    begin
      applied := 0;
      attributes := '{}';
      product_url := candidate.observation->>'sourceUrl';
      fingerprint := candidate.observation->>'fingerprint';
      source_fields := candidate.observation->'sourceFields';
      observed_ean := nullif(btrim(source_fields->>'ean'),'');
      verified_asset_url := null;
      image_status := null;

      -- Check the worker’s image receipt first. Recheck blanks and identity under the product lock.
      if policies ? 'image_url' and candidate.observation->'imageEvidence'->>'scope'='primary_product_meta'
        and jsonb_typeof(candidate.observation#>'{imageEvidence,candidates}')='array'
        and jsonb_array_length(candidate.observation#>'{imageEvidence,candidates}')=1
        and exists(select from public.catalog_products p where p.id=candidate.product_id and nullif(btrim(p.image_url),'') is null)
      then
        verified_asset_url := candidate.observation#>>'{imageEvidence,candidates,0}';
        if verified_asset_url ~* ('^https://cdn[.]spareto[.]com/variants/images(_webp)?/[A-Za-z0-9/_-]*/'||candidate.product_code||
              '([-_][A-Za-z0-9_-]+)?[.](jpg|jpeg|png|webp)([?][0-9]+)?$')
            and verified_asset_url !~* '(placeholder|no[-_]?image|default)'
        then
          -- The existing worker issues a bounded, no-redirect image HEAD and seals its result in the stage receipt.
          image_status := case when candidate.observation->'publicationImage' @>
            jsonb_build_object('policy','victor-reinz-image-head.v1','status','verified','url',verified_asset_url,'fingerprint',fingerprint)
            then 'verified' else 'no_verified_head' end;
        else
          image_status := 'ambiguous_asset';
        end if;
      end if;

      select p.* into strict card from public.catalog_products p
      where p.id=candidate.product_id and p.organization_id=input_org and p.brand_id=brand
        and p.product_code=candidate.product_code
      for update;
      if (observed_ean is not null and nullif(btrim(card.ean),'') is not null
          and ltrim(observed_ean,'0') <> ltrim(btrim(card.ean),'0'))
         or (observed_ean is not null and catalog_enrichment_internal.barcode_issue(input_org,card.id,observed_ean) is not null)
      then
        insert into catalog_enrichment_internal.victor_reinz_publication_receipts(job_id,item_index,product_id,applied_fields,image_status)
        values(candidate.job_id,candidate.item_index,card.id,0,'identity_conflict');
        continue;
      end if;

      if image_status='verified' and nullif(btrim(card.image_url),'') is null
        and not exists(select from public.catalog_products p where p.organization_id=input_org and p.image_url=verified_asset_url and p.id<>card.id)
      then attributes := attributes||jsonb_build_object('image_url',verified_asset_url); end if;
      if policies ? 'description' and nullif(btrim(card.description),'') is null and nullif(btrim(card.description_tr),'') is null
         and length(btrim(source_fields->>'description')) between 3 and 160
         and source_fields->>'description' !~* '[<>]|https?://|^(unknown|product|spare part|n/a)$'
      then attributes := attributes||jsonb_build_object('description',btrim(source_fields->>'description')); end if;
      if policies ? 'ean' and nullif(btrim(card.ean),'') is null and observed_ean is not null
      then attributes := attributes||jsonb_build_object('ean',observed_ean); end if;
      if policies ? 'oem_no' and nullif(btrim(card.oem_no),'') is null
         and length(btrim(source_fields->>'oem_no')) between 2 and 2200 and source_fields->>'oem_no' !~ '[<>]'
      then attributes := attributes||jsonb_build_object('oem_no',btrim(source_fields->>'oem_no')); end if;
      if policies ? 'vehicle' and nullif(btrim(card.vehicle),'') is null and nullif(btrim(card.vehicle_model),'') is null
         and candidate.observation#>>'{fitmentEvidence,scope}'='page_model_summary'
         and length(btrim(source_fields->>'vehicle_model')) between 3 and 2200 and source_fields->>'vehicle_model' !~ '[<>]'
      then attributes := attributes||jsonb_build_object('vehicle',btrim(source_fields->>'vehicle_model')); end if;
      if policies ? 'hs_code' and nullif(btrim(card.hs_code),'') is null and source_fields->>'hs_code' ~ '^[0-9]{6,12}$'
      then attributes := attributes||jsonb_build_object('hs_code',source_fields->>'hs_code'); end if;
      if policies ? 'origin' and nullif(btrim(card.origin),'') is null and source_fields->>'origin' ~ '^[A-Z]{2}$'
      then attributes := attributes||jsonb_build_object('origin',source_fields->>'origin'); end if;
      if policies ? 'weight_kg' and card.weight_kg is null then
        approved_weight := candidate.observation#>>'{weightEvidence,labelledGrossKg}';
        shipping := candidate.observation#>>'{weightEvidence,shipping}';
        if approved_weight is null and jsonb_typeof(candidate.observation#>'{weightEvidence,shippingCandidates}')='array'
          and jsonb_array_length(candidate.observation#>'{weightEvidence,shippingCandidates}')=1
          and shipping=candidate.observation#>>'{weightEvidence,shippingCandidates,0}'
          and shipping ~* '^[0-9]{1,5}([.,][0-9]{1,6})?[[:space:]]*kg$'
        then approved_weight := replace(split_part(lower(shipping),'kg',1),',','.'); end if;
        if btrim(approved_weight) ~ '^[0-9]{1,5}([.][0-9]{1,6})?$' then
          if approved_weight::numeric>0 then attributes := attributes||jsonb_build_object('weight_kg',approved_weight::numeric); end if;
        end if;
      end if;

      request_row := jsonb_build_object('organization_id',input_org,'brand_id',brand,'product_code',card.product_code,'source_reference',product_url);
      if attributes <> '{}' then
        result := public.apply_catalog_product_enrichment_guarded_bulk(jsonb_build_array(request_row||attributes),
          'victor_reinz_verified_automatic_publication',product_url);
        if (result->>'applied_count')::int is distinct from 1 or (result->>'conflict_count')::int is distinct from 0 then
          raise exception 'Verified Victor Reinz update rejected for %',card.product_code;
        end if;
        select p.* into strict after_card from public.catalog_products p where p.id=card.id;
        if (to_jsonb(after_card)-array['updated_at','search_text','normalized_ean','normalized_oem'])
            is distinct from (to_jsonb(card)||attributes)-array['updated_at','search_text','normalized_ean','normalized_oem']
        then raise exception 'Unexpected Victor Reinz value after publication for %',card.product_code; end if;

        for field in select key,value from jsonb_each(attributes) loop
          insert into catalog_enrichment_internal.evidence(
            organization_id,brand_id,product_id,product_code,field_name,outcome,previous_value,observed_value,applied_value,
            source_type,source_reference,job_id,fingerprint,receipt_key)
          values(input_org,brand,card.id,card.product_code,field.key,'applied',to_jsonb(card)->field.key,field.value,field.value,
            policies->>field.key,product_url,candidate.job_id,fingerprint,
            'victor-reinz-auto:'||candidate.job_id||':'||card.id||':'||field.key)
          on conflict(receipt_key) do nothing;
          applied := applied+1;
        end loop;
      end if;

      if policies ? 'dimensions' and jsonb_typeof(source_fields->'dimensions')='object' then
        select jsonb_object_agg(key,value) into measurements from jsonb_each(source_fields->'dimensions')
        where key in ('width_mm','height_mm','length_mm','inner_diameter_mm','outer_diameter_mm')
          and case when jsonb_typeof(value)='number' then (value#>>'{}')::numeric between 0.001 and 100000 else false end;
        if measurements is not null then
          result := public.apply_catalog_product_dimensions_guarded_bulk(
            jsonb_build_array(request_row||jsonb_build_object('dimensions',measurements)),policies->>'dimensions',product_url);
          applied := applied+coalesce((result->>'applied_count')::integer,0);
        end if;
      end if;

      replacement := candidate.observation#>'{lifecycle,replacementCandidates,0}';
      target_code := replacement->>'targetLabel';
      target_url := replacement->>'targetUrl';
      -- A retailer link alone cannot establish the target. Require its own exact product receipt.
      if policies ? 'replacement_code' and replacement->>'oldCode'=card.product_code
         and jsonb_typeof(candidate.observation#>'{lifecycle,replacementCandidates}')='array'
         and jsonb_array_length(candidate.observation#>'{lifecycle,replacementCandidates}')=1
         and target_code ~ '^[0-9]{2}-[0-9]{5}-[0-9]{2}$' and target_code<>card.product_code
         and target_url ~ '^https://spareto[.]com/products/(victor-)?reinz-[a-z0-9-]+/[0-9]{2}-[0-9]{5}-[0-9]{2}$'
         and split_part(target_url,'/',6)=target_code
         and exists(select from public.catalog_products p where p.organization_id=input_org and p.brand_id=brand and p.product_code=target_code)
         and not exists(select from public.catalog_product_relations r where r.organization_id=input_org and r.catalog_product_id=card.id
           and r.relation_type in ('replacement','replaced_by'))
         and exists(select from public.catalog_brand_job_items i join public.catalog_brand_jobs j on j.id=i.job_id and j.organization_id=i.organization_id
            where i.organization_id=input_org and i.product_code=target_code and i.state='reviewed' and j.status='reviewed'
            and j.mode='stage' and j.updated_at>=now()-interval '30 days'
            and j.manifest @> '{"adapter":"victor-reinz-spareto-exact-review.v1","brand":"Victor Reinz","source_key":"spareto_victor_reinz_product_catalog"}'
            and i.observation @> '{"brand":"Victor Reinz","sourceKey":"spareto_victor_reinz_product_catalog","canonicalWrite":false}'
            and i.observation->>'code'=target_code and i.observation->>'sourceUrl'=target_url
            and upper(i.observation->>'sourceBrand')='VICTOR REINZ' and not (i.observation ? 'unavailable')
            and i.observation->>'fingerprint' ~ '^[a-f0-9]{64}$')
      then
        insert into public.catalog_product_source_records(
          organization_id,catalog_product_id,source_key,source_url,source_product_id,source_product_type,payload_fingerprint)
        values(input_org,card.id,policies->>'replacement_code',product_url,card.product_code,'verified_replacement',fingerprint)
        on conflict(organization_id,catalog_product_id,source_key,payload_fingerprint) do nothing;
        select s.id into strict source_record from public.catalog_product_source_records s
        where s.organization_id=input_org and s.catalog_product_id=card.id
          and s.source_key=policies->>'replacement_code' and s.payload_fingerprint=fingerprint;
        insert into public.catalog_product_relations(organization_id,catalog_product_id,relation_type,related_brand,related_product_code,source_record_id,relation_fingerprint)
        values(input_org,card.id,'replaced_by','Victor Reinz',target_code,source_record,
          encode(sha256(convert_to('replaced_by:Victor Reinz:'||target_code,'UTF8')),'hex'));
        insert into catalog_enrichment_internal.evidence(organization_id,brand_id,product_id,product_code,field_name,outcome,
          observed_value,applied_value,source_type,source_reference,job_id,fingerprint,receipt_key)
        values(input_org,brand,card.id,card.product_code,'replacement_code','applied',to_jsonb(target_code),to_jsonb(target_code),
          policies->>'replacement_code',product_url||' | '||target_url,candidate.job_id,fingerprint,
          'victor-reinz-auto:'||candidate.job_id||':'||card.id||':replacement_code');
        applied := applied+1;
      end if;

      insert into catalog_enrichment_internal.victor_reinz_publication_receipts(job_id,item_index,product_id,applied_fields,image_status)
      values(candidate.job_id,candidate.item_index,card.id,applied,image_status);
      fields := fields+applied;
      if applied>0 then cards := cards+1; end if;
    exception when data_exception or integrity_constraint_violation or raise_exception then
      insert into catalog_enrichment_internal.victor_reinz_publication_receipts(job_id,item_index,product_id,applied_fields,failure_reason)
      values(candidate.job_id,candidate.item_index,candidate.product_id,0,sqlstate||':'||left(sqlerrm,140));
      blocked := blocked+1;
    end;
  end loop;
  return jsonb_build_object('status','ok','checked',checked,'cards',cards,'fields',fields,'blocked',blocked);
end;
$fn$;
revoke all on function catalog_enrichment_internal.publish_victor_reinz_review(uuid,integer) from public, anon, authenticated, service_role;
