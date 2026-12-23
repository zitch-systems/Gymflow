-- Asking for a freeze no longer locks a member out, and a freeze runs from its
-- first day to its last.
--
-- A member who asked for a freeze was refused at the door from that moment,
-- while their gym's email said "Nothing changes on their account until you
-- approve or decline it". An approved freeze that starts next week locked them
-- out today, although their own email said check-in pauses "from" the day it
-- starts, and those days were never given back. On the day they were due back
-- the door stayed shut until the daily job had run at 09:00.
--
-- From here on:
--   * a request changes nothing until staff decide (status pause_requested, and
--     the door treats it like active);
--   * an approved freeze that starts later is a booking: the membership stays
--     active and carries pause_start and pause_end, with no paused_at;
--   * a scheduled job (/api/cron/freezes) starts booked freezes and ends finished
--     ones on the day itself.

-- ── The rules, once each ─────────────────────────────────────────────────────

-- May this member come in today? Asked by both door tables' policies and
-- triggers, which each had their own copy.
create or replace function private.membership_admits(p_gym_id uuid, p_member_id uuid)
returns boolean
language sql
stable
security invoker
set search_path = ''
as $$
  select exists (
    select 1 from public.member_subscriptions ms
     where ms.gym_id = p_gym_id and ms.member_id = p_member_id
       and ms.status in ('active', 'past_due', 'pause_requested')
       and (now() at time zone 'Africa/Lagos')::date between ms.start_date and ms.end_date
  );
$$;

revoke all on function private.membership_admits(uuid, uuid) from public, anon;
grant execute on function private.membership_admits(uuid, uuid) to authenticated, service_role;

-- What staff see for a membership. The same rule as membershipDisplayState in
-- lib/membership-display.ts.
create or replace function private.membership_state(p_status text, p_start date, p_end date, p_today date)
returns text
language sql
immutable
set search_path = ''
as $$
  select case
    when p_status = 'paused' then 'frozen'
    when p_status = 'pause_requested' and p_end >= p_today then 'freeze_pending'
    when p_status in ('active', 'past_due') and p_start > p_today then 'scheduled'
    when p_status in ('active', 'past_due') and p_start <= p_today and p_end >= p_today then 'active'
    else 'expired'
  end;
$$;

revoke all on function private.membership_state(text, date, date, date) from public, anon, authenticated;

-- ── The door ─────────────────────────────────────────────────────────────────

alter policy checkins_insert_self on public.check_ins with check (
  member_id = (select auth.uid())
  and check_in_method = 'self'
  and status = 'active'
  and checked_out_at is null
  and exists (
    select 1 from public.gym_member_links m
     where m.gym_id = check_ins.gym_id and m.user_id = (select auth.uid()) and m.is_active is true
  )
  and private.membership_admits(check_ins.gym_id, (select auth.uid()))
);

alter policy checkin_codes_insert_self on public.checkin_codes with check (
  member_id = (select auth.uid())
  and code ~ '^[0-9]{6}$'
  and used_at is null
  and expires_at >= created_at + interval '9 minutes'
  and expires_at <= created_at + interval '11 minutes'
  and exists (
    select 1 from public.gym_member_links m
     where m.gym_id = checkin_codes.gym_id and m.user_id = (select auth.uid()) and m.is_active is true
  )
  and (
    private.membership_admits(checkin_codes.gym_id, (select auth.uid()))
    or exists (
      select 1 from public.check_ins ci
       where ci.gym_id = checkin_codes.gym_id and ci.member_id = (select auth.uid())
         and ci.status = 'active' and ci.checked_out_at is null
    )
  )
);

create or replace function public.validate_check_in_write()
returns trigger
language plpgsql
security definer
set search_path = public, private, pg_temp
as $$
declare
  caller uuid := (select auth.uid());
  caller_is_staff boolean;
