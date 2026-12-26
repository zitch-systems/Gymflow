'use server';

import { actionError, UserError } from '@/lib/action-error';
import { friendlyDbError } from '@/lib/db-error';
import { revalidatePath } from 'next/cache';
import { redirect } from 'next/navigation';
import { requireStaff, MANAGER_ROLES, ADMIN_ROLES } from '@/lib/auth/dal';
import { createAdminClient } from '@/lib/supabase/admin';
import { createClient } from '@/lib/supabase/server';
import { logAudit } from '@/lib/audit';
import { nextOccurrenceDate } from '@/lib/class-dates';
import { CLASS_LEVELS } from '@/lib/class-levels';
import { adminOrNull, getContact } from '@/lib/email/recipients';
import { finishLater } from '@/lib/finish-later';
import { load, loadAll, saveExtra } from '@/lib/load';
import { redactOperationalText } from '@/lib/operational-core';
import { INTERVAL_PRESETS, MAX_PLAN_DAYS, MAX_PLAN_MONTHS } from '@/lib/plan-duration';
import { TRAINER_ADDON_MAX } from '@/lib/plan-addon';
import { gymHasFeature, upgradeMessage } from '@/lib/entitlements';
import { firstName, fmt12Hr, fmtDate, watDateISO, watNow } from '@/lib/format';
import { inSlices } from '@/lib/notify';
import { memberAppUrl, sendGymEmail } from '@/lib/email/send';
import { MEMBER_TEMPLATES, classCancelled, classRetimed } from '@/lib/email/templates/member';
import { isUuid } from '@/lib/uuid';

export type CState = { ok: boolean; error: string | null; message?: string };

type Sb = Awaited<ReturnType<typeof createClient>>;
type Gym = Awaited<ReturnType<typeof requireStaff>>['gym'];

// Resolve the plan form's billing period into stored columns. duration_days is
// the source of truth for daily/weekly; duration_months (NOT NULL) carries the
// rest and stays at 1 as a harmless placeholder for day-based plans.
//
// Null for a length nobody could pay for: every payment, online or at the desk,
// is refused beyond MAX_PLAN_DAYS / MAX_PLAN_MONTHS. The plan would go on sale
// and fail at the till.
function durationFromForm(fd: FormData): { duration_days: number | null; duration_months: number } | null {
  const interval = String(fd.get('interval') ?? 'monthly');
  const preset = INTERVAL_PRESETS.find((p) => p.value === interval);
  if (preset) return { duration_days: preset.days, duration_months: preset.months ?? 1 };
  const count = Number(fd.get('custom_count') ?? 1);
  const inDays = String(fd.get('custom_unit') ?? 'months') === 'days';
  if (!Number.isInteger(count) || count < 1 || count > (inDays ? MAX_PLAN_DAYS : MAX_PLAN_MONTHS)) return null;
  return inDays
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
    return { ok: false, error: actionError(e) };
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
  const period = durationFromForm(formData);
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
  if (!period) return { ok: false, error: `Enter a billing period of 1 to ${MAX_PLAN_DAYS} days, or 1 to ${MAX_PLAN_MONTHS} months.` };
  const { duration_days, duration_months } = period;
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
      //
      // Read or stop: saving without knowing the old price would keep the code.
      const { data: before } = await load(supabase.from('membership_plans')
        .select('price, duration_days, duration_months, trainer_addon_enabled, trainer_addon_price').eq('id', id).eq('gym_id', gym.id).maybeSingle());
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
    return { ok: false, error: actionError(e) };
  }
  redirect('/admin/pricing');
}

/** What the form says about the class itself: the same on every day it runs. */
function classFacts(formData: FormData) {
  const level = String(formData.get('level') ?? '');
  return {
    name: String(formData.get('name') ?? '').trim().slice(0, 80),
    category: String(formData.get('category') ?? '').trim().slice(0, 60) || null,
    description: String(formData.get('description') ?? '').trim().slice(0, 1000) || null,
    level: level in CLASS_LEVELS ? level : 'all',
    max_capacity: boundedInt(formData.get('max_capacity'), 10_000),
    duration_minutes: boundedInt(formData.get('duration_minutes'), 1_440),
  };
}

/** Who the form says teaches the class: one of the gym's instructors, or nobody yet.
 *  Null leaves it as it is, for a name that isn't on the staff list. */
