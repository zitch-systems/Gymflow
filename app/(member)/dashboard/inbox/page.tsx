import Link from 'next/link';
import { ArrowLeft, Bell, CalendarCheck, Receipt, Sparkles, Download } from 'lucide-react';
import type { LucideIcon } from 'lucide-react';
import { requireMember } from '@/lib/auth/dal';
import { createClient } from '@/lib/supabase/server';
import { loadAll } from '@/lib/load';
import { MarkNotificationsRead } from '@/components/member/mark-notifications-read';
import { watDateISO } from '@/lib/format';

export const metadata = { title: 'Notifications' };

// The kinds of message the database allows, by icon and .nic tint; the rest are 'system'.
type Bucket = 'reminder' | 'class' | 'receipt' | 'system';
const BUCKET: Record<string, Bucket> = { warning: 'reminder', error: 'reminder', class: 'class', payment: 'receipt' };
const ICON: Record<Bucket, LucideIcon> = { reminder: Bell, class: CalendarCheck, receipt: Receipt, system: Sparkles };

const DAY = 86_400_000;
function bucketOf(iso: string | null, now: number): 'Today' | 'This week' | 'Earlier' {
  if (!iso) return 'Earlier';
  const t = new Date(iso).getTime();
  if (watDateISO(new Date(t)) === watDateISO(new Date(now))) return 'Today';
  if (now - t < 7 * DAY) return 'This week';
  return 'Earlier';
}
function timeLabel(iso: string | null, now: number): string {
  if (!iso) return '';
  const d = new Date(iso);
  const time = d.toLocaleTimeString('en-NG', { hour: '2-digit', minute: '2-digit', hour12: false, timeZone: 'Africa/Lagos' });
  if (watDateISO(d) === watDateISO(new Date(now))) return `Today · ${time}`;
  if (now - d.getTime() < 7 * DAY) return `${d.toLocaleDateString('en-NG', { weekday: 'short', timeZone: 'Africa/Lagos' })} · ${time}`;
  return d.toLocaleDateString('en-NG', { day: 'numeric', month: 'short', timeZone: 'Africa/Lagos' });
}

// Notifications — recreates revamp/member.html "notifications", wired to the
// user's notifications (RLS-scoped). Grouped Today / This week / Earlier.
export default async function InboxPage() {
  const { user } = await requireMember();
  const supabase = await createClient();
  const [{ data }, { count: unread }] = await loadAll([
    supabase
      .from('notifications')
      .select('id, title, body, type, created_at, is_read, metadata')
      .eq('user_id', user.id)
      .order('created_at', { ascending: false })
      .limit(50),
    // Counted across the whole inbox, not the 50 shown: an older unread
    // message still lights the badge, so "Mark all read" must still appear.
    supabase.from('notifications').select('id', { count: 'exact', head: true })
      .eq('user_id', user.id).eq('is_read', false),
  ]);

  const now = Date.now();
  const rows = data ?? [];
  const groups: Record<string, typeof rows> = { Today: [], 'This week': [], Earlier: [] };
  for (const r of rows) groups[bucketOf(r.created_at, now)].push(r);

  return (
    <section className="view on" data-v="notifications">
      <div className="mhead" style={{ justifyContent: 'space-between', paddingBottom: 6 }}>
        <Link href="/dashboard" className="icon-btn" style={{ width: 34, height: 34 }} aria-label="Back"><ArrowLeft strokeWidth={1.9} /></Link>
        <h1 className="htitle">Notifications</h1>
        <MarkNotificationsRead hasUnread={(unread ?? 0) > 0} />
      </div>

      {rows.length === 0 ? (
        <div className="empty">
          <div className="eic"><Bell strokeWidth={1.6} /></div>
          <h2>No messages yet</h2>
          <p>Reminders, receipts and gym alerts will appear here.</p>
        </div>
      ) : (
        (['Today', 'This week', 'Earlier'] as const).map((label) =>
          groups[label].length === 0 ? null : (
            <div key={label}>
              <div className="notif-group">{label}</div>
              {groups[label].map((n) => {
                const bucket = (n.type && BUCKET[n.type]) || 'system';
                const Icon = ICON[bucket];
                const unread = !n.is_read;
                const meta = n.metadata as Record<string, unknown> | null;
                const paymentId = bucket === 'receipt' && meta?.payment_id ? String(meta.payment_id) : null;
                return (
                  <div key={n.id} className={`notif${unread ? ' unread' : ''}`}>
                    <span className={`nic ${bucket}`}><Icon strokeWidth={1.9} /></span>
                    <div className="m">
                      <strong>{n.title}</strong>
                      {n.body && <p>{n.body}</p>}
                      {paymentId && (
                        <Link href={`/dashboard/wallet/${paymentId}`} className="notif-action">
                          <Download strokeWidth={1.9} style={{ width: 14, height: 14 }} /> View receipt
                        </Link>
                      )}
                      <span className="nt">{timeLabel(n.created_at, now)}</span>
                    </div>
                    {unread && <span className="udot" />}
                  </div>
                );
              })}
            </div>
          ),
        )
      )}
    </section>
  );
}
