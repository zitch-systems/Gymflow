'use server';

import { actionError, UserError } from '@/lib/action-error';
import { friendlyDbError } from '@/lib/db-error';
import { friendlyAuthError } from '@/lib/auth/auth-error';
import { revalidatePath } from 'next/cache';
import { redirect, unstable_rethrow } from 'next/navigation';
import { requireStaff, ADMIN_ROLES } from '@/lib/auth/dal';
import { createClient } from '@/lib/supabase/server';
import { createAdminClient } from '@/lib/supabase/admin';
import { logAudit } from '@/lib/audit';
import { load, loadAll, loadExtra, save, saveExtra } from '@/lib/load';
import { redactOperationalText } from '@/lib/operational-core';
import { findAccountByEmail } from '@/lib/account-lookup';
import { splitName, normalizeNgPhone, firstName, fmtDate, daysLeft, watDateISO } from '@/lib/format';
import { ADMITTING_STATUSES, membershipDisplayState } from '@/lib/membership-display';
import { entryToday, untilPhrase } from '@/lib/membership-entry';
import { memberAppUrl, sendGymEmail } from '@/lib/email/send';
import { deliverDoorEvent } from '@/lib/notify';
import {
  MEMBER_TEMPLATES, membershipPaused, membershipResumed, receipt, welcome,
  type ReceiptMethod,
} from '@/lib/email/templates/member';
import type { SupabaseClient } from '@supabase/supabase-js';

export type ActionState = { ok: boolean; error: string | null; message?: string };

const PAYMENT_METHODS = new Set(['card', 'bank_transfer', 'cash', 'crypto']);
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// payments.payment_method → the spelling the receipt template prints. 'crypto'
// is the one front-desk option the template has no word for; 'transfer' is the
// closest true statement (the member moved funds, they didn't present a card)
// and a receipt with a coarse method beats no receipt for money that was paid.
const RECEIPT_METHOD: Record<string, ReceiptMethod> = {
  cash: 'cash', card: 'card', bank_transfer: 'bank_transfer', crypto: 'transfer',
};

// Resolve the acting staff's gym + a member-scoped client, and verify the
// target member actually belongs to this gym. RLS (staff_* policies) is the
// real authority on the writes; this is the in-app guard + scoping.
async function ctx(memberId: string) {
  const { user, gym } = await requireStaff(ADMIN_ROLES);
  // memberId is interpolated into the PostgREST .or() filter below; reject
  // anything that isn't a clean UUID so it can't smuggle in extra filter terms.
  if (!UUID_RE.test(memberId)) throw new UserError('Member not found in this gym.');
  const supabase = await createClient();
  const { data: link } = await load(supabase
    .from('gym_member_links')
    .select('id, is_active')
    .eq('gym_id', gym.id)
    .or(`member_id.eq.${memberId},user_id.eq.${memberId}`)
    .maybeSingle());
  if (!link) throw new UserError('Member not found in this gym.');
  // `gym` is the full row requireStaff already loaded — the member-facing mail
  // below is dressed in its logo, colour and subdomain, so handing it back here
  // saves every send site re-reading the gym it is already acting as.
  return { gymId: gym.id, gym, supabase, actorId: user.id, isActive: link.is_active !== false };
}

// The member's address + their own email opt-out. Three send sites in this file
// need exactly this, and the RESEND_API_KEY check belongs in front of the read:
// a gym with email switched off shouldn't pay for a round-trip on every payment,
// renewal and suspension just to discover that. Staff can read their own
// members' profiles under the existing RLS policy — no service role needed.
async function mailTarget(supabase: SupabaseClient, memberId: string) {
  if (!process.env.RESEND_API_KEY) return null;
  const data = (await loadExtra('a member’s email address', supabase
    .from('profiles').select('email, full_name, notification_email').eq('id', memberId).maybeSingle()))?.data;
  const email = (data?.email ?? '').trim();
  if (!email) return null;
  return { email, fullName: data?.full_name ?? null, wantsEmail: data?.notification_email !== false };
}

