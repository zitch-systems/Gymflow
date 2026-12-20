import { describe, expect, it } from 'vitest';
import { loadMemberBookings, PAST_LIMIT, UPCOMING_LIMIT } from '@/lib/member-bookings';

type Call = [string, ...unknown[]];
type Row = { id: string; booking_date: string; status: string; class_schedule_id: null; class_id: null };

function row(id: string, date: string): Row {
  return { id, booking_date: date, status: 'booked', class_schedule_id: null, class_id: null };
}

// A chainable stand-in for the PostgREST builder: records every call and
// resolves to the rows registered for the branch (gte = upcoming, lt = past).
function fakeClient(rows: { upcoming: Row[]; past: Row[] }, fail?: 'upcoming' | 'past') {
  const chains: Call[][] = [];
  const client = {
    from(table: string) {
      const calls: Call[] = [['from', table]];
      chains.push(calls);
      const builder: Record<string, unknown> = {};
      for (const m of ['select', 'eq', 'neq', 'gte', 'lt', 'order', 'limit']) {
        builder[m] = (...args: unknown[]) => { calls.push([m, ...args]); return builder; };
      }
      builder.then = (resolve: (v: unknown) => void) => {
        const branch = calls.some(([m]) => m === 'gte') ? 'upcoming' : 'past';
        resolve(fail === branch ? { data: null, error: { message: 'boom' } } : { data: rows[branch], error: null });
      };
      return builder;
    },
  };
  return { client: client as never, chains };
}

describe('loadMemberBookings', () => {
  it('returns upcoming bookings soonest first, then past ones newest first', async () => {
    const { client } = fakeClient({
      upcoming: [row('u1', '2026-12-20'), row('u2', '2026-12-27')],
      past: [row('p1', '2026-12-13'), row('p2', '2026-12-06')],
    });
    const res = await loadMemberBookings(client, 'gym', 'member', '2026-12-20');
    expect(res.error).toBe(false);
    expect(res.data.map((b) => b.id)).toEqual(['u1', 'u2', 'p1', 'p2']);
  });

  it('bounds both reads, scopes them to the gym and member, and skips cancelled rows', async () => {
    const { client, chains } = fakeClient({ upcoming: [], past: [] });
    await loadMemberBookings(client, 'gym-1', 'member-1', '2026-12-20');
    expect(chains).toHaveLength(2);
    for (const calls of chains) {
      expect(calls).toContainEqual(['from', 'class_bookings']);
      expect(calls).toContainEqual(['eq', 'gym_id', 'gym-1']);
      expect(calls).toContainEqual(['eq', 'member_id', 'member-1']);
      expect(calls).toContainEqual(['neq', 'status', 'cancelled']);
    }
    const upcoming = chains.find((c) => c.some(([m]) => m === 'gte'))!;
    const past = chains.find((c) => c.some(([m]) => m === 'lt'))!;
    expect(upcoming).toContainEqual(['gte', 'booking_date', '2026-12-20']);
    expect(upcoming).toContainEqual(['order', 'booking_date', { ascending: true }]);
    expect(upcoming).toContainEqual(['limit', UPCOMING_LIMIT]);
    expect(past).toContainEqual(['lt', 'booking_date', '2026-12-20']);
    expect(past).toContainEqual(['order', 'booking_date', { ascending: false }]);
    expect(past).toContainEqual(['limit', PAST_LIMIT]);
  });

  it.each(['upcoming', 'past'] as const)('reports an error when the %s read fails', async (branch) => {
    const { client } = fakeClient({ upcoming: [row('u1', '2026-12-20')], past: [] }, branch);
    const res = await loadMemberBookings(client, 'gym', 'member', '2026-12-20');
    expect(res).toEqual({ data: [], error: true });
  });
});
