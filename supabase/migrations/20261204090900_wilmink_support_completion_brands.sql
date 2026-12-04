set local lock_timeout = '2s';
set local statement_timeout = '10s';

-- The source keys and listing checks already support Glyco and Goetze.
-- Repair the lease validation branch left behind by their registration.
do $$
declare
  definition text := pg_get_functiondef('public.complete_catalog_wilmink_support(uuid,uuid,uuid,jsonb,jsonb)'::regprocedure);
  old_guard text := $guard$coalesce(j.manifest->>'brand','') not in('Elring','INA','Mahle') then raise exception 'WILMINK_LEASE_INVALID'$guard$;
  new_guard text := $guard$coalesce(j.manifest->>'brand','') not in('Elring','INA','Mahle','Glyco','Goetze') then raise exception 'WILMINK_LEASE_INVALID'$guard$;
begin
  if position(old_guard in definition) = 0
    or position($source$when 'Glyco' then 'wilmink_glyco_support_v1'$source$ in definition) = 0
    or position($source$when 'Goetze' then 'wilmink_goetze_support_v1'$source$ in definition) = 0 then
    raise exception 'WILMINK_SUPPORT_COMPLETION_BASELINE_MISMATCH';
  end if;
  execute replace(definition, old_guard, new_guard);
end
$$;
notify pgrst, 'reload schema';