// Name + price of a plan, scoped to this gym. Receipts quote both; the welcome
// mail quotes the name. Same gym scoping as extendSubscription — a plan_id from
// a form never gets to name another gym's plan in a member's inbox.
async function planFor(supabase: SupabaseClient, gymId: string, planId: string | null) {
  if (!planId) return null;
  const data = (await loadExtra('the plan on a receipt', supabase
    .from('membership_plans').select('name, price').eq('id', planId).eq('gym_id', gymId).maybeSingle()))?.data;
  return data ? { name: (data.name as string | null) ?? null, price: Number(data.price ?? 0) } : null;
}

// Why the desk can't let a member in today, or null when it can. The same rule
// as the member's own check-in, so an ended membership can't slip in through a
// front-desk code or a manual check-in.
async function entryRefusal(supabase: SupabaseClient, gymId: string, memberId: string, whose: string): Promise<string | null> {
  const entry = await entryToday(supabase, gymId, memberId);
  if (entry.allowed) return null;
  return entry.frozen
    ? `${whose} membership is frozen${untilPhrase(entry.until)}. Resume it on their page before checking them in.`
    : `${whose} membership isn’t active. Renew before checking in.`;
}

// Days left on the active subscription, for the WhatsApp check-in confirmation.
// Null when that isn't known — the message then just says the membership is
// active rather than inventing a number.
async function daysLeftFor(supabase: SupabaseClient, gymId: string, memberId: string): Promise<number | null> {
  const sub = await loadExtra('the days left for a check-in message', supabase
    .from('member_subscriptions').select('end_date')
    .eq('gym_id', gymId).eq('member_id', memberId).in('status', [...ADMITTING_STATUSES])
    .lte('start_date', watDateISO())
    .order('end_date', { ascending: false }).limit(1).maybeSingle());
  const end = (sub?.data as { end_date: string | null } | null | undefined)?.end_date ?? null;
  if (!end) return null;
  return daysLeft(end);
}

// How long an open visit has been running, in whole minutes.
function minutesSince(startedAt: string | null | undefined): number | null {
  if (!startedAt) return null;
  const ms = Date.now() - new Date(startedAt).getTime();
  return ms > 0 ? Math.round(ms / 60_000) : null;
}

// The member's open visit today (WAT): checked in, not yet checked out — the
// row check-out closes. Mirrors openVisit in lib/actions/checkin.ts.
async function openVisit(supabase: SupabaseClient, gymId: string, memberId: string) {
  // checked_in_at rides along so check-out can tell the member how long they
  // trained — the WhatsApp confirmation quotes it.
  const { data } = await load(supabase.from('check_ins').select('id, checked_in_at')
    .eq('member_id', memberId).eq('gym_id', gymId)
    .eq('status', 'active').is('checked_out_at', null)
    .order('checked_in_at', { ascending: false })
    .limit(1).maybeSingle());
  return data;
}

// Close an open visit: stamp checked_out_at, flip status to 'completed'. The
// used_at-style IS NULL guard makes a concurrent double check-out a no-op.
async function closeVisit(supabase: SupabaseClient, visitId: string) {
  const { error } = await supabase.from('check_ins')
    .update({ checked_out_at: new Date().toISOString(), status: 'completed' })
    .eq('id', visitId).is('checked_out_at', null);
  if (error) throw new UserError(friendlyDbError(error, 'We couldn’t check this member out. Please try again.'));
}

