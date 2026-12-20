// What a post-checkout return page may truthfully tell a payer whose charge
// Paystack has NOT confirmed as successful.
//
// Pure (type-only import) so the vitest suite covers it directly. Every page
// Paystack redirects back to — the member renewal, the WhatsApp checkout, the
// Android app hand-off and the gym's platform billing — handles a confirmed
// charge itself (it has to fulfil it) and asks this module about everything
// else. The dangerous answer is the same everywhere: telling someone whose
// money may have moved that the payment "was not completed", next to a "Try
// again" button. That is how a member pays twice.
//
// Two outcomes:
//   - unconfirmed  The money may have moved, or may still move: the verify call
//                  failed (network, timeout, 5xx, our key), or the charge is
//                  still in flight (a bank transfer or USSD payment waiting on
//                  the bank). Never offer a retry; the webhook settles it.
//   - not_charged  Paystack answered that nothing was charged (failed,
//                  abandoned, reversed, or no such reference). A retry is safe.
//
// The provider's own error text (VerifyResult.error) is for logs only. It is
// often an internal detail ("fetch failed", a key-configuration message) that
// means nothing to a payer and says nothing about their money.

import type { VerifyResult } from '@/lib/paystack';

export type UnpaidOutcome = { kind: 'unconfirmed' | 'not_charged'; message: string };

/** What the payment buys, in the words the payer will recognise. */
export type ReturnSubject = 'membership' | 'subscription';

const SETTLES: Record<ReturnSubject, string> = {
  membership: 'your membership will update automatically',
  subscription: 'your GymFlow subscription will activate automatically',
};

// Paystack statuses that mean the money did not (or no longer does) move.
// Anything else — ongoing, pending, processing, queued, or a status Paystack
// adds later — is treated as still in flight.
const NOT_CHARGED: Record<string, string> = {
  failed: 'The payment didn’t go through, so you weren’t charged.',
  abandoned: 'Checkout was closed before the payment was made, so you weren’t charged.',
  reversed: 'This payment was reversed, so it wasn’t applied.',
};

export const NOT_FOUND_MESSAGE = 'We couldn’t find this payment. If you were charged, it’ll reflect shortly.';

const capitalise = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

/**
 * Describe a verify result that is not a confirmed successful charge. Called
 * with a success by mistake, it answers "unconfirmed" — never "not charged".
 */
export function unpaidOutcome(v: VerifyResult, subject: ReturnSubject): UnpaidOutcome {
  const settles = SETTLES[subject];
  if (v.ok) {
    const notCharged = Object.hasOwn(NOT_CHARGED, v.status) ? NOT_CHARGED[v.status] : null;
    if (notCharged) return { kind: 'not_charged', message: notCharged };
    return {
      kind: 'unconfirmed',
      message: `Your payment is still being processed. ${capitalise(settles)} once it clears — please don’t pay again.`,
    };
  }
  if (v.definiteFailure) return { kind: 'not_charged', message: NOT_FOUND_MESSAGE };
  return {
    kind: 'unconfirmed',
    message: `We couldn’t confirm this payment with Paystack just now. If you were charged, ${settles} within a few minutes — please don’t pay again.`,
  };
}
