-- Off until an operator binds the dedicated feed actor and bridge secret.
create table supplier_price_ingestion_internal.automatic_feed_control (
  singleton boolean primary key default true check(singleton),
  enabled boolean not null default false,
  actor_id uuid references public.profiles(id),
  bridge_hash bytea check(octet_length(bridge_hash)=32)
);
insert into supplier_price_ingestion_internal.automatic_feed_control default values;

create table supplier_price_ingestion_internal.automatic_feed_intakes (
  stage_release_id uuid primary key,
  release_id uuid not null unique references public.supplier_price_releases(id),
  provider text not null check(provider in ('Romany','Leyo')),
  brand text not null,
  source_sha256 text not null check(source_sha256 ~ '^[0-9a-f]{64}$'),
  source_rows bigint not null check(source_rows>0),
  recovered_validation boolean not null default false,
  created_at timestamptz not null default now()
);
alter table supplier_price_ingestion_internal.automatic_feed_control enable row level security;
alter table supplier_price_ingestion_internal.automatic_feed_intakes enable row level security;
revoke all on supplier_price_ingestion_internal.automatic_feed_control,
  supplier_price_ingestion_internal.automatic_feed_intakes from public,anon,authenticated,service_role;

-- An explicitly empty, verified baseline can have no previous publication.
alter table supplier_price_ingestion_internal.production_delta_policies
  alter column baseline_publication_id drop not null;

create function public.authenticate_automatic_supplier_feed(input_key text)
returns jsonb language sql stable security definer set search_path='' as $$
  select jsonb_build_object('actorId',p.id,'email',p.email)
  from supplier_price_ingestion_internal.automatic_feed_control c
  join public.profiles p on p.id=c.actor_id and p.is_active and lower(p.role)='admin'
    and p.organization_id='1e4c5e99-e387-41aa-a6d3-cbe74558f766'
  where auth.role()='service_role' and c.singleton and c.enabled
    and input_key ~ '^[0-9a-f]{64}$' and c.bridge_hash=sha256(convert_to(input_key,'UTF8'))
$$;

create function public.admit_automatic_supplier_feed(input_feed jsonb)
returns jsonb language plpgsql security definer set search_path='' as $$
declare c supplier_price_ingestion_internal.automatic_feed_control;
 s public.suppliers; b public.brands; p public.supplier_current_price_pointers;
 i supplier_price_ingestion_internal.automatic_feed_intakes; r public.supplier_price_releases;
 policy supplier_price_ingestion_internal.production_delta_policies;
 admission jsonb; stage_id uuid; csv text; file_date date; qty bigint; bytes bigint;
 added bigint; changed bigint; missing bigint; expected_baseline text; supplier_org constant uuid:='1e4c5e99-e387-41aa-a6d3-cbe74558f766';