begin
  if caller is null then return new; end if;
  select private.privileged_session_verified() and exists (
    select 1 from public.gym_staff_links s
    where s.gym_id = new.gym_id and s.user_id = caller and s.is_active is true
  ) into caller_is_staff;

  if caller = new.member_id and not caller_is_staff then
    if tg_op = 'INSERT' then
      if not exists (
        select 1 from public.gym_member_links m
        where m.gym_id = new.gym_id and m.user_id = caller and m.is_active is true
      ) then
        raise exception 'Active gym membership is required for check-in' using errcode = '42501';
      end if;
      if not private.membership_admits(new.gym_id, caller) then
        raise exception 'Active subscription is required for check-in' using errcode = '42501';
      end if;
      if new.check_in_method is distinct from 'self'
         or new.status is distinct from 'active'
         or new.checked_out_at is not null
         or new.checked_in_at < now() - interval '5 minutes'
         or new.checked_in_at > now() + interval '5 minutes' then
        raise exception 'Invalid self check-in state' using errcode = '42501';
      end if;
    else
      if new.id is distinct from old.id
         or new.gym_id is distinct from old.gym_id
         or new.member_id is distinct from old.member_id
         or new.checked_in_at is distinct from old.checked_in_at
         or new.created_at is distinct from old.created_at
         or new.device_info is distinct from old.device_info
         or new.check_in_method is distinct from old.check_in_method
         or new.notes is distinct from old.notes
         or old.checked_out_at is not null
         or old.status is distinct from 'active'
         or new.status is distinct from 'completed'
         or new.checked_out_at is null
         or new.checked_out_at < old.checked_in_at
         or new.checked_out_at < now() - interval '5 minutes'
         or new.checked_out_at > now() + interval '5 minutes' then
        raise exception 'Members may only close their own open visit' using errcode = '42501';
      end if;
    end if;
  end if;
  return new;
end;
$$;

create or replace function public.validate_checkin_code_write()
returns trigger
language plpgsql
security definer
set search_path = public, private, pg_temp
as $$
declare
  caller uuid := (select auth.uid());
  caller_is_staff boolean;
begin
  if caller is null then return new; end if;
  select private.privileged_session_verified() and exists (
    select 1 from public.gym_staff_links s
    where s.gym_id = new.gym_id and s.user_id = caller and s.is_active is true
  ) into caller_is_staff;

  if caller = new.member_id and not caller_is_staff then
    if tg_op = 'INSERT' then
      if new.code !~ '^[0-9]{6}$'
         or new.used_at is not null
         or new.created_at < now() - interval '5 minutes'
         or new.created_at > now() + interval '1 minute'
         or new.expires_at < new.created_at + interval '9 minutes'
         or new.expires_at > new.created_at + interval '11 minutes'
         or not exists (
           select 1 from public.gym_member_links m
           where m.gym_id = new.gym_id and m.user_id = caller and m.is_active is true
         )
         or (
           not private.membership_admits(new.gym_id, caller)
           and not exists (
             select 1 from public.check_ins ci
             where ci.gym_id = new.gym_id and ci.member_id = caller
               and ci.status = 'active' and ci.checked_out_at is null
           )
         ) then
        raise exception 'Invalid member check-in code' using errcode = '42501';
      end if;
    else
      if new.id is distinct from old.id
         or new.gym_id is distinct from old.gym_id
         or new.member_id is distinct from old.member_id
         or new.code is distinct from old.code
         or new.created_at is distinct from old.created_at
         or new.expires_at is distinct from old.expires_at
         or old.used_at is not null
         or new.used_at is null
         or new.used_at < now() - interval '5 minutes'
         or new.used_at > now() + interval '1 minute' then
        raise exception 'Members may only invalidate their own unused code' using errcode = '42501';
      end if;
    end if;
  elsif not caller_is_staff then
    raise exception 'Not authorized to change this check-in code' using errcode = '42501';
  end if;
  return new;
end;
$$;

create or replace function public.validate_checkin_entitlement_window()
returns trigger
language plpgsql
set search_path = public, pg_temp
as $$
begin
  if not exists (select 1 from public.gym_member_links
                 where gym_id = new.gym_id and user_id = new.member_id and is_active is true)
     or not private.membership_admits(new.gym_id, new.member_id)
     or not exists (select 1 from public.gyms where id = new.gym_id and status in ('active', 'trial')) then
    raise exception 'Current paid membership is required for check-in' using errcode = '42501';
  end if;
  return new;
end;
$$;

create or replace function public.validate_code_entitlement_window()
returns trigger
language plpgsql
set search_path = public, pg_temp
as $$
begin
  -- An existing open visit permits a code for checkout, including after
  -- midnight. No entitlement is invented for a new entry.
  if exists (select 1 from public.check_ins where gym_id = new.gym_id and member_id = new.member_id
             and status = 'active' and checked_out_at is null) then return new; end if;
  if not exists (select 1 from public.gym_member_links
                 where gym_id = new.gym_id and user_id = new.member_id and is_active is true)
     or not private.membership_admits(new.gym_id, new.member_id) then
    raise exception 'Current paid membership is required for entry code' using errcode = '42501';
  end if;
  return new;
end;
$$;

-- ── What staff and the operator see ──────────────────────────────────────────

