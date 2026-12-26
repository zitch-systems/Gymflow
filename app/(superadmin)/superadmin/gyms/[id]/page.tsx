import Link from 'next/link';
import Image from 'next/image';
import { notFound } from 'next/navigation';
import {
  ArrowLeft, ExternalLink, Globe, Mail, Phone, MapPin, Clock, Coins, Users, Activity,
  Wallet, CreditCard, CalendarDays, Dumbbell, Landmark, ShieldCheck, ScrollText,
  LifeBuoy, Check, X, Building2, BadgeCheck, Layers,
} from 'lucide-react';
import { requirePlatformAdmin } from '@/lib/auth/dal';
import { createClient } from '@/lib/supabase/server';
import { createAdminClient } from '@/lib/supabase/admin';
import { load, loadAll, loadExtra } from '@/lib/load';
import { readBoundedPages } from '@/lib/paged-query';
import { isUuid } from '@/lib/uuid';
import { GYM_COLUMNS, readGymBillingStatus, readGymPrivateSettings } from '@/lib/gym-columns';
import type { Database } from '@/lib/database.types';
import { fmtNaira, fmtDate, fmtDateTime, initialsOf, roleLabel, figureFit } from '@/lib/format';
import {
  gymBillingState, PLATFORM_PLANS, isPlanTier, normalizeCycle, planAmountKobo,
  monthlyEquivalentKobo, CYCLE_SUFFIX, type BillingState, type PlanTier,
} from '@/lib/platform-plans';
import { arrangementLabel, estimatedCommission, refundAdjustedCommission } from '@/lib/commission-breakdown';
import { monthlyRecurring, planLength } from '@/lib/plan-duration';
import { ROOT_DOMAIN } from '@/lib/tenant';
import { CommissionEditor } from '@/components/superadmin/commission-editor';
import { GymControls } from '@/components/superadmin/gym-controls';
import { sa } from '@/lib/superadmin-path';
import { paymentAmounts, paymentStatusLabel } from '@/lib/payment-display';
import { paymentMethodLabel } from '@/lib/method-labels';
import { auditActionLabel, auditTableLabel } from '@/lib/audit-labels';
import { parseGymReportingSummary, type GymReportingSummary, type ReportingRpcClient } from '@/lib/reporting';

export const metadata = { title: 'Gym' };
export const dynamic = 'force-dynamic';
export const maxDuration = 60;

const PAID = new Set(['success', 'successful', 'completed', 'paid']);

// gymBillingState() already folds trial_ends_at and the paid-through date into
// one value, so the badge reads off that rather than the raw column — a gym
// whose trial lapsed shows "Trial expired", not "Trial".
const BILLING_BADGE: Record<BillingState, [string, string]> = {
  active: ['gf-badge-success', 'Active'],
  trial: ['gf-badge-warning', 'On trial'],
  trial_expired: ['gf-badge-danger', 'Trial expired'],
  past_due: ['gf-badge-danger', 'Past due'],
  cancelling: ['gf-badge-warning', 'Cancelling'],
  cancelled: ['gf-badge-neutral', 'Cancelled'],
  suspended: ['gf-badge-danger', 'Billing suspended'],
};

// The four statuses the instructor_payouts check constraint allows.
const PAYOUT_BADGE: Record<string, [string, string]> = {
  requested: ['gf-badge-warning', 'Requested'],
  approved: ['gf-badge-brand', 'Approved'],
  paid: ['gf-badge-success', 'Paid'],
  rejected: ['gf-badge-danger', 'Rejected'],
};

const TICKET_BADGE: Record<string, [string, string]> = {
  open: ['gf-badge-warning', 'Open'],
  pending: ['gf-badge-warning', 'Pending'],
  closed: ['gf-badge-neutral', 'Closed'],
  resolved: ['gf-badge-success', 'Resolved'],
};

/** Rows the platform operator needs to see but must not be able to read in
 *  full — bank account numbers on a cross-tenant screen. */
function maskAccount(n: string | null): string {
  if (!n) return '—';
  return n.length <= 4 ? `••••${n}` : `••••${n.slice(-4)}`;
}

// The gym profile columns that postdate lib/database.types.ts (added by
// 20260730_gym_public_page.sql). Same `as never`/cast pattern the rest of the
// app uses for them; the row itself comes back from select('*').
type ExtraGymCols = {
  accent_color: string | null; accent_ink: string | null; capacity: number | null;
  day_pass_price: number | null; joining_fee: number | null; payouts_locked: boolean | null;
  brand_color: string | null; social_links: Record<string, string> | null;
};

// The commission columns postdate the generated database.types.ts, so naming
// them in a select() poisons the whole row type. Query the table untyped and
// state the shape here instead — same pattern as gym_payout_accounts below.
type PaidRow = {
  amount: number | null; refunded_amount: number | null;
  platform_settlement: string | null; platform_commission_amount: number | null;
};

