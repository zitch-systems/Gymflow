import { beforeEach, describe, expect, it, vi } from 'vitest';

// The admin attendance buttons mark a booked seat attended or no-show. The
// action behind them must not become a general status setter: cancelling and
// waitlist promotion have their own paths with side effects a bare update skips.
const m = vi.hoisted(() => ({
  updates: [] as { payload: unknown; filters: unknown[][] }[],
  rows: [{ id: 'b' }] as { id: string }[],
}));
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }));
vi.mock('@/lib/auth/dal', () => ({
  ADMIN_ROLES: ['owner'], MANAGER_ROLES: ['owner'],
  requireStaff: async () => ({ user: { id: 'staff' }, gym: { id: 'gym', name: 'Gym' } }),
}));
vi.mock('@/lib/audit', () => ({ logAudit: vi.fn() }));
vi.mock('@/lib/email/send', () => ({ sendGymEmail: vi.fn() }));
vi.mock('@/lib/supabase/server', () => ({ createClient: async () => ({
  from: () => {
    const call = { payload: undefined as unknown, filters: [] as unknown[][] };
    const q: Record<string, unknown> = {
      update: (p: unknown) => { call.payload = p; m.updates.push(call); return q; },
      eq: (...a: unknown[]) => { call.filters.push(['eq', ...a]); return q; },
      in: (...a: unknown[]) => { call.filters.push(['in', ...a]); return q; },
      select: async () => ({ data: m.rows, error: null }),
    };
    return q;
  },
}) }));

import { setBookingStatus } from '@/lib/actions/admin-class';

const BOOKING = '22222222-2222-4222-8222-222222222222';
const INIT = { ok: false, error: null };
const post = (status: string, bookingId = BOOKING) => {
  const f = new FormData();
  f.set('bookingId', bookingId); f.set('status', status); f.set('scheduleId', 'sched');
  return setBookingStatus(INIT, f);
};

beforeEach(() => { m.updates.length = 0; m.rows = [{ id: 'b' }]; });

describe('setBookingStatus', () => {
  it('marks attendance only on a booked, attended or no-show seat in this gym', async () => {
    expect((await post('attended')).ok).toBe(true);
    expect(m.updates[0].payload).toEqual({ status: 'attended' });
    expect(m.updates[0].filters).toEqual(expect.arrayContaining([
      ['eq', 'id', BOOKING], ['eq', 'gym_id', 'gym'], ['in', 'status', ['booked', 'attended', 'no_show']],
    ]));
  });

  it.each(['cancelled', 'booked', 'waitlisted', 'confirmed'])('refuses status %s', async (status) => {
    expect((await post(status)).ok).toBe(false);
    expect(m.updates).toEqual([]);
  });

  it('refuses a malformed booking id before any write', async () => {
    expect((await post('attended', 'not-a-uuid')).ok).toBe(false);
    expect(m.updates).toEqual([]);
  });

  it('reports a write that matched no seat instead of claiming success', async () => {
    m.rows = [];
    const r = await post('no_show');
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/Refresh/);
  });
});
