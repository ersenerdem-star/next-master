set local lock_timeout = '5s';

create table supplier_price_ingestion_internal.daily_source_schedule (
  singleton boolean primary key check (singleton),
  first_day date not null,
  notice_key text check (notice_key ~ '^[0-9a-f]{64}$')
);
insert into supplier_price_ingestion_internal.daily_source_schedule(singleton,first_day)
values (true,(now() at time zone 'Asia/Dubai')::date+1);

create table supplier_price_ingestion_internal.daily_source_runs (
  supplier_name text not null check (supplier_name in ('Romany','Leyo')),
  source_day date not null,
  lease_token uuid not null,
  lease_until timestamptz not null,
  finished_at timestamptz,
  checked_ok boolean,
  notice_delivered_at timestamptz,
  primary key (supplier_name,source_day)
);
revoke all on supplier_price_ingestion_internal.daily_source_schedule,
  supplier_price_ingestion_internal.daily_source_runs
  from public,anon,authenticated,service_role;

create function public.claim_supplier_daily_source_run(input_supplier text)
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
    set lease_token=excluded.lease_token,lease_until=excluded.lease_until
    where daily_source_runs.finished_at is null and daily_source_runs.lease_until < now()
  returning lease_token into v_token;
  return jsonb_build_object('enabled',true,'sourceDay',v_day,'token',v_token);
end;
$$;

create function public.finish_supplier_daily_source_run(input_supplier text,input_day date,input_token uuid,input_ok boolean)
returns boolean
language plpgsql security definer
set search_path = ''
as $$
begin
  update supplier_price_ingestion_internal.daily_source_runs
    set finished_at=now(),checked_ok=input_ok
    where supplier_name=input_supplier and source_day=input_day and lease_token=input_token and finished_at is null;
  return found;
end;
$$;

create function public.prepare_supplier_daily_source_notice(input_supplier text)
returns jsonb
language plpgsql security definer
set search_path = ''
as $$
declare
  v_local timestamp := now() at time zone 'Asia/Dubai';
  v_day date := v_local::date;
  v_run supplier_price_ingestion_internal.daily_source_runs%rowtype;
  v_brands text[];
  v_count integer;
  v_key text;
  v_public_key text;
begin
  if v_local::time < time '07:00' then return null; end if;

  select * into v_run
  from supplier_price_ingestion_internal.daily_source_runs
  where supplier_name=input_supplier and source_day=v_day;
  if not found or v_run.notice_delivered_at is not null then return null; end if;
  if v_run.finished_at is null then return jsonb_build_object('pending',true); end if;

  select array_agg(distinct b.name order by b.name),count(*)
    into v_brands,v_count
  from public.supplier_price_releases r
  join public.suppliers s on s.id=r.supplier_id and s.organization_id=r.organization_id
  join public.brands b on b.id=r.brand_id and b.organization_id=r.organization_id
  where r.created_at >= (v_day::timestamp at time zone 'Asia/Dubai')
    and r.created_at < ((v_day+1)::timestamp at time zone 'Asia/Dubai')
    and r.status not in ('failed','cancelled','archived')
    and ((input_supplier='Leyo' and s.name='Leyo') or (input_supplier='Romany' and s.name in (
      'Romany Klasör QA 2026-12-09','Romany Nissens QA 2026-12-09','Romany VAG and Mercedes QA 2026-12-09'
    )));
  if v_count=0 then
    update supplier_price_ingestion_internal.daily_source_runs set notice_delivered_at=now()
    where supplier_name=input_supplier and source_day=v_day and notice_delivered_at is null;
    return null;
  end if;

  select notice_key into v_key from supplier_price_ingestion_internal.daily_source_schedule where singleton;
  select production_public_key into v_public_key from public.romany_production_baseline_config where singleton;
  if v_key is null or v_public_key is null then
    raise exception 'SUPPLIER_DAILY_NOTICE_TRANSPORT_UNCONFIGURED';
  end if;
  return jsonb_build_object('sourceDay',v_day,'supplier',input_supplier,'brands',v_brands,
    'candidateCount',v_count,'noticeKey',v_key,'publicKey',v_public_key);
end;
$$;

create function public.ack_supplier_daily_source_notice(input_supplier text,input_day date)
returns boolean
language plpgsql security definer
set search_path = ''
as $$
begin
  update supplier_price_ingestion_internal.daily_source_runs set notice_delivered_at=now()
  where supplier_name=input_supplier and source_day=input_day and notice_delivered_at is null;
  return found;
end;
$$;

revoke all on function public.claim_supplier_daily_source_run(text),
  public.finish_supplier_daily_source_run(text,date,uuid,boolean),
  public.prepare_supplier_daily_source_notice(text),
  public.ack_supplier_daily_source_notice(text,date) from public,anon,authenticated,service_role;
grant execute on function public.claim_supplier_daily_source_run(text),
  public.finish_supplier_daily_source_run(text,date,uuid,boolean),
  public.prepare_supplier_daily_source_notice(text),
  public.ack_supplier_daily_source_notice(text,date) to service_role;
notify pgrst, 'reload schema';
