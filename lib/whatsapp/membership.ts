import 'server-only';
import type { SupabaseClient } from '@supabase/supabase-js';
import { fmtNaira, watDateISO, watDayStartUtc, watNow } from '@/lib/format';
import { load, loadAll } from '@/lib/load';
import { ADMITTING_STATUSES, bookedFreeze, daysToUse } from '@/lib/membership-display';
import { planPeriodLabel } from '@/lib/plan-duration';
import { openStateFor, todayHoursLabel, type HoursRow } from '@/lib/opening-hours';
import type { WhatsAppGym } from '@/lib/whatsapp/settings';
import type { Database } from '@/lib/database.types';

type Admin = SupabaseClient<Database>;

// Every fact the WhatsApp channel can state about a membership, in one place.
//
// Both consumers read from here: the scripted menu, which formats these into
// fixed replies, and the AI assistant, whose tools return these objects
// verbatim. That is the point — the assistant answers from the same query the
// menu uses, so it cannot invent a different number of days remaining than the
// button next to it reports.
//
// Each of these throws when it can't find out. "You don't have a membership yet"
// is not an answer to give a paid-up member because a query failed.

/** A frozen membership. One the member has only asked to freeze isn't. */
export const isPausedStatus = (status: string | null) => status === 'paused';

export type MembershipSnapshot = {
  active: boolean;
  status: string | null;
  planName: string | null;
  endDate: string | null;
  daysRemaining: number | null;
  /** True while past_due but still inside the paid period — access continues. */
  inGracePeriod: boolean;
  /** Their card is charged for the next period, so don't ask them to renew. */
  autoRenews: boolean;
  /** A freeze they asked for, one that is agreed and starts later, or one that
   *  is running. Only the last keeps them out. */
  freeze: { state: 'requested' | 'booked' | 'frozen'; from: string | null; until: string | null } | null;
};

export async function membershipSnapshot(
  admin: Admin,
  memberId: string,
  gymId: string,
): Promise<MembershipSnapshot> {
  const today = watDateISO();
  const { data } = await load(admin
    .from('member_subscriptions')
    .select('status, start_date, end_date, pause_start, pause_end, auto_debit_enabled, membership_plans(name)')
    .eq('member_id', memberId)
    .eq('gym_id', gymId)
    .in('status', ['active', 'past_due', 'paused', 'pause_requested'])
    .order('end_date', { ascending: false })
    .limit(1)
    .maybeSingle());

  const sub = data as {
    status: string | null; start_date: string; end_date: string | null; pause_start: string | null; pause_end: string | null;
    auto_debit_enabled: boolean | null; membership_plans: { name: string } | { name: string }[] | null;
  } | null;
  if (!sub) {
    return { active: false, status: null, planName: null, endDate: null, daysRemaining: null, inGracePeriod: false, autoRenews: false, freeze: null };
  }

  // The embed comes back as an object or a single-element array depending on
  // how PostgREST infers the relationship; normalise rather than assume.
  const planRel = sub.membership_plans;
  const planName = Array.isArray(planRel) ? planRel[0]?.name ?? null : planRel?.name ?? null;
  const expired = (sub.end_date ?? '') < today || sub.start_date > today;
  const active = !expired && (ADMITTING_STATUSES as readonly (string | null)[]).includes(sub.status);
  const freezeState = isPausedStatus(sub.status) ? 'frozen' as const
    : active && sub.status === 'pause_requested' ? 'requested' as const
    : active && bookedFreeze(sub) ? 'booked' as const : null;

  return {
    active,
    status: sub.status,
    planName,
    endDate: sub.end_date,
    daysRemaining: sub.end_date ? daysToUse(sub) : null,
    inGracePeriod: sub.status === 'past_due' && !expired,
    autoRenews: active && sub.status !== 'past_due' && sub.auto_debit_enabled === true,
    freeze: freezeState && { state: freezeState, from: sub.pause_start, until: sub.pause_end },
  };
}

export type VisitState = {
  insideNow: boolean;
  checkedInAt: string | null;
  visitsThisMonth: number;
};

export async function visitState(admin: Admin, memberId: string, gymId: string): Promise<VisitState> {
  const today = watDateISO();
  const monthStart = `${today.slice(0, 7)}-01`;

  const [{ data: open }, { count }] = await loadAll([
    admin
      .from('check_ins')
      .select('checked_in_at')
      .eq('member_id', memberId).eq('gym_id', gymId)
      .eq('status', 'active').is('checked_out_at', null)
      .order('checked_in_at', { ascending: false })
      .limit(1).maybeSingle(),
    admin
      .from('check_ins')
      .select('id', { count: 'exact', head: true })
      .eq('member_id', memberId).eq('gym_id', gymId)
      .gte('checked_in_at', watDayStartUtc(monthStart)),
  ]);

  const row = open as { checked_in_at: string | null } | null;
  return {
    insideNow: Boolean(row),
    checkedInAt: row?.checked_in_at ?? null,
    visitsThisMonth: count ?? 0,
  };
}

