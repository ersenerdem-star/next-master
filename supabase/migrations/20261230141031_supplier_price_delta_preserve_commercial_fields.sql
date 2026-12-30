-- Stage derived commercial fields under the verified candidate's policy.
CREATE OR REPLACE FUNCTION supplier_price_ingestion_internal.guard_commercial_release_row()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare v_policy text;v_source_date date;
begin
 select c.policy into v_policy from supplier_price_ingestion_internal.source_compatibility_receipts c where c.release_id=new.release_id;
 if not found then
  select c.policy into v_policy from supplier_price_ingestion_internal.source_compatibility_receipts c
   where c.release_id=supplier_price_ingestion_internal.staging_delta_snapshot_source(new.release_id);
 end if;
 if v_policy='supplier-price-commercial-fields-v2' then
  if new.commercial_policy is distinct from v_policy then raise exception 'SUPPLIER_COMMERCIAL_V2_STAGE_REQUIRED';end if;
  if new.valid_to is not null then
   select r.source_date into v_source_date from public.supplier_price_releases r where r.id=new.release_id;
   if coalesce(new.valid_from,v_source_date) is null or new.valid_to<coalesce(new.valid_from,v_source_date)
   then raise exception 'SUPPLIER_COMMERCIAL_VALID_TO_RANGE';end if;
  end if;
 elsif new.commercial_policy is not null or new.stock_qty is not null or new.order_multiple is not null or new.valid_to is not null then
  raise exception 'SOURCE_COMPATIBILITY_V2_REQUIRED';
 end if;
 return new;
end $function$;

