-- Staging-only approval workflow. Approved results are immutable snapshots so
-- existing price readers can keep using the ordinary publication pointer.
create table supplier_price_ingestion_internal.staging_delta_baselines (
  candidate_id uuid primary key references public.supplier_price_releases(id),
  baseline_id uuid not null references public.supplier_price_releases(id),
  source_sha256 text not null check(source_sha256 ~ '^[0-9a-f]{64}$'),
  production_publication_id uuid not null,
  preserve_missing boolean not null default false
);

create table supplier_price_ingestion_internal.staging_delta_decisions (
  id uuid primary key,
  candidate_id uuid not null references public.supplier_price_releases(id),
  baseline_id uuid references public.supplier_price_releases(id),
  previous_publication_id uuid,
  source_sha256 text not null,
  review_revision bigint not null,
  actor_id uuid not null,
  action text not null check(action in ('approve_removals','publish')),
  approval_id uuid references supplier_price_ingestion_internal.staging_delta_decisions(id),
  reviewed_missing bigint not null check(reviewed_missing >= 0),
  affected_removals bigint not null check(affected_removals between 0 and reviewed_missing),
  publication_id uuid references public.supplier_price_publications(id),
  created_at timestamptz not null default now(),
  check ((action = 'publish') = (publication_id is not null)),
  check (action = 'publish' or (approval_id is null and affected_removals > 0))
);
create unique index staging_delta_once_published
  on supplier_price_ingestion_internal.staging_delta_decisions(candidate_id) where action='publish';
alter table supplier_price_ingestion_internal.staging_delta_baselines enable row level security;
alter table supplier_price_ingestion_internal.staging_delta_decisions enable row level security;
revoke all on supplier_price_ingestion_internal.staging_delta_baselines,
  supplier_price_ingestion_internal.staging_delta_decisions from public, anon, authenticated, service_role;

create function supplier_price_ingestion_internal.staging_delta_candidate(input_candidate uuid)
returns public.supplier_price_releases
language plpgsql set search_path='' as $$
declare r public.supplier_price_releases;
begin
  if not exists (select 1 from supplier_price_ingestion_internal.admin_release_action_control
      where singleton and enabled and expected_project_ref='kaxsqafdevabkxofwdod') then
    raise exception 'STAGING_PUBLICATION_NOT_ENABLED';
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
  then raise exception 'STAGING_PUBLICATION_RELEASE_NOT_VALIDATED'; end if;
  return r;
end $$;

create function supplier_price_ingestion_internal.staging_delta_base(r public.supplier_price_releases)
returns table(baseline_id uuid,publication_id uuid,preserve_missing boolean)
language plpgsql stable set search_path='' as $$
declare registration supplier_price_ingestion_internal.staging_delta_baselines;
begin
  select * into registration from supplier_price_ingestion_internal.staging_delta_baselines where candidate_id=r.id;
  select p.release_id,p.publication_id into baseline_id,publication_id
  from public.supplier_current_price_pointers p
  join public.supplier_price_publications p0 on p0.id=p.publication_id and p0.release_id=p.release_id and p0.status='published'
  where p.organization_id=r.organization_id and p.supplier_id=r.supplier_id and p.brand_id=r.brand_id;
  if not found then
    if exists (select 1 from public.supplier_current_price_pointers p where
      p.organization_id=r.organization_id and p.supplier_id=r.supplier_id and p.brand_id=r.brand_id)
    then raise exception 'STAGING_PUBLICATION_CURRENT_POINTER_INVALID'; end if;
    if registration.baseline_id is not null then
      select base.id into baseline_id from public.supplier_price_releases base
      where base.id=registration.baseline_id and base.organization_id=r.organization_id
        and base.supplier_id=r.supplier_id and base.brand_id=r.brand_id
        and base.status='validated' and base.source_file_sha256=registration.source_sha256
        and base.accepted_rows=base.total_rows and base.total_rows>0
        and base.id<>r.id;
      if not found then raise exception 'STAGING_PUBLICATION_BASELINE_NOT_VERIFIED'; end if;
    elsif not exists (select 1 from public.supplier_release_review_impacts i
      where i.release_id=r.id and i.baseline_kind='first' and i.added_count=r.total_rows
        and i.removed_count=0 and i.increased_count=0 and i.decreased_count=0) then
      raise exception 'STAGING_PUBLICATION_BASELINE_NOT_VERIFIED';
    end if;
  end if;
  if baseline_id is not null and exists (select 1 from public.supplier_price_releases b
    where b.id=baseline_id and b.source_date>r.source_date) then
    raise exception 'STAGING_PUBLICATION_STALE_BASELINE';
  end if;
  preserve_missing:=coalesce(registration.preserve_missing,false);
  return next;
end $$;

