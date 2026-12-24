begin;

-- Release rows are private even to the service role. Expose only the bounded
-- comparison after the publication and tenant checks inside the function.
alter function public.get_supplier_publication_change_page(uuid, uuid, uuid, text, bigint) security definer;
revoke all on function public.get_supplier_publication_change_page(uuid, uuid, uuid, text, bigint) from public, anon, authenticated;
grant execute on function public.get_supplier_publication_change_page(uuid, uuid, uuid, text, bigint) to service_role;

commit;
