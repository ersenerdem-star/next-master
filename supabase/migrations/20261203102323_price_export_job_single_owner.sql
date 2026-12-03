-- Limit the worker protocol to price export jobs. Existing rows and storage
-- files are unchanged when these functions are installed.
create function public.claim_price_export_job(
  p_organization_id uuid, p_job_id uuid,
  p_expected_audience text, p_expected_export_type text
) returns setof public.app_export_jobs
language plpgsql security invoker
set search_path = pg_catalog
as $function$
declare
  job public.app_export_jobs%rowtype;
  checked_at timestamptz;
  previous_mutator text;
begin
  if p_organization_id is null or p_job_id is null
     or ((p_expected_audience = 'admin' and p_expected_export_type = 'admin_price_list')
      or (p_expected_audience = 'portal' and p_expected_export_type = 'portal_price_list')) is not true then
    return;
  end if;

  select * into job from public.app_export_jobs
    where id = p_job_id and organization_id = p_organization_id for update nowait;
  if not found then return; end if;
  checked_at := clock_timestamp();
  if job.expires_at <= checked_at
     or job.audience is distinct from p_expected_audience
     or job.export_type is distinct from p_expected_export_type
     or job.status not in ('queued', 'running')
     or job.scope ? 'sharedLeaderJobId' then
    return;
  end if;

  if job.status = 'queued' then
    if job.worker_lease_owner is not null or job.worker_lease_expires_at is not null then return; end if;
  elsif job.worker_lease_owner is null and job.worker_lease_expires_at is null then
    -- Older inline workers did not set a lease. Leave fresh work alone.
    if job.updated_at > checked_at - interval '120 seconds' then return; end if;
  else
    if job.worker_lease_owner is null or job.worker_lease_expires_at is null
       or job.worker_lease_expires_at > checked_at then return; end if;
  end if;

  previous_mutator := current_setting('next_master.price_export_job_mutator', true);
  perform set_config('next_master.price_export_job_mutator', job.id::text, true);
  return query update public.app_export_jobs
    set status = 'running', started_at = coalesce(job.started_at, checked_at),
        worker_lease_owner = gen_random_uuid()::text,
        worker_lease_expires_at = checked_at + interval '120 seconds',
        error_message = null
    where id = job.id and organization_id = job.organization_id returning *;
  perform set_config('next_master.price_export_job_mutator', coalesce(previous_mutator, ''), true);
end
$function$;

create function public.patch_price_export_job(
  p_organization_id uuid, p_job_id uuid, p_owner_token text, p_patch jsonb
) returns setof public.app_export_jobs
language plpgsql security invoker
set search_path = pg_catalog
as $function$
declare
  job public.app_export_jobs%rowtype;
  candidate public.app_export_jobs%rowtype;
  checked_at timestamptz;
  previous_mutator text;
begin
  if p_organization_id is null or p_job_id is null or p_owner_token is null
     or jsonb_typeof(p_patch) is distinct from 'object' then
    raise exception using errcode = '22023', message = 'EXPORT_PATCH_INVALID';
  end if;
  if exists (
    select from jsonb_object_keys(p_patch) as field
    where field <> all (array[
      'status', 'progress_done', 'progress_total', 'row_count', 'error_message',
      'progress_message', 'file_name', 'content_type', 'storage_bucket', 'storage_path',
      'byte_size', 'finalized_at', 'failed_at'
    ])
  ) then
    raise exception using errcode = '22023', message = 'EXPORT_PATCH_FIELD_INVALID';
  end if;

  select * into job from public.app_export_jobs
    where id = p_job_id and organization_id = p_organization_id for update nowait;
  if not found then return; end if;
  checked_at := clock_timestamp();
  if job.status <> 'running' or job.worker_lease_owner is distinct from p_owner_token
     or job.worker_lease_expires_at is null or job.worker_lease_expires_at <= checked_at
     or job.expires_at <= checked_at
     or not ((job.audience = 'admin' and job.export_type = 'admin_price_list')
          or (job.audience = 'portal' and job.export_type = 'portal_price_list'))
     or job.scope ? 'sharedLeaderJobId' then
    return;
  end if;

  candidate := jsonb_populate_record(job, p_patch);
  if candidate.status is null or candidate.status not in ('running', 'queued', 'failed', 'finalized') then
    raise exception using errcode = '22023', message = 'EXPORT_PATCH_STATUS_INVALID';
  end if;
  if candidate.status = 'finalized' and (
    candidate.finalized_at is null or nullif(candidate.storage_bucket, '') is null
    or nullif(candidate.storage_path, '') is null or nullif(candidate.file_name, '') is null
    or nullif(candidate.content_type, '') is null or coalesce(candidate.byte_size, 0) <= 0
    or coalesce(candidate.row_count, 0) <= 0 or candidate.progress_total is distinct from candidate.row_count
    or candidate.progress_done is distinct from candidate.row_count
  ) then
    raise exception using errcode = '22023', message = 'EXPORT_PATCH_FINAL_INVALID';
  end if;
  if candidate.status = 'failed' and candidate.failed_at is null then
    raise exception using errcode = '22023', message = 'EXPORT_PATCH_FAILURE_INVALID';
  end if;

  previous_mutator := current_setting('next_master.price_export_job_mutator', true);
  perform set_config('next_master.price_export_job_mutator', job.id::text, true);
  if p_patch = '{}'::jsonb then
    return query update public.app_export_jobs
      set worker_lease_expires_at = checked_at + interval '120 seconds'
      where id = job.id and organization_id = job.organization_id returning *;
  elsif candidate.status = 'finalized' then
    -- The existing AFTER UPDATE OF status trigger finalizes shared followers.
    return query update public.app_export_jobs set
      status = 'finalized', finalized_at = candidate.finalized_at,
      file_name = candidate.file_name, content_type = candidate.content_type,
      storage_bucket = candidate.storage_bucket, storage_path = candidate.storage_path,
      row_count = candidate.row_count, byte_size = candidate.byte_size,
      progress_done = candidate.progress_done, progress_total = candidate.progress_total,
      progress_message = candidate.progress_message, error_message = candidate.error_message,
      worker_lease_owner = null, worker_lease_expires_at = null
      where id = job.id and organization_id = job.organization_id returning *;
  elsif candidate.status in ('queued', 'failed') then
    return query update public.app_export_jobs set
      status = candidate.status, failed_at = candidate.failed_at,
      row_count = candidate.row_count, progress_done = candidate.progress_done,
      progress_total = candidate.progress_total, progress_message = candidate.progress_message,
      error_message = candidate.error_message, worker_lease_owner = null, worker_lease_expires_at = null
      where id = job.id and organization_id = job.organization_id returning *;
  else
    return query update public.app_export_jobs set
      progress_done = candidate.progress_done, progress_total = candidate.progress_total,
      row_count = candidate.row_count, progress_message = candidate.progress_message,
      error_message = candidate.error_message, worker_lease_expires_at = checked_at + interval '120 seconds'
      where id = job.id and organization_id = job.organization_id returning *;
  end if;
  perform set_config('next_master.price_export_job_mutator', coalesce(previous_mutator, ''), true);
end
$function$;

revoke all on function public.claim_price_export_job(uuid, uuid, text, text) from public, anon, authenticated;
revoke all on function public.patch_price_export_job(uuid, uuid, text, jsonb) from public, anon, authenticated;
grant execute on function public.claim_price_export_job(uuid, uuid, text, text) to service_role;
grant execute on function public.patch_price_export_job(uuid, uuid, text, jsonb) to service_role;
