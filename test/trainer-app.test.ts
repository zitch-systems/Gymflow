import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { EmailContent } from '@/lib/email/layout';
import { asSuperuser, withSession } from './db';
import { emailText } from './email-text';
import { pgSupabase } from './pg-supabase';
import { IDS, seed } from './seed';

// A private trainer is sold without naming a person, and the gym chooses one
// afterwards. The front desk could do neither: their forms had no trainer to sell,
// and they were told the gym had no instructors. Nobody was told anything either:
// not the gym that one was paid for, not the member who their trainer is, and not
// the coach that they have a client.
//
// Runs against the real database, with the front desk's own permissions.

const DESK = 'a6666666-6666-4666-8666-666666666666';
const COACH = 'a4444444-4444-4444-8444-444444444444';
const NEW_COACH = 'a5555555-5555-4555-8555-555555555555';

type Mail = { to: unknown; template: string; idempotencyKey?: string } & EmailContent;
const deps = vi.hoisted(() => ({
  desk: null as unknown, admin: null as unknown, member: null as unknown, gym: {},
  mail: [] as Mail[], later: [] as Promise<unknown>[], audit: [] as unknown[],
}));
const send = vi.hoisted(() => async (mail: unknown) => { deps.mail.push(mail as Mail); return { ok: true }; });
vi.mock('next/cache', () => ({ revalidatePath: () => {} }));
vi.mock('@/lib/auth/dal', () => ({
  ADMIN_ROLES: [], requireStaff: async () => ({ user: { id: DESK }, gym: { id: IDS.gymA, name: 'Gym A', slug: 'gym-a', ...deps.gym }, role: 'front_desk' }),
}));
vi.mock('@/lib/supabase/server', () => ({ createClient: async () => deps.desk }));
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => deps.admin }));
vi.mock('@/lib/api-app', async (original) => ({
  ...await original<typeof import('@/lib/api-app')>(),
  requireApiMember: async () => ({ ok: true, ctx: { user: { id: IDS.memberA }, gym: { id: IDS.gymA, name: 'Gym A' }, link: {}, supabase: deps.member } }),
}));
vi.mock('@/lib/finish-later', () => ({ finishLater: (work: Promise<unknown>) => { deps.later.push(work); } }));
vi.mock('@/lib/audit', () => ({ logAudit: (entry: unknown) => { deps.audit.push(entry); } }));
vi.mock('@/lib/email/send', async (original) => ({
  ...await original<typeof import('@/lib/email/send')>(), sendGymEmail: send, sendPlatformEmail: send,
}));

import { GET as accounts } from '@/app/(admin)/admin/wallet/export/route';
import { GET as home } from '@/app/api/app/me/route';
import { GET as wallet } from '@/app/api/app/wallet/route';
import { GET as receipt } from '@/app/api/app/wallet/[id]/route';
import { assignTrainer, recordPayment, renewMembership } from '@/lib/actions/admin-member';
import { fmtDate, watDateISO } from '@/lib/format';
import { handleMemberSubEvent } from '@/lib/member-sub-fulfill';
import { fulfillCharge } from '@/lib/paystack-fulfill';
import { paymentBought, periodText } from '@/lib/payment-display';
import { soldAs } from '@/lib/plan-addon';
import { askForTrainer, gymTrainers, trainerLine, trainerTimeExtra, waitingForTrainer } from '@/lib/trainer-time';

/** As the front desk, with the server's own access where the code uses that. */
const atTheDesk = <T>(act: () => Promise<T>, fail?: Parameters<typeof pgSupabase>[1]) =>
  withSession({ role: 'service_role', commit: true }, (server) =>
    withSession({ role: 'authenticated', uid: DESK, commit: true }, async (desk) => {
      deps.admin = pgSupabase(server, fail);
      deps.desk = pgSupabase(desk);
      const result = await act();
      await Promise.all(deps.later.splice(0));
      return result;
    }));