-- Delta keys are the same normalized codes as the existing current-price readers.
create function supplier_price_ingestion_internal.staging_delta_rows(input_base uuid,input_candidate uuid)
returns table(code text,before_id bigint,after_id bigint,old_price numeric,new_price numeric,change text)
language sql stable set search_path='' as $$
  with a as (select id,normalized_code,buy_price,currency from public.supplier_price_release_rows
    where release_id=input_base and row_status='accepted'),
  b as (select id,normalized_code,buy_price,currency from public.supplier_price_release_rows
    where release_id=input_candidate and row_status='accepted')
  select normalized_code,a.id,b.id,a.buy_price,b.buy_price,
    case when a.id is null then 'added' when b.id is null then 'missing'
      when a.currency is distinct from b.currency then 'currency'
      when a.buy_price is distinct from b.buy_price then 'changed' else 'unchanged' end
  from a full join b using(normalized_code)
$$;

create function public.preview_supplier_price_delta_staging(input_candidate uuid,input_missing_after text default null)
returns jsonb
language plpgsql security definer set search_path='' as $$
declare r public.supplier_price_releases; b record; result jsonb; missing jsonb;
begin
  r:=supplier_price_ingestion_internal.staging_delta_candidate(input_candidate);
  select * into b from supplier_price_ingestion_internal.staging_delta_base(r);
  select jsonb_build_object('added',count(*) filter(where change='added'),
    'changed',count(*) filter(where change='changed'),'missing',count(*) filter(where change='missing'),
    'unchanged',count(*) filter(where change='unchanged'),'currencyConflicts',count(*) filter(where change='currency'))
  into result from supplier_price_ingestion_internal.staging_delta_rows(b.baseline_id,r.id);
  select coalesce(jsonb_agg(jsonb_build_object('code',code,'price',old_price) order by code collate "C"),'[]'::jsonb)
    into missing from (select code,old_price
      from supplier_price_ingestion_internal.staging_delta_rows(b.baseline_id,r.id)
      where change='missing' and (input_missing_after is null or code collate "C" > input_missing_after collate "C")
      order by code collate "C" limit 100) m;
  return result || jsonb_build_object('candidateId',r.id,'baselineId',b.baseline_id,'previousPublicationId',b.publication_id,
    'reviewRevision',r.review_revision,'preserveMissing',b.preserve_missing,'missingRows',missing,'published',exists(select 1 from supplier_price_ingestion_internal.staging_delta_decisions d where d.candidate_id=r.id and d.action='publish'));
end $$;

create function public.decide_supplier_price_delta_staging(
  input_candidate uuid, input_decision uuid, input_action text, input_baseline uuid,
  input_previous_publication uuid, input_revision bigint, input_missing_count bigint, input_approval uuid default null
)
returns jsonb
language plpgsql security definer set search_path='' as $$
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
    identity_audit:=supplier_price_validation_internal.check_publication_identity(r.id,r.organization_id,r.supplier_id,r.brand_id);
    if identity_audit->'publication_allowed' is distinct from 'true'::jsonb then
      raise exception 'STAGING_PUBLICATION_IDENTITY_NOT_CLEAR';
    end if;
    current_snapshot:=gen_random_uuid();
    expected_rows:=stats.rows-removed;
    insert into public.supplier_price_releases(id,organization_id,supplier_id,brand_id,mode,status,source_date,source_file_path,source_file_sha256,
      total_rows,accepted_rows,processed_rows,current_cursor,source_verification_required,created_by,validated_at,
      published_at,brand_identity_audit,worker_version)
    values(current_snapshot,r.organization_id,r.supplier_id,r.brand_id,'merge','published',r.source_date,'staging-delta/'||current_snapshot::text,
      encode(sha256(convert_to(r.source_file_sha256||':'||coalesce(b.baseline_id::text,'first')||':'||coalesce(input_approval::text,'preserve'),'UTF8')),'hex'),
      expected_rows,expected_rows,expected_rows,expected_rows,false,auth.uid(),now(),now(),
      identity_audit->'brand_identity_audit','staging-delta-v1');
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
end $$;

revoke all on function supplier_price_ingestion_internal.staging_delta_candidate(uuid),
  supplier_price_ingestion_internal.staging_delta_base(public.supplier_price_releases),
  supplier_price_ingestion_internal.staging_delta_rows(uuid,uuid)
  from public, anon, authenticated, service_role;
revoke all on function public.preview_supplier_price_delta_staging(uuid,text),
  public.decide_supplier_price_delta_staging(uuid,uuid,text,uuid,uuid,bigint,bigint,uuid)
  from public, anon, authenticated, service_role;
grant execute on function public.preview_supplier_price_delta_staging(uuid,text),
  public.decide_supplier_price_delta_staging(uuid,uuid,text,uuid,uuid,bigint,bigint,uuid) to authenticated;
