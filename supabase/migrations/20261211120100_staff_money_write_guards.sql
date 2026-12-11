-- Close direct-PostgREST paths by which a staff session could move money or
-- grant entitlement around the guarded app flows. Each guard applies only to
-- end-user JWTs ('authenticated'); service-role jobs and SECURITY DEFINER RPCs
-- are unaffected.

-- 1. Gym payout accounts: owner-only writes ───────────────────────────────────
-- Managers could insert/activate a "verified" account carrying any Paystack
-- subaccount code. syncGymFromActive and the reconcile sweep later copy the
-- active row onto gyms.paystack_subaccount_code, where member payments settle.
-- The app already restricts these actions to owners (with a password step-up);
-- the policy now agrees. Managers keep read access.
drop policy if exists gym_payout_accounts_rw on public.gym_payout_accounts;
drop policy if exists gym_payout_accounts_read on public.gym_payout_accounts;
drop policy if exists gym_payout_accounts_owner_write on public.gym_payout_accounts;

create policy gym_payout_accounts_read
on public.gym_payout_accounts
for select
to authenticated
using (
  private.is_platform_admin()
  or private.has_gym_role(gym_id, array['gym_owner', 'manager']::public.user_role[])
);

create policy gym_payout_accounts_owner_write
on public.gym_payout_accounts
for all
to authenticated
using (
  private.is_platform_admin()
  or private.has_gym_role(gym_id, array['gym_owner']::public.user_role[])
)
with check (
  private.is_platform_admin()
  or private.has_gym_role(gym_id, array['gym_owner']::public.user_role[])
);

-- 2. Instructor payouts: the bank snapshot is not editable by end users ──────
-- A manager could rewrite a requested payout's account number or recipient
-- code and then pay it; an instructor could insert a snapshot that never went
-- through Paystack name resolution. Inserts now take the snapshot from the
-- instructor's saved bank details, and identity/amount/destination columns
-- are immutable to end users. Provider codes are written by the service role.
create or replace function private.guard_instructor_payout_write()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  bank record;
begin
  if coalesce(auth.jwt() ->> 'role', '') <> 'authenticated' then
    return new;
  end if;

  if TG_OP = 'INSERT' then
    select b.bank_code, b.bank_name, b.account_number, b.account_name
      into bank
      from public.instructor_bank_details b
      where b.instructor_id = new.instructor_id;
    -- No saved account: store an empty snapshot. payPayout refuses to pay a
    -- row without one, so this can never route money anywhere.
    if not found then
      new.bank_code := null; new.bank_name := null;
      new.account_number := null; new.account_name := null;
      new.paystack_recipient_code := null;
      new.paystack_transfer_code := null;
      return new;
    end if;
    new.bank_code := bank.bank_code;
    new.bank_name := bank.bank_name;
    new.account_number := bank.account_number;
    new.account_name := bank.account_name;
    new.paystack_recipient_code := null;
    new.paystack_transfer_code := null;
    return new;
  end if;

  if new.gym_id is distinct from old.gym_id
    or new.instructor_id is distinct from old.instructor_id
    or new.amount is distinct from old.amount
    or new.bank_code is distinct from old.bank_code
    or new.bank_name is distinct from old.bank_name
    or new.account_number is distinct from old.account_number
    or new.account_name is distinct from old.account_name
    or new.paystack_recipient_code is distinct from old.paystack_recipient_code
    or new.paystack_transfer_code is distinct from old.paystack_transfer_code then
    raise exception 'Payout amount and destination cannot be changed' using errcode = '42501';
  end if;
  return new;
end;
$$;

revoke all on function private.guard_instructor_payout_write() from public, anon, authenticated;

drop trigger if exists guard_instructor_payout_write on public.instructor_payouts;
create trigger guard_instructor_payout_write
  before insert or update on public.instructor_payouts
  for each row execute function private.guard_instructor_payout_write();

-- 3. Freezes: paused_at is "now" when written by a person ────────────────────
-- resume_member_freeze credits days from greatest(pause_start, paused_at). A
-- staff session could PATCH paused_at into the past and then resume, granting
-- unpaid days. The app always writes now(); the database now insists on it.
create or replace function private.guard_member_pause_clock()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
begin
  if coalesce(auth.jwt() ->> 'role', '') <> 'authenticated' then
    return new;
  end if;
  if new.paused_at is not null
    and (TG_OP = 'INSERT' or new.paused_at is distinct from old.paused_at)
    and abs(extract(epoch from (new.paused_at - now()))) > 600 then
    raise exception 'A freeze starts now; paused_at cannot be backdated' using errcode = '42501';
  end if;
  return new;
end;
$$;

revoke all on function private.guard_member_pause_clock() from public, anon, authenticated;

drop trigger if exists guard_member_pause_clock on public.member_subscriptions;
create trigger guard_member_pause_clock
  before insert or update on public.member_subscriptions
  for each row execute function private.guard_member_pause_clock();

-- 4. pricing_plans view honours RLS ───────────────────────────────────────────
-- Without security_invoker the view ran as its owner and showed anonymous
-- callers every gym's plans, drafts and inactive ones included.
alter view public.pricing_plans set (security_invoker = on);