export async function manualCheckIn(_prev: ActionState, formData: FormData): Promise<ActionState> {
  const memberId = String(formData.get('memberId') ?? '');
  try {
    const { gymId, supabase, isActive } = await ctx(memberId);
    if (!isActive) return { ok: false, error: 'This member is suspended. Reactivate them before checking in.' };
    // De-dupe while the member is inside so a self + front-desk check-in (or a
    // double tap) doesn't inflate visit counts — mirrors selfCheckIn. A visit
    // closed by check-out earlier today doesn't block re-entry.
    const already = await openVisit(supabase, gymId, memberId);
    if (already) {
      revalidatePath(`/admin/members/${memberId}`);
      revalidatePath('/admin/staff-checkin');
      return { ok: true, error: null, message: 'Already checked in.' };
    }
    const refused = await entryRefusal(supabase, gymId, memberId, 'This');
    if (refused) return { ok: false, error: refused };
    const { error } = await supabase.from('check_ins').insert({
      gym_id: gymId, member_id: memberId,
      checked_in_at: new Date().toISOString(), status: 'active', check_in_method: 'front_desk',
    });
    if (error) {
      if (error.code === '23505' && await openVisit(supabase, gymId, memberId)) {
        revalidatePath(`/admin/members/${memberId}`);
        revalidatePath('/admin/staff-checkin');
        return { ok: true, error: null, message: 'Already checked in.' };
      }
      return { ok: false, error: 'We couldn’t record this check-in. Please try again.' };
    }
    // The member's own confirmation. Staff see the result on this screen; until
    // now the person it happened to saw nothing.
    deliverDoorEvent({ memberId, gymId, action: 'checked_in', daysLeft: await daysLeftFor(supabase, gymId, memberId) });
    revalidatePath(`/admin/members/${memberId}`);
    revalidatePath('/admin/staff-checkin');
    return { ok: true, error: null, message: 'Checked in.' };
  } catch (e) {
    return { ok: false, error: actionError(e) };
  }
}

export async function manualCheckOut(_prev: ActionState, formData: FormData): Promise<ActionState> {
  const memberId = String(formData.get('memberId') ?? '');
  try {
    const { gymId, supabase } = await ctx(memberId);
    const open = await openVisit(supabase, gymId, memberId);
    if (!open) return { ok: false, error: 'Not checked in right now.' };
    await closeVisit(supabase, open.id);
    deliverDoorEvent({ memberId, gymId, action: 'checked_out', sessionMinutes: minutesSince(open.checked_in_at) });
    revalidatePath(`/admin/members/${memberId}`);
    revalidatePath('/admin/staff-checkin');
    return { ok: true, error: null, message: 'Checked out.' };
  } catch (e) {
    return { ok: false, error: actionError(e) };
  }
}

