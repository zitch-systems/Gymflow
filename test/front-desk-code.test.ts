import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fmtDate, watDateISO } from '@/lib/format';
import { fakeDb } from './fake-supabase';

// The six-digit code a member reads out at the desk. Each one works once, so it
// may only be used up by a check-in or a check-out that happened.

const db = fakeDb();
const door = vi.hoisted(() => vi.fn());
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }));
vi.mock('next/navigation', () => ({ redirect: vi.fn(), unstable_rethrow: () => {} }));
vi.mock('@/lib/auth/dal', () => ({ ADMIN_ROLES: [], requireStaff: async () => ({ user: { id: 'desk' }, gym: { id: 'gym', name: 'Iron Temple' } }) }));
vi.mock('@/lib/supabase/server', () => ({ createClient: async () => db.client }));
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => db.client }));
vi.mock('@/lib/notify', () => ({ deliverDoorEvent: door }));

import { redeemCheckinCode } from '@/lib/actions/admin-member';

const day = (offset: number) => watDateISO(new Date(Date.now() + offset * 86_400_000));
const enter = (code = '123456') => {
  const form = new FormData();
  form.set('code', code);
  return redeemCheckinCode({ ok: false, error: null }, form);
};
const codeStillWorks = () => db.tables.checkin_codes[0].used_at === null;
const visits = () => (db.tables.check_ins ?? []).map((v) => v.status);

beforeEach(() => {
  vi.clearAllMocks();
  vi.spyOn(console, 'error').mockImplementation(() => {});
  db.reset();
  db.tables.checkin_codes = [{ id: 'code', gym_id: 'gym', member_id: 'member', code: '123456', used_at: null, expires_at: new Date(Date.now() + 60_000).toISOString(), created_at: new Date().toISOString() }];
  db.tables.profiles = [{ id: 'member', full_name: 'Ada Obi', email: 'ada@example.com' }];
  db.tables.gym_member_links = [{ id: 'link', gym_id: 'gym', user_id: 'member', is_active: true }];
  db.tables.member_subscriptions = [{ id: 'sub', gym_id: 'gym', member_id: 'member', status: 'active', start_date: day(-10), end_date: day(20) }];
});

describe('entering a member’s code', () => {
  it('checks the member in, and uses the code up', async () => {
    expect(await enter()).toMatchObject({ ok: true, message: 'Ada Obi checked in.' });
    expect(visits()).toEqual(['active']);
    expect(codeStillWorks()).toBe(false);
    expect(await enter()).toMatchObject({ ok: false, error: 'Invalid or expired code. Ask the member for a fresh one.' });
    expect(door).toHaveBeenCalledTimes(1);
  });

  it('checks out a member who is inside, even if they were suspended meanwhile', async () => {
    db.tables.check_ins = [{ id: 'visit', gym_id: 'gym', member_id: 'member', status: 'active', checked_out_at: null, checked_in_at: new Date(Date.now() - 3_600_000).toISOString() }];
    db.tables.gym_member_links[0].is_active = false;
    expect(await enter()).toMatchObject({ ok: true, message: 'Ada Obi checked out.' });
    expect(visits()).toEqual(['completed']);
  });

  // It used to be gone after a refusal: the member renewed at the desk and had to
  // go and get another one.
  it.each([
    ['whose membership has ended', () => { db.tables.member_subscriptions[0].end_date = day(-1); }, 'Ada Obi’s membership isn’t active. Renew before checking in.'],
    ['who is suspended', () => { db.tables.gym_member_links[0].is_active = false; }, 'Ada Obi is suspended. Reactivate them before checking in.'],
    ['whose membership is frozen', () => { Object.assign(db.tables.member_subscriptions[0], { status: 'paused', pause_end: day(5) }); },
      `Ada Obi’s membership is frozen until ${fmtDate(day(5))}. Resume it on their page before checking them in.`],
  ])('keeps the code of a member %s', async (_who, change, error) => {
    change();
    expect(await enter()).toEqual({ ok: false, error });
    expect(codeStillWorks()).toBe(true);
    expect(visits()).toEqual([]);
  });

  it.each(['checkin_codes', 'profiles', 'gym_member_links', 'member_subscriptions', 'check_ins'])('keeps the code when %s can’t be read, and refuses nobody', async (table) => {
    db.fail(table, 'select');
    const answer = await enter();
    expect(answer.ok).toBe(false);
    expect(answer.error).toMatch(/Please try again\.$/);
    expect(codeStillWorks()).toBe(true);
    expect(visits()).toEqual([]);

    db.heal();
    expect((await enter()).ok).toBe(true);
  });
});
