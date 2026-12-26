import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fakeDb, type Row } from './fake-supabase';

// Who gets in today, asked from the member's own phone and by the front desk.
// Both used to be told that a frozen membership had to be renewed, and a member
// who had only asked for a freeze was turned away until somebody answered.

const db = fakeDb();
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }));
vi.mock('next/navigation', () => ({ redirect: vi.fn(), unstable_rethrow: () => {} }));
vi.mock('@/lib/auth/dal', () => ({ ADMIN_ROLES: [], requireStaff: async () => ({ user: { id: 'desk' }, gym }) }));
vi.mock('@/lib/supabase/server', () => ({ createClient: async () => db.client }));
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => db.client }));
vi.mock('@/lib/notify', () => ({ deliverDoorEvent: vi.fn() }));
vi.mock('@/lib/waiver-core', () => ({ requireWaiverAcceptance: vi.fn() }));
vi.mock('@/lib/api-app', async (original) => ({
  ...await original<typeof import('@/lib/api-app')>(),
  requireApiMember: async () => ({ ok: true, ctx: { user: { id: ADA }, gym, link: {}, supabase: db.client } }),
}));

import { GET as home } from '@/app/api/app/me/route';
import { GET as plans } from '@/app/api/app/plans/route';
import { manualCheckIn } from '@/lib/actions/admin-member';
import { checkInCore, generateCodeCore } from '@/lib/checkin-core';

const ADA = 'b1111111-1111-4111-8111-111111111111';
const gym = { id: 'gym', name: 'Iron Temple', slug: 'iron', status: 'active', subscription_plan: 'growth' };
const membership = (more: Row = {}): Row => ({
  id: 'sub', gym_id: 'gym', member_id: ADA, plan_id: 'monthly', status: 'active', start_date: '2026-12-01', end_date: '2026-12-31',
  pause_start: null, pause_end: null, ...more,
});
const asked = { status: 'pause_requested', pause_start: '2026-12-20', pause_end: '2027-01-02' };
const booked = { pause_start: '2026-12-26', pause_end: '2027-01-02' };
const frozen = { status: 'paused', pause_start: '2026-12-20', pause_end: '2027-01-02' };
const given = (more: Row) => { db.tables.member_subscriptions = [membership(more)]; };

const doors = {
  'checking themselves in': () => checkInCore(db.client, ADA, gym),
  'asking for a front-desk code': () => generateCodeCore(db.client, ADA, gym),
  'being checked in by staff': () => {
    const form = new FormData();
    form.set('memberId', ADA);
    return manualCheckIn({ ok: false, error: null }, form);
  },
};

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-12-22T12:00:00Z'));
  vi.spyOn(console, 'error').mockImplementation(() => {});
  db.reset();
  db.tables.gym_member_links = [{ id: 'link', gym_id: 'gym', user_id: ADA, member_id: ADA, is_active: true }];
  db.tables.profiles = [{ id: ADA, full_name: 'Ada Obi', email: 'ada@example.com' }];
  db.tables.membership_plans = [{ id: 'monthly', gym_id: 'gym', name: 'Monthly', price: 25_000, duration_months: 1, is_active: true }];
  db.functions.member_trainer_time = () => [];
});

describe.each(Object.entries(doors))('a member %s', (door, enter) => {
  const byStaff = door.endsWith('staff');

  it.each([
    ['on the last day', { end_date: '2026-12-22' }],
    ['with a payment that failed', { status: 'past_due' }],
    ['who asked for a freeze', asked],
    ['whose freeze starts later', booked],
  ])('gets in %s', async (_when, change) => {
    given(change);
    expect(await enter()).toMatchObject({ ok: true });
  });

  it.each([
    ['once it has ended', { end_date: '2026-12-21' }],
    ['before it starts', { start_date: '2026-12-23' }],
    ['when they asked for a freeze and it ended meanwhile', { ...asked, end_date: '2026-12-21' }],
  ])('has to renew %s', async (_when, change) => {
    given(change);
    expect(await enter()).toEqual({ ok: false, error: expect.stringMatching(byStaff ? /Renew before checking in/ : /Renew to check in/) });
    expect(db.tables.check_ins ?? []).toEqual([]);
  });

  it('is told that it is frozen, and never to renew', async () => {
    given(frozen);
    const until = await enter();
    given({ ...frozen, pause_end: null });
    const open = await enter();
    for (const answer of [until, open]) expect((answer as { error: string }).error).not.toMatch(/renew/i);
    expect(until).toMatchObject({ ok: false, error: expect.stringContaining('membership is frozen until 2 Jan 2027.') });
    expect(open).toMatchObject({ ok: false, error: expect.stringMatching(/membership is frozen\. (Please see the front desk|Resume it)/) });
  });

  it('is asked to try again when it can’t be read', async () => {
    db.fail('member_subscriptions');
    const answer = await enter().catch((e: Error) => ({ ok: false, error: e.message }));
    expect(answer).toEqual({ ok: false, error: 'The membership could not be loaded. Please try again.' });
  });
});

describe('the app’s home and plans', () => {
  const request = () => new Request('https://gymflow.example/api/app/me');
  const shown = async () => (await (await home(request())).json()).subscription;
  const current = async () => (await (await plans(request())).json()).plans[0].is_current;

  it('counts days down, except while the membership is frozen', async () => {
    given({});
    expect(await shown()).toMatchObject({ display_state: 'active', days_left: 10, progress_pct: 33 });
    given(frozen);
    expect(await shown()).toMatchObject({ display_state: 'frozen', days_left: 12, progress_pct: 40, pause_end: '2027-01-02' });
  });

  it('treats a membership with a freeze request as running', async () => {
    given(asked);
    expect(await shown()).toMatchObject({ display_state: 'freeze_pending', days_left: 10, progress_pct: 33 });
    expect(await current()).toBe(true);
  });

  it('says who trains them, and does without when that can’t be read', async () => {
    given({});
    const trainer = async () => (await (await home(request())).json()).private_trainer;
    expect(await trainer()).toBeNull();
    db.functions.member_trainer_time = () => [{
      member_id: ADA, starts_on: '2026-12-01', ends_on: '2026-12-31', trainer_id: 'emeka', trainer_name: 'Emeka Obi', matched_until: '2026-12-31',
    }];
    expect(await trainer()).toBe('Emeka Obi · until 31 Dec 2026');
    db.fail('member_trainer_time');
    expect(await trainer()).toBeNull();
    expect(await shown()).toMatchObject({ display_state: 'active' });
  });

  it('shows an empty bar for one that has ended or hasn’t started', async () => {
    given({ end_date: '2026-12-21' });
    expect(await shown()).toMatchObject({ display_state: 'expired', days_left: 0, progress_pct: 0 });
    given({ start_date: '2026-12-23' });
    expect(await shown()).toMatchObject({ display_state: 'scheduled', progress_pct: 0 });
    expect(await current()).toBe(false);
  });
});
