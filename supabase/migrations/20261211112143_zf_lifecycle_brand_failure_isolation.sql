-- Keep one active ZF package per tenant while preserving each brand's cursor.
-- A failed or delayed brand holds its own next package. A shared ZF source
-- budget wait holds every brand until permits become available again.
set local lock_timeout='2s';
set local statement_timeout='10s';

create or replace function public.enqueue_next_catalog_zf_lifecycle_job(input_org uuid)
returns jsonb language plpgsql security definer set search_path=public,pg_temp
set statement_timeout='15s' as $$
declare seed record; codes jsonb; queued jsonb;
begin
 if coalesce(auth.role(),'')<>'service_role' then raise exception 'Service role required'; end if;
 perform pg_advisory_xact_lock(hashtextextended('catalog-zf-lifecycle-queue:'||input_org::text,0));

 if exists(select 1 from public.catalog_zf_jobs j where j.organization_id=input_org
   and j.manifest->>'scope'='lifecycle' and j.mode='stage'
   and (j.status='running' or (j.status in ('queued','paused')
     and (j.source_retry_after is null or j.source_retry_after<=now()
       or j.error_message='CATALOG_SOURCE_BUDGET_WAIT')))) then return null; end if;

 -- Keep oldest eligible brand first, with deterministic ordering for ties.
 for seed in
  select recent.brand,recent.created_by from (
   select distinct on (j.manifest->>'brand') j.manifest->>'brand' as brand,j.created_by,j.created_at
   from public.catalog_zf_jobs j
   where j.organization_id=input_org and j.manifest->>'scope'='lifecycle'
    and j.manifest->>'brand' in ('Sachs','Boge','Lemforder','TRW')
   order by j.manifest->>'brand',j.created_at desc,j.id desc
  ) recent
  join public.profiles p on p.id=recent.created_by and p.organization_id=input_org and p.role='superadmin' and p.is_active
  where exists(select 1 from public.catalog_external_sources s
    where s.organization_id=input_org and s.source_key='zf_group_official_v2' and s.is_active
     and s.license_posture in ('allowed','internal_review_required') and s.credential_boundary='none'
     and s.rate_limit_posture='bounded' and s.metadata->>'internal_observation_allowed'='true'
     and s.metadata->>'automated_read_only_approved'='true' and s.metadata->'allowed_brands' ? recent.brand)
   and not exists(select 1 from public.catalog_zf_lifecycle_completed c
    where c.organization_id=input_org and c.brand=recent.brand)
   and not exists(select 1 from public.catalog_zf_jobs j where j.organization_id=input_org
    and j.manifest->>'scope'='lifecycle' and j.manifest->>'brand'=recent.brand and j.mode='stage'
    and j.status in ('queued','running','paused','failed'))
  order by recent.created_at,recent.brand
 loop
  begin
   codes:=public.next_catalog_zf_lifecycle_codes(input_org,seed.brand,100);
   if jsonb_array_length(codes)=0 then
    insert into public.catalog_zf_lifecycle_completed(organization_id,brand) values(input_org,seed.brand)
     on conflict do nothing;
    continue;
   end if;
   queued:=public.start_catalog_zf_job(input_org,seed.created_by,codes,seed.brand,gen_random_uuid());
   update public.catalog_zf_jobs as j set manifest=j.manifest||jsonb_build_object('scope','lifecycle','auto_queued',true)
    where j.id=(queued->>'id')::uuid and j.organization_id=input_org and j.status='queued' and j.next_index=0
    returning to_jsonb(j)-'lease_token' into queued;
   if queued is null then raise exception 'ZF lifecycle package creation lost'; end if;
   return queued;
  exception when raise_exception or unique_violation or check_violation or lock_not_available then
   raise log 'ZF lifecycle admission deferred for % (%).',seed.brand,sqlstate;
  end;
 end loop;
 return null;
end $$;
revoke all on function public.enqueue_next_catalog_zf_lifecycle_job(uuid) from public,anon,authenticated;
grant execute on function public.enqueue_next_catalog_zf_lifecycle_job(uuid) to service_role;
select pg_notify('pgrst','reload schema');
