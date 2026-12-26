-- A free trial includes everything in Growth, until it ends.
--
-- New gyms started their trial on Starter, so an owner trying GymFlow never saw
-- the member app, check-in, classes or WhatsApp, while their welcome email said
-- "Every feature is on during the trial".
--
-- A gym on a trial now has the plan 'growth', like one that pays for it, and
-- nothing else has to know about trials. New gyms start with it. A scheduled job
-- (/api/cron/trials) calls the function below, which puts right every gym whose
-- plan no longer fits its trial.

-- The plan a gym goes back to: Growth if that is what it last paid for, or else
-- Starter. Scale became Growth (20260812090000), and payments from before that
-- still say Scale. The emails about a trial ending ask this too.
create or replace function public.plan_after_trial(p_gym_id uuid)
returns text
language sql
stable
set search_path = ''
as $$
  select case when (
    select p.plan from public.platform_payments p
     where p.gym_id = p_gym_id and p.payment_status in ('successful', 'refunded')
     order by p.created_at desc limit 1
  ) in ('growth', 'scale') then 'growth' else 'starter' end;
$$;

revoke all on function public.plan_after_trial(uuid) from public, anon, authenticated;
grant execute on function public.plan_after_trial(uuid) to service_role;

-- "On a trial" and "locked" have to mean what they mean in gymBillingState(). A
-- gym marked active is paying, or was given its plan by us, and is never touched.
create or replace function public.sync_trial_plans()
returns integer
language plpgsql
security definer
set search_path = ''
as $$
declare
  started integer;
  ended integer;
begin
  with gym as (
    update public.gyms g
       set subscription_plan = 'growth', updated_at = now()
     where coalesce(g.subscription_status, 'trial') = 'trial'
       and (g.trial_ends_at is null or g.trial_ends_at >= now())
       and g.subscription_plan is distinct from 'growth'
    returning g.id, g.subscription_plan, g.trial_ends_at
  )
  insert into public.audit_logs (action, table_name, gym_id, record_id, new_values)
  select 'gym_trial_started', 'gyms', id, id,
         jsonb_build_object('subscription_plan', subscription_plan, 'trial_ends_at', trial_ends_at)
    from gym;
  get diagnostics started = row_count;

  -- Once the gym is locked: its trial ran out, or it is cancelled or past due and
  -- the time it has is up. Until then its members were promised no change.
  with gym as (
    update public.gyms g
       set subscription_plan = 'starter', updated_at = now()
     where g.subscription_plan = 'growth'
       and ((coalesce(g.subscription_status, 'trial') = 'trial' and g.trial_ends_at < now())
            or (g.subscription_status in ('past_due', 'cancelled')
                and coalesce(g.subscription_current_period_end <= now(), true)))
       and public.plan_after_trial(g.id) = 'starter'
    returning g.id, g.subscription_plan, g.trial_ends_at
  )
  insert into public.audit_logs (action, table_name, gym_id, record_id, new_values)
  select 'gym_trial_ended', 'gyms', id, id,
         jsonb_build_object('subscription_plan', subscription_plan, 'trial_ends_at', trial_ends_at)
    from gym;
  get diagnostics ended = row_count;

  return started + ended;
end;
$$;

revoke all on function public.sync_trial_plans() from public, anon, authenticated;
grant execute on function public.sync_trial_plans() to service_role;

-- Gyms whose trial is running today were promised the same.
select public.sync_trial_plans();