/** As the server, when Paystack reports a payment. */
const paidOnline = <T>(act: () => Promise<T>) => withSession({ role: 'service_role', commit: true }, async (server) => {
  deps.admin = pgSupabase(server);
  const result = await act();
  await Promise.all(deps.later.splice(0));
  return result;
});
/** On the member's own phone. */
const onTheirPhone = (get: () => Promise<Response>) => withSession({ role: 'authenticated', uid: IDS.memberA }, async (c) => {
  deps.member = pgSupabase(c);
  return (await get()).json();
});

const INIT = { ok: false, error: null };
const form = (fields: Record<string, string>) => {
  const f = new FormData();
  for (const [k, v] of Object.entries({ memberId: IDS.memberA, ...fields })) f.set(k, v);
  return f;
};
let receipts = 0;
const money = (more: Record<string, string> = {}) => {
  const n = String(++receipts).padStart(12, '0');
  return form({ operationId: `d1111111-1111-4111-8111-${n}`, receiptReference: `R-${n}`, reason: 'Cash at the desk', method: 'cash', planId: IDS.planA, ...more });
};
const renew = (more?: Record<string, string>) => atTheDesk(() => renewMembership(INIT, money(more)));
const choose = (coach: string) => atTheDesk(() => assignTrainer(INIT, form({ instructorId: coach })));
const paid = () => asSuperuser(async (c) => (await c.query(
  `select amount::int, metadata->'with_trainer' as trainer from public.payments
    where member_id=$1 and platform_settlement='offline' order by created_at`, [IDS.memberA])).rows);
const matches = () => asSuperuser(async (c) => (await c.query(
  `select instructor_id as coach, status from public.instructor_subscriptions where member_id=$1 order by created_at`, [IDS.memberA])).rows);
const notices = () => asSuperuser(async (c) => (await c.query(
  `select title, body from public.notifications where user_id=$1 and title='Your private trainer'`, [IDS.memberA])).rows);

/** Which payment each notice in the inbox opens the receipt of. */
const receiptLinks = () => asSuperuser(async (c) => (await c.query(
  `select n.title, p.paystack_reference as opens from public.notifications n left join public.payments p on p.id::text=n.metadata->>'payment_id'
    where n.user_id=$1 and n.type='payment' order by n.created_at`, [IDS.memberA])).rows);

const day = (n: number) => fmtDate(watDateISO(new Date(Date.now() + n * 86_400_000)));

beforeEach(async () => {
  vi.stubEnv('RESEND_API_KEY', 'test-only');
  vi.spyOn(console, 'error').mockImplementation(() => {});
  deps.mail = []; deps.audit = []; deps.later = []; deps.gym = {};
  await seed();
  await asSuperuser(async (c) => {
    await c.query(`update public.membership_plans
      set duration_days=10, trainer_addon_enabled=true, trainer_addon_price=5000 where id=$1`, [IDS.planA]);
    await c.query(`update public.member_subscriptions set start_date=current_date-60, end_date=current_date-2 where member_id=$1`, [IDS.memberA]);
    await c.query(`update public.profiles set first_name='Ada', last_name='Nwosu' where id=$1`, [IDS.memberA]);
    for (const [id, name, role] of [
      [COACH, 'Emeka Obi', 'instructor'], [NEW_COACH, 'Ade Bello', 'instructor'], [DESK, 'Front Desk', 'front_desk'],
    ]) {
      await c.query('insert into auth.users(id,email) values($1,$2)', [id, `${name.split(' ')[0].toLowerCase()}@example.com`]);
      await c.query('update public.profiles set first_name=$2, last_name=$3 where id=$1', [id, ...name.split(' ')]);
      await c.query('insert into public.gym_staff_links(gym_id,user_id,role,is_active) values($1,$2,$3,true)', [IDS.gymA, id, role]);
    }
  });
});

// Audit entries hold on to the person who acted, and seed() starts by removing people.
afterEach(async () => {
  vi.unstubAllEnvs();
  await asSuperuser((c) => c.query('delete from public.audit_logs where user_id=$1', [DESK]));
});

