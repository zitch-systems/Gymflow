import 'server-only';
import type { createClient } from '@/lib/supabase/server';
import { UserError } from '@/lib/action-error';
import { readBoundedPages } from '@/lib/paged-query';

type Sb = Awaited<ReturnType<typeof createClient>>;

// More rows than any real instructor will have at one gym. Past this the
// totals would be incomplete, so the read fails instead of guessing.
const MAX_ROWS = 50_000;

// An instructor's lifetime revenue share at a gym and how much of it is
// already requested/approved/paid. Shares the earnings formula with the coach
// earnings/dashboard pages (share of instructor_subscriptions.amount_paid).
//
// Both reads go through readBoundedPages: PostgREST returns at most 1,000
// rows per request, and a read that errors must not count as ₦0 — a missing
// payouts list would make every naira look unspent and approve a payout the
// instructor has already received. Any error or an over-limit read throws.
export async function payoutBalanceParts(
  supabase: Sb, gymId: string, instructorId: string, sharePct: number,
): Promise<{ earned: number; committed: number }> {
  const [subs, payouts] = await Promise.all([
    // Exclude cancelled packs. 'expired' still counts — the member had the
    // sessions — but a cancelled pack is revenue the gym did not keep, and
    // summing it credited the coach a share of money that was never earned,
    // which requestPayout would then approve for real transfer. No app path
    // writes 'cancelled' today (the status is set directly in the DB), so this
    // is a latent hole rather than a live one; the filter closes it before a
    // cancellation feature makes it reachable.
    readBoundedPages<{ amount_paid: number | null }>(
      (from, to) => supabase.from('instructor_subscriptions').select('amount_paid')
        .eq('gym_id', gymId).eq('instructor_id', instructorId).neq('status', 'cancelled')
        .order('id', { ascending: true }).range(from, to),
      MAX_ROWS,
    ),
    readBoundedPages<{ amount: number | null; status: string | null }>(
      (from, to) => supabase.from('instructor_payouts').select('amount, status')
        .eq('gym_id', gymId).eq('instructor_id', instructorId)
        .order('id', { ascending: true }).range(from, to),
      MAX_ROWS,
    ),
  ]);
  if (subs.truncated || payouts.truncated) throw new UserError('Too many records to work out this payout balance.');
  const gross = subs.rows.reduce((s, r) => s + Number(r.amount_paid ?? 0), 0);
  const earned = Math.floor((gross * sharePct) / 100);
  const committed = payouts.rows.filter((p) => p.status !== 'rejected').reduce((s, p) => s + Number(p.amount ?? 0), 0);
  return { earned, committed };
}

// What an instructor may withdraw right now. Throws when the balance can't be
// read in full (see payoutBalanceParts) — callers treat that as "try again",
// never as zero or as unlimited.
export async function availableBalance(supabase: Sb, gymId: string, instructorId: string, sharePct: number): Promise<number> {
  const { earned, committed } = await payoutBalanceParts(supabase, gymId, instructorId, sharePct);
  return Math.max(0, earned - committed);
}
