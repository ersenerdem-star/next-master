-- Extend the existing authenticated Leyo comparison and receipt readers.
-- Discovered names must resolve uniquely in the same organization.
do $migration$
declare
  production_reader regprocedure := to_regprocedure('public.read_leyo_comparison_snapshot(text,text,text,boolean)');
  staging_reader regprocedure := to_regprocedure('public.find_leyo_staging_receipt(text,text)');
  definition text;
  anchor text;
  replacement text;
begin
  if production_reader is not null then
    definition := pg_get_functiondef(production_reader);
    anchor := '  if first_brand is not null then';
    replacement := $body$  if target_brand is null and first_brand is null
      and input_source ~ '^discovered-[a-z0-9]+(-[a-z0-9]+)*$'
      and length(input_source) <= 91 then
    select min(b.name) into first_brand
    from public.brands b
    where b.organization_id=target_org
      and 'discovered-'||regexp_replace(lower(b.name), '[^a-z0-9]+', '-', 'g')=input_source
    having count(*)=1;
  end if;
  if first_brand is not null then$body$;
    if strpos(definition, anchor)=0 then raise exception 'LEYO_COMPARISON_READER_VERSION'; end if;
    execute replace(definition, anchor, replacement);
  end if;

  if staging_reader is not null then
    definition := pg_get_functiondef(staging_reader);
    anchor := $body$    end
    and u.status='uploaded'$body$;
    replacement := $body$      else (
        select (array_agg(b.id))[1]
        from public.brands b
        where b.organization_id=r.organization_id
          and input_source ~ '^discovered-[a-z0-9]+(-[a-z0-9]+)*$'
          and length(input_source) <= 91
          and 'discovered-'||regexp_replace(lower(b.name), '[^a-z0-9]+', '-', 'g')=input_source
        having count(*)=1
      )
    end
    and u.status='uploaded'$body$;
    if strpos(definition, anchor)=0 then raise exception 'LEYO_STAGING_READER_VERSION'; end if;
    execute replace(definition, anchor, replacement);
  end if;
end
$migration$;
