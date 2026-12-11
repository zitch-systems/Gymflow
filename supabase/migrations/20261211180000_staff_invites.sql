-- Add staff needs the invitee's consent.
--
-- The Add staff action ran on the service role and, when the email entered
-- already had a GymFlow account (with no gym, or already in this gym), wrote a
-- gym_staff_links row for it on the spot. The owner or manager decided alone
-- that someone else's account now worked at their gym, and the account holder
-- found out afterwards, if at all.
--
-- The guard triggers from 20261211140000_consented_gym_links.sql already make
-- "the account holder links themselves" the only end-user way to create a
-- staff link. This adds the missing half: a pending invite the gym writes, and
-- an accept step the invited person takes while signed in as that address.
--
--   public.staff_invites                 one row per invite
--   public.accept_staff_invite(token)    the invitee's accept step
--
-- Brand-new addresses are unchanged: the action still creates the account
-- (with a temporary password it mails to that address) and links it, because
-- nobody else's existing account is involved.

create table if not exists public.staff_invites (
  id uuid primary key default gen_random_uuid(),
  gym_id uuid not null references public.gyms(id) on delete cascade,
  -- Stored lowercased and trimmed; the accept step compares it to the
  -- lowercased sign-in address in auth.users.
  email text not null,
  full_name text,
  role public.user_role not null,
  invited_by uuid references auth.users(id) on delete set null,
  -- sha256 (hex) of the random token in the invite link. The token itself is
  -- never stored.
  token_hash text not null,
  created_at timestamptz not null default now(),
  expires_at timestamptz not null default (now() + interval '7 days'),
  accepted_at timestamptz,
  accepted_by uuid references auth.users(id) on delete set null,
  revoked_at timestamptz,
  revoked_by uuid references auth.users(id) on delete set null,
  constraint staff_invites_email_normalized check (email = lower(btrim(email)) and email like '%_@_%'),
  constraint staff_invites_full_name_length check (full_name is null or char_length(full_name) <= 120),
  -- A gym already has its owner; an invite can never mint another.
  constraint staff_invites_role_check check (role in ('manager', 'front_desk', 'accountant', 'instructor')),
  constraint staff_invites_token_hash_check check (token_hash ~ '^[0-9a-f]{64}$'),
  constraint staff_invites_token_hash_key unique (token_hash),
  constraint staff_invites_expiry_check check (expires_at > created_at and expires_at <= created_at + interval '30 days'),
  constraint staff_invites_single_outcome check (accepted_at is null or revoked_at is null),
  constraint staff_invites_accepted_pair check ((accepted_at is null) = (accepted_by is null))
);

-- At most one open invite per address per gym. Re-inviting revokes the old
-- one first (lib/actions/admin-staff.ts).
create unique index if not exists staff_invites_one_open
  on public.staff_invites (gym_id, email)
  where accepted_at is null and revoked_at is null;
create index if not exists staff_invites_gym_created
  on public.staff_invites (gym_id, created_at desc);
create index if not exists staff_invites_invited_by on public.staff_invites (invited_by);
create index if not exists staff_invites_accepted_by on public.staff_invites (accepted_by);
create index if not exists staff_invites_revoked_by on public.staff_invites (revoked_by);

alter table public.staff_invites enable row level security;

-- Explicit grants. Hosted Supabase's default privileges hand every new public
-- table to anon too; an invite has no anonymous use at all.
revoke all on public.staff_invites from public, anon, authenticated, service_role;
-- token_hash is left out of the select grant: nobody reads it back, and the
-- accept function runs as the owner.
grant select (id, gym_id, email, full_name, role, invited_by, created_at, expires_at,
              accepted_at, accepted_by, revoked_at, revoked_by)
  on public.staff_invites to authenticated;
grant insert (gym_id, email, full_name, role, invited_by, token_hash, expires_at)
  on public.staff_invites to authenticated;
-- Revoking is the only edit staff make.
grant update (revoked_at, revoked_by) on public.staff_invites to authenticated;
-- The accept page looks an invite up by token hash before the visitor signs in.
grant select, insert, update on public.staff_invites to service_role;

drop policy if exists staff_invites_select_admin on public.staff_invites;
create policy staff_invites_select_admin on public.staff_invites
  for select to authenticated
  using (
    private.has_gym_role(gym_id, array['gym_owner', 'manager']::public.user_role[])
    or private.is_platform_admin()
  );

