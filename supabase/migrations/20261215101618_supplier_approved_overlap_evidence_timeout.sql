-- Keep evidence reads bounded after an explicit overlap approval. Publication still
-- revalidates the current source, approval, row and catalogue fingerprints in the worker.
do $migration$
declare
  definition text;
  marker constant text := $old$if r.total_rows>=50000 then
    overlap_current:=supplier_price_validation_internal.large_overlap_approval_displayable($old$;
begin
  definition := pg_get_functiondef('public.get_supplier_release_action_evidence(text,uuid,uuid,uuid,bigint,bigint,uuid)'::regprocedure);
  if position(marker in definition)=0 then
    raise exception 'SUPPLIER_APPROVED_OVERLAP_EVIDENCE_DEFINITION_DRIFT';
  end if;
  definition := replace(definition, marker, $new$if r.total_rows>=50000 or r.brand_identity_audit->>'superadmin_overlap_approved'='true' then
    overlap_current:=supplier_price_validation_internal.large_overlap_approval_displayable($new$);
  execute definition;
end
$migration$;
