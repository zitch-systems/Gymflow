import Link from 'next/link';
import { Repeat, Users, CreditCard, Check, Pencil, PlusCircle, UserRoundCheck } from 'lucide-react';
import { requireStaff, MANAGER_ROLES } from '@/lib/auth/dal';
import { createClient } from '@/lib/supabase/server';
import { loadAll } from '@/lib/load';
import { fmtNaira, figureFit } from '@/lib/format';
import { monthlyRecurring, planLength, planPeriodLabel, renewsEvery } from '@/lib/plan-duration';
import { offersTrainer, trainerAddonPrice } from '@/lib/plan-addon';
import { parseGymReportingSummary, type ReportingRpcClient } from '@/lib/reporting';

export const metadata = { title: 'Pricing & plans' };

export default async function AdminPricing() {
  const { gym } = await requireStaff(MANAGER_ROLES);
  const supabase = await createClient();

  // The members come from the same count as the dashboard and the members page.
  // This page used to count every row marked 'active', and that mark stays on
  // after a membership ends, so people who had left kept adding to the figures.
  const [{ data: plans }, { data: summary }] = await loadAll([
    supabase.from('membership_plans').select('id, name, price, duration_days, duration_months, description, is_active, features, trainer_addon_enabled, trainer_addon_price').eq('gym_id', gym.id).order('price', { ascending: true }),
    (supabase as unknown as ReportingRpcClient).rpc('gym_reporting_summary', { p_gym_id: gym.id }),
  ]);
  const { activeAccess, planMix } = parseGymReportingSummary(summary);
  const membersOn = new Map(planMix.map((m) => [m.planId, m.total]));

  const rows = (plans ?? []).map((p) => {
    const members = membersOn.get(p.id) ?? 0;
    const perMember = monthlyRecurring(Number(p.price), p);
    return { ...p, members, perMember, mrr: perMember * members };
  });
  const mrrTotal = rows.reduce((s, r) => s + r.mrr, 0);
  // Averaged over the members who bring in that money. Someone on a day pass
  // adds nothing to it and would only pull the average down.
  const payingMonthly = rows.reduce((s, r) => s + (r.perMember > 0 ? r.members : 0), 0);
  const arpu = payingMonthly > 0 ? mrrTotal / payingMonthly : 0;
  const popularId = rows.reduce<{ id: string | null; n: number }>((best, r) => (r.members > best.n ? { id: r.id, n: r.members } : best), { id: null, n: -1 }).id;

  return (
    <>
      <div className="page-h">
        <div><h1>Pricing &amp; plans</h1><p>{rows.length} plan{rows.length === 1 ? '' : 's'} · {fmtNaira(Math.round(mrrTotal))} monthly recurring</p></div>
        <Link href="/admin/pricing/new" className="gf-btn gf-btn-primary" style={{ textDecoration: 'none' }}><PlusCircle strokeWidth={1.9} size={16} /> Add plan</Link>
      </div>

      <section className="kpis k3" style={figureFit(fmtNaira(Math.round(mrrTotal)), fmtNaira(Math.round(arpu)))}>
        <div className="kpi"><div className="kpi-top"><div className="kpi-ic" style={{ background: '#c6f24e1f', color: '#a8d92e' }}><Repeat strokeWidth={1.9} /></div></div><div className="kpi-val">{fmtNaira(Math.round(mrrTotal))}</div><div className="kpi-lbl">Monthly recurring</div></div>
        <div className="kpi"><div className="kpi-top"><div className="kpi-ic" style={{ background: '#11d18b1f', color: '#11d18b' }}><Users strokeWidth={1.9} /></div></div><div className="kpi-val">{activeAccess}</div><div className="kpi-lbl">Active members</div></div>
        <div className="kpi"><div className="kpi-top"><div className="kpi-ic" style={{ background: '#4080ff1f', color: '#4080ff' }}><CreditCard strokeWidth={1.9} /></div></div><div className="kpi-val">{fmtNaira(Math.round(arpu))}</div><div className="kpi-lbl">Avg per member a month</div></div>
      </section>

      {rows.length === 0 ? (
        <div className="panel"><div className="empty"><div className="eic"><CreditCard strokeWidth={1.6} /></div><h2>No plans yet</h2><p>Create a membership plan to start taking subscriptions.</p><Link href="/admin/pricing/new" className="gf-btn gf-btn-primary gf-btn-sm" style={{ textDecoration: 'none', marginTop: 14 }}><PlusCircle strokeWidth={1.9} size={15} /> Add your first plan</Link></div></div>
      ) : (
        <div className="plans" style={figureFit(...rows.map((p) => fmtNaira(Number(p.price))))}>
          {rows.map((p) => {
            const feats = Array.isArray(p.features) ? (p.features as string[]) : [];
            const renews = renewsEvery(p);
            const pop = p.id === popularId && p.members > 0;
            return (
              <div className={`plan${pop ? ' pop' : ''}`} key={p.id}>
                <div className="plan-top">
                  <span className="nm">{p.name}{pop && <span className="gf-badge gf-badge-brand" style={{ marginLeft: 6 }}>Popular</span>}</span>
                  <Link href={`/admin/pricing/${p.id}/edit`} className="icon-btn" style={{ width: 32, height: 32 }} aria-label="Edit plan"><Pencil strokeWidth={1.9} /></Link>
                </div>
                <div className="amt">{fmtNaira(Number(p.price))}<small>{planPeriodLabel(p)}</small></div>
                <div className="desc">{p.description || `Covers ${planLength(p)}`}</div>
                {offersTrainer(p) && (
                  // What members are actually offered on top of the headline
                  // price. Without it the card claims a price this plan can be
                  // bought at, which stops being the whole story the moment the
                  // add-on is switched on.
                  <div className="plan-addon">
                    <UserRoundCheck size={13} strokeWidth={2} />
                    {trainerAddonPrice(p) > 0
                      ? <>Private trainer <b>+{fmtNaira(trainerAddonPrice(p))}</b> — optional</>
                      : <>Private trainer included — optional</>}
                  </div>
                )}
                <div className="stat">
                  <div><div className="v">{p.members}</div><div className="l">Members</div></div>
                  <div><div className="v">{fmtNaira(Math.round(p.mrr))}</div><div className="l">MRR</div></div>
                </div>
                <ul>
                  {feats.slice(0, 3).map((f, i) => <li key={i}><Check strokeWidth={2.2} /> {f}</li>)}
                  <li><Repeat strokeWidth={2.2} /> {renews ? `Members can auto-renew ${renews}` : 'Paid one period at a time'}</li>
                </ul>
                <div className="acts">
                  <Link href={`/admin/pricing/${p.id}/edit`} className={`gf-btn gf-btn-${pop ? 'primary' : 'secondary'} gf-btn-sm gf-btn-full`} style={{ textDecoration: 'none' }}>Edit plan</Link>
                </div>
              </div>
            );
          })}
          <Link href="/admin/pricing/new" className="addplan" style={{ textDecoration: 'none' }}><div className="in"><PlusCircle strokeWidth={1.6} /><div style={{ fontFamily: 'var(--gf-font-display)', fontWeight: 600, marginTop: 8 }}>Add a new plan</div></div></Link>
        </div>
      )}
    </>
  );
}
