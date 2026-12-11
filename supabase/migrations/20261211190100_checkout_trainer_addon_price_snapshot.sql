-- Snapshot the private-trainer add-on price agreed at checkout.
--
-- A member_payment_checkouts row already pins the total the member agreed to
-- (amount_kobo) and whether it included the trainer (trainer_addon). It did not
-- pin what the trainer part cost, and the mandate's first-cycle event that has
-- no charge reference (subscription.create) re-priced the add-on against the
-- plan's CURRENT trainer_addon_price. A staff price rise between checkout and
-- that event stripped the trainer from a member who had paid for it.
--
-- trainer_addon_price_kobo is the add-on price (kobo) the checkout was sold at:
-- 0 when the checkout has no trainer. The application writes it when it prices
-- the checkout. A writer that leaves it out (the reserve_member_auto_renewal
-- RPC) gets the plan's add-on price at insert time, which is the same row the
-- server priced the checkout from moments earlier. The snapshot never exceeds
-- the agreed total.
--
-- Backfill: a trainer checkout's add-on price is the agreed total minus the
-- plan's base price when that lies within the total (base prices change far
-- less often than add-on prices), otherwise the plan's current add-on price,
-- capped at the total. Non-trainer checkouts are 0. Fulfilled checkouts are
-- backfilled too so the column is never null.

alter table public.member_payment_checkouts add column trainer_addon_price_kobo bigint;

update public.member_payment_checkouts c
   set trainer_addon_price_kobo = case
     when not c.trainer_addon then 0
     when coalesce(p.price, 0) > 0
          and c.amount_kobo - round(p.price * 100)::bigint between 0 and c.amount_kobo
       then c.amount_kobo - round(p.price * 100)::bigint
     else least(c.amount_kobo,
                round(least(greatest(coalesce(p.trainer_addon_price, 0), 0), 10000000) * 100)::bigint)
   end
  from public.membership_plans p
 where p.id = c.plan_id;

create or replace function private.snapshot_checkout_trainer_price()
returns trigger language plpgsql security definer set search_path = public, pg_temp as $$
declare
  plan public.membership_plans%rowtype;
begin
  if new.trainer_addon_price_kobo is null then
    if new.trainer_addon then
      select * into plan from public.membership_plans where id = new.plan_id and gym_id = new.gym_id;
      new.trainer_addon_price_kobo := least(new.amount_kobo,
        round(case when coalesce(plan.trainer_addon_enabled, false)
                   then least(greatest(coalesce(plan.trainer_addon_price, 0), 0), 10000000) else 0 end * 100)::bigint);
    else
      new.trainer_addon_price_kobo := 0;
    end if;
  end if;
  return new;
end;
$$;
revoke all on function private.snapshot_checkout_trainer_price() from public, anon, authenticated;
create trigger snapshot_checkout_trainer_price before insert on public.member_payment_checkouts
  for each row execute function private.snapshot_checkout_trainer_price();

-- The agreed price is part of what the member bought: it does not move.
create or replace function private.freeze_checkout_trainer_price()
returns trigger language plpgsql security definer set search_path = public, pg_temp as $$
begin
  if new.trainer_addon_price_kobo is distinct from old.trainer_addon_price_kobo
     or new.trainer_addon is distinct from old.trainer_addon
     or new.amount_kobo is distinct from old.amount_kobo then
    raise exception 'Checkout price snapshot is immutable' using errcode = '22023';
  end if;
  return new;
end;
$$;
revoke all on function private.freeze_checkout_trainer_price() from public, anon, authenticated;
create trigger freeze_checkout_trainer_price before update on public.member_payment_checkouts
  for each row execute function private.freeze_checkout_trainer_price();

alter table public.member_payment_checkouts alter column trainer_addon_price_kobo set not null;
alter table public.member_payment_checkouts add constraint member_payment_checkouts_trainer_price_check
  check (trainer_addon_price_kobo between 0 and amount_kobo
         and (trainer_addon or trainer_addon_price_kobo = 0));
