import { beforeEach, describe, expect, it, vi } from 'vitest';

// Number('Infinity') is finite-looking to a `> 0` check and Postgres numeric
// stores it. A money or count field must reject it before any write.
const mocks = vi.hoisted(() => ({ inserts: [] as { table: string; row: Record<string, unknown> }[] }));
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }));
vi.mock('next/navigation', () => ({ redirect: vi.fn() }));
vi.mock('@/lib/auth/dal', () => ({
  ADMIN_ROLES: ['owner'], MANAGER_ROLES: ['owner'],
  requireStaff: async () => ({ user: { id: 'staff' }, gym: { id: 'gym', name: 'Gym' } }),
}));
vi.mock('@/lib/audit', () => ({ logAudit: vi.fn() }));
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => ({}) }));
vi.mock('@/lib/email/send', () => ({ memberAppUrl: () => 'https://x', sendGymEmail: vi.fn(async () => ({ ok: true })) }));
vi.mock('@/lib/supabase/server', () => ({ createClient: async () => ({
  from: (table: string) => {
    const q: Record<string, unknown> = {
      insert: (row: Record<string, unknown>) => { mocks.inserts.push({ table, row }); return q; },
      select: () => q, eq: () => q, single: async () => ({ data: { id: 'new' }, error: null }),
      then: (resolve: (v: unknown) => unknown) => resolve({ data: null, error: null }),
    };
    return q;
  },
}) }));

import { logExpense } from '@/lib/actions/facility';
import { savePlan } from '@/lib/actions/admin-class';
import { MAX_PLAN_DAYS, MAX_PLAN_MONTHS } from '@/lib/plan-duration';
import { asSuperuser } from './db';

function form(values: Record<string, string>) {
  const f = new FormData();
  for (const [k, v] of Object.entries(values)) f.set(k, v);
  return f;
}

describe('numeric form input bounds', () => {
  beforeEach(() => { mocks.inserts.length = 0; });

  it.each(['Infinity', '-5', '0', 'abc', '1e12'])('rejects an expense amount of %s', async (amount) => {
    const res = await logExpense({ ok: false, error: null }, form({ category: 'other', amount }));
    expect(res).toEqual({ ok: false, error: 'Enter a valid amount.' });
    expect(mocks.inserts).toHaveLength(0);
  });

  it('stores a normal expense and clips a runaway description', async () => {
    await logExpense({ ok: false, error: null }, form({ category: 'other', amount: '4500', description: 'x'.repeat(900) }));
    expect(mocks.inserts).toHaveLength(1);
    expect(mocks.inserts[0].row.amount).toBe(4500);
    expect(String(mocks.inserts[0].row.description)).toHaveLength(500);
  });

  const custom = (count: string, unit: string) => form({ name: 'Special', price: '9000', interval: 'custom', custom_count: count, custom_unit: unit });

  // A longer plan went on sale and failed when somebody tried to pay for it.
  it.each([
    [String(MAX_PLAN_DAYS + 1), 'days'], [String(MAX_PLAN_MONTHS + 1), 'months'],
    ['0', 'days'], ['-3', 'months'], ['1.5', 'months'], ['', 'days'], ['Infinity', 'months'], ['abc', 'days'],
  ])('rejects a plan of %s %s', async (count, unit) => {
    const res = await savePlan({ ok: false, error: null }, custom(count, unit));
    expect(res).toEqual({ ok: false, error: 'Enter a billing period of 1 to 366 days, or 1 to 36 months.' });
    expect(mocks.inserts).toHaveLength(0);
  });

  it('accepts the longest plan the database takes payment for, and no longer', async () => {
    await savePlan({ ok: false, error: null }, custom(String(MAX_PLAN_DAYS), 'days'));
    await savePlan({ ok: false, error: null }, custom(String(MAX_PLAN_MONTHS), 'months'));
    expect(mocks.inserts.map(({ row }) => [row.duration_days, row.duration_months])).toEqual([[366, 1], [null, 36]]);

    const covers = (days: number | null, months: number) => asSuperuser((c) => c.query('select private.coverage_end(current_date, $1, $2)', [days, months]));
    await covers(MAX_PLAN_DAYS, 1);
    await covers(null, MAX_PLAN_MONTHS);
    await expect(covers(MAX_PLAN_DAYS + 1, 1)).rejects.toThrow('Invalid membership duration');
    await expect(covers(null, MAX_PLAN_MONTHS + 1)).rejects.toThrow('Invalid membership duration');
  });

  it.each(['Infinity', '-1', '0', '1e12'])('rejects a plan price of %s', async (price) => {
    const res = await savePlan({ ok: false, error: null }, form({ name: 'Monthly', price, interval: 'monthly' }));
    expect(res).toEqual({ ok: false, error: 'Enter a valid price.' });
    expect(mocks.inserts).toHaveLength(0);
  });
});
