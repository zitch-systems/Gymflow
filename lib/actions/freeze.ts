'use server';

import { actionError } from '@/lib/action-error';
import { friendlyDbError } from '@/lib/db-error';
import { revalidatePath } from 'next/cache';
import { requireMember, requireStaff, ADMIN_ROLES } from '@/lib/auth/dal';
import { createClient } from '@/lib/supabase/server';
import { load } from '@/lib/load';
import { redactOperationalText } from '@/lib/operational-core';
import { requestMemberFreeze } from '@/lib/member-freeze-core';
import { logAudit } from '@/lib/audit';
import { firstName, fmtDate, watDateISO } from '@/lib/format';
import { bookedFreeze } from '@/lib/membership-display';
import type { EmailContent } from '@/lib/email/layout';
import { memberAppUrl, sendGymEmail, type EmailCategory } from '@/lib/email/send';
import {
  MEMBER_TEMPLATES, freezeApproved, freezeCancelled, freezeDenied, freezeResumed, freezeStarted,
} from '@/lib/email/templates/member';

// Membership freeze — staff-approved flow with an explicit date window.
//
// Member requests: status='pause_requested' (only when the gym has
//   member_freeze_enabled — otherwise the request is rejected). They train as
//   usual until staff decide.
// Staff freeze/approve, starting today: status='paused', paused_at=now(), plus a
//   pause_start → pause_end window the resume credit is computed from.
// Staff freeze/approve, starting later: the same window on a membership that
//   stays active. lib/freeze-schedule.ts starts it on its first day, and ends
//   every freeze on the day the member is back.
// Staff resumes: status='active', end_date extended by the frozen days (capped
//   at the planned window) so the member gets back the days they lost.
//
// Writes to memberships are service-role-only by table policy, so the member's
// request goes through the admin client. Staff writes to member_subscriptions
// go through the RLS-scoped client (msub_update_staff policy authorises them).

export type ActionState = { ok: boolean; error: string | null; message?: string };

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

// Parse a YYYY-MM-DD form value into a validated ISO date string (UTC midnight),
// or null if it isn't a real calendar date.
function parseDate(value: FormDataEntryValue | null): string | null {
  const s = String(value ?? '').trim();
  if (!DATE_RE.test(s)) return null;
  const d = new Date(s + 'T00:00:00Z');
  if (Number.isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== s) return null;
  return s;
}

// WAT, not UTC: freeze windows are validated against date-only columns that
// the rest of the app writes in WAT. Between 23:00–00:00 WAT a UTC "today"
// is already tomorrow, so a window could validate against the wrong day.
const todayIso = () => watDateISO();
const daysBetween = (a: string, b: string) =>
  Math.round((Date.parse(b + 'T00:00:00Z') - Date.parse(a + 'T00:00:00Z')) / 86_400_000);

type Sb = Awaited<ReturnType<typeof createClient>>;
type StaffGym = Awaited<ReturnType<typeof requireStaff>>['gym'];

/**
 * Mail the member about a freeze decision staff just made.
 *
 * Every staff-side transition below needs the same thing — the member's
 * address, their own email opt-out, and a first name for the greeting — so the
 * lookup, the gate and the swallow live here once. The RESEND_API_KEY check
 * comes first: a gym with email switched off must not pay for a profile read on
 * every freeze. Staff read their own members' profiles under the existing RLS
 * policy, so no service role is involved.
 *
 * Never fails the action: the freeze is already written by the time this runs,
 * and a Resend outage must not turn a completed action into an error the
 * member's membership state doesn't match. What went wrong is logged.
 */
async function mailMember(
  supabase: Sb,
  gym: StaffGym,
  memberId: string | null,
  spec: { template: string; category: EmailCategory },
  build: (name: string) => EmailContent,
): Promise<void> {
  if (!memberId || !process.env.RESEND_API_KEY) return;
  try {
    const { data } = await load(supabase
      .from('profiles').select('email, full_name, notification_email').eq('id', memberId).maybeSingle());
    const email = (data?.email ?? '').trim();
    if (!email) return;
    await sendGymEmail({
      gym,
      to: { email, fullName: data?.full_name ?? null, wantsEmail: data?.notification_email !== false },
      template: spec.template,
      category: spec.category,
      ...build(firstName(data?.full_name)),
    });
  } catch (e) {
    console.error('[freeze] member could not be told by email:', redactOperationalText((e as Error).message, 300));
  }
}

