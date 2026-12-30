-- Add a separate production merge path without changing full-list publication.
-- No publication or decision is inserted by this migration.
create table supplier_price_ingestion_internal.production_delta_control (
  singleton boolean primary key default true check(singleton),
  enabled boolean not null default false
);
insert into supplier_price_ingestion_internal.production_delta_control(singleton) values(true);
create table supplier_price_ingestion_internal.production_delta_policies (
  candidate_id uuid primary key references public.supplier_price_releases(id),
  baseline_publication_id uuid not null references public.supplier_price_publications(id),
  source_sha256 text not null check(source_sha256 ~ '^[a-f0-9]{64}$'),
  expected_added bigint not null check(expected_added>=0),
  expected_changed bigint not null check(expected_changed>=0),
  expected_missing bigint not null check(expected_missing>=0),
  preserve_missing boolean not null default true
);
create table supplier_price_ingestion_internal.production_delta_decisions (
  id uuid primary key,
  candidate_id uuid not null references public.supplier_price_releases(id),
  baseline_id uuid references public.supplier_price_releases(id),
  previous_publication_id uuid,
  source_sha256 text not null,
  review_revision bigint not null,
  actor_id uuid not null,
  action text not null check(action in ('approve_removals','publish')),
  approval_id uuid references supplier_price_ingestion_internal.production_delta_decisions(id),
  reviewed_missing bigint not null check(reviewed_missing>=0),
  affected_removals bigint not null check(affected_removals between 0 and reviewed_missing),
  publication_id uuid references public.supplier_price_publications(id),
  created_at timestamptz not null default now(),
  check((action='publish')=(publication_id is not null)),
  check(action='publish' or (approval_id is null and affected_removals>0))
);
create unique index production_delta_once_published
  on supplier_price_ingestion_internal.production_delta_decisions(candidate_id) where action='publish';