describe('the front desk taking money for a private trainer', () => {
  it('takes the full price, says what it was for, and points to who still needs choosing', async () => {
    expect(await renew({ withTrainer: 'on' })).toEqual({
      ok: true, error: null, message: 'Payment recorded and membership extended. Choose their trainer below.',
    });
    expect(await paid()).toEqual([{ amount: 15_000, trainer: true }]);
    expect(deps.mail).toHaveLength(1);
    expect(emailText(deps.mail[0])).toMatch(/₦15,000[\s\S]*Monthly A \+ private trainer/);
  });

  it('takes the plan’s price without one', async () => {
    expect(await renew()).toMatchObject({ ok: true, message: 'Payment recorded and membership extended.' });
    expect(await paid()).toEqual([{ amount: 10_000, trainer: false }]);
    expect(emailText(deps.mail[0])).not.toContain('trainer');
  });

  it('does not ask for a choice that is already made', async () => {
    await renew({ withTrainer: 'on' });
    await choose(COACH);
    expect(await renew({ withTrainer: 'on' })).toMatchObject({ ok: true, message: 'Payment recorded and membership extended.' });
  });

  it('gives no trainer time for a payment that extends nothing', async () => {
    const form = money({ amount: '4000', withTrainer: 'on' });
    expect(await atTheDesk(() => recordPayment(INIT, form))).toMatchObject({ ok: true, message: 'Payment recorded.' });
    expect(await atTheDesk(() => trainerTimeExtra(deps.admin as never, IDS.gymA, IDS.memberA))).toBeNull();
  });

  it('extends only for the whole price, trainer included', async () => {
    const pay = (amount: string) => atTheDesk(() => recordPayment(INIT, money({ amount, extend: 'on', withTrainer: 'on' })));
    expect(await pay('10000')).toEqual({ ok: false, error: 'To extend the membership, the amount must be the full price. Record a part payment without extending it.' });
    expect(await pay('15000')).toMatchObject({ ok: true });
  });

  it('puts the trainer in the gym’s accounting file, and the way it was paid in words', async () => {
    await renew({ withTrainer: 'on', method: 'bank_transfer' });
    deps.gym = { subscription_plan: 'growth' };
    const file = await atTheDesk(async () => (await accounts(new Request('https://gym.test/admin/wallet/export?method=bank_transfer'))).text());
    expect(file).toMatch(/,Ada Nwosu,memberA@example\.com,Monthly A \+ private trainer,Bank transfer,NGN,15000\.00,/);
  });

  it('is told when the plan has none', async () => {
    await asSuperuser((c) => c.query('update public.membership_plans set trainer_addon_enabled=false where id=$1', [IDS.planA]));
    expect(await renew({ withTrainer: 'on' })).toEqual({
      ok: false, error: 'That plan doesn’t include a private trainer. Choose another plan or leave the trainer out.',
    });
    expect(await paid()).toEqual([]);
  });
});

