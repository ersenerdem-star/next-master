-- Bound only the staged delta RPCs. Query cancellation rolls back the decision.
alter function public.preview_supplier_price_delta_staging(uuid,text) set statement_timeout to '15s';
alter function public.decide_supplier_price_delta_staging(uuid,uuid,text,uuid,uuid,bigint,bigint,uuid) set statement_timeout to '50s';
alter function public.decide_supplier_price_delta_staging(uuid,uuid,text,uuid,uuid,bigint,bigint,uuid) set lock_timeout to '3s';
