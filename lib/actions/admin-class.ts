'use server';

import { friendlyDbError } from '@/lib/db-error';
import { revalidatePath } from 'next/cache';
import { redirect, unstable_rethrow } from 'next/navigation';
import { requireStaff, MANAGER_ROLES, ADMIN_ROLES } from '@/lib/auth/dal';
import { createClient } from '@/lib/supabase/server';
import { logAudit } from '@/lib/audit';
import { INTERVAL_PRESETS } from '@/lib/plan-duration';
import { TRAINER_ADDON_MAX } from '@/lib/plan-addon';
import { gymHasFeature, upgradeMessage } from '@/lib/entitlements';
import { firstName, fmt12Hr, fmtDate, watDateISO } from '@/lib/format';
import { inSlices } from '@/lib/notify';
import { memberAppUrl, sendGymEmail } from '@/lib/email/send';
import { MEMBER_TEMPLATES, classCancelled } from '@/lib/email/templates/member';

export type CState = { ok: boolean; error: string | null; message?: string };

type Sb = Awaited<ReturnType<typeof createClient>>;

// Resolve the plan form's billing period into stored columns. duration_days is
// the source of truth for daily/weekly; duration_months (NOT NULL) carries the
// rest and stays at 1 as a harmless placeholder for day-based plans.
function durationFromForm(fd: FormData): { duration_days: number | null; duration_months: number } {
  const interval = String(fd.get('interval') ?? 'monthly');
  const preset = INTERVAL_PRESETS.find((p) => p.value === interval);
  if (preset) return { duration_days: preset.days, duration_months: preset.months ?? 1 };
  const rawCount = Math.floor(Number(fd.get('custom_count') ?? 1));
  // Bounded: Infinity or a ten-digit typo would otherwise reach an integer column.
  const count = Number.isFinite(rawCount) ? Math.min(3650, Math.max(1, rawCount || 1)) : 1;
  return String(fd.get('custom_unit') ?? 'months') === 'days'
    ? { duration_days: count, duration_months: 1 }
    : { duration_days: null, duration_months: count };
}

// Attendance marks only. Cancelling goes through the booking-cancellation path
// (pack credit back, waitlist promotion) and a waitlisted seat is promoted by
// capacity logic, so neither may be set by a bare status write from here.
const BOOKING_STATUSES = new Set(['attended', 'no_show']);
// Rows the attendance buttons act on (the UI shows badges, not buttons, for
// cancelled and waitlisted bookings).
const MARKABLE_BOOKING_STATUSES = ['booked', 'attended', 'no_show'];
const BOOKING_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// #2 — mark class attendance (staff). RLS bookings_staff_update allows it.
export async function setBookingStatus(_prev: CState, formData: FormData): Promise<CState> {
  const bookingId = String(formData.get('bookingId') ?? '');
  const status = String(formData.get('status') ?? '');
  const scheduleId = String(formData.get('scheduleId') ?? '');
  if (!BOOKING_ID_RE.test(bookingId) || !BOOKING_STATUSES.has(status)) return { ok: false, error: 'Invalid request.' };
  try {
    // Admin-console attendance — restrict to admin staff (front desk included),
    // not bare requireStaff() which would also let an instructor mutate bookings
    // here. Coaches mark their own classes' attendance via the /coach surface.
    const { gym } = await requireStaff(ADMIN_ROLES);
    const supabase = await createClient();
    const { data: marked, error } = await supabase.from('class_bookings').update({ status })
      .eq('id', bookingId).eq('gym_id', gym.id).in('status', MARKABLE_BOOKING_STATUSES)
      .select('id');
    if (error) return { ok: false, error: friendlyDbError(error) };
    if (!marked?.length) return { ok: false, error: 'This booking was cancelled or moved. Refresh the page.' };
    if (scheduleId) revalidatePath(`/admin/classes/${scheduleId}`);
    return { ok: true, error: null };
  } catch (e) {
    unstable_rethrow(e);
    return { ok: false, error: (e as Error).message };
  }
}

// Upper bound for a plan or add-on price, in naira.
const MAX_PRICE = 100_000_000;

