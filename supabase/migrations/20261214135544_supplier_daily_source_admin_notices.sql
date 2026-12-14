set local lock_timeout = '5s';

create table supplier_price_ingestion_internal.daily_source_notice_key (
  singleton boolean primary key check (singleton),
  organization_id uuid not null references public.organizations(id),
  secret_sha256 bytea not null check (octet_length(secret_sha256) = 32)
);

create table supplier_price_ingestion_internal.daily_source_admin_notices (
  organization_id uuid not null references public.organizations(id),
  supplier_name text not null check (supplier_name in ('Romany','Leyo')),
  source_day date not null,
  brands text[] not null,
  candidate_count integer not null check (candidate_count between 1 and 100),
  received_at timestamptz not null default now(),
  primary key (organization_id,supplier_name,source_day)
);

revoke all on supplier_price_ingestion_internal.daily_source_notice_key,
  supplier_price_ingestion_internal.daily_source_admin_notices
  from public,anon,authenticated,service_role;

-- This credential can deliver a small internal notice only. It cannot read or
-- publish prices, select the organization, or access the upload API.
create function public.receive_supplier_daily_source_notice(
  input_supplier text, input_day date, input_brands text[], input_candidate_count integer
)
returns boolean
language plpgsql security definer
set search_path = ''
as $$
declare
  v_org uuid;
  v_token text := coalesce(nullif(current_setting('request.headers', true),'')::jsonb ->> 'x-supplier-notice-key', '');
  v_today date := (now() at time zone 'Asia/Dubai')::date;
begin
  if v_token !~ '^[0-9a-f]{64}$' then
    raise exception 'SUPPLIER_DAILY_NOTICE_ACCESS_DENIED' using errcode = '42501';
  end if;
  select k.organization_id into v_org
  from supplier_price_ingestion_internal.daily_source_notice_key k
  where k.singleton and k.secret_sha256=extensions.digest(v_token,'sha256');
  if not found then
    raise exception 'SUPPLIER_DAILY_NOTICE_ACCESS_DENIED' using errcode = '42501';
  end if;

  if input_supplier is null or input_supplier not in ('Romany','Leyo')
    or input_day is null or input_day not between v_today-2 and v_today
    or input_candidate_count is null or input_candidate_count not between 1 and 100
    or coalesce(cardinality(input_brands),0) not between 1 and input_candidate_count
    or exists(select 1 from unnest(input_brands) as b(name)
      where name is null or length(btrim(name)) not between 1 and 80 or name ~ '[[:cntrl:]]')
  then
    raise exception 'SUPPLIER_DAILY_NOTICE_INVALID_INPUT' using errcode = '22023';
  end if;

  insert into supplier_price_ingestion_internal.daily_source_admin_notices
    (organization_id,supplier_name,source_day,brands,candidate_count)
  values (v_org,input_supplier,input_day,input_brands,input_candidate_count)
  on conflict (organization_id,supplier_name,source_day) do update
    set brands=excluded.brands, candidate_count=excluded.candidate_count
  where daily_source_admin_notices.brands is distinct from excluded.brands
    or daily_source_admin_notices.candidate_count is distinct from excluded.candidate_count;
  return true;
end;
$$;

create function public.list_supplier_daily_source_notices()
returns table(supplier_name text,source_day date,brands text[],candidate_count integer,received_at timestamptz)
language sql stable security definer
set search_path = ''
as $$
  select n.supplier_name,n.source_day,n.brands,n.candidate_count,n.received_at
  from supplier_price_ingestion_internal.daily_source_admin_notices n
  where auth.uid() is not null and n.organization_id=public.current_profile_org_id()
    and (public.current_profile_role()='admin' or public.is_superadmin())
    and n.source_day >= (now() at time zone 'Asia/Dubai')::date-6
  order by n.source_day desc,n.supplier_name;
$$;

revoke all on function public.receive_supplier_daily_source_notice(text,date,text[],integer)
  from public,anon,authenticated,service_role;
grant execute on function public.receive_supplier_daily_source_notice(text,date,text[],integer) to anon;
revoke all on function public.list_supplier_daily_source_notices() from public,anon,authenticated,service_role;
grant execute on function public.list_supplier_daily_source_notices() to authenticated;

notify pgrst, 'reload schema';