describe('choosing the trainer', () => {
  it('offers the coaches who work here now, by name and nothing else', async () => {
    await asSuperuser(async (c) => {
      await c.query('insert into public.gym_staff_links(gym_id,user_id,role,is_active) values($1,$2,$3,true)', [IDS.gymB, IDS.memberB, 'instructor']);
      await c.query('update public.gym_staff_links set salary=250000, is_active=(user_id<>$1) where role=$2', [NEW_COACH, 'instructor']);
    });
    expect(await atTheDesk(() => gymTrainers(IDS.gymA))).toEqual([{ id: COACH, name: 'Emeka Obi' }]);
  });

  it('sorts them by name', async () => {
    expect((await atTheDesk(() => gymTrainers(IDS.gymA))).map((t) => t.name)).toEqual(['Ade Bello', 'Emeka Obi']);
  });

  it('tells the member and the coach, once', async () => {
    await renew({ withTrainer: 'on' });
    deps.mail = [];
    expect(await choose(COACH)).toEqual({ ok: true, error: null, message: 'Trainer assigned.' });
    expect(await matches()).toEqual([{ coach: COACH, status: 'active' }]);
    expect(deps.audit).toEqual([expect.objectContaining({
      action: 'member_trainer_assigned', actorId: DESK, gymId: IDS.gymA, recordId: IDS.memberA, values: expect.objectContaining({ instructor_id: COACH }),
    })]);

    const [toMember, toCoach] = [...deps.mail].sort((a, b) => (a.template < b.template ? 1 : -1));
    expect(toMember).toMatchObject({ to: { email: 'memberA@example.com' }, subject: 'Emeka Obi is your private trainer at Gym A' });
    expect(emailText(toMember)).toContain(day(9));
    expect(toCoach).toMatchObject({ to: 'emeka@example.com', subject: 'New client: Ada Nwosu' });
    expect(emailText(toCoach)).toMatch(new RegExp(`Hi Emeka,[\\s\\S]*/coach/clients/${IDS.memberA}`));
    expect(await notices()).toEqual([{ title: 'Your private trainer', body: `Emeka Obi trains you until ${day(9)}.` }]);

    expect(await choose(COACH)).toMatchObject({ ok: true });
    expect(deps.mail).toHaveLength(2);
    expect(await notices()).toHaveLength(1);
  });

  it('takes them off without writing to anybody', async () => {
    await renew({ withTrainer: 'on' });
    await choose(COACH);
    deps.mail = [];
    expect(await choose('')).toEqual({ ok: true, error: null, message: 'Trainer unassigned.' });
    expect(await matches()).toEqual([{ coach: COACH, status: 'cancelled' }]);
    expect(deps.mail).toEqual([]);
  });

  it('is saved even when nobody can be told', async () => {
    await renew({ withTrainer: 'on' });
    const said = await atTheDesk(() => assignTrainer(INIT, form({ instructorId: COACH })), { fail: (on) => (on === 'gyms' ? 'gyms is unavailable' : null) });
    expect(said).toMatchObject({ ok: true, message: 'Trainer assigned.' });
    expect(await matches()).toHaveLength(1);
  });

  it.each([
    ['nobody has paid for one', async () => {}, COACH, /no private-trainer time left/],
    ['the coach works at another gym', () => renew({ withTrainer: 'on' }), IDS.ownerB, /isn’t an active instructor at this gym/],
    ['nobody was chosen', () => renew({ withTrainer: 'on' }), 'someone', /^Choose a trainer\.$/],
  ])('is refused when %s', async (_why, before, coach, error) => {
    await before();
    expect(await choose(coach)).toEqual({ ok: false, error: expect.stringMatching(error) });
    expect(await matches()).toEqual([]);
  });
});

describe('a gym that has a trainer to choose', () => {
  const ask = (fail?: Parameters<typeof pgSupabase>[1]) => atTheDesk(() => askForTrainer(IDS.gymA, IDS.memberA, 'online-1'), fail);
  beforeEach(async () => { await renew({ withTrainer: 'on' }); deps.mail = []; });

  it('is asked, with the member, the days and where to do it', async () => {
    await ask();
    expect(deps.mail).toHaveLength(1);
    expect(deps.mail[0]).toMatchObject({ to: ['ownerA@example.com'], subject: 'Choose a trainer for Ada Nwosu', idempotencyKey: 'trainer-needed:online-1' });
    expect(emailText(deps.mail[0])).toMatch(new RegExp(`${day(0)}[\\s\\S]*${day(9)}[\\s\\S]*/admin/members/${IDS.memberA}`));
  });

  it('is not asked once somebody trains them', async () => {
    await choose(COACH);
    deps.mail = [];
    await ask();
    expect(deps.mail).toEqual([]);
  });

  it('loses only the email when something fails', async () => {
    await ask({ fail: (on) => (on === 'gym_staff_links' ? 'staff is unavailable' : null) });
    expect(deps.mail).toEqual([]);
    expect(console.error).toHaveBeenCalledWith(expect.stringMatching(/could not ask the gym/), expect.stringContaining('staff is unavailable'));
  });

  it('sees them on its dashboard, soonest first, until each has one', async () => {
    const another = 'b7777777-7777-4777-8777-777777777777';
    await asSuperuser(async (c) => {
      await c.query('insert into auth.users(id,email) values($1,$2)', [another, 'bola@example.com']);
      await c.query('insert into public.gym_member_links(gym_id,user_id,member_id,is_active) values($1,$2,$2,true)', [IDS.gymA, another]);
    });
    await atTheDesk(() => renewMembership(INIT, money({ withTrainer: 'on', memberId: another })));
    const waiting = (first: number) => atTheDesk(() => waitingForTrainer(deps.desk as never, IDS.gymA, first));
    expect(await waiting(1)).toMatchObject({ total: 2, rows: [{ trainer: null }] });
    await choose(COACH);
    expect(await waiting(5)).toMatchObject({ total: 1, rows: [{ memberId: another }] });
  });
});

