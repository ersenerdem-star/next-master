-- Execute in a rollback transaction against the staging test target only.
do $test$
declare
  org uuid:=gen_random_uuid(); actor uuid:=gen_random_uuid(); auth_session uuid:=gen_random_uuid();
  supplier uuid; brand uuid; base uuid; candidate uuid; ingest uuid; synthetic_path text;
  decision uuid; approval uuid; base_session uuid; base_publication uuid; base_path text; receipt jsonb; view_result jsonb; active_release uuid; tag text; idx integer;
  preserve boolean; totals integer; rows_written integer;
begin
  insert into public.organizations(id,name) values(org,'Rollback-only delta test');
  insert into auth.users(id) values(actor);
  insert into auth.sessions(id,user_id) values(auth_session,actor);
  insert into public.profiles(id,organization_id,email,role,is_active)
    values(actor,org,actor::text||'@fixture.invalid','admin',true);
  perform set_config('request.jwt.claims',jsonb_build_object('sub',actor,'role','authenticated',
    'session_id',auth_session,'iat',floor(extract(epoch from now())),'exp',floor(extract(epoch from now()))+3600)::text,true);
  insert into public.suppliers(organization_id,name) values(org,'Fixture supplier') returning id into supplier;
  for idx in 1..2 loop
    tag:='DELTAFIXTURE'||idx::text;
    preserve:=idx=1;
    insert into public.brands(organization_id,name) values(org,'Fixture brand '||idx::text) returning id into brand;
    base:=gen_random_uuid(); candidate:=gen_random_uuid(); ingest:=gen_random_uuid(); decision:=gen_random_uuid();
    base_session:=gen_random_uuid();
    base_path:=org::text||'/supplier-price/'||base_session::text||'/base.csv';
    synthetic_path:=org::text||'/supplier-price/'||ingest::text||'/fixture.csv';
    insert into public.supplier_price_releases(id,organization_id,supplier_id,brand_id,source_file_path,source_file_sha256,
      mode,status,source_date,total_rows,accepted_rows,processed_rows,current_cursor,source_verification_required,
      created_by,uploaded_at,validated_at)
    values(base,org,supplier,brand,base_path,repeat('a',64),'merge','validated',current_date-1,3,3,3,3,true,actor,now(),now()),
      (candidate,org,supplier,brand,synthetic_path,repeat('b',64),'merge','validated',current_date,3,3,3,3,true,actor,now(),now());
    insert into public.supplier_price_release_rows(release_id,source_row_number,normalized_code,product_code,
      buy_price,currency,moq,row_status,valid_from)
    values(base,1,tag||'KEEP',tag||'KEEP',10,'EUR',7,'accepted',current_date-1),
      (base,2,tag||'UPDATE',tag||'UPDATE',20,'EUR',9,'accepted',current_date-1),
      (base,3,tag||'MISSING',tag||'MISSING',30,'EUR',5,'accepted',current_date-1),
      (candidate,1,tag||'KEEP',tag||'KEEP',10,'EUR',1,'accepted',current_date),
      (candidate,2,tag||'UPDATE',tag||'UPDATE',21,'EUR',1,'accepted',current_date),
      (candidate,3,tag||'ADD',tag||'ADD',40,'EUR',2,'accepted',current_date);
    insert into public.supplier_price_upload_sessions(id,organization_id,release_id,idempotency_key,
      storage_bucket,storage_object_path,file_name,content_type,total_bytes,uploaded_bytes,checksum_sha256,status,expires_at)
    values(ingest,org,candidate,tag,'supplier-price-imports',synthetic_path,'fixture.csv','text/csv',12,12,repeat('b',64),'uploaded',now()+interval '1 day');
    insert into supplier_price_ingestion_internal.handoffs(session_id,release_id,organization_id,storage_bucket,
      source_path,source_sha256,source_bytes,total_rows,object_id,object_version,object_updated_at,workflow_id,queue_name,status)
    values(ingest,candidate,org,'supplier-price-imports',synthetic_path,repeat('b',64),12,3,gen_random_uuid(),
      'fixture',now(),'supplier-price-verified:v1:'||candidate,'supplier-price-verified-shadow','enqueued');
    insert into supplier_price_ingestion_internal.source_compatibility_receipts(release_id,handoff_id,organization_id,supplier_id,brand_id,source_path,source_sha256,source_bytes,total_rows,policy)
    select candidate,id,org,supplier,brand,synthetic_path,repeat('b',64),12,3,'supplier-price-commercial-fields-v1'
      from supplier_price_ingestion_internal.handoffs where release_id=candidate;
    insert into public.supplier_price_upload_sessions(id,organization_id,release_id,idempotency_key,
      storage_bucket,storage_object_path,file_name,content_type,total_bytes,uploaded_bytes,checksum_sha256,status,expires_at)
    values(base_session,org,base,tag||'BASE','supplier-price-imports',base_path,'base.csv','text/csv',12,12,repeat('a',64),'uploaded',now()+interval '1 day');
    insert into supplier_price_ingestion_internal.handoffs(session_id,release_id,organization_id,storage_bucket,
      source_path,source_sha256,source_bytes,total_rows,object_id,object_version,object_updated_at,workflow_id,queue_name,status)
    values(base_session,base,org,'supplier-price-imports',base_path,repeat('a',64),12,3,gen_random_uuid(),
      'fixture',now(),'supplier-price-verified:v1:'||base,'supplier-price-verified-shadow','enqueued');
    insert into supplier_price_ingestion_internal.source_compatibility_receipts(release_id,handoff_id,organization_id,supplier_id,brand_id,
      source_path,source_sha256,source_bytes,total_rows,policy)
    select base,id,org,supplier,brand,base_path,repeat('a',64),12,3,'supplier-price-commercial-fields-v1'
      from supplier_price_ingestion_internal.handoffs where release_id=base;
    insert into public.supplier_price_publications(release_id,organization_id,supplier_id,brand_id,status,publication_version,published_at)
      values(base,org,supplier,brand,'published',1,now()) returning id into base_publication;
    update public.supplier_price_releases set status='published',published_at=now() where id=base;
    insert into public.supplier_current_price_pointers(organization_id,supplier_id,brand_id,publication_id,release_id)
      values(org,supplier,brand,base_publication,base);
    insert into supplier_manual_price_internal.entries(organization_id,supplier_id,brand_id,product_code,exact_code,buy_price,valid_from,actor_id)
    values(org,supplier,brand,tag||'UPDATE',tag||'UPDATE',45,current_date,actor);
    if preserve then
      insert into supplier_price_ingestion_internal.production_delta_policies(candidate_id,baseline_publication_id,
        source_sha256,expected_added,expected_changed,expected_missing,preserve_missing)
      values(candidate,base_publication,repeat('b',64),1,1,1,true);
    end if;
    update public.profiles set role='viewer' where id=actor;
    begin
      perform public.preview_supplier_price_delta_production(candidate,null);
      raise exception 'viewer was permitted to review differences';
    exception when raise_exception then
      if sqlerrm<>'ACTION_ACTOR_DENIED' then raise; end if;
    end;
    update public.profiles set role='admin' where id=actor;
    view_result:=public.preview_supplier_price_delta_production(candidate,null);
    if (view_result->>'added')::int<>1 or (view_result->>'changed')::int<>1
      or (view_result->>'missing')::int<>1 or view_result->>'published'<>'false'
      or view_result->'missingRows'->0->>'code'<>tag||'MISSING'
      or exists(select 1 from public.supplier_current_price_pointers where organization_id=org and brand_id=brand and release_id<>base)
    then raise exception 'preview altered the pointer or returned wrong differences: %',view_result; end if;

    begin
      perform supplier_price_ingestion_internal.apply_production_delta_decision(candidate,gen_random_uuid(),'publish',gen_random_uuid(),base_publication,0,1,null);
      raise exception 'stale comparison was accepted';
    exception when raise_exception then
      if sqlerrm<>'PRODUCTION_PUBLICATION_STALE_REVIEW' then raise; end if;
    end;
    begin
      perform supplier_price_ingestion_internal.apply_production_delta_decision(candidate,gen_random_uuid(),'publish',base,base_publication,0,1,gen_random_uuid());
      raise exception 'forged removal approval was accepted';
    exception when raise_exception then
      if sqlerrm<>'PRODUCTION_PUBLICATION_REMOVALS_NOT_APPROVED' then raise; end if;
    end;
    approval:=null;
    if preserve then
      begin
        perform supplier_price_ingestion_internal.apply_production_delta_decision(candidate,gen_random_uuid(),'approve_removals',base,base_publication,0,1,null);
        raise exception 'protected removals were approved';
      exception when raise_exception then
        if sqlerrm<>'PRODUCTION_PUBLICATION_REMOVALS_NOT_ALLOWED' then raise; end if;
      end;
    else
      approval:=gen_random_uuid();
      receipt:=supplier_price_ingestion_internal.apply_production_delta_decision(candidate,approval,'approve_removals',base,base_publication,0,1,null);
      if receipt->>'published'<>'false' or exists(select 1 from public.supplier_current_price_pointers
        where organization_id=org and brand_id=brand and release_id<>base) then raise exception 'removal approval published a list'; end if;
    end if;
    if preserve then
      receipt:=public.decide_supplier_price_delta_production(candidate,gen_random_uuid(),'publish',base,base_publication,0,1,null);
      if receipt->>'status'<>'queued' or receipt->>'published'<>'false' then
        raise exception 'background publication was not safely queued';
      end if;
    end if;
    -- Call the transactional worker directly for the synthetic fixture. The
    -- enclosing rollback also removes the queued job before cron can see it.
    receipt:=supplier_price_ingestion_internal.apply_production_delta_decision(candidate,decision,'publish',base,base_publication,0,1,approval);
    if receipt->>'published'<>'true' or (receipt->>'removed')::int<>(case when preserve then 0 else 1 end)
    then raise exception 'wrong publication receipt: %',receipt; end if;
    select release_id into active_release from public.supplier_current_price_pointers where organization_id=org and brand_id=brand;
    select count(*) into rows_written from public.supplier_price_release_rows where release_id=active_release;
    totals:=case when preserve then 4 else 3 end;
    if rows_written<>totals or not exists (select 1 from public.supplier_price_release_rows where release_id=active_release and normalized_code=tag||'UPDATE' and buy_price=21 and moq=9)
      or not exists (select 1 from public.supplier_price_release_rows where release_id=active_release and normalized_code=tag||'KEEP' and buy_price=10 and moq=7)
      or not exists (select 1 from public.supplier_price_release_rows where release_id=active_release and normalized_code=tag||'ADD' and buy_price=40 and moq=2)
      or preserve is distinct from exists(select 1 from public.supplier_price_release_rows where release_id=active_release and normalized_code=tag||'MISSING' and buy_price=30)
    then raise exception 'active staged projection is wrong'; end if;
    if not exists(select 1 from supplier_manual_price_internal.entries where organization_id=org and brand_id=brand and exact_code=tag||'UPDATE' and active and buy_price=45)
    then raise exception 'manual price did not remain active'; end if;
    if supplier_price_ingestion_internal.apply_production_delta_decision(candidate,decision,'publish',base,base_publication,0,1,approval)->>'replayed'<>'true'
    then raise exception 'retry did not replay the receipt'; end if;
  end loop;
end $test$;
select 'delta_insert_update_preserve_separate_approval_and_replay_passed' result;
