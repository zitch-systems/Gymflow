-- Time with a private trainer belongs to the payment that bought it.
--
-- A member can add a private trainer to a plan for an extra charge. All that was
-- kept of it was one yes or no on the whole membership, so:
--   * renewing early without a trainer took away the one the member had already
--     paid for, that same minute;
--   * a renewal taken at the desk, where the add-on couldn't be sold, left the yes
--     standing, and the trainer went on unpaid;
--   * one payment without a trainer turned it off for the automatic renewals that
--     do charge for it.
-- 20261223090000 made the match with a coach follow the membership's end date. That
-- has the same fault: the date also moves for days that came without a trainer.
--
-- payment_coverage_allocations already says which days each payment bought. Frozen
-- days and refunds move those days, and nobody signed in can write them. So that is
-- where a payment now says whether it bought a trainer too, and the match follows.

drop trigger move_trainer_package_with_membership on public.member_subscriptions;
drop function private.move_trainer_package_with_membership();

alter table public.payment_coverage_allocations
  add column with_trainer boolean not null default false;
comment on column public.payment_coverage_allocations.with_trainer is
  'This payment also bought a private trainer for the days it covers.';

alter table public.staff_financial_operations
  add column with_trainer boolean not null default false;

-- Every payment that could include a trainer so far went through a checkout that
-- recorded it.
update public.payment_coverage_allocations c
   set with_trainer = true
  from public.payments p
  join public.member_payment_checkouts k on k.reference = p.paystack_reference
 where p.id = c.payment_id and k.trainer_addon;

CREATE OR REPLACE FUNCTION private.protect_member_payment_coverage()
 RETURNS trigger
 LANGUAGE plpgsql
 SET search_path TO 'public', 'pg_temp'
AS $function$
begin
 if TG_OP='INSERT' then
  new.original_start := coalesce(new.original_start,new.coverage_start);
  new.original_end := coalesce(new.original_end,new.coverage_end);
 elsif new.payment_id is distinct from old.payment_id or new.gym_id is distinct from old.gym_id
   or new.member_id is distinct from old.member_id or new.subscription_id is distinct from old.subscription_id
   or new.amount_kobo is distinct from old.amount_kobo or new.with_trainer is distinct from old.with_trainer
   or new.original_start is distinct from old.original_start
   or new.original_end is distinct from old.original_end or new.created_at is distinct from old.created_at then
  raise exception 'Original purchased coverage is immutable' using errcode='42501';
 end if;
 return new;
end;
$function$;

CREATE OR REPLACE FUNCTION public.settle_member_charge(p_reference text, p_gym_id uuid, p_member_id uuid, p_plan_id uuid, p_amount_kobo bigint, p_currency text, p_days integer, p_months integer, p_trainer_addon boolean, p_method text, p_commission jsonb, p_subscription_id uuid DEFAULT NULL::uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 SET search_path TO 'public', 'pg_temp'
AS $function$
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
  if trainer is null then
    -- A later automatic charge doesn't say what it pays for: it repeats the one
    -- before it. The mark on the membership can't tell, because it follows the
    -- latest purchase, and that may have been something else.
    select c.with_trainer into trainer
      from public.payment_coverage_allocations c
      join public.payments p on p.id = c.payment_id
     where c.gym_id = p_gym_id and c.member_id = p_member_id
       and p.plan_id = p_plan_id and c.amount_kobo = p_amount_kobo
     order by c.created_at desc limit 1;
    trainer := coalesce(trainer, sub.trainer_addon, false);
  end if;
  new_start := greatest(coalesce(sub.end_date,today-1)+1,today);
  if sub.id is not null then
    update public.member_subscriptions
       set end_date = private.coverage_end(new_start, term_days, term_months),
           status = case when status in ('paused', 'pause_requested') then status else 'active' end,
           plan_id = p_plan_id, trainer_addon = trainer, updated_at = now()
     where id = sub.id returning end_date into new_end;
  else
    new_end := private.coverage_end(today, term_days, term_months);
    insert into public.member_subscriptions (gym_id, member_id, plan_id, start_date, end_date, status, trainer_addon)
      values (p_gym_id, p_member_id, p_plan_id, today, new_end, 'active', trainer)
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
      'fulfilled_end_date', new_end, 'coverage_start',new_start,'duration_days', term_days, 'duration_months', term_months,
      'with_trainer', trainer),
    p_commission ->> 'platform_settlement', p_commission ->> 'platform_commission_basis',
    (p_commission ->> 'platform_commission_pct')::numeric,
    (p_commission ->> 'platform_commission_amount')::numeric
  ) returning id into payment_id;
  insert into public.payment_coverage_allocations(payment_id,gym_id,member_id,subscription_id,coverage_start,coverage_end,amount_kobo,with_trainer)
    values(payment_id,p_gym_id,p_member_id,sub.id,new_start,new_end,p_amount_kobo,trainer);
  for refund_event in select * from public.payment_refund_events where reference=p_reference and applied_at is null loop
    refund_result := public.apply_payment_refund(refund_event.event_key,p_reference,refund_event.event_name,
      refund_event.amount_kobo,refund_event.currency,refund_event.is_full_dispute);
  end loop;
  select end_date into new_end from public.member_subscriptions where id=sub.id;
  update public.member_payment_checkouts set fulfilled_at = now() where reference = p_reference;
  return jsonb_build_object('created', true, 'payment_id', payment_id, 'end_date', new_end, 'with_trainer', trainer,
    'refunded',exists(select 1 from public.payments where id=payment_id and payment_status='refunded'));
