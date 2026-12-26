import { dataUnavailable, requireApiMember, json, corsPreflight } from '@/lib/api-app';
import { paymentMethodLabel } from '@/lib/method-labels';
import { paymentAmounts, paymentBought, paymentReference, paymentStatusLabel, periodText } from '@/lib/payment-display';
import { soldAs } from '@/lib/plan-addon';

export const dynamic = 'force-dynamic';
export const maxDuration = 30;

export function OPTIONS() {
  return corsPreflight();
}

// GET /api/app/wallet/[id] — one receipt.
//
// Scoped to this member AND this gym, so an id guessed from another member's
// payment resolves to nothing rather than to somebody else's receipt. RLS says
// the same thing; the explicit filters mean a policy change can't silently
// widen this route.
export async function GET(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const auth = await requireApiMember(req);
  if (!auth.ok) return auth.res;
  const { supabase, user, gym } = auth.ctx;
  const { id } = await params;
  // A malformed id would otherwise reach Postgres as an invalid uuid and come
  // back as a 503; it is simply a receipt that does not exist.
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)) return json({ error: 'Receipt not found.' }, 404);

  try {
    const { data: p, error } = await supabase
      .from('payments')
      .select('id, amount, refunded_amount, payment_status, payment_date, created_at, payment_method, plan_id, paystack_reference, metadata')
      .eq('id', id).eq('member_id', user.id).eq('gym_id', gym.id)
      .maybeSingle();
    if (error) return dataUnavailable(error);
    if (!p) return json({ error: 'Receipt not found.' }, 404);

    const bought = paymentBought(p.metadata);
    let planLabel = 'Membership payment';
    if (p.plan_id) {
      const { data: plan, error: planError } = await supabase.from('membership_plans').select('name').eq('id', p.plan_id).maybeSingle();
      if (planError) return dataUnavailable(planError);
      if (plan?.name) planLabel = soldAs(plan.name, bought?.withTrainer ?? false);
    }

    const amounts = paymentAmounts(p);
    return json({
      receipt: {
        id: p.id,
        amount: amounts.net,
        gross_amount: amounts.gross,
        refunded_amount: amounts.refunded,
        refund_state: amounts.refundState,
        status: p.payment_status,
        status_label: paymentStatusLabel(p),
        date: p.payment_date ?? p.created_at,
        method: paymentMethodLabel(p.payment_method),
        reference: paymentReference(p) ?? p.id,
        plan: planLabel,
        covers: bought && amounts.refundState !== 'full' ? periodText(bought.from, bought.until) : null,
        gym: gym.name,
      },
    });
  } catch (e) {
    return dataUnavailable(e);
  }
}
