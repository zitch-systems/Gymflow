import { describe, expect, it } from 'vitest';
import { memberSpend, summarizeSpend } from '@/lib/member-spend';

const row = (i: number, amount: number, at: string, refunded = 0) => ({
  id: `p${String(i).padStart(5, '0')}`, amount, refunded_amount: refunded, payment_date: at, created_at: at,
});

describe('summarizeSpend', () => {
  it('nets refunds and buckets by Lagos month', () => {
    // watNow()-style date: UTC getters read Lagos time.
    const now = new Date(Date.UTC(2026, 11, 18, 12));
    const s = summarizeSpend([
      row(1, 20_000, '2026-12-05T10:00:00Z'),
      row(2, 10_000, '2026-11-30T23:30:00Z'), // 00:30 WAT on 1 Dec
      row(3, 15_000, '2026-11-10T10:00:00Z', 5_000),
      row(4, 50_000, '2024-01-10T10:00:00Z'), // outside the bars, still in the total
    ], now);
    expect(s.total).toBe(20_000 + 10_000 + 10_000 + 50_000);
    expect(s.thisMonth).toBe(30_000);
    expect(s.months.map((m) => m.key)).toEqual(['2026-07', '2026-08', '2026-09', '2026-10', '2026-11', '2026-12']);
    expect(s.months[4].amount).toBe(10_000);
  });
});

describe('memberSpend', () => {
  it('reads every successful payment in pages, not just the latest 40', async () => {
    const all = Array.from({ length: 2_350 }, (_, i) => row(i, 1_000, '2020-01-01T10:00:00Z'));
    const filters: Array<[string, string]> = [];
    const ranges: Array<[number, number]> = [];
    const chain = {
      select: () => chain,
      eq: (col: string, v: string) => { filters.push([col, v]); return chain; },
      order: () => chain,
      range: async (from: number, to: number) => { ranges.push([from, to]); return { data: all.slice(from, to + 1), error: null }; },
    };
    const supabase = { from: (t: string) => { expect(t).toBe('payments'); return chain; } };

    const s = await memberSpend(supabase as never, 'm1', 'g1');
    expect(s.total).toBe(2_350 * 1_000);
    expect(ranges.length).toBe(3);
    expect(filters).toEqual(expect.arrayContaining([['member_id', 'm1'], ['gym_id', 'g1'], ['payment_status', 'successful']]));
  });

  it('throws when a page cannot be read, so callers show an error instead of a wrong total', async () => {
    const chain = {
      select: () => chain, eq: () => chain, order: () => chain,
      range: async () => ({ data: null, error: { message: 'boom' } }),
    };
    await expect(memberSpend({ from: () => chain } as never, 'm1', 'g1')).rejects.toThrow();
  });
});
