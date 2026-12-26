import { dataUnavailable, requireApiMember, json, corsPreflight, readJson } from '@/lib/api-app';

export const dynamic = 'force-dynamic';
export const maxDuration = 30;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function OPTIONS() {
  return corsPreflight();
}

// GET /api/app/notifications — the member's inbox (reminders, receipts, class
// alerts). Not gym-scoped: notifications belong to the user, and RLS already
// restricts the table to user_id = auth.uid().
export async function GET(req: Request) {
  const auth = await requireApiMember(req);
  if (!auth.ok) return auth.res;
  const { supabase, user } = auth.ctx;

  try {
    const [{ data, error }, { count: unread, error: unreadError }] = await Promise.all([
      supabase
        .from('notifications')
        .select('id, title, body, type, created_at, is_read, metadata')
        .eq('user_id', user.id)
        .order('created_at', { ascending: false })
        .limit(50),
      // Exact, across the whole inbox — the same number /api/app/me puts on
      // the home badge, not just the unread among the 50 listed.
      supabase.from('notifications').select('id', { count: 'exact', head: true })
        .eq('user_id', user.id).eq('is_read', false),
    ]);

    if (error || unreadError) return dataUnavailable(error ?? unreadError);

    const rows = data ?? [];
    return json({
      unread: unread ?? 0,
      notifications: rows.map((n) => {
        const meta = n.metadata as Record<string, unknown> | null;
        return {
          id: n.id,
          title: n.title,
          body: n.body,
          type: n.type,
          // The app's name for it. The column called sent_at is always empty.
          sent_at: n.created_at,
          is_read: n.is_read,
          // The one piece of metadata the app acts on: a receipt row deep-links
          // to the payment it announced.
          payment_id: meta?.payment_id ? String(meta.payment_id) : null,
        };
      }),
    });
  } catch (e) {
    return dataUnavailable(e);
  }
}

// POST /api/app/notifications — { action: 'read_all' } | { action: 'read', id }.
export async function POST(req: Request) {
  const auth = await requireApiMember(req);
  if (!auth.ok) return auth.res;
  const { supabase, user } = auth.ctx;

  const body = await readJson(req);
  const action = String(body.action ?? 'read_all');

  try {
    let q = supabase.from('notifications')
      .update({ is_read: true, read_at: new Date().toISOString() })
      .eq('user_id', user.id).eq('is_read', false);
    if (action === 'read') {
      const id = String(body.id ?? '');
      if (!UUID.test(id)) return json({ error: 'Missing or invalid notification id.' }, 400);
      q = q.eq('id', id);
    } else if (action !== 'read_all') {
      return json({ error: 'Unknown action.' }, 400);
    }

    const { error } = await q;
    if (error) return json({ ok: false, error: 'Could not update your notifications. Please try again.' }, 422);
    return json({ ok: true });
  } catch (e) {
    return dataUnavailable(e);
  }
}
