-- Automatic feed jobs can arrive together. Keep their sealed review and
-- let the existing cron job retry while another publisher owns the locks.
do $migration$
declare
  definition text := pg_get_functiondef('supplier_price_ingestion_internal.run_production_delta_job(uuid)'::regprocedure);
  revised text;
  before_auth text := $old$    perform supplier_price_ingestion_internal.admin_action_session(job.actor_id,org,job.session_id,job.token_iat,job.token_exp);
    perform set_config$old$;
  after_lock text := $old$  exception when query_canceled or others then
    failure:=case when sqlstate='57014' then 'PRODUCTION_PUBLICATION_TIMEOUT'$old$;
begin
  if position(before_auth in definition)=0 or position(after_lock in definition)=0 then
    raise exception 'PRODUCTION_DELTA_WORKER_DEFINITION_CHANGED';
  end if;
  revised:=replace(definition,before_auth,$new$    perform supplier_price_ingestion_internal.admin_action_session(job.actor_id,org,job.session_id,job.token_iat,job.token_exp);
    defer_contention := job.created_at + interval '10 minutes' > clock_timestamp()
      and exists(select 1 from supplier_price_ingestion_internal.automatic_feed_intakes i
        where i.stage_release_id=job.id and i.release_id=job.candidate_id
          and i.provider in ('Romany','Leyo'));
    if defer_contention then
      if not pg_try_advisory_xact_lock(hashtextextended('supplier-price-publication:'||org::text,0))
        or not pg_try_advisory_xact_lock(hashtextextended('supplier-price-identity:'||org::text,0)) then
        return;
      end if;
    end if;
    perform set_config$new$);
  revised:=replace(revised,after_lock,$new$  exception when query_canceled or others then
    if sqlstate='55P03' and defer_contention then return; end if;
    failure:=case when sqlstate='57014' then 'PRODUCTION_PUBLICATION_TIMEOUT'$new$);
  revised:=replace(revised,'failure text; org uuid;','failure text; org uuid; defer_contention boolean := false;');
  if position('defer_contention boolean := false' in revised)=0 then
    raise exception 'PRODUCTION_DELTA_WORKER_DECLARATION_CHANGED';
  end if;
  execute revised;
end $migration$;