CREATE OR REPLACE FUNCTION public.decide_supplier_price_delta_staging(input_candidate uuid, input_decision uuid, input_action text, input_baseline uuid, input_previous_publication uuid, input_revision bigint, input_missing_count bigint, input_approval uuid DEFAULT NULL::uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
 SET statement_timeout TO '50s'
 SET lock_timeout TO '3s'
AS $function$
declare r public.supplier_price_releases; b record; stats record;
  d supplier_price_ingestion_internal.staging_delta_decisions;
  approval supplier_price_ingestion_internal.staging_delta_decisions;
  current_snapshot uuid; publication uuid; version bigint; expected_rows bigint; inserted_rows bigint;
  identity_audit jsonb; removed bigint:=0;
begin
  if input_decision is null or input_revision is null or input_missing_count is null
    or input_action is null or input_action not in ('approve_removals','publish')
    or (input_action='approve_removals' and input_approval is not null)
  then raise exception 'ACTION_INPUT_INVALID'; end if;
  r:=supplier_price_ingestion_internal.staging_delta_candidate(input_candidate);
  perform pg_advisory_xact_lock(hashtextextended('supplier-price-production-decision:'||input_decision::text,0));
  perform pg_advisory_xact_lock(hashtextextended('supplier-price-publication:'||r.organization_id::text,0));
  perform pg_advisory_xact_lock(hashtextextended('supplier-price-identity:'||r.organization_id::text,0));
  perform 1 from public.supplier_price_releases where id=input_candidate for update;
  r:=supplier_price_ingestion_internal.staging_delta_candidate(input_candidate);
  select * into d from supplier_price_ingestion_internal.staging_delta_decisions where id=input_decision;
  if found then
    if d.candidate_id<>r.id or d.actor_id<>auth.uid() or d.action<>input_action or d.review_revision<>input_revision
      or d.baseline_id is distinct from input_baseline or d.previous_publication_id is distinct from input_previous_publication
      or d.approval_id is distinct from input_approval
      or d.reviewed_missing<>input_missing_count
    then raise exception 'ACTION_DECISION_CONFLICT'; end if;
    return jsonb_build_object('decisionId',d.id,'published',d.publication_id is not null,
      'publicationId',d.publication_id,'removed',d.affected_removals,'replayed',true);
  end if;
  select * into b from supplier_price_ingestion_internal.staging_delta_base(r);
  if b.baseline_id is distinct from input_baseline or b.publication_id is distinct from input_previous_publication
    or r.review_revision<>input_revision then raise exception 'STAGING_PUBLICATION_STALE_REVIEW'; end if;
  if exists (select 1 from supplier_price_ingestion_internal.staging_delta_decisions
    where candidate_id=r.id and action='publish') then raise exception 'ACTION_DECISION_CONFLICT'; end if;
  select count(*) filter(where change='missing') missing,
    count(*) filter(where after_id is not null) incoming,count(*) filter(where change='currency') currency,
    count(*) filter(where change in ('added','changed')) changes,count(*) as rows,count(distinct code) as unique_codes
  into stats from supplier_price_ingestion_internal.staging_delta_rows(b.baseline_id,r.id);
  if stats.missing<>input_missing_count then raise exception 'STAGING_PUBLICATION_STALE_REVIEW'; end if;
  if stats.currency<>0 or stats.incoming<>r.total_rows or stats.rows<>stats.unique_codes then
    raise exception 'STAGING_PUBLICATION_VALIDATION_NOT_CLEAR';
  end if;

  if input_action='approve_removals' then
    if b.preserve_missing or stats.missing=0 then raise exception 'STAGING_PUBLICATION_REMOVALS_NOT_ALLOWED'; end if;
    removed:=stats.missing;
  else
    if input_approval is not null then
      select * into approval from supplier_price_ingestion_internal.staging_delta_decisions where id=input_approval;
      if not found or b.preserve_missing or approval.action<>'approve_removals'
        or approval.candidate_id<>r.id or approval.baseline_id is distinct from b.baseline_id
        or approval.previous_publication_id is distinct from b.publication_id
        or approval.source_sha256<>r.source_file_sha256 or approval.review_revision<>r.review_revision
        or approval.affected_removals<>stats.missing then raise exception 'STAGING_PUBLICATION_REMOVALS_NOT_APPROVED'; end if;
      removed:=stats.missing;
    end if;
    if stats.changes+removed=0 then raise exception 'STAGING_PUBLICATION_NO_CHANGES'; end if;
    identity_audit:=supplier_price_validation_internal.cross_brand_audit(r.id);
    if identity_audit->'checked' is distinct from 'true'::jsonb
      or identity_audit->'review_required' is distinct from 'false'::jsonb then
      raise exception 'STAGING_PUBLICATION_IDENTITY_NOT_CLEAR';
    end if;
    current_snapshot:=gen_random_uuid();
    expected_rows:=stats.rows-removed;
    insert into public.supplier_price_releases(id,organization_id,supplier_id,brand_id,mode,status,source_date,source_file_path,source_file_sha256,
      total_rows,accepted_rows,processed_rows,current_cursor,source_verification_required,created_by,validated_at,
      published_at,brand_identity_audit,worker_version)
    values(current_snapshot,r.organization_id,r.supplier_id,r.brand_id,'merge','validated',r.source_date,'staging-delta/'||current_snapshot::text,
      encode(sha256(convert_to(r.source_file_sha256||':'||coalesce(b.baseline_id::text,'first')||':'||coalesce(input_approval::text,'preserve'),'UTF8')),'hex'),
      expected_rows,expected_rows,expected_rows,expected_rows,false,auth.uid(),now(),null,
      identity_audit,'staging-delta-v1');
    insert into supplier_price_ingestion_internal.staging_delta_snapshots(release_id,candidate_id,baseline_id,decision_id)
      values(current_snapshot,r.id,b.baseline_id,input_decision);
    -- Keep the previous commercial metadata on existing codes. The sole edit
    -- to an existing price row is the newly approved price.
    insert into public.supplier_price_release_rows(
      release_id,source_row_number,normalized_code,product_code,description,oem_no,ean,vehicle,vehicle_model,
      market_segment,dimensions,weight,description_tr,origin,tariff,image_url,buy_price,currency,moq,
      lead_time_days,notes,valid_from,row_status,stock_qty,order_multiple,valid_to,commercial_policy)
    select current_snapshot,row_number() over(order by x.code collate "C"),x.code,v.product_code,v.description,
      v.oem_no,v.ean,v.vehicle,v.vehicle_model,v.market_segment,v.dimensions,v.weight,v.description_tr,
      v.origin,v.tariff,v.image_url,coalesce(x.new_price,x.old_price),v.currency,v.moq,v.lead_time_days,
      v.notes,v.valid_from,'accepted',v.stock_qty,v.order_multiple,v.valid_to,v.commercial_policy
    from supplier_price_ingestion_internal.staging_delta_rows(b.baseline_id,r.id) x
    join public.supplier_price_release_rows v on v.id=coalesce(x.before_id,x.after_id)
    where x.change<>'missing' or removed=0;
    get diagnostics inserted_rows=row_count;
    if inserted_rows<>expected_rows then raise exception 'STAGING_PUBLICATION_VALIDATION_NOT_CLEAR'; end if;
    select coalesce(max(p.publication_version),0)+1 into version from public.supplier_price_publications p
      where p.organization_id=r.organization_id and p.supplier_id=r.supplier_id and p.brand_id=r.brand_id;
    insert into public.supplier_price_publications(release_id,organization_id,supplier_id,brand_id,status,publication_version,published_at)
      values(current_snapshot,r.organization_id,r.supplier_id,r.brand_id,'published',version,now()) returning id into publication;
    update public.supplier_price_releases set status='published',published_at=now(),updated_at=now() where id=current_snapshot;
    update public.supplier_price_publications set status='superseded',superseded_at=now() where id=b.publication_id;
    insert into public.supplier_current_price_pointers(organization_id,supplier_id,brand_id,publication_id,release_id,updated_at)
      values(r.organization_id,r.supplier_id,r.brand_id,publication,current_snapshot,now())
      on conflict(organization_id,supplier_id,brand_id) do update set
        publication_id=excluded.publication_id,release_id=excluded.release_id,updated_at=excluded.updated_at;
    insert into public.supplier_price_release_events(release_id,event_type,stage,status,total_rows,worker_version,error_message)
      values(current_snapshot,'staging_delta_published','publication','completed',expected_rows,'staging-delta-v1',
        'Staging delta decision '||input_decision::text);
  end if;
  insert into supplier_price_ingestion_internal.staging_delta_decisions(id,candidate_id,baseline_id,previous_publication_id,
    source_sha256,review_revision,actor_id,action,approval_id,reviewed_missing,affected_removals,publication_id)
  values(input_decision,r.id,b.baseline_id,b.publication_id,r.source_file_sha256,r.review_revision,auth.uid(),input_action,
    input_approval,input_missing_count,removed,publication);
  return jsonb_build_object('decisionId',input_decision,'published',publication is not null,
    'publicationId',publication,'removed',removed,'replayed',false);
end $function$;
