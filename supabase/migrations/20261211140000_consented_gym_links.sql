-- Staff could link any existing account into their gym over PostgREST and then
-- read that person's profile. A gym_member_links or gym_staff_links row is
-- what can_see_profile, gym_member_roster and the health-note policy trust to
-- mean "this person belongs to this gym", and the insert/update policies
-- only checked the caller's role in the gym, not who was being linked.
--
-- Every app path that links an existing account runs on the service role
-- after the account holder acted (self-join, gym signup, WhatsApp sign-in,
-- handle_new_user on signup, onboarding, Add staff by sign-in email). End-user
-- JWTs now may only:
--   * link themselves (user_id / member_id = auth.uid()), or
--   * (member links) attach a member record the gym itself holds: a profile
--     whose gym_id is that gym, with no user_id on the link — the shape
--     addMember writes;
-- and may never repoint an existing link to another person or gym. Updates
-- of status/is_active (suspend, reactivate) are unchanged. Platform admins and
-- the service role are not affected.

-- 1. Member links ────────────────────────────────────────────────────────────
create or replace function private.guard_gym_member_link_write()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  me uuid := auth.uid();
begin
  if coalesce(auth.jwt() ->> 'role', '') <> 'authenticated' then
    return new;
  end if;
  if private.is_platform_admin() then
    return new;
  end if;

  if TG_OP = 'UPDATE' then
    if new.gym_id is distinct from old.gym_id
      or new.user_id is distinct from old.user_id
      or new.member_id is distinct from old.member_id then
      raise exception 'A membership link cannot be moved to another person or gym' using errcode = '42501';
    end if;
    return new;
  end if;

  if new.user_id is not null and new.user_id is distinct from me then
    raise exception 'Only the account holder can link their account to a gym' using errcode = '42501';
  end if;
  if new.member_id is not null
    and new.member_id is distinct from me
    and not exists (
      select 1 from public.profiles p
      where p.id = new.member_id and p.gym_id = new.gym_id
    ) then
    raise exception 'Only the account holder can link their account to a gym' using errcode = '42501';
  end if;
  return new;
end;
$$;

revoke all on function private.guard_gym_member_link_write() from public, anon, authenticated;

drop trigger if exists guard_gym_member_link_write on public.gym_member_links;
create trigger guard_gym_member_link_write
  before insert or update on public.gym_member_links
  for each row execute function private.guard_gym_member_link_write();

-- 2. Staff links ─────────────────────────────────────────────────────────────
-- Owners and managers add staff through the Add staff action, which resolves
-- the account by sign-in email on the service role. A direct insert naming
-- someone else's user id is refused; so is repointing a link's user or gym.
-- Role, pay and activation edits on existing links are unchanged.
create or replace function private.guard_gym_staff_link_write()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
begin
  if coalesce(auth.jwt() ->> 'role', '') <> 'authenticated' then
    return new;
  end if;
  if private.is_platform_admin() then
    return new;
  end if;

  if TG_OP = 'UPDATE' then
    if new.gym_id is distinct from old.gym_id or new.user_id is distinct from old.user_id then
      raise exception 'A staff link cannot be moved to another person or gym' using errcode = '42501';
    end if;
    return new;
  end if;

  if new.user_id is distinct from auth.uid() then
    raise exception 'Staff are added from the Staff page, not by account id' using errcode = '42501';
  end if;
  return new;
end;
$$;

revoke all on function private.guard_gym_staff_link_write() from public, anon, authenticated;

drop trigger if exists guard_gym_staff_link_write on public.gym_staff_links;
create trigger guard_gym_staff_link_write
  before insert or update on public.gym_staff_links
  for each row execute function private.guard_gym_staff_link_write();