create table supplier_price_ingestion_internal.production_delta_snapshots (
  release_id uuid primary key references public.supplier_price_releases(id),
  candidate_id uuid not null unique references public.supplier_price_releases(id),
  baseline_id uuid references public.supplier_price_releases(id),
  decision_id uuid not null unique
);
create table supplier_price_ingestion_internal.production_delta_jobs (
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
create unique index production_delta_jobs_one_pending
  on supplier_price_ingestion_internal.production_delta_jobs(candidate_id) where status='queued';
do $acl$
declare name text;
begin
  foreach name in array array['control','policies','decisions','snapshots','jobs'] loop
    execute format('alter table supplier_price_ingestion_internal.%I enable row level security','production_delta_'||name);
    execute format('revoke all on supplier_price_ingestion_internal.%I from public,anon,authenticated,service_role','production_delta_'||name);
  end loop;
end $acl$;

CREATE OR REPLACE FUNCTION supplier_price_ingestion_internal.production_delta_candidate(input_candidate uuid)
 RETURNS supplier_price_releases
 LANGUAGE plpgsql
 SET search_path TO ''
AS $function$
declare r public.supplier_price_releases;
begin
  if not exists (select 1 from supplier_price_ingestion_internal.admin_release_action_control
      where singleton and enabled and expected_project_ref='zjgueqijumzlfioihnkt')
    or not exists (select 1 from supplier_price_ingestion_internal.production_delta_control where singleton and enabled) then
    raise exception 'PRODUCTION_PUBLICATION_NOT_ENABLED';
  end if;
  if not exists (select 1 from supplier_price_ingestion_internal.production_publication_control
    where singleton and enabled and expected_project_ref='zjgueqijumzlfioihnkt') then
    raise exception 'PRODUCTION_PUBLICATION_NOT_ENABLED';
  end if;
  if auth.uid() is null then raise exception 'ACTION_SESSION_DENIED'; end if;
  select * into r from public.supplier_price_releases where id=input_candidate;
  if not found then raise exception 'ACTION_SCOPE_DENIED'; end if;
  perform supplier_price_ingestion_internal.admin_action_session(auth.uid(),r.organization_id,
    (auth.jwt()->>'session_id')::uuid,(auth.jwt()->>'iat')::bigint,(auth.jwt()->>'exp')::bigint);
  if r.mode is distinct from 'merge' or r.status is distinct from 'validated'
    or r.source_date is null or r.validated_at is null or r.error_code is not null or r.total_rows <= 0
    or r.accepted_rows<>r.total_rows or r.processed_rows<>r.total_rows or r.current_cursor<>r.total_rows
    or r.rejected_rows<>0 or r.warning_rows<>0 or r.conflict_rows<>0
    or not supplier_price_ingestion_internal.admin_action_source_verified(r.id)
  then raise exception 'PRODUCTION_PUBLICATION_RELEASE_NOT_VALIDATED'; end if;
  return r;
end $function$;

create function supplier_price_ingestion_internal.production_delta_base(r public.supplier_price_releases)
returns table(baseline_id uuid,publication_id uuid,preserve_missing boolean)
language plpgsql stable set search_path='' as $$
declare policy supplier_price_ingestion_internal.production_delta_policies;
begin
  select * into policy from supplier_price_ingestion_internal.production_delta_policies where candidate_id=r.id;
  select p.release_id,p.publication_id into baseline_id,publication_id
    from public.supplier_current_price_pointers p
    join public.supplier_price_publications pub on pub.id=p.publication_id and pub.release_id=p.release_id and pub.status='published'
    where p.organization_id=r.organization_id and p.supplier_id=r.supplier_id and p.brand_id=r.brand_id;
  if not found and (
    exists (select 1 from public.supplier_current_price_pointers p where p.organization_id=r.organization_id and p.supplier_id=r.supplier_id and p.brand_id=r.brand_id)
    or exists (select 1 from public.supplier_prices p where p.organization_id=r.organization_id and p.supplier_id=r.supplier_id and p.brand_id=r.brand_id and p.is_active)
    or exists (select 1 from public.supplier_price_publications p where p.organization_id=r.organization_id and p.supplier_id=r.supplier_id and p.brand_id=r.brand_id)
  ) then raise exception 'PRODUCTION_PUBLICATION_BASELINE_NOT_VERIFIED'; end if;
  if baseline_id is not null and exists (select 1 from public.supplier_price_releases b
    where b.id=baseline_id and b.source_date>r.source_date) then raise exception 'PRODUCTION_PUBLICATION_STALE_BASELINE'; end if;
  if policy.candidate_id is not null and (policy.baseline_publication_id is distinct from publication_id
    or policy.source_sha256 is distinct from r.source_file_sha256) then raise exception 'PRODUCTION_PUBLICATION_STALE_BASELINE'; end if;
  preserve_missing:=coalesce(policy.preserve_missing,false);
  return next;
end $$;

CREATE OR REPLACE FUNCTION supplier_price_ingestion_internal.production_delta_rows(input_base uuid, input_candidate uuid)
 RETURNS TABLE(code text, before_id bigint, after_id bigint, old_price numeric, new_price numeric, change text)
 LANGUAGE sql
 STABLE
 SET search_path TO ''
AS $function$
  with a as (select id,normalized_code,buy_price,currency from public.supplier_price_release_rows
    where release_id=input_base and row_status='accepted'),
  b as (select id,normalized_code,buy_price,currency from public.supplier_price_release_rows
    where release_id=input_candidate and row_status='accepted')
  select normalized_code,a.id,b.id,a.buy_price,b.buy_price,
    case when a.id is null then 'added' when b.id is null then 'missing'
      when a.currency is distinct from b.currency then 'currency'
      when a.buy_price is distinct from b.buy_price then 'changed' else 'unchanged' end
  from a full join b using(normalized_code)
$function$;

CREATE OR REPLACE FUNCTION public.preview_supplier_price_delta_production(input_candidate uuid, input_missing_after text DEFAULT NULL::text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
 SET statement_timeout TO '15s'
AS $function$
declare r public.supplier_price_releases; b record; result jsonb; missing jsonb;
begin
  r:=supplier_price_ingestion_internal.production_delta_candidate(input_candidate);
  select * into b from supplier_price_ingestion_internal.production_delta_base(r);
  select jsonb_build_object('added',count(*) filter(where change='added'),
    'changed',count(*) filter(where change='changed'),'missing',count(*) filter(where change='missing'),
    'unchanged',count(*) filter(where change='unchanged'),'currencyConflicts',count(*) filter(where change='currency'))
  into result from supplier_price_ingestion_internal.production_delta_rows(b.baseline_id,r.id);
  select coalesce(jsonb_agg(jsonb_build_object('code',code,'price',old_price) order by code collate "C"),'[]'::jsonb)
    into missing from (select code,old_price
      from supplier_price_ingestion_internal.production_delta_rows(b.baseline_id,r.id)
      where change='missing' and (input_missing_after is null or code collate "C" > input_missing_after collate "C")
      order by code collate "C" limit 100) m;
  return result || jsonb_build_object('candidateId',r.id,'baselineId',b.baseline_id,'previousPublicationId',b.publication_id,
    'reviewRevision',r.review_revision,'preserveMissing',b.preserve_missing,'missingRows',missing,'published',exists(select 1 from supplier_price_ingestion_internal.production_delta_decisions d where d.candidate_id=r.id and d.action='publish'));
end $function$;

CREATE OR REPLACE FUNCTION supplier_price_ingestion_internal.production_delta_snapshot_source(input_release uuid)
 RETURNS uuid
 LANGUAGE sql
 STABLE
 SET search_path TO ''
AS $function$
  select d.candidate_id from supplier_price_ingestion_internal.production_delta_snapshots d
  join public.supplier_price_releases child on child.id=d.release_id
  join public.supplier_price_releases parent on parent.id=d.candidate_id
  where d.release_id=input_release and child.worker_version='production-delta-v1'
    and child.mode='merge' and parent.mode='merge'
    and child.organization_id=parent.organization_id and child.supplier_id=parent.supplier_id and child.brand_id=parent.brand_id
    and exists(select 1 from supplier_price_ingestion_internal.admin_release_action_control
      where singleton and enabled and expected_project_ref='zjgueqijumzlfioihnkt')
$function$;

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
   where c.release_id=supplier_price_ingestion_internal.production_delta_snapshot_source(new.release_id);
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

CREATE OR REPLACE FUNCTION supplier_price_ingestion_internal.guard_source_publication()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare r public.supplier_price_releases%rowtype;blocker text;
begin
 perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('supplier-price-publication:'||new.organization_id::text,0));
 select * into r from public.supplier_price_releases where id=new.release_id;
 if not found or r.organization_id is distinct from new.organization_id or r.supplier_id is distinct from new.supplier_id or r.brand_id is distinct from new.brand_id
 or r.status is distinct from 'validated' then raise exception 'PRODUCTION_PUBLICATION_SOURCE_INVALID';end if;
 blocker:=supplier_price_ingestion_internal.source_publication_blocker(coalesce(
   supplier_price_ingestion_internal.production_delta_snapshot_source(new.release_id),new.release_id));
 if blocker is not null then raise exception 'PRODUCTION_PUBLICATION_%',blocker;end if;
 return new;
end $function$;

CREATE OR REPLACE FUNCTION supplier_manual_price_internal.retire_published_entries()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare changed record;
begin
  if tg_op='UPDATE' and new.release_id is not distinct from old.release_id
     and new.publication_id is not distinct from old.publication_id then return null; end if;
  if not exists(select 1 from public.supplier_price_publications p
    where p.id=new.publication_id and p.release_id=new.release_id and p.organization_id=new.organization_id
      and p.supplier_id=new.supplier_id and p.brand_id=new.brand_id and p.status='published') then return null; end if;
  if supplier_price_ingestion_internal.production_delta_snapshot_source(new.release_id) is not null then return null; end if;
  for changed in
    update supplier_manual_price_internal.entries m
       set active=false,retired_at=clock_timestamp(),retired_by_publication_id=new.publication_id
     where m.organization_id=new.organization_id and m.supplier_id=new.supplier_id and m.brand_id=new.brand_id
       and m.active and exists (select 1 from public.supplier_price_release_rows r
         where r.release_id=new.release_id and r.row_status='accepted'
           and r.normalized_code=m.exact_code
           and r.normalized_code=public.normalize_catalog_product_code(r.product_code))
    returning m.*
  loop
    insert into supplier_manual_price_internal.events(entry_id,organization_id,actor_id,previous_value,new_value)
    values(changed.id,changed.organization_id,null,pg_catalog.to_jsonb(changed)||pg_catalog.jsonb_build_object('active',true,'retired_at',null,'retired_by_publication_id',null),pg_catalog.to_jsonb(changed));
  end loop;
  return null;
end;
$function$;

CREATE OR REPLACE FUNCTION supplier_price_ingestion_internal.apply_production_delta_decision(input_candidate uuid, input_decision uuid, input_action text, input_baseline uuid, input_previous_publication uuid, input_revision bigint, input_missing_count bigint, input_approval uuid DEFAULT NULL::uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
 SET statement_timeout TO '8min'
 SET lock_timeout TO '3s'
AS $function$
declare r public.supplier_price_releases; b record; stats record;
  d supplier_price_ingestion_internal.production_delta_decisions;
  approval supplier_price_ingestion_internal.production_delta_decisions;
  current_snapshot uuid; publication uuid; version bigint; expected_rows bigint; inserted_rows bigint;
  identity_audit jsonb; removed bigint:=0;
begin
  if input_decision is null or input_revision is null or input_missing_count is null
    or input_action is null or input_action not in ('approve_removals','publish')
    or (input_action='approve_removals' and input_approval is not null)
  then raise exception 'ACTION_INPUT_INVALID'; end if;
  r:=supplier_price_ingestion_internal.production_delta_candidate(input_candidate);
  perform pg_advisory_xact_lock(hashtextextended('supplier-price-production-decision:'||input_decision::text,0));
  perform pg_advisory_xact_lock(hashtextextended('supplier-price-publication:'||r.organization_id::text,0));
  perform pg_advisory_xact_lock(hashtextextended('supplier-price-identity:'||r.organization_id::text,0));
  perform 1 from public.supplier_price_releases where id=input_candidate for update;
  r:=supplier_price_ingestion_internal.production_delta_candidate(input_candidate);
  select * into d from supplier_price_ingestion_internal.production_delta_decisions where id=input_decision;
  if found then
    if d.candidate_id<>r.id or d.actor_id<>auth.uid() or d.action<>input_action or d.review_revision<>input_revision
      or d.baseline_id is distinct from input_baseline or d.previous_publication_id is distinct from input_previous_publication
      or d.approval_id is distinct from input_approval
      or d.reviewed_missing<>input_missing_count
    then raise exception 'ACTION_DECISION_CONFLICT'; end if;
    return jsonb_build_object('decisionId',d.id,'published',d.publication_id is not null,
      'publicationId',d.publication_id,'removed',d.affected_removals,'replayed',true);
  end if;
  select * into b from supplier_price_ingestion_internal.production_delta_base(r);
  if b.baseline_id is distinct from input_baseline or b.publication_id is distinct from input_previous_publication
    or r.review_revision<>input_revision then raise exception 'PRODUCTION_PUBLICATION_STALE_REVIEW'; end if;
  if exists (select 1 from supplier_price_ingestion_internal.production_delta_decisions
    where candidate_id=r.id and action='publish') then raise exception 'ACTION_DECISION_CONFLICT'; end if;
  select count(*) filter(where change='missing') missing,
    count(*) filter(where after_id is not null) incoming,count(*) filter(where change='currency') currency,
    count(*) filter(where change='added') added,count(*) filter(where change='changed') changed,
    count(*) filter(where change in ('added','changed')) changes,count(*) as rows,count(distinct code) as unique_codes
  into stats from supplier_price_ingestion_internal.production_delta_rows(b.baseline_id,r.id);
  if stats.missing<>input_missing_count then raise exception 'PRODUCTION_PUBLICATION_STALE_REVIEW'; end if;
  if exists (select 1 from supplier_price_ingestion_internal.production_delta_policies p where p.candidate_id=r.id
    and (p.expected_added<>stats.added or p.expected_changed<>stats.changed or p.expected_missing<>stats.missing))
  then raise exception 'PRODUCTION_PUBLICATION_STALE_REVIEW'; end if;
  if supplier_price_ingestion_internal.source_publication_blocker(r.id) is not null
  then raise exception 'PRODUCTION_PUBLICATION_SOURCE_INVALID'; end if;
  if stats.currency<>0 or stats.incoming<>r.total_rows or stats.rows<>stats.unique_codes then
    raise exception 'PRODUCTION_PUBLICATION_VALIDATION_NOT_CLEAR';
  end if;

  if input_action='approve_removals' then
    if b.preserve_missing or stats.missing=0 then raise exception 'PRODUCTION_PUBLICATION_REMOVALS_NOT_ALLOWED'; end if;
    removed:=stats.missing;
  else
    if input_approval is not null then
      select * into approval from supplier_price_ingestion_internal.production_delta_decisions where id=input_approval;
      if not found or b.preserve_missing or approval.action<>'approve_removals'
        or approval.candidate_id<>r.id or approval.baseline_id is distinct from b.baseline_id
        or approval.previous_publication_id is distinct from b.publication_id
        or approval.source_sha256<>r.source_file_sha256 or approval.review_revision<>r.review_revision
        or approval.affected_removals<>stats.missing then raise exception 'PRODUCTION_PUBLICATION_REMOVALS_NOT_APPROVED'; end if;
      removed:=stats.missing;
    end if;
    if stats.changes+removed=0 then raise exception 'PRODUCTION_PUBLICATION_NO_CHANGES'; end if;
    identity_audit:=supplier_price_validation_internal.cross_brand_audit(r.id);
    if identity_audit->'checked' is distinct from 'true'::jsonb
      or identity_audit->'review_required' is distinct from 'false'::jsonb then
      raise exception 'PRODUCTION_PUBLICATION_IDENTITY_NOT_CLEAR';
    end if;
    current_snapshot:=gen_random_uuid();
    expected_rows:=stats.rows-removed;
    insert into public.supplier_price_releases(id,organization_id,supplier_id,brand_id,mode,status,source_date,source_file_path,source_file_sha256,
      total_rows,accepted_rows,processed_rows,current_cursor,source_verification_required,created_by,validated_at,
      published_at,brand_identity_audit,worker_version)
    values(current_snapshot,r.organization_id,r.supplier_id,r.brand_id,'merge','validated',r.source_date,'production-delta/'||current_snapshot::text,
      encode(sha256(convert_to(r.source_file_sha256||':'||coalesce(b.baseline_id::text,'first')||':'||coalesce(input_approval::text,'preserve'),'UTF8')),'hex'),
      expected_rows,expected_rows,expected_rows,expected_rows,false,auth.uid(),now(),null,
      identity_audit,'production-delta-v1');
    insert into supplier_price_ingestion_internal.production_delta_snapshots(release_id,candidate_id,baseline_id,decision_id)
      values(current_snapshot,r.id,b.baseline_id,input_decision);
    -- Keep the previous commercial metadata on existing codes. The sole edit
    -- to an existing price row is the newly approved price.
    insert into public.supplier_price_release_rows(
      release_id,source_row_number,normalized_code,product_code,description,oem_no,ean,vehicle,vehicle_model,
      market_segment,dimensions,weight,description_tr,origin,tariff,image_url,buy_price,currency,moq,
      lead_time_days,notes,valid_from,row_status,stock_qty,order_multiple,valid_to,commercial_policy)
    with before_rows as materialized (
      select a from public.supplier_price_release_rows a
      where a.release_id=b.baseline_id and a.row_status='accepted'
    ), incoming_rows as materialized (
      select c from public.supplier_price_release_rows c
      where c.release_id=r.id and c.row_status='accepted'
    ), projection as (
      select a as row_values,coalesce((c).buy_price,(a).buy_price) as approved_price
      from before_rows left join incoming_rows on (c).normalized_code=(a).normalized_code
      where removed=0 or (c).id is not null
      union all
      select c,(c).buy_price from incoming_rows
      where not exists(select 1 from before_rows where (a).normalized_code=(c).normalized_code)
    )
    select current_snapshot,row_number() over(order by v.normalized_code collate "C"),v.normalized_code,v.product_code,v.description,
      v.oem_no,v.ean,v.vehicle,v.vehicle_model,v.market_segment,v.dimensions,v.weight,v.description_tr,
      v.origin,v.tariff,v.image_url,x.approved_price,v.currency,v.moq,v.lead_time_days,
      v.notes,v.valid_from,'accepted',v.stock_qty,v.order_multiple,v.valid_to,v.commercial_policy
    from projection x cross join lateral (select (x.row_values).*) v;
    get diagnostics inserted_rows=row_count;
    if inserted_rows<>expected_rows then raise exception 'PRODUCTION_PUBLICATION_VALIDATION_NOT_CLEAR'; end if;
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
      values(current_snapshot,'production_delta_published','publication','completed',expected_rows,'production-delta-v1',
        'Staging delta decision '||input_decision::text);
  end if;
  insert into supplier_price_ingestion_internal.production_delta_decisions(id,candidate_id,baseline_id,previous_publication_id,
    source_sha256,review_revision,actor_id,action,approval_id,reviewed_missing,affected_removals,publication_id)
  values(input_decision,r.id,b.baseline_id,b.publication_id,r.source_file_sha256,r.review_revision,auth.uid(),input_action,
    input_approval,input_missing_count,removed,publication);
  return jsonb_build_object('decisionId',input_decision,'published',publication is not null,
    'publicationId',publication,'removed',removed,'replayed',false);
end $function$;

CREATE OR REPLACE FUNCTION supplier_price_ingestion_internal.run_production_delta_job(input_id uuid)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare job supplier_price_ingestion_internal.production_delta_jobs; result jsonb; failure text; org uuid;
begin
  select * into job from supplier_price_ingestion_internal.production_delta_jobs where id=input_id for update;
  if not found or job.status<>'queued' then
    perform cron.unschedule('production-delta:'||input_id::text);
    return;
  end if;
  begin
    select organization_id into strict org from public.supplier_price_releases where id=job.candidate_id;
    perform supplier_price_ingestion_internal.admin_action_session(job.actor_id,org,job.session_id,job.token_iat,job.token_exp);
    perform set_config('request.jwt.claims',jsonb_build_object('role','authenticated','sub',job.actor_id,
      'session_id',job.session_id,'iat',job.token_iat,'exp',job.token_exp)::text,true);
    result:=supplier_price_ingestion_internal.apply_production_delta_decision(job.candidate_id,job.id,'publish',
      job.baseline_id,job.previous_publication_id,job.review_revision,job.missing_count,job.approval_id);
    if result->'published' is distinct from 'true'::jsonb then raise exception 'PRODUCTION_PUBLICATION_RECEIPT_INVALID'; end if;
    perform supplier_price_ingestion_internal.admin_action_session(job.actor_id,org,job.session_id,job.token_iat,job.token_exp);
    update supplier_price_ingestion_internal.production_delta_jobs set status='completed',receipt=result,finished_at=clock_timestamp()
      where id=input_id;
  exception when query_canceled or others then
    failure:=case when sqlstate='57014' then 'PRODUCTION_PUBLICATION_TIMEOUT'
      when sqlstate='P0001' and sqlerrm ~ '^(PRODUCTION_PUBLICATION_|ACTION_|PRODUCTION_PUBLICATION_)[A-Z0-9_]+$' then sqlerrm
      else 'PRODUCTION_PUBLICATION_JOB_FAILED' end;
    update supplier_price_ingestion_internal.production_delta_jobs set status='failed',error_code=failure,finished_at=clock_timestamp()
      where id=input_id;
    raise log 'Staging delta job % failed [%] %',input_id,sqlstate,sqlerrm;
  end;
  perform cron.unschedule('production-delta:'||input_id::text);
end $function$;

CREATE OR REPLACE FUNCTION public.decide_supplier_price_delta_production(input_candidate uuid, input_decision uuid, input_action text, input_baseline uuid, input_previous_publication uuid, input_revision bigint, input_missing_count bigint, input_approval uuid DEFAULT NULL::uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
 SET statement_timeout TO '15s'
AS $function$
declare r public.supplier_price_releases; b record; job supplier_price_ingestion_internal.production_delta_jobs;
begin
  if input_action='approve_removals' then
    return supplier_price_ingestion_internal.apply_production_delta_decision(input_candidate,input_decision,input_action,
      input_baseline,input_previous_publication,input_revision,input_missing_count,input_approval);
  end if;
  if input_decision is null or input_revision is null or input_missing_count is null
    or input_action is distinct from 'publish' then raise exception 'ACTION_INPUT_INVALID'; end if;
  r:=supplier_price_ingestion_internal.production_delta_candidate(input_candidate);
  select * into job from supplier_price_ingestion_internal.production_delta_jobs where id=input_decision;
  if found then
    if job.actor_id<>auth.uid() or job.candidate_id<>r.id or job.baseline_id is distinct from input_baseline
      or job.previous_publication_id is distinct from input_previous_publication or job.review_revision<>input_revision
      or job.missing_count<>input_missing_count or job.approval_id is distinct from input_approval
    then raise exception 'ACTION_DECISION_CONFLICT'; end if;
    if job.status='completed' then return job.receipt||jsonb_build_object('replayed',true); end if;
    if job.status='failed' then raise exception '%',job.error_code; end if;
    return jsonb_build_object('decisionId',input_decision,'published',false,'status','queued');
  end if;
  if exists (select 1 from supplier_price_ingestion_internal.production_delta_decisions
    where candidate_id=r.id and action='publish') then raise exception 'ACTION_DECISION_CONFLICT'; end if;
  select * into b from supplier_price_ingestion_internal.production_delta_base(r);
  if b.baseline_id is distinct from input_baseline or b.publication_id is distinct from input_previous_publication
    or r.review_revision<>input_revision then raise exception 'PRODUCTION_PUBLICATION_STALE_REVIEW'; end if;
  if b.preserve_missing and input_approval is not null then raise exception 'PRODUCTION_PUBLICATION_REMOVALS_NOT_APPROVED'; end if;
  insert into supplier_price_ingestion_internal.production_delta_jobs(id,candidate_id,actor_id,session_id,token_iat,token_exp,
    baseline_id,previous_publication_id,review_revision,missing_count,approval_id)
  values(input_decision,r.id,auth.uid(),(auth.jwt()->>'session_id')::uuid,(auth.jwt()->>'iat')::bigint,(auth.jwt()->>'exp')::bigint,
    input_baseline,input_previous_publication,input_revision,input_missing_count,input_approval);
  perform cron.schedule('production-delta:'||input_decision::text,'5 seconds',
    format('set statement_timeout = %L; select supplier_price_ingestion_internal.run_production_delta_job(%L::uuid)','8min',input_decision));
  return jsonb_build_object('decisionId',input_decision,'published',false,'status','queued');
end $function$;

revoke all on function supplier_price_ingestion_internal.production_delta_candidate(uuid),
  supplier_price_ingestion_internal.production_delta_base(public.supplier_price_releases),
  supplier_price_ingestion_internal.production_delta_rows(uuid,uuid),
  supplier_price_ingestion_internal.production_delta_snapshot_source(uuid),
  supplier_price_ingestion_internal.apply_production_delta_decision(uuid,uuid,text,uuid,uuid,bigint,bigint,uuid),
  supplier_price_ingestion_internal.run_production_delta_job(uuid),
  public.preview_supplier_price_delta_production(uuid,text),
  public.decide_supplier_price_delta_production(uuid,uuid,text,uuid,uuid,bigint,bigint,uuid)
  from public,anon,authenticated,service_role;
grant execute on function public.preview_supplier_price_delta_production(uuid,text),
  public.decide_supplier_price_delta_production(uuid,uuid,text,uuid,uuid,bigint,bigint,uuid) to authenticated;
