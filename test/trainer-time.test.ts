import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { asSuperuser, withSession } from './db';
import { IDS, seed } from './seed';

// A private trainer is paid for by one payment, for the days that payment covers.
// Every day below is counted from today in Lagos: 0 is today, 9 the last day of a
// ten-day plan bought today.

const COACH = 'a4444444-4444-4444-8444-444444444444';
const NEW_COACH = 'a5555555-5555-4555-8555-555555555555';
const DESK = 'a6666666-6666-4666-8666-666666666666';
const TODAY = `(now() at time zone 'Africa/Lagos')::date`;
const PLAN = 1_000_000;
const PLAN_AND_TRAINER = 1_500_000;

beforeEach(async () => {
  await seed();
  await asSuperuser(async (c) => {
    await c.query(`update public.membership_plans
      set duration_days=10, trainer_addon_enabled=true, trainer_addon_price=5000 where id=$1`, [IDS.planA]);
    for (const [id, name, role] of [
      [COACH, 'Emeka Obi', 'instructor'], [NEW_COACH, 'Sade Bello', 'instructor'], [DESK, 'Front Desk', 'front_desk'],
    ]) {
      await c.query('insert into auth.users(id,email) values($1,$2)', [id, `${id}@example.com`]);
      await c.query('update public.profiles set first_name=$2, last_name=$3 where id=$1', [id, ...name.split(' ')]);
      await c.query('insert into public.gym_staff_links(gym_id,user_id,role,is_active) values($1,$2,$3,true)', [IDS.gymA, id, role]);
    }
  });
  await membershipEnds(-1);
});

// Audit entries hold on to the person who acted, and seed() starts by removing people.
afterEach(() => asSuperuser((c) => c.query('delete from public.audit_logs where user_id=$1', [DESK])));

const membershipEnds = (day: number) => asSuperuser((c) => c.query(
  `update public.member_subscriptions set start_date=${TODAY}-60, end_date=${TODAY}+$2::int where member_id=$1`, [IDS.memberA, day]));

/** Pay online for ten days, with or without a trainer. */
async function pay(reference: string, withTrainer: boolean) {
  const amount = withTrainer ? PLAN_AND_TRAINER : PLAN;
  await asSuperuser((c) => c.query(
    `insert into public.member_payment_checkouts
       (reference,gym_id,member_id,plan_id,amount_kobo,duration_days,duration_months,trainer_addon,trainer_addon_price_kobo)
     values($1,$2,$3,$4,$5,10,0,$6,$7)`,
    [reference, IDS.gymA, IDS.memberA, IDS.planA, amount, withTrainer, withTrainer ? 500_000 : 0]));
  return settle(reference, amount, withTrainer);
}

const settle = (reference: string, amount: number, trainer: boolean | null, subscriptionId: string | null = null) =>
  withSession({ role: 'service_role', commit: true }, async (c) => (await c.query(
    `select public.settle_member_charge($1,$2,$3,$4,$5,'NGN',10,0,$6,'card','{}'::jsonb,$7) as r`,
    [reference, IDS.gymA, IDS.memberA, IDS.planA, amount, trainer, subscriptionId])).rows[0].r as Record<string, unknown>);

const refund = (reference: string, amount: number) => withSession({ role: 'service_role', commit: true }, async (c) => (await c.query(
  `select public.apply_payment_refund($1,$2,'refund.processed',$3,'NGN',false) as r`, [`refund:${reference}`, reference, amount])).rows[0].r);

/** Let time pass: everything recorded so far happened `days` earlier. */
const daysLater = (days: number) => asSuperuser(async (c) => {
  await c.query('update public.payment_coverage_allocations set coverage_start=coverage_start-$1::int, coverage_end=coverage_end-$1::int', [days]);
  await c.query('update public.member_subscriptions set start_date=start_date-$1::int, end_date=end_date-$1::int', [days]);
  await c.query(`update public.instructor_subscriptions set start_date=start_date-$1::int`, [days]);
});

const match = (coach: string, from: number, until: number | null) => asSuperuser((c) => c.query(
  `insert into public.instructor_subscriptions(gym_id,member_id,instructor_id,status,start_date,end_date)
   values($1,$2,$3,'active',${TODAY}+$4::int,${TODAY}+$5::int)`, [IDS.gymA, IDS.memberA, coach, from, until]));

