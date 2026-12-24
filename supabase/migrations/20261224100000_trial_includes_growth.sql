-- A free trial includes everything in Growth, until it ends.
--
-- New gyms started their trial on Starter, so an owner trying GymFlow never saw
-- the member app, check-in, classes or WhatsApp, while their welcome email said
-- "Every feature is on during the trial".
--
-- A gym on a trial now has the plan 'growth', like one that pays for it, and
-- nothing else has to know about trials. A scheduled job (/api/cron/trials) puts
-- it on Starter when the trial ends without a payment.

-- An ended trial is what gymBillingState() calls 'trial_expired'. A gym that is
-- paying, or whose payment failed or was cancelled, isn't on a trial any more.
create or replace function public.end_finished_trials()
returns integer
language plpgsql
security definer
set search_path = ''
as $$
declare
  ended integer;
begin
  with finished as (
    update public.gyms g
       set subscription_plan = 'starter', updated_at = now()
     where coalesce(g.subscription_status, 'trial') = 'trial'
       and g.trial_ends_at < now()
       and g.subscription_plan = 'growth'
    returning g.id, g.trial_ends_at
  ), noted as (
    insert into public.audit_logs (action, table_name, gym_id, record_id, old_values, new_values)
    select 'gym_trial_ended', 'gyms', f.id, f.id,
           jsonb_build_object('subscription_plan', 'growth'),
           jsonb_build_object('subscription_plan', 'starter', 'trial_ends_at', f.trial_ends_at)
      from finished f
  )
  select count(*) into ended from finished;
  return ended;
end;
$$;

revoke all on function public.end_finished_trials() from public, anon, authenticated;
grant execute on function public.end_finished_trials() to service_role;

-- Gyms whose trial is running today were promised the same.
update public.gyms
   set subscription_plan = 'growth', updated_at = now()
 where coalesce(subscription_status, 'trial') = 'trial'
   and trial_ends_at > now()
   and subscription_plan is distinct from 'growth';