drop policy if exists staff_invites_insert_admin on public.staff_invites;
create policy staff_invites_insert_admin on public.staff_invites
  for insert to authenticated
  with check (
    private.has_gym_role(gym_id, array['gym_owner', 'manager']::public.user_role[])
    and invited_by = (select auth.uid())
  );

drop policy if exists staff_invites_revoke_admin on public.staff_invites;
create policy staff_invites_revoke_admin on public.staff_invites
  for update to authenticated
  using (
    private.has_gym_role(gym_id, array['gym_owner', 'manager']::public.user_role[])
    and accepted_at is null
    and revoked_at is null
  )
  with check (
    private.has_gym_role(gym_id, array['gym_owner', 'manager']::public.user_role[])
    and revoked_at is not null
    and revoked_by = (select auth.uid())
  );

-- ── Accept ───────────────────────────────────────────────────────────────────
-- Called by the invited person, signed in. Everything is decided here, under a
-- row lock on the invite, so a revoke racing an accept has one winner:
--   * the token must name an invite that is open and unexpired;
--   * the caller's sign-in address (auth.users, not the JWT claim and not
--     profiles.email) must be the invited address, and confirmed;
--   * then the staff link is created or reactivated with the invited role, the
--     profile is pointed at the gym if it has none, and the invite is closed.
-- Returns a status the accept page turns into words; only a missing session
-- raises.
create or replace function public.accept_staff_invite(p_token text)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  me uuid := auth.uid();
  my_email text;
  my_confirmed timestamptz;
  inv public.staff_invites%rowtype;
  existing record;
  profile_role text;
begin
  if me is null then
    raise exception 'Sign in to accept this invite' using errcode = '42501';
  end if;
  if p_token is null or char_length(p_token) not between 16 and 256 then
    return jsonb_build_object('status', 'not_found');
  end if;

  select * into inv
  from public.staff_invites
  where token_hash = encode(sha256(convert_to(p_token, 'UTF8')), 'hex')
  for update;

  if not found then
    return jsonb_build_object('status', 'not_found');
  end if;
  if inv.accepted_at is not null then
    if inv.accepted_by = me then
      return jsonb_build_object('status', 'already_accepted', 'gym_id', inv.gym_id, 'role', inv.role);
    end if;
    return jsonb_build_object('status', 'used');
  end if;
  if inv.revoked_at is not null then
    return jsonb_build_object('status', 'revoked');
  end if;
  if inv.expires_at <= now() then
    return jsonb_build_object('status', 'expired');
  end if;

  select lower(btrim(u.email)), u.email_confirmed_at into my_email, my_confirmed
  from auth.users u where u.id = me;
  if my_email is null or my_email <> inv.email then
    return jsonb_build_object('status', 'wrong_email');
  end if;
  if my_confirmed is null then
    return jsonb_build_object('status', 'unconfirmed_email');
  end if;

  -- One link per person per gym in practice; the owner's link is never
  -- rewritten by an invite.
  select id, role into existing
  from public.gym_staff_links
  where gym_id = inv.gym_id and user_id = me
  order by (role = 'gym_owner') desc, created_at
  limit 1
  for update;

  if found then
    if existing.role = 'gym_owner' then
      return jsonb_build_object('status', 'already_owner', 'gym_id', inv.gym_id);
    end if;
    update public.gym_staff_links
      set role = inv.role, is_active = true
      where id = existing.id;
  else
    insert into public.gym_staff_links (gym_id, user_id, role, is_active)
    values (inv.gym_id, me, inv.role, true);
  end if;

  -- profiles.role only has owner/manager/staff/instructor/member/platform_admin.
  profile_role := case inv.role
    when 'manager' then 'manager'
    when 'instructor' then 'instructor'
    else 'staff'
  end;
  -- Point the profile at this gym only if it has none (or is already here).
  -- A profile that belongs to another gym keeps it: access to this gym comes
  -- from the staff link above, and the active-gym switcher handles the rest.
  update public.profiles p
    set gym_id = inv.gym_id,
        role = case when p.role in ('owner', 'platform_admin') then p.role else profile_role end
    where p.id = me
      and (p.gym_id is null or p.gym_id = inv.gym_id);

  update public.staff_invites
    set accepted_at = now(), accepted_by = me
    where id = inv.id;

  return jsonb_build_object('status', 'accepted', 'gym_id', inv.gym_id, 'role', inv.role, 'invite_id', inv.id);
end;
$$;

revoke all on function public.accept_staff_invite(text) from public, anon;
grant execute on function public.accept_staff_invite(text) to authenticated;