// Redeem a front-desk code the member generated on their check-in page (see
// generateCheckinCode in lib/actions/checkin.ts): checks the member in, or out
// if they're already inside. Codes are single-use — burning one is an UPDATE
// guarded by used_at IS NULL, so of two concurrent redeems exactly one wins.
//
// Everything is read and decided before the code is burned, so a failed read or a
// refusal leaves the member with a code that still works once they've renewed.
export async function redeemCheckinCode(_prev: ActionState, formData: FormData): Promise<ActionState> {
  const code = String(formData.get('code') ?? '').replace(/\D/g, '');
  if (code.length !== 6) return { ok: false, error: 'Enter the 6-digit code.' };
  try {
    const { gym } = await requireStaff(ADMIN_ROLES);
    const supabase = await createClient();
    const nowIso = new Date().toISOString();

    const { data: match } = await load(supabase.from('checkin_codes')
      .select('id, member_id')
      .eq('gym_id', gym.id).eq('code', code)
      .is('used_at', null).gt('expires_at', nowIso)
      .order('created_at', { ascending: false })
      .limit(1).maybeSingle());
    if (!match) return { ok: false, error: 'Invalid or expired code. Ask the member for a fresh one.' };

    const memberId = match.member_id;
    const [{ data: profile }, { data: link }, open] = await loadAll([
      supabase.from('profiles').select('full_name, email').eq('id', memberId).maybeSingle(),
      supabase.from('gym_member_links').select('is_active').eq('gym_id', gym.id)
        .or(`member_id.eq.${memberId},user_id.eq.${memberId}`).maybeSingle(),
      openVisit(supabase, gym.id, memberId),
    ]);
    const name = profile?.full_name ?? profile?.email ?? 'Member';

    // Someone already inside may always leave.
    if (!open && link && link.is_active === false) {
      return { ok: false, error: `${name} is suspended. Reactivate them before checking in.` };
    }
    const refused = open ? null : await entryRefusal(supabase, gym.id, memberId, `${name}’s`);
    if (refused) return { ok: false, error: refused };

    const { data: burned } = await save(supabase.from('checkin_codes')
      .update({ used_at: nowIso }).eq('id', match.id).is('used_at', null).select('id'));
    if (!burned?.length) return { ok: false, error: 'That code was just used. Ask the member for a fresh one.' };

    if (open) {
      await closeVisit(supabase, open.id);
      deliverDoorEvent({ memberId, gymId: gym.id, action: 'checked_out', sessionMinutes: minutesSince(open.checked_in_at) });
      revalidatePath('/admin/staff-checkin');
      revalidatePath(`/admin/members/${memberId}`);
      return { ok: true, error: null, message: `${name} checked out.` };
    }

    const { error } = await supabase.from('check_ins').insert({
      gym_id: gym.id, member_id: memberId,
      checked_in_at: nowIso, status: 'active', check_in_method: 'code',
    });
    if (error) {
      if (error.code === '23505' && await openVisit(supabase, gym.id, memberId)) {
        revalidatePath('/admin/staff-checkin');
        revalidatePath(`/admin/members/${memberId}`);
        return { ok: true, error: null, message: `${name} is already checked in.` };
      }
      return { ok: false, error: friendlyDbError(error) };
    }
    // This is the path the member asked for by reading out a code, so the
    // confirmation closes the loop they opened in the WhatsApp thread.
    deliverDoorEvent({ memberId, gymId: gym.id, action: 'checked_in', daysLeft: await daysLeftFor(supabase, gym.id, memberId) });
    revalidatePath('/admin/staff-checkin');
    revalidatePath(`/admin/members/${memberId}`);
    return { ok: true, error: null, message: `${name} checked in.` };
  } catch (e) {
    return { ok: false, error: actionError(e) };
  }
}

