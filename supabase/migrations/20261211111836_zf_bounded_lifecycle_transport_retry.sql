-- A transient source timeout releases the lease without advancing the article.
-- Retry allowance is per article and independent of the shared request budget.
set local lock_timeout = '2s';
set local statement_timeout = '10s';

create function public.retry_catalog_zf_lifecycle_timeout(input_org uuid,input_job uuid,input_token uuid)
returns text language plpgsql security invoker set search_path=''
set lock_timeout='250ms' set statement_timeout='3s' as $$
declare
  job_cursor integer;
  job_brand text;
  item_code text;
  item_checkpoint jsonb;
  retries integer;
  notice text;
  next_status text;
  retry_at timestamptz;
begin
  if auth.role() is distinct from 'service_role' then raise exception 'Service role required'; end if;
  select j.next_index,j.manifest->>'brand' into job_cursor,job_brand
  from public.catalog_zf_jobs j
  where j.id=input_job and j.organization_id=input_org and j.lease_token=input_token
    and j.status='running' and j.lease_expires_at>now()
    and j.mode='stage' and j.manifest->>'scope'='lifecycle'
  for update;
  if not found then raise exception 'ZF lifecycle worker lease lost'; end if;

  select i.product_code,i.checkpoint into item_code,item_checkpoint
  from public.catalog_zf_job_items i
  where i.job_id=input_job and i.organization_id=input_org and i.item_index=job_cursor and i.observation is null
  for update;
  if not found then raise exception 'ZF lifecycle item already sealed or missing'; end if;
  retries:=case when item_checkpoint->>'lifecycle_timeout_retries' in ('1','2')
    then (item_checkpoint->>'lifecycle_timeout_retries')::integer else 0 end;

  if retries<2 then
    next_status:='paused';
    retry_at:=now()+case when retries=0 then interval '2 minutes' else interval '5 minutes' end;
    notice:='ZF_SOURCE_TIMEOUT_RETRY';
  else
    next_status:='failed';
    notice:='ZF_SOURCE_TIMEOUT_RETRIES_EXHAUSTED';
  end if;
  notice:=job_brand||' / '||item_code||': '||notice;

  update public.catalog_zf_job_items
  set state=case when next_status='paused' then 'pending' else 'failed' end,
    checkpoint=item_checkpoint||jsonb_build_object('lifecycle_timeout_retries',least(retries+1,2)),
    error_message=notice,updated_at=now()
  where job_id=input_job and organization_id=input_org and item_index=job_cursor;
  update public.catalog_zf_jobs
  set status=next_status, source_retry_after=retry_at,
    error_message=notice,lease_expires_at=now(),updated_at=now()
  where id=input_job and organization_id=input_org;
  return next_status;
end $$;

revoke all on function public.retry_catalog_zf_lifecycle_timeout(uuid,uuid,uuid) from public,anon,authenticated;
grant execute on function public.retry_catalog_zf_lifecycle_timeout(uuid,uuid,uuid) to service_role;
notify pgrst, 'reload schema';
