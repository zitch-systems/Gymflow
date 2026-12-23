import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { EmailContent } from '@/lib/email/layout';
import { emailText } from './email-text';
import { fakeDb, type Row } from './fake-supabase';

// Freezing a membership from the front desk: at once, or from a later day. A
// later freeze used to lock the member out on the day it was agreed, while their
// email said that check-in would stop on the day it starts.

const db = fakeDb();
const m = vi.hoisted(() => ({
  audit: vi.fn(),
  mail: vi.fn(async (_mail: unknown) => ({ ok: true })),
}));
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }));
vi.mock('next/navigation', () => ({ redirect: vi.fn(), unstable_rethrow: () => {} }));
vi.mock('@/lib/auth/dal', () => ({ ADMIN_ROLES: [], requireMember: vi.fn(), requireStaff: async () => ({ user: { id: 'desk' }, gym: { id: 'gym', name: 'Iron Temple' } }) }));
vi.mock('@/lib/audit', () => ({ logAudit: m.audit }));
vi.mock('@/lib/email/send', () => ({ memberAppUrl: () => 'https://iron.example/dashboard', sendGymEmail: m.mail }));
vi.mock('@/lib/supabase/server', () => ({ createClient: async () => db.client }));
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => db.client }));

import { approveFreeze, cancelFreeze, denyFreeze, freezeMembership } from '@/lib/actions/freeze';

const SUB = '11111111-1111-4111-8111-111111111111';
type Action = typeof freezeMembership;
const press = (action: Action, dates: { from?: string; to?: string } = {}) => {
  const form = new FormData();
  form.set('subId', SUB);
  if (dates.from) form.set('pauseStart', dates.from);
  if (dates.to) form.set('pauseEnd', dates.to);
  return action({ ok: false, error: null }, form);
};
const sub = () => db.tables.member_subscriptions[0];
const given = (values: Row) => Object.assign(sub(), values);
const told = () => (m.mail.mock.calls as unknown as [EmailContent & { template: string }][]).map(([mail]) => `${mail.template}: ${mail.subject}\n${emailText(mail)}`);
const audited = () => m.audit.mock.calls.map(([entry]) => entry.action);

const window = { pause_start: '2026-12-28', pause_end: '2027-01-10' };
const nothing = { pause_start: null, pause_end: null, pause_reason: null };

beforeEach(() => {
  vi.clearAllMocks();
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-12-22T12:00:00Z'));
  vi.stubEnv('RESEND_API_KEY', 'test-only');
  db.reset();
  db.tables.member_subscriptions = [{ id: SUB, gym_id: 'gym', member_id: 'ada', status: 'active', start_date: '2026-12-01', end_date: '2027-01-20', paused_at: null, ...nothing }];
  db.tables.profiles = [{ id: 'ada', email: 'ada@example.com', full_name: 'Ada Obi', notification_email: true }];
});

describe('freezing a membership', () => {
  it('stops it at once when the freeze starts today', async () => {
    expect(await press(freezeMembership, { from: '2026-12-22', to: '2027-01-10' })).toEqual({ ok: true, error: null, message: 'Membership frozen until 10 Jan 2027.' });
    expect(sub()).toMatchObject({ status: 'paused', paused_at: '2026-12-22T12:00:00.000Z', pause_start: '2026-12-22', pause_end: '2027-01-10' });
    expect(audited()).toEqual(['membership_frozen']);
    expect(told()[0]).toMatch(/is frozen until 10 Jan 2027[\s\S]*Check-in and class booking are off/);
  });

  it('leaves it running until a freeze that starts later', async () => {
    expect((await press(freezeMembership, { from: '2026-12-28', to: '2027-01-10' })).message)
      .toBe('Freeze booked from 28 Dec 2026 until 10 Jan 2027. They can train as usual until it starts.');
    expect(sub()).toMatchObject({ status: 'active', paused_at: null, ...window, end_date: '2027-01-20' });
    expect(audited()).toEqual(['membership_freeze_booked']);
    expect(told()[0]).toMatch(/will be frozen from 28 Dec 2026[\s\S]*Until then nothing changes/);
  });
});

describe('answering a member who asked for a freeze', () => {
  beforeEach(() => { given({ status: 'pause_requested', ...window, pause_reason: 'Travel' }); });

  it.each([
    ['from a later day', '2026-12-28', { status: 'active', paused_at: null }],
    ['from today', '2026-12-22', { status: 'paused', paused_at: '2026-12-22T12:00:00.000Z' }],
  ])('agrees to it %s', async (_when, from, expected) => {
    expect((await press(approveFreeze, { from, to: '2027-01-10' })).ok).toBe(true);
    expect(sub()).toMatchObject({ ...expected, pause_start: from, pause_end: '2027-01-10', pause_reason: 'Travel' });
    expect(told()[0]).toMatch(/^member_freeze_approved: /);
  });

  // The dates they asked for would otherwise stay behind and read as a booking.
  it('refuses it, and leaves no dates behind', async () => {
    expect((await press(denyFreeze)).ok).toBe(true);
    expect(sub()).toMatchObject({ status: 'active', ...nothing, end_date: '2027-01-20' });
    expect(told()[0]).toMatch(/^member_freeze_denied: /);
  });
});

describe('calling a booked freeze off', () => {
  it('leaves the membership as it was, and tells the member', async () => {
    given(window);
    expect(await press(cancelFreeze)).toEqual({ ok: true, error: null, message: 'Freeze cancelled. The membership carries on as usual.' });
    expect(sub()).toMatchObject({ status: 'active', ...nothing, end_date: '2027-01-20' });
    expect(m.audit).toHaveBeenCalledWith(expect.objectContaining({ action: 'membership_freeze_cancelled', values: { member_id: 'ada', ...window } }));
    expect(told()[0]).toMatch(/^member_freeze_cancelled: Your freeze at Iron Temple is cancelled[\s\S]*28 Dec 2026 until 10 Jan 2027[\s\S]*20 Jan 2027/);
  });
});

describe('what the front desk can’t do', () => {
  const later = { from: '2026-12-28', to: '2027-01-10' };
  it.each<[string, Action, Row, { from?: string; to?: string }, RegExp]>([
    ['freeze a membership that has ended', freezeMembership, { end_date: '2026-12-21' }, later, /has ended/],
    ['start a freeze after the last day', freezeMembership, { end_date: '2026-12-27' }, later, /ends on 27 Dec 2026, before the freeze would start/],
    ['book a second freeze over the first', freezeMembership, window, { from: '2026-12-22', to: '2026-12-25' }, /already booked.*Cancel it first/],
    ['freeze one that is frozen', freezeMembership, { status: 'paused', ...window }, later, /Only an active membership/],
    ['agree to a request on a membership that has ended', approveFreeze, { status: 'pause_requested', end_date: '2026-12-21' }, later, /has ended/],
    ['answer a request nobody made', denyFreeze, {}, {}, /No pending freeze request/],
    ['call off a freeze that has started', cancelFreeze, { status: 'paused', ...window }, {}, /already started or been cancelled/],
    ['call off a freeze there isn’t', cancelFreeze, {}, {}, /already started or been cancelled/],
  ])('%s', async (_what, action, values, dates, error) => {
    given(values);
    const before = { ...sub() };
    const answer = await press(action, dates);
    expect(answer).toEqual({ ok: false, error: expect.stringMatching(error) });
    expect(sub()).toEqual(before);
    expect(audited()).toEqual([]);
    expect(told()).toEqual([]);
  });
});
