-- Apply after the claim and patch RPCs and the compatible workers are live.
-- Only price-export job mutations are fenced.
set local lock_timeout = '2s';
create schema if not exists price_export_worker_private;
revoke all on schema price_export_worker_private from public, anon, authenticated;

create or replace function price_export_worker_private.guard_job_update()
returns trigger
language plpgsql
set search_path = pg_catalog
as $function$
declare
  follower_fields constant text[] := array[
    'scope', 'status', 'file_name', 'content_type', 'storage_bucket',
    'storage_path', 'row_count', 'byte_size', 'progress_done', 'progress_total',
    'progress_message', 'error_message', 'finalized_at', 'failed_at', 'updated_at'
  ];
  expiration_fields constant text[] := array['status', 'expires_at', 'progress_message', 'updated_at'];
begin
  -- The RPC scopes this internal marker to one job and one SQL statement's
  -- transaction. It is an old-binary compatibility fence, not protection
  -- against a privileged SQL session that can issue arbitrary statements.
  if current_setting('next_master.price_export_job_mutator', true) = old.id::text then
    return new;
  end if;

  -- Existing SECURITY DEFINER follower updates, in production owned by
  -- postgres, propagate a leader's result or fail an orphan follower. A
  -- direct service-role write cannot use this exception.
  if current_user = 'postgres'
    and old.audience = 'portal' and old.export_type = 'portal_price_list'
    and old.scope ? 'sharedLeaderJobId'
    and old.status in ('queued', 'running') and new.status in ('failed', 'finalized')
    and new.scope - 'artifactParts' = old.scope - 'artifactParts'
    and (to_jsonb(new) - follower_fields) = (to_jsonb(old) - follower_fields) then
    return new;
  end if;

  -- findReusableExportJob expires corrupt/incomplete cached receipts before
  -- admitting a fresh job. Do not let a direct caller expire a usable receipt
  -- or change any artifact field while taking this cache-recovery exception.
  if old.status = 'finalized' and new.status = 'expired'
    and new.expires_at <= old.expires_at
    and new.expires_at <= clock_timestamp() + interval '30 seconds'
    and new.progress_message = 'Expired incomplete export cache; regenerating full export.'
    and (old.row_count < 1 or coalesce(old.progress_total, 0) < 1
      or old.row_count <> old.progress_total or old.byte_size < 1
      or coalesce(old.progress_message, '') ilike '%limited to%'
      or nullif(old.storage_bucket, '') is null or nullif(old.storage_path, '') is null
      or nullif(old.file_name, '') is null or nullif(old.content_type, '') is null)
    and (to_jsonb(new) - expiration_fields) = (to_jsonb(old) - expiration_fields) then
    return new;
  end if;

  raise exception using errcode = '42501', message = 'PRICE_EXPORT_JOB_REQUIRES_FENCED_UPDATE';
end
$function$;

revoke all on function price_export_worker_private.guard_job_update() from public, anon, authenticated, service_role;

-- requested_by is deliberately not in the trigger target list. The existing
-- profile FK may set it to null on user deletion without touching worker state.
create trigger price_export_job_worker_fence
before update of id, organization_id, audience, export_type, status, scope,
  cache_key, data_version, file_name, content_type, storage_bucket, storage_path,
  row_count, byte_size, progress_done, progress_total, progress_message,
  error_message, started_at, finalized_at, failed_at, expires_at, created_at,
  updated_at, worker_lease_owner, worker_lease_expires_at
on public.app_export_jobs
for each row when (
  (old.audience = 'admin' and old.export_type = 'admin_price_list')
  or (old.audience = 'portal' and old.export_type = 'portal_price_list')
  or (new.audience = 'admin' and new.export_type = 'admin_price_list')
  or (new.audience = 'portal' and new.export_type = 'portal_price_list')
)
execute function price_export_worker_private.guard_job_update();
