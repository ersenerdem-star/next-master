begin;

alter table public.app_export_jobs drop constraint app_export_jobs_export_type_check;
alter table public.app_export_jobs add constraint app_export_jobs_export_type_check check (
  export_type in ('admin_price_list', 'portal_price_list', 'catalog_master', 'catalog_export',
    'supplier_report', 'supplier_price_list', 'supplier_price_changes')
);

create function public.get_supplier_publication_change_scope(input_organization_id uuid, input_release_id uuid)
returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare
  published record;
  v_previous_publication uuid;
  v_previous_release uuid;
  v_has_decision boolean;
begin
  select p.id,p.organization_id,p.supplier_id,p.brand_id,p.publication_version,p.published_at,
    r.source_date,r.total_rows,s.name as supplier_name,b.name as brand_name into published
  from public.supplier_price_publications p
  join public.supplier_price_releases r on (r.id,r.organization_id,r.supplier_id,r.brand_id) =
    (p.release_id,p.organization_id,p.supplier_id,p.brand_id)
  join public.suppliers s on (s.id,s.organization_id) = (p.supplier_id,p.organization_id)
  join public.brands b on (b.id,b.organization_id) = (p.brand_id,p.organization_id)
  where p.organization_id=input_organization_id and p.release_id=input_release_id and p.published_at is not null
  order by p.publication_version desc limit 1;
  if not found then return null; end if;

  -- Some older deployments lack the production decision ledger.
  if pg_catalog.to_regclass('supplier_price_ingestion_internal.production_publication_decisions') is not null then
    execute 'select true, expected_previous_publication_id
      from supplier_price_ingestion_internal.production_publication_decisions where publication_id=$1'
      into v_has_decision,v_previous_publication using published.id;
  end if;
  select p.release_id into v_previous_release
  from public.supplier_price_publications p
  where (p.organization_id,p.supplier_id,p.brand_id) = (published.organization_id,published.supplier_id,published.brand_id)
    and (p.id=v_previous_publication or (not coalesce(v_has_decision,false) and p.superseded_at=published.published_at
      and p.publication_version<published.publication_version))
  order by p.publication_version desc limit 1;
  if v_previous_publication is not null and v_previous_release is null then return null; end if;

  return pg_catalog.jsonb_build_object(
    'releaseId',input_release_id,'previousReleaseId',v_previous_release,'totalRows',published.total_rows,
    'supplierName',published.supplier_name,'brandName',published.brand_name,
    'sourceDate',coalesce(published.source_date,published.published_at::date)
  );
end
$$;

create function public.get_supplier_publication_change_page(
  input_organization_id uuid, input_release_id uuid, input_previous_release_id uuid,
  input_kind text, input_after_row bigint
)
returns jsonb language plpgsql stable security invoker set search_path = '' as $$
declare
  v_scope jsonb;
  v_cursor bigint;
  v_total bigint;
  v_result jsonb;
begin
  v_scope := public.get_supplier_publication_change_scope(input_organization_id, input_release_id);
  if v_scope is null or (v_scope->>'previousReleaseId')::uuid is distinct from input_previous_release_id
      or input_kind is null or input_kind not in ('changed', 'added')
      or input_after_row is null or input_after_row < 0 then
    raise exception 'SUPPLIER_PUBLICATION_CHANGE_SCOPE_INVALID';
  end if;
  v_total := (v_scope->>'totalRows')::bigint;
  if input_after_row > v_total then raise exception 'SUPPLIER_PUBLICATION_CHANGE_CURSOR_INVALID'; end if;
  v_cursor := least(input_after_row + 5000, v_total);
  select coalesce(pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object(
    'code', r.product_code, 'oldPrice', previous.buy_price, 'oldCurrency', previous.currency,
    'price', r.buy_price, 'currency', r.currency
  ) order by r.source_row_number), '[]'::jsonb)
  into v_result
  from public.supplier_price_release_rows r
  left join lateral (
    select o.buy_price,o.currency,o.source_row_number
    from public.supplier_price_release_rows o
    where o.release_id = input_previous_release_id and o.normalized_code = r.normalized_code
      and o.row_status = 'accepted' and o.buy_price > 0
    order by o.source_row_number desc limit 1
  ) previous on true
  where r.release_id = input_release_id and r.source_row_number > input_after_row
    and r.source_row_number <= v_cursor and r.row_status = 'accepted' and r.buy_price > 0
    and ((input_kind = 'added' and previous.source_row_number is null)
      or (input_kind = 'changed' and previous.source_row_number is not null
        and (r.buy_price,r.currency) is distinct from (previous.buy_price,previous.currency)));
  return pg_catalog.jsonb_build_object('cursor',v_cursor,'rows',v_result);
end
$$;

revoke all on function public.get_supplier_publication_change_scope(uuid, uuid) from public, anon, authenticated;
revoke all on function public.get_supplier_publication_change_page(uuid, uuid, uuid, text, bigint) from public, anon, authenticated;
grant execute on function public.get_supplier_publication_change_scope(uuid, uuid) to service_role;
grant execute on function public.get_supplier_publication_change_page(uuid, uuid, uuid, text, bigint) to service_role;

commit;
