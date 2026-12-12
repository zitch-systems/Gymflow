-- Platform audit fixes (schema half).
--
-- 1. A gym owner could rewrite the platform's own billing columns.
--    gyms_reject_manager_billing_writes let the gym owner through for every
--    protected column, and `authenticated` holds UPDATE on gyms, so an owner
--    could PATCH their own row through the REST API and set
--    subscription_status = 'active', a higher subscription_plan, a later
--    trial_ends_at, platform_commission_pct = 0, legacy_full_access = true, or
--    status = 'active' on a suspended gym. Those columns are now writable only
--    by a platform admin or the service role (webhooks, cron, server actions
--    that use the admin client). The owner keeps what they could already
--    write with their own session and that costs the platform nothing:
--    paystack_subaccount_code (mirrored from their payout account), slug and
--    two_factor_required (which a check constraint pins to true anyway).
create or replace function private.gyms_reject_manager_billing_writes()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  uid uuid;
begin
  -- Service-role / superuser writes carry no auth.uid(); RLS and the calling
  -- code decide what those may do.
  begin
    uid := auth.uid();
  exception when others then uid := null; end;
  if uid is null then return new; end if;

  if private.is_platform_admin() then return new; end if;

  -- Platform-owned: billing state, commission, lifecycle, entitlements.
  if (new.subscription_plan is distinct from old.subscription_plan)
     or (new.subscription_status is distinct from old.subscription_status)
     or (new.subscription_current_period_end is distinct from old.subscription_current_period_end)
     or (new.subscription_billing_cycle is distinct from old.subscription_billing_cycle)
     or (new.paystack_customer_code is distinct from old.paystack_customer_code)
     or (new.paystack_subscription_code is distinct from old.paystack_subscription_code)
     or (new.platform_commission_pct is distinct from old.platform_commission_pct)
     or (new.platform_commission_mode is distinct from old.platform_commission_mode)
     or (new.platform_commission_fixed_amount is distinct from old.platform_commission_fixed_amount)
     or (new.legacy_full_access is distinct from old.legacy_full_access)
     or (new.status is distinct from old.status)
     or (new.trial_ends_at is distinct from old.trial_ends_at)
  then
    raise exception 'Only GymFlow can change this field.'
      using errcode = '42501'; -- insufficient_privilege
  end if;

  -- Owner-only: everyone else (a manager) is refused.
  -- (two_factor_required stays here as before; gyms_two_factor_mandatory is
  -- what stops anyone turning it off.)
  if (new.paystack_subaccount_code is distinct from old.paystack_subaccount_code)
     or (new.slug is distinct from old.slug)
     or (new.two_factor_required is distinct from old.two_factor_required)
  then
    if not private.has_gym_role(old.id, array['gym_owner'::public.user_role]) then
      raise exception 'Only the gym owner or a platform admin may change this field.'
        using errcode = '42501';
    end if;
  end if;

  return new;
end;
$$;

-- 2. Owners and managers could reset their own AI usage counter.
--    `authenticated` held INSERT/UPDATE/DELETE on gym_ai_settings, so a
--    manager could PATCH tokens_used_this_month back to 0 or raise
--    monthly_token_cap and spend past the plan's budget. Every write the app
--    makes already goes through the service role (lib/actions/whatsapp.ts,
--    lib/ai/settings.ts), so the direct grants are simply removed. The
--    column-scoped SELECT grant is untouched.
revoke insert, update, delete on public.gym_ai_settings from authenticated;

-- 3. Instructors could read the gym's revenue.
--    gym_reporting_summary and gym_member_roster only asked for "any staff
--    link", which includes instructors; the admin console that calls them does
--    not admit instructors. Both now require an admin-console role (owner,
--    manager, front desk, accountant) or a platform admin.
create or replace function private.is_gym_admin_staff(p_gym_id uuid)
returns boolean
language sql
stable
security definer
set search_path to 'public', 'private', 'pg_temp'
as $$
  select private.has_gym_role(
           p_gym_id,
           array['gym_owner', 'manager', 'front_desk', 'accountant']::public.user_role[]
         )
      or private.is_platform_admin()
$$;

revoke all on function private.is_gym_admin_staff(uuid) from public, anon;
grant execute on function private.is_gym_admin_staff(uuid) to authenticated, service_role;

-- The two functions are several hundred lines each; only their gate changes,
-- so the stored definition is patched in place rather than restated.
do $$
declare
  fn regprocedure;
  def text;
  old_gate constant text := 'not private.is_gym_staff(p_gym_id)';
  new_gate constant text := 'not private.is_gym_admin_staff(p_gym_id)';
begin
  foreach fn in array array[
    'public.gym_reporting_summary(uuid)'::regprocedure,
    'public.gym_member_roster(uuid, text, text, integer, integer)'::regprocedure
  ] loop
    def := pg_get_functiondef(fn);
    if position(new_gate in def) > 0 then
      continue;
    end if;
    if position(old_gate in def) = 0 then
      raise exception 'platform audit fixes: % has no staff gate to tighten', fn;
    end if;
    execute replace(def, old_gate, new_gate);
  end loop;
end $$;

-- 4. Accepting a staff invite could fail with a unique violation.
--    gym_staff_links is unique on (gym_id, user_id, role). When the invitee
--    already had two links at the gym, the function picked the oldest and
--    rewrote its role to the invited one, colliding with the other link if
--    that one already held the role. It now prefers the link that already has
--    the invited role, which it only needs to reactivate.
do $$
declare
  def text := pg_get_functiondef('public.accept_staff_invite(text)'::regprocedure);
  old_order constant text := 'order by (role = ''gym_owner'') desc, created_at';
  new_order constant text := 'order by (role = ''gym_owner'') desc, (role = inv.role) desc, created_at';
begin
  if position(new_order in def) = 0 then
    if position(old_order in def) = 0 then
      raise exception 'platform audit fixes: accept_staff_invite has no link ordering to change';
    end if;
    execute replace(def, old_order, new_order);
  end if;
end $$;

-- 5. Cover the one foreign key without an index (deleting a profile scanned
--    whatsapp_contacts).
create index if not exists whatsapp_contacts_autolink_blocked_profile_idx
  on public.whatsapp_contacts (autolink_blocked_profile_id)
  where autolink_blocked_profile_id is not null;
