-- A bank change happens completely or not at all.
--
-- Moving a gym's payouts to another account was a string of separate writes: the
-- old account off, the new one on, and the details copied to the gym's own row,
-- which is what every checkout reads. If a later one failed the gym was left half
-- way, and the owner was told it had worked: a new account marked active while
-- payments still went to the old bank, or a removed account that kept receiving
-- them.
--
-- This is the database part of that change in one step. The Paystack part comes
-- first (lib/payout-sync.ts), so an account is only made active once Paystack can
-- send money to it.
--
-- SECURITY INVOKER: the caller's own access still decides, through
-- gym_payout_accounts_owner_write, gyms_update_owner_only and
-- gyms_reject_manager_billing_writes. The check at the top only makes a refusal
-- say why.

create or replace function public.use_payout_account(
  p_gym_id uuid,
  p_account_id uuid default null,  -- the account to use from now on; null for none
  p_remove_id uuid default null    -- an account to delete in the same step
)
returns void
language plpgsql
security invoker
set search_path = ''
as $$
declare
  v_account public.gym_payout_accounts%rowtype;
begin
  if auth.uid() is not null
     and not private.is_platform_admin()
     and not private.has_gym_role(p_gym_id, array['gym_owner'::public.user_role]) then
    raise exception 'Only the gym owner or a platform admin may change this field.'
      using errcode = '42501';
  end if;

  -- One bank change at a time per gym: the unique index allows a single active
  -- account, so two switches at once would otherwise make one of them fail.
  perform 1 from public.gyms g where g.id = p_gym_id for update;
  if not found then
    raise exception 'That payout account is no longer saved' using errcode = 'P0002';
  end if;

  if p_remove_id is not null then
    delete from public.gym_payout_accounts a where a.id = p_remove_id and a.gym_id = p_gym_id;
    if not found then
      raise exception 'That payout account is no longer saved' using errcode = 'P0002';
    end if;
  end if;

  update public.gym_payout_accounts a
     set is_active = false, updated_at = now()
   where a.gym_id = p_gym_id and a.is_active and a.id is distinct from p_account_id;

  if p_account_id is not null then
    update public.gym_payout_accounts a
       set is_active = true, updated_at = now()
     where a.id = p_account_id and a.gym_id = p_gym_id
     returning a.* into v_account;
    if not found then
      raise exception 'That payout account is no longer saved' using errcode = 'P0002';
    end if;
  end if;

  -- With no account to use, every field here is null and the gym is disconnected.
  update public.gyms g
     set bank_name = v_account.bank_name,
         bank_code = v_account.bank_code,
         account_number = v_account.account_number,
         account_name = v_account.account_name,
         paystack_subaccount_code = v_account.paystack_subaccount_code,
         payouts_locked = (p_account_id is not null)
   where g.id = p_gym_id;
end;
$$;

comment on function public.use_payout_account(uuid, uuid, uuid) is
  'Makes one of a gym''s saved accounts the one member payments go to (or none), optionally deletes another, and copies the result to the gym row, in one step.';

revoke all on function public.use_payout_account(uuid, uuid, uuid) from public, anon;
grant execute on function public.use_payout_account(uuid, uuid, uuid) to authenticated, service_role;
