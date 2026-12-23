import Link from 'next/link';
import { redirect } from 'next/navigation';
import { LifeBuoy, AlertTriangle, Clock, CheckCircle2, Search } from 'lucide-react';
import { ilikeOrFilter, sanitizeSearchTerm } from '@/lib/admin-search';
import { requirePlatformAdmin } from '@/lib/auth/dal';
import { consolePage } from '@/lib/console-query';
import { fmtDateTime } from '@/lib/format';
import { loadAll, loadPage } from '@/lib/load';
import { sa } from '@/lib/superadmin-path';
import { createClient } from '@/lib/supabase/server';
import { readContactTicket, replyHref } from '@/lib/support-ticket';
import { Pagination } from '@/components/pagination';
import { TicketList, type TicketCard } from './ticket-list';

export const metadata = { title: 'Support' };
export const dynamic = 'force-dynamic';

const PAGE_SIZE = 20;
const FILTERS = [['open', 'Open'], ['resolved', 'Resolved']] as const;

const daysSince = (iso: string) => Math.max(0, Math.floor((Date.now() - new Date(iso).getTime()) / 86_400_000));
const inDays = (n: number) => `${n} day${n === 1 ? '' : 's'}`;

// Messages from the public contact form. This page used to list fifty of them
// by subject alone: what they said, how to answer and any way to mark one as
// dealt with were missing, so everything ever sent in stayed "Open".
export default async function SuperSupport({ searchParams }: { searchParams: Promise<{ f?: string; q?: string; page?: string }> }) {
  await requirePlatformAdmin();
  const sp = await searchParams;
  const filter = sp.f === 'resolved' ? 'resolved' : 'open';
  const q = (sp.q ?? '').trim();
  const term = sanitizeSearchTerm(q);
  const page = consolePage(sp.page);
  const supabase = await createClient();

  // Anything not resolved is waiting for somebody, whatever its status says.
  let list = supabase.from('support_tickets')
    .select('id, subject, body, status, priority, created_at, gyms(name)', { count: 'exact' });
  list = filter === 'resolved' ? list.eq('status', 'resolved') : list.neq('status', 'resolved');
  if (term) list = list.or(ilikeOrFilter(['subject', 'body'], term));
  const from = (page - 1) * PAGE_SIZE;

  const count = () => supabase.from('support_tickets').select('id', { count: 'exact', head: true });
  const [{ rows, total }, { count: open }, { count: high }, { count: resolved }, { data: oldest }] = await loadAll([
    loadPage(list.order('created_at', { ascending: false }).order('id').range(from, from + PAGE_SIZE - 1)),
    count().neq('status', 'resolved'),
    count().neq('status', 'resolved').in('priority', ['high', 'urgent']),
    count().eq('status', 'resolved'),
    supabase.from('support_tickets').select('created_at').neq('status', 'resolved').order('created_at').limit(1).maybeSingle(),
  ]);

  const query = { ...(filter === 'resolved' && { f: 'resolved' }), ...(q && { q }) };
  const lastPage = Math.max(1, Math.ceil(total / PAGE_SIZE));
  if (page > lastPage) {
    redirect(`${sa('/support')}?${new URLSearchParams({ ...query, ...(lastPage > 1 && { page: String(lastPage) }) })}`);
  }

  const waiting = open ?? 0;
  const tickets: TicketCard[] = rows.map((t) => {
    const { topic, name, email, gym, message } = readContactTicket(t.subject, t.body);
    const isOpen = t.status !== 'resolved';
    return {
      id: t.id,
      topic, message, email,
      isOpen,
      high: isOpen && (t.priority === 'high' || t.priority === 'urgent'),
      details: [name, t.gyms?.name ?? gym, fmtDateTime(t.created_at)].filter(Boolean).join(' · '),
      waited: isOpen ? (daysSince(t.created_at) < 1 ? 'Today' : inDays(daysSince(t.created_at))) : null,
      reply: email ? replyHref(email, topic) : null,
    };
  });

  const KPIS = [
    { icon: LifeBuoy, fg: '#11d18b', bg: '#11d18b1f', val: waiting.toLocaleString('en-NG'), lbl: 'Open messages' },
    { icon: AlertTriangle, fg: '#ff4560', bg: '#ff45601f', val: (high ?? 0).toLocaleString('en-NG'), lbl: 'High priority' },
    { icon: Clock, fg: '#4080ff', bg: '#4080ff1f', val: oldest ? inDays(daysSince(oldest.created_at)) : '—', lbl: 'Longest wait' },
    { icon: CheckCircle2, fg: '#a8d92e', bg: '#c6f24e1f', val: (resolved ?? 0).toLocaleString('en-NG'), lbl: 'Resolved' },
  ];

  return (
    <>
      <div className="hdr"><div><span className="pill-plat">Operations</span><h1>Support</h1><p>Messages from the contact form · {waiting} waiting for a reply</p></div></div>
      <section className="kpis">
        {KPIS.map((k) => { const Icon = k.icon; return (
          <div className="kpi" key={k.lbl}><div className="kpi-top"><div className="kpi-ic" style={{ background: k.bg, color: k.fg }}><Icon strokeWidth={1.9} /></div></div><div className="kpi-val">{k.val}</div><div className="kpi-lbl">{k.lbl}</div></div>
        ); })}
      </section>
      <div className="panel">
        <div className="toolbar">
          <form className="search" action={sa('/support')} style={{ display: 'flex' }}>
            {filter === 'resolved' && <input type="hidden" name="f" value="resolved" />}
            <Search strokeWidth={1.75} /><input name="q" defaultValue={q} placeholder="Search name, gym or message…" aria-label="Search messages" />
          </form>
          <div style={{ flex: 1 }} />
          {FILTERS.map(([k, label]) => (
            <Link
              key={k}
              href={sa(`/support?${new URLSearchParams({ ...(k === 'resolved' && { f: k }), ...(q && { q }) })}`)}
              className={filter === k ? 'gf-chip active' : 'gf-chip'}
              aria-current={filter === k ? 'true' : undefined}
              style={{ textDecoration: 'none' }}
            >
              {label}
            </Link>
          ))}
        </div>
        <TicketList tickets={tickets} />
        {tickets.length === 0
          ? (
            <div className="empty">
              <div className="eic"><LifeBuoy strokeWidth={1.6} /></div>
              {term
                ? <><h2>No matching messages</h2><p>Try a different name, gym or word.</p></>
                : filter === 'resolved'
                  ? <><h2>Nothing resolved yet</h2><p>Messages you mark as resolved move here.</p></>
                  : <><h2>Nothing waiting</h2><p>New messages from the contact form appear here.</p></>}
            </div>
          )
          : <Pagination basePath={sa('/support')} params={query} page={page} pageSize={PAGE_SIZE} total={total} />}
      </div>
    </>
  );
}
