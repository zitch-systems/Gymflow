import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { EmailContent } from '@/lib/email/layout';
import { asSuperuser, withSession } from './db';
import { emailText } from './email-text';
import { pgSupabase } from './pg-supabase';
import { IDS, seed } from './seed';

// Refunds are made at Paystack, and a lost bank dispute isn't even the gym's own
// decision. Either one takes the days the payment bought off the membership, and
// nobody was told: the member found out at the door, the gym from its bank.
//
// The payments, refunds and dates here come from the real database functions.

type Mail = { to: { email?: string } | string[]; template: string; idempotencyKey?: string } & EmailContent;
const deps = vi.hoisted(() => ({
  admin: null as unknown, mail: [] as Mail[], later: [] as Promise<unknown>[], incidents: [] as string[],
  fail: null as null | ((on: string, op: string) => string | null),
}));
const send = vi.hoisted(() => async (mail: unknown) => { deps.mail.push(mail as Mail); return { ok: true }; });
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => deps.admin }));
vi.mock('@/lib/finish-later', () => ({ finishLater: (work: Promise<unknown>) => { deps.later.push(work); } }));
vi.mock('@/lib/audit', () => ({ logAudit: () => {} }));
vi.mock('@/lib/server-error', () => ({ captureServerEvent: async (message: string) => { deps.incidents.push(message); } }));
vi.mock('@/lib/email/send', async (original) => ({
  ...await original<typeof import('@/lib/email/send')>(), sendGymEmail: send, sendPlatformEmail: send,
}));

import { fmtDate, watDateISO } from '@/lib/format';
import { fulfillCharge } from '@/lib/paystack-fulfill';
import { handleRefundEvent } from '@/lib/paystack-refund';

const server = <T>(act: () => Promise<T>) => withSession({ role: 'service_role', commit: true }, async (c) => {
  deps.admin = pgSupabase(c, { fail: (on, op) => deps.fail?.(on, op) });
  const result = await act();
  await Promise.all(deps.later.splice(0));
  return result;
});
const pay = (reference: string, trainer = false) => server(() => fulfillCharge({
  reference, amountKobo: trainer ? 1_500_000 : 1_000_000, currency: 'NGN', channel: 'card',
  metadata: { kind: 'membership_renewal', gym_id: IDS.gymA, member_id: IDS.memberA, plan_id: IDS.planA, trainer_addon: trainer },
}));
const refund = (reference: string, naira: number, id = `RF_${reference}`) => server(() => handleRefundEvent({
  event: 'refund.processed', data: { transaction_reference: reference, refund_reference: id, amount: naira * 100, currency: 'NGN' },
}));

const notices = () => asSuperuser(async (c) => (await c.query(
  `select n.title, n.body, n.type, p.paystack_reference as opens from public.notifications n
    left join public.payments p on p.id::text=n.metadata->>'payment_id'
    where n.user_id=$1 and n.title like '%refunded%' order by n.created_at`, [IDS.memberA])).rows);
const mails = (template: string) => deps.mail.filter((m) => m.template === template);
const words = (template: string) => mails(template).map((m) => emailText(m).replace(/\s+/g, ' '));
const day = (n: number) => fmtDate(watDateISO(new Date(Date.now() + n * 86_400_000)));

beforeEach(async () => {
  vi.stubEnv('RESEND_API_KEY', 'test-only');
  vi.spyOn(console, 'error').mockImplementation(() => {});
  Object.assign(deps, { mail: [], later: [], incidents: [], fail: null });
  await seed();
  await asSuperuser(async (c) => {
    await c.query('delete from public.notifications where user_id=$1', [IDS.memberA]);
    await c.query('delete from public.member_subscriptions where member_id=$1', [IDS.memberA]);
    await c.query(`update public.membership_plans
      set duration_days=10, trainer_addon_enabled=true, trainer_addon_price=5000 where id=$1`, [IDS.planA]);
    await c.query(`update public.profiles set first_name='Ada', last_name='Nwosu' where id=$1`, [IDS.memberA]);
  });
});