begin
  if auth.role() is distinct from 'service_role' then raise exception 'FEED_SERVICE_REQUIRED'; end if;
  select * into strict c from supplier_price_ingestion_internal.automatic_feed_control where singleton;
  if not c.enabled or c.actor_id is null then raise exception 'FEED_DISABLED'; end if;
  stage_id:=(input_feed->>'stageReleaseId')::uuid;
  csv:=input_feed->>'csvSha256';
  file_date:=(input_feed->>'sourceDate')::date;
  qty:=(input_feed->>'rows')::bigint;
  bytes:=(input_feed->>'bytes')::bigint;
  added:=(input_feed->>'added')::bigint;
  changed:=(input_feed->>'changed')::bigint;
  missing:=(input_feed->>'missing')::bigint;
  expected_baseline:=input_feed->>'baseline';
  if stage_id is null or coalesce(csv,'') !~ '^[0-9a-f]{64}$'
    or coalesce(input_feed->>'sourceSha256','') !~ '^[0-9a-f]{64}$'
    or coalesce(input_feed->>'provider','') not in ('Romany','Leyo')
    or coalesce(length(input_feed->>'brand'),0) not between 1 and 100
    or file_date is null or file_date>(now() at time zone 'Asia/Dubai')::date
    or qty is null or qty not between 1 and 2000000 or bytes is null or bytes not between 1 and 50000000
    or added is null or changed is null or missing is null or least(added,changed,missing)<0 or added+changed>qty
    or coalesce(expected_baseline,'') !~ '^(p-[0-9a-f-]{36}|f-[0-9]{4}-[0-9]{2}-[0-9]{2})$'
    then raise exception 'FEED_INPUT_INVALID'; end if;

  perform pg_advisory_xact_lock(hashtextextended('supplier-automatic-feed:'||stage_id::text,0));
  select * into i from supplier_price_ingestion_internal.automatic_feed_intakes where stage_release_id=stage_id;
  if found then
    select * into strict r from public.supplier_price_releases where id=i.release_id;
    select * into strict policy from supplier_price_ingestion_internal.production_delta_policies where candidate_id=r.id;
    if i.provider is distinct from input_feed->>'provider' or i.brand is distinct from input_feed->>'brand'
      or i.source_sha256 is distinct from input_feed->>'sourceSha256' or i.source_rows<>qty
      or r.source_file_sha256 is distinct from csv or r.source_date is distinct from file_date
      or policy.expected_added<>added or policy.expected_changed<>changed or policy.expected_missing<>missing
      or ('p-'||policy.baseline_publication_id::text) is distinct from (case when expected_baseline like 'p-%' then expected_baseline end)
      then raise exception 'FEED_SOURCE_CHANGED'; end if;
    select jsonb_build_object('release_id',r.id,'session_id',u.id,'storage_object_path',u.storage_object_path)
    into strict admission from public.supplier_price_upload_sessions u where u.release_id=r.id;
    return admission;
  end if;

  begin
    select * into strict s from public.suppliers where organization_id=supplier_org and name=input_feed->>'provider';
    select * into strict b from public.brands where organization_id=supplier_org
      and public.normalize_catalog_brand_key(name)=public.normalize_catalog_brand_key(input_feed->>'brand');
  exception when no_data_found or too_many_rows then
    return jsonb_build_object('status','review','code','FEED_BRAND_UNCONFIRMED');
  end;
  perform pg_advisory_xact_lock(hashtextextended('supplier-automatic-scope:'||s.id::text||':'||b.id::text,0));
  select * into p from public.supplier_current_price_pointers where organization_id=supplier_org and supplier_id=s.id and brand_id=b.id;
  if p.publication_id is not null then
    select * into strict r from public.supplier_price_releases where id=p.release_id;
    if r.source_file_sha256=csv or exists (
      select 1 from supplier_price_ingestion_internal.production_delta_snapshots d
      join public.supplier_price_releases src on src.id=d.candidate_id
      where d.release_id=p.release_id and src.source_file_sha256=csv
    ) then return jsonb_build_object('status','no_changes'); end if;
    if expected_baseline is distinct from 'p-'||p.publication_id::text or file_date<r.source_date then
      return jsonb_build_object('status','review','code','FEED_BASELINE_CHANGED');
    end if;
  elsif expected_baseline not like 'f-%' or exists(select 1 from public.supplier_prices a
      where (a.organization_id,a.supplier_id,a.brand_id)=(supplier_org,s.id,b.id) and a.is_active)
    or exists(select 1 from public.supplier_price_publications a
      where (a.organization_id,a.supplier_id,a.brand_id)=(supplier_org,s.id,b.id)) then
    return jsonb_build_object('status','review','code','FEED_BASELINE_UNVERIFIED');
  end if;
  if exists(select 1 from public.supplier_price_releases a
      where (a.organization_id,a.supplier_id,a.brand_id)=(supplier_org,s.id,b.id) and a.source_file_sha256=csv) then
    return jsonb_build_object('status','review','code','FEED_EXISTING_UPLOAD');
  end if;
  if added+changed=0 then return jsonb_build_object('status','no_changes'); end if;

  admission:=public.start_supplier_price_verified_upload_session(supplier_org,c.actor_id,s.id,b.id,
    (input_feed->>'provider')||'-'||regexp_replace(b.name,'[^[:alnum:]_-]','-','g')||'-'||file_date::text||'.csv',
    'text/csv',bytes,csv,'supplier-automatic:'||stage_id::text,'merge',file_date);
  insert into supplier_price_ingestion_internal.automatic_feed_intakes(stage_release_id,release_id,provider,brand,source_sha256,source_rows)
  values(stage_id,(admission->>'release_id')::uuid,input_feed->>'provider',input_feed->>'brand',input_feed->>'sourceSha256',qty);
  insert into supplier_price_ingestion_internal.production_delta_policies(candidate_id,baseline_publication_id,source_sha256,expected_added,expected_changed,expected_missing,preserve_missing)
  values((admission->>'release_id')::uuid,p.publication_id,csv,added,changed,missing,true);
  return admission;
end $$;

