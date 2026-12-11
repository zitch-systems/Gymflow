-- notif_insert_self checked only user_id = auth.uid(). gym_id was free, so a
-- user could write a notification to themselves under any gym's id. Staff of
-- that gym then see the row (notif_select_self_or_gym shows a gym's rows to
-- its staff), so a stranger could plant messages in another gym's staff view.
--
-- The two end-user self-writes in the app are a member booking a class
-- (lib/booking-core.ts) and an instructor requesting a payout
-- (lib/actions/payouts.ts). Both write under the gym the caller belongs to.
-- The gym is now pinned to one the caller has a member or staff link to.
-- A caller can belong to more than one gym (multi-gym staff, a member of two
-- gyms), so this checks the link rather than a single "current gym". The link
-- may be inactive, the same rule notif_insert_staff uses for recipients, so a
-- lapsed member's own receipt is not lost. A null gym_id is refused: no app
-- path writes one from an end-user session.
--
-- A staff link (an instructor's payout request) counts only on a verified
-- privileged session; a member link needs none.
--
-- The lookup is SECURITY DEFINER because a front-desk or instructor session
-- cannot read every link row under RLS. It only ever answers about the caller
-- (auth.uid()), so it reveals nothing about anyone else.

create or replace function private.caller_belongs_to_gym(p_gym_id uuid)
returns boolean
language sql
stable
security definer
set search_path = public, private, pg_temp
as $$
  select p_gym_id is not null
    and (select auth.uid()) is not null
    and (
      exists (
        select 1 from public.gym_member_links m
        where m.gym_id = p_gym_id
          and (m.user_id = (select auth.uid()) or m.member_id = (select auth.uid()))
      )
      or (
        -- Staff links count only on a verified privileged session, like every
        -- other staff predicate (the coach and admin surfaces require one).
        private.privileged_session_verified()
        and exists (
          select 1 from public.gym_staff_links s
          where s.gym_id = p_gym_id and s.user_id = (select auth.uid())
        )
      )
    )
$$;

revoke all on function private.caller_belongs_to_gym(uuid) from public, anon;
grant execute on function private.caller_belongs_to_gym(uuid) to authenticated, service_role;

drop policy if exists notif_insert_self on public.notifications;
create policy notif_insert_self
on public.notifications
for insert
to authenticated
with check (
  user_id = (select auth.uid())
  and private.caller_belongs_to_gym(gym_id)
);
