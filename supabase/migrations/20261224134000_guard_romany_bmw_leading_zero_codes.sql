begin;
set local lock_timeout = '5s';

create function supplier_price_ingestion_internal.guard_romany_bmw_leading_zero_codes()
returns trigger language plpgsql security definer set search_path = '' as $$
begin
  if exists (
      select 1 from public.suppliers s
      where (s.id, s.organization_id) = (new.supplier_id, new.organization_id) and lower(btrim(s.name)) = 'romany'
    ) and exists (
      select 1 from public.brands b
      where (b.id, b.organization_id) = (new.brand_id, new.organization_id) and lower(btrim(b.name)) = 'bmw'
    ) and exists (
      select 1 from public.supplier_price_release_rows r
      where r.release_id = new.release_id and r.normalized_code in ('1402720257', '7148905084', '7149626259')
        and r.row_status = 'accepted'
    ) then
    raise check_violation using message = 'ROMANY_BMW_LEADING_ZERO_REQUIRED',
      detail = 'Use 01402720257, 07148905084 and 07149626259 before publishing the Romany BMW list.';
  end if;
  return new;
end
$$;

revoke all on function supplier_price_ingestion_internal.guard_romany_bmw_leading_zero_codes() from public, anon, authenticated, service_role;

create trigger guard_romany_bmw_leading_zero_codes
before insert or update of release_id, publication_id on public.supplier_current_price_pointers
for each row execute function supplier_price_ingestion_internal.guard_romany_bmw_leading_zero_codes();

commit;
