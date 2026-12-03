-- Keep normal admission deduplication. An explicitly requested historical
-- re-upload gets its own verification and publication review.
set local lock_timeout = '2s';
alter table public.supplier_price_releases
  add column reupload_of_release_id uuid references public.supplier_price_releases(id);

drop index public.uq_supplier_price_releases_idempotency;
create unique index uq_supplier_price_releases_idempotency
  on public.supplier_price_releases (organization_id,supplier_id,brand_id,source_file_sha256,mode)
  where reupload_of_release_id is null and status not in ('failed','cancelled','superseded','archived');
create unique index supplier_price_single_pending_reupload
  on public.supplier_price_releases (organization_id,supplier_id,brand_id,source_file_sha256,mode)
  where reupload_of_release_id is not null and status not in ('published','failed','cancelled','superseded','archived');

create function public.supplier_price_historical_upload(
  input_org uuid, input_actor uuid, input_supplier uuid, input_brand uuid,
  input_checksum text, input_file_name text, input_content_type text, input_bytes bigint,
  input_source_date date, input_attempt uuid default null, input_previous uuid default null,
  input_current_publication uuid default null
) returns jsonb language plpgsql security definer set search_path = '' as $func$
declare
  previous public.supplier_price_releases%rowtype;
  pointer public.supplier_current_price_pointers%rowtype;
  current_release public.supplier_price_releases%rowtype;
  publication public.supplier_price_publications%rowtype;
  upload public.supplier_price_upload_sessions%rowtype;
  release public.supplier_price_releases%rowtype;
  warning jsonb;
  safe_name text;
  upload_key text;
