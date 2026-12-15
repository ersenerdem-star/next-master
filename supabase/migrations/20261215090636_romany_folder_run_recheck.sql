alter table supplier_price_ingestion_internal.daily_source_runs
  add column recheck_requested_at timestamptz,
  add column previous_finished_at timestamptz;

create or replace function public.claim_supplier_daily_source_run(input_supplier text)
returns jsonb
language plpgsql security definer
set search_path = ''
as $$
declare
  v_day date := (now() at time zone 'Asia/Dubai')::date;
  v_first date;
  v_token uuid;
begin
  if input_supplier is null or input_supplier not in ('Romany','Leyo') then
    raise exception 'SUPPLIER_DAILY_INVALID_VENDOR' using errcode='22023';
  end if;
  select first_day into strict v_first
  from supplier_price_ingestion_internal.daily_source_schedule where singleton;
  if v_day < v_first then
    return jsonb_build_object('enabled',false);
  end if;

  insert into supplier_price_ingestion_internal.daily_source_runs
    (supplier_name,source_day,lease_token,lease_until)
  values(input_supplier,v_day,gen_random_uuid(),now()+interval '8 hours')
  on conflict(supplier_name,source_day) do update
    set lease_token=excluded.lease_token,lease_until=excluded.lease_until,
        previous_finished_at=coalesce(daily_source_runs.finished_at,daily_source_runs.previous_finished_at),
        finished_at=null,checked_ok=null,notice_delivered_at=null
    where (daily_source_runs.finished_at is null and daily_source_runs.lease_until < now())
       or (input_supplier='Romany' and daily_source_runs.finished_at < daily_source_runs.recheck_requested_at)
  returning lease_token into v_token;
  return jsonb_build_object('enabled',true,'sourceDay',v_day,'token',v_token);
end;
$$;

notify pgrst,'reload schema';
