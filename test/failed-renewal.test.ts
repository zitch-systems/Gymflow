import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { emailText } from './email-text';
import { fakeDb } from './fake-supabase';

// When an automatic payment fails, Paystack does not try the card again before the
// next payment date. We told members it "keeps retrying for a few days" and that
// their access "carries on as normal", and sent them to "update your card" on a
// page where no card could be changed. Owners read the same about their own plan.
// https://paystack.com/docs/payments/subscriptions/

const db = fakeDb();
const deps = vi.hoisted(() => ({
  mail: [] as Array<{ subject: string; preheader: string; blocks: unknown[]; to: unknown }>,
  problems: [] as Array<{ what: string; error: unknown }>,
  paystack: null as unknown as (path: string) => { status: number; body: unknown },
  asked: [] as string[],
  role: 'gym_owner',
}));
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => db.client }));
vi.mock('@/lib/supabase/server', () => ({ createClient: async () => db.client }));
vi.mock('@/lib/audit', () => ({ logAudit: async () => undefined }));
vi.mock('@/lib/rate-limit', () => ({ rateLimit: async () => true }));
vi.mock('@/lib/server-error', () => ({
  captureServerEvent: async (what: string, extra?: { error?: unknown }) => { deps.problems.push({ what, error: extra?.error }); },
}));
vi.mock('@/lib/email/send', async (original) => ({
  ...await original<typeof import('@/lib/email/send')>(),
  sendGymEmail: async (mail: (typeof deps.mail)[number]) => { deps.mail.push(mail); return { ok: true }; },
}));
const gym = { id: 'gym', name: 'Iron Republic', slug: 'iron-republic' };
vi.mock('@/lib/auth/dal', () => ({
  requireMember: async () => ({ user: { id: 'member' }, gym }),
  requireStaff: async (roles: readonly string[]) => {
    if (!roles.includes(deps.role)) throw new Error('not allowed');
    return { user: { id: 'owner' }, gym, role: deps.role };
  },
  getGymPrivateSettings: async () => ({ paystack_subscription_code: db.tables.gyms[0].paystack_subscription_code }),
  ADMIN_ROLES: ['gym_owner'],
}));
vi.mock('next/link', () => ({ default: () => null }));
vi.mock('@/app/(member)/dashboard/renew/renew-picker', () => ({ RenewPicker: () => null }));
vi.mock('@/lib/api-app', async (original) => ({
  ...await original<typeof import('@/lib/api-app')>(),
  requireApiMember: async () => ({ ok: true, ctx: { user: { id: 'member' }, gym, link: {}, supabase: db.client } }),
}));

import RenewPage from '@/app/(member)/dashboard/renew/page';
import { POST } from '@/app/api/app/membership/route';
import { changeAutoRenewCard } from '@/lib/actions/member-billing';
import { changePlatformCard } from '@/lib/actions/platform-billing';
import { fmtDate, watDateISO } from '@/lib/format';
import { handleMemberSubEvent } from '@/lib/member-sub-fulfill';

const day = (n: number) => watDateISO(new Date(Date.now() + n * 86_400_000));
const PAGE = 'https://paystack.com/manage/subscriptions/qlgwhpyq1ts9nsw?subscription_token=abc';

