import 'server-only';
import type { SupabaseClient } from '@supabase/supabase-js';
import { UserError } from '@/lib/action-error';
import { fmtDate, watDateISO } from '@/lib/format';
import { LIVE_SUB_STATUSES } from '@/lib/member-sub-core';
import { redactOperationalText } from '@/lib/operational-core';
import { reportProblem } from '@/lib/user-problem';

/* eslint-disable @typescript-eslint/no-explicit-any */
// Called with the member's own client, the mobile API's and staff's; see
// lib/checkin-core.ts for why the client type is loose here.
type Sb = SupabaseClient<any, any, any>;

export type Entry =
  | { allowed: true; endDate: string }
  | { allowed: false; frozen: boolean; until: string | null };

/**
 * May this member come in today? One answer for the member's own phone and for
 * the front desk. The database gives it once more when the visit is saved
 * (private.membership_admits), and "today" is the gym's local day in both.
 *
 * A frozen membership is told apart from an ended one. Its days are still owed,
 * so "renew" would send the member to pay for time they already have.
 *
 * Throws when it can't be read: a failed read used to turn paid-up members away.
 */
export async function entryToday(supabase: Sb, gymId: string, memberId: string): Promise<Entry> {
  const today = watDateISO();
  const { data, error } = await supabase.from('member_subscriptions')
    .select('status, start_date, end_date, pause_end')
    .eq('gym_id', gymId).eq('member_id', memberId).in('status', [...LIVE_SUB_STATUSES])
    .order('end_date', { ascending: false }).limit(1).maybeSingle();
  if (error) {
    console.error('[door] a membership could not be read:', redactOperationalText(error.message, 300));
    reportProblem('the door check could not read a membership', error, { gymId });
    throw new UserError('The membership could not be loaded. Please try again.');
  }
  const sub = data as { status: string; start_date: string | null; end_date: string | null; pause_end: string | null } | null;
  if (sub?.status === 'paused') {
    return { allowed: false, frozen: true, until: sub.pause_end && sub.pause_end > today ? sub.pause_end : null };
  }
  if (!sub?.start_date || !sub.end_date || sub.start_date > today || sub.end_date < today) {
    return { allowed: false, frozen: false, until: null };
  }
  return { allowed: true, endDate: sub.end_date };
}

/** " until 2 Jan 2027", or nothing when no day is set. */
export const untilPhrase = (day: string | null | undefined): string => (day ? ` until ${fmtDate(day)}` : '');
