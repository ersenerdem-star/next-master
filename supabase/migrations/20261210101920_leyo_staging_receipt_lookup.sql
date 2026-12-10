-- Scope retry/deduplication to the staging Leyo Scania supplier and brand.
create function public.find_leyo_scania_staging_receipt(input_idempotency_key text)
returns jsonb
language sql
stable
security definer
set search_path = ''
as $$
  select pg_catalog.jsonb_build_object('releaseId',r.id)
  from public.supplier_price_upload_sessions u
  join public.supplier_price_releases r on r.id=u.release_id and r.organization_id=u.organization_id
  join public.supplier_release_review_impacts i on i.release_id=r.id
  where u.idempotency_key=input_idempotency_key and
    input_idempotency_key ~ '^leyo-source:scania:[0-9a-f]{64}:[0-9a-f]{64}$'
    and (r.organization_id,r.supplier_id,r.brand_id)=(
      'b0000000-0000-4000-8000-000000000001'::uuid,
      '139c4256-92f1-4493-bc13-3dcdbca31b97'::uuid,
      'ef62f70a-d5e5-4cab-891e-d98e7da4a16d'::uuid)
    and u.status='uploaded' and r.mode='merge'
    and r.status in ('uploaded','parsing','validated','published','superseded');
$$;

revoke all on function public.find_leyo_scania_staging_receipt(text) from public, anon, authenticated, service_role;
grant execute on function public.find_leyo_scania_staging_receipt(text) to service_role;
