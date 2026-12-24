import { bookedFreeze, membershipDisplayState } from '@/lib/membership-display';
import Link from 'next/link';
import { notFound } from 'next/navigation';
import {
  ArrowLeft, Mail, Phone, CalendarDays, Wallet, Activity, CreditCard, ScanLine,
  ShieldCheck, HeartPulse, MapPin, Cake, UserRound, Clock, BadgeCheck,
} from 'lucide-react';
import { requireStaff } from '@/lib/auth/dal';
import { createClient } from '@/lib/supabase/server';
import { load, loadAll } from '@/lib/load';
import { fmtNaira, fmtDate, daysLeft, watDateISO, figureFit } from '@/lib/format';
import { MemberActions } from '@/components/admin/member-actions';
import { FreezeActions } from '@/components/admin/freeze-actions';
import { AutoRenewAction } from '@/components/admin/auto-renew-action';
import { TrainerAssign, type TrainerOption } from '@/components/admin/trainer-assign';
import { paymentAmounts, paymentStatusLabel, type RefundAwarePayment } from '@/lib/payment-display';
import { notOverYet } from '@/lib/trainer-package';
import { checkInMethodLabel, paymentMethodLabel } from '@/lib/method-labels';

export const metadata = { title: 'Member' };
export const dynamic = 'force-dynamic';
export const maxDuration = 60;

const PAID = new Set(['success', 'successful', 'completed', 'paid']);

function payBadge(payment: RefundAwarePayment & { status?: string | null }): [string, string] {
  if (paymentAmounts(payment).refundState !== 'none') return ['gf-badge-brand', paymentStatusLabel(payment)];
  const status = String(payment.status ?? payment.payment_status ?? '');
  const s = status.toLowerCase();
  if (PAID.has(s)) return ['gf-badge-success', 'Paid'];
  if (s === 'pending') return ['gf-badge-warning', 'Pending'];
  if (s === 'refunded') return ['gf-badge-brand', 'Refunded'];
  return ['gf-badge-danger', 'Failed'];
}

function timeOf(iso: string | null): string {
  if (!iso) return '—';
  return new Date(iso).toLocaleTimeString('en-NG', { timeZone: 'Africa/Lagos', hour: '2-digit', minute: '2-digit', hour12: false });
}

function duration(a: string | null, b: string | null): string | null {
  if (!a || !b) return null;
  const m = Math.round((new Date(b).getTime() - new Date(a).getTime()) / 60000);
  if (m <= 0) return null;
  const h = Math.floor(m / 60);
  return h ? `${h}h ${m % 60}m` : `${m}m`;
}

