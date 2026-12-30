-- Keep the existing manual-price review requirement on staged delta decisions.
create function supplier_price_ingestion_internal.require_staging_delta_price_review()
returns trigger language plpgsql set search_path='' as $$
begin
  if not exists (select 1 from public.supplier_release_review_impacts i where i.release_id=new.candidate_id)
    or exists (select 1 from public.supplier_release_review_impacts i where i.release_id=new.candidate_id
      and i.manual_review_required and i.approved_at is null)
  then raise exception 'STAGING_PUBLICATION_PRICE_REVIEW_REQUIRED'; end if;
  return new;
end $$;
revoke all on function supplier_price_ingestion_internal.require_staging_delta_price_review()
  from public, anon, authenticated, service_role;
create trigger staging_delta_price_review_required
  before insert on supplier_price_ingestion_internal.staging_delta_decisions
  for each row execute function supplier_price_ingestion_internal.require_staging_delta_price_review();