const matches = () => asSuperuser(async (c) => (await c.query(
  `select status, start_date-${TODAY} as from, end_date-${TODAY} as until from public.instructor_subscriptions
    where member_id=$1 order by created_at`, [IDS.memberA])).rows);

type Who = Parameters<typeof withSession>[0];
const trainerTime = (who: Who = { role: 'service_role' }, memberId: string | null = IDS.memberA, gymId: string = IDS.gymA) =>
  withSession(who, async (c) => (await c.query(
    `select member_id, starts_on-${TODAY} as from, ends_on-${TODAY} as until, trainer_id as coach, trainer_name as name, matched_until-${TODAY} as matched
       from public.member_trainer_time($1,$2)`, [gymId, memberId])).rows);

const nobodyYet = { coach: null, name: null, matched: null };
const emeka = { coach: COACH, name: 'Emeka Obi' };

describe('what a payment bought', () => {
  it('renewing early without a trainer keeps the one already paid for', async () => {
    expect(await pay('first', true)).toMatchObject({ created: true, with_trainer: true });
    expect(await pay('second', false)).toMatchObject({ created: true, with_trainer: false });
    expect(await trainerTime()).toEqual([{ member_id: IDS.memberA, from: 0, until: 9, ...nobodyYet }]);
  });

  it('two payments with a trainer are one stretch', async () => {
    await pay('first', true);
    await pay('second', true);
    expect(await trainerTime()).toEqual([expect.objectContaining({ from: 0, until: 19 })]);
  });

  it('time without a trainer in between splits it, and the nearest part counts', async () => {
    await pay('first', true);
    await pay('second', false);
    await pay('third', true);
    expect(await trainerTime()).toEqual([expect.objectContaining({ from: 0, until: 9 })]);
    await daysLater(12);
    expect(await trainerTime()).toEqual([expect.objectContaining({ from: 8, until: 17 })]);
  });

  it('is over when the days are, and was never there without one', async () => {
    await pay('first', false);
    expect(await trainerTime()).toEqual([]);
    await pay('second', true);
    await daysLater(20);
    expect(await trainerTime()).toEqual([]);
  });

  it('is on the receipt, and cannot be changed afterwards', async () => {
    await pay('first', true);
    const row = await asSuperuser(async (c) => (await c.query(
      `select p.metadata->'with_trainer' as receipt, a.with_trainer from public.payments p
         join public.payment_coverage_allocations a on a.payment_id=p.id where p.paystack_reference='first'`)).rows[0]);
    expect(row).toEqual({ receipt: true, with_trainer: true });
    await expect(asSuperuser((c) => c.query('update public.payment_coverage_allocations set with_trainer=false')))
      .rejects.toMatchObject({ code: '42501' });
  });

  describe('a later automatic charge, which does not say what it is for', () => {
    const subscription = () => asSuperuser(async (c) =>
      (await c.query('select id from public.member_subscriptions where member_id=$1', [IDS.memberA])).rows[0].id as string);

    it('still pays for the trainer after a separate payment without one', async () => {
      await pay('mandate', true);
      await pay('one-off', false);
      expect(await settle('next-cycle', PLAN_AND_TRAINER, null, await subscription())).toMatchObject({ with_trainer: true });
    });

    it('does not start to include one because of a separate payment with one', async () => {
      await pay('mandate', false);
      await pay('one-off', true);
      expect(await settle('next-cycle', PLAN, null, await subscription())).toMatchObject({ with_trainer: false });
    });
  });
});

