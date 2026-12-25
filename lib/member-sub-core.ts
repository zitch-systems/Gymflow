import type { SupabaseClient } from '@supabase/supabase-js';
import type { Database } from '@/lib/database.types';

// The shared rules for a member's subscription row: which statuses count as live,
// and whether a standing card mandate still exists. A paid period is only ever
// added by settle_member_charge() in the database, together with its payment.

// The statuses that mean "this row IS the member's current membership": access
// running (active), lapsing (past_due) or frozen (paused / pause_requested).
// A member holds at most one of these per gym — enforced by
// member_subscriptions_one_live_idx (20260821093000_one_live_member_sub.sql).
// Keep in step with the index's WHERE clause.
export const LIVE_SUB_STATUSES = ['active', 'past_due', 'paused', 'pause_requested'] as const;

export type MandateRow = { auto_debit_enabled?: boolean | null };

/**
 * Does this member already have a standing card mandate at Paystack?
 *
 * Only auto_debit_enabled answers that, NOT the presence of a cached
 * paystack_subscription_code: cancelling auto-renew (disableSub, and the
 * subscription.disable webhook) clears the flag and deliberately leaves the
 * code behind, so a member who turned auto-renew off would otherwise be
 * permanently barred from turning it back on. The flag is also exactly what
 * lib/member-sub-fulfill.ts tests before refusing a charge from a second
 * mandate, so gating the opt-in on it means the fulfiller never meets one.
 */
export function hasLiveMandate(subs: MandateRow[] | null | undefined): boolean {
  return (subs ?? []).some((s) => s.auto_debit_enabled === true);
}

/**
 * The membership at this gym that a member's card is still being charged for.
 *
 * Turning that off is the one thing they may still have to do once the gym's plan
 * has locked them out of the member app. When a free trial has ended the gym's
 * console is locked too, so nobody there can do it for them.
 */
export const chargedMembership = (supabase: SupabaseClient<Database>, memberId: string, gymId: string) =>
  supabase.from('member_subscriptions').select('id')
    .eq('member_id', memberId).eq('gym_id', gymId)
    .eq('auto_debit_enabled', true).not('paystack_subscription_code', 'is', null)
    .order('end_date', { ascending: false }).limit(1).maybeSingle();

/**
 * Paystack refused to disable (or even describe) a mandate. Is that mandate
 * gone at Paystack anyway?
 *
 * A 4xx says Paystack has nothing it will act on under this subscription code —
 * no such subscription, one that is already inactive, or a token we can no
 * longer produce. The card is not being billed on our behalf any more, so the
 * local auto_debit_enabled flag is simply stale and clearing it is the honest
 * write. 5xx and network failures are the opposite case: Paystack may well
 * still be billing, so those must keep failing loudly rather than switching the
 * app's copy of the truth.
 *
 * Why this matters beyond one button: auto_debit_enabled is also what the
 * opt-in guard reads (hasLiveMandate above). Without this, a member whose flag
 * is stuck true against a mandate Paystack has already dropped can neither turn
 * auto-renew off (the disable call can never succeed) nor turn it back on (the
 * guard sees a live mandate) — a permanent dead end with no self-serve way out.
 */
export function mandateGoneAtPaystack(res: { status?: number; error?: string }): boolean {
  // Authentication, rate limiting and other 4xx responses do not prove that
  // the card mandate has ended. Only an explicit missing-subscription response does.
  return (res.status === 400 || res.status === 404) &&
    /(?:subscription.*(?:not found|does not exist|invalid code)|(?:not found|does not exist).*subscription)/i.test(res.error ?? '');
}
