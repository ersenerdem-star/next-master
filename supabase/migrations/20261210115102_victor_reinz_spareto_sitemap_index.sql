-- Source approval and organization activation are independent of this migration.
set local lock_timeout = '2s';
set local statement_timeout = '10s';

create table public.catalog_victor_reinz_spareto_sitemap_state (
  organization_id uuid primary key references public.organizations(id),
  enabled boolean not null default false,
  next_kind text not null default 'index' check (next_kind in ('index', 'shard')),
  next_at timestamptz not null default now(),
  cycle_id uuid,
  total_shards integer not null default 0 check (total_shards between 0 and 128),
  completed_shards integer not null default 0 check (completed_shards between 0 and total_shards),
  last_index_verified_at timestamptz,
  last_full_scan_at timestamptz,
  last_checked_url text,
  last_error text,
  blocked_at timestamptz,
  lease_token uuid,
  lease_url text,
  lease_expires_at timestamptz,
  check (next_kind = 'index' or cycle_id is not null),
  check ((lease_token is null and lease_url is null and lease_expires_at is null)
    or (lease_token is not null and lease_url is not null and lease_expires_at is not null))
);

create index catalog_victor_reinz_spareto_sitemap_due
  on public.catalog_victor_reinz_spareto_sitemap_state (next_at, organization_id)
  where enabled and blocked_at is null;

create table public.catalog_victor_reinz_spareto_sitemap_shards (
  organization_id uuid not null references public.catalog_victor_reinz_spareto_sitemap_state(organization_id),
  sitemap_url text not null check (
    sitemap_url ~ '^https://spareto[.]com/sitemaps/spareto[.]com/products/sitemap[1-9][0-9]{0,2}[.]xml[.]gz$'
  ),
  listed_cycle_id uuid not null,
  listed_order integer not null check (listed_order between 1 and 128),
  verified_cycle_id uuid,
  last_verified_at timestamptz,
  primary key (organization_id, sitemap_url)
);

create index catalog_victor_reinz_spareto_sitemap_shards_pending
  on public.catalog_victor_reinz_spareto_sitemap_shards (organization_id, listed_cycle_id, listed_order)
  where verified_cycle_id is distinct from listed_cycle_id;

create table public.catalog_victor_reinz_spareto_sitemap_links (
  organization_id uuid not null,
  product_code text not null check (product_code ~ '^[0-9]{2}-[0-9]{5}-[0-9]{2}$'),
  source_url text not null check (
    length(source_url) <= 250
    and source_url ~ '^https://spareto[.]com/products/reinz-[a-z0-9-]+/[0-9]{2}-[0-9]{5}-[0-9]{2}$'
    and right(source_url, length(product_code) + 1) = '/' || product_code
  ),
  sitemap_url text not null,
  verified_at timestamptz not null,
  primary key (organization_id, product_code, source_url),
  foreign key (organization_id, sitemap_url)
    references public.catalog_victor_reinz_spareto_sitemap_shards(organization_id, sitemap_url)
);

create index catalog_victor_reinz_spareto_sitemap_link_shard
  on public.catalog_victor_reinz_spareto_sitemap_links (organization_id, sitemap_url);

-- URLs shared by multiple shards retain every independently verified membership.
create table public.catalog_victor_reinz_spareto_sitemap_members (
  organization_id uuid not null,
  sitemap_url text not null,
  product_code text not null,
  source_url text not null,
  primary key (organization_id, sitemap_url, product_code, source_url),
  foreign key (organization_id, sitemap_url)
    references public.catalog_victor_reinz_spareto_sitemap_shards(organization_id, sitemap_url),
  foreign key (organization_id, product_code, source_url)
    references public.catalog_victor_reinz_spareto_sitemap_links(organization_id, product_code, source_url)
);

create index catalog_victor_reinz_spareto_sitemap_member_links
  on public.catalog_victor_reinz_spareto_sitemap_members (organization_id, product_code, source_url);

alter table public.catalog_victor_reinz_spareto_sitemap_state enable row level security;
alter table public.catalog_victor_reinz_spareto_sitemap_shards enable row level security;
alter table public.catalog_victor_reinz_spareto_sitemap_links enable row level security;
alter table public.catalog_victor_reinz_spareto_sitemap_members enable row level security;

revoke all on public.catalog_victor_reinz_spareto_sitemap_state,
  public.catalog_victor_reinz_spareto_sitemap_shards, public.catalog_victor_reinz_spareto_sitemap_links,
  public.catalog_victor_reinz_spareto_sitemap_members from public, anon, authenticated;
