-- 20261211140100_gym_private_columns left four GymFlow subscription lifecycle
-- columns readable by every end-user session, members included, because the
-- admin console gate (app/(admin)/layout.tsx, gymBillingState) reads them
-- from the session's own gym row:
--   subscription_status, trial_ends_at, subscription_current_period_end,
--   subscription_billing_cycle.
-- A member had no use for them, but could read whether their gym's GymFlow
-- trial had lapsed, whether its subscription had failed, and when it renews.
--
-- They now come from gym_billing_status() below, which answers only for gyms
-- the caller works at in an admin-console role (owner, manager, front desk,
-- accountant) or for a platform admin, on a verified privileged session.
-- gymBillingState() in lib/platform-plans.ts stays the single place the state
-- is derived from these fields.
--
-- subscription_plan stays readable on purpose: it is the gym's feature tier,
-- and every surface (member app included) gates features on it through
-- lib/entitlements.ts. Which tier a gym is on is visible from the features it
-- offers anyway.
--
-- The service role reads every column, unchanged. Writes are unchanged too:
-- end users never had a path that writes these columns (the manager billing
-- guard and service-role fulfilment own them).

revoke select (
  subscription_status, trial_ends_at, subscription_current_period_end,
  subscription_billing_cycle
) on public.gyms from authenticated;

-- A column-level REVOKE leaves a table-level SELECT in place; make sure none
-- has crept back since 20261211140100.
revoke select on public.gyms from anon;

create or replace function public.gym_billing_status(p_gym_ids uuid[])
returns table (
  id uuid,
  subscription_status text,
  trial_ends_at timestamptz,
  subscription_current_period_end timestamptz,
  subscription_billing_cycle text
)
language sql
stable
security definer
set search_path = public, private, pg_temp
as $$
  select g.id, g.subscription_status, g.trial_ends_at,
         g.subscription_current_period_end, g.subscription_billing_cycle
  from public.gyms g
  where g.id = any(p_gym_ids)
    and (
      private.is_platform_admin()
      or private.has_gym_role(
           g.id,
           array['gym_owner', 'manager', 'front_desk', 'accountant']::public.user_role[])
    )
$$;

revoke all on function public.gym_billing_status(uuid[]) from public, anon;
grant execute on function public.gym_billing_status(uuid[]) to authenticated, service_role;