// A positive whole number no larger than `max`, or null. Fractions, negatives
// and Infinity are "not set" rather than something to hand an integer column.
function boundedInt(v: FormDataEntryValue | null, max: number): number | null {
  const n = Math.floor(Number(v ?? 0));
  return Number.isFinite(n) && n >= 1 && n <= max ? n : null;
}

// #4 — create / edit a membership plan (owner/manager via RLS).
export async function savePlan(_prev: CState, formData: FormData): Promise<CState> {
  const id = String(formData.get('id') ?? '') || null;
  const name = String(formData.get('name') ?? '').trim().slice(0, 80);
  const price = Number(formData.get('price') ?? 0);
  const { duration_days, duration_months } = durationFromForm(formData);
  const isActive = formData.get('is_active') === 'on';
  // Optional private-trainer add-on. ₦0 is meaningful (trainer bundled into the
  // plan price), so an empty box is 0 rather than "unset" — and the price is
  // only stored when the add-on is actually switched on, so an abandoned number
  // can't sit dormant and surprise members if it's re-enabled later.
  const trainerEnabled = formData.get('trainer_addon_enabled') === 'on';
  const trainerPriceRaw = Number(formData.get('trainer_addon_price') ?? 0);
  const trainerPrice = trainerEnabled && Number.isFinite(trainerPriceRaw) && trainerPriceRaw > 0
    ? trainerPriceRaw
    : 0;
  if (!name) return { ok: false, error: 'Plan name is required.' };
  if (!Number.isFinite(price) || price <= 0 || price > MAX_PRICE) return { ok: false, error: 'Enter a valid price.' };
  if (trainerEnabled && (!Number.isFinite(trainerPriceRaw) || trainerPriceRaw < 0 || trainerPriceRaw > MAX_PRICE)) {
    return { ok: false, error: 'Enter a valid private trainer price (0 or more).' };
  }
  if (trainerPrice > TRAINER_ADDON_MAX) {
    return { ok: false, error: `Private trainer price can't be more than ₦${TRAINER_ADDON_MAX.toLocaleString('en-NG')}.` };
  }
  try {
    const { user, gym } = await requireStaff(MANAGER_ROLES);
    const supabase = await createClient();
    const addon = { trainer_addon_enabled: trainerEnabled, trainer_addon_price: trainerPrice };
    if (id) {
      // A Paystack Plan pins one amount, and paystack_plan_code_trainer was
      // created for plan price + add-on price. Editing either number leaves the
      // cached code billing auto-renewing members the OLD combined total
      // forever, so drop it and let ensurePlanCode mint a fresh one at the new
      // amount on the next opt-in.
      //
      // paystack_plan_code — the BASE plan's cached code — pins the plan price
      // alone and needs exactly the same treatment for exactly the same reason:
      // without this, raising Monthly from ₦10,000 to ₦15,000 left the next
      // member to opt into auto-renew quoted ₦15,000 by the UI and charged the
      // cached Plan's ₦10,000 on checkout AND on every cycle after it, because
      // /transaction/initialize ignores the amount when a plan code is present
      // (lib/paystack.ts). Only the price moves the base total, so the add-on
      // columns don't clear it.
      const { data: before } = await supabase.from('membership_plans')
        .select('price, duration_days, duration_months, trainer_addon_enabled, trainer_addon_price').eq('id', id).eq('gym_id', gym.id).maybeSingle();
      const priceChanged = before != null && Number(before.price) !== price;
      const periodChanged = before != null && (
        Number(before.duration_days ?? 0) !== Number(duration_days ?? 0)
        || Number(before.duration_months ?? 0) !== Number(duration_months ?? 0)
      );
      const totalChanged = priceChanged || (before != null && (
        Boolean(before.trainer_addon_enabled) !== trainerEnabled
        || Number(before.trainer_addon_price ?? 0) !== trainerPrice
      ));
      const { error } = await supabase.from('membership_plans')
        .update({
          name, price, duration_days, duration_months, is_active: isActive, ...addon,
          ...(totalChanged || periodChanged ? { paystack_plan_code_trainer: null } : {}),
          ...(priceChanged || periodChanged ? { paystack_plan_code: null } : {}),
        }).eq('id', id).eq('gym_id', gym.id);
      if (error) return { ok: false, error: friendlyDbError(error) };
    } else {
      const { error } = await supabase.from('membership_plans')
        .insert({ gym_id: gym.id, name, price, duration_days, duration_months, currency: 'NGN', is_active: isActive, ...addon });
      if (error) return { ok: false, error: friendlyDbError(error) };
    }
    logAudit({ action: id ? 'plan_updated' : 'plan_created', table: 'membership_plans', actorId: user.id, gymId: gym.id, recordId: id, values: { name, price, duration_days, duration_months, ...addon } });
    // Every member-facing surface that reads membership_plans (price, name,
    // features, duration) must re-render after this write, or the member
    // clicks Renew from a stale amount and the checkout re-reads live pricing
    // — payment is safe, but the sticker shock is exactly the trust break
    // this catches. The admin console redirect below covers /admin/pricing.
    revalidatePath('/g/[slug]', 'page');
    revalidatePath('/join/[slug]', 'page');
    revalidatePath('/dashboard');
    revalidatePath('/dashboard/renew');
    revalidatePath('/dashboard/wallet');
  } catch (e) {
    unstable_rethrow(e);
    return { ok: false, error: (e as Error).message };
  }
  redirect('/admin/pricing');
}