// Web and native requests use the same scoped, concurrency-checked write.
export async function requestFreeze(_prev: ActionState, formData: FormData): Promise<ActionState> {
  try {
    const { user, gym } = await requireMember();
    const result = await requestMemberFreeze(await createClient(), user.id, gym, {
      start: formData.get('pauseStart'), end: formData.get('pauseEnd'), reason: formData.get('reason'),
    });
    if (result.ok) {
      revalidatePath('/dashboard');
      revalidatePath('/dashboard/profile');
    }
    return result;
  } catch (e) {
    return { ok: false, error: actionError(e, 'Your freeze request could not be saved. Please try again.') };
  }
}

// Shared validation for the freeze date window (used by approve + direct freeze).
function readWindow(formData: FormData): { start: string; end: string } | { error: string } {
  const today = todayIso();
  const start = parseDate(formData.get('pauseStart')) ?? today;
  const end = parseDate(formData.get('pauseEnd'));
  if (!end) return { error: 'Choose a valid resume (to) date.' };
  // Same floor as the pickers (min=today). resume_member_freeze credits days
  // from max(pause_start, paused_at), so a backdated start would be recorded
  // and announced but never credited back.
  if (start < today) return { error: 'The freeze cannot start before today.' };
  if (daysBetween(start, end) < 1) return { error: 'The resume date must be after the freeze start date.' };
  if (daysBetween(start, end) > 366) return { error: 'A freeze can’t be longer than a year.' };
  return { start, end };
}

/** Why this membership can't be frozen from that day, if it can't. */
function freezeProblem(sub: { end_date: string | null }, start: string): string | null {
  if (!sub.end_date || sub.end_date < todayIso()) return 'This membership has ended, so there’s nothing to freeze.';
  if (start > sub.end_date) return `This membership ends on ${fmtDate(sub.end_date)}, before the freeze would start. Choose an earlier date.`;
  return null;
}

/** A freeze that starts today starts now. One that starts later is only booked:
 *  the member trains as usual until that day. */
function freezeRow(win: { start: string; end: string }) {
  const later = win.start > todayIso();
  return {
    later,
    row: { status: later ? 'active' : 'paused', paused_at: later ? null : new Date().toISOString(), pause_start: win.start, pause_end: win.end },
    done: later
      ? `Freeze booked from ${fmtDate(win.start)} until ${fmtDate(win.end)}. They can train as usual until it starts.`
      : `Membership frozen until ${fmtDate(win.end)}.`,
  };
}

// Staff freezes an active membership directly, specifying the from → to window.
export async function freezeMembership(_prev: ActionState, formData: FormData): Promise<ActionState> {
  const subId = String(formData.get('subId') ?? '');
  if (!UUID_RE.test(subId)) return { ok: false, error: 'Invalid subscription id.' };
  const reason = String(formData.get('reason') ?? '').slice(0, 500);
  const win = readWindow(formData);
  if ('error' in win) return { ok: false, error: win.error };
  try {
    const { user, gym } = await requireStaff(ADMIN_ROLES);
    const supabase = await createClient();
    const { data: sub } = await load(supabase
      .from('member_subscriptions').select('id, status, member_id, end_date, pause_start, pause_end')
      .eq('id', subId).eq('gym_id', gym.id).maybeSingle());
    if (!sub) return { ok: false, error: 'Subscription not found in this gym.' };
    if (sub.status !== 'active') return { ok: false, error: 'Only an active membership can be frozen.' };
    if (bookedFreeze(sub)) return { ok: false, error: 'A freeze is already booked for this membership. Cancel it first to choose other dates.' };
    const problem = freezeProblem(sub, win.start);
    if (problem) return { ok: false, error: problem };
    const { later, row, done } = freezeRow(win);

    // Guarded on the status just checked: the read and this write are two
    // statements, and a second staff member (or the member cancelling) can
    // land between them. Zero rows back means the membership moved on.
    const { data: changed, error } = await supabase
      .from('member_subscriptions')
      .update({ ...row, pause_reason: reason || null })
      .eq('id', sub.id).eq('gym_id', gym.id).eq('status', 'active').is('pause_start', null)
      .select('id');
    if (error) return { ok: false, error: friendlyDbError(error) };
    if (!changed?.length) return { ok: false, error: 'This membership changed while you were working. Refresh and try again.' };

    void logAudit({
      action: later ? 'membership_freeze_booked' : 'membership_frozen',
      table: 'member_subscriptions',
      actorId: user.id, gymId: gym.id, recordId: sub.id,
      values: { member_id: sub.member_id, pause_start: win.start, pause_end: win.end },
    });

    // Staff froze this without the member asking, so the member finds out here
    // or at the door.
    await mailMember(supabase, gym, sub.member_id, MEMBER_TEMPLATES.freezeStarted, (name) => freezeStarted({
      gymName: gym.name,
      firstName: name,
      freezeStart: fmtDate(win.start),
      freezeEnd: fmtDate(win.end),
      dashboardUrl: memberAppUrl(gym),
      reason: reason || null,
      later,
    }));

    revalidatePath(`/admin/members/${sub.member_id}`);
    return { ok: true, error: null, message: done };
  } catch (e) {
    return { ok: false, error: actionError(e) };
  }
}

