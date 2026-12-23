import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Database } from '@/lib/database.types';
const mocks = vi.hoisted(() => ({ notify: vi.fn(), inserts: vi.fn(), active: [] as unknown[], membership: { data: null, error: null } as { data: unknown; error: { message: string } | null }, committed: { data: { id: 'new', status: 'booked' }, error: null as { code: string; message: string } | null } }));
vi.mock('@/lib/waiver-core', () => ({ requireWaiverAcceptance: vi.fn(async () => undefined) }));
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => { throw new Error('no admin fixture'); } }));
import { bookClassCore } from '@/lib/booking-core';
import { nextOccurrenceDate } from '@/lib/class-dates';
import { fmtDate, watNow } from '@/lib/format';

function client() {
  return { from: (table: string) => {
    const query = {
      select: () => query, eq: () => query, in: () => query, order: () => query, limit: () => query,
      insert: (value: unknown) => { (table === 'notifications' ? mocks.notify : mocks.inserts)(value); return query; },
      maybeSingle: async () => table === 'class_schedules'
        ? { data: { id: 'slot', class_id: 'class', day_of_week: 1, start_time: '09:00', classes: { name: 'Class' } }, error: null }
        : table === 'member_subscriptions' ? mocks.membership
        : { data: mocks.active.shift() ?? null, error: null },
      single: async () => mocks.committed,
      then: (resolve: (result: unknown) => unknown) => resolve({ data: null, error: null }),
    };
    return query;
  } } as unknown as Parameters<typeof bookClassCore>[0];
}
const gym = { id: 'gym', name: 'Gym' } as Database['public']['Tables']['gyms']['Row'];
beforeEach(() => { vi.clearAllMocks(); delete process.env.RESEND_API_KEY; mocks.active = []; mocks.membership = { data: null, error: null }; mocks.committed = { data: { id: 'new', status: 'booked' }, error: null }; });
describe('booking result follows committed database state', () => {
  it('reports and notifies waitlist when the locked database trigger assigns it', async () => {
    mocks.committed.data.status = 'waitlisted';
    const result = await bookClassCore(client(), 'member', gym, 'slot');
    expect(result.waitlisted).toBe(true);
    expect(mocks.notify).toHaveBeenCalledWith(expect.objectContaining({ title: 'Added to waitlist' }));
    expect(mocks.inserts).toHaveBeenCalledWith(expect.objectContaining({ status: 'booked' }));
  });
  it('returns the existing active occurrence without writing another booking or notification', async () => {
    mocks.active = [{ id: 'old', status: 'waitlisted' }];
    expect((await bookClassCore(client(), 'member', gym, 'slot')).waitlisted).toBe(true);
    expect(mocks.inserts).not.toHaveBeenCalled();
    expect(mocks.notify).not.toHaveBeenCalled();
  });
  it('treats a concurrent duplicate request as the already committed booking', async () => {
    mocks.active = [null, { id: 'concurrent', status: 'booked' }];
    mocks.committed.error = { code: '23505', message: 'duplicate active occurrence' };
    expect((await bookClassCore(client(), 'member', gym, 'slot')).ok).toBe(true);
    expect(mocks.notify).not.toHaveBeenCalled();
  });
});

// The door turns a frozen member away, so a seat on one of those days would only
// keep somebody else out of the class.
describe('booking a class around a freeze', () => {
  const classDay = nextOccurrenceDate(1, '09:00', watNow());
  const from = (offset: number) => new Date(Date.parse(`${classDay}T00:00:00Z`) + offset * 86_400_000).toISOString().slice(0, 10);
  const book = (membership: Record<string, unknown>) => {
    mocks.membership = { data: membership, error: null };
    return bookClassCore(client(), 'member', gym, 'slot');
  };

  it('refuses a day the freeze covers, and says from when they can book', async () => {
    const back = `Your membership is frozen on ${fmtDate(classDay)}. You can book classes from ${fmtDate(from(1))}.`;
    expect(await book({ status: 'paused', pause_start: from(-5), pause_end: from(1) })).toEqual({ ok: false, error: back });
    expect(await book({ status: 'active', pause_start: classDay, pause_end: from(1) })).toEqual({ ok: false, error: back });
    expect((await book({ status: 'paused', pause_start: null, pause_end: null })).error).toMatch(/Ask the gym to resume it/);
    expect(mocks.inserts).not.toHaveBeenCalled();
  });

  it.each([
    ['the day before it starts', { status: 'active', pause_start: from(1), pause_end: from(9) }],
    ['the day they are back', { status: 'paused', pause_start: from(-9), pause_end: classDay }],
    ['a freeze they only asked for', { status: 'pause_requested', pause_start: from(-1), pause_end: from(9) }],
  ])('books %s', async (_when, membership) => {
    expect((await book(membership)).ok).toBe(true);
    expect(mocks.inserts).toHaveBeenCalledTimes(1);
  });

  it('books nothing when it can’t tell', async () => {
    mocks.membership = { data: null, error: { message: 'connection reset' } };
    expect(await bookClassCore(client(), 'member', gym, 'slot')).toEqual({ ok: false, error: 'Your membership could not be loaded. Please try again.' });
    expect(mocks.inserts).not.toHaveBeenCalled();
  });
});
