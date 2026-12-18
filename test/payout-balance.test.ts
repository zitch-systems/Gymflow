import { describe, expect, it } from 'vitest';
import { availableBalance, payoutBalanceParts } from '@/lib/payout-balance';

// The withdrawable balance gates both requestPayout and payPayout, so it must
// count every row (PostgREST stops at 1,000 per request) and must never turn a
// failed read into "nothing paid yet".

type Tables = {
  instructor_subscriptions: { data: { amount_paid: number }[] | null; error: { message: string } | null };
  instructor_payouts: { data: { amount: number; status: string }[] | null; error: { message: string } | null };
};

function fakeDb(t: Tables) {
  const neqs: Array<[string, string, unknown]> = [];
  const db = {
    from: (table: keyof Tables) => {
      const chain = {
        select: () => chain,
        eq: () => chain,
        neq: (c: string, v: unknown) => { neqs.push([table, c, v]); return chain; },
        order: () => chain,
        range: async (from: number, to: number) => {
          const { data, error } = t[table];
          return { data: data ? data.slice(from, to + 1) : null, error };
        },
      };
      return chain;
    },
  };
  return { db: db as never, neqs };
}

describe('payout balance', () => {
  it('counts every row past the 1,000-row page size', async () => {
    const { db, neqs } = fakeDb({
      instructor_subscriptions: { data: Array.from({ length: 1_500 }, () => ({ amount_paid: 10_000 })), error: null },
      instructor_payouts: {
        data: [
          ...Array.from({ length: 1_200 }, () => ({ amount: 5_000, status: 'paid' })),
          { amount: 999_999, status: 'rejected' },
        ],
        error: null,
      },
    });
    const parts = await payoutBalanceParts(db, 'g', 'i', 70);
    expect(parts.earned).toBe(Math.floor(1_500 * 10_000 * 0.7));
    expect(parts.committed).toBe(1_200 * 5_000);
    expect(neqs).toContainEqual(['instructor_subscriptions', 'status', 'cancelled']);
  });

  it('throws instead of treating a failed payouts read as nothing paid', async () => {
    const { db } = fakeDb({
      instructor_subscriptions: { data: [{ amount_paid: 100_000 }], error: null },
      instructor_payouts: { data: null, error: { message: 'boom' } },
    });
    await expect(availableBalance(db, 'g', 'i', 70)).rejects.toThrow();
  });

  it('throws when the earnings read fails', async () => {
    const { db } = fakeDb({
      instructor_subscriptions: { data: null, error: { message: 'boom' } },
      instructor_payouts: { data: [], error: null },
    });
    await expect(availableBalance(db, 'g', 'i', 70)).rejects.toThrow();
  });

  it('never goes below zero', async () => {
    const { db } = fakeDb({
      instructor_subscriptions: { data: [{ amount_paid: 1_000 }], error: null },
      instructor_payouts: { data: [{ amount: 5_000, status: 'paid' }], error: null },
    });
    expect(await availableBalance(db, 'g', 'i', 70)).toBe(0);
  });
});
