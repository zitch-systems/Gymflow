import { redirect } from 'next/navigation';
import { ilikeOrFilter, sanitizeSearchTerm } from '@/lib/admin-search';
import { consolePage } from '@/lib/console-query';
import { Users, UserPlus, Activity, Building2, Search } from 'lucide-react';
import { requirePlatformAdmin } from '@/lib/auth/dal';
import { createClient } from '@/lib/supabase/server';
import { loadAll, loadExtra, loadPage } from '@/lib/load';
import { Pagination } from '@/components/pagination';
import { sa } from '@/lib/superadmin-path';
import { parsePlatformGymSummary, type ReportingRpcClient } from '@/lib/reporting';

export const metadata = { title: 'All members' };

const PAGE_SIZE = 50;

// gym_member_links.status is a lowercase code; show it as a readable label.
const linkLabel = (s: string | null) => {
  const v = (s ?? 'active').replace(/_/g, ' ');
  return v.charAt(0).toUpperCase() + v.slice(1);
};
const linkBadge = (s: string | null) => {
  const v = (s ?? 'active').toLowerCase();
  if (v === 'active') return 'gf-badge-success';
  if (v === 'pending' || v === 'invited') return 'gf-badge-warning';
  return 'gf-badge-neutral';
};

export default async function SuperMembers({ searchParams }: { searchParams: Promise<{ q?: string; page?: string }> }) {
  await requirePlatformAdmin();
  const sp = await searchParams;
  const q = (sp.q ?? '').trim();
  const term = sanitizeSearchTerm(q);
  const page = consolePage(sp.page);
  const supabase = await createClient();
  const monthAgo = new Date(Date.now() - 30 * 86_400_000).toISOString();

  // Newest first, or everyone whose name or email matches. The search is part of
  // this one query: it used to collect up to a thousand matching ids first and
  // send them all back in the address, which a common letter made too long.
  let list = supabase
    .from('gym_member_links')
    .select('id, status, gyms(name), profiles!gym_member_links_member_id_fkey(full_name, email)', { count: 'exact' })
    .eq('is_active', true);
  if (term) {
    list = list
      .not('profiles', 'is', null)
      .or(ilikeOrFilter(['full_name', 'email'], term), { referencedTable: 'profiles' });
  }
  const from = (page - 1) * PAGE_SIZE;

  // KPI counts are whole-platform (dedicated count queries), independent of the
  // paginated list.
  const [{ rows: links, total: listCount }, { count: total }, { count: gyms }, { count: fresh }, summaryRes] = await loadAll([
    loadPage(list.order('joined_at', { ascending: false }).order('id').range(from, from + PAGE_SIZE - 1)),
    supabase.from('gym_member_links').select('id', { count: 'exact', head: true }).eq('is_active', true),
    supabase.from('gyms').select('id', { count: 'exact', head: true }),
    supabase.from('gym_member_links').select('id', { count: 'exact', head: true }).gte('joined_at', monthAgo),
    // Active memberships are counted by the platform-gated reporting RPC:
    // member_subscriptions itself is not readable by a platform admin.
    loadExtra('the active membership count', (supabase as unknown as ReportingRpcClient).rpc('platform_gym_summary')),
  ]);
  const activeSubs = summaryRes && parsePlatformGymSummary(summaryRes.data).activeSubscriptions;

  const lastPage = Math.max(1, Math.ceil(listCount / PAGE_SIZE));
  if (page > lastPage) {
    const params = new URLSearchParams({ ...(q && { q }) });
    if (lastPage > 1) params.set('page', String(lastPage));
    redirect(`${sa('/members')}?${params}`);
  }

  const KPIS = [
    { icon: Users, fg: '#11d18b', bg: '#11d18b1f', val: (total ?? 0).toLocaleString('en-NG'), lbl: 'Total members' },
    { icon: Building2, fg: '#4080ff', bg: '#4080ff1f', val: String(gyms ?? 0), lbl: 'Across gyms' },
    { icon: UserPlus, fg: '#a8d92e', bg: '#c6f24e1f', val: (fresh ?? 0).toLocaleString('en-NG'), lbl: 'New in 30 days' },
    { icon: Activity, fg: '#ffb020', bg: '#ffb0201f', val: activeSubs === null ? '—' : activeSubs.toLocaleString('en-NG'), lbl: 'Active memberships' },
  ];

  return (
    <>
      <div className="hdr"><div><span className="pill-plat">Platform</span><h1>All members</h1><p>{(total ?? 0).toLocaleString('en-NG')} members across {gyms ?? 0} gym{gyms === 1 ? '' : 's'} · {(fresh ?? 0).toLocaleString('en-NG')} new in the last 30 days</p></div></div>
      <section className="kpis">
        {KPIS.map((k) => { const Icon = k.icon; return (
          <div className="kpi" key={k.lbl}><div className="kpi-top"><div className="kpi-ic" style={{ background: k.bg, color: k.fg }}><Icon strokeWidth={1.9} /></div></div><div className="kpi-val">{k.val}</div><div className="kpi-lbl">{k.lbl}</div></div>
        ); })}
      </section>
      <div className="panel">
        <div className="panel-h"><div><h2>{term ? 'Search results' : 'Recent members'}</h2><div className="sub">{term ? 'Matching name or email across every gym' : 'Newest across every gym'}</div></div></div>
        <div className="toolbar"><form className="search" action={sa('/members')} style={{ display: 'flex' }}><Search strokeWidth={1.75} /><input name="q" defaultValue={q} placeholder="Search across every gym…" aria-label="Search members" /></form></div>
        {links.length === 0 ? (
          term
            ? <div className="empty"><div className="eic"><Users strokeWidth={1.6} /></div><h2>No matching members</h2><p>Try a different name or email.</p></div>
            : <div className="empty"><div className="eic"><Users strokeWidth={1.6} /></div><h2>No members yet</h2><p>Members across all gyms appear here.</p></div>
        ) : (
          <>
            <div className="tbl-scroll" tabIndex={0} role="region" aria-label="Members table">
              <table className="gt">
                <thead><tr><th>Member</th><th>Gym</th><th style={{ textAlign: 'right' }}>Status</th></tr></thead>
                <tbody>{links.map((r) => {
                  const p = r.profiles;
                  const nm = p?.full_name ?? p?.email ?? 'Member';
                  return (
                    <tr key={r.id}><td><div className="gname"><span className="sq" style={{ background: 'linear-gradient(135deg,#11d18b,#07a86c)' }}>{nm.charAt(0).toUpperCase()}</span><div><strong>{nm}</strong><small>{p?.email ?? '—'}</small></div></div></td><td style={{ color: 'var(--gf-text-secondary)' }}>{r.gyms?.name ?? '—'}</td><td style={{ textAlign: 'right' }}><span className={`gf-badge ${linkBadge(r.status)}`}>{linkLabel(r.status)}</span></td></tr>
                  );
                })}</tbody>
              </table>
            </div>
            <Pagination basePath={sa('/members')} params={{ q: q || undefined }} page={page} pageSize={PAGE_SIZE} total={listCount} />
          </>
        )}
      </div>
    </>
  );
}