end;
$function$;

-- A new last argument makes this a second function rather than a new version of the
-- first, and a call without it would fit both. So the old one goes.
drop function public.record_staff_payment(uuid, uuid, uuid, text, bigint, text, uuid, boolean, text);

CREATE FUNCTION public.record_staff_payment(p_operation_id uuid, p_gym_id uuid, p_member_id uuid, p_receipt text, p_amount_kobo bigint, p_method text, p_plan_id uuid, p_extend boolean, p_reason text, p_trainer boolean DEFAULT false)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
declare
  previous public.staff_financial_operations%rowtype;
  plan public.membership_plans%rowtype;
  sub public.member_subscriptions%rowtype;
  old_sub jsonb;
  new_sub jsonb;
  payment_id uuid;
  start_day date;
  end_day date;
  today date := (now() at time zone 'Africa/Lagos')::date;
  amount bigint := p_amount_kobo;
  price bigint;
  trainer boolean := coalesce(p_trainer, false);
  receipt text := lower(trim(p_receipt));
begin
  if auth.uid() is null or not private.has_gym_role(p_gym_id,
    array['gym_owner','manager','front_desk','accountant']::public.user_role[]) then
    raise exception 'Verified gym staff required' using errcode='42501';
  end if;
  if p_operation_id is null or p_member_id is null or p_extend is null
    or p_method is null or p_method not in ('cash','card','bank_transfer','crypto')
    or receipt is null or length(receipt) not between 1 and 120
    or p_reason is null or length(trim(p_reason)) not between 3 and 500 then
    raise exception 'A receipt reference and payment reason are required' using errcode='22023';
  end if;
  perform pg_advisory_xact_lock(hashtextextended('staff-operation:'||p_operation_id::text,0));
  perform pg_advisory_xact_lock(hashtextextended('staff-receipt:'||p_gym_id::text||':'||receipt,0));
  select * into previous from public.staff_financial_operations
    where operation_id=p_operation_id or (gym_id=p_gym_id and receipt_number=receipt) for update;
  if found then
    if previous.gym_id is distinct from p_gym_id or previous.member_id is distinct from p_member_id
      or previous.plan_id is distinct from p_plan_id or previous.method is distinct from p_method
      or previous.extend_membership is distinct from p_extend
      or previous.with_trainer is distinct from trainer
      or previous.receipt_number is distinct from receipt
      or (amount is not null and previous.amount_kobo <> amount) then
      raise exception 'This receipt was already used for a different payment' using errcode='22023';
    end if;
    return jsonb_build_object('created',false,'payment_id',previous.payment_id,
      'end_date',previous.new_values->>'end_date','amount_kobo',previous.amount_kobo);
  end if;
  if not exists(select 1 from public.gym_member_links where gym_id=p_gym_id
    and user_id=p_member_id and (not p_extend or is_active is true)) then
    raise exception 'Member is not eligible in this gym' using errcode='42501';
  end if;
  if p_plan_id is not null then
    select * into plan from public.membership_plans where id=p_plan_id and gym_id=p_gym_id and is_active is true;
    if not found then raise exception 'Plan not available in this gym' using errcode='22023'; end if;
  end if;
  if trainer and (not p_extend or plan.trainer_addon_enabled is not true) then
    raise exception 'A private trainer can only be added to a plan that offers one' using errcode='22023';
  end if;
  perform set_config('gymflow.staff_receipt',receipt,true);
  perform set_config('gymflow.staff_reason',trim(p_reason),true);
  if p_extend then
    if plan.id is null then raise exception 'Choose a membership plan' using errcode='22023'; end if;
    price := round((plan.price + case when trainer
      then least(greatest(coalesce(plan.trainer_addon_price,0),0),10000000) else 0 end)*100)::bigint;
    amount := coalesce(amount,price);
    if amount <> price then
      raise exception 'Payment must match the chosen plan price; record partial payments without extending' using errcode='22023';
    end if;
    perform pg_advisory_xact_lock(hashtextextended('member-term:'||p_gym_id::text||':'||p_member_id::text,0));
    select * into sub from public.member_subscriptions where gym_id=p_gym_id and member_id=p_member_id
      and status in ('active','past_due','paused','pause_requested') order by end_date desc limit 1 for update;
    old_sub := case when sub.id is not null then to_jsonb(sub) else null end;
    start_day := greatest(coalesce(sub.end_date,today-1)+1,today);
    end_day := private.coverage_end(start_day,plan.duration_days,plan.duration_months);
    if sub.id is not null then
      update public.member_subscriptions set end_date=end_day,plan_id=plan.id,trainer_addon=trainer,
        status=case when status in ('paused','pause_requested') then status else 'active' end,
        updated_at=now() where id=sub.id returning to_jsonb(member_subscriptions.*) into new_sub;
    else
      insert into public.member_subscriptions(gym_id,member_id,plan_id,start_date,end_date,status,trainer_addon)
        values(p_gym_id,p_member_id,plan.id,today,end_day,'active',trainer) returning id,to_jsonb(member_subscriptions.*) into sub.id,new_sub;
    end if;
  end if;
  if amount is null or amount <= 0 then raise exception 'Invalid payment amount' using errcode='22023'; end if;
  insert into public.payments(gym_id,member_id,plan_id,amount,currency,status,payment_status,
    payment_method,paystack_reference,payment_date,platform_settlement,metadata)
  values(p_gym_id,p_member_id,p_plan_id,amount::numeric/100,'NGN','success','successful',p_method,
    'MANUAL-'||p_operation_id::text,now(),'offline',jsonb_build_object('operation_id',p_operation_id,
    'receipt',trim(p_receipt),'actor_id',auth.uid(),'reason',trim(p_reason),'subscription_id',sub.id,
    'fulfilled_end_date',end_day,'coverage_start',start_day,'fulfillment_version',1,'with_trainer',trainer)) returning id into payment_id;
  if p_extend then
    insert into public.payment_coverage_allocations(payment_id,gym_id,member_id,subscription_id,coverage_start,coverage_end,amount_kobo,with_trainer)
      values(payment_id,p_gym_id,p_member_id,sub.id,start_day,end_day,amount,trainer);
  end if;
  insert into public.staff_financial_operations(operation_id,gym_id,member_id,actor_id,receipt_number,
    amount_kobo,method,plan_id,extend_membership,with_trainer,reason,payment_id,old_values,new_values)
  values(p_operation_id,p_gym_id,p_member_id,auth.uid(),receipt,amount,p_method,p_plan_id,p_extend,trainer,trim(p_reason),
    payment_id,old_sub,coalesce(new_sub,'{}'::jsonb));
  insert into public.audit_logs(action,actor_id,gym_id,record_id,table_name,old_values,new_values)
    values('staff_payment_committed',auth.uid(),p_gym_id,payment_id,'payments',old_sub,
      jsonb_build_object('operation_id',p_operation_id,'receipt',receipt,'reason',trim(p_reason),
        'amount_kobo',amount,'membership',new_sub));
  return jsonb_build_object('created',true,'payment_id',payment_id,'end_date',end_day,'amount_kobo',amount);
