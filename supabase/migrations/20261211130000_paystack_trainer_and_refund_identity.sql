-- Two Paystack settlement guards from the 2026-12-11 audit.
--
-- 1. settle_member_charge: the private-trainer add-on must be paid for.
--    A recurring/auto-renew charge without a server-reserved checkout passed
--    the caller's trainer flag straight through. That flag came from Paystack
--    metadata, which anyone holding the public key can author on a checkout
--    they open themselves on the base plan. The add-on is now granted on that
--    path only when the settled amount covers plan + add-on at the plan's
--    current price; otherwise the charge is held for reconciliation. Charges
--    with a reserved checkout keep the checkout's immutable snapshot, and the
--    legacy one-off path already re-derived the price.
--
-- 2. apply_paystack_refund: Paystack's refund.processed may carry no refund
--    id (refund_reference can be null and there is no `id`). Those events were
--    dead-lettered. The webhook now keys them on the charge reference and
--    amount ('refund-derived:<reference>:<kobo>'). This wrapper makes such a
--    derived key and a provider-keyed event for the same charge and amount the
--    same refund, whichever arrives first, so a charge.refund with an id and an
--    id-less refund.processed for one refund can't be counted twice. Two
--    id-less partial refunds of the identical amount on one charge are
--    indistinguishable from a redelivery; they collapse to one (never
--    over-revoking access) rather than risk double counting.

create or replace function public.settle_member_charge(
  p_reference text, p_gym_id uuid, p_member_id uuid, p_plan_id uuid,
  p_amount_kobo bigint, p_currency text, p_days integer, p_months integer,
  p_trainer_addon boolean, p_method text, p_commission jsonb,
  p_subscription_id uuid default null
)
returns jsonb language plpgsql security invoker
set search_path to 'public', 'pg_temp'
as $$
declare
  checkout public.member_payment_checkouts%rowtype;
  previous public.payments%rowtype;
  plan public.membership_plans%rowtype;
  sub public.member_subscriptions%rowtype;
  payment_id uuid;
  new_end date;
  new_start date;
  refund_event public.payment_refund_events%rowtype;
  refund_result jsonb;
  today date := (now() at time zone 'Africa/Lagos')::date;
  term_days int := p_days;
  term_months int := p_months;
  trainer boolean := p_trainer_addon;
  expected_amount bigint;
