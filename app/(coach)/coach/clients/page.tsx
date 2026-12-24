import Link from 'next/link';
import { Dumbbell, CalendarCheck, AlertTriangle, Banknote, ChevronRight } from 'lucide-react';
import { requireInstructor } from '@/lib/auth/dal';
import { createClient } from '@/lib/supabase/server';
import { load, loadAll } from '@/lib/load';
import { fmtNaira, fmtDate, daysLeft, watDayStartUtc, watMonthStartISO, figureFit } from '@/lib/format';
import { packageEndedOn, packageState } from '@/lib/trainer-package';

export const metadata = { title: 'PT clients · Instructor' };

// Past clients shown under the current ones. Newest first, so older ones drop off.
const ENDED_SHOWN = 20;

export default async function CoachClients() {
  const { user, gym } = await requireInstructor();
  const supabase = await createClient();

  const monthStart = new Date(watDayStartUtc(watMonthStartISO()));
  const monthStartISO = watMonthStartISO();
  const [{ data: subs }, { data: sessions }] = await loadAll([
    // Newest first: one read stops at 1,000, and the clients who are training
    // now must never be the ones cut off.
    supabase.from('instructor_subscriptions')
      .select('id, member_id, status, start_date, end_date, amount_paid, updated_at')
      .eq('instructor_id', user.id).eq('gym_id', gym.id)
      .order('end_date', { ascending: false }),
    supabase.from('instructor_sessions')
      .select('id, scheduled_at')
      .eq('instructor_id', user.id).eq('gym_id', gym.id).gte('scheduled_at', monthStart.toISOString()),
  ]);

  const packs = (subs ?? []).map((s) => ({ ...s, state: packageState(s) }));
  const current = packs.filter((s) => s.state !== 'ended').reverse();
  const active = current.filter((s) => s.state === 'running');
  const expiringSoon = active.filter((s) => s.end_date && daysLeft(s.end_date) <= 7).length;
  // One line per past client, their latest, and none for someone training again.
  const seen = new Set(current.map((s) => s.member_id));
  const ended: typeof packs = [];
  for (const s of packs) {
    if (s.state !== 'ended' || !s.member_id || seen.has(s.member_id)) continue;
    seen.add(s.member_id);
    ended.push(s);
  }
  const endedShown = ended.slice(0, ENDED_SHOWN);
  const ptRevenueMo = (subs ?? []).filter((s) => s.start_date && s.start_date >= monthStartISO).reduce((sum, s) => sum + Number(s.amount_paid ?? 0), 0);

  const ids = [...new Set([...current, ...endedShown].map((s) => s.member_id).filter(Boolean) as string[])];
  const { data: profiles } = ids.length
    ? await load(supabase.from('profiles').select('id, full_name, email').in('id', ids))
    : { data: [] as { id: string; full_name: string | null; email: string | null }[] };
  const nameById = new Map((profiles ?? []).map((p) => [p.id, p.full_name ?? p.email ?? 'Member']));

  const row = (s: typeof packs[number], detail: string) => {
    const nm = s.member_id ? (nameById.get(s.member_id) ?? 'Member') : 'Member';
    return (
      <Link className="cl-row" key={s.id} href={s.member_id ? `/coach/clients/${s.member_id}` : '#'}>
        <span className="gf-avatar gf-avatar-sm">{nm.charAt(0).toUpperCase()}</span>
        <div className="m"><strong>{nm}</strong><small>{detail}</small></div>
        {Number(s.amount_paid) > 0 && <span className="naira">{fmtNaira(Number(s.amount_paid))}</span>}
        <ChevronRight className="chev" strokeWidth={2} size={16} />
      </Link>
    );
  };

  const KPIS = [
    { icon: Dumbbell, fg: '#11d18b', bg: '#11d18b1f', val: String(active.length), lbl: 'Active clients' },
    { icon: CalendarCheck, fg: '#4080ff', bg: '#4080ff1f', val: String((sessions ?? []).length), lbl: 'Sessions this month' },
    { icon: AlertTriangle, fg: '#ffb020', bg: '#ffb0201f', val: String(expiringSoon), lbl: 'Ending within 7 days' },
    { icon: Banknote, fg: '#a8d92e', bg: '#c6f24e1f', val: fmtNaira(ptRevenueMo), lbl: 'PT revenue (mo)' },
  ];

  return (
    <>
      <div className="hdr"><h1>PT clients</h1><p>{active.length} active client{active.length === 1 ? '' : 's'} · {expiringSoon} ending within 7 days</p></div>

      <section className="kpis" style={figureFit(...KPIS.map((k) => k.val))}>
        {KPIS.map((k) => { const Icon = k.icon; return (
          <div className="kpi" key={k.lbl}><div className="kpi-top"><div className="kpi-ic" style={{ background: k.bg, color: k.fg }}><Icon strokeWidth={1.9} /></div></div><div className="kpi-val">{k.val}</div><div className="kpi-lbl">{k.lbl}</div></div>
        ); })}
      </section>

      <div className="panel">
        <div className="panel-h"><div><h2>Clients</h2><div className="sub">Members training with you now</div></div></div>
        {current.length === 0 ? (
          <div className="empty"><div className="eic"><Dumbbell strokeWidth={1.6} /></div><h2>No active clients</h2><p>When the gym matches you with a member who paid for a private trainer, they appear here.</p></div>
        ) : current.map((s) => row(s, s.state === 'upcoming' ? `Starts ${fmtDate(s.start_date)}` : s.end_date ? `Until ${fmtDate(s.end_date)}` : 'Active'))}
      </div>

      {endedShown.length > 0 && (
        <div className="panel" style={{ marginTop: 16 }}>
          <div className="panel-h"><div><h2>Past clients</h2><div className="sub">{ended.length > endedShown.length ? `The latest ${endedShown.length} of ${ended.length}` : 'No longer training with you'}</div></div></div>
          {endedShown.map((s) => row(s, `Ended ${fmtDate(packageEndedOn(s))}`))}
        </div>
      )}
    </>
  );
}
