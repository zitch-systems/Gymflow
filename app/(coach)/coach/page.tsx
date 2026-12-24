import Link from 'next/link';
import { CalendarCheck, Users, Wallet, Calendar, ArrowRight } from 'lucide-react';
import { requireInstructor, getProfile } from '@/lib/auth/dal';
import { createClient } from '@/lib/supabase/server';
import { load, loadAll } from '@/lib/load';
import { fmtNaira, fmtDate, firstName, watDateISO, watDayStartUtc, watMonthStartISO, watNow, figureFit } from '@/lib/format';
import { notOverYet, packageState } from '@/lib/trainer-package';

export const metadata = { title: 'Today · Instructor' };

export default async function CoachToday() {
  const { user, gym } = await requireInstructor();
  const profile = await getProfile();
  const supabase = await createClient();

  const dayStart = new Date(watDayStartUtc(watDateISO()));
  const dayEnd = new Date(dayStart.getTime() + 86_400_000);
  const sixWeeksStartISO = watDateISO(new Date(Date.now() - 6 * 7 * 86_400_000));

  const [{ data: today }, { data: subs }, { data: monthSubs }, { data: weekSubs }, { data: classesToday }] = await loadAll([
    supabase.from('instructor_sessions')
      .select('id, scheduled_at, duration_minutes, status, member_id')
      .eq('instructor_id', user.id).eq('gym_id', gym.id)
      .gte('scheduled_at', dayStart.toISOString()).lt('scheduled_at', dayEnd.toISOString())
      .order('scheduled_at', { ascending: true }),
    supabase.from('instructor_subscriptions')
      .select('member_id, status, start_date, end_date')
      .eq('instructor_id', user.id).eq('gym_id', gym.id).eq('status', 'active')
      .or(notOverYet()).order('end_date', { ascending: true }),
    supabase.from('instructor_subscriptions')
      .select('amount_paid, start_date')
      .eq('instructor_id', user.id).eq('gym_id', gym.id).gte('start_date', watMonthStartISO()),
    supabase.from('instructor_subscriptions')
      .select('amount_paid, start_date')
      .eq('instructor_id', user.id).eq('gym_id', gym.id).gte('start_date', sixWeeksStartISO),
    // The group classes this coach teaches today. Without them a coach with two
    // classes on the timetable was told "No sessions today — free day".
    supabase.from('class_schedules')
      .select('id, start_time, end_time, room, classes(name)')
      .eq('gym_id', gym.id).eq('instructor_id', user.id).eq('is_active', true)
      .eq('day_of_week', watNow().getUTCDay())
      .order('start_time', { ascending: true }),
  ]);

  const sharePct = Number(gym.instructor_revenue_share_pct ?? 70);
  const monthGross = (monthSubs ?? []).reduce((s, m) => s + Number(m.amount_paid ?? 0), 0);
  const earnings = Math.round((monthGross * sharePct) / 100);

  // Real last-6-weeks earnings (PT subscription revenue × share), week 6 = now.
  const weeks = Array.from({ length: 6 }, () => 0);
  for (const s of weekSubs ?? []) {
    if (!s.start_date) continue;
    const weeksAgo = Math.floor((Date.now() - new Date(s.start_date).getTime()) / (7 * 86_400_000));
    const bucket = 5 - Math.min(5, Math.max(0, weeksAgo));
    weeks[bucket] += (Number(s.amount_paid ?? 0) * sharePct) / 100;
  }
  const maxW = Math.max(1, ...weeks);
  const clients = [...new Map((subs ?? []).filter((s) => s.member_id && packageState(s) === 'running').map((s) => [s.member_id as string, s])).entries()];
  const clientCount = clients.length;
  // One timeline for the day: PT sessions and group classes, in start order.
  type Slot = { key: string; time: string; tag: string; title: string; detail: string; badge: string; done: boolean };
  const hhmm = (iso: string) => new Date(iso).toLocaleTimeString('en-NG', { timeZone: 'Africa/Lagos', hour: '2-digit', minute: '2-digit', hour12: false });
  // Class times are WAT wall-clock "HH:MM[:SS]" strings, so compare them as
  // strings against WAT now: a class whose end has passed reads as finished,
  // one under way as on now, the same way PT rows read "Completed".
  const nowHm = watNow().toISOString().slice(11, 16);
  const classSlots: Slot[] = ((classesToday ?? []) as unknown as { id: string; start_time: string; end_time: string | null; room: string | null; classes: { name: string | null } | null }[]).map((c) => {
    const start = String(c.start_time).slice(0, 5);
    const end = c.end_time ? String(c.end_time).slice(0, 5) : null;
    const done = end !== null && end <= nowHm;
    const live = !done && start <= nowHm && end !== null;
    return {
      key: `class-${c.id}`, time: start, tag: 'Class',
      title: c.classes?.name ?? 'Group class',
      detail: [end ? `${start}–${end}` : null, c.room].filter(Boolean).join(' · ') || 'Group class',
      badge: done ? 'Finished' : live ? 'On now' : 'Group class', done,
    };
  });
  const sessionsToday = (today ?? []).length + classSlots.length;

  // Names for today's session rows + client list.
  const memberIds = [...new Set([...(today ?? []).map((t) => t.member_id), ...clients.map(([id]) => id)].filter(Boolean) as string[])];
  const { data: profiles } = memberIds.length
    ? await load(supabase.from('profiles').select('id, full_name, email').in('id', memberIds))
    : { data: [] as { id: string; full_name: string | null; email: string | null }[] };
  const nameById = new Map((profiles ?? []).map((p) => [p.id, p.full_name ?? p.email ?? 'Member']));

  const ptSlots: Slot[] = (today ?? []).map((t) => {
    const done = t.status === 'completed';
    return {
      key: `pt-${t.id}`, time: hhmm(t.scheduled_at), tag: 'PT',
      title: `PT — ${t.member_id ? (nameById.get(t.member_id) ?? 'Member') : 'Member'}`,
      detail: `${t.duration_minutes ?? 60} min`, badge: done ? 'Completed' : 'PT pack', done,
    };
  });
  const slots = [...ptSlots, ...classSlots].sort((a, b) => a.time.localeCompare(b.time));

  const coachName = firstName(profile?.full_name ?? profile?.first_name, 'coach');
  const todayLabel = new Date().toLocaleDateString('en-NG', { timeZone: 'Africa/Lagos', weekday: 'long', day: 'numeric', month: 'long' });

  return (
    <>
      <div className="hdr"><h1>Today&apos;s lineup, <span>{coachName}</span></h1><p>{todayLabel} · {sessionsToday} session{sessionsToday === 1 ? '' : 's'} today · {fmtNaira(earnings)} earned this month</p></div>

      <section className="kpis" style={figureFit(fmtNaira(earnings))}>
        <div className="kpi"><div className="kpi-top"><div className="kpi-ic" style={{ background: '#11d18b1f', color: '#11d18b' }}><CalendarCheck strokeWidth={1.9} /></div></div><div className="kpi-val">{sessionsToday}</div><div className="kpi-lbl">Sessions today</div></div>
        <div className="kpi"><div className="kpi-top"><div className="kpi-ic" style={{ background: '#4080ff1f', color: '#4080ff' }}><Users strokeWidth={1.9} /></div></div><div className="kpi-val">{clientCount}</div><div className="kpi-lbl">Active clients</div></div>
        <div className="kpi"><div className="kpi-top"><div className="kpi-ic" style={{ background: '#c6f24e1f', color: '#a8d92e' }}><Wallet strokeWidth={1.9} /></div></div><div className="kpi-val">{fmtNaira(earnings)}</div><div className="kpi-lbl">Earnings this month</div></div>
        <div className="kpi"><div className="kpi-top"><div className="kpi-ic" style={{ background: '#ffb0201f', color: '#ffb020' }}><Calendar strokeWidth={1.9} /></div></div><div className="kpi-val">{sharePct}%</div><div className="kpi-lbl">Revenue share</div></div>
      </section>

      <section className="grid">
        <div className="panel">
          <div className="panel-h"><div><h2>My schedule</h2><div className="sub">{todayLabel}</div></div><Link className="link" href="/coach/classes">Full week <ArrowRight strokeWidth={2} /></Link></div>
          {sessionsToday === 0 ? (
            <div className="empty"><div className="eic"><CalendarCheck strokeWidth={1.6} /></div><h2>No sessions today</h2><p>Free day. Upcoming sessions land here.</p></div>
          ) : (
            <div className="tl">
              {slots.map((t) => (
                <div className="tl-row" key={t.key}>
                  <div className="tl-time"><b>{t.time}</b><span>{t.done ? 'done' : t.tag}</span></div>
                  <div className="tl-card">
                    <div className="info"><strong>{t.title}</strong><small>{t.detail}</small></div>
                    <span className={`gf-badge ${t.done ? 'gf-badge-neutral' : 'gf-badge-brand'}`}>{t.badge}</span>
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>

        <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
          <div className="payout">
            <small>This month</small>
            <div className="amt" style={figureFit(fmtNaira(earnings))}>{fmtNaira(earnings)}</div>
            <div style={{ fontSize: '0.82rem', opacity: 0.92 }}>{sharePct}% of {fmtNaira(monthGross)} gross</div>
          </div>
          <div className="panel">
            <div className="panel-h"><div><h2>Earnings</h2><div className="sub">Last 6 weeks</div></div></div>
            <div className="ec">
              {weeks.map((v, i) => <div className="col" key={i}><div className="bar" style={{ height: `${Math.max(3, Math.round((v / maxW) * 100))}%` }} title={fmtNaira(Math.round(v))} /><div className="lbl">W{i + 1}</div></div>)}
            </div>
          </div>
          <div className="panel">
            <div className="panel-h"><div><h2>PT clients</h2><div className="sub">{clientCount} active</div></div><Link className="link" href="/coach/clients">See all <ArrowRight strokeWidth={2} /></Link></div>
            {clientCount === 0 ? (
              <div className="sub">No active clients.</div>
            ) : (
              clients.slice(0, 6).map(([id, s]) => {
                const nm = nameById.get(id) ?? 'Member';
                return <Link className="cl-row" key={id} href={`/coach/clients/${id}`}><span className="gf-avatar gf-avatar-sm">{nm.charAt(0).toUpperCase()}</span><div className="m"><strong>{nm}</strong><small>{s.end_date ? `Until ${fmtDate(s.end_date)}` : 'Active'}</small></div></Link>;
              })
            )}
          </div>
        </div>
      </section>
    </>
  );
}
