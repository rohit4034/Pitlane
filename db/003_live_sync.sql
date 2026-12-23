-- Live listings sync (OpenSooq Dubai, daily via GitHub Actions).
-- Relaxes market_listings.status from the snapshot-only 'advertised' to
-- 'active'/'closed', adds source identity + freshness tracking, and a
-- sync-runs log used by the 2-missed-syncs expiry rule.
alter table public.market_listings drop constraint if exists market_listings_status_check;
update public.market_listings set status = 'active' where status = 'advertised';
alter table public.market_listings
  add constraint market_listings_status_check check (status in ('active', 'closed'));
alter table public.market_listings
  add column if not exists source_listing_id text,
  add column if not exists title text,
  add column if not exists image_url text,
  add column if not exists first_seen_at timestamptz,
  add column if not exists last_seen_at timestamptz,
  add column if not exists previous_price_aed numeric,
  add column if not exists missed_syncs integer not null default 0;
create unique index if not exists market_listings_source_id_idx
  on public.market_listings (source, source_listing_id)
  where source_listing_id is not null;
create table if not exists public.sync_runs (
  id uuid primary key default gen_random_uuid(),
  source text not null,
  started_at timestamptz not null default now(),
  finished_at timestamptz,
  status text not null default 'running' check (status in ('running', 'success', 'failed')),
  fetched_count integer,
  upserted_count integer,
  closed_count integer,
  error text
);
alter table public.sync_runs enable row level security;
