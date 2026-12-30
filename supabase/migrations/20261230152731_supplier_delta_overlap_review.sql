-- Keep production merge overlap reviews on the existing authenticated action
-- queue while giving its full brand audit a database-side execution window.
create function supplier_price_ingestion_internal.is_production_delta_review(a supplier_price_ingestion_internal.admin_release_actions)
returns boolean language sql stable set search_path='' as $$
  select a.project_ref='zjgueqijumzlfioihnkt' and a.action='review'
    and a.request->>'action' in ('recheck','approve_overlap')
    and exists(select 1 from public.supplier_price_releases r where r.id=a.release_id
      and r.mode='merge' and r.organization_id=a.organization_id
      and r.supplier_id=a.supplier_id and r.brand_id=a.brand_id)
$$;

create function supplier_price_ingestion_internal.run_production_delta_review(input_decision uuid)
returns void language plpgsql security definer set search_path='' as $$
declare a supplier_price_ingestion_internal.admin_release_actions; owner_id uuid:=gen_random_uuid();
begin
  select * into a from supplier_price_ingestion_internal.admin_release_actions
    where decision_id=input_decision for update;
  if found and a.status='queued' and supplier_price_ingestion_internal.is_production_delta_review(a) then
    update supplier_price_ingestion_internal.admin_release_actions set
      status='running',lease_owner=owner_id,lease_expires_at=clock_timestamp()+interval '10 minutes',
      attempt=attempt+1,updated_at=now() where decision_id=input_decision;
    perform set_config('request.jwt.claims','{"role":"service_role"}',true);
    begin
      -- The existing worker revalidates the actual submitter's session,
      -- immutable fingerprints, organization locks and previous publication.
      perform public.execute_supplier_release_action(a.project_ref,a.decision_id,owner_id);
    exception when others or query_canceled then
      perform public.fail_supplier_release_action(a.project_ref,a.decision_id,owner_id,
        case when sqlstate='57014' then 'ACTION_EXECUTION_TIMEOUT' else 'ACTION_EXECUTION_FAILED' end);
      raise log 'Production delta review % failed [%] %',a.decision_id,sqlstate,sqlerrm;
    end;
  end if;
  perform cron.unschedule('production-delta-review:'||input_decision::text);
end $$;

create function supplier_price_ingestion_internal.schedule_production_delta_review()
returns trigger language plpgsql security definer set search_path='' as $$
begin
  if supplier_price_ingestion_internal.is_production_delta_review(new) then
    perform cron.schedule('production-delta-review:'||new.decision_id::text,'5 seconds',
      format('set statement_timeout=%L; select supplier_price_ingestion_internal.run_production_delta_review(%L::uuid)',
        '8min',new.decision_id));
  end if;
  return new;
end $$;

create trigger schedule_production_delta_review after insert on supplier_price_ingestion_internal.admin_release_actions
  for each row execute function supplier_price_ingestion_internal.schedule_production_delta_review();

-- Existing replace-mode permission and publication checks remain in force.
do $patch$
declare definition text; revised text;
begin
  definition:=pg_get_functiondef('supplier_price_validation_internal.approve_overlap(supplier_price_ingestion_internal.admin_release_actions)'::regprocedure);
  revised:=replace(definition,
    $old$or r.mode is distinct from 'replace' or r.validated_at is null$old$,
    $new$or (r.mode is distinct from 'replace' and not (
      supplier_price_ingestion_internal.is_production_delta_review(a) and exists(
        select 1 from supplier_price_ingestion_internal.production_delta_control where singleton and enabled)))
    or r.validated_at is null$new$);
  if revised=definition then raise exception 'DELTA_OVERLAP_APPROVAL_DEFINITION_DRIFT'; end if;
  execute revised;

  definition:=pg_get_functiondef('public.get_supplier_release_action_evidence(text,uuid,uuid,uuid,bigint,bigint,uuid)'::regprocedure);
  revised:=replace(definition,
    $old$r.mode='replace' and r.error_code='CROSS_BRAND_BULK_OVERLAP'$old$,
    $new$(r.mode='replace' or (r.mode='merge' and input_project_ref='zjgueqijumzlfioihnkt'
      and exists(select 1 from supplier_price_ingestion_internal.production_delta_control where singleton and enabled)))
    and r.error_code='CROSS_BRAND_BULK_OVERLAP'$new$);
  if revised=definition then raise exception 'DELTA_OVERLAP_EVIDENCE_DEFINITION_DRIFT'; end if;
  execute revised;

  definition:=pg_get_functiondef('public.claim_supplier_release_action(text,uuid)'::regprocedure);
  revised:=replace(definition,
    $old$from supplier_price_ingestion_internal.admin_release_actions where project_ref=input_project_ref and (status='queued'$old$,
    $new$from supplier_price_ingestion_internal.admin_release_actions q
    where project_ref=input_project_ref and not supplier_price_ingestion_internal.is_production_delta_review(q)
      and (status='queued'$new$);
  if revised=definition then raise exception 'DELTA_OVERLAP_CLAIM_DEFINITION_DRIFT'; end if;
  execute revised;
end $patch$;

revoke all on function
  supplier_price_ingestion_internal.is_production_delta_review(supplier_price_ingestion_internal.admin_release_actions),
  supplier_price_ingestion_internal.run_production_delta_review(uuid),
  supplier_price_ingestion_internal.schedule_production_delta_review()
  from public,anon,authenticated,service_role;