describe('the receipt number typed at the desk', () => {
  it('is what the member and the accounts can find the payment by, as it was written', async () => {
    await atTheDesk(() => recordPayment(INIT, money({ amount: '2000', planId: '', receiptReference: ' FBN/2026/Ab-7 ' })));
    const id = await asSuperuser(async (c) => (await c.query(`select id from public.payments where member_id=$1 and platform_settlement='offline'`, [IDS.memberA])).rows[0].id);
    const seen = await onTheirPhone(() => receipt(new Request('http://localhost'), { params: Promise.resolve({ id }) }));
    expect(seen.receipt).toMatchObject({ reference: 'FBN/2026/Ab-7', plan: 'Membership payment' });
    deps.gym = { subscription_plan: 'growth' };
    const file = await atTheDesk(async () => (await accounts(new Request('https://gym.test/admin/wallet/export'))).text());
    expect(file).toContain(',FBN/2026/Ab-7,Ada Nwosu,');
    expect(file).not.toContain('MANUAL-');
    expect(await receiptLinks()).toEqual([{ title: 'Payment received', opens: expect.stringMatching(/^MANUAL-/) }]);
  });

  it('still belongs to one payment, however it is written the second time', async () => {
    await atTheDesk(() => recordPayment(INIT, money({ amount: '2000', planId: '', receiptReference: 'R-7' })));
    const again = await atTheDesk(() => recordPayment(INIT, money({ amount: '3000', planId: '', receiptReference: 'r-7' })));
    expect(again.error).toMatch(/receipt was already used/);
  });
});