create or replace function public.gym_reporting_summary(p_gym_id uuid)
returns jsonb
language plpgsql
stable
security definer
set search_path = public, private, pg_temp
as $$
begin
  if (select auth.uid()) is null or not private.is_gym_admin_staff(p_gym_id) then
    raise exception 'gym reporting is restricted to verified gym staff'
      using errcode = 'insufficient_privilege';
  end if;
  return (
  with params as (
    select (now() at time zone 'Africa/Lagos')::date as today
  ),
  active_links as (
    select coalesce(l.member_id, l.user_id) as member_id, l.joined_at
    from public.gym_member_links l
    where l.gym_id = p_gym_id and l.is_active is true
  ),
  current_members as (
    select
      l.member_id,
      l.joined_at,
      s.plan_id,
      s.status,
      s.start_date,
      s.end_date,
      private.membership_state(s.status, s.start_date, s.end_date, x.today) as display_state
    from active_links l
    cross join params x
    left join lateral (
      select ms.*
      from public.member_subscriptions ms
      where ms.gym_id = p_gym_id and ms.member_id = l.member_id
      order by
        (ms.status in ('active', 'past_due', 'paused', 'pause_requested')) desc,
        ms.end_date desc,
        ms.start_date desc,
        ms.updated_at desc nulls last,
        ms.id desc
      limit 1
    ) s on true
  ),
  member_counts as (
    select
      count(*) as roster,
      -- Someone waiting to hear about a freeze is still a member who trains.
      count(*) filter (where display_state in ('active', 'freeze_pending')) as active_access,
      count(*) filter (where display_state = 'active' and end_date < x.today + 7) as expiring,
      count(*) filter (where display_state = 'expired') as lapsed,
      count(*) filter (where display_state = 'scheduled') as scheduled,
      count(*) filter (where display_state = 'frozen') as frozen,
      count(*) filter (where display_state = 'freeze_pending') as freeze_pending,
      count(*) filter (where joined_at >= (x.today - 29)::timestamp at time zone 'Africa/Lagos') as fresh,
      count(*) filter (
        where display_state = 'expired'
          and end_date between x.today - 29 and x.today
      ) as churned_30d
    from current_members cross join params x
    group by x.today
  ),
  payment_daily as (
    select (p.payment_date at time zone 'Africa/Lagos')::date as day,
           coalesce(sum(greatest(p.amount - coalesce(p.refunded_amount, 0), 0)), 0) as total
    from public.payments p cross join params x
    where p.gym_id = p_gym_id
      and p.payment_status = 'successful'
      and p.payment_date >= ((x.today - 41)::timestamp at time zone 'Africa/Lagos')
    group by 1
  ),
  revenue_days as (
    select d::date as day, coalesce(p.total, 0) as total
    from params x
    cross join lateral generate_series(x.today - 41, x.today, interval '1 day') d
    left join payment_daily p on p.day = d::date
  ),
  checkin_daily as (
    select (c.checked_in_at at time zone 'Africa/Lagos')::date as day,
           count(*) as total
    from public.check_ins c cross join params x
    where c.gym_id = p_gym_id
      and c.checked_in_at >= ((x.today - 6)::timestamp at time zone 'Africa/Lagos')
    group by 1
  ),
  checkin_days as (
    select d::date as day, coalesce(c.total, 0) as total
    from params x
    cross join lateral generate_series(x.today - 6, x.today, interval '1 day') d
    left join checkin_daily c on c.day = d::date
  ),
  plan_mix as (
    select cm.plan_id, coalesce(mp.name, 'Other') as name, count(*) as total
    from current_members cm
    left join public.membership_plans mp on mp.id = cm.plan_id and mp.gym_id = p_gym_id
    where cm.display_state in ('active', 'freeze_pending')
    group by cm.plan_id, mp.name
  )
  select jsonb_build_object(
    'roster', coalesce((select roster from member_counts), 0),
    'activeAccess', coalesce((select active_access from member_counts), 0),
    'expiring', coalesce((select expiring from member_counts), 0),
    'lapsed', coalesce((select lapsed from member_counts), 0),
    'scheduled', coalesce((select scheduled from member_counts), 0),
    'frozen', coalesce((select frozen from member_counts), 0),
    'freezePending', coalesce((select freeze_pending from member_counts), 0),
    'fresh', coalesce((select fresh from member_counts), 0),
    'churned30d', coalesce((select churned_30d from member_counts), 0),
    'revenue30d', coalesce((select sum(total) from revenue_days where day >= (select today - 29 from params)), 0),
    'revenueDaily', coalesce((select jsonb_agg(jsonb_build_object('day', day, 'total', total) order by day) from revenue_days), '[]'::jsonb),
    'checkinsToday', coalesce((select total from checkin_days where day = (select today from params)), 0),
    'checkins7d', coalesce((select sum(total) from checkin_days), 0),
    'checkinDaily', coalesce((select jsonb_agg(jsonb_build_object('day', day, 'total', total) order by day) from checkin_days), '[]'::jsonb),
    'planMix', coalesce((select jsonb_agg(jsonb_build_object('planId', plan_id, 'name', name, 'total', total) order by total desc, name) from plan_mix), '[]'::jsonb)
  )
  );
