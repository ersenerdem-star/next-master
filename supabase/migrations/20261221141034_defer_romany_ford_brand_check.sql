-- Keep Ford's full brand comparison out of the verified upload request.
-- The release itself is the durable work item and remains blocked while pending.
create extension if not exists pg_cron with schema pg_catalog;

create function supplier_price_validation_internal.is_large_romany_ford(
  input_release public.supplier_price_releases
)
returns boolean
language sql
immutable
set search_path = ''
as $$
  select input_release.source_verification_required is true
    and input_release.total_rows >= 50000
    and (
      (input_release.organization_id, input_release.supplier_id, input_release.brand_id) =
      ('1e4c5e99-e387-41aa-a6d3-cbe74558f766'::uuid, '61879f2b-b0a2-493e-b7c4-0aabba63752c'::uuid, '2f0384e3-59cd-4fca-88e6-0f362ae26678'::uuid)
      or
      (input_release.organization_id, input_release.supplier_id, input_release.brand_id) =
      ('b0000000-0000-4000-8000-000000000001'::uuid, '6558a449-b4e8-4703-a88e-8278d5ece406'::uuid, 'b805aef2-0b00-45ab-b89b-419a0b1cb8ca'::uuid)
    );
$$;

create function supplier_price_validation_internal.complete_pending_romany_ford_brand_check()
returns text
language plpgsql
set search_path = ''
as $$
declare
  pending public.supplier_price_releases%rowtype;
  audit jsonb;
  rows_sha256 text;
  result_error_code text;
  result_error_message text;
  prior_publication_id uuid;
begin
  select r.* into pending
  from public.supplier_price_releases r
  where r.status = 'validated'
    and r.error_code = 'BRAND_IDENTITY_COMPARISON_UNAVAILABLE'
    and r.brand_identity_audit->>'reason' = 'BRAND_IDENTITY_CHECK_PENDING'
    and supplier_price_validation_internal.is_large_romany_ford(r)
  order by r.validated_at, r.id
  limit 1;
  if not found then return 'idle'; end if;

  if not pg_catalog.pg_try_advisory_xact_lock(
    pg_catalog.hashtextextended('romany-ford-brand-check:' || pending.id::text, 0)
  ) then return 'busy'; end if;

  if not supplier_price_ingestion_internal.admin_action_source_verified(pending.id) then
    raise exception 'FORD_BRAND_CHECK_SOURCE_UNVERIFIED';
  end if;

  -- Rows are already validated and immutable. Compute outside the organization
  -- lock so other supplier uploads can finalize while Ford is being compared.
  audit := supplier_price_validation_internal.overlap_candidate_audit(pending.id);
  if audit->>'checked' is distinct from 'true' then
    raise exception 'FORD_BRAND_CHECK_COMPARISON_UNAVAILABLE';
  end if;

  if audit->>'distinct_incoming_codes' = '0' then
    result_error_code := 'BRAND_IDENTITY_EMPTY_CODES';
    result_error_message := 'No usable product codes were found. Publication is blocked.';
  elsif audit->>'review_required' is distinct from 'false' then
    result_error_code := 'CROSS_BRAND_BULK_OVERLAP';
    result_error_message := 'File validated; brand identity needs review before publication.';
    rows_sha256 := supplier_price_validation_internal.overlap_rows_sha256(pending.id);
  end if;

  if not pg_catalog.pg_try_advisory_xact_lock(
    pg_catalog.hashtextextended('supplier-price-identity:' || pending.organization_id::text, 0)
  ) then return 'busy'; end if;

  -- Keep a concurrent administrator decision or cancellation authoritative.
  perform 1 from public.supplier_price_releases r
  where r.id = pending.id and r.status = 'validated'
    and r.error_code = 'BRAND_IDENTITY_COMPARISON_UNAVAILABLE'
    and r.brand_identity_audit = pending.brand_identity_audit
    and r.review_revision = pending.review_revision
    and r.source_file_sha256 = pending.source_file_sha256
  for update skip locked;
  if not found then return 'changed'; end if;

  update public.supplier_price_releases
  set brand_identity_audit = audit,
      error_code = result_error_code,
      error_message = result_error_message,
      updated_at = clock_timestamp()
  where id = pending.id;

  if result_error_code = 'CROSS_BRAND_BULK_OVERLAP'
    and audit->>'full_match_fingerprint' ~ '^[a-f0-9]{64}$' then
    select p.publication_id into prior_publication_id
    from public.supplier_current_price_pointers p
    where p.organization_id = pending.organization_id and p.supplier_id = pending.supplier_id
      and p.brand_id = pending.brand_id;
    insert into supplier_price_validation_internal.large_overlap_review_evidence
      (release_id, review_revision, source_sha256, rows_sha256, expected_publication_id, audit)
    values (pending.id, pending.review_revision, pending.source_file_sha256,
      rows_sha256, prior_publication_id, audit)
    on conflict (release_id) do update
      set review_revision = excluded.review_revision, source_sha256 = excluded.source_sha256,
        rows_sha256 = excluded.rows_sha256, expected_publication_id = excluded.expected_publication_id,
        audit = excluded.audit;
  end if;

  insert into public.supplier_price_release_events
    (release_id, event_type, stage, status, cursor, processed_rows, total_rows,
     worker_version, error_code, error_message)
  values (pending.id, 'release_validated', 'validation',
    case when result_error_code is null then 'completed' else 'review' end,
    pending.current_cursor, pending.processed_rows, pending.total_rows,
    'ford-brand-check-v1', result_error_code, result_error_message);
  return case when result_error_code is null then 'checked' else 'review' end;