end;
$function$;

revoke all on function public.record_staff_payment(uuid, uuid, uuid, text, bigint, text, uuid, boolean, text, boolean)
  from public, anon, service_role;
grant execute on function public.record_staff_payment(uuid, uuid, uuid, text, bigint, text, uuid, boolean, text, boolean)
  to authenticated;

-- Who has paid for a private trainer, for which days, and who trains them.
--
-- One row per member: the stretch of paid days that is running now, or else the next
-- one. Payments that follow each other without a gap count as one stretch. Of a
-- payment that was refunded, only the days already used are left. For one member, or
-- for the whole gym when p_member_id is null.
create function public.member_trainer_time(p_gym_id uuid, p_member_id uuid default null)
returns table (
  member_id uuid, starts_on date, ends_on date,
  trainer_id uuid, trainer_name text, matched_until date
)
language plpgsql
stable
security definer
set search_path = ''
as $$
#variable_conflict use_column
declare
  today date := (now() at time zone 'Africa/Lagos')::date;
begin
  if (auth.jwt() ->> 'role' = 'service_role'
      or p_member_id = auth.uid()
      or private.has_gym_role(p_gym_id,
        array['gym_owner', 'manager', 'front_desk', 'accountant']::public.user_role[])
     ) is not true then
    raise exception 'Trainer time is for the member and verified gym staff' using errcode = '42501';
  end if;

  return query
  with bought as (
    select c.member_id, c.coverage_start as first_day, c.coverage_end - c.revoked_days as last_day
      from public.payment_coverage_allocations c
     where c.gym_id = p_gym_id and c.with_trainer
       and (p_member_id is null or c.member_id = p_member_id)
       and c.coverage_end - c.revoked_days >= c.coverage_start
  ), linked as (
    select b.*, b.first_day <= 1 + max(b.last_day) over earlier as follows_on
      from bought b
    window earlier as (partition by b.member_id order by b.first_day, b.last_day
                       rows between unbounded preceding and 1 preceding)
  ), numbered as (
    select l.*, count(*) filter (where l.follows_on is not true)
             over (partition by l.member_id order by l.first_day, l.last_day) as stretch
      from linked l
  ), stretches as (
    select n.member_id, min(n.first_day) as first_day, max(n.last_day) as last_day
      from numbered n
     group by n.member_id, n.stretch
    having max(n.last_day) >= today
  ), nearest as (
    select distinct on (s.member_id) s.*
      from stretches s
     order by s.member_id, s.first_day
  )
  select n.member_id, n.first_day, n.last_day,
         matched.instructor_id, nullif(trim(coach.full_name), ''), matched.end_date
    from nearest n
    left join lateral (
      select m.instructor_id, m.end_date
        from public.instructor_subscriptions m
        -- A coach who left doesn't train anyone here.
        join public.gym_staff_links w on w.gym_id = m.gym_id and w.user_id = m.instructor_id
             and w.role = 'instructor' and w.is_active is true
       where m.gym_id = p_gym_id and m.member_id = n.member_id and m.status = 'active'
         and (m.end_date is null or m.end_date >= greatest(today, n.first_day))
       order by m.created_at desc
       limit 1
    ) matched on true
    left join public.profiles coach on coach.id = matched.instructor_id
   where p_member_id is not null
      or exists (select 1 from public.gym_member_links g
                  where g.gym_id = p_gym_id and g.user_id = n.member_id and g.is_active is true)
   order by n.first_day, n.last_day, n.member_id;
