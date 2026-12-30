CREATE OR REPLACE FUNCTION supplier_price_ingestion_internal.guard_commercial_release_row()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare v_policy text;v_source_date date;v_snapshot_source uuid;
begin
 select c.policy into v_policy from supplier_price_ingestion_internal.source_compatibility_receipts c where c.release_id=new.release_id;
 if not found then
  v_snapshot_source:=supplier_price_ingestion_internal.production_delta_snapshot_source(new.release_id);
  -- A derived release can retain a legacy baseline row without adding commercial fields.
  if v_snapshot_source is not null and new.commercial_policy is null
    and new.stock_qty is null and new.order_multiple is null and new.valid_to is null then
   return new;
  end if;
  select c.policy into v_policy from supplier_price_ingestion_internal.source_compatibility_receipts c
   where c.release_id=v_snapshot_source;
 end if;
 if v_policy='supplier-price-commercial-fields-v2' then
  if new.commercial_policy is distinct from v_policy then raise exception 'SUPPLIER_COMMERCIAL_V2_STAGE_REQUIRED';end if;
  if new.valid_to is not null then
   select r.source_date into v_source_date from public.supplier_price_releases r where r.id=new.release_id;
   if coalesce(new.valid_from,v_source_date) is null or new.valid_to<coalesce(new.valid_from,v_source_date)
   then raise exception 'SUPPLIER_COMMERCIAL_VALID_TO_RANGE';end if;
  end if;
 elsif new.commercial_policy is not null or new.stock_qty is not null or new.order_multiple is not null or new.valid_to is not null then
  raise exception 'SOURCE_COMPATIBILITY_V2_REQUIRED';
 end if;
 return new;
end $function$;