end
$$;

revoke all on function supplier_price_validation_internal.is_large_romany_ford(public.supplier_price_releases)
  from public, anon, authenticated, service_role;
revoke all on function supplier_price_validation_internal.complete_pending_romany_ford_brand_check()
  from public, anon, authenticated, service_role;

select cron.schedule('supplier-romany-ford-brand-check', '*/5 * * * *', $sql$
  set statement_timeout = '8min';
  set lock_timeout = '4s';
  set work_mem = '4MB';
  set hash_mem_multiplier = 1;
  set jit = off;
  set max_parallel_workers_per_gather = 0;
  select supplier_price_validation_internal.complete_pending_romany_ford_brand_check();
$sql$);

-- Keep each environment's existing row checks, including staging's origin
-- identity contract. Only substitute the initial brand comparison branch.
do $migration$
declare
  current_definition text := pg_get_functiondef(
    'public.complete_supplier_price_release_duckdb_validation(uuid,integer,integer,integer,integer,integer,integer,integer,integer)'::regprocedure
  );
  old_audit text := $old$
      v_audit := supplier_price_validation_internal.cross_brand_audit(input_release_id);$old$;
  new_audit text := $new$
      if supplier_price_validation_internal.is_large_romany_ford(v_release)
        and exists (select 1 from cron.job j where j.jobname = 'supplier-romany-ford-brand-check' and j.active) then
        v_audit := jsonb_build_object('policy','cross-brand-v3','checked',false,
          'review_required',true,'reason','BRAND_IDENTITY_CHECK_PENDING');
      else
        v_audit := supplier_price_validation_internal.cross_brand_audit(input_release_id);
      end if;$new$;
  old_message text := $old$v_error_message := 'File validated; brand comparison is unavailable. Complete checks before publication.';$old$;
  new_message text := $new$v_error_message := case when v_audit->>'reason' = 'BRAND_IDENTITY_CHECK_PENDING'
        then 'File validated; the background Ford brand check is pending.'
        else 'File validated; brand comparison is unavailable. Complete checks before publication.' end;$new$;
begin
  if length(current_definition) - length(replace(current_definition, old_audit, '')) <> length(old_audit)
     or length(current_definition) - length(replace(current_definition, old_message, '')) <> length(old_message) then
    raise exception 'FORD_BRAND_CHECK_FINALIZER_VERSION_MISMATCH';
  end if;
  execute replace(replace(current_definition, old_audit, new_audit), old_message, new_message);
end
$migration$;
