import Link from 'next/link';
import { CheckCircle2, XCircle, Clock, ArrowRight } from 'lucide-react';
import { requireAdminStaff } from '@/lib/auth/dal';
import { verifyTransaction } from '@/lib/paystack';
import { handlePlatformEvent } from '@/lib/platform-fulfill';
import { NOT_FOUND_MESSAGE, unpaidOutcome } from '@/lib/payment-return';
import { reportNotApplied, reportUnverified } from '@/lib/user-problem';

export const metadata = { title: 'Billing' };
export const dynamic = 'force-dynamic';
export const maxDuration = 60;

// Paystack redirects here after the platform-subscription checkout. Deliberately
// OUTSIDE the (admin) route group: the admin layout's billing wall blocks every
// /admin/* route for a lapsed gym, which would otherwise block the very page that
// reactivates them. Gated directly with requireAdminStaff() instead. We verify and
// (idempotently) activate so it lands even without the webhook; the webhook stays
// authoritative and captures the recurring subscription/customer codes.
export default async function BillingCallback({ searchParams }: { searchParams: Promise<{ reference?: string; trxref?: string }> }) {
  const { gym } = await requireAdminStaff();
  const sp = await searchParams;
  const reference = sp.reference ?? sp.trxref ?? '';

  let ok = false;
  let charged = false;
  // The money may have moved but Paystack hasn't confirmed it either way
  // (lib/payment-return.ts): not a failure, and never a prompt to pay again.
  let unconfirmed = false;
  let msg = NOT_FOUND_MESSAGE;
  if (reference) {
    const v = await verifyTransaction(reference);
    // Platform checkouts always stamp gym_id at init; a verified success whose
    // metadata is missing it (or points elsewhere) must not activate this gym.
    if (v.ok && v.status === 'success' && v.metadata?.gym_id !== gym.id) {
      msg = 'This payment reference belongs to a different gym.';
    } else if (v.ok && v.status === 'success') {
      charged = true;
      const f = await handlePlatformEvent({
        event: 'charge.success',
        // Pass the provider's customer/subscription codes through: if this
        // callback settles the charge before the webhook does, they are the
        // gym's only link to its Paystack mandate. Without them every later
        // recurring charge, and any cancellation, has no gym to resolve to.
        data: {
          ...v.memberEventData,
          reference: v.reference, amount: v.amountKobo, metadata: v.metadata,
          paid_at: typeof v.memberEventData.paid_at === 'string' ? v.memberEventData.paid_at : new Date().toISOString(),
        },
      });
      if (!f.ok) console.error(`[billing/callback] activate failed for ${v.reference}: ${f.error}`);
      if (!f.ok) reportNotApplied('a gym paid for GymFlow and its plan wasn’t activated', v, f.error, { who: 'gym staff', gymId: gym.id });
      ok = f.ok;
      msg = f.ok ? 'Your GymFlow subscription is active. Thank you!'
        : `Your payment was received, but your subscription has not been activated yet. Please do not pay again. If it has not updated shortly, contact hello@gymflow.ng with reference ${v.reference}.`;
    } else {
      const outcome = unpaidOutcome(v, 'subscription');
      msg = outcome.message;
      unconfirmed = outcome.kind === 'unconfirmed';
      if (!v.ok) console.error(`[billing/callback] verify failed for ${reference}: ${v.error}`);
      reportUnverified(v, reference, { who: 'gym staff', gymId: gym.id });
    }
  }
  const waiting = charged || unconfirmed;

  return (
    <div className="ds-admin" style={{ minHeight: '100dvh', display: 'grid', placeItems: 'center', padding: '2rem' }}>
      <div className="panel" style={{ maxWidth: 460, textAlign: 'center' }}>
        <div style={{ display: 'flex', justifyContent: 'center', marginBottom: 8, color: ok ? 'var(--gf-success, #11d18b)' : waiting ? 'var(--gf-warning)' : 'var(--gf-danger, #ff4560)' }}>
          {ok ? <CheckCircle2 size={48} strokeWidth={1.7} /> : waiting ? <Clock size={48} strokeWidth={1.7} /> : <XCircle size={48} strokeWidth={1.7} />}
        </div>
        <h1 style={{ margin: '0 0 6px', fontSize: '1.25rem' }}>{ok ? 'Subscription active' : charged ? 'Payment received — activation pending' : unconfirmed ? 'Payment not confirmed yet' : 'Payment not completed'}</h1>
        <p style={{ color: 'var(--gf-text-muted)', margin: '0 0 18px' }}>{msg}</p>
        <Link href="/admin/billing" className="gf-btn gf-btn-primary gf-btn-full" style={{ textDecoration: 'none', display: 'inline-flex', alignItems: 'center', justifyContent: 'center', gap: 6 }}>
          Go to billing <ArrowRight size={17} strokeWidth={2} />
        </Link>
      </div>
    </div>
  );
}