beforeEach(() => {
  vi.stubGlobal('React', React);
  vi.stubEnv('RESEND_API_KEY', 'test-only');
  vi.stubEnv('PAYSTACK_SECRET_KEY', 'test-only');
  vi.spyOn(console, 'error').mockImplementation(() => {});
  Object.assign(deps, { mail: [], problems: [], asked: [], role: 'gym_owner', paystack: () => ({ status: 200, body: { status: true, message: 'Link generated', data: { link: PAGE } } }) });
  vi.stubGlobal('fetch', async (url: string) => {
    const path = new URL(url).pathname;
    deps.asked.push(path);
    const { status, body } = deps.paystack(path);
    return new Response(JSON.stringify(body), { status });
  });
  db.reset();
  db.tables.gyms = [{ ...gym, paystack_subscription_code: 'SUB_gym' }];
  db.tables.profiles = [{ id: 'member', full_name: 'Ada Nwosu', email: 'ada@example.com' }];
  db.tables.membership_plans = [{ id: 'plan', gym_id: 'gym', name: 'Monthly' }];
  db.tables.notifications = [];
  db.tables.member_subscriptions = [{
    id: 'sub', gym_id: 'gym', member_id: 'member', plan_id: 'plan', status: 'active', start_date: day(-30), end_date: day(-1),
    auto_debit_enabled: true, paystack_subscription_code: 'SUB_1', membership_plans: { name: 'Monthly' },
  }];
});
afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe('a failed automatic payment', () => {
  const failed = () => handleMemberSubEvent({
    event: 'invoice.payment_failed', data: { amount: 2_500_000, subscription: { subscription_code: 'SUB_1' }, customer: {} },
  });

  it.each([
    ['has ended', -1, 'Your membership has ended. Pay now to keep training.'],
    ['still runs', 5, `Your membership ends on ${fmtDate(day(5))}. Pay before then to keep training.`],
  ])('says what to do when the membership %s', async (_when, ends, next) => {
    db.tables.member_subscriptions[0].end_date = day(ends);
    expect(await failed()).toEqual({ ok: true, handled: true });
    expect(db.tables.member_subscriptions[0].status).toBe('past_due');
    expect(db.tables.notifications).toMatchObject([{ title: 'Payment failed', body: `Your automatic payment didn’t go through. ${next}` }]);

    const [mail] = deps.mail;
    const text = `${mail.preheader} ${emailText(mail as never)}`;
    for (const fact of [next, '₦25,000', 'Monthly', fmtDate(day(ends)), 'isn’t tried again before the next payment date', '/dashboard/renew', '/dashboard/profile']) {
      expect(text).toContain(fact);
    }
    expect(text).not.toMatch(/retr(y|ies)|as normal/i);
  });

  it('leads to a page that knows the membership has ended', async () => {
    expect(renderToStaticMarkup(await RenewPage())).toContain(`Your Monthly ended on ${fmtDate(day(-1))}. Pick a plan to keep training at Iron Republic.`);
  });
});

/** Where the action sends the browser, or what it says instead. */
const outcome = async (act: () => Promise<unknown>) => {
  try { return await act(); } catch (e) { return String((e as { digest?: string }).digest ?? e).split(';')[2]; }
};

describe('changing the card', () => {
  it('opens Paystack’s own page for the member, on the web and in the app', async () => {
    expect(await outcome(changeAutoRenewCard)).toBe(PAGE);
    const answer = await POST(new Request('https://gymflow.ng/api/app/membership', { method: 'POST', body: JSON.stringify({ action: 'change_card' }) }));
    expect([answer.status, await answer.json()]).toEqual([200, { ok: true, url: PAGE }]);
    expect(deps.asked).toEqual(['/subscription/SUB_1/manage/link', '/subscription/SUB_1/manage/link']);
  });

  it('opens it for the owner’s GymFlow plan, and only for the owner', async () => {
    expect(await outcome(changePlatformCard)).toBe(PAGE);
    expect(deps.asked).toEqual(['/subscription/SUB_gym/manage/link']);
    deps.role = 'manager';
    expect(await outcome(changePlatformCard)).not.toBe(PAGE);
    expect(deps.asked).toHaveLength(1);
  });

  it('says there is nothing to change when auto-renew is off', async () => {
    db.tables.member_subscriptions[0].auto_debit_enabled = false;
    expect(await outcome(changeAutoRenewCard)).toEqual({ error: 'Auto-renew is off, so there is no card to change.' });
    expect(deps.asked).toEqual([]);
  });

  it('says how to go on when Paystack has already ended it', async () => {
    deps.paystack = () => ({ status: 404, body: { status: false, message: 'Subscription not found' } });
    expect(await outcome(changeAutoRenewCard)).toEqual({ error: 'Paystack has already ended this automatic payment. Turn auto-renew off here, then on again with your next payment.' });
    expect(await outcome(changePlatformCard)).toEqual({ error: 'Paystack has already ended this subscription. Choose a plan below to start again.' });
    expect(deps.problems).toEqual([]);
  });

  it('keeps Paystack’s own words for the operators', async () => {
    deps.paystack = () => ({ status: 401, body: { status: false, message: 'Invalid key' } });
    expect(await outcome(changeAutoRenewCard)).toEqual({ error: 'We couldn’t open the card page just now. Please try again in a few minutes.' });
    expect(deps.problems).toEqual([{ what: 'the page for changing a card could not be opened', error: 'Invalid key' }]);
  });
});