create function supplier_price_ingestion_internal.recover_automatic_feed_validation(input_release uuid)
returns void language plpgsql security definer set search_path='' as $$
declare r public.supplier_price_releases; i supplier_price_ingestion_internal.automatic_feed_intakes; m record;
begin
  select * into strict i from supplier_price_ingestion_internal.automatic_feed_intakes where release_id=input_release;
  select * into strict r from public.supplier_price_releases where id=input_release;
  if i.recovered_validation and r.status='failed' and r.error_code='SUPPLIER_PROCESSING_INTERRUPTED'
    and r.error_message='SUPPLIER_FAILURE_VALIDATION_DATABASE_TIMEOUT' and r.total_rows=i.source_rows
    and exists(select 1 from supplier_price_ingestion_internal.automatic_feed_control where singleton and enabled)
    and supplier_price_ingestion_internal.admin_action_source_verified(r.id) then
    begin
      select count(*)::int total,count(*) filter(where row_status='accepted')::int accepted,
        count(*) filter(where row_status='rejected')::int rejected,count(*) filter(where row_status='warning')::int warnings,
        count(*) filter(where row_status='conflict')::int conflicts,count(*) filter(where buy_price is null or buy_price<=0)::int missing,
        (count(*)-count(distinct normalized_code collate "C"))::int duplicates,count(distinct currency)::int currencies
      into m from public.supplier_price_release_rows where release_id=r.id;
      perform set_config('request.jwt.claims','{"role":"service_role"}',true);
      perform public.complete_supplier_price_release_duckdb_validation(r.id,m.total,m.accepted,m.rejected,m.warnings,
        m.conflicts,m.missing,m.duplicates,m.currencies);
    exception when others or query_canceled then
      raise log 'Automatic supplier validation recovery failed for % [%]',input_release,sqlstate;
    end;
  end if;
  perform cron.unschedule('supplier-auto-validation:'||input_release::text);
end $$;

create function public.inspect_automatic_supplier_feed(input_stage_release uuid)
returns jsonb language plpgsql security definer set search_path='' as $$
declare i supplier_price_ingestion_internal.automatic_feed_intakes; r public.supplier_price_releases;
 j supplier_price_ingestion_internal.production_delta_jobs; u public.supplier_price_upload_sessions; w record;
begin
  if auth.role() is distinct from 'service_role' then raise exception 'FEED_SERVICE_REQUIRED'; end if;
  if not exists(select 1 from supplier_price_ingestion_internal.automatic_feed_control where singleton and enabled) then
    raise exception 'FEED_DISABLED'; end if;
  select * into strict i from supplier_price_ingestion_internal.automatic_feed_intakes where stage_release_id=input_stage_release for update;
  select * into strict r from public.supplier_price_releases where id=i.release_id;
  select * into j from supplier_price_ingestion_internal.production_delta_jobs where candidate_id=r.id order by created_at desc limit 1;
  if j.status='completed' then
    return jsonb_build_object('status','published','publicationId',j.receipt->>'publicationId');
  elsif j.status='failed' then
    return jsonb_build_object('status','review','code',j.error_code);
  elsif j.status='queued' then return jsonb_build_object('status','pending'); end if;
  select * into strict u from public.supplier_price_upload_sessions where release_id=r.id;
  if r.status='received' and not exists (select 1 from supplier_price_ingestion_internal.verification_requests q where q.release_id=r.id) then
    return jsonb_build_object('status','transfer','releaseId',r.id,'sessionId',u.id,'path',u.storage_object_path);
  end if;
  if r.status='failed' and r.error_code='SUPPLIER_PROCESSING_INTERRUPTED'
    and r.error_message='SUPPLIER_FAILURE_VALIDATION_DATABASE_TIMEOUT' then
    if not i.recovered_validation then
      update supplier_price_ingestion_internal.automatic_feed_intakes set recovered_validation=true where release_id=r.id;
      perform cron.schedule('supplier-auto-validation:'||r.id::text,'5 seconds',
        format('set statement_timeout=%L;select supplier_price_ingestion_internal.recover_automatic_feed_validation(%L::uuid)','8min',r.id));
      return jsonb_build_object('status','pending');
    elsif exists(select 1 from cron.job where jobname='supplier-auto-validation:'||r.id::text and active) then
      return jsonb_build_object('status','pending');
    end if;
  end if;
  if r.status in ('failed','cancelled','superseded','published') then
    return jsonb_build_object('status','review','code',coalesce(r.error_code,'FEED_RELEASE_STATE'));
  end if;
  if r.status='validated' then
    if r.error_code is not null or r.total_rows<>i.source_rows then
      return jsonb_build_object('status','review','code',coalesce(r.error_code,'FEED_ROW_COUNT_CHANGED'));
    end if;
    select * into w from supplier_price_ingestion_internal.production_delta_policies where candidate_id=r.id;
    return jsonb_build_object('status','ready','releaseId',r.id,'expectedAdded',w.expected_added,'expectedChanged',w.expected_changed,'expectedMissing',w.expected_missing);
  end if;
  return jsonb_build_object('status','pending');
