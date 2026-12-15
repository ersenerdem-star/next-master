create function public.ensure_romany_folder_staging_brand(input_name text)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_org uuid;
  v_brand uuid;
  v_name text;
  v_key text;
  v_matches integer;
begin
  if coalesce(auth.role(),'') <> 'service_role' then raise exception 'ROMANY_STAGING_ROLE_REQUIRED'; end if;
  if input_name is null or input_name !~ '^[A-Za-z0-9][A-Za-z0-9 &+_-]{0,63}$' then
    raise exception 'ROMANY_STAGING_BRAND_INVALID';
  end if;
  select s.organization_id into strict v_org from public.suppliers s
  where s.id='6558a449-b4e8-4703-a88e-8278d5ece406' and s.name='Romany Klasör QA 2026-12-09';
  v_key := public.normalize_catalog_brand_key(input_name);
  perform pg_advisory_xact_lock(hashtextextended(v_org::text||':'||v_key,0));
  select count(*),min(b.id::text)::uuid,min(b.name) into v_matches,v_brand,v_name
  from public.brands b where b.organization_id=v_org and public.normalize_catalog_brand_key(b.name)=v_key;
  if v_matches>1 then raise exception 'ROMANY_STAGING_BRAND_AMBIGUOUS'; end if;
  if v_matches=0 then
    insert into public.brands(organization_id,name) values(v_org,input_name) returning id,name into v_brand,v_name;
  end if;
  return jsonb_build_object('id',v_brand,'name',v_name);
end;
$$;
revoke all on function public.ensure_romany_folder_staging_brand(text) from public,anon,authenticated,service_role;
grant execute on function public.ensure_romany_folder_staging_brand(text) to service_role;
notify pgrst,'reload schema';
