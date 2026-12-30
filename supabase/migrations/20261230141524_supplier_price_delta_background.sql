-- The browser registers an explicit administrator decision. Expensive snapshot
-- materialization runs once in staging, outside the HTTP request lifetime.
alter function public.decide_supplier_price_delta_staging(uuid,uuid,text,uuid,uuid,bigint,bigint,uuid)
  set schema supplier_price_ingestion_internal;
alter function supplier_price_ingestion_internal.decide_supplier_price_delta_staging(uuid,uuid,text,uuid,uuid,bigint,bigint,uuid)
  rename to apply_staging_delta_decision;
revoke all on function supplier_price_ingestion_internal.apply_staging_delta_decision(uuid,uuid,text,uuid,uuid,bigint,bigint,uuid)
  from public,anon,authenticated,service_role;
alter function supplier_price_ingestion_internal.apply_staging_delta_decision(uuid,uuid,text,uuid,uuid,bigint,bigint,uuid)
  set statement_timeout to '8min';

create table supplier_price_ingestion_internal.staging_delta_jobs (
  id uuid primary key,
  candidate_id uuid not null references public.supplier_price_releases(id),
  actor_id uuid not null,
  session_id uuid not null,
  token_iat bigint not null,
  token_exp bigint not null,
  baseline_id uuid,
  previous_publication_id uuid,
  review_revision bigint not null,
  missing_count bigint not null,
  approval_id uuid,
  status text not null default 'queued' check(status in ('queued','completed','failed')),
  receipt jsonb,
  error_code text,
  created_at timestamptz not null default now(),
  finished_at timestamptz
);
alter table supplier_price_ingestion_internal.staging_delta_jobs enable row level security;
revoke all on supplier_price_ingestion_internal.staging_delta_jobs from public,anon,authenticated,service_role;
create unique index staging_delta_jobs_one_pending
  on supplier_price_ingestion_internal.staging_delta_jobs(candidate_id) where status='queued';

create function supplier_price_ingestion_internal.run_staging_delta_job(input_id uuid)
returns void language plpgsql security definer set search_path='' as $$
declare job supplier_price_ingestion_internal.staging_delta_jobs; result jsonb; failure text; org uuid;
begin
  select * into job from supplier_price_ingestion_internal.staging_delta_jobs where id=input_id for update;
  if not found or job.status<>'queued' then
    perform cron.unschedule('staging-delta:'||input_id::text);
    return;
  end if;
  begin
    select organization_id into strict org from public.supplier_price_releases where id=job.candidate_id;
    perform supplier_price_ingestion_internal.admin_action_session(job.actor_id,org,job.session_id,job.token_iat,job.token_exp);
    perform set_config('request.jwt.claims',jsonb_build_object('role','authenticated','sub',job.actor_id,
      'session_id',job.session_id,'iat',job.token_iat,'exp',job.token_exp)::text,true);
    result:=supplier_price_ingestion_internal.apply_staging_delta_decision(job.candidate_id,job.id,'publish',
      job.baseline_id,job.previous_publication_id,job.review_revision,job.missing_count,job.approval_id);
    if result->'published' is distinct from 'true'::jsonb then raise exception 'STAGING_PUBLICATION_RECEIPT_INVALID'; end if;
    perform supplier_price_ingestion_internal.admin_action_session(job.actor_id,org,job.session_id,job.token_iat,job.token_exp);
    update supplier_price_ingestion_internal.staging_delta_jobs set status='completed',receipt=result,finished_at=clock_timestamp()
      where id=input_id;
  exception when query_canceled or others then
    failure:=case when sqlstate='57014' then 'STAGING_PUBLICATION_TIMEOUT'
      when sqlstate='P0001' and sqlerrm ~ '^(STAGING_PUBLICATION_|ACTION_|PRODUCTION_PUBLICATION_)[A-Z0-9_]+$' then sqlerrm
      else 'STAGING_PUBLICATION_JOB_FAILED' end;
    update supplier_price_ingestion_internal.staging_delta_jobs set status='failed',error_code=failure,finished_at=clock_timestamp()
      where id=input_id;
    raise log 'Staging delta job % failed [%] %',input_id,sqlstate,sqlerrm;
  end;
  perform cron.unschedule('staging-delta:'||input_id::text);
end $$;
revoke all on function supplier_price_ingestion_internal.run_staging_delta_job(uuid)
  from public,anon,authenticated,service_role;

create function public.decide_supplier_price_delta_staging(
  input_candidate uuid,input_decision uuid,input_action text,input_baseline uuid,input_previous_publication uuid,
  input_revision bigint,input_missing_count bigint,input_approval uuid default null
)
returns jsonb language plpgsql security definer set search_path='' set statement_timeout='15s' as $$
declare r public.supplier_price_releases; b record; job supplier_price_ingestion_internal.staging_delta_jobs;
begin
  if input_action='approve_removals' then
    return supplier_price_ingestion_internal.apply_staging_delta_decision(input_candidate,input_decision,input_action,
      input_baseline,input_previous_publication,input_revision,input_missing_count,input_approval);
  end if;
  if input_decision is null or input_revision is null or input_missing_count is null
    or input_action is distinct from 'publish' then raise exception 'ACTION_INPUT_INVALID'; end if;
  r:=supplier_price_ingestion_internal.staging_delta_candidate(input_candidate);
  select * into job from supplier_price_ingestion_internal.staging_delta_jobs where id=input_decision;
  if found then
    if job.actor_id<>auth.uid() or job.candidate_id<>r.id or job.baseline_id is distinct from input_baseline
      or job.previous_publication_id is distinct from input_previous_publication or job.review_revision<>input_revision
      or job.missing_count<>input_missing_count or job.approval_id is distinct from input_approval
    then raise exception 'ACTION_DECISION_CONFLICT'; end if;
    if job.status='completed' then return job.receipt||jsonb_build_object('replayed',true); end if;
    if job.status='failed' then raise exception '%',job.error_code; end if;
    return jsonb_build_object('decisionId',input_decision,'published',false,'status','queued');
  end if;
  select * into b from supplier_price_ingestion_internal.staging_delta_base(r);
  if b.baseline_id is distinct from input_baseline or b.publication_id is distinct from input_previous_publication
    or r.review_revision<>input_revision then raise exception 'STAGING_PUBLICATION_STALE_REVIEW'; end if;
  if b.preserve_missing and input_approval is not null then raise exception 'STAGING_PUBLICATION_REMOVALS_NOT_APPROVED'; end if;
  insert into supplier_price_ingestion_internal.staging_delta_jobs(id,candidate_id,actor_id,session_id,token_iat,token_exp,
    baseline_id,previous_publication_id,review_revision,missing_count,approval_id)
  values(input_decision,r.id,auth.uid(),(auth.jwt()->>'session_id')::uuid,(auth.jwt()->>'iat')::bigint,(auth.jwt()->>'exp')::bigint,
    input_baseline,input_previous_publication,input_revision,input_missing_count,input_approval);
  perform cron.schedule('staging-delta:'||input_decision::text,'5 seconds',
    format('set statement_timeout = %L; select supplier_price_ingestion_internal.run_staging_delta_job(%L::uuid)','8min',input_decision));
  return jsonb_build_object('decisionId',input_decision,'published',false,'status','queued');
end $$;
revoke all on function public.decide_supplier_price_delta_staging(uuid,uuid,text,uuid,uuid,bigint,bigint,uuid)
  from public,anon,authenticated,service_role;
grant execute on function public.decide_supplier_price_delta_staging(uuid,uuid,text,uuid,uuid,bigint,bigint,uuid) to authenticated;