// One RPC commits the ledger, coverage, receipt identity and audit together.
// Retrying after an ambiguous network response uses the same receipt and UUID.
async function saveStaffPayment(formData: FormData, renewal: boolean): Promise<ActionState> {
  const memberId = String(formData.get('memberId') ?? '');
  const planId = String(formData.get('planId') ?? '') || null;
  const operationId = String(formData.get('operationId') ?? '');
  const receiptReference = String(formData.get('receiptReference') ?? '').trim();
  const reason = String(formData.get('reason') ?? '').trim();
  const method = String(formData.get('method') ?? 'cash');
  const extend = renewal || formData.get('extend') === 'on';
  const amount = renewal ? null : Number(formData.get('amount'));
  if (!UUID_RE.test(operationId) || !receiptReference || receiptReference.length > 120)
    return { ok: false, error: 'Enter the receipt number or bank reference for this payment.' };
  if (reason.length < 3 || reason.length > 500) return { ok: false, error: 'Enter a short payment reason.' };
  if (!PAYMENT_METHODS.has(method)) return { ok: false, error: 'Invalid payment method.' };
  if (extend && !planId) return { ok: false, error: 'Choose a plan to extend membership.' };
  if (amount !== null && (!Number.isFinite(amount) || amount <= 0 || !Number.isSafeInteger(Math.round(amount * 100))))
    return { ok: false, error: 'Enter a valid amount.' };
  try {
    const { gymId, gym, supabase } = await ctx(memberId);
    const { data, error } = await supabase.rpc('record_staff_payment' as never, {
      p_operation_id: operationId, p_gym_id: gymId, p_member_id: memberId,
      p_receipt: receiptReference, p_amount_kobo: amount === null ? null : Math.round(amount * 100),
      p_method: method, p_plan_id: planId, p_extend: extend, p_reason: reason,
    } as never);
    if (error) {
      console.error('[staff-payment] save not confirmed:', error.code);
      const rejected = ['22023', '42501', '23503'].includes(error.code ?? '');
      return { ok: false, error: rejected ? friendlyDbError(error, 'This payment could not be recorded. Check the details and try again.') : 'We could not confirm the save. Retry with the same receipt number; do not take another payment.' };
    }
    const saved = data as unknown as { created: boolean; payment_id: string; end_date: string | null; amount_kobo: number };
    if (!saved || typeof saved.created !== 'boolean' || !saved.payment_id || !Number.isSafeInteger(Number(saved.amount_kobo)))
      return { ok: false, error: 'We could not confirm the save. Retry with the same receipt number; do not take another payment.' };
    revalidatePath(`/admin/members/${memberId}`);
    revalidatePath('/admin/analytics');
    if (!saved.created) return { ok: true, error: null, message: 'This receipt is already recorded. Membership was not extended again.' };
    const paid = Number(saved.amount_kobo) / 100;
    // Delivery is supplementary. The durable receipt/audit already committed.
    try {
      const { error: notificationError } = await supabase.from('notifications').insert({
        gym_id: gymId, user_id: memberId, type: 'payment', channel: 'in_app',
        title: 'Payment received', body: `₦${paid.toLocaleString('en-NG')} payment recorded. Receipt: ${receiptReference}.`,
      });
      if (notificationError) console.warn('[staff-payment] receipt notification failed:', notificationError.code);
      const to = await mailTarget(supabase, memberId);
      if (to) {
        const plan = await planFor(supabase, gymId, planId);
        const spec = MEMBER_TEMPLATES.receipt;
        await sendGymEmail({ gym, to, template: spec.template, category: spec.category,
          ...receipt({ gymName: gym.name, firstName: firstName(to.fullName), amountNaira: paid,
            method: RECEIPT_METHOD[method] ?? 'cash', planName: plan?.name ?? null,
            paidOn: fmtDate(watDateISO()), endDate: saved.end_date ? fmtDate(saved.end_date) : null,
            reference: receiptReference, dashboardUrl: memberAppUrl(gym) }),
        });
      }
    } catch (e) {
      // Committed money must never be undone by delivery failure.
      console.error('[staff-payment] receipt not sent:', redactOperationalText((e as Error).message, 300));
    }
    return { ok: true, error: null, message: extend ? 'Payment recorded and membership extended.' : 'Payment recorded.' };
  } catch (e) {
    unstable_rethrow(e);
    if (e instanceof UserError) return { ok: false, error: actionError(e) };
    console.error('[staff-payment] save interrupted:', redactOperationalText((e as Error).message, 300));
    return { ok: false, error: 'We could not confirm the save. Retry with the same receipt number; do not take another payment.' };
  }
}

export async function recordPayment(_prev: ActionState, formData: FormData): Promise<ActionState> {
  return saveStaffPayment(formData, false);
}
export async function renewMembership(_prev: ActionState, formData: FormData): Promise<ActionState> {
  return saveStaffPayment(formData, true);
}

