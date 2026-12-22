'use server';

import { revalidatePath } from 'next/cache';
import { actionError } from '@/lib/action-error';
import { logAudit } from '@/lib/audit';
import { requirePlatformAdmin } from '@/lib/auth/dal';
import { friendlyDbError } from '@/lib/db-error';
import { createClient } from '@/lib/supabase/server';
import { SUPERADMIN_ROUTE } from '@/lib/superadmin-path';
import { isUuid } from '@/lib/uuid';

export type TicketState = { ok: boolean; error: string | null; message?: string };

const GONE: TicketState = { ok: false, error: 'That message couldn’t be found. Refresh the page and try again.' };

/** Close a support message, or open it again.
 *
 *  Written with the operator's own session, so the support_tickets_platform_all
 *  policy decides who may do this, as it does for reading them. */
export async function setTicketStatus(_prev: TicketState, formData: FormData): Promise<TicketState> {
  const id = String(formData.get('id') ?? '');
  const status = String(formData.get('status') ?? '');
  if (!isUuid(id) || (status !== 'resolved' && status !== 'open')) return GONE;
  try {
    const user = await requirePlatformAdmin();
    const supabase = await createClient();
    const { data, error } = await supabase.from('support_tickets')
      .update({ status, updated_at: new Date().toISOString() })
      .eq('id', id).select('subject').maybeSingle();
    if (error) return { ok: false, error: friendlyDbError(error) };
    if (!data) return GONE;
    const resolved = status === 'resolved';
    logAudit({ action: resolved ? 'support_ticket_resolved' : 'support_ticket_reopened', table: 'support_tickets', actorId: user.id, recordId: id });
    revalidatePath(`${SUPERADMIN_ROUTE}/support`);
    return { ok: true, error: null, message: `${resolved ? 'Resolved' : 'Open again'}: ${data.subject}` };
  } catch (e) {
    return { ok: false, error: actionError(e) };
  }
}