// #4 — create a class + its weekly schedule (owner/manager via RLS). The class
// can run on several days at the same time slot: the form posts one `day_<n>`
// checkbox per selected weekday, and we write one class_schedules row per day.
export async function createClass(_prev: CState, formData: FormData): Promise<CState> {
  const name = String(formData.get('name') ?? '').trim().slice(0, 80);
  const category = String(formData.get('category') ?? '').trim().slice(0, 60) || null;
  const capacity = boundedInt(formData.get('max_capacity'), 10_000);
  const duration = boundedInt(formData.get('duration_minutes'), 1_440);
  const startTime = String(formData.get('start_time') ?? '');
  const endTime = String(formData.get('end_time') ?? '');
  const room = String(formData.get('room') ?? '').trim().slice(0, 80) || null;
  // Collect every ticked weekday (day_0 … day_6). Fall back to a single
  // day_of_week field for backward compatibility with any old form.
  const days: number[] = [];
  for (let d = 0; d <= 6; d++) if (formData.get(`day_${d}`) === 'on') days.push(d);
  if (days.length === 0) {
    const single = Number(formData.get('day_of_week') ?? -1);
    if (!Number.isNaN(single) && single >= 0 && single <= 6) days.push(single);
  }
  if (!name) return { ok: false, error: 'Class name is required.' };
  if (days.length === 0) return { ok: false, error: 'Choose at least one day of the week.' };
  if (!startTime || !endTime) return { ok: false, error: 'Set a start and end time.' };
  if (endTime <= startTime) return { ok: false, error: 'End time must be after the start time.' };
  try {
    const { user, gym } = await requireStaff(MANAGER_ROLES);
    // Tier gate: class scheduling is Growth+ (the pricing matrix the billing
    // page displays — this is where it's actually enforced).
    if (!gymHasFeature(gym, 'class_scheduling')) return { ok: false, error: upgradeMessage('class_scheduling') };
    const supabase = await createClient();
    const classId = (globalThis.crypto as Crypto).randomUUID();
    const { error: cErr } = await supabase.from('classes')
      .insert({ id: classId, gym_id: gym.id, name, category, max_capacity: capacity, duration_minutes: duration, is_active: true });
    if (cErr) return { ok: false, error: friendlyDbError(cErr) };
    const rows = days.map((day_of_week) => ({ gym_id: gym.id, class_id: classId, day_of_week, start_time: startTime, end_time: endTime, room, is_active: true }));
    const { error: sErr } = await supabase.from('class_schedules').insert(rows);
    if (sErr) {
      // Don't leave a class with no sessions behind: it would show in the list
      // with an empty timetable and a retry would create a second one.
      await supabase.from('classes').delete().eq('id', classId).eq('gym_id', gym.id);
      return { ok: false, error: friendlyDbError(sErr) };
    }
    logAudit({ action: 'class_created', table: 'classes', actorId: user.id, gymId: gym.id, recordId: classId, values: { name, days, startTime } });
    // Member class list and any deep-link class page need to re-render or the
    // new session doesn't appear until the RSC cache expires.
    revalidatePath('/classes');
    revalidatePath('/classes/[id]', 'page');
  } catch (e) {
    unstable_rethrow(e);
    return { ok: false, error: (e as Error).message };
  }
  redirect('/admin/classes');
}

