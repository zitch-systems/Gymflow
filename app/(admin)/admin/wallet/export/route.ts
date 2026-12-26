import { requireStaff, ADMIN_ROLES } from '@/lib/auth/dal';
import { createClient } from '@/lib/supabase/server';
import { gymHasFeature, upgradeMessage } from '@/lib/entitlements';
import { csvFilename, toCsv } from '@/lib/csv';
import { chunksOf, readBoundedPages } from '@/lib/paged-query';
import { paymentAmounts, paymentBought, paymentReference, paymentStatusLabel } from '@/lib/payment-display';
import { paymentMethodLabel } from '@/lib/method-labels';
import { soldAs } from '@/lib/plan-addon';
import { applyPaymentFilters, readPaymentFilters } from '@/lib/payment-filters';
import { watDateISO } from '@/lib/format';

export const dynamic = 'force-dynamic';
export const maxDuration = 60;

// Cap on rows per export. Reached => the CSV carries a truncation notice.
const EXPORT_LIMIT = 5000;

// Nigerian standard VAT rate. The Net/VAT columns assume gross amounts are
// VAT-inclusive (the common case for consumer pricing) — a VAT-registered gym
// can lift these straight into a return; others just ignore the two columns.
const VAT_RATE = 0.075;

type Payment = {
  id: string; amount: number | null; refunded_amount: number | null; currency: string | null; paystack_reference: string | null;
  payment_method: string | null; payment_date: string | null; created_at: string | null;
  payment_status: string | null; plan_id: string | null; member_id: string | null; metadata: unknown;
};

// GET /admin/wallet/export — accounting-ready CSV of the gym's payments (staff
// only), narrowed by the wallet page's own filters.
// Imports cleanly into Zoho Books / QuickBooks / Sage and covers VAT filing.
export async function GET(req: Request) {
  const { gym } = await requireStaff(ADMIN_ROLES);
  // Tier gate: data exports are Growth+ (enforced here, not just displayed).
  if (!gymHasFeature(gym, 'analytics_exports')) {
    return new Response(upgradeMessage('analytics_exports'), { status: 403, headers: { 'Content-Type': 'text/plain; charset=utf-8' } });
  }
  const supabase = await createClient();
  const filters = readPaymentFilters(Object.fromEntries(new URL(req.url).searchParams));

  const page = await readBoundedPages((first, last) => applyPaymentFilters(
    supabase.from('payments')
      .select('id, amount, refunded_amount, currency, paystack_reference, payment_method, payment_date, created_at, payment_status, plan_id, member_id, metadata')
      .eq('gym_id', gym.id),
    filters,
  ).order('payment_date', { ascending: false }).order('id', { ascending: false }).range(first, last), EXPORT_LIMIT);
  const payments = page.rows as Payment[];
  const truncated = page.truncated;

  const memberIds = [...new Set(payments.map((r) => r.member_id).filter(Boolean) as string[])];
  const planIds = [...new Set(payments.map((r) => r.plan_id).filter(Boolean) as string[])];
  const profiles: { id: string; full_name: string | null; email: string | null }[] = [];
  const plans: { id: string; name: string }[] = [];
  for (const idChunk of chunksOf(memberIds, 100)) {
    const { data, error } = await supabase.from('profiles').select('id, full_name, email').in('id', idChunk);
    if (error) throw new Error(`Wallet export profile query failed: ${error.message}`);
    profiles.push(...(data ?? []));
  }
  for (const idChunk of chunksOf(planIds, 100)) {
    const { data, error } = await supabase.from('membership_plans').select('id, name').in('id', idChunk);
    if (error) throw new Error(`Wallet export plan query failed: ${error.message}`);
    plans.push(...(data ?? []));
  }
  const profById = new Map((profiles ?? []).map((p) => [p.id, p]));
  const planById = new Map((plans ?? []).map((p) => [p.id, p.name]));

  const money = (n: number) => n.toFixed(2);
  const header = ['Date', 'Reference', 'Member', 'Email', 'Description', 'Method', 'Currency', 'Amount (gross)', 'Refunded amount', 'Revenue after refunds (VAT incl.)', 'Net revenue (ex 7.5% VAT)', 'VAT on net revenue (7.5%)', 'Status'];
  const body = payments.map((p) => {
    const prof = p.member_id ? profById.get(p.member_id) : undefined;
    const amounts = paymentAmounts(p);
    const settled = p.payment_status === 'successful' || p.payment_status === 'refunded';
    // Only realised (settled) revenue carries a VAT breakdown; pending/failed
    // rows leave those columns blank so totals aren't overstated.
    const exVat = settled ? amounts.net / (1 + VAT_RATE) : null;
    const vat = settled && exVat != null ? amounts.net - exVat : null;
    const paidAt = p.payment_date ?? p.created_at;
    const plan = p.plan_id ? planById.get(p.plan_id) : null;
    return [
      // The day in Lagos, which is what the date filter means too. A payment
      // just after midnight on the 1st was filed under the month before.
      paidAt ? watDateISO(new Date(paidAt)) : '',
      paymentReference(p) ?? '',
      prof?.full_name ?? '',
      prof?.email ?? '',
      plan ? soldAs(plan, paymentBought(p.metadata)?.withTrainer ?? false) : 'Payment',
      paymentMethodLabel(p.payment_method),
      p.currency ?? 'NGN',
      money(amounts.gross),
      money(amounts.refunded),
      settled ? money(amounts.net) : '',
      exVat == null ? '' : money(exVat),
      vat == null ? '' : money(vat),
      paymentStatusLabel(p),
    ];
  });

  // A silent cut is the dangerous failure here: this export is described as
  // accounting-ready and gets filed for VAT, so a gym with more than
  // EXPORT_LIMIT payments would file on a short ledger without ever being
  // told. Say so in the file itself (a header alone is invisible to someone
  // opening it in Excel) — money columns stay blank so the row can't be summed.
  if (truncated) {
    body.push([
      '', '', '', '',
      `EXPORT TRUNCATED — only the most recent ${EXPORT_LIMIT} payments are included. Choose a shorter date range on the Wallet page to export the rest.`,
      '', '', '', '', '', '', '', '',
    ]);
  }

  const csv = toCsv(header, body);
  const filename = csvFilename('accounting', gym.name);

  return new Response(csv, {
    headers: {
      'Content-Type': 'text/csv; charset=utf-8',
      'Content-Disposition': `attachment; filename="${filename}"`,
      'Cache-Control': 'no-store',
      ...(truncated ? { 'X-Export-Truncated': String(EXPORT_LIMIT) } : {}),
    },
  });
}