export async function setMemberActive(_prev: ActionState, formData: FormData): Promise<ActionState> {
  const memberId = String(formData.get('memberId') ?? '');
  const active = formData.get('active') === 'true';
  try {
    const { gymId, gym, supabase, actorId } = await ctx(memberId);
    const { error } = await supabase.from('gym_member_links')
      .update({ is_active: active })
      .eq('gym_id', gymId)
      .or(`member_id.eq.${memberId},user_id.eq.${memberId}`);
    if (error) return { ok: false, error: friendlyDbError(error) };
    logAudit({ action: active ? 'member_reactivated' : 'member_suspended', table: 'gym_member_links', actorId, gymId, recordId: memberId });

    // Suspension is invisible from the member's side until they're turned away
    // at the door, so it's the one membership state change that has to leave the
    // building. Category 'updates' — a gym that finds the renewal nudges pushy
    // can switch those off without also muting "your card stopped working".
    try {
      const to = await mailTarget(supabase, memberId);
      if (to) {
        const spec = active ? MEMBER_TEMPLATES.membershipResumed : MEMBER_TEMPLATES.membershipPaused;
        // Only the reactivation quotes an end date ("you're covered to…"), so
        // only that branch pays for the read.
        const sub = active
          ? (await loadExtra('the end date for a reactivation email', supabase
            .from('member_subscriptions').select('end_date')
            .eq('gym_id', gymId).eq('member_id', memberId).eq('status', 'active')
            .order('end_date', { ascending: false }).limit(1).maybeSingle()))?.data
          : null;
        const content = active
          ? membershipResumed({
            gymName: gym.name,
            firstName: firstName(to.fullName),
            classesUrl: memberAppUrl(gym, '/classes'),
            endDate: sub?.end_date ? fmtDate(sub.end_date) : null,
          })
          : membershipPaused({
            gymName: gym.name,
            firstName: firstName(to.fullName),
            dashboardUrl: memberAppUrl(gym),
            pausedOn: fmtDate(watDateISO()),
          });
        await sendGymEmail({ gym, to, template: spec.template, category: spec.category, ...content });
      }
    } catch (e) {
      console.error('[admin-member] member could not be told about their access:', redactOperationalText((e as Error).message, 300));
    }

    revalidatePath(`/admin/members/${memberId}`);
    return { ok: true, error: null, message: active ? 'Member reactivated.' : 'Member suspended.' };
  } catch (e) {
    return { ok: false, error: actionError(e) };
  }
}