// #4 — edit a class + its weekly schedule (owner/manager via RLS).
export async function updateClass(_prev: CState, formData: FormData): Promise<CState> {
  const classId = String(formData.get('class_id') ?? '');
  const scheduleId = String(formData.get('schedule_id') ?? '');
  const name = String(formData.get('name') ?? '').trim().slice(0, 80);
  const category = String(formData.get('category') ?? '').trim().slice(0, 60) || null;
  const capacity = boundedInt(formData.get('max_capacity'), 10_000);
  const duration = boundedInt(formData.get('duration_minutes'), 1_440);
  const dow = Number(formData.get('day_of_week') ?? -1);
  const startTime = String(formData.get('start_time') ?? '');
  const endTime = String(formData.get('end_time') ?? '');
  const room = String(formData.get('room') ?? '').trim().slice(0, 80) || null;
  if (!classId) return { ok: false, error: 'Missing class.' };
  if (!name) return { ok: false, error: 'Class name is required.' };
  if (Number.isNaN(dow) || dow < 0 || dow > 6) return { ok: false, error: 'Choose a day of week.' };
  if (!startTime || !endTime) return { ok: false, error: 'Set a start and end time.' };
  if (endTime <= startTime) return { ok: false, error: 'End time must be after the start time.' };
  try {
    const { user, gym } = await requireStaff(MANAGER_ROLES);
    if (!gymHasFeature(gym, 'class_scheduling')) return { ok: false, error: upgradeMessage('class_scheduling') };
    const supabase = await createClient();
    const { error: cErr } = await supabase.from('classes')
      .update({ name, category, max_capacity: capacity, duration_minutes: duration }).eq('id', classId).eq('gym_id', gym.id);
    if (cErr) return { ok: false, error: friendlyDbError(cErr) };
    if (scheduleId) {
      const { error: sErr } = await supabase.from('class_schedules')
        .update({ day_of_week: dow, start_time: startTime, end_time: endTime, room }).eq('id', scheduleId).eq('gym_id', gym.id);
      if (sErr) return { ok: false, error: friendlyDbError(sErr) };
    } else {
      const { error: sErr } = await supabase.from('class_schedules')
        .insert({ gym_id: gym.id, class_id: classId, day_of_week: dow, start_time: startTime, end_time: endTime, room, is_active: true });
      if (sErr) return { ok: false, error: friendlyDbError(sErr) };
    }
    logAudit({ action: 'class_updated', table: 'classes', actorId: user.id, gymId: gym.id, recordId: classId, values: { name, dow, startTime } });
    revalidatePath('/classes');
    revalidatePath('/classes/[id]', 'page');
  } catch (e) {
    unstable_rethrow(e);
    return { ok: false, error: (e as Error).message };
  }
  redirect('/admin/classes');
}

/** One member with a live seat on a class that is about to be deleted. */
type CancelledSeat = {
  email: string;
  fullName: string | null;
  wantsEmail: boolean;
  className: string;
  instructor: string | null;
  /** booking_date of the occurrence they hold. */
  date: string;
  /** Schedule start_time (24h), or null if the row went missing. */
  time: string | null;
  location: string | null;
};

/**
 * Everyone still holding a seat on this class, with the facts their
 * cancellation email needs.
 *
 * MUST be called BEFORE the schedules are deleted:
 * class_bookings.class_schedule_id is ON DELETE CASCADE, so deleting them takes
 * every booking with it and the recipient list stops existing.
 *
 * Only 'booked' rows and only future occurrences — a waitlist place isn't a
 * booking to release, and "your class is cancelled" about last Tuesday's session
 * is noise. A member booked onto two weekdays of the same class gets one email
 * per cancelled session, because that is two sessions they planned around.
 */