begin
  if p_reference is null or length(p_reference) not between 1 and 200
     or p_currency is distinct from 'NGN' or p_amount_kobo is null or p_amount_kobo <= 0 then
    raise exception 'Invalid settled charge' using errcode = '22023';
  end if;
  -- Same reference waits for the first transaction to commit or roll back.
  perform pg_advisory_xact_lock(hashtextextended('member-charge:' || p_reference, 0));
  select * into previous from public.payments where paystack_reference = p_reference;
  if found then
    if previous.gym_id is distinct from p_gym_id or previous.member_id is distinct from p_member_id
       or previous.plan_id is distinct from p_plan_id or previous.amount * 100 <> p_amount_kobo
       or previous.currency is distinct from p_currency then
      raise exception 'Payment reference belongs to another charge' using errcode = '22023';
    end if;
    if previous.payment_status is distinct from 'successful' or previous.status is distinct from 'success' then
      raise exception 'Payment is not a successful settled charge' using errcode = '22023';
    end if;
    if previous.metadata ->> 'fulfillment_version' is distinct from '1' then
      raise exception 'Legacy payment requires entitlement reconciliation' using errcode = '22023';
    end if;
    return jsonb_build_object('created', false, 'payment_id', previous.id,
      'end_date', previous.metadata ->> 'fulfilled_end_date');
  end if;
  if not exists (select 1 from public.gym_member_links
                 where gym_id = p_gym_id and user_id = p_member_id and is_active is true) then
    raise exception 'Member is not active in this gym' using errcode = '42501';
  end if;
  select * into plan from public.membership_plans where id = p_plan_id and gym_id = p_gym_id;
  if not found then raise exception 'Plan does not belong to gym' using errcode = '22023'; end if;
  select * into checkout from public.member_payment_checkouts where reference = p_reference;
  if found then
    if checkout.gym_id is distinct from p_gym_id or checkout.member_id is distinct from p_member_id
       or checkout.plan_id is distinct from p_plan_id or checkout.amount_kobo <> p_amount_kobo
       or checkout.currency is distinct from p_currency then
      raise exception 'Charge does not match reserved checkout' using errcode = '22023';
    end if;
    term_days := checkout.duration_days;
    term_months := checkout.duration_months;
    trainer := checkout.trainer_addon;
  elsif p_subscription_id is null then
    -- Legacy one-off checkout: no server snapshot exists. Do not accept a
    -- user-authored expected_amount or duration as proof of what was sold.
    trainer := coalesce(trainer, false) and coalesce(plan.trainer_addon_enabled, false)
               and coalesce(plan.trainer_addon_price, 0) > 0;
    expected_amount := round((plan.price + case when trainer then plan.trainer_addon_price else 0 end) * 100);
    if p_amount_kobo <> expected_amount then
      raise exception 'Legacy checkout amount requires reconciliation' using errcode = '22023';
    end if;
    term_days := plan.duration_days;
    term_months := plan.duration_months;
  elsif trainer is true then
    -- Recurring charge with no server snapshot: the add-on flag is only as
    -- good as the money behind it. Later cycles pass null and keep the flag
    -- already stored on the subscription.
    if not coalesce(plan.trainer_addon_enabled, false)
       or p_amount_kobo < round((plan.price + least(greatest(coalesce(plan.trainer_addon_price, 0), 0), 10000000)) * 100) then
      raise exception 'Trainer add-on is not covered by the settled amount' using errcode = '22023';
    end if;
  end if;
  if not coalesce((term_days between 1 and 366) or
          (coalesce(term_days, 0) = 0 and term_months between 1 and 36), false) then
    raise exception 'Invalid paid period' using errcode = '22023';
  end if;
  -- Distinct payments for one member serialize too, including the first row.
  perform pg_advisory_xact_lock(hashtextextended('member-term:' || p_gym_id::text || ':' || p_member_id::text, 0));
  if p_subscription_id is not null then
    select * into sub from public.member_subscriptions
      where id = p_subscription_id and gym_id = p_gym_id and member_id = p_member_id for update;
    if not found then raise exception 'Subscription does not belong to member' using errcode = '22023'; end if;
  end if;
  -- Prefer the live row if a superseded recurring mandate points elsewhere.
  if sub.id is null or sub.status not in ('active', 'past_due', 'paused', 'pause_requested') then
    select * into sub from public.member_subscriptions
      where gym_id = p_gym_id and member_id = p_member_id
        and status in ('active', 'past_due', 'paused', 'pause_requested')
      order by end_date desc limit 1 for update;
  end if;
  new_start := greatest(coalesce(sub.end_date,today-1)+1,today);
  if sub.id is not null then
    update public.member_subscriptions
       set end_date = private.coverage_end(new_start, term_days, term_months),
           status = case when status in ('paused', 'pause_requested') then status else 'active' end,
           plan_id = p_plan_id, trainer_addon = coalesce(trainer, trainer_addon), updated_at = now()
     where id = sub.id returning end_date into new_end;
  else
    new_end := private.coverage_end(today, term_days, term_months);
    insert into public.member_subscriptions (gym_id, member_id, plan_id, start_date, end_date, status, trainer_addon)
      values (p_gym_id, p_member_id, p_plan_id, today, new_end, 'active', coalesce(trainer, false))
      returning id into sub.id;
  end if;
  insert into public.payments (
    gym_id, member_id, plan_id, amount, currency, status, payment_status,
    payment_method, paystack_reference, payment_date, metadata,
    platform_settlement, platform_commission_basis, platform_commission_pct, platform_commission_amount
  ) values (
    p_gym_id, p_member_id, p_plan_id, p_amount_kobo::numeric / 100, 'NGN', 'success', 'successful',
    p_method, p_reference, now(),
    jsonb_build_object('fulfillment_version', 1, 'subscription_id', sub.id,
      'fulfilled_end_date', new_end, 'coverage_start',new_start,'duration_days', term_days, 'duration_months', term_months),
    p_commission ->> 'platform_settlement', p_commission ->> 'platform_commission_basis',
    (p_commission ->> 'platform_commission_pct')::numeric,
    (p_commission ->> 'platform_commission_amount')::numeric
  ) returning id into payment_id;
  insert into public.payment_coverage_allocations(payment_id,gym_id,member_id,subscription_id,coverage_start,coverage_end,amount_kobo)
    values(payment_id,p_gym_id,p_member_id,sub.id,new_start,new_end,p_amount_kobo);
  for refund_event in select * from public.payment_refund_events where reference=p_reference and applied_at is null loop
    refund_result := public.apply_payment_refund(refund_event.event_key,p_reference,refund_event.event_name,
      refund_event.amount_kobo,refund_event.currency,refund_event.is_full_dispute);
  end loop;
  select end_date into new_end from public.member_subscriptions where id=sub.id;
  update public.member_payment_checkouts set fulfilled_at = now() where reference = p_reference;
  return jsonb_build_object('created', true, 'payment_id', payment_id, 'end_date', new_end,
    'refunded',exists(select 1 from public.payments where id=payment_id and payment_status='refunded'));
