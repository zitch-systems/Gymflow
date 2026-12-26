import 'server-only';
import type { SupabaseClient } from '@supabase/supabase-js';
import type { Database } from '@/lib/database.types';
import { load } from '@/lib/load';
import { mandateGoneAtPaystack } from '@/lib/member-sub-core';
import { subscriptionCardPage } from '@/lib/paystack';
import { reportProviderProblem } from '@/lib/provider-problem';

export type CardPage = { ok: true; url: string } | { ok: false; error: string };

/** Paystack's own page for changing the card an automatic payment uses. People
 *  can also stop the payment there; Paystack then tells us, as it always does. */
export async function cardPage(subscriptionCode: string, whose: { gymId: string; source: string; ifEnded: string }): Promise<CardPage> {
  const page = await subscriptionCardPage(subscriptionCode);
  if (page.ok) return page;
  if (mandateGoneAtPaystack(page)) return { ok: false, error: whose.ifEnded };
  await reportProviderProblem('the page for changing a card could not be opened', page.error, { gymId: whose.gymId, source: whose.source });
  return { ok: false, error: 'We couldn’t open the card page just now. Please try again in a few minutes.' };
}

/** For the member's own auto-renew, asked with their own access. */
export async function memberCardPage(supabase: SupabaseClient<Database>, memberId: string, gymId: string): Promise<CardPage> {
  const { data: sub } = await load(supabase.from('member_subscriptions').select('paystack_subscription_code')
    .eq('member_id', memberId).eq('gym_id', gymId).eq('auto_debit_enabled', true)
    .order('end_date', { ascending: false }).limit(1).maybeSingle());
  if (!sub?.paystack_subscription_code) return { ok: false, error: 'Auto-renew is off, so there is no card to change.' };
  return cardPage(sub.paystack_subscription_code, {
    gymId, source: 'auto-renew',
    ifEnded: 'Paystack has already ended this automatic payment. Turn auto-renew off here, then on again with your next payment.',
  });
}