// Staff approves a pending member freeze request, setting the from → to window.
export async function approveFreeze(_prev: ActionState, formData: FormData): Promise<ActionState> {
  const subId = String(formData.get('subId') ?? '');
  if (!UUID_RE.test(subId)) return { ok: false, error: 'Invalid subscription id.' };
  const win = readWindow(formData);
  if ('error' in win) return { ok: false, error: win.error };
  try {
    const { user, gym } = await requireStaff(ADMIN_ROLES);
    const supabase = await createClient();
    // Load the row scoped to this gym; RLS also enforces this but we need the
    // status to sanity-check the transition. pause_reason is the member's own
    // words from the request — the approval mail quotes it back so the member
    // can see which request was approved.
    const { data: sub } = await load(supabase
      .from('member_subscriptions').select('id, status, member_id, end_date, pause_reason')
      .eq('id', subId).eq('gym_id', gym.id).maybeSingle());
    if (!sub) return { ok: false, error: 'Subscription not found in this gym.' };
    if (sub.status !== 'pause_requested') return { ok: false, error: 'No pending freeze request on this membership.' };
    const problem = freezeProblem(sub, win.start);
    if (problem) return { ok: false, error: problem };
    const { row, done } = freezeRow(win);

    // Guarded on the status just checked: the read and this write are two
    // statements, and a second staff member (or the member cancelling) can
    // land between them. Zero rows back means the membership moved on.
    const { data: changed, error } = await supabase
      .from('member_subscriptions')
      .update(row)
      .eq('id', sub.id).eq('gym_id', gym.id).eq('status', 'pause_requested')
      .select('id');
    if (error) return { ok: false, error: friendlyDbError(error) };
    if (!changed?.length) return { ok: false, error: 'This membership changed while you were working. Refresh and try again.' };

    void logAudit({
      action: 'membership_freeze_approved',
      table: 'member_subscriptions',
      actorId: user.id, gymId: gym.id, recordId: sub.id,
      values: { member_id: sub.member_id, pause_start: win.start, pause_end: win.end },
    });

    await mailMember(supabase, gym, sub.member_id, MEMBER_TEMPLATES.freezeApproved, (name) => freezeApproved({
      gymName: gym.name,
      firstName: name,
      freezeStart: fmtDate(win.start),
      freezeEnd: fmtDate(win.end),
      dashboardUrl: memberAppUrl(gym),
      reason: sub.pause_reason,
    }));

    revalidatePath(`/admin/members/${sub.member_id}`);
    return { ok: true, error: null, message: done };
  } catch (e) {
    return { ok: false, error: actionError(e) };
  }
}

export async function denyFreeze(_prev: ActionState, formData: FormData): Promise<ActionState> {
  const subId = String(formData.get('subId') ?? '');
  if (!UUID_RE.test(subId)) return { ok: false, error: 'Invalid subscription id.' };
  try {
    const { user, gym } = await requireStaff(ADMIN_ROLES);
    const supabase = await createClient();
    // end_date comes along because the refusal mail's whole reassurance is that
    // it hasn't moved.
    const { data: sub } = await load(supabase
      .from('member_subscriptions').select('id, status, member_id, end_date')
      .eq('id', subId).eq('gym_id', gym.id).maybeSingle());
    if (!sub) return { ok: false, error: 'Subscription not found in this gym.' };
    if (sub.status !== 'pause_requested') return { ok: false, error: 'No pending freeze request on this membership.' };

    // Guarded on the status just checked: the read and this write are two
    // statements, and a second staff member (or the member cancelling) can
    // land between them. Zero rows back means the membership moved on.
    const { data: changed, error } = await supabase
      .from('member_subscriptions')
      // The dates go too: on an active membership they would read as a booking.
      .update({ status: 'active', pause_start: null, pause_end: null, pause_reason: null })
      .eq('id', sub.id).eq('gym_id', gym.id).eq('status', 'pause_requested')
      .select('id');
    if (error) return { ok: false, error: friendlyDbError(error) };
    if (!changed?.length) return { ok: false, error: 'This membership changed while you were working. Refresh and try again.' };

    void logAudit({
      action: 'membership_freeze_denied',
      table: 'member_subscriptions',
      actorId: user.id, gymId: gym.id, recordId: sub.id,
      values: { member_id: sub.member_id },
    });

    await mailMember(supabase, gym, sub.member_id, MEMBER_TEMPLATES.freezeDenied, (name) => freezeDenied({
      gymName: gym.name,
      firstName: name,
      dashboardUrl: memberAppUrl(gym),
      endDate: sub.end_date ? fmtDate(sub.end_date) : null,
      // Deliberately blank. The form gives staff nowhere to write one, and the
      // only note on the row is the MEMBER's reason for asking — printing that
      // under "Reason" would read as the gym's grounds for refusing.
      reason: null,
    }));

    revalidatePath(`/admin/members/${sub.member_id}`);
    return { ok: true, error: null, message: 'Freeze request denied.' };
  } catch (e) {
    return { ok: false, error: actionError(e) };
  }
}