describe('a refunded payment', () => {
  it('tells the member and the gym how long the membership still runs', async () => {
    await pay('first');
    await pay('second');
    deps.mail = [];
    expect(await refund('second', 10_000)).toEqual({ ok: true });

    expect(await notices()).toEqual([{
      type: 'payment', title: 'Payment refunded', opens: 'second',
      body: `₦10,000 for Monthly A has been refunded. Your membership now runs to ${day(9)}.`,
    }]);
    const [member] = words('member_refunded');
    expect(member).toContain('Your payment was refunded');
    expect(member).toContain(`Your membership now runs to ${day(9)}`);
    expect(member).toContain('second');
    const [gym] = words('gym_payment_refunded');
    expect(gym).toContain('Ada Nwosu');
    expect(gym).toContain(`Their membership now runs to ${day(9)}`);
    expect(mails('gym_payment_refunded')[0].to).toEqual(['ownerA@example.com']);
  });

  it('says so when it ends the membership', async () => {
    await pay('only');
    await refund('only', 10_000);
    expect((await notices())[0].body).toBe('₦10,000 for Monthly A has been refunded. Your membership has ended.');
    expect(words('member_refunded')[0]).toContain('Your membership has ended');
    expect(words('gym_payment_refunded')[0]).toContain('Their membership has ended');
  });

  it('in part leaves the dates alone, and says so', async () => {
    await pay('partly');
    await refund('partly', 4_000);
    expect((await notices())[0].body).toBe('₦4,000 of the ₦10,000 you paid for Monthly A has been refunded. Your membership dates stay the same.');
    expect(words('member_refunded')[0]).toContain('Part of your payment was refunded');
    expect(words('gym_payment_refunded')[0]).toContain('₦4,000 of ₦10,000');
  });

  it('is announced once, however often and under whatever name it is reported', async () => {
    await pay('repeated');
    deps.mail = [];
    await refund('repeated', 10_000, 'RF_1');
    await refund('repeated', 10_000, 'RF_1');
    await server(() => handleRefundEvent({ event: 'refund.processed', data: { transaction_reference: 'repeated', amount: 1_000_000, currency: 'NGN' } }, { deliveryId: 'delivery-of-the-same-refund' }));
    expect(await notices()).toHaveLength(1);
    expect(deps.mail.map((m) => m.template).sort()).toEqual(['gym_payment_refunded', 'member_refunded']);
  });

  it('with a trainer names the trainer time that is left', async () => {
    await pay('plain');
    await pay('trained', true);
    await refund('trained', 15_000);
    expect((await notices())[0].body).toContain('₦15,000 for Monthly A + private trainer has been refunded.');
    expect(words('member_refunded')[0]).toMatch(/Private trainer\W+Ended/);
    expect(words('gym_payment_refunded')[0]).toMatch(/Private trainer\W+Ended/);
  });

  it('after a lost dispute tells the gym that the bank took the money back', async () => {
    await pay('disputed');
    await server(() => handleRefundEvent({ event: 'charge.dispute.resolve', data: { id: 7, resolution: 'merchant-accepted', transaction: { reference: 'disputed', currency: 'NGN' } } }));
    expect((await notices())[0].body).toBe('₦10,000 for Monthly A has been refunded. Your membership has ended.');
    expect(words('gym_payment_refunded')[0]).toMatch(/dispute/);
    expect(words('gym_payment_refunded')[0]).toContain('₦10,000');
  });

  // Payments from before the days were recorded: an operator decides what happens.
  it('without a record of its days makes no promise about the dates', async () => {
    await asSuperuser((c) => c.query(`insert into public.payments (gym_id,member_id,plan_id,amount,currency,status,payment_status,paystack_reference)
      values ($1,$2,$3,10000,'NGN','success','successful','old')`, [IDS.gymA, IDS.memberA, IDS.planA]));
    expect((await refund('old', 10_000)).ok).toBe(false);
    expect(deps.incidents).toEqual(['refund entitlement allocation requires review']);
    expect((await notices())[0].body).toBe('₦10,000 for Monthly A has been refunded. Ask your gym if you have a question about your membership.');
    expect(words('gym_payment_refunded')[0]).toContain('check the dates');
  });

  it('that was reported before the payment itself is announced with the payment', async () => {
    expect(await refund('early', 10_000)).toEqual({ ok: true });
    expect(await notices()).toEqual([]);
    await pay('early');
    expect((await notices()).map((n) => n.title)).toEqual(['Payment refunded']);
    expect(deps.mail.map((m) => m.template).sort()).toEqual(['gym_payment_refunded', 'member_refunded']);
  });

  it('stands when nobody could be told', async () => {
    await pay('quiet');
    deps.fail = (on) => (on === 'profiles' || on === 'notifications' ? `${on} is unavailable` : null);
    expect(await refund('quiet', 10_000)).toEqual({ ok: true });
    const state = await asSuperuser(async (c) => (await c.query(`select payment_status from public.payments where paystack_reference='quiet'`)).rows[0]);
    expect(state.payment_status).toBe('refunded');
  });

  it('is never announced to a member for the gym’s own GymFlow payment', async () => {
    await asSuperuser((c) => c.query(`insert into public.platform_payments (gym_id,amount,currency,payment_status,paystack_reference,billing_period_start,billing_period_end)
      values($1,200,'NGN','successful','platform',current_date,current_date+30)`, [IDS.gymA]));
    await refund('platform', 200);
    expect(await notices()).toEqual([]);
    expect(deps.mail).toEqual([]);
  });
});