// Add a walk-in member to the staff's gym.
//
// profiles.id references auth.users(id), so a member record needs an auth user
// behind it; the old version inserted a freshly minted uuid and every insert
// failed on that foreign key. The account is created here on the service role
// with NO password and an unconfirmed identifier, so nobody can sign in to it
// until the member proves they own the address (password reset to that email
// confirms it and sets a password). The signup trigger (handle_new_user)
// creates the profile; this then points it at the gym and links it.
//
// Order matters: the caller is checked as staff of THIS gym (requireStaff)
// before the service-role client exists, and the gym id comes from that check,
// never from the form. An email that already has a GymFlow account is refused
// rather than linked: that account belongs to someone, and they join a gym
// themselves (the gym's join link), not because staff typed their address.
export async function addMember(_prev: ActionState, formData: FormData): Promise<ActionState> {
  const fullName = String(formData.get('full_name') ?? '').trim().slice(0, 120);
  const rawEmail = String(formData.get('email') ?? '').trim().toLowerCase().slice(0, 254);
  const phone = normalizeNgPhone(String(formData.get('phone') ?? ''));
  if (!fullName) return { ok: false, error: 'Enter the member’s name.' };
  if (!phone) return { ok: false, error: 'Enter a valid phone number (e.g. 080 1234 5678).' };
  if (rawEmail && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(rawEmail)) return { ok: false, error: 'Enter a valid email address, or leave it blank.' };
  const email = rawEmail || null;

  let memberId: string;
  try {
    const { user, gym } = await requireStaff(ADMIN_ROLES);

    const admin = createAdminClient();

    if (email) {
      const found = await findAccountByEmail(admin, email);
      if (!found.ok) return { ok: false, error: 'Could not check for an existing account. Try again.' };
      if (found.account) {
        return { ok: false, error: 'That email already has a GymFlow account. Ask them to join from your gym’s join link instead, or leave the email blank.' };
      }
    }

    // GoTrue needs an email or a phone. Prefer the email (it is how the member
    // can claim the account later). Without one, the phone goes in as E.164;
    // it is unconfirmed and phone sign-in is not offered, so it is an
    // identifier only.
    const names = splitName(fullName);
    const { data: created, error: authErr } = await admin.auth.admin.createUser({
      ...(email ? { email, email_confirm: false } : { phone: `234${phone.slice(1)}`, phone_confirm: false }),
      user_metadata: { full_name: fullName, ...names, phone, signup_source: 'staff_walk_in' },
    });
    if (authErr || !created?.user) {
      const msg = (authErr?.message ?? '').toLowerCase();
      if (msg.includes('phone') && (msg.includes('already') || msg.includes('exists') || msg.includes('registered'))) {
        return { ok: false, error: 'Another member already uses this phone number. Add their email address so the two can be told apart.' };
      }
      if (msg.includes('already') || msg.includes('exists') || msg.includes('registered')) {
        return { ok: false, error: 'That email already has a GymFlow account. Ask them to join from your gym’s join link instead, or leave the email blank.' };
      }
      return { ok: false, error: friendlyAuthError(authErr, 'Could not create the member. Try again.') };
    }
    memberId = created.user.id;

    // full_name is GENERATED in the live DB — write first/last; it derives the rest.
    // Upsert: handle_new_user normally created the row already (gym-less).
    const { error: pErr } = await admin.from('profiles').upsert({
      id: memberId, user_id: memberId, gym_id: gym.id, ...names, email, phone, role: 'member', is_active: true,
    });
    const { error: lErr } = pErr ? { error: null } : await admin.from('gym_member_links').insert({
      gym_id: gym.id, user_id: memberId, member_id: memberId, joined_at: new Date().toISOString(),
      is_active: true, status: 'active', onboarding_method: 'admin',
    });
    if (pErr || lErr) {
      // Don't leave a gym-less account behind for a retry to trip over.
      await saveExtra('the removal of a half-made member account', admin.auth.admin.deleteUser(memberId));
      return { ok: false, error: friendlyDbError((pErr ?? lErr)!, 'Could not add the member. Try again.') };
    }

    logAudit({ action: 'member_added', table: 'profiles', actorId: user.id, gymId: gym.id, recordId: memberId });

    // Email is the only channel that reaches a walk-in until they claim their
    // account. Best-effort, and last: the member exists either way.
    try {
      if (email && process.env.RESEND_API_KEY) {
        const spec = MEMBER_TEMPLATES.welcome;
        await sendGymEmail({
          gym,
          // notification_email defaults true on the row just written, so there
          // is nothing to look up — and welcome is 'critical' regardless.
          to: { email, fullName },
          template: spec.template,
          category: spec.category,
          ...welcome({
            gymName: gym.name,
            firstName: firstName(fullName),
            dashboardUrl: memberAppUrl(gym),
            memberCode: gym.member_code,
            planName: null,
            endDate: null,
          }),
        });
      }
    } catch (e) {
      console.error('[admin-member] welcome email not sent:', redactOperationalText((e as Error).message, 300));
    }
  } catch (e) {
    return { ok: false, error: actionError(e) };
  }
  redirect(`/admin/members/${memberId}`);
}

