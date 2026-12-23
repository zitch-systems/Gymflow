import { headers } from 'next/headers';
import { createAdminClient } from '@/lib/supabase/admin';
import type { Database } from '@/lib/database.types';
import { finishLater } from '@/lib/finish-later';
import { redactOperationalText } from '@/lib/operational-core';
import { captureServerEvent } from '@/lib/server-error';

type Json = Database['public']['Tables']['audit_logs']['Insert']['new_values'];

// Audit trail for privileged actions — feeds the superadmin /superadmin/audit
// page (which reads action/table_name/actor_id/record_id). Service-role because
// audit_logs is RLS-locked to platform admins. Callers needn't wait for it, and
// a failure never breaks the action it describes: it is reported to the
// operator instead, because a missing entry can't be noticed later.
//
// ip_address is captured automatically from the request context when one
// exists (server actions, route handlers); webhook/cron calls simply record
// null. Pass oldValues for the before-image on mutations where "what changed
// FROM" matters (role changes, plan edits, status flips).
export function logAudit(entry: AuditEntry): Promise<void> {
  const written = write(entry);
  finishLater(written);
  return written;
}

type AuditEntry = {
  action: string;          // e.g. 'payment_recorded', 'member_suspended'
  table: string;           // primary table touched
  actorId?: string | null; // staff/platform user who acted
  gymId?: string | null;
  recordId?: string | null;
  values?: Record<string, unknown> | null;    // new/changed values (keep small)
  oldValues?: Record<string, unknown> | null; // before-image (keep small)
};

async function write(entry: AuditEntry): Promise<void> {
  try {
    // headers() throws outside a request scope (e.g. a cron-spawned call) —
    // the audit row is still written, just without an IP.
    let ip: string | null = null;
    try {
      const h = await headers();
      ip = h.get('x-forwarded-for')?.split(',')[0]?.trim() || h.get('x-real-ip') || null;
    } catch { /* no request context */ }

    const admin = createAdminClient();
    const { error } = await admin.from('audit_logs').insert({
      action: entry.action,
      table_name: entry.table,
      actor_id: entry.actorId ?? null,
      gym_id: entry.gymId ?? null,
      record_id: entry.recordId ?? null,
      new_values: (entry.values ?? null) as Json,
      old_values: (entry.oldValues ?? null) as Json,
      ip_address: ip,
    });
    if (error) throw new Error([error.code, error.message].filter(Boolean).join(' '));
  } catch (e) {
    const reason = e instanceof Error ? e.message : String(e);
    console.error(`[audit] failed to record ${entry.action}:`, redactOperationalText(reason));
    await captureServerEvent('an audit entry could not be saved', {
      event: entry.action, source: 'audit', gymId: entry.gymId ?? undefined, error: reason,
    });
  }
}
