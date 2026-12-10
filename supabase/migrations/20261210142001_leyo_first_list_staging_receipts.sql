-- Register first-list review scopes in staging only.
insert into public.brands (id, organization_id, name) values
  ('f4545541-f718-4c97-b894-25ee59633cfa','b0000000-0000-4000-8000-000000000001','BMW'),
  ('b805aef2-0b00-45ab-b89b-419a0b1cb8ca','b0000000-0000-4000-8000-000000000001','Ford'),
  ('6e661df7-6038-4f96-b96a-187df55e4761','b0000000-0000-4000-8000-000000000001','Isuzu');

alter table public.supplier_release_review_impacts
  drop constraint supplier_release_review_impacts_baseline_kind_check,
  add constraint supplier_release_review_impacts_baseline_kind_check
    check (baseline_kind in ('published','legacy','first'));

-- A new Leyo price can overlap an existing manually maintained customer price.
do $$
declare
  previous_constraint text;
begin
  select conname into strict previous_constraint from pg_constraint
  where conrelid='public.supplier_release_review_impacts'::regclass
    and contype='c' and pg_get_constraintdef(oid) like 'CHECK ((uncertain_manual_count <=%';
  execute format('alter table public.supplier_release_review_impacts drop constraint %I',previous_constraint);
end;
$$;
alter table public.supplier_release_review_impacts
  add constraint supplier_release_review_impacts_manual_count_check
    check (uncertain_manual_count <= increased_count + decreased_count + removed_count + added_count);

-- Resolve idempotency receipts only for the configured Leyo review scopes.
create or replace function public.find_leyo_staging_receipt(input_source text, input_idempotency_key text)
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
  where u.idempotency_key=input_idempotency_key
    and input_idempotency_key ~ ('^leyo-source:' || input_source || ':[0-9a-f]{64}:[0-9a-f]{64}$')
    and r.organization_id='b0000000-0000-4000-8000-000000000001'::uuid
    and r.supplier_id='139c4256-92f1-4493-bc13-3dcdbca31b97'::uuid
    and r.brand_id=case input_source
      when 'daf' then '0f635d98-a96e-4145-a8c8-3dcd3b9a3665'::uuid
      when 'iveco' then '4fc24bfd-17f8-4eea-b945-a79e9e97f55b'::uuid
      when 'man-truck' then '6590f62e-6d38-43b3-8769-b2a0dcbde3c7'::uuid
      when 'scania' then 'ef62f70a-d5e5-4cab-891e-d98e7da4a16d'::uuid
      when 'volvo-truck' then '8c29da00-4a94-49d5-9c82-42eb08a7c099'::uuid
      when 'bmw' then 'f4545541-f718-4c97-b894-25ee59633cfa'::uuid
      when 'ford' then 'b805aef2-0b00-45ab-b89b-419a0b1cb8ca'::uuid
      when 'isuzu' then '6e661df7-6038-4f96-b96a-187df55e4761'::uuid
      when 'mercedes-benz' then 'b0261209-0000-4000-8000-000000000005'::uuid
    end
    and u.status='uploaded' and r.mode='merge'
    and r.status in ('uploaded','parsing','validated','published','superseded');
$$;

revoke all on function public.find_leyo_staging_receipt(text,text) from public, anon, authenticated, service_role;
grant execute on function public.find_leyo_staging_receipt(text,text) to service_role;
