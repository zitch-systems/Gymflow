import Link from 'next/link';
import { notFound } from 'next/navigation';
import { ArrowLeft, Check, X, Clock, ArrowDownLeft } from 'lucide-react';
import { PrintReceiptButton } from './print-button';
import { ShareReceiptButton } from './share-button';
import { requireMember } from '@/lib/auth/dal';
import { createClient } from '@/lib/supabase/server';
import { fmtNaira, fmtDateTime } from '@/lib/format';
import { paymentAmounts, paymentStatusLabel } from '@/lib/payment-display';
import { paymentMethodLabel } from '@/lib/method-labels';

export const metadata = { title: 'Receipt' };

// A malformed id can't name a payment: 404 it up front rather than letting
// Postgres reject the cast and surface the "couldn't load" error screen.
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export default async function ReceiptPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const { user, gym } = await requireMember();
  if (!UUID_RE.test(id)) notFound();
  const supabase = await createClient();

  const { data: p, error: paymentError } = await supabase
    .from('payments')
    .select('id, amount, refunded_amount, payment_status, payment_date, created_at, payment_method, plan_id, paystack_reference')
    .eq('id', id).eq('member_id', user.id).eq('gym_id', gym.id)
    .maybeSingle();
  if (paymentError) throw new Error('Your receipt could not be loaded. Please try again.');
  if (!p) notFound();

  let planLabel = 'Membership payment';
  if (p.plan_id) {
    const { data: plan } = await supabase.from('membership_plans').select('name').eq('id', p.plan_id).maybeSingle();
    if (plan?.name) planLabel = plan.name;
  }

  const pending = p.payment_status === 'pending';
  const failed = p.payment_status === 'failed';
  const amounts = paymentAmounts(p);
  const refund = amounts.refundState !== 'none';
  const rows: [string, string][] = [
    ['Status', paymentStatusLabel(p)],
    ['Date', fmtDateTime(p.payment_date ?? p.created_at)],
    ['Method', paymentMethodLabel(p.payment_method)],
    ['Reference', p.paystack_reference || p.id],
    ['Plan', planLabel],
    ['Gym', gym.name],
  ];
  if (refund) rows.splice(1, 0,
    ['Original charge', fmtNaira(amounts.gross)],
    ['Refunded', fmtNaira(amounts.refunded)],
    ['Net paid', fmtNaira(amounts.net)],
  );

  return (
    <section className="view on" data-v="receipt">
      <div className="mhead" style={{ justifyContent: 'space-between', paddingBottom: 6 }}>
        <Link href="/dashboard/wallet" className="icon-btn" style={{ width: 34, height: 34 }} aria-label="Back to wallet"><ArrowLeft strokeWidth={1.9} /></Link>
        <h1 className="htitle">Receipt</h1>
        <ShareReceiptButton summary={`GymFlow receipt · ${fmtNaira(refund ? amounts.net : amounts.gross)}\n${rows.map(([label, value]) => `${label}: ${value}`).join('\n')}`} />
      </div>

      <div className="receipt">
        <div className="rtop">
          <div className="ring" style={failed ? { background: 'var(--gf-danger-soft)', borderColor: 'rgba(255,69,96,0.25)', color: 'var(--gf-danger)' } : refund ? { background: 'var(--gf-warning-soft)', borderColor: 'rgba(255,176,32,0.25)', color: 'var(--gf-warning)' } : undefined}>
            {failed ? <X strokeWidth={2.4} /> : pending ? <Clock strokeWidth={2.2} /> : refund ? <ArrowDownLeft strokeWidth={2.2} /> : <Check strokeWidth={2.4} />}
          </div>
          <div className="ra">{fmtNaira(refund ? amounts.net : amounts.gross)}</div>
          <div className="rl">{planLabel}</div>
        </div>
        <div className="group">
          <div className="rlist">
            {rows.map(([k, v]) => (<div className="rrow" key={k}><span>{k}</span><b>{v}</b></div>))}
          </div>
        </div>
        <PrintReceiptButton />
      </div>
    </section>
  );
}