end;
$$;

revoke all on function public.member_trainer_time(uuid, uuid) from public, anon;
grant execute on function public.member_trainer_time(uuid, uuid) to authenticated, service_role;

-- Staff choose who trains a member for the days that are paid, or nobody (no
-- instructor given). One coach at a time, so the one before stops. In one step: a
-- failure half way used to be able to leave the member with two trainers or none.
create function public.match_member_trainer(p_gym_id uuid, p_member_id uuid, p_instructor_id uuid default null)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  today date := (now() at time zone 'Africa/Lagos')::date;
  first_day date;
  last_day date;
  matched uuid;
  is_new boolean := false;
begin
  if private.has_gym_role(p_gym_id,
       array['gym_owner', 'manager', 'front_desk', 'accountant']::public.user_role[]) is not true then
    raise exception 'Verified gym staff required' using errcode = '42501';
  end if;
  perform pg_advisory_xact_lock(hashtextextended('member-term:' || p_gym_id::text || ':' || p_member_id::text, 0));

  if p_instructor_id is not null then
    select greatest(today, t.starts_on), t.ends_on into first_day, last_day
      from public.member_trainer_time(p_gym_id, p_member_id) t;
    if last_day is null then
      raise exception 'This member has no private trainer time left' using errcode = '22023';
    end if;
    if not exists (
         select 1 from public.gym_staff_links w
          where w.gym_id = p_gym_id and w.user_id = p_instructor_id
            and w.role = 'instructor' and w.is_active is true) then
      raise exception 'That trainer is not an active instructor at this gym' using errcode = '22023';
    end if;

    -- Already theirs: only the last day can change, so the coach has one client, not two.
    update public.instructor_subscriptions m
       set end_date = last_day
     where m.id = (
             select l.id from public.instructor_subscriptions l
              where l.gym_id = p_gym_id and l.member_id = p_member_id and l.instructor_id = p_instructor_id
                and l.status = 'active' and (l.end_date is null or l.end_date >= first_day - 1)
              order by l.end_date desc nulls first, l.created_at desc
              limit 1)
    returning m.id into matched;
    if matched is null then
      -- From today, not from the day the member paid: this coach wasn't training them
      -- before. No money moves here, so the coach's balance (amount_paid) stays as it is.
      insert into public.instructor_subscriptions (gym_id, member_id, instructor_id, status, start_date, end_date, amount_paid)
      values (p_gym_id, p_member_id, p_instructor_id, 'active', first_day, last_day, 0)
      returning id into matched;
      is_new := true;
    end if;
  end if;

  update public.instructor_subscriptions m
     set status = 'cancelled'
   where m.gym_id = p_gym_id and m.member_id = p_member_id and m.status = 'active'
     and (m.end_date is null or m.end_date >= today)
     and m.id is distinct from matched;

  return jsonb_build_object('is_new', is_new, 'starts_on', first_day, 'ends_on', last_day);