end;
$$;
revoke all on function public.settle_member_charge(text, uuid, uuid, uuid, bigint, text, int, int, boolean, text, jsonb, uuid)
  from public, anon, authenticated;
grant execute on function public.settle_member_charge(text, uuid, uuid, uuid, bigint, text, int, int, boolean, text, jsonb, uuid)
  to service_role;

create or replace function public.apply_paystack_refund(
 p_event_key text,p_reference text,p_event_name text,p_amount_kobo bigint,p_currency text,p_full_dispute boolean
) returns jsonb language plpgsql security invoker set search_path=public,pg_temp as $$
declare
 twin public.payment_refund_events%rowtype;
begin
 -- Disputes and amount-less evidence keep their existing identity rules.
 if p_reference is null or p_amount_kobo is null or p_full_dispute is distinct from false
    or p_event_key is null or (p_event_key not like 'refund:%' and p_event_key not like 'refund-derived:%') then
  return public.apply_payment_refund(p_event_key,p_reference,p_event_name,p_amount_kobo,p_currency,p_full_dispute);
 end if;
 -- Same locks, in the same order, as apply_payment_refund and the settlers.
 perform pg_advisory_xact_lock(hashtextextended('member-charge:'||p_reference,0));
 perform pg_advisory_xact_lock(hashtextextended('platform-charge:'||p_reference,0));
 if not exists (select 1 from public.payment_refund_events where event_key=p_event_key) then
  if p_event_key like 'refund-derived:%' then
   select * into twin from public.payment_refund_events
    where reference=p_reference and amount_kobo=p_amount_kobo and not is_full_dispute
      and event_key like 'refund:%'
    order by received_at limit 1;
  else
   select * into twin from public.payment_refund_events
    where event_key='refund-derived:'||p_reference||':'||p_amount_kobo;
  end if;
  if twin.event_key is not null then
   if twin.applied_at is not null then
    return twin.result||jsonb_build_object('replayed',true,'equivalent_event_key',twin.event_key);
   end if;
   return jsonb_build_object('pending',true,'requires_review',false,'reference',p_reference,
     'replayed',true,'equivalent_event_key',twin.event_key);
  end if;
 end if;
 return public.apply_payment_refund(p_event_key,p_reference,p_event_name,p_amount_kobo,p_currency,p_full_dispute);
end;
$$;
revoke all on function public.apply_paystack_refund(text,text,text,bigint,text,boolean) from public,anon,authenticated;
grant execute on function public.apply_paystack_refund(text,text,text,bigint,text,boolean) to service_role;
