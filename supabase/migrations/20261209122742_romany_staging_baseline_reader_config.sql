create table public.romany_production_baseline_config (
  singleton boolean primary key default true check (singleton),
  reader_secret text not null check (reader_secret ~ '^[0-9a-f]{64}$'),
  production_public_key text not null check (length(production_public_key) between 25 and 1000)
);
alter table public.romany_production_baseline_config enable row level security;
revoke all on public.romany_production_baseline_config from public, anon, authenticated, service_role;
grant select on public.romany_production_baseline_config to service_role;

alter table public.supplier_release_review_impacts add column baseline_version text;

update storage.buckets
set allowed_mime_types = array['text/csv', 'application/gzip', 'application/json']
where id = 'supplier-release-review';
