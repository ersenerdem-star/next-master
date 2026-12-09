create table public.supplier_release_review_impacts (
  release_id uuid primary key references public.supplier_price_releases(id) on delete restrict,
  compared_on date not null,
  baseline_kind text not null check (baseline_kind in ('published', 'legacy')),
  added_count integer not null check (added_count >= 0),
  removed_count integer not null check (removed_count >= 0),
  increased_count integer not null check (increased_count >= 0),
  decreased_count integer not null check (decreased_count >= 0),
  excluded_count integer not null check (excluded_count >= 0),
  uncertain_manual_count integer not null check (uncertain_manual_count >= 0),
  manual_review_required boolean not null,
  preview_rows jsonb not null default '[]'::jsonb
    check (jsonb_typeof(preview_rows) = 'array' and jsonb_array_length(preview_rows) <= 12),
  check (uncertain_manual_count <= increased_count + decreased_count + removed_count),
  check (not manual_review_required or uncertain_manual_count > 0)
);

alter table public.supplier_release_review_impacts enable row level security;
revoke all on public.supplier_release_review_impacts from public, anon, authenticated;
grant select on public.supplier_release_review_impacts to authenticated;
grant select, insert, update on public.supplier_release_review_impacts to service_role;

create policy supplier_release_review_impacts_admin_read
  on public.supplier_release_review_impacts for select to authenticated
  using (
    public.current_profile_role() in ('admin', 'superadmin')
    and release_id in (
      select id from public.supplier_price_releases
      where organization_id = public.current_profile_org_id()
    )
  );

insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('supplier-release-review', 'supplier-release-review', false, 20000000, array['text/csv']);

create policy supplier_release_review_files_admin_read
  on storage.objects for select to authenticated
  using (
    bucket_id = 'supplier-release-review'
    and exists (
      select 1 from public.supplier_release_review_impacts impact
      where name = impact.release_id::text || '/differences.csv'
        or (impact.uncertain_manual_count > 0 and name = impact.release_id::text || '/manual-review.csv')
    )
  );

create function supplier_price_ingestion_internal.guard_publication_review_impact()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if new.status = 'published' and exists (
    select 1 from public.supplier_release_review_impacts impact
    where impact.release_id = new.release_id and impact.manual_review_required
  ) then
    raise exception 'SUPPLIER_MANUAL_PRICE_REVIEW_REQUIRED';
  end if;
  return new;
end;
$$;

revoke execute on function supplier_price_ingestion_internal.guard_publication_review_impact()
  from public, anon, authenticated;

create trigger supplier_price_publication_review_impact_guard
  before insert or update of status on public.supplier_price_publications
  for each row execute function supplier_price_ingestion_internal.guard_publication_review_impact();