type PayoutAccount = {
  id: string; bank_name: string | null; account_number: string | null; account_name: string | null;
  verified: boolean | null; is_active: boolean | null; paystack_subaccount_code: string | null;
};

// ── One gym, everything the platform knows about it ──────────────────────────
// Reached by clicking a row in /superadmin/gyms. The prototype
// (design/revamp/superadmin-gyms.html) sketched a 420px drawer with four stats;
// a deep-linkable page is used instead so an operator can share the URL, and so
// the panels below (billing history, payouts, audit, support) have somewhere to
// live. Read-only except for the Platform controls panel.
export default async function SuperGymDetail({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  if (!isUuid(id)) notFound();
  await requirePlatformAdmin();
  const supabase = await createClient();

  // The end-user role can't select('*') on gyms (private settlement/billing
  // columns are not granted); a platform admin reads those through
  // gym_private_settings and gym_billing_status, and the parts are merged
  // back into one row.
  const [{ data: publicRow }, privateById, billingById] = await loadAll([
    supabase.from('gyms').select(GYM_COLUMNS).eq('id', id).maybeSingle(),
    readGymPrivateSettings(supabase, [id]),
    readGymBillingStatus(supabase, [id]),
  ]);
  if (!publicRow) notFound();
  const gymRow = {
    ...(publicRow as object), ...(privateById.get(id) ?? {}), ...(billingById.get(id) ?? {}),
  } as unknown as Database['public']['Tables']['gyms']['Row'];
  const gym = gymRow;
  const extra = gymRow as unknown as ExtraGymCols;

  const monthAgo = new Date(Date.now() - 30 * 86_400_000).toISOString();
  // instructor_payouts is readable only by the coach and the gym's own owner or
  // manager. On the operator's session it came back empty for every gym, and
  // this page said nobody had asked for a payout.
  const admin = createAdminClient();

  // Totals are counted by the database, or read page by page where they are
  // sums: the lists below them stop at a handful of rows.
  const [
    { count: listedMembers }, { count: newMembers30 }, { data: staffLinks }, { data: plans }, { count: classCount },
    { count: checkIns30 }, { data: payments, count: paymentCount }, { rows: paidPays }, { data: platPay }, summaryRes,
    { data: payoutAccounts }, { data: payouts }, { data: unpaidPayouts }, { count: zoneCount }, { count: hoursCount },
    { data: audit }, { data: tickets }, { count: openTickets },
  ] = await loadAll([
    supabase.from('gym_member_links').select('id', { count: 'exact', head: true }).eq('gym_id', id).eq('is_active', true),
    supabase.from('gym_member_links').select('id', { count: 'exact', head: true }).eq('gym_id', id).gte('joined_at', monthAgo),
    supabase.from('gym_staff_links').select('user_id, role, is_active, joined_at, created_at').eq('gym_id', id).order('created_at', { ascending: true }),
    supabase.from('membership_plans').select('id, name, price, duration_months, duration_days, is_active').eq('gym_id', id).order('price', { ascending: true }),
    supabase.from('classes').select('id', { count: 'exact', head: true }).eq('gym_id', id).eq('is_active', true),
    supabase.from('check_ins').select('id', { count: 'exact', head: true }).eq('gym_id', id).gte('checked_in_at', monthAgo),
    supabase.from('payments').select('id, amount, refunded_amount, status, payment_status, payment_date, created_at, paystack_reference, plan_id, payment_method', { count: 'exact' }).eq('gym_id', id).order('payment_date', { ascending: false }).limit(10),
    readBoundedPages<PaidRow>((from, to) => supabase.from('payments').select('id, amount, refunded_amount, platform_settlement, platform_commission_amount').eq('gym_id', id).eq('payment_status', 'successful').order('id').range(from, to) as unknown as PromiseLike<{ data: PaidRow[] | null; error: { message: string } | null }>, 50_000),
    // Every charge, not the newest dozen: "all-time" is their sum. A gym is
    // billed a few times a year.
    supabase.from('platform_payments').select('id, amount, refunded_amount, plan, payment_status, paystack_reference, billing_period_start, billing_period_end, created_at').eq('gym_id', id).order('created_at', { ascending: false }).limit(1000),
    // member_subscriptions is not readable by a platform admin under RLS, so the
    // active plan mix comes from the staff/platform-gated reporting RPC.
    loadExtra('the plan mix', (supabase as unknown as ReportingRpcClient).rpc('gym_reporting_summary', { p_gym_id: id })),
    supabase.from('gym_payout_accounts').select('id, bank_name, account_number, account_name, verified, is_active, paystack_subaccount_code').eq('gym_id', id),
    admin.from('instructor_payouts').select('id, amount, status, requested_at, instructor_id').eq('gym_id', id).order('requested_at', { ascending: false }).limit(10),
    admin.from('instructor_payouts').select('amount').eq('gym_id', id).in('status', ['requested', 'approved']),
    supabase.from('gym_zones').select('id', { count: 'exact', head: true }).eq('gym_id', id),
    supabase.from('business_hours').select('id', { count: 'exact', head: true }).eq('gym_id', id),
    supabase.from('audit_logs').select('id, action, table_name, actor_id, created_at, record_id').eq('gym_id', id).order('created_at', { ascending: false }).limit(12),
    supabase.from('support_tickets').select('id, subject, status, priority, created_at').eq('gym_id', id).order('created_at', { ascending: false }).limit(8),
    supabase.from('support_tickets').select('id', { count: 'exact', head: true }).eq('gym_id', id).neq('status', 'resolved'),
  ]);

  const staff = (staffLinks ?? []).filter((s) => s.is_active !== false);
  const planList = plans ?? [];
  const planById = new Map(planList.map((p) => [p.id, p]));
  const accounts = ((payoutAccounts ?? []) as unknown as PayoutAccount[]);

  // Member-side MRR: what the memberships running today bring the gym in a
  // month, worked out as on its own Pricing page. This is the gym's revenue, NOT
  // GymFlow's — the platform earns the subscription plus its commission on these.
  let summary: GymReportingSummary | null = null;
  if (summaryRes) {
    try { summary = parseGymReportingSummary(summaryRes.data); } catch { summary = null; }
  }
  const memberMrr = summary === null ? null : Math.round(summary.planMix.reduce((s, r) => {
    const p = r.planId ? planById.get(r.planId) : null;
    return s + (p ? monthlyRecurring(Number(p.price ?? 0), p) * r.total : 0);
  }, 0));

  const pays = payments ?? [];
  const memberGmv = paidPays.reduce((s, p) => s + paymentAmounts(p).net, 0);
  // Refund-adjusted commission estimate, based on the amount originally
  // recorded at fulfilment and scaled by net charge / gross charge. Rows written
  // before that existed carry NULL, which means "not recorded" and must not be
  // counted as zero — so they are reported separately rather than dragging the
  // total down, and the estimate is only offered when there is nothing real to
  // show. Multiplying today's rate by all historical GMV was the old behaviour
  // and it silently repriced every past payment whenever the rate was edited.
  const splitLive = Boolean(gym.paystack_subaccount_code);
  const commissionRows = paidPays.filter((p) => p.platform_commission_amount != null && paymentAmounts(p).net > 0);
  const commissionEarned = commissionRows.reduce((sum, p) =>
    sum + refundAdjustedCommission(p.platform_commission_amount, p.amount, p.refunded_amount), 0);
  const unrecordedPays = paidPays.filter((p) => p.platform_settlement == null && paymentAmounts(p).net > 0).length;
  // The arrangement, not the rate: in fixed mode the stored percentage is only
  // Paystack's fallback, so both the estimate and the prose below have to be
  // built from the mode as well (see lib/commission-breakdown.ts).
  const arrangement = {
    mode: gym.platform_commission_mode,
    pct: gym.platform_commission_pct,
    fixed: gym.platform_commission_fixed_amount,
  };
  const rate = arrangementLabel(arrangement);
  const estimated = estimatedCommission(arrangement, {
    gmv: memberGmv,
    payments: paidPays.length,
    paymentEquivalents: paidPays.reduce((sum, p) => {
      const amounts = paymentAmounts(p);
      return sum + (amounts.gross > 0 ? amounts.net / amounts.gross : 0);
    }, 0),
  });

  const platPaid = (platPay ?? []).filter((p) => String(p.payment_status ?? '') === 'successful');
  const platCollected = platPaid.reduce((s, p) => s + paymentAmounts(p).net, 0);

  const pendingPayouts = unpaidPayouts ?? [];
  const pendingPayoutTotal = pendingPayouts.reduce((s, p) => s + Number(p.amount ?? 0), 0);

  // Names for the staff / payout / audit lists. profiles is readable
  // cross-tenant for a platform admin (can_see_profile), same as
  // /superadmin/members.
  const peopleIds = [...new Set([
    ...staff.map((s) => s.user_id),
    ...(audit ?? []).map((a) => a.actor_id),
    ...(payouts ?? []).map((p) => p.instructor_id),
  ].filter((v): v is string => !!v))];
  const { data: people } = peopleIds.length
    ? await load(supabase.from('profiles').select('id, full_name, email').in('id', peopleIds))
    : { data: [] as { id: string; full_name: string | null; email: string | null }[] };
  const personById = new Map((people ?? []).map((p) => [p.id, p]));
  const nameOf = (uid: string | null) => {
    if (!uid) return '—';
    const p = personById.get(uid);
    return p?.full_name?.trim() || p?.email || `${uid.slice(0, 8)}…`;
  };

  const state = gymBillingState(gym);
  const billing = BILLING_BADGE[state];
  const suspended = gym.status === 'suspended';
  const tier = isPlanTier(gym.subscription_plan ?? '') ? (gym.subscription_plan as PlanTier) : null;
  const cycle = normalizeCycle(gym.subscription_billing_cycle);
  const planName = tier ? PLATFORM_PLANS[tier].name : null;
  // Normalised to a month so this gym is comparable with the platform-wide MRR
  // on /superadmin/revenue, which does the same.
  const platformMrr = state === 'active' && tier ? monthlyEquivalentKobo(tier, cycle) / 100 : 0;
  const host = `${gym.slug}.${ROOT_DOMAIN}`;

  const KPIS = [
    { icon: Users, fg: '#11d18b', bg: '#11d18b1f', val: String(listedMembers ?? 0), lbl: `Members · ${summary === null ? '' : `${summary.activeAccess} active · `}${newMembers30 ?? 0} joined in 30d` },
    { icon: Coins, fg: '#4080ff', bg: '#4080ff1f', val: memberMrr === null ? '—' : fmtNaira(memberMrr), lbl: 'Member MRR (the gym’s own)' },
    { icon: Activity, fg: '#c6f24e', bg: '#c6f24e24', val: String(checkIns30 ?? 0), lbl: 'Check-ins · last 30 days' },
    { icon: Wallet, fg: '#ffb020', bg: '#ffb0201f', val: fmtNaira(platformMrr), lbl: planName ? `Platform MRR · ${planName}` : 'Platform MRR · no plan' },
  ];

  const profileRows: { icon: typeof Mail; label: string; value: string | null }[] = [
    { icon: Mail, label: 'Email', value: gym.email },
    { icon: Phone, label: 'Phone', value: gym.phone },
    { icon: MapPin, label: 'Address', value: [gym.address, gym.city, gym.state].filter(Boolean).join(', ') || null },
    { icon: Globe, label: 'Website', value: gym.website },
    { icon: BadgeCheck, label: 'Member code', value: gym.member_code },
    { icon: Clock, label: 'Timezone', value: gym.timezone },
    { icon: Coins, label: 'Currency', value: gym.currency },
    { icon: Users, label: 'Member cap', value: gym.max_members ? String(gym.max_members) : 'Unlimited' },
    { icon: Layers, label: 'Floor capacity', value: extra.capacity ? `${extra.capacity} people` : null },
    { icon: Dumbbell, label: 'Instructor revenue share', value: `${Number(gym.instructor_revenue_share_pct ?? 0)}%` },
    { icon: ShieldCheck, label: 'Member freeze', value: gym.member_freeze_enabled ? 'Enabled' : 'Disabled' },
    { icon: CalendarDays, label: 'Created', value: gym.created_at ? fmtDate(gym.created_at) : null },
  ].filter((r) => r.value);

  // What still stands between this gym and a public page worth linking to.
  // Every item maps to a real column or table — nothing is inferred.
  const readiness: { label: string; done: boolean; hint: string }[] = [
    { label: 'Logo', done: !!gym.logo_url, hint: 'Settings → Branding' },
    { label: 'Hero image', done: !!gym.hero_image_url, hint: 'Settings → Branding' },
    { label: 'Tagline', done: !!gym.tagline, hint: 'One line under the gym name' },
    { label: 'Description', done: !!gym.description, hint: 'Used for SEO and the About section' },
    { label: 'Accent colour', done: !!extra.accent_color, hint: 'Falls back to GymFlow emerald' },
    { label: 'Address', done: !!gym.address, hint: 'Powers the map and directions link' },
    { label: 'Opening hours', done: (hoursCount ?? 0) > 0, hint: 'Drives the open/closed pill' },
    { label: 'Membership plans', done: planList.some((p) => p.is_active !== false), hint: 'The pricing section is hidden without one' },
    { label: 'Training zones', done: (zoneCount ?? 0) > 0, hint: 'Zones section is hidden without any' },
    { label: 'Floor capacity', done: extra.capacity != null, hint: 'Live-occupancy bar is hidden without it' },
    { label: 'Day pass price', done: extra.day_pass_price != null, hint: 'Optional hero fact' },
    { label: 'Payouts connected', done: !!gym.paystack_subaccount_code, hint: 'GymFlow holds online payments until then' },
  ];
  const readyCount = readiness.filter((r) => r.done).length;

  return (
    <>
      <Link href={sa('/gyms')} className="back-link"><ArrowLeft strokeWidth={2} size={16} /> Back to gyms</Link>

      <div className="mdh">
        <span className="gf-avatar gf-avatar-xl" style={gym.logo_url ? { overflow: 'hidden', padding: 0 } : undefined}>
          {gym.logo_url
            ? <Image src={gym.logo_url} alt="" width={70} height={70} style={{ objectFit: 'cover', width: '100%', height: '100%' }} />
            : initialsOf(gym.name, 'G')}
        </span>
        <div className="mdh-id">
          <div className="mdh-name">
            <h1>{gym.name}</h1>
            <span className={`gf-badge ${billing[0]}`}><span className="gf-dot" />{billing[1]}</span>
            {suspended && <span className="gf-badge gf-badge-danger">Suspended by platform</span>}
            {planName && <span className="gf-badge gf-badge-brand">{planName}</span>}
          </div>
          <div className="mdh-meta">
            <span><Globe strokeWidth={1.8} size={14} /> {host}</span>
            {gym.city && <span><MapPin strokeWidth={1.8} size={14} /> {gym.city}{gym.state ? `, ${gym.state}` : ''}</span>}
            {gym.created_at && <span><CalendarDays strokeWidth={1.8} size={14} /> Joined {fmtDate(gym.created_at)}</span>}
          </div>
        </div>
        <div className="mdh-actions">
          <a className="gf-btn gf-btn-secondary gf-btn-sm" href={`/g/${gym.slug}`} target="_blank" rel="noreferrer">
            <ExternalLink strokeWidth={1.9} size={15} /> Public page
          </a>
          {gym.email && <a className="gf-btn gf-btn-secondary gf-btn-sm" href={`mailto:${gym.email}`}><Mail strokeWidth={1.9} size={15} /> Email owner</a>}
        </div>
      </div>

      <section className="kpis" style={figureFit(...KPIS.map((k) => k.val))}>
        {KPIS.map((k) => { const Icon = k.icon; return (
          <div className="kpi" key={k.lbl}>
            <div className="kpi-top"><div className="kpi-ic" style={{ background: k.bg, color: k.fg }}><Icon strokeWidth={1.9} /></div></div>
            <div className="kpi-val">{k.val}</div>
            <div className="kpi-lbl">{k.lbl}</div>
          </div>
        ); })}
      </section>

      <GymControls
        gymId={gym.id}
        gymName={gym.name ?? 'this gym'}
        suspended={suspended}
        plan={gym.subscription_plan ?? null}
        subscriptionStatus={gym.subscription_status ?? 'trial'}
      />

      <div className="md-grid">
        <div className="md-col">
          <div className="panel">
            <div className="panel-h"><div><h2>GymFlow subscription</h2><div className="sub">What this gym pays the platform</div></div></div>
            <div className="md-sub-top">
              <div><strong>{planName ?? 'No plan'}</strong><small>{state === 'trial' ? 'Nothing to pay during the trial' : planName ? `${fmtNaira(planAmountKobo(tier!, cycle) / 100)} ${CYCLE_SUFFIX[cycle]}` : 'Not subscribed'}</small></div>
              <span className={`gf-badge ${billing[0]}`}>{billing[1]}</span>
            </div>
            <div className="md-sub-rows">
              <div><span>Trial ends</span><b>{gym.trial_ends_at ? fmtDate(gym.trial_ends_at) : '—'}</b></div>
              <div><span>Paid through</span><b>{gym.subscription_current_period_end ? fmtDate(gym.subscription_current_period_end) : '—'}</b></div>
              <div><span>Net collected all-time</span><b className="naira">{fmtNaira(platCollected)}</b></div>
              <div><span>Paystack subscription</span><b>{gym.paystack_subscription_code ? 'Linked' : 'Not linked'}</b></div>
            </div>
            {platPay?.length ? (
              <div className="tbl-scroll" tabIndex={0} role="region" aria-label="Platform payments" style={{ marginTop: 14 }}>
                <table className="tbl">
                  <thead><tr><th>Period</th><th>Plan</th><th>Status</th><th className="pin" style={{ textAlign: 'right' }}>Amount</th></tr></thead>
                  <tbody>
                    {platPay.slice(0, 12).map((p) => {
                      const amounts = paymentAmounts(p);
                      return <tr key={p.id}>
                        <td><div className="cell-2"><strong>{fmtDate(p.billing_period_start ?? p.created_at)}</strong><small title={p.paystack_reference ?? undefined}>{p.paystack_reference ?? '—'}</small></div></td>
                        <td style={{ textTransform: 'capitalize' }}>{p.plan ?? '—'}</td>
                        <td><span className={`gf-badge ${amounts.refundState !== 'none' ? 'gf-badge-warning' : p.payment_status === 'successful' ? 'gf-badge-success' : 'gf-badge-danger'}`}>{paymentStatusLabel(p)}</span></td>
                        <td className="naira pin" style={{ textAlign: 'right' }}><div className="cell-2" style={{ alignItems: 'flex-end' }}><strong>{fmtNaira(amounts.net)}</strong>{amounts.refunded > 0 && <small>{fmtNaira(amounts.refunded)} refunded</small>}</div></td>
                      </tr>;
                    })}
                  </tbody>
                </table>
                {platPay.length > 12 && <div className="md-sub-hist">Showing 12 of {platPay.length}</div>}
              </div>
            ) : (
              <div className="md-sub-hist">No platform charges on record yet.</div>
            )}
          </div>

          <div className="panel">
            <div className="panel-h">
              <div><h2>Commission &amp; payouts</h2><div className="sub">The platform’s cut of member payments</div></div>
            </div>
            <div className="md-sub-rows" style={{ marginBottom: 14 }}>
              {/* Not wrapped in <b> like its neighbours: .md-sub-rows b sets the
                  display font and weight, which the editor's `font: inherit`
                  input would then pick up (and a <form> inside <b> is invalid
                  nesting anyway). */}
              <div><span>Commission rate</span><CommissionEditor gymId={gym.id} pct={Number(gym.platform_commission_pct ?? 0)} mode={gym.platform_commission_mode === 'fixed' ? 'fixed' : 'percentage'} fixed={Number(gym.platform_commission_fixed_amount ?? 0)} splitting={Boolean(gym.paystack_subaccount_code)} /></div>
              <div>
                <span>{commissionRows.length ? `Refund-adjusted commission estimate · ${commissionRows.length} payment${commissionRows.length === 1 ? '' : 's'}` : 'Refund-adjusted commission estimate'}</span>
                <b className="naira">{commissionRows.length ? fmtNaira(commissionEarned) : '—'}</b>
              </div>
              {unrecordedPays > 0 && (
                <div>
                  <span>Taken before this was recorded</span>
                  <b style={{ fontWeight: 500, fontSize: '0.76rem', lineHeight: 1.4 }}>
                    {unrecordedPays} payment{unrecordedPays === 1 ? '' : 's'} predate{unrecordedPays === 1 ? 's' : ''} per-payment
                    commission records. {splitLive
                      ? `At today’s ${rate} that would be about ${fmtNaira(estimated)} across all ${paidPays.length} payments — an estimate only, since the arrangement may have changed since.`
                      : 'The rate they settled on is not recoverable — Paystack keeps no per-charge history of it.'}
                  </b>
                </div>
              )}
              <div><span>Paystack subaccount</span><b>{splitLive ? 'Connected' : 'Not connected'}</b></div>
              {splitLive && (
                <div>
                  <span>Last checked with Paystack</span>
                  <b style={{ fontWeight: 500, fontSize: '0.76rem', lineHeight: 1.4 }}>
                    {gym.paystack_sync_error
                      ? <span style={{ color: 'var(--gf-danger)' }}>Problem: {gym.paystack_sync_error}. GymFlow tries again every 15 minutes.</span>
                      : gym.paystack_sync_checked_at ? `In order · ${fmtDateTime(gym.paystack_sync_checked_at)}` : 'Not checked yet'}
                  </b>
                </div>
              )}
              {!splitLive && (
                <div>
                  <span>Why no commission?</span>
                  <b style={{ fontWeight: 500, fontSize: '0.76rem', lineHeight: 1.4 }}>
                    This gym hasn’t connected payouts, so member payments have no Paystack split — the full amount
                    settles into GymFlow’s account and this gym is owed its share, rather than GymFlow earning {rate}.
                  </b>
                </div>
              )}
              <div><span>Pending instructor payouts</span><b className="naira">{pendingPayouts.length ? `${fmtNaira(pendingPayoutTotal)} · ${pendingPayouts.length}` : 'None'}</b></div>
            </div>
            {accounts.length ? (
              <div className="infolist">
                {accounts.map((a) => (
                  <div className="info-row" key={a.id}>
                    <span className="info-ic"><Landmark strokeWidth={1.8} size={16} /></span>
                    <span className="info-lbl">{a.bank_name ?? 'Bank'}{a.is_active ? '' : ' (inactive)'}</span>
                    <span className="info-val">{maskAccount(a.account_number)} · {a.verified ? 'Verified' : 'Unverified'}</span>
                  </div>
                ))}
              </div>
            ) : (
              <div className="md-sub-hist">No payout account on file.</div>
            )}
          </div>

          <div className="panel">
            <div className="panel-h"><div><h2>Gym profile</h2><div className="sub">Settings the gym controls itself</div></div></div>
            <div className="infolist">
              {profileRows.map((r) => { const Icon = r.icon; return (
                <div className="info-row" key={r.label}>
                  <span className="info-ic"><Icon strokeWidth={1.8} size={16} /></span>
                  <span className="info-lbl">{r.label}</span>
                  <span className="info-val">{r.value}</span>
                </div>
              ); })}
            </div>
          </div>

          <div className="panel">
            <div className="panel-h">
              <div><h2>Public page readiness</h2><div className="sub">{readyCount} of {readiness.length} complete</div></div>
              <a className="gf-btn gf-btn-secondary gf-btn-sm" href={`/g/${gym.slug}`} target="_blank" rel="noreferrer"><ExternalLink strokeWidth={1.9} size={14} /> View</a>
            </div>
            <div className="infolist">
              {readiness.map((r) => (
                <div className="info-row" key={r.label}>
                  <span className="info-ic" style={{ color: r.done ? 'var(--gf-success)' : 'var(--gf-text-muted)' }}>
                    {r.done ? <Check strokeWidth={2.4} size={16} /> : <X strokeWidth={2.2} size={16} />}
                  </span>
                  <span className="info-lbl">{r.label}</span>
                  <span className="info-val" style={{ color: r.done ? 'var(--gf-text-secondary)' : 'var(--gf-text-muted)', fontWeight: 400 }}>
                    {r.done ? 'Set' : r.hint}
                  </span>
                </div>
              ))}
            </div>
          </div>
        </div>

        <div className="md-col">
          <div className="panel">
            <div className="panel-h">
              <div><h2>Team</h2><div className="sub">{staff.length} active staff member{staff.length === 1 ? '' : 's'}</div></div>
            </div>
            {staff.length ? (
              <div className="tbl-scroll" tabIndex={0} role="region" aria-label="Team table">
                <table className="tbl">
                  <thead><tr><th>Name</th><th>Role</th><th style={{ textAlign: 'right' }}>Since</th></tr></thead>
                  <tbody>
                    {staff.map((s) => (
                      <tr key={`${s.user_id}-${s.role}`}>
                        <td><div className="who"><span className="gf-avatar gf-avatar-sm">{initialsOf(nameOf(s.user_id))}</span><div><strong>{nameOf(s.user_id)}</strong><small>{personById.get(s.user_id)?.email ?? ''}</small></div></div></td>
                        <td>{roleLabel(s.role)}</td>
                        <td style={{ textAlign: 'right', color: 'var(--gf-text-muted)' }}>{fmtDate(s.joined_at ?? s.created_at)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            ) : (
              <div className="empty sm"><div className="eic"><Users strokeWidth={1.6} /></div><h2>No staff linked</h2><p>Nobody can sign in to this gym’s console yet.</p></div>
            )}
          </div>

          <div className="panel">
            <div className="panel-h">
              <div><h2>Catalogue</h2><div className="sub">What members can buy and book</div></div>
            </div>
            <div className="md-sub-rows" style={{ marginBottom: planList.length ? 14 : 0 }}>
              <div><span>Membership plans</span><b>{planList.length}</b></div>
              <div><span>Active classes</span><b>{classCount ?? 0}</b></div>
              <div><span>Training zones</span><b>{zoneCount ?? 0}</b></div>
              <div><span>Day pass</span><b className="naira">{extra.day_pass_price != null ? fmtNaira(Number(extra.day_pass_price)) : '—'}</b></div>
            </div>
            {planList.length ? (
              <div className="tbl-scroll" tabIndex={0} role="region" aria-label="Catalogue table">
                <table className="tbl">
                  <thead><tr><th>Plan</th><th>Length</th><th className="pin" style={{ textAlign: 'right' }}>Price</th></tr></thead>
                  <tbody>
                    {planList.map((p) => (
                      <tr key={p.id}>
                        <td><strong>{p.name}</strong>{p.is_active === false && <small style={{ color: 'var(--gf-text-muted)', display: 'block' }}>Inactive</small>}</td>
                        <td style={{ color: 'var(--gf-text-secondary)' }}>{planLength(p)}</td>
                        <td className="naira pin" style={{ textAlign: 'right' }}>{fmtNaira(Number(p.price ?? 0))}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            ) : (
              <div className="empty sm"><div className="eic"><Dumbbell strokeWidth={1.6} /></div><h2>No plans yet</h2><p>Members can’t subscribe until this gym prices a plan.</p></div>
            )}
          </div>

          <div className="panel">
            <div className="panel-h">
              <div><h2>Member payments</h2><div className="sub">{fmtNaira(memberGmv)} net collected · {paidPays.length} payment{paidPays.length === 1 ? '' : 's'}</div></div>
            </div>
            {pays.length ? (
              <div className="tbl-scroll" tabIndex={0} role="region" aria-label="Member payments table">
                <table className="tbl">
                  <thead><tr><th>Date</th><th>Plan</th><th>Status</th><th className="pin" style={{ textAlign: 'right' }}>Amount</th></tr></thead>
                  <tbody>
                    {pays.map((p) => {
                      const paid = PAID.has(String(p.status ?? p.payment_status ?? '').toLowerCase());
                      const amounts = paymentAmounts(p);
                      return (
                        <tr key={p.id}>
                          <td><div className="cell-2"><strong>{fmtDate(p.payment_date ?? p.created_at)}</strong><small title={p.paystack_reference ?? undefined}>{p.paystack_reference ?? (p.payment_method ? paymentMethodLabel(p.payment_method) : '—')}</small></div></td>
                          <td>{p.plan_id ? planById.get(p.plan_id)?.name ?? '—' : '—'}</td>
                          <td><span className={`gf-badge ${amounts.refundState !== 'none' ? 'gf-badge-warning' : paid ? 'gf-badge-success' : 'gf-badge-danger'}`}>{paymentStatusLabel(p)}</span></td>
                          <td className="naira pin" style={{ textAlign: 'right' }}><div className="cell-2" style={{ alignItems: 'flex-end' }}><strong>{fmtNaira(amounts.net)}</strong>{amounts.refunded > 0 && <small>{fmtNaira(amounts.refunded)} refunded</small>}</div></td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
                {(paymentCount ?? 0) > pays.length && <div className="md-sub-hist">Showing {pays.length} of {paymentCount}</div>}
              </div>
            ) : (
              <div className="empty sm"><div className="eic"><CreditCard strokeWidth={1.6} /></div><h2>No member payments</h2><p>Nothing has been collected through this gym yet.</p></div>
            )}
          </div>

          <div className="panel">
            <div className="panel-h">
              <div><h2>Instructor payouts</h2><div className="sub">{pendingPayouts.length ? `${pendingPayouts.length} not paid yet · the gym approves and pays these` : 'Nothing waiting'}</div></div>
            </div>
            {payouts?.length ? (
              <div className="tbl-scroll" tabIndex={0} role="region" aria-label="Instructor payouts table">
                <table className="tbl">
                  <thead><tr><th>Instructor</th><th>Requested</th><th>Status</th><th className="pin" style={{ textAlign: 'right' }}>Amount</th></tr></thead>
                  <tbody>
                    {payouts.map((p) => {
                      const b = PAYOUT_BADGE[p.status ?? ''] ?? ['gf-badge-neutral', String(p.status ?? '—')];
                      return (
                        <tr key={p.id}>
                          <td><strong>{nameOf(p.instructor_id)}</strong></td>
                          <td style={{ color: 'var(--gf-text-muted)' }}>{fmtDate(p.requested_at)}</td>
                          <td><span className={`gf-badge ${b[0]}`}>{b[1]}</span></td>
                          <td className="naira pin" style={{ textAlign: 'right' }}>{fmtNaira(Number(p.amount ?? 0))}</td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            ) : (
              <div className="empty sm"><div className="eic"><Wallet strokeWidth={1.6} /></div><h2>No payout requests</h2><p>Instructors at this gym haven’t requested a payout.</p></div>
            )}
          </div>

          <div className="panel">
            <div className="panel-h">
              <div><h2>Support</h2><div className="sub">{openTickets ? `${openTickets} open` : 'No open tickets linked to this gym'}</div></div>
              <Link href={sa(`/support?${new URLSearchParams({ q: gym.name })}`)} className="gf-btn gf-btn-secondary gf-btn-sm" style={{ textDecoration: 'none' }}>Search inbox</Link>
            </div>
            {tickets?.length ? (
              <div className="infolist">
                {tickets.map((t) => {
                  const b = TICKET_BADGE[t.status] ?? ['gf-badge-neutral', t.status];
                  return (
                    <div className="info-row" key={t.id} style={{ gridTemplateColumns: '22px 1fr auto' }}>
                      <span className="info-ic"><LifeBuoy strokeWidth={1.8} size={16} /></span>
                      <span><strong style={{ fontWeight: 600 }}>{t.subject}</strong><small style={{ display: 'block', color: 'var(--gf-text-muted)', fontSize: '0.72rem' }}>{fmtDateTime(t.created_at)} · {t.priority}</small></span>
                      <span className={`gf-badge ${b[0]}`}>{b[1]}</span>
                    </div>
                  );
                })}
              </div>
            ) : (
              <div className="empty sm"><div className="eic"><LifeBuoy strokeWidth={1.6} /></div><h2>No linked tickets</h2><p>Messages from the contact form aren’t linked to a gym. Search the inbox for this gym’s name instead.</p></div>
            )}
          </div>

          <div className="panel">
            <div className="panel-h">
              <div><h2>Audit trail</h2><div className="sub">Most recent activity on this gym</div></div>
              <Link href={sa('/audit')} className="gf-btn gf-btn-secondary gf-btn-sm" style={{ textDecoration: 'none' }}>Full log</Link>
            </div>
            {audit?.length ? (
              <div className="infolist">
                {audit.map((a) => (
                  <div className="info-row" key={a.id} style={{ gridTemplateColumns: '22px 1fr auto' }}>
                    <span className="info-ic"><ScrollText strokeWidth={1.8} size={16} /></span>
                    <span>
                      <strong style={{ fontWeight: 600 }}>{auditActionLabel(a.action)}</strong>
                      <small style={{ display: 'block', color: 'var(--gf-text-muted)', fontSize: '0.72rem' }}>{auditTableLabel(a.table_name)} · {a.actor_id ? nameOf(a.actor_id) : 'System'}</small>
                    </span>
                    <span style={{ color: 'var(--gf-text-muted)', fontSize: '0.74rem', whiteSpace: 'nowrap' }}>{fmtDateTime(a.created_at)}</span>
                  </div>
                ))}
              </div>
            ) : (
              <div className="empty sm"><div className="eic"><Building2 strokeWidth={1.6} /></div><h2>Nothing logged</h2><p>Audited actions on this gym appear here.</p></div>
            )}
          </div>
        </div>
      </div>
    </>
  );
}