begin
  if auth.role() is distinct from 'service_role' or not exists (
    select 1 from public.profiles p where p.id=input_actor and p.organization_id=input_org
      and p.is_active and p.role in ('admin','superadmin')
  ) then raise exception 'UPLOAD_VERIFY_ACTOR'; end if;
  if input_checksum is null or input_checksum !~ '^[a-f0-9]{64}$'
    or input_bytes is null or input_bytes not between 1 and 1073741824
    or input_file_name is null or length(input_file_name) not between 1 and 180
    or input_content_type not in ('text/csv','application/vnd.openxmlformats-officedocument.spreadsheetml.sheet')
    or input_content_type is null or input_source_date is null or not isfinite(input_source_date)
  then raise exception 'HISTORICAL_UPLOAD_INVALID'; end if;
  safe_name:=regexp_replace(trim(input_file_name),'[^A-Za-z0-9._-]+','_','g');
  if safe_name in ('','.','..') then raise exception 'HISTORICAL_UPLOAD_INVALID'; end if;

  if input_attempt is not null then
    upload_key:='supplier-verified-reupload:v1:'||input_attempt::text;
    perform pg_advisory_xact_lock(hashtextextended('supplier-upload:'||input_org::text||':'||upload_key,0));
    select u.* into upload from public.supplier_price_upload_sessions u
      where u.organization_id=input_org and u.idempotency_key=upload_key;
    if found then
      select r.* into strict release from public.supplier_price_releases r where r.id=upload.release_id;
      if upload.created_by is distinct from input_actor or upload.checksum_sha256 is distinct from input_checksum
        or upload.file_name is distinct from safe_name or upload.content_type is distinct from input_content_type
        or upload.total_bytes is distinct from input_bytes or release.organization_id is distinct from input_org
        or release.supplier_id is distinct from input_supplier or release.brand_id is distinct from input_brand
        or release.reupload_of_release_id is distinct from input_previous or release.source_date is distinct from input_source_date
        or not release.source_verification_required then raise exception 'UPLOAD_REQUEST_CONFLICT'; end if;
      if upload.status not in ('created','uploading','uploaded') or upload.expires_at<=clock_timestamp()
        or release.status in ('failed','cancelled','superseded','archived')
      then raise exception 'HISTORICAL_UPLOAD_ATTEMPT_CLOSED'; end if;
      return jsonb_build_object('admission',jsonb_build_object(
        'session_id',upload.id,'release_id',upload.release_id,'status',upload.status,
        'storage_bucket',upload.storage_bucket,'storage_object_path',upload.storage_object_path,
        'total_bytes',upload.total_bytes,'uploaded_bytes',upload.uploaded_bytes,'expires_at',upload.expires_at));
    end if;
  end if;

  select r.* into previous from public.supplier_price_releases r
    where r.organization_id=input_org and r.supplier_id=input_supplier and r.brand_id=input_brand
      and r.source_file_sha256=input_checksum and r.mode='replace' and r.published_at is not null
      and (input_previous is null or r.id=input_previous)
    order by r.published_at desc,r.id desc limit 1;
  if not found then return '{}'::jsonb; end if;

  select p.* into pointer from public.supplier_current_price_pointers p
    where p.organization_id=input_org and p.supplier_id=input_supplier and p.brand_id=input_brand;
  if pointer.release_id is not null then
    select r.* into strict current_release from public.supplier_price_releases r where r.id=pointer.release_id;
    select p.* into strict publication from public.supplier_price_publications p where p.id=pointer.publication_id;
  end if;
  warning:=jsonb_build_object('previousReleaseId',previous.id,'previousPublishedAt',previous.published_at,
    'currentPublicationId',pointer.publication_id,
    'currentFileName',nullif(regexp_replace(current_release.source_file_path,'^.*/',''),''),
    'currentSourceDate',current_release.source_date,'currentPublishedAt',publication.published_at);
  if input_attempt is null or pointer.publication_id is distinct from input_current_publication then
    return jsonb_build_object('previousUpload',warning);
  end if;

  upload.id:=gen_random_uuid();
  upload.release_id:=gen_random_uuid();
  upload.storage_bucket:='supplier-price-imports';
  upload.storage_object_path:=format('%s/supplier-price/%s/%s',input_org,upload.id,safe_name);
  upload.expires_at:=clock_timestamp()+interval '24 hours';
  begin
    insert into public.supplier_price_releases
      (id,organization_id,supplier_id,brand_id,source_file_path,source_file_sha256,mode,status,source_date,
       worker_version,created_by,source_verification_required,reupload_of_release_id)
      values(upload.release_id,input_org,input_supplier,input_brand,upload.storage_object_path,input_checksum,
        'replace','received',input_source_date,'upload-session-v2',input_actor,true,previous.id);
    insert into public.supplier_price_upload_sessions
      (id,organization_id,release_id,idempotency_key,storage_bucket,storage_object_path,file_name,content_type,
       total_bytes,checksum_sha256,status,expires_at,created_by)
      values(upload.id,input_org,upload.release_id,upload_key,upload.storage_bucket,upload.storage_object_path,
        safe_name,input_content_type,input_bytes,input_checksum,'created',upload.expires_at,input_actor);
  exception when unique_violation then
    if exists(select 1 from public.supplier_price_releases r where r.organization_id=input_org
      and r.supplier_id=input_supplier and r.brand_id=input_brand and r.source_file_sha256=input_checksum
      and r.mode='replace' and r.reupload_of_release_id is not null
      and r.status not in ('published','failed','cancelled','superseded','archived'))
    then raise exception 'HISTORICAL_UPLOAD_IN_PROGRESS'; end if;
    raise;
  end;
  return jsonb_build_object('admission',jsonb_build_object(
    'session_id',upload.id,'release_id',upload.release_id,'status','created',
    'storage_bucket',upload.storage_bucket,'storage_object_path',upload.storage_object_path,
    'total_bytes',input_bytes,'uploaded_bytes',0,'expires_at',upload.expires_at));
end;
$func$;

revoke all on function public.supplier_price_historical_upload(uuid,uuid,uuid,uuid,text,text,text,bigint,date,uuid,uuid,uuid)
  from public,anon,authenticated;
grant execute on function public.supplier_price_historical_upload(uuid,uuid,uuid,uuid,text,text,text,bigint,date,uuid,uuid,uuid)
  to service_role;
notify pgrst,'reload schema';
