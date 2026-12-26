import Link from 'next/link';
import {
  Users, ScanLine, Clock, Wallet, ArrowRight, CalendarDays, Inbox,
} from 'lucide-react';
import { requireStaff, getProfile } from '@/lib/auth/dal';
import { createClient } from '@/lib/supabase/server';
import { load, loadAll } from '@/lib/load';
import { fmtNaira, fmtDate, daysLeft, daysUntilDate, endsInPhrase, firstName, watNow, figureFit } from '@/lib/format';
import { parseGymReportingSummary, parseRosterPage, type ReportingRpcClient } from '@/lib/reporting';
import { checkInMethodLabel } from '@/lib/method-labels';
import { waitingForTrainer } from '@/lib/trainer-time';

export const metadata = { title: 'Overview' };
export const dynamic = 'force-dynamic';
export const maxDuration = 60;

const initialOf = (name: string) => name.charAt(0).toUpperCase();

export default async function AdminDashboard() {
  // Parallel: both resolve the same cached getUser(), so this costs one auth
  // round-trip instead of two sequential ones.
  const [{ gym, role }, profile] = await Promise.all([requireStaff(), getProfile()]);
  // Analytics is a finance screen (owner/manager/accountant); front desk is bounced.
  const canSeeAnalytics = ['gym_owner', 'owner', 'manager', 'accountant'].includes(role);
  const supabase = await createClient();

  const rpc = supabase as unknown as ReportingRpcClient;
  const [[summaryRes, recentRes, expiringRes, { data: feed }, { data: schedules }], untrained] = await Promise.all([loadAll([
    rpc.rpc('gym_reporting_summary', { p_gym_id: gym.id }),
    rpc.rpc('gym_member_roster', { p_gym_id: gym.id, p_filter: 'all', p_offset: 0, p_limit: 4 }),
    rpc.rpc('gym_member_roster', { p_gym_id: gym.id, p_filter: 'expiring', p_offset: 0, p_limit: 5 }),
    supabase.from('check_ins').select('member_id, check_in_method, checked_in_at').eq('gym_id', gym.id).order('checked_in_at', { ascending: false }).limit(3),
    supabase.from('class_schedules').select('id, start_time, room, classes(name, instructor, max_capacity)').eq('gym_id', gym.id).eq('is_active', true).eq('day_of_week', watNow().getUTCDay()).order('start_time', { ascending: true }), // day_of_week in WAT, not server UTC
  ]), waitingForTrainer(supabase, gym.id, 5)]);
  const summary = parseGymReportingSummary(summaryRes.data);
  const recent = parseRosterPage(recentRes.data).rows;
  const expiring = parseRosterPage(expiringRes.data).rows;
  const members = summary.activeAccess;
  const checkins = summary.checkinsToday;

  // ── Revenue · trailing 7 days, one bar per WAT day ──
  // Already bucketed in Postgres on WAT calendar days, over the complete
  // payment set rather than a capped PostgREST response.
  const revenueDays = summary.revenueDaily.slice(-7);
  const dayKeys = revenueDays.map((d) => d.day);
  const revByDay = revenueDays.map((d) => d.total);
  const revTotal = revByDay.reduce((s, v) => s + v, 0);
  const revMax = Math.max(...revByDay, 1);

  // ── Names for the check-in feed and the members who need a trainer ──
  const nameIds = [...(feed ?? []).map((f) => f.member_id), ...untrained.rows.map((t) => t.memberId)].filter(Boolean) as string[];
  const { data: profiles } = nameIds.length
    ? await load(supabase.from('profiles').select('id, full_name, first_name, last_name, email').in('id', [...new Set(nameIds)]))
    : { data: [] as { id: string; full_name: string | null; first_name: string | null; last_name: string | null; email: string | null }[] };
  const nameById = new Map((profiles ?? []).map((p) => [p.id, p.full_name || [p.first_name, p.last_name].filter(Boolean).join(' ') || p.email || 'Member']));

  // The roster RPC deterministically chooses the live subscription before any
  // historical row and applies the same WAT access window as check-in.
  const memberRows = recent.map((member) => {
    const name = member.fullName || [member.firstName, member.lastName].filter(Boolean).join(' ') || member.email || 'Member';
    const remaining = member.endDate ? daysLeft(member.endDate) : 0;
    let status: [string, string];
    if (member.displayState === 'freeze_pending') status = ['gf-badge-warning', 'Freeze pending'];
    else if (member.displayState === 'frozen') status = ['gf-badge-neutral', 'Frozen'];
    else if (member.displayState === 'scheduled') status = ['gf-badge-neutral', 'Scheduled'];
    else if (member.displayState === 'active' && remaining <= 7) status = ['gf-badge-warning', 'Expiring'];
    else if (member.displayState === 'active' && member.subscriptionStatus === 'past_due') status = ['gf-badge-warning', 'Payment due'];
    else if (member.displayState === 'active') status = ['gf-badge-success', 'Active'];
    else status = ['gf-badge-danger', 'Expired'];
    return {
      id: member.memberId, name, initial: initialOf(name), email: member.email ?? '—',
      plan: member.planName ?? '—', status,
      ends: (member.displayState === 'active' || member.displayState === 'freeze_pending') && member.endDate
        ? (remaining <= 7 ? endsInPhrase(daysUntilDate(member.endDate)) : fmtDate(member.endDate))
        : member.displayState === 'scheduled' && member.startDate ? `starts ${fmtDate(member.startDate)}` : '—',
      value: member.planPrice !== null ? fmtNaira(member.planPrice) : '—',
    };
  });

  const KPIS = [
    { icon: Users, fg: '#11d18b', bg: 'rgba(17,209,139,0.12)', val: String(members), lbl: 'Active members' },
    { icon: ScanLine, fg: '#4080ff', bg: 'rgba(64,128,255,0.12)', val: String(checkins), lbl: 'Check-ins today' },
    { icon: Clock, fg: '#ffb020', bg: 'rgba(255,176,32,0.12)', val: String(summary.expiring), lbl: 'Expiring this week' },
    { icon: Wallet, fg: '#a8d92e', bg: 'rgba(198,242,78,0.12)', val: fmtNaira(revTotal), lbl: 'Revenue · 7 days' },
  ];

  // Greet on the GYM's clock, not the server's. `new Date().getHours()` is UTC
  // on Vercel, so a Lagos owner opening the console at 12:30 WAT (11:30 UTC) was
  // told "Good morning" — the rest of this page already works in WAT.
  const hour = watNow().getUTCHours();
  const greet = hour < 12 ? 'Good morning' : hour < 17 ? 'Good afternoon' : 'Good evening';
  const ownerName = firstName(profile?.full_name ?? profile?.first_name, 'there');
  const fmtTime = (t: string | null) => (t ? String(t).slice(0, 5) : '—');
  // The feed is the last few check-ins, not just today's: an older one carries
  // its day, so "20:55" under "0 check-ins today" doesn't read as tonight.
  const watKey = (d: Date) => d.toLocaleDateString('en-CA', { timeZone: 'Africa/Lagos' });
  const todayWat = watKey(new Date());
  const feedTime = (iso: string | null) => {
    if (!iso) return '';
    const d = new Date(iso);
    const time = d.toLocaleTimeString('en-NG', { timeZone: 'Africa/Lagos', hour: '2-digit', minute: '2-digit', hour12: false });
    if (watKey(d) === todayWat) return time;
    const yesterday = watKey(new Date(Date.now() - 86_400_000));
    return `${watKey(d) === yesterday ? 'Yesterday' : d.toLocaleDateString('en-NG', { timeZone: 'Africa/Lagos', day: 'numeric', month: 'short' })} ${time}`;
  };

  return (
    <>
      <div className="hdr">
        <div>
          <h1>{greet}, <span>{ownerName}</span></h1>
          <p>{gym.name} · {checkins} check-in{checkins === 1 ? '' : 's'} today · {summary.expiring} membership{summary.expiring === 1 ? '' : 's'} expiring this week</p>
        </div>
      </div>

      <section className="kpis" style={figureFit(...KPIS.map((k) => k.val))}>
        {KPIS.map((k) => {
          const Icon = k.icon;
          return (
            <div className="kpi" key={k.lbl}>
              <div className="kpi-top">
                <div className="kpi-ic" style={{ background: k.bg, color: k.fg }}><Icon strokeWidth={1.9} /></div>
              </div>
              <div className="kpi-val">{k.val}</div>
              <div className="kpi-lbl">{k.lbl}</div>
            </div>
          );
        })}
      </section>

      <section className="grid g-table">
        <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
          <div className="panel">
            <div className="panel-h">
              <div><h2>Revenue</h2><div className="sub">Last 7 days · {fmtNaira(revTotal)} collected</div></div>
              {canSeeAnalytics && <Link className="link" href="/admin/analytics">View report <ArrowRight strokeWidth={2} /></Link>}
            </div>
            <div className="chart">
              {revByDay.map((v, i) => (
                <div className="bar-col" key={i}>
                  <div className="bar" style={{ height: `${Math.max(Math.round((v / revMax) * 100), v > 0 ? 4 : 2)}%` }} data-v={fmtNaira(v)} />
                  <span className="bar-lbl">{new Date(dayKeys[i] + 'T12:00:00Z').toLocaleDateString('en-NG', { timeZone: 'Africa/Lagos', weekday: 'short' })}</span>
                </div>
              ))}
            </div>
          </div>

          <div className="panel">
            <div className="panel-h">
              <div><h2>Members</h2><div className="sub">{members} active · {summary.expiring} expiring this week</div></div>
              <Link className="link" href="/admin/members">All members <ArrowRight strokeWidth={2} /></Link>
            </div>
            {memberRows.length === 0 ? (
              <div className="empty"><div className="eic"><Users strokeWidth={1.6} /></div><h2>No members yet</h2><p>New sign-ups will appear here.</p></div>
            ) : (
              // .tbl-scroll: without it the ~620px-wide table stretches the
              // whole document (~276px of body-level horizontal scroll on a
              // 390px phone). Same wrapper the members page uses.
              <div className="tbl-scroll" tabIndex={0} role="region" aria-label="Members table">
                <table className="mtbl keep-name">
                  <thead><tr><th>Member</th><th>Plan</th><th>Status</th><th>Ends</th><th className="pin" style={{ textAlign: 'right' }}>Value</th></tr></thead>
                  <tbody>
                    {memberRows.map((m) => (
                      <tr key={m.id}>
                        <td><Link href={`/admin/members/${m.id}`} className="who"><span className="gf-avatar gf-avatar-sm">{m.initial}</span><div><strong>{m.name}</strong><small title={m.email}>{m.email}</small></div></Link></td>
                        <td style={{ whiteSpace: 'normal' }}>{m.plan}</td>
                        <td><span className={`gf-badge ${m.status[0]}`}>{m.status[1]}</span></td>
                        <td>{m.ends}</td>
                        <td className="naira pin" style={{ textAlign: 'right' }}>{m.value}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        </div>

        <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
          <div className="panel">
            <div className="panel-h">
              <div><h2>Live check-ins</h2><div className="sub"><span className="gf-status-dot active">Live</span></div></div>
              <Link className="link" href="/admin/staff-checkin">Front desk <ArrowRight strokeWidth={2} /></Link>
            </div>
            {(feed ?? []).length === 0 ? (
              <div className="empty"><div className="eic"><ScanLine strokeWidth={1.6} /></div><h2>No check-ins yet</h2><p>Today&apos;s arrivals will appear here.</p></div>
            ) : (
              <div className="feed">
                {(feed ?? []).map((f, i) => {
                  const nm = f.member_id ? (nameById.get(f.member_id) ?? 'Member') : 'Member';
                  return (
                    <div className="feed-row" key={i}>
                      <span className="gf-avatar gf-avatar-sm">{initialOf(nm)}</span>
                      <span className="feed-meta"><strong>{nm}</strong><small>{checkInMethodLabel(f.check_in_method, 'QR scan')}</small></span>
                      <span className="feed-time">{feedTime(f.checked_in_at)}</span>
                    </div>
                  );
                })}
              </div>
            )}
          </div>

          <div className="panel">
            <div className="panel-h"><div><h2>Needs attention</h2><div className="sub">{untrained.total > 0 ? 'Trainers to choose and memberships expiring soon' : 'Memberships expiring soon'}</div></div></div>
            {expiring.length === 0 && untrained.total === 0 ? (
              <div className="empty"><div className="eic"><Inbox strokeWidth={1.6} /></div><h2>All clear</h2><p>Nothing lapses in the next 7 days.</p></div>
            ) : (
              <div className="att">
                {untrained.rows.map((t) => {
                  const nm = nameById.get(t.memberId) ?? 'Member';
                  return (
                    <Link href={`/admin/members/${t.memberId}`} className="att-row" key={`trainer-${t.memberId}`} style={{ textDecoration: 'none', color: 'inherit' }}>
                      <span className="gf-avatar gf-avatar-sm">{initialOf(nm)}</span>
                      <span className="att-meta"><strong>{nm}</strong><small>Paid for a private trainer. Choose one</small></span>
                    </Link>
                  );
                })}
                {untrained.total > untrained.rows.length && <p className="sub">{untrained.total - untrained.rows.length} more paid for a private trainer.</p>}
                {expiring.map((e) => {
                  const nm = e.fullName || [e.firstName, e.lastName].filter(Boolean).join(' ') || e.email || 'Member';
                  const plan = e.planName ?? 'Membership';
                  return (
                    <Link href={`/admin/members/${e.memberId}`} className="att-row" key={e.memberId} style={{ textDecoration: 'none', color: 'inherit' }}>
                      <span className="gf-avatar gf-avatar-sm">{initialOf(nm)}</span>
                      <span className="att-meta"><strong>{nm}</strong><small>{plan} ends {endsInPhrase(daysUntilDate(e.endDate))}</small></span>
                    </Link>
                  );
                })}
              </div>
            )}
          </div>

          <div className="panel">
            <div className="panel-h"><div><h2>Today&apos;s classes</h2><div className="sub">{(schedules ?? []).length} session{(schedules ?? []).length === 1 ? '' : 's'} scheduled</div></div></div>
            {(schedules ?? []).length === 0 ? (
              <div className="empty"><div className="eic"><CalendarDays strokeWidth={1.6} /></div><h2>No classes today</h2><p>The timetable is clear.</p></div>
            ) : (
              <div className="cls">
                {(schedules ?? []).map((s) => {
                  const c = (s as unknown as { classes: { name: string; instructor: string | null; max_capacity: number | null } | null }).classes;
                  return (
                    <Link href={`/admin/classes/${s.id}`} className="cls-row" key={s.id} style={{ textDecoration: 'none', color: 'inherit' }}>
                      <span className="cls-time">{fmtTime(s.start_time)}</span>
                      <span className="cls-meta"><strong>{c?.name ?? 'Class'}</strong><small>{[c?.instructor, s.room].filter(Boolean).join(' · ') || '—'}</small></span>
                      {c?.max_capacity != null && <span className="cap">cap {c.max_capacity}</span>}
                    </Link>
                  );
                })}
              </div>
            )}
          </div>
        </div>
      </section>
    </>
  );
}
