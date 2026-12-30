-- Operator holds apply only to unattended feeds. Manual release actions retain
-- their existing permissions and confirmation flow.
create table supplier_price_ingestion_internal.automatic_feed_brand_holds (
  organization_id uuid not null,
  supplier_id uuid not null,
  brand_id uuid not null,
  held_at timestamptz not null default now(),
  primary key(organization_id,supplier_id,brand_id)
);
alter table supplier_price_ingestion_internal.automatic_feed_brand_holds enable row level security;
revoke all on supplier_price_ingestion_internal.automatic_feed_brand_holds from public,anon,authenticated,service_role;

create function supplier_price_ingestion_internal.automatic_feed_brand_is_held(input_org uuid,input_supplier uuid,input_brand uuid)
returns boolean language sql stable set search_path='' as $$
  select exists(select 1 from supplier_price_ingestion_internal.automatic_feed_brand_holds h
    where (h.organization_id,h.supplier_id,h.brand_id)=(input_org,input_supplier,input_brand))
$$;
revoke all on function supplier_price_ingestion_internal.automatic_feed_brand_is_held(uuid,uuid,uuid)
  from public,anon,authenticated,service_role;

do $patch$
declare original text; revised text;
begin
  original:=pg_get_functiondef('public.admit_automatic_supplier_feed(jsonb)'::regprocedure);
  revised:=replace(original,
    $old$  perform pg_advisory_xact_lock(hashtextextended('supplier-automatic-scope:'||s.id::text||':'||b.id::text,0));$old$,
    $new$  if supplier_price_ingestion_internal.automatic_feed_brand_is_held(supplier_org,s.id,b.id) then
    return jsonb_build_object('status','review','code','FEED_BRAND_HELD');
  end if;
  perform pg_advisory_xact_lock(hashtextextended('supplier-automatic-scope:'||s.id::text||':'||b.id::text,0));$new$);
  if revised=original then raise exception 'FEED_ADMISSION_DEFINITION_DRIFT'; end if;
  execute revised;

  original:=pg_get_functiondef('public.inspect_automatic_supplier_feed(uuid)'::regprocedure);
  revised:=replace(original,
    $old$  select * into strict u from public.supplier_price_upload_sessions where release_id=r.id;$old$,
    $new$  if supplier_price_ingestion_internal.automatic_feed_brand_is_held(r.organization_id,r.supplier_id,r.brand_id) then
    return jsonb_build_object('status','review','code','FEED_BRAND_HELD');
  end if;
  select * into strict u from public.supplier_price_upload_sessions where release_id=r.id;$new$);
  if revised=original then raise exception 'FEED_INSPECTION_DEFINITION_DRIFT'; end if;
  execute revised;

  original:=pg_get_functiondef('supplier_price_ingestion_internal.production_delta_candidate(uuid)'::regprocedure);
  revised:=replace(original,
    $old$  return r;$old$,
    $new$  if exists(select 1 from supplier_price_ingestion_internal.automatic_feed_control c where c.singleton and c.actor_id=auth.uid())
    and supplier_price_ingestion_internal.automatic_feed_brand_is_held(r.organization_id,r.supplier_id,r.brand_id)
    then raise exception 'PRODUCTION_PUBLICATION_AUTOMATIC_BRAND_HELD'; end if;
  return r;$new$);
  if revised=original then raise exception 'FEED_CANDIDATE_DEFINITION_DRIFT'; end if;
  execute revised;
end $patch$;
