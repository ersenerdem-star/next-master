alter table public.supplier_release_review_impacts
  add column approved_at timestamptz,
  add column approved_by uuid,
  add column scope_review_required boolean not null default false,
  add column file_format text not null default 'csv' check (file_format in ('csv', 'csv_gzip')),
  add constraint supplier_release_review_approval_valid check (
    (approved_at is null and approved_by is null)
    or (approved_at is not null and approved_by is not null and not manual_review_required)
  );

update storage.buckets
set allowed_mime_types = array['text/csv', 'application/gzip']
where id = 'supplier-release-review';

alter policy supplier_release_review_files_admin_read on storage.objects
using (
  bucket_id = 'supplier-release-review'
  and exists (
    select 1 from public.supplier_release_review_impacts impact
    where name = impact.release_id::text ||
      case impact.file_format when 'csv_gzip' then '/differences.csv.gz' else '/differences.csv' end
      or (impact.uncertain_manual_count > 0 and name = impact.release_id::text ||
        case impact.file_format when 'csv_gzip' then '/manual-review.csv.gz' else '/manual-review.csv' end)
  )
);

create or replace function supplier_price_ingestion_internal.guard_publication_review_impact()
returns trigger language plpgsql set search_path = ''
as $$
begin
  if new.status = 'published' and exists (
    select 1 from public.supplier_release_review_impacts impact
    where impact.release_id = new.release_id and (impact.manual_review_required or impact.scope_review_required)
  ) then
    raise exception 'SUPPLIER_PRICE_REVIEW_REQUIRED';
  end if;
  return new;
end;
$$;

create function public.approve_supplier_release_price_review(input_release_id uuid)
returns timestamptz
language plpgsql
security definer
set search_path = ''
as $$
declare
  caller uuid := auth.uid();
  decision_at timestamptz;
begin
  if caller is null or coalesce(public.current_profile_role(), '') not in ('admin', 'superadmin')
      or not coalesce(public.profile_has_permission('supplier_prices.manage'), false) then
    raise exception 'SUPPLIER_PRICE_REVIEW_DENIED';
  end if;

  perform 1
  from public.supplier_price_releases release
  where release.id = input_release_id and release.organization_id = public.current_profile_org_id()
    and release.status = 'validated' and release.published_at is null
  for update;
  if not found then
    raise exception 'SUPPLIER_PRICE_REVIEW_NOT_ELIGIBLE';
  end if;

  update public.supplier_release_review_impacts impact
  set manual_review_required = false, approved_at = pg_catalog.now(), approved_by = caller
  where impact.release_id = input_release_id and impact.manual_review_required
  returning impact.approved_at into decision_at;
  if not found then
    select approved_at into decision_at from public.supplier_release_review_impacts
    where release_id = input_release_id;
  end if;
  if decision_at is null then
    raise exception 'SUPPLIER_PRICE_REVIEW_NOT_ELIGIBLE';
  end if;
  return decision_at;
end;
$$;

revoke all on function public.approve_supplier_release_price_review(uuid) from public, anon, authenticated;
grant execute on function public.approve_supplier_release_price_review(uuid) to authenticated;