// id is interpolated into a PostgREST .or() filter below; reject anything that
// isn't a clean UUID so it can't smuggle in extra filter terms.
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export default async function MemberDetail({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  if (!UUID_RE.test(id)) notFound();
  const { gym } = await requireStaff();
  const supabase = await createClient();

  const [{ data: profile }, { data: link }, { data: health }] = await loadAll([
    // Narrowed from select('*') to the columns rendered on this page (header,
    // contact + personal details); nothing here is passed wholesale to a child.
    supabase.from('profiles').select('full_name, first_name, last_name, email, member_id, phone, date_of_birth, gender, address, emergency_contact_name, emergency_contact_phone, nok_name, nok_phone, nok_relationship, waiver_signed_at').eq('id', id).maybeSingle(),
    supabase.from('gym_member_links').select('joined_at, is_active').eq('gym_id', gym.id).or(`member_id.eq.${id},user_id.eq.${id}`).maybeSingle(),
    // Health notes live outside profiles so broad profile visibility cannot
    // expose them. RLS returns a row only to the member or a verified owner /
    // manager of a gym where this member has an active link.
    supabase.from('profile_health_notes').select('notes').eq('member_id', id).maybeSingle(),
  ]);
  if (!profile || !link) notFound();

  const [{ data: subs }, { data: payments }, { data: checkIns }, { data: plans }, { count: visitCount }, { data: match }] = await loadAll([
    // Narrowed from select('*') to the columns consumed below — including the
    // fields handed to FreezeActions/AutoRenewAction (subs) — see each render site.
    supabase.from('member_subscriptions').select('id, status, start_date, end_date, plan_id, payment_method, auto_debit_enabled, paystack_subscription_code, paused_at, pause_reason, pause_start, pause_end, trainer_addon').eq('gym_id', gym.id).eq('member_id', id).order('end_date', { ascending: false }),
    supabase.from('payments').select('id, amount, refunded_amount, status, payment_status, payment_date, created_at, paystack_reference, plan_id, payment_method').eq('gym_id', gym.id).eq('member_id', id).order('payment_date', { ascending: false }).limit(100),
    supabase.from('check_ins').select('id, status, checked_in_at, checked_out_at, check_in_method').eq('gym_id', gym.id).eq('member_id', id).order('checked_in_at', { ascending: false }).limit(60),
    supabase.from('membership_plans').select('id, name, price').eq('gym_id', gym.id),
    supabase.from('check_ins').select('id', { count: 'exact', head: true }).eq('gym_id', gym.id).eq('member_id', id),
    // The trainer they are matched with now. The status stays 'active' after the
    // last day, so the date decides.
    supabase.from('instructor_subscriptions').select('instructor_id, end_date').eq('gym_id', gym.id).eq('member_id', id).eq('status', 'active')
      .or(notOverYet()).order('created_at', { ascending: false }).limit(1).maybeSingle(),
  ]);

  const planById = new Map((plans ?? []).map((p) => [p.id, p]));
  const pays = payments ?? [];
  const cins = checkIns ?? [];
  const subList = subs ?? [];

  // Currently inside? Flips Quick actions to "Check out". Someone who came in
  // before midnight still is.
  const checkedIn = cins.some((c) => c.status === 'active' && !c.checked_out_at);

  const name = profile.full_name || [profile.first_name, profile.last_name].filter(Boolean).join(' ') || profile.email || 'Member';
  const initial = name.charAt(0).toUpperCase();

  const today = watDateISO();
  const stateOf = (s: typeof subList[number]) => membershipDisplayState({
    status: s.status, startDate: s.start_date, daysRemaining: daysLeft(s.end_date), today,
  });
  const activeSub = subList.find((s) => stateOf(s) === 'active') ?? subList[0] ?? null;
  const remaining = activeSub?.end_date ? daysLeft(activeSub.end_date) : 0;
  const displayState = activeSub ? stateOf(activeSub) : null;
  const isActive = displayState === 'active';
  const booked = isActive ? bookedFreeze(activeSub) : null;
  const statusBadge: [string, string] = isActive
    ? (activeSub?.status === 'past_due' ? ['gf-badge-warning', 'Payment due'] : remaining <= 7 ? ['gf-badge-warning', `Expiring · ${remaining}d`] : ['gf-badge-success', 'Active'])
    : displayState === 'scheduled' ? ['gf-badge-neutral', 'Scheduled']
    : displayState === 'frozen' ? ['gf-badge-neutral', 'Frozen']
    : displayState === 'freeze_pending' ? ['gf-badge-warning', 'Freeze pending']
    : activeSub ? ['gf-badge-danger', 'Expired'] : ['gf-badge', 'No plan'];

  // Private-trainer add-on: only members with trainer time left get the assign
  // panel, so the roster read is skipped entirely for everyone else. The time
  // comes with the membership running now, or is still left from the payment
  // before it. Once both are over there is nothing to match them for.
  const hasTrainerTime = Boolean(match) || (Boolean(activeSub?.trainer_addon) && displayState !== 'expired');
  let trainerOptions: TrainerOption[] = [];
  if (hasTrainerTime) {
    const { data: coachLinks } = await load(
      supabase.from('gym_staff_links').select('user_id').eq('gym_id', gym.id).eq('role', 'instructor').eq('is_active', true));
    const coachIds = (coachLinks ?? []).map((c) => c.user_id).filter(Boolean) as string[];
    const { data: coachProfiles } = coachIds.length
      ? await load(supabase.from('profiles').select('id, full_name, email').in('id', coachIds))
      : { data: [] as { id: string; full_name: string | null; email: string | null }[] };
    trainerOptions = (coachProfiles ?? []).map((c) => ({ id: c.id, name: c.full_name || c.email || 'Instructor' }))
      .sort((a, b) => a.name.localeCompare(b.name));
  }

  const totalSpent = pays.filter((p) => PAID.has(String(p.status ?? p.payment_status ?? '').toLowerCase())).reduce((s, p) => s + paymentAmounts(p).net, 0);
  const visits = visitCount ?? cins.length;
  // profiles.member_id is generated from the UUID (32 hex chars), which made a
  // wall of characters in the header. Show the short form; the full ID is in
  // the tooltip for anyone who needs to quote it.
  const memberIdFull = profile.member_id || id.replace(/-/g, '').toUpperCase();
  const memberNo = `#${memberIdFull.slice(0, 8)}`;

  const STATS = [
    { icon: Wallet, fg: '#11d18b', bg: '#11d18b1f', val: fmtNaira(totalSpent), lbl: 'Net spent' },
    { icon: Activity, fg: '#4080ff', bg: '#4080ff1f', val: String(visits), lbl: 'Total visits' },
    { icon: CreditCard, fg: '#c6f24e', bg: '#c6f24e24', val: String(pays.length), lbl: 'Payments' },
    { icon: CalendarDays, fg: '#ffb020', bg: '#ffb0201f', val: link.joined_at ? fmtDate(link.joined_at) : '—', lbl: 'Member since' },
  ];

  const details: { icon: typeof Mail; label: string; value: string | null }[] = [
    { icon: Mail, label: 'Email', value: profile.email },
    { icon: Phone, label: 'Phone', value: profile.phone },
    { icon: Cake, label: 'Date of birth', value: profile.date_of_birth ? fmtDate(profile.date_of_birth) : null },
    { icon: UserRound, label: 'Gender', value: profile.gender },
    { icon: MapPin, label: 'Address', value: profile.address },
    { icon: HeartPulse, label: 'Emergency contact', value: profile.emergency_contact_name ? `${profile.emergency_contact_name}${profile.emergency_contact_phone ? ` · ${profile.emergency_contact_phone}` : ''}` : (profile.nok_name ? `${profile.nok_name}${profile.nok_phone ? ` · ${profile.nok_phone}` : ''}${profile.nok_relationship ? ` (${profile.nok_relationship})` : ''}` : null) },
    { icon: ShieldCheck, label: 'Waiver', value: profile.waiver_signed_at ? `Signed ${fmtDate(profile.waiver_signed_at)}` : 'Not signed' },
    { icon: HeartPulse, label: 'Health notes', value: health?.notes ?? null },
  ];
  const shownDetails = details.filter((d) => d.value);

  return (
    <>
      <Link href="/admin/members" className="back-link"><ArrowLeft strokeWidth={2} size={16} /> Back to members</Link>

      <div className="mdh">
        <span className="gf-avatar gf-avatar-xl">{initial}</span>
        <div className="mdh-id">
          <div className="mdh-name"><h1>{name}</h1><span className={`gf-badge ${statusBadge[0]}`}>{statusBadge[1]}</span></div>
          <div className="mdh-meta">
            <span title={`Member ID ${memberIdFull}`}><BadgeCheck strokeWidth={1.8} size={14} /> {memberNo}</span>
            {profile.email && <span><Mail strokeWidth={1.8} size={14} /> {profile.email}</span>}
            {profile.phone && <span><Phone strokeWidth={1.8} size={14} /> {profile.phone}</span>}
          </div>
        </div>
        <div className="mdh-actions">
          {profile.email && <a className="gf-btn gf-btn-secondary gf-btn-sm" href={`mailto:${profile.email}`}><Mail strokeWidth={1.9} size={15} /> Email</a>}
          {profile.phone && <a className="gf-btn gf-btn-secondary gf-btn-sm" href={`tel:${profile.phone}`}><Phone strokeWidth={1.9} size={15} /> Call</a>}
        </div>
      </div>

      <section className="kpis" style={figureFit(...STATS.map((k) => k.val))}>
        {STATS.map((k) => {
          const Icon = k.icon;
          return (
            <div className="kpi" key={k.lbl}>
              <div className="kpi-top"><div className="kpi-ic" style={{ background: k.bg, color: k.fg }}><Icon strokeWidth={1.9} /></div></div>
              <div className="kpi-val">{k.val}</div>
              <div className="kpi-lbl">{k.lbl}</div>
            </div>
          );
        })}
      </section>

      <MemberActions
        memberId={id}
        isActive={Boolean(link.is_active)}
        checkedIn={checkedIn}
        plans={(plans ?? []).map((p) => ({ id: p.id, name: p.name ?? 'Plan', price: Number(p.price ?? 0) }))}
      />

      <FreezeActions
        sub={(() => {
          // Prefer a request/paused row; otherwise offer to freeze the active sub.
          const s = subList.find((x) => stateOf(x) === 'freeze_pending' || stateOf(x) === 'frozen')
            ?? (isActive ? activeSub : null);
          return s ? { id: s.id, status: s.status ?? '', end_date: s.end_date, paused_at: s.paused_at, pause_reason: s.pause_reason, pause_start: s.pause_start, pause_end: s.pause_end } : null;
        })()}
      />

      <AutoRenewAction
        subId={activeSub?.id ?? null}
        on={Boolean(activeSub?.auto_debit_enabled && activeSub?.paystack_subscription_code)}
      />

      {hasTrainerTime && (
        <TrainerAssign memberId={id} instructors={trainerOptions} currentId={match?.instructor_id ?? null} until={match?.end_date ?? null} />
      )}

      <div className="md-grid">
        <div className="md-col">
          <div className="panel">
            <div className="panel-h"><h2>Membership</h2></div>
            {activeSub ? (
              <div className="md-sub">
                <div className="md-sub-top">
                  <div><strong>{activeSub.plan_id ? planById.get(activeSub.plan_id)?.name ?? 'Plan' : 'Plan'}</strong><small>{isActive || displayState === 'freeze_pending' ? `${remaining} day${remaining === 1 ? '' : 's'} left` : displayState === 'scheduled' ? `Starts ${fmtDate(activeSub.start_date)}` : statusBadge[1]}</small></div>
                  <span className={`gf-badge ${statusBadge[0]}`}>{statusBadge[1]}</span>
                </div>
                <div className="md-sub-rows">
                  <div><span>Start</span><b>{fmtDate(activeSub.start_date)}</b></div>
                  <div><span>{activeSub.auto_debit_enabled ? 'Renews' : 'Ends'}</span><b>{fmtDate(activeSub.end_date)}</b></div>
                  {booked && <div><span>Freeze booked</span><b>{fmtDate(booked.start)} to {fmtDate(booked.end)}</b></div>}
                  <div><span>Payment method</span><b>{paymentMethodLabel(activeSub.payment_method, '—')}</b></div>
                  <div><span>Auto-debit</span><b>{activeSub.auto_debit_enabled ? 'On' : 'Off'}</b></div>
                </div>
                {subList.length > 1 && <div className="md-sub-hist">{subList.length} subscription{subList.length === 1 ? '' : 's'} on record</div>}
              </div>
            ) : (
              <div className="empty sm"><div className="eic"><Wallet strokeWidth={1.6} /></div><h2>No membership</h2><p>This member has no subscription yet.</p></div>
            )}
          </div>

          <div className="panel">
            <div className="panel-h"><h2>Personal details</h2></div>
            {shownDetails.length ? (
              <div className="infolist">
                {shownDetails.map((d) => {
                  const Icon = d.icon;
                  return (
                    <div className="info-row" key={d.label}>
                      <span className="info-ic"><Icon strokeWidth={1.8} size={16} /></span>
                      <span className="info-lbl">{d.label}</span>
                      <span className="info-val">{d.value}</span>
                    </div>
                  );
                })}
              </div>
            ) : (
              <div className="empty sm"><h2>No details on file</h2><p>This member hasn’t added profile details.</p></div>
            )}
          </div>
        </div>

        <div className="md-col">
          <div className="panel">
            <div className="panel-h"><h2>Payment history</h2><span className="sub">{pays.length} payment{pays.length === 1 ? '' : 's'} · {fmtNaira(totalSpent)} net collected</span></div>
            {pays.length ? (
              // .tbl-scroll: without it the table stretches the page sideways
              // on phones (same fix as the dashboard Members table).
              <div className="tbl-scroll" tabIndex={0} role="region" aria-label="Payment history table">
              <table className="tbl">
                <thead><tr><th>Date</th><th>Plan</th><th>Method</th><th>Status</th><th className="pin" style={{ textAlign: 'right' }}>Amount</th></tr></thead>
                <tbody>
                  {pays.map((p) => {
                    const badge = payBadge(p);
                    const amounts = paymentAmounts(p);
                    return (
                      <tr key={p.id}>
                        <td><div className="cell-2"><strong>{fmtDate(p.payment_date ?? p.created_at)}</strong><small title={p.paystack_reference ?? undefined}>{p.paystack_reference ?? '—'}</small></div></td>
                        <td>{p.plan_id ? planById.get(p.plan_id)?.name ?? '—' : '—'}</td>
                        <td style={{ color: 'var(--gf-text-secondary)' }}>{paymentMethodLabel(p.payment_method, '—')}</td>
                        <td><span className={`gf-badge ${badge[0]}`}>{badge[1]}</span></td>
                        <td className="naira pin" style={{ textAlign: 'right' }}><div className="cell-2" style={{ alignItems: 'flex-end' }}><strong>{fmtNaira(amounts.net)}</strong>{amounts.refunded > 0 && <small>{fmtNaira(amounts.refunded)} refunded</small>}</div></td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
              </div>
            ) : (
              <div className="empty sm"><div className="eic"><CreditCard strokeWidth={1.6} /></div><h2>No payments yet</h2><p>Payments show here once this member is billed.</p></div>
            )}
          </div>

          <div className="panel">
            <div className="panel-h"><h2>Check-in history</h2><span className="sub">{visits} total visit{visits === 1 ? '' : 's'}</span></div>
            {cins.length ? (
              <div className="ci-list">
                {cins.map((c) => {
                  const d = duration(c.checked_in_at, c.checked_out_at);
                  return (
                    <div className="ci-item" key={c.id}>
                      <span className="ci-ic"><ScanLine strokeWidth={1.8} size={16} /></span>
                      <div className="ci-m"><strong>{fmtDate(c.checked_in_at)}</strong><small>{timeOf(c.checked_in_at)}{d ? ` · ${d}` : ''} · {checkInMethodLabel(c.check_in_method)}</small></div>
                      {c.status === 'overstay'
                        ? <span className="gf-badge gf-badge-warning">Overstay</span>
                        : <span className="ci-time"><Clock strokeWidth={1.8} size={13} /> {timeOf(c.checked_in_at)}</span>}
                    </div>
                  );
                })}
                {visits > cins.length && <div className="md-sub-hist">Showing {cins.length} of {visits}</div>}
              </div>
            ) : (
              <div className="empty sm"><div className="eic"><Activity strokeWidth={1.6} /></div><h2>No check-ins yet</h2><p>Visits appear here when this member checks in.</p></div>
            )}
          </div>
        </div>
      </div>
    </>
  );
}
