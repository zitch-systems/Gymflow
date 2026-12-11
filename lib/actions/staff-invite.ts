'use server';

import { redirect } from 'next/navigation';
import { createClient } from '@/lib/supabase/server';
import { logAudit } from '@/lib/audit';
import { acceptStatusMessage, isInviteTokenShape } from '@/lib/staff-invites';

export type AcceptInviteState = { ok: boolean; error: string | null };

// The invitee's half of Add staff. Runs as the signed-in user: the RPC checks
// that their sign-in address is the invited one and does the link, profile and
// invite updates in one transaction. Nothing here uses the service role.
export async function acceptStaffInvite(_prev: AcceptInviteState, formData: FormData): Promise<AcceptInviteState> {
  const token = String(formData.get('token') ?? '');
  if (!isInviteTokenShape(token)) return { ok: false, error: acceptStatusMessage('not_found') };

  const supabase = await createClient();
  const { data: { user } } = await supabase.auth.getUser();
  if (!user) return { ok: false, error: 'Sign in with the invited email address first.' };

  const { data, error } = await supabase.rpc('accept_staff_invite' as never, { p_token: token } as never);
  if (error) return { ok: false, error: 'Could not accept the invite. Try again.' };
  const result = (data ?? {}) as { status?: string; gym_id?: string; role?: string };
  if (result.status !== 'accepted' && result.status !== 'already_accepted') {
    return { ok: false, error: acceptStatusMessage(result.status ?? 'not_found') };
  }
  if (result.status === 'accepted') {
    logAudit({ action: 'staff_invite_accepted', table: 'staff_invites', actorId: user.id, gymId: result.gym_id ?? null, recordId: user.id, values: { role: result.role } });
  }
  // /launch routes staff to the console (after the privileged-session check).
  redirect('/launch');
}
