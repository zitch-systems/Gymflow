import type { Route } from 'next';
import Link from 'next/link';
import { readBoundedPages } from '@/lib/paged-query';
import { applyPaymentFilters, readPaymentFilters } from '@/lib/payment-filters';
import { Banknote, CreditCard, Filter, Globe } from 'lucide-react';
import { requireStaff, MANAGER_ROLES } from '@/lib/auth/dal';
import { createClient } from '@/lib/supabase/server';
import { loadAll, loadExtra } from '@/lib/load';
import { loadGymSettlement } from '@/lib/gym-settlement';
import { gymHasFeature } from '@/lib/entitlements';
import { ExportButton } from '@/components/admin/export-button';
import { fmtNaira, fmtDate, watDayStartUtc, watMonthStartISO, figureFit } from '@/lib/format';
import { paymentAmounts, paymentBought, paymentStatusLabel } from '@/lib/payment-display';
import { soldAs } from '@/lib/plan-addon';
import { paymentMethodLabel } from '@/lib/method-labels';

export const metadata = { title: 'Wallet' };

const STATUS_BADGE: Record<string, string> = {
  successful: 'gf-badge-success', pending: 'gf-badge-info', failed: 'gf-badge-danger', refunded: 'gf-badge-warning',
};
// A payment is only recorded once the money has arrived, so these are the two
// states a gym's list can hold. Offering "Failed" as well answered "none" to
// anyone looking for a declined card.
const STATUS_CHOICES = ['successful', 'refunded'];
const LATEST = 60;

