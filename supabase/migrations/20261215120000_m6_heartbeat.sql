-- M6: the keep-alive's heartbeat (PRD §5). /api/keep-alive upserts one row a
-- day with the server's secret key, so Supabase sees a real write and never
-- pauses the free project. Not synced by PowerSync, and RLS is on with no
-- policies, so the app can neither read nor write it.

create table public.heartbeat (
  id text primary key,
  beat_at timestamptz not null
);

alter table public.heartbeat enable row level security;
