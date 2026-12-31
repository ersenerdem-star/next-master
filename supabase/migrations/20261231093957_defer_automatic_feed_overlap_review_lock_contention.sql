-- Serialize human decisions on automatically ingested files with the other
-- production price jobs. The already-scheduled cron retry retains the decision.
do $migration$
declare
  definition text := pg_get_functiondef('supplier_price_ingestion_internal.run_production_delta_review(uuid)'::regprocedure);
  marker text := $old$  if found and a.status='queued' and supplier_price_ingestion_internal.is_production_delta_review(a) then
    update supplier_price_ingestion_internal.admin_release_actions set$old$;
begin
  if position(marker in definition)=0 then raise exception 'PRODUCTION_DELTA_REVIEW_DEFINITION_CHANGED'; end if;
  execute replace(definition,marker,$new$  if found and a.status='queued' and supplier_price_ingestion_internal.is_production_delta_review(a) then
    if a.created_at + interval '10 minutes' > clock_timestamp()
      and exists(select 1 from supplier_price_ingestion_internal.automatic_feed_intakes i
        where i.release_id=a.release_id and i.provider in ('Romany','Leyo')) then
      if not pg_try_advisory_xact_lock(hashtextextended('supplier-price-publication:'||a.organization_id::text,0))
        or not pg_try_advisory_xact_lock(hashtextextended('supplier-price-identity:'||a.organization_id::text,0)) then
        return;
      end if;
    end if;
    update supplier_price_ingestion_internal.admin_release_actions set$new$);
end $migration$;
