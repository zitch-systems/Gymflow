-- Supabase surfaces the baseline schema and RLS policies expect. This file
-- prepares a plain Postgres so the migrations in supabase/migrations/ can be
-- applied against it (DR rebuild path + local tenant-isolation tests).
--
-- It stubs the `auth` schema, the anon/authenticated/service_role Postgres
-- roles, and — crucially — the auth.uid() / auth.role() functions in the exact
-- shape hosted Supabase uses (read GUCs set by PostgREST from the caller's JWT).
-- Tests set those GUCs with SET LOCAL, so RLS is exercised as if a real signed-in
-- user made the query.

create schema if not exists auth;
create schema if not exists extensions;
-- Real Supabase's storage schema; migrations touch it. Minimal stub only.
create schema if not exists storage;
create table if not exists storage.buckets (
  id text primary key,
  name text,
  public boolean,
  file_size_limit bigint,
  allowed_mime_types text[]
);
create table if not exists storage.objects (
  id uuid primary key default gen_random_uuid(),
  bucket_id text,
  name text
);
alter table storage.objects enable row level security;
insert into storage.buckets(id, name, public)
values ('gym-assets', 'gym-assets', true)
on conflict do nothing;

-- auth.users is referenced by many FKs. Real Supabase manages it; we just need
-- the row for FK integrity in tests.
create table if not exists auth.users (
  id uuid primary key default gen_random_uuid(),
  email text,
  raw_user_meta_data jsonb,
  banned_until timestamptz,
  -- GoTrue sets this once the address is verified. Staff invites
  -- (accept_staff_invite) only accept a confirmed sign-in address.
  email_confirmed_at timestamptz
);
-- Databases built before the column was added to the stub.
alter table auth.users add column if not exists email_confirmed_at timestamptz;

-- GoTrue session rows are the server-side half of the signed `session_id`
-- claim. Privileged authorization deliberately requires both: a claim alone
-- is not enough after sign-out/revocation, and a row alone cannot be selected
-- by a caller whose JWT names a different session.
create table if not exists auth.sessions (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  not_after timestamptz
);

-- auth.uid() / auth.role(): read the JWT sub / role from GUCs, exactly as real
-- Supabase does. Tests set these via set_config('request.jwt.claim.sub', ...).
create or replace function auth.uid() returns uuid
  language sql stable as $$
    select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid
$$;

create or replace function auth.role() returns text
  language sql stable as $$
    select nullif(current_setting('request.jwt.claim.role', true), '')::text
$$;

create or replace function auth.jwt() returns jsonb
  language sql stable as $$
    select coalesce(nullif(current_setting('request.jwt.claims', true), '')::jsonb, '{}'::jsonb)
$$;

-- Roles referenced by policies + grants.
do $$ begin create role anon nologin; exception when duplicate_object then null; end $$;
do $$ begin create role authenticated nologin; exception when duplicate_object then null; end $$;
-- service_role bypasses RLS in real Supabase — the postgres BYPASSRLS attribute
-- is how that's implemented. Grant it here so tests using service_role see all
-- rows (matches production behaviour).
do $$ begin create role service_role nologin bypassrls; exception when duplicate_object then null; end $$;

-- Let the test runner (postgres superuser) hand out these roles via SET ROLE.
grant anon, authenticated, service_role to current_user;

-- Hosted Supabase grants USAGE on the auth schema to these roles, so a signed-in
-- user can call auth.uid() directly. Without it, only RLS policy expressions
-- (evaluated with the table owner's privileges) can reach auth.uid() — a bare
-- `select auth.uid()`, or a STABLE-but-not-SECURITY-DEFINER helper like
-- can_see_profile() invoked by the user, fails with "permission denied for
-- schema auth" here while working in production. Match production.
grant usage on schema auth to anon, authenticated, service_role;

-- Supabase Storage grants Data API roles table privileges and relies on RLS
-- for object authorization. Match that hosted surface so migration policies
-- can be exercised on plain PostgreSQL.
grant usage on schema storage to anon, authenticated, service_role;
grant select, insert, update, delete on storage.objects to authenticated;
grant all on storage.objects to service_role;

-- Hosted Supabase also ships ALTER DEFAULT PRIVILEGES that grant EXECUTE on
-- every newly created function in `public` to these three roles BY NAME
-- (pg_default_acl there reads {postgres=X/…,anon=X/…,authenticated=X/…,
-- service_role=X/…}). Plain Postgres has no such thing: `anon` only reaches a
-- new function through PUBLIC.
--
-- That difference is not cosmetic, it hides a whole class of bug. A migration
-- ending in `revoke all on function … from public` looks locked down here —
-- anon loses its only route — while on live the named grant survives and anon
-- keeps EXECUTE. That is exactly how platform_commission_by_gym shipped
-- anon-executable (fixed in 20260826090000): the repo said anon=false, live
-- said anon=true, and nothing local could reproduce it. The post-apply
-- fingerprint diff in the migrate job caught it only after it had reached
-- production.
--
-- Replicating the default privileges makes the shadow database faithful, so a
-- revoke that names PUBLIC but forgets `anon` now fails the drift gate on the
-- pull request instead of on live.
alter default privileges in schema public grant execute on functions to anon, authenticated, service_role;
