-- Stop only the supplier keyword-search queue after a confirmed access denial.
-- Exact catalog products, sitemap reads, and already-reviewed receipts keep their existing routes.
set local lock_timeout = '2s';
set local statement_timeout = '10s';

create table supplier_price_ingestion_internal.catalog_secondary_keyword_access_holds (
  organization_id uuid primary key references public.organizations(id),
  review_id uuid not null,
  request_url text not null check (
    length(request_url) <= 2048
    and request_url ~ '^https://spareto[.]com/products[?]([^#]*&)?keywords=[^&#]+(&[^#]*)?$'
  ),
  denied_at timestamptz not null,
  recorded_at timestamptz not null default now()
);
alter table supplier_price_ingestion_internal.catalog_secondary_keyword_access_holds enable row level security;
revoke all on supplier_price_ingestion_internal.catalog_secondary_keyword_access_holds from public, anon, authenticated, service_role;

do $migration$
declare
  claim_definition text := pg_get_functiondef('public.claim_supplier_catalog_secondary_review()'::regprocedure);
  finish_definition text := pg_get_functiondef('public.finish_supplier_catalog_secondary_review(uuid,uuid,jsonb,jsonb,text)'::regprocedure);
  claim_anchor text := 'and supplier_price_ingestion_internal.secondary_source_allowed(candidate.organization_id,candidate.brand_id)';
  finish_anchor text := $anchor$return jsonb_build_object('status',case when transient then 'retry_wait' else 'blocked' end);$anchor$;
begin
  if position(claim_anchor in claim_definition)=0 or position(finish_anchor in finish_definition)=0 then
    raise exception 'SECONDARY_KEYWORD_ACCESS_BASELINE_MISMATCH';
  end if;

  execute replace(claim_definition,claim_anchor,claim_anchor || $replacement$
  and not exists (
    select 1 from supplier_price_ingestion_internal.catalog_secondary_keyword_access_holds hold
    where hold.organization_id=candidate.organization_id
  )$replacement$);

  execute replace(finish_definition,finish_anchor,$replacement$
  if input_error='SPARETO_HTTP_403'
    and input_observation->>'httpStatus'='403'
    and length(input_observation->>'requestUrl')<=2048
    and input_observation->>'requestUrl' ~ '^https://spareto[.]com/products[?]([^#]*&)?keywords=[^&#]+(&[^#]*)?$' then
   insert into supplier_price_ingestion_internal.catalog_secondary_keyword_access_holds
     (organization_id,review_id,request_url,denied_at)
   values (q.organization_id,q.id,input_observation->>'requestUrl',clock_timestamp())
   on conflict (organization_id) do nothing;
  end if;
  return jsonb_build_object('status',case when transient then 'retry_wait' else 'blocked' end);$replacement$);
end
$migration$;
notify pgrst, 'reload schema';