end;
$$;

revoke all on function public.match_member_trainer(uuid, uuid, uuid) from public, anon, service_role;
grant execute on function public.match_member_trainer(uuid, uuid, uuid) to authenticated;

-- Paying for a trainer again keeps the one they have. Not if the coach left, nor
-- after more than 30 days away, nor across paid time without a trainer: then the gym
-- chooses again.
create function private.continue_trainer_match()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  update public.instructor_subscriptions m
     set end_date = new.coverage_end
   where m.id = (
           select l.id from public.instructor_subscriptions l
            where l.gym_id = new.gym_id and l.member_id = new.member_id and l.status = 'active'
            order by l.end_date desc nulls first, l.created_at desc
            limit 1)
     and m.end_date >= new.coverage_start - 31 and m.end_date < new.coverage_end
     and exists (
           select 1 from public.gym_staff_links w
            where w.gym_id = m.gym_id and w.user_id = m.instructor_id
              and w.role = 'instructor' and w.is_active is true)
     and not exists (
           select 1 from public.payment_coverage_allocations c
            where c.gym_id = new.gym_id and c.member_id = new.member_id
              and not c.with_trainer and c.revoked_at is null
              and c.coverage_start > m.end_date and c.coverage_start < new.coverage_start);
  return null;
end;
$$;

-- The match moves with the days it is for.
create function private.move_trainer_match()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  -- The same days, later (a freeze gives them back) or earlier (a refund before them
  -- closes the gap). Compared with how the rows were before the statement, so that
  -- two payments moved together can't be mistaken for each other.
  update public.instructor_subscriptions m
     set end_date = a.coverage_end
    from before b
    join after a on a.payment_id = b.payment_id
   where a.with_trainer and a.revoked_at is null and a.coverage_end <> b.coverage_end
     and m.gym_id = a.gym_id and m.member_id = a.member_id
     and m.status = 'active' and m.end_date = b.coverage_end;

  update public.instructor_subscriptions m
     set start_date = a.coverage_start
    from before b
    join after a on a.payment_id = b.payment_id
   where a.with_trainer and a.revoked_at is null and a.coverage_start <> b.coverage_start
     and m.gym_id = a.gym_id and m.member_id = a.member_id
     and m.status = 'active' and m.start_date = b.coverage_start
     and m.start_date > (now() at time zone 'Africa/Lagos')::date;

  -- Paid back: the trainer goes with the days that were given up. A match that has
  -- no day left is off. One that ends where another paid day does belongs to that.
  update public.instructor_subscriptions m
     set status = case when a.coverage_end - a.revoked_days < m.start_date then 'cancelled' else m.status end,
         end_date = case when a.coverage_end - a.revoked_days < m.start_date then m.end_date
                         else a.coverage_end - a.revoked_days end
    from before b
    join after a on a.payment_id = b.payment_id
   where a.with_trainer and a.revoked_at is not null and b.revoked_at is null
     and m.gym_id = a.gym_id and m.member_id = a.member_id
     and m.status = 'active' and m.end_date = a.coverage_end
     and not exists (
           select 1 from public.payment_coverage_allocations c
            where c.gym_id = a.gym_id and c.member_id = a.member_id
              and c.with_trainer and c.revoked_at is null and c.coverage_end = m.end_date);
  return null;
end;
$$;

revoke all on function private.continue_trainer_match() from public, anon, authenticated;
revoke all on function private.move_trainer_match() from public, anon, authenticated;

create trigger continue_trainer_match
  after insert on public.payment_coverage_allocations
  for each row when (new.with_trainer)
  execute function private.continue_trainer_match();

create trigger move_trainer_match
  after update on public.payment_coverage_allocations
  referencing old table as before new table as after
  for each statement
  execute function private.move_trainer_match();
