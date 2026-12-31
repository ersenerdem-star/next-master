-- An automatic final publication audit can invalidate a previously displayed
-- approval without changing the release. Surface that durable result so the
-- authenticated reviewer can use the existing fresh-evidence workflow.
create function supplier_price_ingestion_internal.production_delta_overlap_recheck_required(input_release uuid,input_revision bigint)
returns boolean language sql stable set search_path='' as $$
  select exists(
    select 1 from supplier_price_ingestion_internal.production_delta_jobs j
    join supplier_price_ingestion_internal.automatic_feed_intakes i on i.release_id=j.candidate_id
    where j.candidate_id=input_release and j.review_revision=input_revision and j.status='failed'
      and j.error_code='PRODUCTION_PUBLICATION_IDENTITY_NOT_CLEAR')
$$;
revoke all on function supplier_price_ingestion_internal.production_delta_overlap_recheck_required(uuid,bigint)
  from public,anon,authenticated,service_role;

do $migration$
declare definition text; revised text;
begin
  definition:=pg_get_functiondef('public.get_supplier_release_action_evidence(text,uuid,uuid,uuid,bigint,bigint,uuid)'::regprocedure);
  revised:=replace(definition,
    $old$  if r.total_rows>=50000 or r.brand_identity_audit->>'superadmin_overlap_approved'='true' then$old$,
    $new$  if supplier_price_ingestion_internal.production_delta_overlap_recheck_required(r.id,r.review_revision) then
    overlap_current:=false;
  elsif r.total_rows>=50000 or r.brand_identity_audit->>'superadmin_overlap_approved'='true' then$new$);
  if revised=definition then raise exception 'DELTA_OVERLAP_EVIDENCE_DEFINITION_CHANGED'; end if;
  execute revised;

  definition:=pg_get_functiondef('public.request_supplier_release_action(text,uuid,uuid,uuid,bigint,bigint,text,jsonb)'::regprocedure);
  revised:=replace(definition,
    $old$else not supplier_price_validation_internal.overlap_live_valid(r.id) end))$old$,
    $new$else supplier_price_ingestion_internal.production_delta_overlap_recheck_required(r.id,r.review_revision)
       or not supplier_price_validation_internal.overlap_live_valid(r.id) end))$new$);
  if revised=definition then raise exception 'DELTA_OVERLAP_RECHECK_DEFINITION_CHANGED'; end if;
  execute revised;
end $migration$;