// Calls off a freeze that is booked but hasn't started. Nothing has to be given
// back: the member could train the whole time.
export async function cancelFreeze(_prev: ActionState, formData: FormData): Promise<ActionState> {
  const subId = String(formData.get('subId') ?? '');
  if (!UUID_RE.test(subId)) return { ok: false, error: 'Invalid subscription id.' };
  try {
    const { user, gym } = await requireStaff(ADMIN_ROLES);
    const supabase = await createClient();
    const { data: sub } = await load(supabase
      .from('member_subscriptions').select('id, status, member_id, end_date, pause_start, pause_end')
      .eq('id', subId).eq('gym_id', gym.id).maybeSingle());
    if (!sub) return { ok: false, error: 'Subscription not found in this gym.' };
    const booked = bookedFreeze(sub);
    if (!booked) return { ok: false, error: 'This freeze has already started or been cancelled. Refresh to see where it stands.' };

    // Guarded on the booking just read: the scheduled job may be starting it.
    const { data: changed, error } = await supabase
      .from('member_subscriptions')
      .update({ pause_start: null, pause_end: null, pause_reason: null })
      .eq('id', sub.id).eq('gym_id', gym.id).eq('status', sub.status ?? '').eq('pause_start', booked.start)
      .select('id');
    if (error) return { ok: false, error: friendlyDbError(error) };
    if (!changed?.length) return { ok: false, error: 'This membership changed while you were working. Refresh and try again.' };

    void logAudit({
      action: 'membership_freeze_cancelled',
      table: 'member_subscriptions',
      actorId: user.id, gymId: gym.id, recordId: sub.id,
      values: { member_id: sub.member_id, pause_start: booked.start, pause_end: booked.end },
    });

    await mailMember(supabase, gym, sub.member_id, MEMBER_TEMPLATES.freezeCancelled, (name) => freezeCancelled({
      gymName: gym.name,
      firstName: name,
      freezeStart: fmtDate(booked.start),
      freezeEnd: fmtDate(booked.end),
      dashboardUrl: memberAppUrl(gym),
      endDate: sub.end_date ? fmtDate(sub.end_date) : null,
    }));

    revalidatePath(`/admin/members/${sub.member_id}`);
    return { ok: true, error: null, message: 'Freeze cancelled. The membership carries on as usual.' };
  } catch (e) {
    return { ok: false, error: actionError(e) };
  }
}

// Resume a paused membership. Compensates the member by adding the frozen days
// (capped at the planned window) to end_date so no time is lost.
export async function resumeFreeze(_prev: ActionState, formData: FormData): Promise<ActionState> {
  const subId = String(formData.get('subId') ?? '');
  if (!UUID_RE.test(subId)) return { ok: false, error: 'Invalid subscription id.' };
  try {
    const { gym } = await requireStaff(ADMIN_ROLES);
    const supabase = await createClient();
    const { data, error } = await supabase.rpc('resume_member_freeze' as never, {
      p_gym_id: gym.id,
      p_subscription_id: subId,
    } as never);
    if (error) return { ok: false, error: friendlyDbError(error) };
    const resumed = data as unknown as {
      created: boolean; member_id: string; end_date: string;
      days_credited: number; status: string;
    } | null;
    if (!resumed) return { ok: false, error: 'Membership resume was not confirmed.' };
    if (!resumed.created) return { ok: true, error: null, message: 'Already resumed.' };

    // The credited days are the point of the whole flow — a member who was never
    // told how many they got back has no way to check the gym kept its word.
    await mailMember(supabase, gym, resumed.member_id, MEMBER_TEMPLATES.freezeResumed, (name) => freezeResumed({
      gymName: gym.name,
      firstName: name,
      daysCredited: resumed.days_credited,
      newEndDate: fmtDate(resumed.end_date),
      classesUrl: memberAppUrl(gym, '/classes'),
    }));

    revalidatePath(`/admin/members/${resumed.member_id}`);
    const days = resumed.days_credited;
    return {
      ok: true,
      error: null,
      message: days > 0
        ? `Resumed. Added ${days} day${days === 1 ? '' : 's'}.`
        : 'Resumed. No paid days were available to restore.',
    };
  } catch (e) {
    return { ok: false, error: actionError(e) };
  }
}
