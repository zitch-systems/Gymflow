import 'server-only';
import { initTransaction } from '@/lib/paystack';
import { CHECKOUT_NOT_OPENED, reportProviderProblem } from '@/lib/provider-problem';
import { createAdminClient } from '@/lib/supabase/admin';

/**
 * Open the Paystack page for a member's payment to their gym. The website, the
 * phone app and WhatsApp all come through here.
 *
 * If Paystack no longer knows the gym's payout account, the payment is taken
 * without it rather than turning the member away. That money lands in GymFlow's
 * account instead of the gym's bank, so it must not pass quietly: the operators
 * are told, and the gym goes to the front of the next reconciliation run, which
 * reconnects the account and emails the owners (lib/reconcile.ts).
 */
export async function openGymCheckout(
  params: Parameters<typeof initTransaction>[0],
  { gymId, source }: { gymId: string; source: string },
): Promise<{ ok: true; url: string; reference: string } | { ok: false; error: string }> {
  let res = await initTransaction(params);
  if (!res.ok && params.subaccount && payoutAccountRefused(res.error)) {
    await flagLostPayoutAccount(gymId, source, res.error);
    res = await initTransaction({ ...params, subaccount: null });
  }
  if (res.ok) return { ok: true, url: res.authorization_url, reference: res.reference };
  await reportProviderProblem('member checkout could not be opened', res.error, { gymId, source });
  return { ok: false, error: CHECKOUT_NOT_OPENED };
}

export const payoutAccountRefused = (error: string): boolean => /invalid.*subaccount/i.test(error);

/** Paystack said the gym's payout account does not exist. Tell the operators, and
 *  have the next reconciliation run reconnect it. */
export async function flagLostPayoutAccount(gymId: string, source: string, reason: string): Promise<void> {
  await reportProviderProblem('gym payout account refused, payments are going to GymFlow', reason, { gymId, source });
  try {
    const { error } = await createAdminClient().from('gyms')
      .update({ paystack_sync_error: 'Paystack refused the payout account at checkout' } as never).eq('id', gymId);
    if (error) console.error('[gym-checkout] could not flag the payout account:', error.message);
  } catch (e) {
    // The member can still pay, and the operators have already been told.
    console.error('[gym-checkout] could not flag the payout account:', (e as Error).message);
  }
}