end;
$$;

create or replace function public.gym_member_roster(p_gym_id uuid, p_search text default null, p_filter text default 'all', p_offset integer default 0, p_limit integer default 50)
returns jsonb
language plpgsql
stable
security definer
set search_path = public, private, pg_temp
as $$
begin
  if (select auth.uid()) is null or not private.is_gym_admin_staff(p_gym_id) then
    raise exception 'gym roster reporting is restricted to verified gym staff'
      using errcode = 'insufficient_privilege';
  end if;
  return (
  with params as (
    select
      (now() at time zone 'Africa/Lagos')::date as today,
      lower(left(trim(coalesce(p_search, '')), 120)) as needle,
      case when p_filter = any (array['all', 'active', 'expiring', 'expired', 'scheduled', 'frozen', 'freeze'])
        then p_filter else 'all' end as filter,
      greatest(coalesce(p_offset, 0), 0) as row_offset,
      least(greatest(coalesce(p_limit, 50), 1), 100) as row_limit
  ),
  roster as (
    select
      coalesce(l.member_id, l.user_id) as member_id,
      l.joined_at,
      p.full_name,
      p.first_name,
      p.last_name,
      p.email,
      s.id as subscription_id,
      s.plan_id,
      s.status as subscription_status,
      s.start_date,
      s.end_date,
      mp.name as plan_name,
      mp.price as plan_price,
      private.membership_state(s.status, s.start_date, s.end_date, x.today) as display_state,
      x.today
    from public.gym_member_links l
    cross join params x
    join public.profiles p on p.id = coalesce(l.member_id, l.user_id)
    left join lateral (
      select ms.*
      from public.member_subscriptions ms
      where ms.gym_id = p_gym_id
        and ms.member_id = coalesce(l.member_id, l.user_id)
      order by
        (ms.status in ('active', 'past_due', 'paused', 'pause_requested')) desc,
        ms.end_date desc,
        ms.start_date desc,
        ms.updated_at desc nulls last,
        ms.id desc
      limit 1
    ) s on true
    left join public.membership_plans mp on mp.id = s.plan_id and mp.gym_id = p_gym_id
    where l.gym_id = p_gym_id
      and l.is_active is true
      and (
        x.needle = ''
        or strpos(lower(coalesce(p.full_name, '')), x.needle) > 0
        or strpos(lower(concat_ws(' ', p.first_name, p.last_name)), x.needle) > 0
        or strpos(lower(coalesce(p.email, '')), x.needle) > 0
      )
  ),
  filtered as (
    select r.*
    from roster r cross join params x
    where x.filter = 'all'
       or (x.filter = 'active' and r.display_state = 'active' and r.end_date >= r.today + 7)
       or (x.filter = 'expiring' and r.display_state = 'active' and r.end_date < r.today + 7)
       or (x.filter = 'expired' and r.display_state = 'expired')
       or (x.filter = 'scheduled' and r.display_state = 'scheduled')
       or (x.filter = 'frozen' and r.display_state = 'frozen')
       or (x.filter = 'freeze' and r.display_state = 'freeze_pending')
  ),
  page as (
    select f.*
    from filtered f
    order by f.joined_at desc nulls last, f.member_id
    offset (select row_offset from params)
    limit (select row_limit from params)
  )
  select jsonb_build_object(
    'total', (select count(*) from filtered),
    'rows', coalesce((
      select jsonb_agg(jsonb_build_object(
        'memberId', p.member_id,
        'joinedAt', p.joined_at,
        'fullName', p.full_name,
        'firstName', p.first_name,
        'lastName', p.last_name,
        'email', p.email,
        'subscriptionId', p.subscription_id,
        'planId', p.plan_id,
        'subscriptionStatus', p.subscription_status,
        'startDate', p.start_date,
        'endDate', p.end_date,
        'planName', p.plan_name,
        'planPrice', p.plan_price,
        'displayState', p.display_state
      ) order by p.joined_at desc nulls last, p.member_id)
      from page p
    ), '[]'::jsonb)
  )
  );
