-- The worker reads source approvals but has no permission to lock or update
-- catalog_external_sources. Its sitemap state row already owns the write lease.
set local lock_timeout = '2s';
set local statement_timeout = '10s';

do $migration$
declare
  original text := pg_get_functiondef('public.checkpoint_catalog_victor_reinz_spareto_sitemap(uuid,uuid,text,jsonb,jsonb,text,timestamptz)'::regprocedure);
  anchor text := E'and public.catalog_victor_reinz_spareto_sitemap_source_approved(source)\n  for share;';
begin
  if position(anchor in original)=0 then raise exception 'VICTOR_REINZ_SITEMAP_CHECKPOINT_BASELINE_MISMATCH'; end if;
  execute replace(original,anchor,'and public.catalog_victor_reinz_spareto_sitemap_source_approved(source);');
end
$migration$;
notify pgrst, 'reload schema';
