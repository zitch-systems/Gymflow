import 'server-only';
import { captureServerEvent } from '@/lib/server-error';
import { redactOperationalText } from '@/lib/operational-core';

// When Paystack or another service refuses us, or was never set up.
//
// Its own words and our setting names used to go straight to the screen. A
// member at checkout read "Invalid key" or "missing PAYSTACK_SECRET_KEY", and
// nobody who could fix it was told. Now the reason goes to GymFlow's operators,
// and the person gets a sentence about what happened to them and what to do.

export const PAY_AT_THE_DESK = 'Online payment isn’t available right now. Please pay at your gym’s front desk.';
export const CHECKOUT_NOT_OPENED = 'We couldn’t open the payment page. You haven’t been charged. Please try again in a few minutes.';
export const BILLING_UNAVAILABLE = 'Online billing isn’t available right now. Please contact GymFlow support.';

/** Tell the operators why something could not be done.
 *  `reason` may be a provider's own text or a setting's name: never show it. */
export async function reportProviderProblem(
  what: string,
  reason: string | null | undefined,
  context: { gymId?: string; reference?: string; source?: string } = {},
): Promise<void> {
  const error = reason || 'no reason given';
  console.error(`[provider] ${what}:`, redactOperationalText(error, 500));
  await captureServerEvent(what, { ...context, error });
}
