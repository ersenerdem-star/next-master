-- Lock the release at enqueue time as well as when its action runs. If a
-- cancellation commits while a request waits, the request cannot enter the queue.
create function supplier_price_ingestion_internal.guard_admin_action_cancelled_release()
returns trigger
language plpgsql
set search_path = ''
as $$
declare
  release_status text;
begin
  select r.status into release_status
  from public.supplier_price_releases r
  where r.id = new.release_id and r.organization_id = new.organization_id
  for share;
  if not found then
    raise exception 'ACTION_SCOPE_DENIED';
  end if;
  if release_status = 'cancelled' then
    raise exception 'ACTION_STATE_DENIED';
  end if;
  return new;
end;
$$;

revoke all on function supplier_price_ingestion_internal.guard_admin_action_cancelled_release()
from public, anon, authenticated, service_role;

create trigger admin_release_actions_cancelled_release_guard
before insert on supplier_price_ingestion_internal.admin_release_actions
for each row execute function supplier_price_ingestion_internal.guard_admin_action_cancelled_release();

create function supplier_price_ingestion_internal.admin_release_upload_can_cancel(
  release public.supplier_price_releases
)
returns boolean
language sql
stable
set search_path = ''
as $$
  select coalesce(
    release.status = 'validated'
    and release.published_at is null
    and supplier_price_ingestion_internal.admin_action_source_verified(release.id)
    and not exists (
      select 1 from supplier_price_ingestion_internal.admin_release_actions a
      where a.release_id = release.id and a.status in ('queued', 'running')
    )
    and not exists (
      select 1 from public.supplier_price_publications p
      where p.release_id = release.id
    )
    and not exists (
      select 1 from public.supplier_current_price_pointers p
      where p.release_id = release.id
    ),
    false
  );
$$;

revoke all on function supplier_price_ingestion_internal.admin_release_upload_can_cancel(public.supplier_price_releases)
from public, anon, authenticated, service_role;

create function public.get_supplier_release_action_evidence_with_cancel(
  input_project_ref text, input_actor_id uuid, input_organization_id uuid,
  input_auth_session_id uuid, input_token_iat bigint, input_token_exp bigint, input_release_id uuid
)
returns jsonb
language plpgsql
security definer
set search_path = ''
set lock_timeout = '2s'
as $$
declare
  evidence jsonb;
  result jsonb;
begin
  -- Check the same project, admin session and tenant as ordinary publication.
  evidence := public.get_supplier_release_action_evidence(
    input_project_ref, input_actor_id, input_organization_id,
    input_auth_session_id, input_token_iat, input_token_exp, input_release_id
  );

  select jsonb_build_object(
    'canCancel', evidence->>'status' = 'validated'
      and r.review_revision = (evidence->>'reviewRevision')::bigint
      and supplier_price_ingestion_internal.admin_release_upload_can_cancel(r),
    'sourceFileName', (
      select u.file_name
      from supplier_price_ingestion_internal.handoffs h
      join public.supplier_price_upload_sessions u
        on u.id = h.session_id and u.release_id = h.release_id and u.organization_id = h.organization_id
      where h.release_id = r.id and h.organization_id = r.organization_id
        and h.source_path = r.source_file_path and h.source_sha256 = r.source_file_sha256
        and u.storage_object_path = r.source_file_path and u.checksum_sha256 = r.source_file_sha256
        and u.status = 'uploaded'
        and u.file_name ~ '^[A-Za-z0-9._-]{1,180}$'
    )
  ) into result
  from public.supplier_price_releases r
  where r.id = input_release_id and r.organization_id = input_organization_id;

  if not found then
    raise exception 'ACTION_SCOPE_DENIED';
  end if;
  return evidence || result;
end;
$$;

create function public.cancel_supplier_release_upload(
  input_project_ref text, input_actor_id uuid, input_organization_id uuid,
  input_auth_session_id uuid, input_token_iat bigint, input_token_exp bigint,
  input_release_id uuid, input_expected_review_revision bigint
)
returns jsonb
language plpgsql
security definer
set search_path = ''
set lock_timeout = '2s'
as $$
declare
  release public.supplier_price_releases%rowtype;
  receipt jsonb := jsonb_build_object('releaseId', input_release_id, 'status', 'cancelled');
begin
  perform supplier_price_ingestion_internal.admin_action_target(input_project_ref);
  perform supplier_price_ingestion_internal.admin_action_session(
    input_actor_id, input_organization_id, input_auth_session_id, input_token_iat, input_token_exp
  );
  if input_release_id is null
     or input_expected_review_revision is null or input_expected_review_revision < 0 then
    raise exception 'ACTION_INPUT_INVALID';
  end if;

  -- Use the publisher's lock order before taking the release row lock.
  perform pg_advisory_xact_lock(hashtextextended('supplier-price-publication:' || input_organization_id::text, 0));
  perform pg_advisory_xact_lock(hashtextextended('supplier-price-identity:' || input_organization_id::text, 0));

  select * into release from public.supplier_price_releases
  where id = input_release_id and organization_id = input_organization_id
  for update;
  if not found then
    raise exception 'ACTION_SCOPE_DENIED';
  end if;

  if release.status = 'cancelled' and release.error_code = 'ACTION_UPLOAD_CANCELLED'
     and release.review_revision - 1 = input_expected_review_revision then
    return receipt;
  end if;
  if release.review_revision <> input_expected_review_revision then
    raise exception 'ACTION_STALE_EVIDENCE';
  end if;
  if not supplier_price_ingestion_internal.admin_release_upload_can_cancel(release) then
    raise exception 'ACTION_STATE_DENIED';
  end if;

  update public.supplier_price_releases
  set status = 'cancelled',
      error_code = 'ACTION_UPLOAD_CANCELLED',
      error_message = 'Upload cancelled by an administrator before publication.',
      review_revision = review_revision + 1,
      updated_at = now()
  where id = release.id and organization_id = release.organization_id;

  insert into public.supplier_price_release_events (
    release_id, event_type, stage, status, total_rows, worker_version, error_code, error_message
  ) values (
    release.id, 'release_upload_cancelled', 'review', 'cancelled', release.total_rows,
    'admin-upload-cancel-v1', 'ACTION_UPLOAD_CANCELLED',
    format('Upload cancelled before publication by administrator %s.', input_actor_id)
  );

  return receipt;
end;
$$;

revoke all on function public.get_supplier_release_action_evidence_with_cancel(text, uuid, uuid, uuid, bigint, bigint, uuid)
from public, anon, authenticated, service_role;
grant execute on function public.get_supplier_release_action_evidence_with_cancel(text, uuid, uuid, uuid, bigint, bigint, uuid)
to service_role;

revoke all on function public.cancel_supplier_release_upload(text, uuid, uuid, uuid, bigint, bigint, uuid, bigint)
from public, anon, authenticated, service_role;
grant execute on function public.cancel_supplier_release_upload(text, uuid, uuid, uuid, bigint, bigint, uuid, bigint)
to service_role;

notify pgrst, 'reload schema';
