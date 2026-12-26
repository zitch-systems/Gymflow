import { CheckCircle2, Clock, XCircle, ArrowRight } from 'lucide-react';
import { verifyTransaction } from '@/lib/paystack';
import { fulfillVerifiedMemberCharge } from '@/lib/member-payment-callback';
import { unpaidOutcome } from '@/lib/payment-return';
import { reportNotApplied, reportUnverified } from '@/lib/user-problem';

export const metadata = { title: 'Payment', robots: { index: false, follow: false } };
export const dynamic = 'force-dynamic';
export const maxDuration = 60;

// No hard-coded fallback: a preview or staging deploy without the variable
// used to send paying members to the production number. Unset means no
// "Return to WhatsApp" button, not a guess.
const WA_NUMBER = (process.env.WHATSAPP_BUSINESS_NUMBER ?? '').replace(/\D/g, '') || null;

// Paystack redirects here after a checkout started from WhatsApp. Unlike
// /dashboard/renew/callback, this page must NOT require a signed-in web
// session: a member who tapped a checkout link inside WhatsApp has no browser
// session on this device at all — requireMember() would just bounce them to
// /login, which is what a member paying from WhatsApp was landing on instead
// of ever getting back to the chat. fulfillCharge is the same idempotent,
// session-free path the charge.success webhook uses, so this page can record
// the payment itself without waiting on (or duplicating) that webhook.
//
// THREE OUTCOMES, NOT TWO. A confirmed charge whose fulfilment did not go
// through is its own state: the money has left the member's account, so the
// page may not say the charge failed — but no day was added either, so it may
// not say the membership is updated. fulfillCharge refuses for reasons a member
// can genuinely land in (they are no longer actively linked to the gym the
// checkout was for, the plan moved tenant) and the reference is the only thing
// that lets the gym find the payment afterwards, so the honest middle state
// shows it.
//
// And a fourth: Paystack hasn't confirmed the payment either way — the verify
// call failed, or a bank transfer/USSD charge is still in flight
// (lib/payment-return.ts). The money may yet move, so it isn't "not
// completed" either.
type Outcome = 'paid' | 'pending' | 'unconfirmed' | 'failed';

export default async function WhatsAppPayCallback({ searchParams }: { searchParams: Promise<{ reference?: string; trxref?: string }> }) {
  const sp = await searchParams;
  const reference = sp.reference ?? sp.trxref ?? '';

  let outcome: Outcome = 'failed';
  let msg = 'We couldn’t find this payment. If you were charged, it’ll reflect shortly — check WhatsApp for a confirmation.';
  if (reference) {
    const v = await verifyTransaction(reference);
    if (v.ok && v.status === 'success') {
      const f = await fulfillVerifiedMemberCharge(v);
      if (!f.ok) console.error(`[whatsapp/pay-callback] fulfill failed for ${v.reference}: ${f.error}`);
      if (!f.ok) reportNotApplied('a member paid and it wasn’t added to their membership', v, f.error, { who: 'a member', page: 'WhatsApp' });
      outcome = f.ok ? 'paid' : 'pending';
      msg = f.ok
        ? 'Your membership is updated. Head back to WhatsApp — I’ll confirm it there too.'
        : `We’ve received your payment, but it hasn’t been applied to your membership yet. Head back to WhatsApp — I’ll confirm there as soon as it lands. If it doesn’t show up shortly, contact your gym and quote this reference: ${v.reference}`;
    } else {
      const result = unpaidOutcome(v, 'membership');
      msg = result.message;
      if (result.kind === 'unconfirmed') outcome = 'unconfirmed';
      if (!v.ok) console.error(`[whatsapp/pay-callback] verify failed for ${reference}: ${v.error}`);
      reportUnverified(v, reference, { who: 'a member', page: 'WhatsApp' });
    }
  }

  const waUrl = WA_NUMBER ? `https://wa.me/${WA_NUMBER}?text=${encodeURIComponent('menu')}` : null;

  return (
    <div className="ds-member">
      <main id="main-content" className="view on" data-v="whatsapp-pay-callback">
        {/* Best-effort auto-return; the button below is the reliable path on
            browsers (mostly in-app WebViews) that block a scripted redirect. */}
        {outcome === 'paid' && waUrl && <meta httpEquiv="refresh" content={`2;url=${waUrl}`} />}
        <div className="pay-result">
          <div className={`pay-ic ${outcome === 'failed' ? 'bad' : outcome === 'paid' ? 'ok' : 'wait'}`}>
            {outcome === 'paid' ? <CheckCircle2 strokeWidth={1.7} />
              : outcome === 'failed' ? <XCircle strokeWidth={1.7} />
                : <Clock strokeWidth={1.7} />}
          </div>
          <h1>{outcome === 'paid' ? 'Payment successful' : outcome === 'pending' ? 'Payment received' : outcome === 'unconfirmed' ? 'Payment not confirmed yet' : 'Payment not completed'}</h1>
          <p>{msg}</p>
          {waUrl ? (
            <a href={waUrl} className="gf-btn gf-btn-primary gf-btn-full gf-btn-lg" style={{ textDecoration: 'none', marginTop: 6 }}>
              Return to WhatsApp <ArrowRight strokeWidth={2} style={{ width: 17, height: 17 }} />
            </a>
          ) : (
            <p>You can close this page and go back to your WhatsApp chat.</p>
          )}
        </div>
      </main>
    </div>
  );
}
