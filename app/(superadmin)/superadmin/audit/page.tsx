import { redirect } from 'next/navigation';
import { sanitizeSearchTerm } from '@/lib/admin-search';
import { consolePage } from '@/lib/console-query';
import { ScrollText, Search } from 'lucide-react';
import { requirePlatformAdmin } from '@/lib/auth/dal';
import { createClient } from '@/lib/supabase/server';
import { fmtDateTime } from '@/lib/format';
import { Pagination } from '@/components/pagination';
import { sa } from '@/lib/superadmin-path';
import { auditActionLabel, auditTableLabel } from '@/lib/audit-labels';

export const metadata = { title: 'Audit log' };

const PAGE_SIZE = 50;

export default async function SuperAudit({ searchParams }: { searchParams: Promise<{ q?: string; page?: string }> }) {
  await requirePlatformAdmin();
  const sp = await searchParams;
  const q = (sp.q ?? '').trim();
  const page = consolePage(sp.page);
  const supabase = await createClient();

  // Server-side search (over the text columns) + true pagination, so the log
  // no longer silently stops at a 200-row cap. Sanitize q for the PostgREST
  // or()-filter grammar (strip its delimiters) before interpolating.
  let query = supabase
    .from('audit_logs')
    .select('id, action, table_name, actor_id, created_at, record_id', { count: 'exact' });
  if (q) {
    const safe = sanitizeSearchTerm(q);
    if (safe) query = query.or(`action.ilike.%${safe}%,table_name.ilike.%${safe}%`);
  }
  const from = (page - 1) * PAGE_SIZE;
  const { data: logs, count, error: loadError } = await query
    .order('created_at', { ascending: false })
    .range(from, from + PAGE_SIZE - 1);
  if (loadError) throw new Error('Could not load logs. Please retry.');

  const total = count ?? 0;

  // Actor names: profiles is readable cross-tenant for a platform admin
  // (same lookup as the gym detail page). Unknown ids fall back to a short id.
  const actorIds = [...new Set((logs ?? []).map((l) => l.actor_id).filter((v): v is string => !!v))];
  const { data: actors } = actorIds.length
    ? await supabase.from('profiles').select('id, full_name, email').in('id', actorIds)
    : { data: [] as { id: string; full_name: string | null; email: string | null }[] };
  const actorById = new Map((actors ?? []).map((a) => [a.id, a.full_name || a.email || null]));
  const actorName = (id: string) => actorById.get(id) ?? `user ${id.slice(0, 8)}`;

  const lastPage = Math.max(1, Math.ceil((total) / PAGE_SIZE));
  if (page > lastPage) {
    const params = new URLSearchParams({ ...(q && { q }) });
    if (lastPage > 1) params.set('page', String(lastPage));
    redirect(`${sa('/audit')}?${params}`);
  }

  return (
    <>
      <div className="hdr"><div><span className="pill-plat">Operations</span><h1>Audit log</h1><p>Every privileged action across the platform</p></div></div>
      <div className="panel">
        <div className="toolbar"><form className="search" action={sa('/audit')} style={{ display: 'flex' }}><Search strokeWidth={1.75} /><input name="q" defaultValue={q} placeholder="Filter by table or action…" aria-label="Search audit log" /></form><div style={{ flex: 1 }} /></div>
        {(logs ?? []).length === 0 ? (
          q
            ? <div className="empty"><div className="eic"><ScrollText strokeWidth={1.6} /></div><h2>No matching entries</h2><p>Try a different table or action.</p></div>
            : <div className="empty"><div className="eic"><ScrollText strokeWidth={1.6} /></div><h2>No audit entries yet</h2><p>Privileged actions across all gyms are recorded here.</p></div>
        ) : (
          <>
            {(logs ?? []).map((l) => (
              <div className="act-row" key={l.id}>
                <div className="ic" style={{ background: 'var(--gf-elevated)', color: 'var(--gf-text-secondary)' }}><ScrollText strokeWidth={1.9} /></div>
                <div className="m"><strong>{auditActionLabel(l.action)} · {auditTableLabel(l.table_name)}</strong><small>{[l.actor_id ? `by ${actorName(l.actor_id)}` : 'System', l.record_id ? `record ${l.record_id.slice(0, 8)}` : ''].filter(Boolean).join(' · ')}</small></div>
                <span className="t">{fmtDateTime(l.created_at)}</span>
              </div>
            ))}
            <Pagination basePath={sa('/audit')} params={{ q: q || undefined }} page={page} pageSize={PAGE_SIZE} total={total} />
          </>
        )}
      </div>
    </>
  );
}