async function teacherFrom(formData: FormData, gymId: string): Promise<{ id: string | null; name: string | null } | null> {
  const choice = String(formData.get('instructor_id') ?? '');
  if (choice === 'same') return null;
  if (!choice) return { id: null, name: null };
  const admin = createAdminClient();
  const link = isUuid(choice) && (await load(admin.from('gym_staff_links').select('user_id')
    .eq('gym_id', gymId).eq('user_id', choice).eq('role', 'instructor').eq('is_active', true).maybeSingle())).data;
  if (!link) throw new UserError('That instructor isn’t on your staff any more. Choose someone else.');
  return { id: choice, name: (await getContact(admin, choice))?.fullName?.trim() || null };
}

// #4 — create a class + its weekly schedule (owner/manager via RLS). The class
// can run on several days at the same time slot: the form posts one `day_<n>`
// checkbox per selected weekday, and we write one class_schedules row per day.
export async function createClass(_prev: CState, formData: FormData): Promise<CState> {
  const facts = classFacts(formData);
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
  if (!facts.name) return { ok: false, error: 'Class name is required.' };
  if (days.length === 0) return { ok: false, error: 'Choose at least one day of the week.' };
  if (!startTime || !endTime) return { ok: false, error: 'Set a start and end time.' };
  if (endTime <= startTime) return { ok: false, error: 'End time must be after the start time.' };
  try {
    const { user, gym } = await requireStaff(MANAGER_ROLES);
    // Tier gate: class scheduling is Growth+ (the pricing matrix the billing
    // page displays — this is where it's actually enforced).
    if (!gymHasFeature(gym, 'class_scheduling')) return { ok: false, error: upgradeMessage('class_scheduling') };
    const supabase = await createClient();
    const teacher = await teacherFrom(formData, gym.id);
    const classId = (globalThis.crypto as Crypto).randomUUID();
    const { error: cErr } = await supabase.from('classes')
      .insert({ id: classId, gym_id: gym.id, ...facts, instructor: teacher?.name, is_active: true });
    if (cErr) return { ok: false, error: friendlyDbError(cErr) };
    const rows = days.map((day_of_week) => ({ gym_id: gym.id, class_id: classId, instructor_id: teacher?.id, day_of_week, start_time: startTime, end_time: endTime, room, is_active: true }));
    const { error: sErr } = await supabase.from('class_schedules').insert(rows);
    if (sErr) {
      // Don't leave a class with no sessions behind: it would show in the list
      // with an empty timetable and a retry would create a second one.
      await saveExtra('the removal of a class without sessions', supabase.from('classes').delete().eq('id', classId).eq('gym_id', gym.id));
      return { ok: false, error: friendlyDbError(sErr) };
    }
    logAudit({ action: 'class_created', table: 'classes', actorId: user.id, gymId: gym.id, recordId: classId, values: { name: facts.name, days, startTime, instructor: teacher?.name } });
    // Member class list and any deep-link class page need to re-render or the
    // new session doesn't appear until the RSC cache expires.
    revalidatePath('/classes');
    revalidatePath('/classes/[id]', 'page');
  } catch (e) {
    return { ok: false, error: actionError(e) };
  }
  redirect('/admin/classes');
}