describe('paying online for a private trainer', () => {
  const who = { gym_id: IDS.gymA, member_id: IDS.memberA, plan_id: IDS.planA };
  const checkout = (reference: string, channel: string) => paidOnline(() => fulfillCharge({
    reference, amountKobo: 1_500_000, currency: 'NGN', channel, split: null,
    metadata: { ...who, kind: 'membership_renewal', trainer_addon: true, expected_amount_kobo: 1_500_000 },
  }));
  /** Auto-renew: the first charge says what it is for, and the later ones don't. */
  const charge = (reference: string, metadata: Record<string, unknown> = {}) => paidOnline(() => handleMemberSubEvent({
    event: 'charge.success', data: {
      reference, amount: 1_500_000, currency: 'NGN', metadata,
      subscription: { subscription_code: 'SUB_ada' }, customer: { customer_code: 'CUS_ada' },
      plan: { plan_code: 'PLN_week', amount: 1_500_000, currency: 'NGN', interval: 'weekly' },
    },
  }));
  const mailed = (template: string) => deps.mail.filter((mail) => mail.template === template);

  it('the receipt says what was bought and how, and the gym is asked to choose', async () => {
    expect(await checkout('online-1', 'bank_transfer')).toEqual({ ok: true, created: true });
    expect(deps.mail).toHaveLength(2);
    const [bill] = mailed('member_receipt');
    for (const fact of ['₦15,000', 'Monthly A + private trainer', 'Bank transfer', 'online-1', day(9)]) expect(emailText(bill)).toContain(fact);
    expect(mailed('gym_trainer_needed')).toMatchObject([{ to: ['ownerA@example.com'], idempotencyKey: 'trainer-needed:online-1' }]);
  });

  it('auto-renew asks once, and later charges keep the same trainer', async () => {
    await asSuperuser(async (c) => {
      await c.query(`update public.membership_plans set duration_days=7, paystack_plan_code='PLN_week' where id=$1`, [IDS.planA]);
      await c.query(`insert into public.member_payment_checkouts
        (reference, gym_id, member_id, plan_id, amount_kobo, duration_days, duration_months, trainer_addon, trainer_addon_price_kobo, provider_plan_code)
        values ('auto-1',$1,$2,$3,1500000,7,0,true,500000,'PLN_week')`, [IDS.gymA, IDS.memberA, IDS.planA]);
    });
    expect(await charge('auto-1', { ...who, kind: 'member_subscription' })).toMatchObject({ ok: true });
    expect(mailed('gym_trainer_needed')).toHaveLength(1);
    expect(emailText(mailed('member_receipt')[0])).toMatch(/Card · auto-renew[\s\S]*Monthly A \+ private trainer/);
    await choose(COACH);
    deps.mail = [];

    expect(await charge('auto-2')).toMatchObject({ ok: true });
    expect(deps.mail).toHaveLength(1);
    expect(emailText(deps.mail[0])).toContain('Monthly A + private trainer');
    expect(await onTheirPhone(() => home(new Request('https://gym.example')))).toMatchObject({ private_trainer: `Emeka Obi · until ${day(13)}` });
    expect(await receiptLinks()).toEqual([{ title: 'Membership renewed', opens: 'auto-1' }, { title: 'Membership renewed', opens: 'auto-2' }]);
  });

  it('the member sees who trains them, and what each payment bought', async () => {
    await checkout('online-1', 'card');
    const request = new Request('https://gym.example');
    const waiting = `Your gym is choosing one · until ${day(9)}`;
    expect(await onTheirPhone(() => home(request))).toMatchObject({ private_trainer: waiting });
    const list = await onTheirPhone(() => wallet(request));
    expect(list).toMatchObject({ private_trainer: waiting, transactions: expect.arrayContaining([expect.objectContaining({ amount: 15_000, method: 'Card' })]) });

    const { id } = list.transactions.find((t: { amount: number }) => t.amount === 15_000);
    const open = () => onTheirPhone(() => receipt(request, { params: Promise.resolve({ id }) }));
    expect((await open()).receipt).toMatchObject({ plan: 'Monthly A + private trainer', covers: `${day(0)} to ${day(9)}`, method: 'Card' });
    // A full refund takes the days back.
    await asSuperuser((c) => c.query(`update public.payments set refunded_amount=amount, payment_status='refunded' where id=$1`, [id]));
    expect((await open()).receipt).toMatchObject({ covers: null, refund_state: 'full' });
  });
});

describe('what people read', () => {
  const time = { memberId: 'ada', from: '2026-12-23', until: '2027-01-22', trainer: { id: 'e', name: 'Emeka Obi', until: '2027-01-22' } };

  it.each([
    [time, 'Emeka Obi · until 22 Jan 2027'],
    [{ ...time, trainer: null }, 'Your gym is choosing one · until 22 Jan 2027'],
    [{ ...time, trainer: { ...time.trainer, name: null } }, 'A trainer at your gym · until 22 Jan 2027'],
    [{ ...time, from: '2026-12-24' }, 'Emeka Obi · 24 Dec 2026 to 22 Jan 2027'],
  ])('the member’s line %#', (t, line) => { expect(trainerLine(t, '2026-12-23')).toBe(line); });

  it('what a payment bought comes from the payment', () => {
    expect(paymentBought({ coverage_start: '2026-12-23', fulfilled_end_date: '2027-01-22', with_trainer: true }))
      .toEqual({ from: '2026-12-23', until: '2027-01-22', withTrainer: true });
    // Older payments don't say, and one without days bought none.
    for (const unknown of [null, 'text', {}, { coverage_start: '2026-12-23' }, { coverage_start: 'soon', fulfilled_end_date: '2027-01-22' }]) {
      expect(paymentBought(unknown)).toBeNull();
    }
    expect([soldAs('Monthly', true), soldAs('Monthly', false)]).toEqual(['Monthly + private trainer', 'Monthly']);
    expect(periodText('2026-12-23', '2027-01-22')).toBe('23 Dec 2026 to 22 Jan 2027');
    expect(periodText('2026-12-23', '2026-12-23')).toBe('23 Dec 2026');
  });
});
