import Link from 'next/link';
import { Clock, MessageCircle, Reply, Zap, Mail } from 'lucide-react';
import { requireStaff, MANAGER_ROLES } from '@/lib/auth/dal';
import { createClient } from '@/lib/supabase/server';
import { load, loadAll } from '@/lib/load';
import { readBoundedPages } from '@/lib/paged-query';
import { paidAfterReminder, REMINDABLE, reminderChannelNames } from '@/lib/reminders';
import { daysUntilDate, endsInPhrase, watDateISO } from '@/lib/format';
import { RemindButton, RemindAllButton } from '@/components/admin/reminder-buttons';

export const metadata = { title: 'Reminders' };

const LIST_MAX = 50;

export default async function AdminReminders() {
  const { gym, role } = await requireStaff();
  const supabase = await createClient();

  // WAT day boundaries — see the same fix in lib/actions/reminders.ts, so the
  // page and the action that sends from it agree on which day it is.
  const today = watDateISO();
  // "This week" = the 7 days starting today (end_date < today + 7), the same
  // window the dashboard and members counts use (gym_reporting_summary).
  const weekAhead = watDateISO(new Date(Date.now() + 7 * 86_400_000));
  const monthAgo = new Date(Date.now() - 30 * 86_400_000).toISOString();

  type Reminder = { user_id: string | null; created_at: string | null };
  type Payment = { member_id: string | null; created_at: string | null };
  const [{ data: expiring, count }, { data: log }, reminders, payments] = await loadAll([
    supabase.from('member_subscriptions')
      .select('id, member_id, end_date, auto_debit_enabled, membership_plans(name)', { count: 'exact' })
      .eq('gym_id', gym.id).or(REMINDABLE).gte('end_date', today).lt('end_date', weekAhead)
      .order('end_date', { ascending: true }).order('id', { ascending: true }).limit(LIST_MAX),
    supabase.from('reminder_logs').select('id, action, channel, sent_count, recipient_count, created_at').eq('gym_id', gym.id).order('created_at', { ascending: false }).limit(6),
    // The reminders themselves, so that the automatic ones count too.
    readBoundedPages<Reminder>((from, to) => supabase.from('notifications').select('user_id, created_at')
      .eq('gym_id', gym.id).eq('metadata->>kind', 'renewal_reminder').gte('created_at', monthAgo)
      .order('id', { ascending: true }).range(from, to), 5000),
    readBoundedPages<Payment>((from, to) => supabase.from('payments').select('member_id, created_at')
      .eq('gym_id', gym.id).eq('payment_status', 'successful').gte('created_at', monthAgo)
      .order('id', { ascending: true }).range(from, to), 5000),
  ]);

  const total = count ?? 0;
  const sent = reminders.rows.length;
  const outsideApp = (gym as { notif_renewal_nudges?: boolean | null }).notif_renewal_nudges !== false;
  const canChange = (MANAGER_ROLES as readonly string[]).includes(role);
  const ids = [...new Set((expiring ?? []).map((e) => e.member_id).filter(Boolean) as string[])];
  const { data: profiles } = ids.length
    ? await load(supabase.from('profiles').select('id, full_name, email').in('id', ids))
    : { data: [] as { id: string; full_name: string | null; email: string | null }[] };
  const nameById = new Map((profiles ?? []).map((p) => [p.id, p.full_name ?? p.email ?? 'Member']));

  const rows = (expiring ?? []).map((e) => {
    const nm = e.member_id ? (nameById.get(e.member_id) ?? 'Member') : 'Member';
    const plan = (e as unknown as { membership_plans: { name: string } | null }).membership_plans?.name ?? 'Membership';
    const when = endsInPhrase(daysUntilDate(e.end_date));
    return { id: e.id, name: nm, initial: nm.charAt(0).toUpperCase(), autoRenews: e.auto_debit_enabled === true, sub: `${plan} · ${e.auto_debit_enabled ? 'renews' : 'ends'} ${when}` };
  });

  return (
    <>
      <div className="page-h">
        <div><h1>Reminders</h1><p>{total} membership{total === 1 ? '' : 's'} expiring this week · {sent} reminder{sent === 1 ? '' : 's'} sent in the last 30 days</p></div>
        <RemindAllButton />
      </div>

      <section className="kpis">
        <div className="kpi"><div className="kpi-top"><div className="kpi-ic" style={{ background: '#ffb0201f', color: '#ffb020' }}><Clock strokeWidth={1.9} /></div></div><div className="kpi-val">{total}</div><div className="kpi-lbl">Expiring this week</div></div>
        <div className="kpi"><div className="kpi-top"><div className="kpi-ic" style={{ background: '#11d18b1f', color: '#11d18b' }}><MessageCircle strokeWidth={1.9} /></div></div><div className="kpi-val">{sent}</div><div className="kpi-lbl">Reminders in the last 30 days</div></div>
        <div className="kpi"><div className="kpi-top"><div className="kpi-ic" style={{ background: '#4080ff1f', color: '#4080ff' }}><Reply strokeWidth={1.9} /></div></div><div className="kpi-val">{paidAfterReminder(reminders.rows, payments.rows)}</div><div className="kpi-lbl">Members who then paid</div></div>
        <div className="kpi"><div className="kpi-top"><div className="kpi-ic" style={{ background: '#c6f24e1f', color: '#a8d92e' }}><Zap strokeWidth={1.9} /></div></div><div className="kpi-val">{outsideApp ? 'On' : 'App only'}</div><div className="kpi-lbl">Automatic reminders</div></div>
      </section>

      <section className="grid2">
        <div className="panel">
          <div className="panel-h"><div><h2>Expiring this week</h2><div className="sub">{total > rows.length ? `The first ${rows.length} of ${total}. ` : ''}{outsideApp
            ? 'Nudge before they lapse'
            : <>Emails and WhatsApp messages are off, so members only see reminders in their app.{canChange && <> <Link href="/admin/settings?section=notif">Change this in Settings</Link></>}</>}</div></div></div>
          {rows.length === 0 ? (
            <div className="empty"><div className="eic"><Clock strokeWidth={1.6} /></div><h2>Nothing expiring</h2><p>No active memberships lapse in the next 7 days.</p></div>
          ) : rows.map((m) => (
            <div className="rm" key={m.id}>
              <span className="gf-avatar gf-avatar-sm">{m.initial}</span>
              <div className="m"><strong>{m.name}</strong><small>{m.sub}</small></div>
              {m.autoRenews
                ? <span className="gf-badge gf-badge-success">Renews automatically</span>
                : <RemindButton subscriptionId={m.id} />}
            </div>
          ))}
        </div>
        <div className="panel">
          <div className="panel-h"><div><h2>Recent reminders</h2><div className="sub">Delivery log</div></div></div>
          {(log ?? []).length === 0 ? (
            <div className="empty"><div className="eic"><Mail strokeWidth={1.6} /></div><h2>No reminders sent yet</h2><p>Delivery history will appear here.</p></div>
          ) : (log ?? []).map((l) => {
            const isEmail = (l.channel ?? '').toLowerCase().includes('email');
            const t = l.created_at ? new Date(l.created_at).toLocaleDateString('en-NG', { timeZone: 'Africa/Lagos', day: 'numeric', month: 'short' }) : '';
            return (
              <div className="log" key={l.id}>
                <div className="ic" style={{ background: isEmail ? 'var(--gf-info-soft)' : 'var(--gf-brand-soft)', color: isEmail ? 'var(--gf-info)' : 'var(--gf-brand)' }}>{isEmail ? <Mail strokeWidth={1.9} /> : <MessageCircle strokeWidth={1.9} />}</div>
                <div className="m"><strong>{l.action ?? 'Reminder'} · {reminderChannelNames(l.channel)}</strong><small>{l.sent_count} of {l.recipient_count} reminded</small></div>
                <span className="t">{t}</span>
              </div>
            );
          })}
        </div>
      </section>
    </>
  );
}
