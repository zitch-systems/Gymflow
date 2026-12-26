import Link from 'next/link';
import { redirect } from 'next/navigation';
import { XCircle, Clock, ArrowRight } from 'lucide-react';
import { requireMember } from '@/lib/auth/dal';
import { verifyTransaction } from '@/lib/paystack';
import { fulfillVerifiedMemberCharge } from '@/lib/member-payment-callback';
import { NOT_FOUND_MESSAGE, unpaidOutcome } from '@/lib/payment-return';
import { reportNotApplied, reportUnverified } from '@/lib/user-problem';

export const metadata = { title: 'Payment' };
export const dynamic = 'force-dynamic';
export const maxDuration = 60;

// Paystack redirects here after checkout. We verify the transaction server-side
// and record it (idempotent) so the renewal lands even if the webhook isn't
// configured; the webhook remains the authoritative backup.
export default async function RenewCallback({ searchParams }: { searchParams: Promise<{ reference?: string; trxref?: string }> }) {
  const { user, gym } = await requireMember();
  const sp = await searchParams;
  const reference = sp.reference ?? sp.trxref ?? '';

  // This page only ever renders a NON-success outcome: a fulfilled renewal
  // redirects to /dashboard below and never reaches the markup. It used to set
  // an `ok` flag on the fulfilment-failed path, which rendered a green tick and
  // "Payment successful" over a membership that had not moved.
  //
  // `charged` separates the two remaining outcomes: money taken but not yet
  // applied, versus no charge at all. Telling someone who WAS charged that
  // their payment "was not completed" sends them to pay a second time.
  let charged = false;
  // Paystack hasn't confirmed the payment either way — the verify call failed,
  // or the charge is still in flight (lib/payment-return.ts). Same rule as
  // `charged`: no failure heading and no "Try again".
  let unconfirmed = false;
  let msg = NOT_FOUND_MESSAGE;
  if (reference) {
    const v = await verifyTransaction(reference);
    if (v.ok && v.status === 'success') {
      // The charge is confirmed at Paystack. Fulfill it from the Paystack-
      // verified metadata (member/gym/plan) — the same authoritative, idempotent
      // path the webhook uses. We deliberately do NOT gate on the signed-in user
      // matching metadata.member_id: fulfillCharge always credits the member
      // named in the (server-set) metadata, so a session/account mismatch at the
      // callback (e.g. cross-domain redirect back from Paystack) can neither
      // hijack a payment nor lose one — it just gets recorded to whoever paid.
      // The previous strict check rejected legitimate renewals with "belongs to
      // a different account" when the callback's session differed from checkout.
      if (v.metadata?.member_id && v.metadata.member_id !== user.id) {
        console.warn(`[renew/callback] viewer ${user.id} != payer ${String(v.metadata.member_id)} for ${v.reference}; fulfilling per metadata`);
      }
      const f = await fulfillVerifiedMemberCharge(v);
      if (!f.ok) console.error(`[renew/callback] fulfill failed for ${v.reference}: ${f.error}`);
      if (!f.ok) reportNotApplied('a member paid and it wasn’t added to their membership', v, f.error, { who: 'a member' });
      // Success belongs in the member's own portal, not on a standalone page
      // that reads like part of the payment processor. The dashboard raises a
      // confirmation modal from this reference, showing the amount, plan and
      // the new expiry date the renewal just bought.
      //
      // Only on a fulfilled charge: if fulfilment failed, fall through to the
      // page below, which explains what to do rather than congratulating
      // someone whose membership did not move.
      if (f.ok) redirect(`/dashboard?paid=${encodeURIComponent(v.reference)}`);
      // Falling through here means the charge succeeded but fulfilment did
      // not. `ok` must stay false — it drives the green tick and the
      // "Payment successful" heading, and this membership has NOT moved.
      // The webhook is the authoritative backup and usually lands within a
      // minute, so say that plainly and hand over the reference to quote.
      charged = true;
      msg = `Your payment went through, but we couldn’t apply it to your membership yet. It usually lands within a minute. If it hasn’t, quote reference ${v.reference}.`;
    } else {
      const outcome = unpaidOutcome(v, 'membership');
      msg = outcome.message;
      unconfirmed = outcome.kind === 'unconfirmed';
      if (!v.ok) console.error(`[renew/callback] verify failed for ${reference}: ${v.error}`);
      reportUnverified(v, reference, { who: 'a member', gymId: gym.id });
    }
  }
  const waiting = charged || unconfirmed;

  return (
    <section className="view on" data-v="renew-callback">
      <div className="pay-result">
        <div className={`pay-ic ${waiting ? 'wait' : 'bad'}`}>{waiting ? <Clock strokeWidth={1.7} /> : <XCircle strokeWidth={1.7} />}</div>
        <h1>{charged ? 'Payment received — not applied yet' : unconfirmed ? 'Payment not confirmed yet' : 'Payment not completed'}</h1>
        <p>{msg}</p>
        <p style={{ fontSize: '0.84rem', color: 'var(--gf-text-muted)', margin: '4px 0 0' }}>
          Charged but not renewed? It usually lands within a minute — otherwise email <a href="mailto:hello@gymflow.ng" style={{ color: 'var(--gf-brand-ink)' }}>hello@gymflow.ng</a> with your payment reference.
        </p>
        <Link href="/dashboard" className="gf-btn gf-btn-primary gf-btn-full gf-btn-lg" style={{ textDecoration: 'none', marginTop: 6 }}>
          Go to dashboard <ArrowRight strokeWidth={2} style={{ width: 17, height: 17 }} />
        </Link>
        {/* No "Try again" once the charge succeeded or may still succeed —
            re-running checkout would double-charge. */}
        {!waiting && <Link href="/dashboard/renew" className="gf-btn gf-btn-secondary gf-btn-full" style={{ textDecoration: 'none', marginTop: 10 }}>Try again</Link>}
      </div>
    </section>
  );
}
