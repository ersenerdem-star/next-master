-- The source watcher, not the file upload UI, admits candidates to this queue.
create table supplier_price_ingestion_internal.automatic_feed_bridge_control (
  singleton boolean primary key default true check(singleton),
  enabled boolean not null default false,
  starts_at timestamptz not null default now(),
  secret_id uuid
);
insert into supplier_price_ingestion_internal.automatic_feed_bridge_control default values;

create table supplier_price_ingestion_internal.automatic_feed_outbox (
  release_id uuid primary key references public.supplier_price_releases(id),
  provider text not null check(provider in ('Romany','Leyo')),
  source_sha256 text not null check(source_sha256 ~ '^[0-9a-f]{64}$'),
  added bigint not null check(added>=0),
  changed bigint not null check(changed>=0),
  missing bigint not null check(missing>=0),
  baseline_version text not null,
  status text not null default 'pending' check(status in ('pending','published','no_changes','review')),
  next_attempt_at timestamptz not null default now(),
  lease_id uuid,
  result_code text,
  production_publication_id uuid,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
alter table supplier_price_ingestion_internal.automatic_feed_bridge_control enable row level security;
alter table supplier_price_ingestion_internal.automatic_feed_outbox enable row level security;
revoke all on supplier_price_ingestion_internal.automatic_feed_bridge_control,
  supplier_price_ingestion_internal.automatic_feed_outbox from public,anon,authenticated,service_role;

create function public.register_staging_automatic_supplier_feed(input_release uuid,input_provider text,input_source_sha256 text)
returns boolean language plpgsql security definer set search_path='' as $$
declare c supplier_price_ingestion_internal.automatic_feed_bridge_control;
begin
  if auth.role() is distinct from 'service_role' then raise exception 'FEED_SERVICE_REQUIRED'; end if;
  select * into strict c from supplier_price_ingestion_internal.automatic_feed_bridge_control where singleton;
  if not c.enabled then return false; end if;
  insert into supplier_price_ingestion_internal.automatic_feed_outbox(release_id,provider,source_sha256,added,changed,missing,baseline_version)
  select r.id,input_provider,input_source_sha256,i.added_count,i.increased_count+i.decreased_count,i.removed_count,i.baseline_version
  from public.supplier_price_releases r
  join public.supplier_price_upload_sessions u on u.release_id=r.id and u.organization_id=r.organization_id
  join public.supplier_release_review_impacts i on i.release_id=r.id
  join public.suppliers s on s.id=r.supplier_id and s.organization_id=r.organization_id
  where r.id=input_release and r.created_at>=c.starts_at and r.mode='merge' and i.excluded_count=0
    and not i.manual_review_required and i.baseline_version ~ '^(p-[0-9a-f-]{36}|f-[0-9]{4}-[0-9]{2}-[0-9]{2})$'
    and u.checksum_sha256=r.source_file_sha256 and u.storage_bucket='supplier-price-imports'
    and u.idempotency_key like lower(input_provider)||'-source:%:'||input_source_sha256||':'||r.source_file_sha256
    and (input_provider='Romany' and s.name like 'Romany%QA%' or input_provider='Leyo' and s.name='Leyo')
  on conflict(release_id) do nothing;
  return exists(select 1 from supplier_price_ingestion_internal.automatic_feed_outbox
    where release_id=input_release and provider=input_provider and source_sha256=input_source_sha256);
end $$;

create function public.claim_staging_automatic_supplier_feed(input_provider text)
returns jsonb language plpgsql security definer set search_path='' as $$
declare c supplier_price_ingestion_internal.automatic_feed_bridge_control; j record; lease uuid:=gen_random_uuid(); secret text;
begin
  if auth.role() is distinct from 'service_role' then raise exception 'FEED_SERVICE_REQUIRED'; end if;
  select * into strict c from supplier_price_ingestion_internal.automatic_feed_bridge_control where singleton;
  if not c.enabled then return jsonb_build_object('enabled',false); end if;
  select decrypted_secret into secret from vault.decrypted_secrets where id=c.secret_id;
  if coalesce(secret,'') !~ '^[0-9a-f]{64}$' then raise exception 'FEED_BRIDGE_SECRET_REQUIRED'; end if;
  update supplier_price_ingestion_internal.automatic_feed_outbox o set
    status='review',result_code='STAGING_VALIDATION_BLOCKED',updated_at=now()
  from public.supplier_price_releases r
  where o.release_id=r.id and o.provider=input_provider and o.status='pending'
    and (r.status in ('failed','cancelled','superseded')
      or (r.status='validated' and r.error_code is not null and r.error_code<>'CROSS_BRAND_BULK_OVERLAP'));
  select o.*,r.source_date,r.source_file_sha256,r.total_rows,b.name as brand,u.storage_object_path,u.total_bytes
    into j
  from supplier_price_ingestion_internal.automatic_feed_outbox o
  join public.supplier_price_releases r on r.id=o.release_id
  join public.brands b on b.id=r.brand_id and b.organization_id=r.organization_id
  join public.supplier_price_upload_sessions u on u.release_id=r.id and u.organization_id=r.organization_id
    and u.checksum_sha256=r.source_file_sha256 and u.storage_bucket='supplier-price-imports'
  where o.provider=input_provider and o.status='pending' and o.next_attempt_at<=now()
    and r.created_at>=c.starts_at and r.mode='merge' and r.status='validated'
    and (r.error_code is null or r.error_code='CROSS_BRAND_BULK_OVERLAP')
    and r.source_date is not null and r.validated_at is not null
    and r.total_rows between 1 and 2000000 and r.accepted_rows=r.total_rows and r.processed_rows=r.total_rows
    and r.rejected_rows=0 and r.warning_rows=0 and r.conflict_rows=0
    and supplier_price_ingestion_internal.admin_action_source_verified(r.id)
  order by o.next_attempt_at,o.created_at,o.release_id limit 1 for update of o skip locked;
  if not found then return jsonb_build_object('enabled',true); end if;
  update supplier_price_ingestion_internal.automatic_feed_outbox set
    lease_id=lease,next_attempt_at=now()+interval '5 minutes',updated_at=now() where release_id=j.release_id;
  return jsonb_build_object('enabled',true,'leaseId',lease,'bridgeKey',secret,'path',j.storage_object_path,
    'feed',jsonb_build_object('stageReleaseId',j.release_id,'provider',j.provider,'brand',j.brand,'sourceDate',j.source_date,
      'sourceSha256',j.source_sha256,'csvSha256',j.source_file_sha256,'rows',j.total_rows,'bytes',j.total_bytes,
      'baseline',j.baseline_version,'added',j.added,'changed',j.changed,'missing',j.missing));
end $$;

create function public.finish_staging_automatic_supplier_feed(input_release uuid,input_lease uuid,input_status text,input_code text,input_publication uuid)
returns boolean language plpgsql security definer set search_path='' as $$
begin
  if auth.role() is distinct from 'service_role' then raise exception 'FEED_SERVICE_REQUIRED'; end if;
  if input_status not in ('pending','published','no_changes','review') or input_status is null
    or (input_status='published') is distinct from (input_publication is not null)
    or (input_code is not null and input_code !~ '^[A-Z_0-9]{1,80}$') then raise exception 'FEED_RESULT_INVALID'; end if;
  update supplier_price_ingestion_internal.automatic_feed_outbox set
    status=input_status,result_code=input_code,production_publication_id=input_publication,
    lease_id=null,next_attempt_at=now()+interval '2 minutes',updated_at=now()
  where release_id=input_release and lease_id=input_lease and status='pending';
  return found;
end $$;
revoke all on function public.register_staging_automatic_supplier_feed(uuid,text,text),
  public.claim_staging_automatic_supplier_feed(text),
  public.finish_staging_automatic_supplier_feed(uuid,uuid,text,text,uuid) from public,anon,authenticated,service_role;
grant execute on function public.register_staging_automatic_supplier_feed(uuid,text,text),
  public.claim_staging_automatic_supplier_feed(text),
  public.finish_staging_automatic_supplier_feed(uuid,uuid,text,text,uuid) to service_role;