export type PlanOption = {
  id: string;
  name: string;
  price: number;
  priceLabel: string;
  periodLabel: string;
  durationDays: number | null;
  durationMonths: number | null;
  description: string | null;
  trainerAddonEnabled: boolean;
  trainerAddonPrice: number | null;
};

/** WhatsApp list messages hold at most 10 rows (lib/whatsapp/cloud-api.ts). */
const LIST_ROWS = 10;

/**
 * One screen of the package list, starting at `offset`. Plans come cheapest
 * first, so a straight 10-row cut silently hid a gym's longest (and priciest)
 * packages. When more remain, the page holds 9 plans and the 10th row is a
 * "More packages" link to the next offset.
 */
export function planPage<T>(plans: T[], offset: number): { rows: T[]; nextOffset: number | null } {
  const start = Number.isInteger(offset) && offset > 0 && offset < plans.length ? offset : 0;
  const rest = plans.slice(start);
  if (rest.length <= LIST_ROWS) return { rows: rest, nextOffset: null };
  return { rows: rest.slice(0, LIST_ROWS - 1), nextOffset: start + LIST_ROWS - 1 };
}

/** The gym's sellable packages, cheapest first. */
export async function planOptions(admin: Admin, gymId: string): Promise<PlanOption[]> {
  const { data } = await load(admin
    .from('membership_plans')
    .select('id, name, description, price, duration_days, duration_months, trainer_addon_enabled, trainer_addon_price')
    .eq('gym_id', gymId)
    .eq('is_active', true)
    .order('price', { ascending: true })
    // Paged into the 10-row list by planPage; this is only a sanity bound.
    .limit(60));

  return ((data as Array<{
    id: string; name: string; description: string | null; price: number;
    duration_days: number | null; duration_months: number | null;
    trainer_addon_enabled: boolean | null; trainer_addon_price: number | null;
  }> | null) ?? []).map((p) => ({
    id: p.id,
    name: p.name,
    price: Number(p.price),
    priceLabel: fmtNaira(Number(p.price)),
    periodLabel: planPeriodLabel(p),
    durationDays: p.duration_days,
    durationMonths: p.duration_months,
    description: p.description,
    trainerAddonEnabled: Boolean(p.trainer_addon_enabled),
    trainerAddonPrice: p.trainer_addon_price === null ? null : Number(p.trainer_addon_price),
  }));
}

export type GymFacts = {
  name: string;
  address: string | null;
  city: string | null;
  phone: string | null;
  email: string | null;
  openNow: boolean | null;
  todayHours: string | null;
};

export async function gymFacts(admin: Admin, gym: WhatsAppGym): Promise<GymFacts> {
  const [{ data: gymRow }, { data: hours }] = await loadAll([
    admin.from('gyms').select('address, city, email').eq('id', gym.id).maybeSingle(),
    admin.from('business_hours').select('day_of_week, open_time, close_time, is_closed').eq('gym_id', gym.id),
  ]);

  const rows = (hours as HoursRow[] | null) ?? [];
  // openStateFor reads wall-clock fields, so give it the gym's clock (WAT),
  // not the server's UTC one — otherwise "open now" runs an hour behind and,
  // between midnight and 01:00 in Lagos, reads yesterday's hours.
  const now = watNow();
  const state = rows.length ? openStateFor(rows, now) : null;
  const extra = gymRow as { address: string | null; city: string | null; email: string | null } | null;

  return {
    name: gym.name,
    address: extra?.address ?? null,
    city: extra?.city ?? null,
    phone: gym.phone,
    email: extra?.email ?? null,
    openNow: state ? state.open : null,
    todayHours: rows.length ? todayHoursLabel(rows, now) : null,
  };
}

export type UpcomingClass = {
  name: string;
  day: string;
  startTime: string | null;
  instructor: string | null;
};

/** The gym's week, day by day. All of it: from the first few class times of the
 *  week, the assistant told members of a busy gym there was nothing on Fridays. */
export async function upcomingClasses(admin: Admin, gymId: string): Promise<UpcomingClass[]> {
  const { data } = await load(admin
    .from('class_schedules')
    .select('day_of_week, start_time, classes(name, instructor)')
    .eq('gym_id', gymId).eq('is_active', true)
    .order('day_of_week', { ascending: true })
    .order('start_time', { ascending: true })
    .limit(200));

  const DAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
  return ((data as Array<{
    day_of_week: number | null; start_time: string | null;
    classes: { name: string; instructor: string | null } | { name: string; instructor: string | null }[] | null;
  }> | null) ?? []).map((r) => {
    const rel = r.classes;
    const cls = Array.isArray(rel) ? rel[0] : rel;
    return {
      name: cls?.name ?? 'Class',
      day: DAYS[r.day_of_week ?? 0] ?? 'Unknown',
      startTime: r.start_time,
      instructor: cls?.instructor?.trim() || null,
    };
  });
}
