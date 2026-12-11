-- profiles.email is a display copy of the sign-in address, but two
-- service-role paths (staff invite, platform gym onboarding) used it to decide
-- which existing account to link as staff/owner. The self-service RLS
-- policies let a user insert or update their own profile with ANY email, so
-- anyone could plant a future hire's (or a new gym owner's) address on their
-- own profile and be linked into that gym when it was invited.
--
-- 1. Account lookup by email moves to auth.users (the identity GoTrue actually
--    verified), through a function only the service role can execute.
-- 2. Users can no longer set or change profiles.email themselves. No app flow
--    edits it; it is written by the signup trigger and service-role paths.

create or replace function public.auth_user_id_for_email(p_email text)
returns uuid
language sql
stable
security definer
set search_path = ''
as $$
  select u.id from auth.users u
  where lower(u.email) = lower(trim(p_email))
  order by u.id
  limit 1
$$;

revoke all on function public.auth_user_id_for_email(text) from public, anon, authenticated;
grant execute on function public.auth_user_id_for_email(text) to service_role;

drop policy if exists profiles_insert on public.profiles;
create policy profiles_insert
on public.profiles
for insert
to authenticated
with check (
  (select auth.uid()) = id
  and role = 'member'
  and gym_id is null
  and is_active is true
  and user_id = id
  and (email is null or lower(email) = lower((select auth.jwt()) ->> 'email'))
);

drop policy if exists profiles_update_no_escalation on public.profiles;
create policy profiles_update_no_escalation
on public.profiles
for update
to authenticated
using ((select auth.uid()) = id)
with check (
  (select auth.uid()) = id
  and role is not distinct from (
    select p.role from public.profiles p where p.id = (select auth.uid())
  )
  and gym_id is not distinct from (
    select p.gym_id from public.profiles p where p.id = (select auth.uid())
  )
  and is_active is not distinct from (
    select p.is_active from public.profiles p where p.id = (select auth.uid())
  )
  and user_id is not distinct from (
    select p.user_id from public.profiles p where p.id = (select auth.uid())
  )
  and email is not distinct from (
    select p.email from public.profiles p where p.id = (select auth.uid())
  )
);