describe('a renewal taken at the desk', () => {
  const take = (n: number, over: { amount?: number | null; plan?: string; extend?: boolean; trainer?: boolean | null } = {}) =>
    withSession({ role: 'authenticated', uid: DESK, commit: true }, async (c) => (await c.query(
      `select public.record_staff_payment($1,$2,$3,$4,$5,'cash',$6,$7,'Paid at the desk',$8) as r`,
      [`d1111111-1111-4111-8111-${String(n).padStart(12, '0')}`, IDS.gymA, IDS.memberA, `receipt-${n}`,
        over.amount ?? null, over.plan ?? IDS.planA, over.extend ?? true, over.trainer ?? null])).rows[0].r as Record<string, unknown>);

  it('can include a trainer, for the price of both', async () => {
    expect(await take(1, { trainer: true })).toMatchObject({ created: true, amount_kobo: PLAN_AND_TRAINER });
    expect(await trainerTime()).toEqual([expect.objectContaining({ from: 0, until: 9 })]);
    await expect(take(2, { trainer: true, amount: PLAN })).rejects.toMatchObject({ code: '22023', message: /must match the chosen plan price/ });
    await expect(take(3, { amount: PLAN_AND_TRAINER })).rejects.toMatchObject({ code: '22023', message: /must match the chosen plan price/ });
  });

  it('without one does not give more time with the trainer', async () => {
    await pay('first', true);
    await match(COACH, 0, 9);
    expect(await take(1)).toMatchObject({ created: true, amount_kobo: PLAN });
    expect(await trainerTime()).toEqual([expect.objectContaining({ until: 9, matched: 9 })]);
    expect(await matches()).toEqual([{ status: 'active', from: 0, until: 9 }]);
  });

  it('only sells a trainer with a plan that has one, and only with the days', async () => {
    const refused = { code: '22023', message: 'A private trainer can only be added to a plan that offers one' };
    await expect(take(1, { trainer: true, extend: false, amount: PLAN_AND_TRAINER })).rejects.toMatchObject(refused);
    await asSuperuser((c) => c.query('update public.membership_plans set trainer_addon_enabled=false where id=$1', [IDS.planA]));
    await expect(take(2, { trainer: true })).rejects.toMatchObject(refused);
  });

  it('takes a repeat of the same receipt as the same payment only when the trainer is the same too', async () => {
    await take(1, { trainer: true });
    expect(await take(1, { trainer: true })).toMatchObject({ created: false });
    await expect(take(1)).rejects.toMatchObject({ message: 'This receipt was already used for a different payment' });
    expect(await trainerTime()).toEqual([expect.objectContaining({ until: 9 })]);
  });
});

