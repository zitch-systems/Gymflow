-- A trainer package ends when the membership it came with does.
--
-- Staff match a member who paid for a private trainer with a coach, and the match
-- is given the membership's end date. After that the two parted. Renewals and
-- finished freezes move the membership's end out, and a refund pulls it back,
-- but the match kept the date it was given. So one renewal later the coach's
-- screens called a paying client ended, and the coach could no longer read the
-- health notes they need to train them safely (profile_health_notes_read goes by
-- these dates). A refund did the opposite: the coach kept the client for days
-- that had been paid back.
--
-- The dates move in four functions (settle_member_charge, record_staff_payment,
-- resume_member_freeze, apply_payment_refund), so the rule sits on the table they
-- all write to.

create or replace function private.move_trainer_package_with_membership()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if new.end_date < old.end_date then
    -- Days were paid back. Time with the trainer can't outlast the membership.
    update public.instructor_subscriptions p
       set end_date = new.end_date
     where p.gym_id = new.gym_id and p.member_id = new.member_id
       and p.status = 'active' and p.end_date > new.end_date and p.end_date <= old.end_date;
  elsif new.trainer_addon is true then
    -- Renewed with the trainer, or frozen days given back. Only a match that ran
    -- as long as the membership moves along, and only for a coach who still
    -- works here: the others are for staff to match again.
    update public.instructor_subscriptions p
       set end_date = new.end_date
     where p.gym_id = new.gym_id and p.member_id = new.member_id
       and p.status = 'active' and p.end_date = old.end_date
       and exists (
         select 1 from public.gym_staff_links s
          where s.gym_id = p.gym_id and s.user_id = p.instructor_id
            and s.role = 'instructor' and s.is_active is true
       );
  end if;
  return null;
end;
$$;

revoke all on function private.move_trainer_package_with_membership() from public, anon, authenticated;

create trigger move_trainer_package_with_membership
  after update of end_date on public.member_subscriptions
  for each row
  when (new.end_date is distinct from old.end_date)
  execute function private.move_trainer_package_with_membership();