end $$;

-- Recall an exact approved set of overlapping brand/code pairs only for a
-- verified unattended feed. Price changes alone do not change that set.
create function supplier_price_validation_internal.automatic_feed_overlap_receipt(candidate public.supplier_price_releases, audit jsonb)
returns uuid language sql stable set search_path='' as $$
  select a.decision_id
  from supplier_price_validation_internal.overlap_approvals a
  join supplier_price_ingestion_internal.automatic_feed_intakes i on i.release_id=candidate.id
  join supplier_price_ingestion_internal.automatic_feed_control c on c.singleton and c.enabled and c.actor_id=candidate.created_by
  join public.profiles p on p.id=a.actor_id and p.organization_id=a.organization_id and p.is_active and lower(p.role)='superadmin'
  where (a.organization_id,a.supplier_id,a.brand_id)=(candidate.organization_id,candidate.supplier_id,candidate.brand_id)
    and a.release_id<>candidate.id and a.match_sha256=audit->>'full_match_fingerprint'
    and a.audit->>'policy'=audit->>'policy'
    and a.audit->>'ratio_threshold_percent'=audit->>'ratio_threshold_percent'
    and supplier_price_ingestion_internal.admin_action_source_verified(candidate.id)
  order by a.approved_at desc,a.decision_id limit 1
$$;

do $patch$
declare definition text; revised text;
begin
  definition:=pg_get_functiondef('supplier_price_validation_internal.cross_brand_audit(uuid)'::regprocedure);
  revised:=replace(definition,$old$v_result jsonb;$old$,$new$v_result jsonb; prior_approval uuid;$new$);
  revised:=replace(revised,
    $old$or exists(select 1 from supplier_price_validation_internal.overlap_approvals oa where oa.release_id=v_release.id)$old$,
    $new$or exists(select 1 from supplier_price_validation_internal.overlap_approvals oa where oa.release_id=v_release.id)
      or exists(select 1 from supplier_price_ingestion_internal.automatic_feed_intakes i where i.release_id=v_release.id)$new$);
  revised:=regexp_replace(revised,'  return v_result;(?=\s*end;\s*\$function\$)',$new$  if v_result->>'checked'='true' and v_result->>'review_required'='true' then
    prior_approval:=supplier_price_validation_internal.automatic_feed_overlap_receipt(v_release,v_result);
    if prior_approval is not null then
      v_result:=v_result||jsonb_build_object('review_required',false,'original_review_required',true,
        'reused_overlap_decision_id',prior_approval);
    end if;
  end if;
  return v_result;$new$);
  if position('prior_approval uuid' in revised)=0
    or position('automatic_feed_overlap_receipt(v_release,v_result)' in revised)=0
    or position('automatic_feed_intakes' in revised)=0 then raise exception 'FEED_AUDIT_DEFINITION_DRIFT'; end if;
  execute revised;

  definition:=pg_get_functiondef('supplier_price_ingestion_internal.production_delta_candidate(uuid)'::regprocedure);
  revised:=replace(definition,
    $old$  return r;$old$,
    $new$  if exists(select 1 from supplier_price_ingestion_internal.automatic_feed_control c where c.singleton and c.actor_id=auth.uid())
    and not exists(select 1 from supplier_price_ingestion_internal.automatic_feed_intakes i
      join supplier_price_ingestion_internal.automatic_feed_control c on c.singleton and c.enabled
      where i.release_id=r.id and r.created_by=c.actor_id and i.source_rows=r.total_rows)
    then raise exception 'PRODUCTION_PUBLICATION_AUTOMATIC_SOURCE_REQUIRED'; end if;
  return r;$new$);
  if revised=definition then raise exception 'FEED_CANDIDATE_DEFINITION_DRIFT'; end if;
  execute revised;
end $patch$;

revoke all on function
  public.authenticate_automatic_supplier_feed(text),public.admit_automatic_supplier_feed(jsonb),
  public.inspect_automatic_supplier_feed(uuid),supplier_price_ingestion_internal.recover_automatic_feed_validation(uuid),
  supplier_price_validation_internal.automatic_feed_overlap_receipt(public.supplier_price_releases,jsonb)
  from public,anon,authenticated,service_role;
grant execute on function public.authenticate_automatic_supplier_feed(text),
  public.admit_automatic_supplier_feed(jsonb),public.inspect_automatic_supplier_feed(uuid) to service_role;