// Assign (or clear) the private trainer a member paid for.
//
// The add-on is sold at checkout without naming a person — the gym matches them
// afterwards, which is this action. The pairing lands in instructor_subscriptions,
// the table that already models member ↔ instructor and feeds the coach's client
// list, earnings and payouts; nothing new is invented to hold it.
//
// Writes go through the service-role client because instructor_subscriptions is
// deliberately service-role-only (20260801120000_lock_instructor_subscriptions_writes.sql):
// an instructor who could INSERT their own row could inflate the earnings sum
// that pays them. Staff authorization is enforced here instead, by ctx().
export async function assignTrainer(_prev: ActionState, formData: FormData): Promise<ActionState> {
  const memberId = String(formData.get('memberId') ?? '');
  const instructorId = String(formData.get('instructorId') ?? '');
  // Empty is a real choice: it un-assigns, for a member matched to the wrong
  // coach or one whose coach has left.
  const clearing = instructorId === '';
  if (!clearing && !UUID_RE.test(instructorId)) return { ok: false, error: 'Choose a trainer.' };
  try {
    const { gymId, supabase, actorId } = await ctx(memberId);
    const today = watDateISO();

    // The membership the trainer time was bought with. Its trainer_addon flag is
    // the receipt that the member paid for a trainer at all.
    const { data: sub } = await load(supabase
      .from('member_subscriptions')
      .select('id, status, start_date, end_date, trainer_addon')
      .eq('gym_id', gymId).eq('member_id', memberId)
      .order('end_date', { ascending: false }).limit(1).maybeSingle());

    const admin = createAdminClient() as unknown as SupabaseClient;
    let matched: string | null = null;
    if (!clearing) {
      const over = !sub || membershipDisplayState({
        status: sub.status, startDate: sub.start_date, daysRemaining: daysLeft(sub.end_date), today,
      }) === 'expired';
      let until = sub?.trainer_addon && !over ? sub.end_date : null;
      if (!until) {
        // Renewed without a trainer before the time they had paid for was up:
        // what is left of it can still move to another coach.
        const { data: running } = await load(supabase.from('instructor_subscriptions')
          .select('end_date').eq('gym_id', gymId).eq('member_id', memberId).eq('status', 'active').gte('end_date', today)
          .order('end_date', { ascending: false }).limit(1).maybeSingle());
        until = running?.end_date ?? null;
      }
      if (!until) {
        return { ok: false, error: sub?.trainer_addon
          ? 'This membership has ended. You can match them with a trainer once they renew with one.'
          : 'This member hasn’t paid for the private trainer add-on.' };
      }

      // Instructors only, active only. A member matched to a coach who no longer
      // works here is worse than an unmatched one: it looks handled.
      const { data: staff } = await load(supabase.from('gym_staff_links')
        .select('user_id').eq('gym_id', gymId).eq('user_id', instructorId)
        .eq('role', 'instructor').eq('is_active', true).maybeSingle());
      if (!staff) return { ok: false, error: 'That trainer isn’t an active instructor at this gym.' };

      const { data: added, error: insErr } = await admin.from('instructor_subscriptions').insert({
        gym_id: gymId, instructor_id: instructorId, member_id: memberId,
        // From today, not from the day the membership began: this coach wasn't
        // training them before now.
        status: 'active', start_date: sub && sub.start_date > today ? sub.start_date : today, end_date: until,
        // amount_paid drives the coach's payout balance, and this action moves
        // no money — the member already paid the gym at checkout. Leave it at 0
        // and let the gym settle with the coach through the payout queue.
        amount_paid: 0,
      }).select('id').single();
      if (insErr) return { ok: false, error: friendlyDbError(insErr) };
      matched = added.id as string;
    }

    // One live pairing per member per gym. The new one is saved first: the other
    // way round, a failure in between left the member with no trainer at all.
    let previous = admin.from('instructor_subscriptions')
      .update({ status: 'cancelled', updated_at: new Date().toISOString() })
      .eq('gym_id', gymId).eq('member_id', memberId).eq('status', 'active');
    if (matched) previous = previous.neq('id', matched);
    const { error: clearErr } = await previous;
    if (clearErr) return { ok: false, error: friendlyDbError(clearErr) };

    logAudit({
      action: clearing ? 'member_trainer_unassigned' : 'member_trainer_assigned',
      table: 'instructor_subscriptions',
      actorId, gymId, recordId: memberId,
      values: { instructor_id: clearing ? null : instructorId, member_subscription_id: sub?.id ?? null },
    });

    revalidatePath(`/admin/members/${memberId}`);
    return { ok: true, error: null, message: clearing ? 'Trainer unassigned.' : 'Trainer assigned.' };
  } catch (e) {
    return { ok: false, error: actionError(e) };
  }
}