// #4 — edit a class + one of its weekly sessions (owner/manager via RLS).
export async function updateClass(_prev: CState, formData: FormData): Promise<CState> {
  const classId = String(formData.get('class_id') ?? '');
  const scheduleId = String(formData.get('schedule_id') ?? '');
  const facts = classFacts(formData);
  const dow = Number(formData.get('day_of_week') ?? -1);
  const startTime = String(formData.get('start_time') ?? '');
  const endTime = String(formData.get('end_time') ?? '');
  const room = String(formData.get('room') ?? '').trim().slice(0, 80) || null;
  if (!classId || !scheduleId) return { ok: false, error: 'Missing class.' };
  if (!facts.name) return { ok: false, error: 'Class name is required.' };
  if (Number.isNaN(dow) || dow < 0 || dow > 6) return { ok: false, error: 'Choose a day of week.' };
  if (!startTime || !endTime) return { ok: false, error: 'Set a start and end time.' };
  if (endTime <= startTime) return { ok: false, error: 'End time must be after the start time.' };
  try {
    const { user, gym } = await requireStaff(MANAGER_ROLES);
    if (!gymHasFeature(gym, 'class_scheduling')) return { ok: false, error: upgradeMessage('class_scheduling') };
    const supabase = await createClient();
    const teacher = await teacherFrom(formData, gym.id);
    // Read before the times change: these people are told what they booked.
    const seats = (await bookedSeats(supabase, gym.id, classId)).filter((s) => s.slot === scheduleId);

    const { error: cErr } = await supabase.from('classes')
      .update({ ...facts, ...(teacher && { instructor: teacher.name }) }).eq('id', classId).eq('gym_id', gym.id);
    if (cErr) return { ok: false, error: friendlyDbError(cErr) };
    const { error: sErr } = await supabase.from('class_schedules')
      .update({ day_of_week: dow, start_time: startTime, end_time: endTime, room }).eq('id', scheduleId).eq('gym_id', gym.id);
    if (sErr) return { ok: false, error: friendlyDbError(sErr) };
    if (teacher) {
      const { error: tErr } = await supabase.from('class_schedules')
        .update({ instructor_id: teacher.id }).eq('class_id', classId).eq('gym_id', gym.id);
      if (tErr) return { ok: false, error: friendlyDbError(tErr) };
    }

    // A place on a day the class no longer runs is no place. Going by the bookings
    // rather than by what was just changed, so that saving again finishes the job if
    // this part fails.
    const lost = seats.filter((s) => new Date(`${s.date}T00:00:00Z`).getUTCDay() !== dow);
    if (lost.length) {
      const { error: bErr } = await supabase.from('class_bookings')
        .update({ status: 'cancelled', cancelled_at: new Date().toISOString() })
        .eq('gym_id', gym.id).eq('class_schedule_id', scheduleId).in('status', ['booked', 'waitlisted'])
        .in('booking_date', [...new Set(lost.map((s) => s.date))]);
      if (bErr) return { ok: false, error: 'The class has moved, but the bookings for its old day are still there. Save again to cancel them.' };
      finishLater(tellCancelled(gym, lost, `It now runs on ${WEEKDAYS[dow]}s at ${fmt12Hr(startTime)}.`));
    }
    const kept = seats.filter((s) => !lost.includes(s) && s.time.slice(0, 5) !== startTime.slice(0, 5));
    if (kept.length) finishLater(tellRetimed(gym, kept, startTime, room));

    logAudit({ action: 'class_updated', table: 'classes', actorId: user.id, gymId: gym.id, recordId: classId, values: { name: facts.name, dow, startTime, ...(teacher && { instructor: teacher.name }) } });
    revalidatePath('/classes');
    revalidatePath('/classes/[id]', 'page');
  } catch (e) {
    return { ok: false, error: actionError(e) };
  }
  redirect('/admin/classes');
}

/** One member's place in a class session that is still to come. */
type Seat = {
  memberId: string;
  email: string;
  fullName: string | null;
  wantsEmail: boolean;
  className: string;
  instructor: string | null;
  /** The weekly session it belongs to. */
  slot: string;
  /** Day of the session they hold. */
  date: string;
  /** Start of the session (24h). */
  time: string;
  location: string | null;
};

/**
 * Everyone booked on this class, with what a message to them needs.
 *
 * MUST be called BEFORE the schedules are deleted:
 * class_bookings.class_schedule_id is ON DELETE CASCADE, so deleting them takes
 * every booking with it and the recipient list stops existing.
 *
 * Only 'booked' rows and only sessions still to come — a waitlist place isn't a
 * booking to release, and "your class is cancelled" about this morning's session
 * is noise. A member booked onto two weekdays of the same class is in here once
 * per session, because that is two sessions they planned around.
 */
async function bookedSeats(supabase: Sb, gymId: string, classId: string): Promise<Seat[]> {
  const [{ data: cls }, { data: scheds }] = await loadAll([
    supabase.from('classes').select('name, instructor').eq('id', classId).eq('gym_id', gymId).maybeSingle(),
    supabase.from('class_schedules').select('id, day_of_week, start_time, room').eq('class_id', classId).eq('gym_id', gymId),
  ]);
  const schedById = new Map((scheds ?? []).map((s) => [s.id, s]));
  if (schedById.size === 0) return [];

  // Keyed on the schedule ids rather than class_bookings.class_id: that column
  // is ON DELETE SET NULL and nullable, and a booking whose class_id was cleared
  // is still a member standing outside a locked studio.
  const { data: bookings } = await load(supabase
    .from('class_bookings').select('member_id, booking_date, class_schedule_id')
    .eq('gym_id', gymId).in('class_schedule_id', [...schedById.keys()])
    .eq('status', 'booked').gte('booking_date', watDateISO()));
  const ids = [...new Set((bookings ?? []).map((b) => b.member_id).filter(Boolean) as string[])];
  if (ids.length === 0) return [];

  const { data: people } = await load(supabase
    .from('profiles').select('id, email, full_name, notification_email').in('id', ids));
  const byId = new Map((people ?? []).map((p) => [p.id, p]));

  const now = watNow();
  return (bookings ?? []).flatMap((b) => {
    const sched = b.class_schedule_id && schedById.get(b.class_schedule_id);
    if (!sched || !b.member_id || !b.booking_date) return [];
    // Today's session may have been and gone.
    if (b.booking_date === watDateISO(now) && nextOccurrenceDate(now.getUTCDay(), sched.start_time, now) !== b.booking_date) return [];
    const person = byId.get(b.member_id);
    return [{
      memberId: b.member_id,
      email: (person?.email ?? '').trim(),
      fullName: person?.full_name ?? null,
      wantsEmail: person?.notification_email !== false,
      className: cls?.name ?? 'Class',
      instructor: cls?.instructor ?? null,
      slot: sched.id,
      date: b.booking_date,
      time: sched.start_time,
      location: sched.room ?? null,
    }];
  });
}

const WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

/** Tell everyone booked, in the app and by email. Never throws: the timetable has
 *  already changed. In slices, so a popular class doesn't fire eighty emails at once. */
async function tellBooked(
  gym: Gym, seats: Seat[],
  notice: (seat: Seat) => { title: string; body: string },
  mail: (seat: Seat) => Omit<Parameters<typeof sendGymEmail>[0], 'gym' | 'to'>,
): Promise<void> {
  try {
    const admin = adminOrNull();
    if (admin && seats.length) {
      await saveExtra('the notices about a changed class', admin.from('notifications').insert(seats.map((s) => ({
        gym_id: gym.id, user_id: s.memberId, type: 'class', channel: 'in_app', ...notice(s),
      }))));
    }
    await inSlices(seats.filter((s) => s.email), 5, (s) => sendGymEmail({
      gym, to: { email: s.email, fullName: s.fullName, wantsEmail: s.wantsEmail }, ...mail(s),
    }));
  } catch (e) {
    console.error('[class] members could not be told that a class changed:', redactOperationalText((e as Error).message, 300));
  }
}

const tellCancelled = (gym: Gym, seats: Seat[], reason: string | null) => tellBooked(gym, seats,
  (s) => ({
    title: `${s.className} is cancelled`,
    body: `${gym.name} has cancelled ${s.className} on ${fmtDate(s.date)} at ${fmt12Hr(s.time)}, so your booking is released.${reason ? ` ${reason}` : ''}`,
  }),
  (s) => ({
    ...MEMBER_TEMPLATES.classCancelled,
    ...classCancelled({
      gymName: gym.name, firstName: firstName(s.fullName), className: s.className, date: fmtDate(s.date), time: fmt12Hr(s.time),
      instructor: s.instructor, location: s.location, reason, classesUrl: memberAppUrl(gym, '/classes'),
    }),
  }));

const tellRetimed = (gym: Gym, seats: Seat[], startTime: string, room: string | null) => tellBooked(gym, seats,
  (s) => ({
    title: `${s.className} has a new time`,
    body: `${s.className} on ${fmtDate(s.date)} now starts at ${fmt12Hr(startTime)} instead of ${fmt12Hr(s.time)}. You still have your place.`,
  }),
  (s) => ({
    ...MEMBER_TEMPLATES.classRetimed,
    ...classRetimed({
      gymName: gym.name, firstName: firstName(s.fullName), className: s.className, date: fmtDate(s.date), time: fmt12Hr(startTime),
      oldTime: fmt12Hr(s.time), location: room, classUrl: memberAppUrl(gym, `/classes/${s.slot}`),
    }),
  }));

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
    // If it can't be read, nothing is deleted yet and trying again costs a tap.
    // Going ahead would leave them turning up to a class nobody told them was off.
    let seats: Seat[];
    try {
      seats = await bookedSeats(supabase, gym.id, classId);
    } catch (e) {
      return { ok: false, error: actionError(e, 'We couldn’t check who is booked on this class, so it hasn’t been removed. Please try again.') };
    }

    // The timetable first, and its bookings with it: the database won't let go
    // of a class while a booking still points at one of its sessions.
    const { error: timetableError } = await supabase.from('class_schedules').delete().eq('class_id', classId).eq('gym_id', gym.id);
    if (timetableError) return { ok: false, error: friendlyDbError(timetableError) };
    // Tell them now, even if the class itself turns out to stay behind: their
    // bookings are gone, and trying again would find nobody to tell. No reason
    // given: the form has nowhere to write one, and an invented one is worse.
    finishLater(tellCancelled(gym, seats, null));
    const { error } = await supabase.from('classes').delete().eq('id', classId).eq('gym_id', gym.id);
    if (!error) logAudit({ action: 'class_deleted', table: 'classes', actorId: user.id, gymId: gym.id, recordId: classId });
    revalidatePath('/classes');
    revalidatePath('/classes/[id]', 'page');
    if (error) return { ok: false, error: friendlyDbError(error) };
  } catch (e) {
    return { ok: false, error: actionError(e) };
  }
  redirect('/admin/classes');
}