grant select, insert, update on public.catalog_victor_reinz_spareto_sitemap_state,
  public.catalog_victor_reinz_spareto_sitemap_shards to service_role;
grant select, insert, update, delete on public.catalog_victor_reinz_spareto_sitemap_links,
  public.catalog_victor_reinz_spareto_sitemap_members to service_role;

create function public.catalog_victor_reinz_spareto_sitemap_source_approved(source public.catalog_external_sources)
returns boolean
language sql stable security invoker set search_path = ''
as $$
  select source.source_key = 'spareto_victor_reinz_product_catalog'
    and source.base_url = 'https://spareto.com/products?utf8=%E2%9C%93&sort_by=&brand%5B%5D=VICTOR%20REINZ'
    and source.is_active and source.license_posture in ('allowed', 'internal_review_required')
    and source.robots_posture = 'allowed' and source.credential_boundary = 'none' and source.rate_limit_posture = 'bounded'
    and source.metadata->'allowed_brands' = '["Victor Reinz"]'::jsonb
    and source.metadata @> '{
      "automated_read_only_approved": true,
      "automatic_apply": false,
      "brand_engine_enrichment_allowed": false,
      "brand_engine_read_allowed": true,
      "exact_product_review_only": true,
      "internal_observation_allowed": true,
      "public_republication": false,
      "victor_reinz_wilmink_bridge_approved": true
    }'::jsonb;
$$;

create function public.claim_catalog_victor_reinz_spareto_sitemap()
returns jsonb
language plpgsql security invoker set search_path = ''
set lock_timeout = '250ms' set statement_timeout = '4s'
as $$
declare
  index_url constant text := 'https://spareto.com/sitemaps/spareto.com/products/sitemap.xml.gz';
  selected record;
  token uuid := gen_random_uuid();
begin
  if current_user is distinct from 'service_role' then raise exception 'VICTOR_REINZ_SITEMAP_SERVICE_REQUIRED'; end if;

  select state.organization_id, state.next_kind,
    case when state.next_kind = 'index' then index_url else shard.sitemap_url end as url
  into selected
  from public.catalog_victor_reinz_spareto_sitemap_state state
  join public.catalog_external_sources source on source.organization_id = state.organization_id
    and source.source_key = 'spareto_victor_reinz_product_catalog'
  left join lateral (
    select scheduled.sitemap_url
    from public.catalog_victor_reinz_spareto_sitemap_shards scheduled
    where scheduled.organization_id = state.organization_id and scheduled.listed_cycle_id = state.cycle_id
      and scheduled.verified_cycle_id is distinct from scheduled.listed_cycle_id
    order by scheduled.listed_order
    limit 1
  ) shard on state.next_kind = 'shard'
  where state.enabled and state.blocked_at is null and state.next_at <= now()
    and (state.lease_token is null or state.lease_expires_at <= now())
    and (state.next_kind = 'index' or shard.sitemap_url is not null)
    and public.catalog_victor_reinz_spareto_sitemap_source_approved(source)
  order by state.next_at, state.organization_id
  limit 1 for update of state skip locked;

  if not found then return null; end if;

  update public.catalog_victor_reinz_spareto_sitemap_state
  set lease_token = token, lease_url = selected.url, lease_expires_at = clock_timestamp() + interval '2 minutes'
  where organization_id = selected.organization_id;
  return jsonb_build_object('organization_id', selected.organization_id, 'url', selected.url,
    'kind', selected.next_kind, 'token', token);
end
$$;

create function public.checkpoint_catalog_victor_reinz_spareto_sitemap(
  input_org uuid, input_token uuid, input_url text, input_shards jsonb, input_links jsonb,
  input_error text, input_retry_at timestamptz
)
returns boolean
language plpgsql security invoker set search_path = ''
set lock_timeout = '250ms' set statement_timeout = '8s'
as $$
declare
  index_url constant text := 'https://spareto.com/sitemaps/spareto.com/products/sitemap.xml.gz';
  current_state public.catalog_victor_reinz_spareto_sitemap_state%rowtype;
  checked_at timestamptz;
  cycle uuid;
  park boolean;
  finished boolean;
