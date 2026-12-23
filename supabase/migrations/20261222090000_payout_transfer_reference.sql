-- A payout whose transfer never got an answer stayed "In transit" for good.
--
-- payPayout saved Paystack's transfer code only once Paystack had answered. When
-- the answer was lost (a timeout, a dropped connection) the row had no code, so
-- the reconciliation run skipped it, and the one-open-payout index then stopped
-- the coach from ever asking again. Our own reference is now saved BEFORE the
-- transfer is sent, so there is always something to ask Paystack about.
--
-- It gets its own column rather than a line in `notes`. A gym's staff can edit
-- `notes`, and this value decides whether a payout may be sent a second time,
-- out of GymFlow's balance. End-user sessions cannot write it, like the other
-- provider codes on this table.

alter table public.instructor_payouts
  add column if not exists paystack_transfer_reference text;

comment on column public.instructor_payouts.paystack_transfer_reference is
  'Our reference for the current transfer attempt, saved before it is sent to Paystack. Written by the service role only.';

-- Body otherwise unchanged from 20261211120100_staff_money_write_guards.sql.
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
    new.paystack_recipient_code := null;
    new.paystack_transfer_code := null;
    new.paystack_transfer_reference := null;
    select b.bank_code, b.bank_name, b.account_number, b.account_name
      into bank
      from public.instructor_bank_details b
      where b.instructor_id = new.instructor_id;
    -- No saved account: store an empty snapshot. payPayout refuses to pay a
    -- row without one, so this can never route money anywhere.
    if not found then
      new.bank_code := null; new.bank_name := null;
      new.account_number := null; new.account_name := null;
      return new;
    end if;
    new.bank_code := bank.bank_code;
    new.bank_name := bank.bank_name;
    new.account_number := bank.account_number;
    new.account_name := bank.account_name;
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
    or new.paystack_transfer_code is distinct from old.paystack_transfer_code
    or new.paystack_transfer_reference is distinct from old.paystack_transfer_reference then
    raise exception 'Payout amount and destination cannot be changed' using errcode = '42501';
  end if;
  return new;
end;
$$;

revoke all on function private.guard_instructor_payout_write() from public, anon, authenticated;
