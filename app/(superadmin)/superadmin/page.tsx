import Link from 'next/link';
import { AlertTriangle, Building2, Repeat, Users, UserPlus, ArrowRight, Banknote } from 'lucide-react';
import { GymTable } from '@/components/superadmin/gym-table';
import { requirePlatformAdmin } from '@/lib/auth/dal';
import { createClient } from '@/lib/supabase/server';
import { loadAll } from '@/lib/load';
import { paystackInTestMode } from '@/lib/paystack';
import { fmtNaira, fmtDate, figureFit } from '@/lib/format';
import { sa } from '@/lib/superadmin-path';
import { monthLabel, parseRevenueSummary } from '@/lib/platform-revenue';
import { parsePlatformGymSummary, type ReportingRpcClient } from '@/lib/reporting';

export const metadata = { title: 'Platform overview' };
export const dynamic = 'force-dynamic';
export const maxDuration = 60;

const PAID = ['success', 'successful', 'completed', 'paid'];

const GYM_FILTERS = [['all', 'All'], ['active', 'Active'], ['trial', 'Trial'], ['past_due', 'Past due']] as const;

export default async function SuperOverview({ searchParams }: { searchParams: Promise<{ f?: string }> }) {
  await requirePlatformAdmin();
  const sp = await searchParams;
  const gymFilter = GYM_FILTERS.find(([k]) => k === sp.f)?.[0] ?? 'all';
  const supabase = await createClient();

  const rpc = supabase as unknown as ReportingRpcClient;
  const [gymSummaryRes, revenueRes, { data: recent }] = await loadAll([
    rpc.rpc('platform_gym_summary'),
    rpc.rpc('platform_revenue_summary', { p_months: 12 }),
    supabase.from('payments').select('amount, payment_date, gym_id, status, gyms(name)').in('status', PAID).order('payment_date', { ascending: false }).limit(5),
  ]);
  const gymSummary = parsePlatformGymSummary(gymSummaryRes.data);
  const { gyms, activeGyms, trialGyms: trial, pastDueGyms: pastDue, members, activeSubscriptions: activeSubs } = gymSummary;

  // Trailing-12-month revenue series, summed in Postgres (a fetched row list is
  // capped at PostgREST's max-rows).
  const months = parseRevenueSummary(revenueRes.data).memberMonthly.map((m) => ({ label: monthLabel(m.month), total: m.total }));
  const trailingTotal = months.reduce((s, m) => s + m.total, 0);
  const maxT = Math.max(1, ...months.map((m) => m.total));
  const pts = months.map((m, i) => `${(i / (months.length - 1)) * 600},${150 - (m.total / maxT) * 138}`).join(' ');

  const KPIS = [
    { icon: Building2, fg: '#11d18b', bg: '#11d18b1f', val: String(activeGyms), lbl: 'Active gyms' },
    { icon: Users, fg: '#4080ff', bg: '#4080ff1f', val: String(members ?? 0), lbl: 'Members platform-wide' },
    { icon: Repeat, fg: '#a8d92e', bg: '#c6f24e1f', val: String(activeSubs ?? 0), lbl: 'Active subscriptions' },
    { icon: Banknote, fg: '#ffb020', bg: '#ffb0201f', val: fmtNaira(trailingTotal), lbl: 'Member payments (12 mo)' },
  ];

  return (
    <>
      <div className="hdr">
        <div><span className="pill-plat">Platform overview</span><h1>{gyms} gym{gyms === 1 ? '' : 's'} running on GymFlow</h1><p>{members ?? 0} member{members === 1 ? '' : 's'} · {activeSubs ?? 0} active subscription{activeSubs === 1 ? '' : 's'} platform-wide</p></div>
        <Link className="gf-btn gf-btn-primary" href={sa('/onboard')}><UserPlus strokeWidth={1.9} size={16} /> Onboard a gym</Link>
      </div>

      {paystackInTestMode() && (
        <div className="panel" role="note" style={{ display: 'flex', gap: 12, alignItems: 'flex-start', marginBottom: 16, background: 'var(--gf-warning-soft)' }}>
          <AlertTriangle strokeWidth={1.9} size={20} style={{ color: 'var(--gf-warning)', flexShrink: 0, marginTop: 2 }} />
          <div>
            <strong>Payments are in test mode</strong>
            <p style={{ margin: '4px 0 0', fontSize: '0.88rem' }}>No real money moves, a test card buys a membership, and gyms can check only three bank accounts a day between them. To take real payments, put Paystack’s live secret key in Vercel as PAYSTACK_SECRET_KEY and redeploy. <Link className="link" href={sa('/settings')}>Payment settings</Link></p>
          </div>
        </div>
      )}

      <section className="kpis" style={figureFit(...KPIS.map((k) => k.val))}>
        {KPIS.map((k) => { const Icon = k.icon; return (
          <div className="kpi" key={k.lbl}>
            <div className="kpi-top"><div className="kpi-ic" style={{ background: k.bg, color: k.fg }}><Icon strokeWidth={1.9} /></div></div>
            <div className="kpi-val">{k.val}</div><div className="kpi-lbl">{k.lbl}</div>
          </div>
        ); })}
      </section>

      <section className="grid">
        <div className="panel">
          <div className="panel-h"><div><h2>Member payments</h2><div className="sub">Trailing 12 months · {fmtNaira(trailingTotal)}</div></div><Link className="link" href={sa('/revenue')}>Revenue report <ArrowRight strokeWidth={2} /></Link></div>
          <svg viewBox="0 0 600 170" className="area" preserveAspectRatio="none" aria-hidden>
            <polyline points={pts} fill="none" stroke="#11d18b" strokeWidth="3" strokeLinecap="round" strokeLinejoin="round" />
          </svg>
          <div style={{ display: 'flex', justifyContent: 'space-between', color: 'var(--gf-text-muted)', fontSize: '0.68rem', fontWeight: 600, marginTop: 8 }}>
            {months.filter((_, i) => i % 2 === 0).map((m, i) => <span key={i}>{m.label}</span>)}
          </div>
        </div>
        <div className="panel">
          <div className="panel-h"><div><h2>Recent activity</h2><div className="sub">Latest payments</div></div><Link className="link" href={sa('/audit')}>Audit log <ArrowRight strokeWidth={2} /></Link></div>
          {(recent ?? []).length === 0 ? (
            <div className="empty sm"><h2>No activity yet</h2><p>Payments across gyms will appear here.</p></div>
          ) : (recent ?? []).map((a, i) => (
            <div className="act-row" key={i}><div className="ic" style={{ background: 'var(--gf-success-soft)', color: 'var(--gf-success)' }}><Banknote strokeWidth={1.9} /></div><div className="m"><strong>{fmtNaira(Number(a.amount ?? 0))} received</strong><small>{(a as unknown as { gyms: { name: string } | null }).gyms?.name ?? 'Gym'}</small></div><span className="t">{fmtDate(a.payment_date)}</span></div>
          ))}
        </div>
      </section>

      <div className="panel">
        <div className="panel-h">
          <div><h2>Gyms</h2><div className="sub">{gyms} total · {trial} on trial · {pastDue} past due</div></div>
          <div className="chips">
            {GYM_FILTERS.map(([k, label]) => (
              <Link key={k} href={k === 'all' ? sa() : sa(`?f=${k}`)} className={gymFilter === k ? 'gf-chip active' : 'gf-chip'} style={{ textDecoration: 'none' }}>{label}</Link>
            ))}
          </div>
        </div>
        <GymTable status={gymFilter} />
      </div>
    </>
  );
}