async function cancelledSeats(supabase: Sb, gymId: string, classId: string): Promise<CancelledSeat[]> {
  // Three reads to build a list nobody will be mailed from is not worth paying
  // for on a delete.
  if (!process.env.RESEND_API_KEY) return [];
  const [{ data: cls }, { data: scheds }] = await Promise.all([
    supabase.from('classes').select('name, instructor').eq('id', classId).eq('gym_id', gymId).maybeSingle(),
    supabase.from('class_schedules').select('id, start_time, room').eq('class_id', classId).eq('gym_id', gymId),
  ]);
  const schedById = new Map((scheds ?? []).map((s) => [s.id, s]));
  if (schedById.size === 0) return [];

  // Keyed on the schedule ids rather than class_bookings.class_id: that column
  // is ON DELETE SET NULL and nullable, and a booking whose class_id was cleared
  // is still a member standing outside a locked studio.
  const { data: bookings } = await supabase
    .from('class_bookings').select('member_id, booking_date, class_schedule_id')
    .eq('gym_id', gymId).in('class_schedule_id', [...schedById.keys()])
    .eq('status', 'booked').gte('booking_date', watDateISO());
  const ids = [...new Set((bookings ?? []).map((b) => b.member_id).filter(Boolean) as string[])];
  if (ids.length === 0) return [];

  const { data: people } = await supabase
    .from('profiles').select('id, email, full_name, notification_email').in('id', ids);
  const byId = new Map((people ?? []).map((p) => [p.id, p]));

  const seats: CancelledSeat[] = [];
  for (const b of bookings ?? []) {
    const person = b.member_id ? byId.get(b.member_id) : null;
    const email = (person?.email ?? '').trim();
    if (!email || !b.booking_date) continue;
    const sched = b.class_schedule_id ? schedById.get(b.class_schedule_id) : null;
    seats.push({
      email,
      fullName: person?.full_name ?? null,
      wantsEmail: person?.notification_email !== false,
      className: cls?.name ?? 'Class',
      instructor: cls?.instructor ?? null,
      date: b.booking_date,
      time: sched?.start_time ?? null,
      location: sched?.room ?? null,
    });
  }
  return seats;
}

// #4 — remove a class and its schedules (owner/manager via RLS).
export async function deleteClass(_prev: CState, formData: FormData): Promise<CState> {
  const classId = String(formData.get('class_id') ?? '');
  if (!classId) return { ok: false, error: 'Missing class.' };
  try {
    const { user, gym } = await requireStaff(MANAGER_ROLES);
    const supabase = await createClient();

    // Read the recipients BEFORE anything is deleted. The delete below cascades
    // through class_bookings, so by the time it returns there is no list left to
    // query — which is why deleting a class used to silently strand every member
    // who had booked it.
    //
    // Fail-soft on its own: collecting who to email must never block the delete
    // the staff member actually asked for. If this read throws, we lose the
    // notifications, not the action.
    const seats = await cancelledSeats(supabase, gym.id, classId).catch(() => []);

    await supabase.from('class_schedules').delete().eq('class_id', classId).eq('gym_id', gym.id);
    const { error } = await supabase.from('classes').delete().eq('id', classId).eq('gym_id', gym.id);
    if (error) return { ok: false, error: friendlyDbError(error) };
    logAudit({ action: 'class_deleted', table: 'classes', actorId: user.id, gymId: gym.id, recordId: classId });
    revalidatePath('/classes');
    revalidatePath('/classes/[id]', 'page');

    // Now tell them. Sliced so a popular class doesn't fire eighty sends at once
    // and time the action out. Best-effort: the class is already gone.
    try {
      const spec = MEMBER_TEMPLATES.classCancelled;
      await inSlices(seats, 5, (seat) => sendGymEmail({
        gym,
        to: { email: seat.email, fullName: seat.fullName, wantsEmail: seat.wantsEmail },
        template: spec.template,
        category: spec.category,
        ...classCancelled({
          gymName: gym.name,
          firstName: firstName(seat.fullName),
          className: seat.className,
          date: fmtDate(seat.date),
          time: seat.time ? fmt12Hr(seat.time) : '',
          instructor: seat.instructor,
          location: seat.location,
          // The delete form gives staff nowhere to write one, and an invented
          // reason on a cancellation is worse than none.
          reason: null,
          classesUrl: memberAppUrl(gym, '/classes'),
        }),
      }));
    } catch { /* bonus channel */ }
  } catch (e) {
    unstable_rethrow(e);
    return { ok: false, error: (e as Error).message };
  }
  redirect('/admin/classes');
}