describe('the match with a coach', () => {
  it('goes on when the member pays for a trainer again', async () => {
    await pay('first', true);
    await match(COACH, 0, 9);
    await pay('second', true);
    expect(await matches()).toEqual([{ status: 'active', from: 0, until: 19 }]);
    expect(await trainerTime()).toEqual([{ member_id: IDS.memberA, from: 0, until: 19, ...emeka, matched: 19 }]);
  });

  it('does not go on without one, nor past time without one', async () => {
    await pay('first', true);
    await match(COACH, 0, 9);
    await pay('second', false);
    await pay('third', true);
    expect(await matches()).toEqual([{ status: 'active', from: 0, until: 9 }]);
  });

  it.each([[30, 9], [31, null]])('after %i days away, the end is day %s', async (away, until) => {
    await match(COACH, -50, -1 - away);
    await membershipEnds(-1 - away);
    await pay('back', true);
    expect((await matches())[0].until).toBe(until ?? -1 - away);
    expect(await trainerTime()).toEqual([expect.objectContaining({ from: 0, until: 9, matched: until })]);
  });

  it('is not continued with a coach who left, who then trains nobody', async () => {
    await pay('first', true);
    await match(COACH, 0, 9);
    await asSuperuser((c) => c.query('update public.gym_staff_links set is_active=false where user_id=$1', [COACH]));
    await pay('second', true);
    expect(await matches()).toEqual([{ status: 'active', from: 0, until: 9 }]);
    expect(await trainerTime()).toEqual([expect.objectContaining({ until: 19, ...nobodyYet })]);
  });

  it('leaves a match without an end date alone', async () => {
    await match(COACH, -50, null);
    await pay('first', true);
    expect((await matches())[0].until).toBeNull();
    expect(await trainerTime()).toEqual([expect.objectContaining({ ...emeka, matched: null })]);
  });

  it('gets the frozen days back with the membership', async () => {
    await pay('first', true);
    await pay('second', true);
    await match(COACH, 0, 19);
    await asSuperuser((c) => c.query(`update public.member_subscriptions
      set status='paused', paused_at=now()-interval '4 days', pause_start=${TODAY}-4, pause_end=${TODAY}+20 where member_id=$1`, [IDS.memberA]));
    await daysLater(6);
    await withSession({ role: 'service_role', commit: true }, (c) => c.query(
      'select public.resume_member_freeze($1,(select id from public.member_subscriptions where member_id=$2))', [IDS.gymA, IDS.memberA]));
    // 19 - 6 days gone by + 4 days frozen.
    expect((await matches())[0]).toEqual({ status: 'active', from: -6, until: 17 });
    expect(await trainerTime()).toEqual([expect.objectContaining({ until: 17, matched: 17 })]);
  });

  describe('when a payment is refunded', () => {
    it('ends with the last day that was used', async () => {
      await pay('first', true);
      await match(COACH, 0, 9);
      await daysLater(4);
      await refund('first', PLAN_AND_TRAINER);
      expect(await matches()).toEqual([{ status: 'active', from: -4, until: -1 }]);
      expect(await trainerTime()).toEqual([]);
    });

    it('is off if not one day was used', async () => {
      await pay('first', true);
      await match(COACH, 0, 9);
      await refund('first', PLAN_AND_TRAINER);
      expect(await matches()).toEqual([{ status: 'cancelled', from: 0, until: 9 }]);
    });

    it('goes back to the end of the payment before', async () => {
      await pay('first', true);
      await pay('second', true);
      await match(COACH, 0, 19);
      await refund('second', PLAN_AND_TRAINER);
      expect(await matches()).toEqual([{ status: 'active', from: 0, until: 9 }]);
      expect(await trainerTime()).toEqual([expect.objectContaining({ until: 9, matched: 9 })]);
    });

    it('keeps the days of a later payment, which move into the gap', async () => {
      await pay('first', true);
      await pay('second', true);
      await match(COACH, 0, 19);
      // The second payment's days now end where the first one's did.
      await refund('first', PLAN_AND_TRAINER);
      expect(await matches()).toEqual([{ status: 'active', from: 0, until: 9 }]);
      expect(await trainerTime()).toEqual([expect.objectContaining({ from: 0, until: 9, matched: 9 })]);
    });

    it('starts sooner if the days before it were paid back', async () => {
      await pay('first', false);
      await pay('second', true);
      await match(COACH, 10, 19);
      await refund('first', PLAN);
      expect(await matches()).toEqual([{ status: 'active', from: 0, until: 9 }]);
    });

    it('is untouched by a refund of time without a trainer after it', async () => {
      await pay('first', true);
      await match(COACH, 0, 9);
      await pay('second', false);
      await refund('second', PLAN);
      expect(await matches()).toEqual([{ status: 'active', from: 0, until: 9 }]);
    });

    it('keeps the match when only part of the money goes back', async () => {
      await pay('first', true);
      await match(COACH, 0, 9);
      await refund('first', 100_000);
      expect(await matches()).toEqual([{ status: 'active', from: 0, until: 9 }]);
    });
  });
});

const signedIn = (uid: string, more: Partial<Who> = {}): Who => ({ role: 'authenticated', uid, ...more });

