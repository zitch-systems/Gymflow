import 'server-only';
import { UserError } from '@/lib/action-error';
import type { AppSupabase } from '@/lib/api-app';
import { createAdminClient } from '@/lib/supabase/admin';
import { logAudit } from '@/lib/audit';
import { redactOperationalText } from '@/lib/operational-core';
import { fmtDate, watDateISO } from '@/lib/format';
import { bookedFreeze } from '@/lib/membership-display';
import { getContact, getGymStaffEmails } from '@/lib/email/recipients';
import { platformAppUrl, sendPlatformEmail } from '@/lib/email/send';
import { freezeRequested } from '@/lib/email/templates/platform';

type Gym = { id: string; name: string; member_freeze_enabled?: boolean | null };
export type FreezeResult = { ok: boolean; error: string | null; message?: string };
const DAY = 86_400_000;
const daysBetween = (a: string, b: string) => Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / DAY);
const realDate = (value: unknown): string | null => {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return null;
  const date = new Date(`${value}T00:00:00Z`);
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value ? value : null;
};

export function memberFreezeWindow(startValue: unknown, endValue: unknown, today = watDateISO()): { start: string; end: string } | { error: string } {
  const start = startValue === '' || startValue == null ? today : realDate(startValue);
  const end = realDate(endValue);
  if (!start) return { error: 'Choose a valid freeze start date.' } as const;
  if (!end) return { error: 'Choose a valid resume date.' } as const;
  if (start < today) return { error: 'The freeze cannot start before today.' } as const;
  const days = daysBetween(start, end);
  if (days < 1) return { error: 'The resume date must be after the freeze start date.' } as const;
  if (days > 366) return { error: 'A freeze can’t be longer than a year.' } as const;
  return { start, end } as const;
}

type FreezeableSub = { status: string | null; start_date: string | null; end_date: string | null; pause_start: string | null; pause_end: string | null };

/** Why this member can't ask for a freeze right now, in words for them, or null
 *  when they can. The profile page, the app and the request itself all go by it. */
export function freezeUnavailable(sub: FreezeableSub | null, gym: Pick<Gym, 'member_freeze_enabled'>, today = watDateISO()): string | null {
  if (!sub) return 'No active membership to freeze.';
  if (sub.status === 'paused') return 'Your membership is frozen. Contact the gym to resume.';
  if (!sub.end_date || sub.end_date < today) return 'Your membership has ended. Renew it first.';
  if (sub.status === 'pause_requested') return 'Freeze requested. You can train as usual while staff decide.';
  if (bookedFreeze(sub)) return 'Your freeze is booked. You can train as usual until it starts. Contact the gym to change it.';
  if (gym.member_freeze_enabled === false) return 'Your gym doesn’t offer self-service freezes. Ask staff for help.';
  if (sub.status !== 'active') return 'Resolve your membership payment before requesting a freeze.';
  if (sub.start_date && sub.start_date > today) return 'You can request a freeze once your membership starts.';
  if (daysBetween(today, sub.end_date) < 7) return 'Your membership has too little time left to freeze. Renew first.';
  return null;
}

/** Read with the authenticated caller's client; never return provider credentials. */
export async function memberMembershipState(supabase: AppSupabase, userId: string, gym: Gym) {
  const { data: sub, error } = await supabase.from('member_subscriptions')
    .select('id, status, start_date, end_date, pause_start, pause_end, pause_reason, auto_debit_enabled, paystack_subscription_code')
    .eq('member_id', userId).eq('gym_id', gym.id)
    .in('status', ['active', 'pause_requested', 'paused', 'past_due'])
    .order('end_date', { ascending: false }).limit(1).maybeSingle();
  if (error) throw new UserError('Membership could not be loaded. Please try again.');
  const today = watDateISO();
  const unavailable = freezeUnavailable(sub, gym, today);
  return {
    today,
    gym: { id: gym.id, name: gym.name },
    subscription: sub ? {
      id: sub.id, status: sub.status, start_date: sub.start_date, end_date: sub.end_date,
      pause_start: sub.pause_start, pause_end: sub.pause_end, pause_reason: sub.pause_reason,
      auto_renew: sub.auto_debit_enabled === true,
    } : null,
    freeze: { enabled: gym.member_freeze_enabled !== false, can_request: unavailable === null, unavailable_reason: unavailable },
  };
}

/** Caller identity and gym must come from requireMember/requireApiMember. */
export async function requestMemberFreeze(
  supabase: AppSupabase, userId: string, gym: Gym,
  input: { start: unknown; end: unknown; reason: unknown },
): Promise<FreezeResult> {
  const win = memberFreezeWindow(input.start, input.end);
  if ('error' in win) return { ok: false, error: win.error };
  const state = await memberMembershipState(supabase, userId, gym);
  const sub = state.subscription;
  if (!sub || !state.freeze.can_request) return { ok: false, error: state.freeze.unavailable_reason };
  if (!sub.end_date || win.start > sub.end_date) return { ok: false, error: 'Freeze start date is after your membership ends. Pick an earlier date.' };
  const reason = typeof input.reason === 'string' ? input.reason.trim().slice(0, 500) : '';
  const admin = createAdminClient();
  // Compare the state read above: a concurrent approval, cancellation or
  // renewal must not be overwritten, and repeated requests must send one notice.
  let update = admin.from('member_subscriptions')
    .update({ status: 'pause_requested', pause_start: win.start, pause_end: win.end, pause_reason: reason || null })
    .eq('id', sub.id).eq('gym_id', gym.id).eq('member_id', userId).eq('status', 'active').is('pause_start', null).eq('end_date', sub.end_date);
  update = sub.start_date ? update.eq('start_date', sub.start_date) : update.is('start_date', null);
  const { data: saved, error } = await update.select('id').maybeSingle();
  if (error) return { ok: false, error: 'Your freeze request could not be saved. Please try again.' };
  if (!saved) return { ok: false, error: 'Your membership changed. Refresh before requesting a freeze.' };
  void logAudit({ action: 'membership_freeze_requested', table: 'member_subscriptions',
    actorId: userId, gymId: gym.id, recordId: sub.id,
    values: { reason: reason || null, pause_start: win.start, pause_end: win.end } });
  if (process.env.RESEND_API_KEY) {
    try {
      const [staff, me] = await Promise.all([getGymStaffEmails(admin, gym.id), getContact(admin, userId)]);
      if (staff.length) await sendPlatformEmail({ to: staff, template: 'gym_freeze_requested',
        ...freezeRequested({ gymName: gym.name, memberName: me?.fullName?.trim() || me?.email || 'A member',
          startDate: fmtDate(win.start), endDate: fmtDate(win.end), reason: reason || null,
          reviewUrl: platformAppUrl(`/admin/members/${userId}`) }) });
    } catch (e) {
      // A notice failure must not undo a saved request.
      console.error('[freeze] staff could not be told by email:', redactOperationalText((e as Error).message, 300));
    }
  }
  return { ok: true, error: null, message: 'Freeze requested. Staff will review it shortly, and you can train as usual until then.' };
}