export default async function AdminWallet({ searchParams }: { searchParams: Promise<{ status?: string; method?: string; from?: string; to?: string }> }) {
  const { gym, role } = await requireStaff();
  const supabase = await createClient();
  const filters = readPaymentFilters(await searchParams);
  const { status, method, from, to } = filters;
  const hasFilters = Boolean(status || method || from || to);

  const monthStart = new Date(watDayStartUtc(watMonthStartISO()));

  // The transactions list honours the filters; the "this month" KPIs stay
  // month-scoped regardless (they summarise the month, not the current view).
  const transactions = applyPaymentFilters(
    supabase.from('payments')
      .select('id, amount, refunded_amount, payment_status, payment_date, created_at, payment_method, plan_id, member_id, metadata')
      .eq('gym_id', gym.id),
    filters,
  ).order('payment_date', { ascending: false }).limit(LATEST);

  const [{ data: rows }, monthPage, settlement, usedMethods] = await loadAll([
    transactions,
    readBoundedPages((first, last) => supabase.from('payments')
      .select('id, amount, refunded_amount, payment_status, payment_date, platform_settlement')
      .eq('gym_id', gym.id).gte('payment_date', monthStart.toISOString()).order('id').range(first, last), 50_000),
    loadGymSettlement(gym.id),
    // Distinct payment methods this gym has used, to populate the filter.
    // DB-side DISTINCT via RPC (20260722_search_and_filters.sql) — the old
    // version fetched up to 1000 payment rows just to dedupe them here.
    // `as never`: the function postdates the generated types.
    loadExtra('the payment methods', supabase.rpc('gym_payment_methods' as never, { p_gym: gym.id } as never)),
  ]);

  if (monthPage.truncated) throw new Error('Monthly payments exceed the reporting limit. Please contact support.');
  const monthRows = monthPage.rows;

  // Money taken at the desk is already the gym's. Only what members paid online
  // comes through Paystack, so the two are never one figure "on its way".
  const net = (list: typeof monthRows) => list.filter((p) => p.payment_status === 'successful').reduce((s, p) => s + paymentAmounts(p).net, 0);
  const collected = net(monthRows);
  const atTheDesk = net(monthRows.filter((p) => p.platform_settlement === 'offline'));
  const refundedThisMonth = monthRows.reduce((s, p) => s + paymentAmounts(p).refunded, 0);

  // Method options: the distinct set the gym actually uses, plus the current
  // selection if a URL pinned one that isn't in the set.
  const methodSet = new Set(((usedMethods?.data ?? []) as unknown as string[]).filter(Boolean));
  if (method) methodSet.add(method);
  const methodOptions = [...methodSet].sort();

  // Member names + plan names for the table.
  const memberIds = [...new Set((rows ?? []).map((r) => r.member_id).filter(Boolean) as string[])];
  const planIds = [...new Set((rows ?? []).map((r) => r.plan_id).filter(Boolean) as string[])];
  const [{ data: profiles }, { data: plans }] = await loadAll([
    memberIds.length ? supabase.from('profiles').select('id, full_name, email').in('id', memberIds) : Promise.resolve({ data: [] as { id: string; full_name: string | null; email: string | null }[] }),
    planIds.length ? supabase.from('membership_plans').select('id, name').in('id', planIds) : Promise.resolve({ data: [] as { id: string; name: string }[] }),
  ]);
  const nameById = new Map((profiles ?? []).map((p) => [p.id, p.full_name ?? p.email ?? 'Member']));
  const planById = new Map((plans ?? []).map((p) => [p.id, p.name]));

  // Carry the active filters into the accounting CSV so the export matches
  // what's on screen.
  const exportParams = new URLSearchParams();
  if (status) exportParams.set('status', status);
  if (method) exportParams.set('method', method);
  if (from) exportParams.set('from', from);
  if (to) exportParams.set('to', to);
  const exportHref = `/admin/wallet/export${exportParams.toString() ? `?${exportParams.toString()}` : ''}`;

  const shown = (rows ?? []).length;

  const managesSettings = (MANAGER_ROLES as readonly string[]).includes(role);
  const statusChoices = status && !STATUS_CHOICES.includes(status) ? [...STATUS_CHOICES, status] : STATUS_CHOICES;

  return (
    <>
      <div className="page-h"><div><h1>Wallet</h1><p>{gym.name} · payments from your members</p></div></div>

      <div className="wtop">
        <div className="balance">
          <small>Net collected this month</small>
          <div className="amt" style={figureFit(fmtNaira(collected))}>{fmtNaira(collected)}</div>
          <div className="sub">{monthRows.length} payment{monthRows.length === 1 ? '' : 's'} this month{refundedThisMonth > 0 ? ` · ${fmtNaira(refundedThisMonth)} refunded` : ''}</div>
          {/* Nothing is claimed when the routing couldn't be read. */}
          {settlement && (
            <div className="bank-note">
              {settlement.paystack_subaccount_code
                ? 'Paystack pays online payments into your bank account, usually the next working day.'
                : <>No bank account is connected, so GymFlow holds your members’ online payments until one is. {managesSettings
                  ? <Link href={'/admin/settings?section=payouts' as Route}>Connect a bank account</Link>
                  : 'The gym owner can add it in Settings.'}</>}
            </div>
          )}
        </div>
        <div className="wstats">
          <div className="ws"><div className="ic" style={{ background: 'var(--gf-brand-soft)', color: 'var(--gf-brand)' }}><Globe strokeWidth={1.9} /></div><div><div className="v">{fmtNaira(collected - atTheDesk)}</div><div className="l">Paid online this month</div></div></div>
          <div className="ws"><div className="ic" style={{ background: 'var(--gf-success-soft)', color: 'var(--gf-success)' }}><Banknote strokeWidth={1.9} /></div><div><div className="v">{fmtNaira(atTheDesk)}</div><div className="l">Recorded at the desk this month</div></div></div>
        </div>
      </div>

      <div className="panel">
        <div className="panel-h" style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12, flexWrap: 'wrap' }}>
          <div><h2>Transactions</h2><div className="sub">{shown === LATEST ? `The latest ${LATEST}${hasFilters ? ' that match' : ''}` : `${shown} ${hasFilters ? 'matching ' : ''}payment${shown === 1 ? '' : 's'}`}</div></div>
          <ExportButton
            href={exportHref} label="Accounting CSV" title="With a VAT breakdown, and narrowed by the filters below"
            included={gymHasFeature(gym, 'analytics_exports')} role={role}
          />
        </div>

        {/* Server-side filter bar — a plain GET form so it works without JS and
            the URL is shareable/bookmarkable. Submits back to /admin/wallet. */}
        <form method="get" style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'flex-end', gap: 10, margin: '4px 0 16px' }}>
          <div className="gf-form-group" style={{ margin: 0, minWidth: 150 }}>
            <label className="gf-form-label" htmlFor="wallet-status" style={{ fontSize: '0.72rem' }}>Status</label>
            <select id="wallet-status" className="gf-select" name="status" defaultValue={status}>
              <option value="">All statuses</option>
              {statusChoices.map((value) => <option key={value} value={value}>{paymentStatusLabel({ payment_status: value })}</option>)}
            </select>
          </div>
          <div className="gf-form-group" style={{ margin: 0, minWidth: 150 }}>
            <label className="gf-form-label" htmlFor="wallet-method" style={{ fontSize: '0.72rem' }}>Method</label>
            <select id="wallet-method" className="gf-select" name="method" defaultValue={method}>
              <option value="">All methods</option>
              {methodOptions.map((m) => <option key={m} value={m}>{paymentMethodLabel(m)}</option>)}
            </select>
          </div>
          <div className="gf-form-group" style={{ margin: 0, minWidth: 140 }}>
            <label className="gf-form-label" htmlFor="wallet-from" style={{ fontSize: '0.72rem' }}>From</label>
            <input id="wallet-from" className="gf-input" type="date" name="from" defaultValue={from} max={to || undefined} />
          </div>
          <div className="gf-form-group" style={{ margin: 0, minWidth: 140 }}>
            <label className="gf-form-label" htmlFor="wallet-to" style={{ fontSize: '0.72rem' }}>To</label>
            <input id="wallet-to" className="gf-input" type="date" name="to" defaultValue={to} min={from || undefined} />
          </div>
          <button type="submit" className="gf-btn gf-btn-primary gf-btn-sm"><Filter strokeWidth={1.9} size={15} /> Apply</button>
          {hasFilters && <a href="/admin/wallet" className="gf-btn gf-btn-ghost gf-btn-sm" style={{ textDecoration: 'none' }}>Clear</a>}
        </form>

        {shown === 0 ? (
          <div className="empty"><div className="eic"><CreditCard strokeWidth={1.6} /></div>
            {hasFilters
              ? <><h2>No matching transactions</h2><p>No payments match these filters. Try widening the date range or clearing them.</p></>
              : <><h2>No payments yet</h2><p>Member renewals and purchases will show here.</p></>}
          </div>
        ) : (
          <div className="tbl-scroll" tabIndex={0} role="region" aria-label="Transactions table">
            <table className="tbl">
              {/* Amount sits right after Description: on phones the table
                  scrolls horizontally, and the old order hid the one column a
                  payments list exists for. The Method column is dropped — it
                  duplicated the sub-label under every description. */}
              <thead><tr><th>Description</th><th className="pin" style={{ textAlign: 'right' }}>Amount</th><th>Date</th><th>Status</th></tr></thead>
              <tbody>
                {(rows ?? []).map((p) => {
                  const amounts = paymentAmounts(p);
                  const badge = amounts.refundState === 'none' ? STATUS_BADGE[p.payment_status ?? ''] ?? 'gf-badge-neutral' : 'gf-badge-warning';
                  const ok = p.payment_status === 'successful';
                  const plan = p.plan_id ? planById.get(p.plan_id) : null;
                  return (
                    <tr key={p.id}>
                      <td><div className="who"><span className="gf-avatar gf-avatar-sm" style={{ background: 'var(--gf-success-soft)', color: 'var(--gf-success)', border: 'none' }}><CreditCard strokeWidth={1.9} size={15} /></span><div><strong>{plan ? soldAs(plan, paymentBought(p.metadata)?.withTrainer ?? false) : 'Payment'} · {p.member_id ? nameById.get(p.member_id) : '—'}</strong><small>{paymentMethodLabel(p.payment_method)}</small></div></div></td>
                      <td className={`naira pin tx-amt ${ok ? 'in' : 'out'}`} style={{ textAlign: 'right' }}>
                        <div className="cell-2" style={{ alignItems: 'flex-end' }}>
                          <strong>{ok ? '+' : ''}{fmtNaira(ok || amounts.refundState !== 'none' ? amounts.net : amounts.gross)}</strong>
                          {amounts.refunded > 0 && <small>{fmtNaira(amounts.refunded)} refunded from {fmtNaira(amounts.gross)}</small>}
                        </div>
                      </td>
                      <td style={{ color: 'var(--gf-text-secondary)' }}>{fmtDate(p.payment_date ?? p.created_at)}</td>
                      <td><span className={`gf-badge ${badge}`}><span className="gf-dot" />{paymentStatusLabel(p)}</span></td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </>
  );
}
