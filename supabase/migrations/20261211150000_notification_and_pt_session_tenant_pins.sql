-- Tie two staff/instructor write paths to the tenant they claim. Both were
-- left open by the 2026-12-11 audit. Each guard applies only to end-user JWTs
-- ('authenticated'). Service-role jobs (cron, webhooks, fulfilment) and
-- SECURITY DEFINER RPCs are unaffected.

-- 1. notif_insert_staff: the recipient must belong to the gym ─────────────────
-- The policy checked only that the caller was staff of notifications.gym_id.
-- user_id was free, so staff of gym A could put a notification, under gym A's
-- name, in the inbox of any user id on the platform. Legitimate staff
-- notifications go to their own gym's people: members (receipts, renewal
-- reminders) and instructors (payout decisions). The recipient now has to
-- have a member or staff link to that gym. The link may be inactive: a lapsed
-- member still gets their payment receipt. A row with no recipient
-- (user_id null) is visible only to the gym's own staff, so it stays allowed.
--
-- The lookup runs as definer because front-desk and accountant sessions cannot
-- read every link row under RLS. It also re-checks the caller's staff role,
-- so it is not a membership oracle for anyone outside the gym.
create or replace function private.notification_recipient_in_gym(p_gym_id uuid, p_user_id uuid)
returns boolean
language sql
stable
security definer
set search_path = public, private, pg_temp
as $$
  select private.has_gym_role(
           p_gym_id,
           array['gym_owner', 'manager', 'front_desk', 'accountant']::public.user_role[])
    and (
      exists (
        select 1 from public.gym_member_links m
        where m.gym_id = p_gym_id
          and (m.user_id = p_user_id or m.member_id = p_user_id)
      )
      or exists (
        select 1 from public.gym_staff_links s
        where s.gym_id = p_gym_id and s.user_id = p_user_id
      )
    )
$$;

revoke all on function private.notification_recipient_in_gym(uuid, uuid) from public, anon;
grant execute on function private.notification_recipient_in_gym(uuid, uuid) to authenticated, service_role;

drop policy if exists notif_insert_staff on public.notifications;
create policy notif_insert_staff
on public.notifications
for insert
to authenticated
with check (
  gym_id is not null
  and private.has_gym_role(
        gym_id,
        array['gym_owner', 'manager', 'front_desk', 'accountant']::public.user_role[])
  and (user_id is null or private.notification_recipient_in_gym(gym_id, user_id))
);

-- 2. instructor_sessions: an instructor cannot move a session ─────────────────
-- isess_update_instructor checks only instructor_id = auth.uid() on both
-- sides. gym_id and member_id were free, so an instructor could move their
-- session into another gym or onto another member. A policy cannot compare
-- NEW with OLD, so a trigger pins them. The only end-user update in the app
-- is markSession (status, marked_at). scheduled_at and duration_minutes are
-- pinned too: completed sessions in the month are what the coach earnings
-- view counts, so moving a session's date would move it between months.
--
-- On INSERT, isess_insert_instructor checks that the instructor works at the
-- gym but not that member_id is the gym's member. Inserting a session for a
-- stranger is the same move by another route, so the member must have a
-- member link to the gym. (The app creates no sessions from end-user
-- sessions today.)
create or replace function private.guard_instructor_session_write()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
begin
  if coalesce(auth.jwt() ->> 'role', '') <> 'authenticated' then
    return new;
  end if;

  if TG_OP = 'INSERT' then
    if not exists (
      select 1 from public.gym_member_links m
      where m.gym_id = new.gym_id
        and (m.user_id = new.member_id or m.member_id = new.member_id)
    ) then
      raise exception 'A session can only be booked for a member of this gym' using errcode = '42501';
    end if;
    return new;
  end if;

  if new.gym_id is distinct from old.gym_id
    or new.instructor_id is distinct from old.instructor_id
    or new.member_id is distinct from old.member_id
    or new.scheduled_at is distinct from old.scheduled_at
    or new.duration_minutes is distinct from old.duration_minutes
    or new.created_at is distinct from old.created_at then
    raise exception 'A session''s gym, member, instructor and time cannot be changed' using errcode = '42501';
  end if;
  return new;
end;
$$;

revoke all on function private.guard_instructor_session_write() from public, anon, authenticated;

drop trigger if exists guard_instructor_session_write on public.instructor_sessions;
create trigger guard_instructor_session_write
  before insert or update on public.instructor_sessions
  for each row execute function private.guard_instructor_session_write();
