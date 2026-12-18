// A member's lifetime spend and six-month spend bars, for the wallet (web page
// and /api/app/wallet share this so the two can never disagree).
//
// Both figures come from EVERY successful payment, read in pages. They used to
// be summed from the 40 most recent rows of any status, so a long-standing
// member, or one with a run of declined cards, saw a total that silently
// dropped older payments.

import type { SupabaseClient } from '@supabase/supabase-js';
import { paymentAmounts } from '@/lib/payment-display';
import { readBoundedPages } from '@/lib/paged-query';
import { watDateISO, watNow } from '@/lib/format';

type SpendRow = {
  id: string;
  amount: number | null;
  refunded_amount: number | null;
  payment_date: string | null;
  created_at: string | null;
};

export type SpendMonth = { key: string; label: string; amount: number };
export type MemberSpend = { total: number; months: SpendMonth[]; thisMonth: number };

// Far beyond any real member's history; the cap only bounds a runaway read.
const MAX_ROWS = 20_000;

/** Pure: totals and Lagos-calendar month buckets for a set of successful payments. */
export function summarizeSpend(rows: readonly SpendRow[], now: Date = watNow()): MemberSpend {
  const months: SpendMonth[] = Array.from({ length: 6 }, (_, i) => {
    const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - (5 - i), 1));
    return {
      key: d.toISOString().slice(0, 7),
      label: d.toLocaleDateString('en-NG', { month: 'short', timeZone: 'UTC' }),
      amount: 0,
    };
  });
  let total = 0;
  for (const p of rows) {
    const net = paymentAmounts(p).net;
    total += net;
    // A payment at 00:30 WAT on the 1st belongs to the new month, not to the
    // UTC month that was still running.
    const at = p.payment_date ?? p.created_at;
    if (!at) continue;
    const t = new Date(at);
    if (Number.isNaN(t.getTime())) continue;
    const bucket = months.find((m) => m.key === watDateISO(t).slice(0, 7));
    if (bucket) bucket.amount += net;
  }
  return { total, months, thisMonth: months[months.length - 1].amount };
}

/** Reads every successful payment for this member at this gym. Throws on a read error. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- same untyped client lib/checkin-core.ts uses
export async function memberSpend(supabase: SupabaseClient<any, any, any>, memberId: string, gymId: string): Promise<MemberSpend> {
  const { rows } = await readBoundedPages<SpendRow>(
    (from, to) => supabase.from('payments')
      .select('id, amount, refunded_amount, payment_date, created_at')
      .eq('member_id', memberId).eq('gym_id', gymId).eq('payment_status', 'successful')
      .order('id', { ascending: true })
      .range(from, to),
    MAX_ROWS,
  );
  return summarizeSpend(rows);
}
