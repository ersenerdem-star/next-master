-- Allow the staging Romany watcher to prove equivalent reviewed content
-- without granting table reads or creating a second commercial release.
create function public.find_romany_equivalent_staging_review(
  input_brand uuid, input_checksum text, input_rows bigint,
  input_baseline text, input_first_list boolean
)
returns uuid
language sql
stable security definer
set search_path = ''
as $$
  select r.id
  from public.supplier_price_upload_sessions u
  join public.supplier_price_releases r on r.id = u.release_id and r.organization_id = u.organization_id
  join public.supplier_release_review_impacts i on i.release_id = r.id
  where r.organization_id = 'b0000000-0000-4000-8000-000000000001'::uuid
    and r.supplier_id = '6558a449-b4e8-4703-a88e-8278d5ece406'::uuid
    and r.brand_id = input_brand
    and u.status = 'uploaded' and r.mode = 'merge'
    and r.status in ('uploaded', 'parsing', 'validated')
    and input_checksum ~ '^[a-f0-9]{64}$' and u.checksum_sha256 = input_checksum
    and r.total_rows = input_rows and input_rows > 0
    and (
      i.baseline_version = input_baseline
      or (input_first_list and input_baseline ~ '^f-[0-9]{4}-[0-9]{2}-[0-9]{2}$'
        and i.baseline_kind = 'first' and i.added_count = input_rows and i.removed_count = 0
        and i.increased_count = 0 and i.decreased_count = 0)
    )
  order by r.source_date desc nulls last, r.id
  limit 1
$$;

revoke all on function public.find_romany_equivalent_staging_review(uuid,text,bigint,text,boolean)
  from public, anon, authenticated, service_role;
grant execute on function public.find_romany_equivalent_staging_review(uuid,text,bigint,text,boolean) to service_role;