describe('choosing a trainer', () => {
  const choose = (coach: string | null, who: Who = signedIn(DESK)) => withSession({ ...who, commit: true }, async (c) => (await c.query(
    `select r->'is_new' as is_new, (r->>'starts_on')::date-${TODAY} as from, (r->>'ends_on')::date-${TODAY} as until
       from public.match_member_trainer($1,$2,$3) as r`, [IDS.gymA, IDS.memberA, coach])).rows[0]);
  const clients = () => asSuperuser(async (c) => (await c.query(
    `select instructor_id as coach, status, start_date-${TODAY} as from, end_date-${TODAY} as until
       from public.instructor_subscriptions where member_id=$1 order by created_at`, [IDS.memberA])).rows);

  it('is for the days that are paid, from today', async () => {
    await pay('first', true);
    await daysLater(3);
    expect(await choose(COACH)).toEqual({ is_new: true, from: 0, until: 6 });
    expect(await trainerTime()).toEqual([expect.objectContaining({ from: -3, until: 6, ...emeka, matched: 6 })]);
  });

  it('replaces the coach before, and keeps one client per coach when the same one is chosen again', async () => {
    await pay('first', true);
    await choose(COACH);
    await choose(NEW_COACH);
    expect(await choose(NEW_COACH)).toMatchObject({ is_new: false });
    expect(await clients()).toEqual([
      { coach: COACH, status: 'cancelled', from: 0, until: 9 },
      { coach: NEW_COACH, status: 'active', from: 0, until: 9 },
    ]);
  });

  it('starts with the paid time when that is still to come', async () => {
    await pay('first', false);
    await pay('second', true);
    expect(await choose(COACH)).toEqual({ is_new: true, from: 10, until: 19 });
  });

  it('corrects a match that had no end, and leaves past ones as they were', async () => {
    await match(NEW_COACH, -50, -20);
    await match(COACH, -10, null);
    await pay('first', true);
    expect(await choose(COACH)).toEqual({ is_new: false, from: 0, until: 9 });
    expect(await clients()).toEqual([
      { coach: NEW_COACH, status: 'active', from: -50, until: -20 },
      { coach: COACH, status: 'active', from: -10, until: 9 },
    ]);
  });

  it('can be undone, also after the time is over', async () => {
    await pay('first', true);
    await choose(COACH);
    await choose(null);
    expect(await clients()).toEqual([expect.objectContaining({ status: 'cancelled' })]);
    await match(COACH, -5, null);
    await daysLater(30);
    await choose(null);
    expect((await clients()).map((m) => m.status)).toEqual(['cancelled', 'cancelled']);
  });

  it('is refused without paid time, and for anyone who isn’t a coach here', async () => {
    await expect(choose(COACH)).rejects.toMatchObject({ code: '22023', message: 'This member has no private trainer time left' });
    await pay('first', true);
    const notACoach = { code: '22023', message: 'That trainer is not an active instructor at this gym' };
    await expect(choose(DESK)).rejects.toMatchObject(notACoach);
    await asSuperuser((c) => c.query('update public.gym_staff_links set is_active=false where user_id=$1', [COACH]));
    await expect(choose(COACH)).rejects.toMatchObject(notACoach);
    expect(await clients()).toEqual([]);
  });

  it('is only for the gym’s own verified staff', async () => {
    const others = [signedIn(COACH), signedIn(IDS.ownerB), signedIn(IDS.memberA, { verified: false }),
      signedIn(IDS.ownerA, { verified: false }), { role: 'anon' } as Who, { role: 'service_role' } as Who];
    await pay('first', true);
    for (const who of others) await expect(choose(COACH, who)).rejects.toMatchObject({ code: '42501' });
    expect(await clients()).toEqual([]);
    expect(await choose(COACH, signedIn(IDS.ownerA))).toMatchObject({ is_new: true });
    // Nor can they undo it: a coach doesn’t drop a client who has paid.
    for (const who of others) await expect(choose(null, who)).rejects.toMatchObject({ code: '42501' });
    expect(await clients()).toEqual([expect.objectContaining({ coach: COACH, status: 'active' })]);
  });
});

describe('who may look', () => {

  it('the member and the gym’s own verified staff', async () => {
    await pay('first', true);
    await match(COACH, 0, 9);
    for (const who of [signedIn(IDS.memberA, { verified: false }), signedIn(IDS.ownerA), signedIn(DESK)]) {
      expect(await trainerTime(who)).toEqual([expect.objectContaining({ until: 9, ...emeka })]);
    }
    expect(await trainerTime(signedIn(DESK), null)).toHaveLength(1);
  });

  it('nobody else', async () => {
    await pay('first', true);
    const refused = { code: '42501' };
    await expect(trainerTime(signedIn(IDS.memberB, { verified: false }))).rejects.toMatchObject(refused);
    await expect(trainerTime(signedIn(IDS.memberA, { verified: false }), null)).rejects.toMatchObject(refused);
    await expect(trainerTime(signedIn(IDS.ownerB))).rejects.toMatchObject(refused);
    await expect(trainerTime(signedIn(IDS.ownerA, { verified: false }))).rejects.toMatchObject(refused);
    await expect(trainerTime(signedIn(COACH))).rejects.toMatchObject(refused);
    await expect(trainerTime({ role: 'anon' })).rejects.toMatchObject(refused);
  });

  it('the gym’s list leaves out members who are suspended', async () => {
    await pay('first', true);
    await asSuperuser((c) => c.query('update public.gym_member_links set is_active=false where user_id=$1', [IDS.memberA]));
    expect(await trainerTime(signedIn(IDS.ownerA), null)).toEqual([]);
    expect(await trainerTime(signedIn(IDS.ownerA))).toHaveLength(1);
  });
});