end;
$$;

create or replace function public.platform_gym_summary()
returns jsonb
language plpgsql
stable
security definer
set search_path = public, private, pg_temp
as $$
begin
  if (select auth.uid()) is null or not private.is_platform_admin() then
    raise exception 'platform reporting is restricted to verified platform admins'
      using errcode = 'insufficient_privilege';
  end if;
  return (
  with params as (
    select (now() at time zone 'Africa/Lagos')::date as today
  ),
  visible_gyms as (
    select g.id, coalesce(g.subscription_status, 'trial') as subscription_status,
           g.subscription_plan, g.subscription_billing_cycle
    from public.gyms g
  ),
  active_links as (
    select l.gym_id, coalesce(l.member_id, l.user_id) as member_id
    from public.gym_member_links l
    join visible_gyms g on g.id = l.gym_id
    where l.is_active is true
  ),
  entitled as (
    select l.gym_id, l.member_id
    from active_links l cross join params x
    join lateral (
      select ms.status, ms.start_date, ms.end_date
      from public.member_subscriptions ms
      where ms.gym_id = l.gym_id and ms.member_id = l.member_id
      order by
        (ms.status in ('active', 'past_due', 'paused', 'pause_requested')) desc,
        ms.end_date desc,
        ms.start_date desc,
        ms.updated_at desc nulls last,
        ms.id desc
      limit 1
    ) s on true
    where s.status in ('active', 'past_due', 'pause_requested')
      and s.start_date <= x.today
      and s.end_date >= x.today
  ),
  plan_mix as (
    select subscription_plan, subscription_billing_cycle, count(*) as total
    from visible_gyms
    where subscription_status = 'active'
    group by subscription_plan, subscription_billing_cycle
  )
  select jsonb_build_object(
    'gyms', (select count(*) from visible_gyms),
    'activeGyms', (select count(*) from visible_gyms where subscription_status = 'active'),
    'trialGyms', (select count(*) from visible_gyms where subscription_status = 'trial'),
    'pastDueGyms', (select count(*) from visible_gyms where subscription_status = 'past_due'),
    'members', (select count(*) from active_links),
    'activeSubscriptions', (select count(*) from entitled),
    'activePlanMix', coalesce((select jsonb_agg(jsonb_build_object(
      'tier', subscription_plan,
      'cycle', subscription_billing_cycle,
      'total', total
    ) order by subscription_plan, subscription_billing_cycle) from plan_mix), '[]'::jsonb)
  )
  );
end;
$$;

-- ── Starting booked freezes ──────────────────────────────────────────────────

-- Declining a request used to leave its dates on the row, where they would now
-- read as a booking.
update public.member_subscriptions
   set pause_start = null, pause_end = null, pause_reason = null
 where status in ('active', 'past_due')
   and (pause_start is not null or pause_end is not null);

-- Starts every freeze whose first day has come and returns how many. paused_at
-- is the start of that day, not of this run, so a late run costs the member no
-- days when resume_member_freeze() gives them back.
create or replace function public.start_due_member_freezes()
returns integer
language plpgsql
security definer
set search_path = ''
as $$
declare
  today date := (now() at time zone 'Africa/Lagos')::date;
  started integer;
begin
  -- Nothing left to freeze: the dates went by, or the membership ended first.
  update public.member_subscriptions s
     set status = case when s.status = 'pause_requested' then 'active' else s.status end,
         pause_start = null, pause_end = null, pause_reason = null
   where (s.status in ('active', 'past_due') and s.pause_start <= today
          and (s.pause_end is null or s.pause_end <= today or s.end_date < s.pause_start))
      or (s.status = 'pause_requested' and s.end_date < today);

  with begun as (
    update public.member_subscriptions s
       set status = 'paused',
           paused_at = s.pause_start::timestamp at time zone 'Africa/Lagos'
     where s.status in ('active', 'past_due') and s.pause_start <= today
    returning s.id, s.gym_id, s.member_id, s.pause_start, s.pause_end
  ), noted as (
    insert into public.audit_logs (action, gym_id, record_id, table_name, new_values)
    select 'membership_freeze_started', b.gym_id, b.id, 'member_subscriptions',
           jsonb_build_object('member_id', b.member_id, 'pause_start', b.pause_start, 'pause_end', b.pause_end)
      from begun b
  )
  select count(*) into started from begun;

  return started;
end;
$$;

revoke all on function public.start_due_member_freezes() from public, anon, authenticated;
grant execute on function public.start_due_member_freezes() to service_role;