begin
  if current_user is distinct from 'service_role' then raise exception 'VICTOR_REINZ_SITEMAP_SERVICE_REQUIRED'; end if;

  select state.* into current_state
  from public.catalog_victor_reinz_spareto_sitemap_state state
  where state.organization_id = input_org and state.enabled and state.blocked_at is null
    and state.lease_token = input_token and state.lease_url = input_url
    and state.lease_expires_at > clock_timestamp()
  for update;
  if not found then raise exception 'VICTOR_REINZ_SITEMAP_LEASE_LOST'; end if;

  perform 1 from public.catalog_external_sources source
  where source.organization_id = input_org and source.source_key = 'spareto_victor_reinz_product_catalog'
    and public.catalog_victor_reinz_spareto_sitemap_source_approved(source)
  for share;
  if not found then raise exception 'VICTOR_REINZ_SITEMAP_SOURCE_UNAVAILABLE'; end if;

  checked_at := clock_timestamp();
  if input_error is not null then
    if input_shards is not null or input_links is not null or input_error !~ '^[A-Za-z0-9_.:-]{1,120}$' then
      raise exception 'VICTOR_REINZ_SITEMAP_ERROR_RECEIPT_INVALID';
    end if;
    park := input_retry_at is null or input_error ~ '(^|[^0-9])(401|403)([^0-9]|$)';
    update public.catalog_victor_reinz_spareto_sitemap_state
    set last_checked_url = input_url, last_error = input_error,
      blocked_at = case when park then checked_at end,
      next_at = case when park then next_at else greatest(checked_at + interval '90 seconds', input_retry_at) end,
      lease_token = null, lease_url = null, lease_expires_at = null
    where organization_id = input_org;
    return true;
  end if;

  if input_retry_at is not null then raise exception 'VICTOR_REINZ_SITEMAP_RECEIPT_INVALID'; end if;

  if current_state.next_kind = 'index' then
    if input_url is distinct from index_url or input_links is not null or jsonb_typeof(input_shards) is distinct from 'array' then
      raise exception 'VICTOR_REINZ_SITEMAP_INDEX_RECEIPT_INVALID';
    end if;
    if jsonb_array_length(input_shards) not between 1 and 128 or octet_length(input_shards::text) > 20000 then
      raise exception 'VICTOR_REINZ_SITEMAP_INDEX_RECEIPT_INVALID';
    end if;
    if exists (
      select 1 from jsonb_array_elements(input_shards) item
      where jsonb_typeof(item) <> 'string'
        or item#>>'{}' !~ '^https://spareto[.]com/sitemaps/spareto[.]com/products/sitemap[1-9][0-9]{0,2}[.]xml[.]gz$'
    ) or (select count(distinct value) from jsonb_array_elements_text(input_shards)) <> jsonb_array_length(input_shards) then
      raise exception 'VICTOR_REINZ_SITEMAP_INDEX_RECEIPT_INVALID';
    end if;

    cycle := gen_random_uuid();
    insert into public.catalog_victor_reinz_spareto_sitemap_shards (
      organization_id, sitemap_url, listed_cycle_id, listed_order
    )
    select input_org, item.value, cycle, item.ordinality::integer
    from jsonb_array_elements_text(input_shards) with ordinality item
    on conflict (organization_id, sitemap_url) do update
    set listed_cycle_id = excluded.listed_cycle_id, listed_order = excluded.listed_order;

    update public.catalog_victor_reinz_spareto_sitemap_state
    set next_kind = 'shard', next_at = checked_at + interval '90 seconds', cycle_id = cycle,
      total_shards = jsonb_array_length(input_shards), completed_shards = 0,
      last_index_verified_at = checked_at, last_checked_url = input_url, last_error = null,
      lease_token = null, lease_url = null, lease_expires_at = null
    where organization_id = input_org;
    return true;
  end if;

  if input_shards is not null or jsonb_typeof(input_links) is distinct from 'array' then
    raise exception 'VICTOR_REINZ_SITEMAP_SHARD_RECEIPT_INVALID';
  end if;
  if jsonb_array_length(input_links) > 6000 or octet_length(input_links::text) > 1800000 then
    raise exception 'VICTOR_REINZ_SITEMAP_SHARD_RECEIPT_INVALID';
  end if;
  if exists (
    select 1 from jsonb_array_elements(input_links) item
    where jsonb_typeof(item) <> 'object' or coalesce(item->>'code', '') !~ '^[0-9]{2}-[0-9]{5}-[0-9]{2}$'
      or length(item->>'sourceUrl') > 250
      or coalesce(item->>'sourceUrl', '') !~ '^https://spareto[.]com/products/reinz-[a-z0-9-]+/[0-9]{2}-[0-9]{5}-[0-9]{2}$'
      or right(item->>'sourceUrl', length(item->>'code') + 1) <> '/' || (item->>'code')
  ) then raise exception 'VICTOR_REINZ_SITEMAP_SHARD_RECEIPT_INVALID'; end if;

  update public.catalog_victor_reinz_spareto_sitemap_shards
  set verified_cycle_id = current_state.cycle_id, last_verified_at = checked_at
  where organization_id = input_org and sitemap_url = input_url and listed_cycle_id = current_state.cycle_id
    and verified_cycle_id is distinct from listed_cycle_id;
  if not found then raise exception 'VICTOR_REINZ_SITEMAP_SHARD_SCOPE_INVALID'; end if;

  insert into public.catalog_victor_reinz_spareto_sitemap_links (
    organization_id, product_code, source_url, sitemap_url, verified_at
  )
  select distinct input_org, item->>'code', item->>'sourceUrl', input_url, checked_at
  from jsonb_array_elements(input_links) item
  on conflict (organization_id, product_code, source_url) do update
  set sitemap_url = excluded.sitemap_url, verified_at = excluded.verified_at;

  insert into public.catalog_victor_reinz_spareto_sitemap_members (organization_id, sitemap_url, product_code, source_url)
  select distinct input_org, input_url, item->>'code', item->>'sourceUrl'
  from jsonb_array_elements(input_links) item
  on conflict do nothing;

  with verified as materialized (
    select item->>'code' as product_code, item->>'sourceUrl' as source_url
    from jsonb_array_elements(input_links) item
  )
  delete from public.catalog_victor_reinz_spareto_sitemap_members member
  where member.organization_id = input_org and member.sitemap_url = input_url
    and not exists (
      select 1 from verified where verified.product_code = member.product_code and verified.source_url = member.source_url
    );

  -- A missing URL is removed only from the refreshed shard. If its selected
  -- provenance disappeared, use the newest verified alternate membership.
  update public.catalog_victor_reinz_spareto_sitemap_links link
  set sitemap_url = remaining.sitemap_url, verified_at = remaining.last_verified_at
  from (
    select distinct on (member.product_code, member.source_url)
      member.product_code, member.source_url, member.sitemap_url, shard.last_verified_at
    from public.catalog_victor_reinz_spareto_sitemap_members member
    join public.catalog_victor_reinz_spareto_sitemap_shards shard
      on shard.organization_id = member.organization_id and shard.sitemap_url = member.sitemap_url
    join public.catalog_victor_reinz_spareto_sitemap_links previous
      on previous.organization_id = member.organization_id and previous.product_code = member.product_code
      and previous.source_url = member.source_url and previous.sitemap_url = input_url
    where member.organization_id = input_org and member.sitemap_url <> input_url
    order by member.product_code, member.source_url, shard.last_verified_at desc, member.sitemap_url
  ) remaining
  where link.organization_id = input_org and link.sitemap_url = input_url
    and link.product_code = remaining.product_code and link.source_url = remaining.source_url
    and not exists (
      select 1 from public.catalog_victor_reinz_spareto_sitemap_members member
      where member.organization_id = link.organization_id and member.sitemap_url = input_url
        and member.product_code = link.product_code and member.source_url = link.source_url
    );

  delete from public.catalog_victor_reinz_spareto_sitemap_links link
  where link.organization_id = input_org and link.sitemap_url = input_url
    and not exists (
      select 1 from public.catalog_victor_reinz_spareto_sitemap_members member
      where member.organization_id = link.organization_id and member.product_code = link.product_code
        and member.source_url = link.source_url
    );

  finished := current_state.completed_shards + 1 = current_state.total_shards;
  update public.catalog_victor_reinz_spareto_sitemap_state
  set next_kind = case when finished then 'index' else 'shard' end,
    next_at = checked_at + case when finished then interval '7 days' else interval '90 seconds' end,
    completed_shards = completed_shards + 1,
    last_full_scan_at = case when finished then checked_at else last_full_scan_at end,
    last_checked_url = input_url, last_error = null, lease_token = null, lease_url = null, lease_expires_at = null
  where organization_id = input_org;
  return true;
end
$$;

revoke all on function public.catalog_victor_reinz_spareto_sitemap_source_approved(public.catalog_external_sources),
  public.claim_catalog_victor_reinz_spareto_sitemap(),
  public.checkpoint_catalog_victor_reinz_spareto_sitemap(uuid,uuid,text,jsonb,jsonb,text,timestamptz)
from public, anon, authenticated;
grant execute on function public.catalog_victor_reinz_spareto_sitemap_source_approved(public.catalog_external_sources),
  public.claim_catalog_victor_reinz_spareto_sitemap(),
  public.checkpoint_catalog_victor_reinz_spareto_sitemap(uuid,uuid,text,jsonb,jsonb,text,timestamptz)
to service_role;

notify pgrst, 'reload schema';
