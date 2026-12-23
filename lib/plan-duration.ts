import { watDateISO } from '@/lib/format';
// Membership-plan billing periods.
//
// A plan stores EITHER duration_days (daily / weekly) OR duration_months
// (monthly / quarterly / yearly). duration_days wins when present; months are
// treated as *calendar* months. Shared by the plan form, the renew checkout and
// the Paystack webhook so the period is computed identically everywhere.

export type PlanInterval = 'daily' | 'weekly' | 'monthly' | 'quarterly' | 'yearly' | 'custom';

export type PlanDuration = { duration_days?: number | null; duration_months?: number | null };

/** The longest period a payment can cover: private.coverage_end() in the
 *  database refuses anything longer, online and at the desk. */
export const MAX_PLAN_DAYS = 366;
export const MAX_PLAN_MONTHS = 36;

// Days in an average calendar month — used only to express short plans as a
// monthly-equivalent, never to compute real end dates.
const DAYS_PER_MONTH = 30.4375;

export const INTERVAL_PRESETS: {
  value: Exclude<PlanInterval, 'custom'>;
  label: string;
  days: number | null;
  months: number | null;
  suffix: string;
}[] = [
  { value: 'daily', label: 'Daily', days: 1, months: null, suffix: '/day' },
  { value: 'weekly', label: 'Weekly', days: 7, months: null, suffix: '/week' },
  { value: 'monthly', label: 'Monthly', days: null, months: 1, suffix: '/mo' },
  { value: 'quarterly', label: 'Quarterly', days: null, months: 3, suffix: '/quarter' },
  { value: 'yearly', label: 'Yearly', days: null, months: 12, suffix: '/yr' },
];

// Classify a stored plan into one of the presets (or 'custom' for odd values).
export function intervalOf(p: PlanDuration): PlanInterval {
  const d = p.duration_days ?? 0;
  if (d > 0) return d === 1 ? 'daily' : d === 7 ? 'weekly' : 'custom';
  const m = p.duration_months ?? 0;
  if (m === 1) return 'monthly';
  if (m === 3) return 'quarterly';
  if (m === 12) return 'yearly';
  return 'custom';
}

// Short price suffix, e.g. "/week", "/mo", "/yr", or "/14 days" for custom.
export function planPeriodLabel(p: PlanDuration): string {
  const preset = INTERVAL_PRESETS.find((x) => x.value === intervalOf(p));
  if (preset) return preset.suffix;
  if ((p.duration_days ?? 0) > 0) return `/${p.duration_days} days`;
  const m = p.duration_months ?? 1;
  return `/${m} mo`;
}

/** "7 days" or "1 month". Days first, like everything here: a plan sold by the
 *  day still has a 1 in its months column, which can't be empty. */
export function planLength(p: PlanDuration): string {
  const days = p.duration_days ?? 0;
  const [n, unit] = days > 0 ? [days, 'day'] : [p.duration_months ?? 1, 'month'];
  return `${n} ${unit}${n === 1 ? '' : 's'}`;
}

/** The periods Paystack can charge a card for by itself. */
export type BillingInterval = 'daily' | 'weekly' | 'monthly' | 'quarterly' | 'biannually' | 'annually';

// Auto-renew is offered only when the plan's length IS one of Paystack's
// periods. Returns null otherwise, and auto-renew is refused for that plan.
//
// This used to snap to the nearest interval, which charged on a different
// rhythm from the access being sold: a 24-month plan was billed every year
// (twice the price), a 14-day plan monthly, a 2-month plan quarterly — leaving
// the member paid-up but locked out between the plan ending and the next debit.
export function planIntervalFor(durationDays: number | null, durationMonths: number | null): BillingInterval | null {
  if (durationDays && durationDays > 0) {
    if (durationDays === 1) return 'daily';
    if (durationDays === 7) return 'weekly';
    if (durationDays >= 28 && durationDays <= 31) return 'monthly';
    if (durationDays >= 89 && durationDays <= 92) return 'quarterly';
    if (durationDays >= 181 && durationDays <= 184) return 'biannually';
    if (durationDays === 365 || durationDays === 366) return 'annually';
    return null;
  }
  if (durationMonths && durationMonths > 0) {
    if (durationMonths === 1) return 'monthly';
    if (durationMonths === 3) return 'quarterly';
    if (durationMonths === 6) return 'biannually';
    if (durationMonths === 12) return 'annually';
    return null;
  }
  return null;
}

const EVERY: Record<BillingInterval, string> = {
  daily: 'every day', weekly: 'every week', monthly: 'every month',
  quarterly: 'every 3 months', biannually: 'every 6 months', annually: 'every year',
};

/** "every week" for a plan that can renew itself, null for one that can't. */
export function renewsEvery(p: PlanDuration): string | null {
  const interval = planIntervalFor(p.duration_days ?? null, p.duration_months ?? null);
  return interval && EVERY[interval];
}

// The first covered date of a renewal. end_date is inclusive, so an existing
// period that still covers today is followed by end_date + 1; a lapsed member
// starts on today's WAT calendar date. Keeping this as date-only UTC arithmetic
// makes the result independent of the server's locale and daylight-saving
// rules.
export function renewalBase(endDate: string | Date | null | undefined, now: Date = new Date()): Date {
  const today = watDateISO(now);
  let endDay: string | null = null;

  if (typeof endDate === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(endDate)) {
    const parsed = new Date(`${endDate}T00:00:00Z`);
    if (!Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === endDate) endDay = endDate;
  } else if (endDate != null) {
    const parsed = endDate instanceof Date ? endDate : new Date(endDate);
    if (!Number.isNaN(parsed.getTime())) endDay = watDateISO(parsed);
  }

  if (endDay == null || endDay < today) return utcDate(today);
  const next = utcDate(endDay);
  next.setUTCDate(next.getUTCDate() + 1);
  return next;
}

// The inclusive end date a renewal would produce. The new paid allocation is
// [renewalBase, anniversary), so the stored end is the day before anniversary.
export function projectRenewalEnd(currentEnd: string | Date | null | undefined, p: PlanDuration, now: Date = new Date()): Date {
  return coverageEnd(renewalBase(currentEnd, now), p);
}

// Inclusive final covered date for a new period beginning on `start`.
// N-day plans cover exactly N calendar dates. Month plans end one day before
// the clamped calendar anniversary (31 Jan + one month anniversaries on 28/29
// Feb). This matches private.coverage_end() in the database.
export function coverageEnd(start: Date, p: PlanDuration): Date {
  const firstDay = utcDate(watDateISO(start));
  const d = p.duration_days ?? 0;
  if (d > 0) {
    firstDay.setUTCDate(firstDay.getUTCDate() + d - 1);
    return firstDay;
  }

  const months = Math.max(1, p.duration_months ?? 1);
  const targetMonth = firstDay.getUTCMonth() + months;
  const targetYear = firstDay.getUTCFullYear() + Math.floor(targetMonth / 12);
  const monthInYear = ((targetMonth % 12) + 12) % 12;
  const lastTargetDay = new Date(Date.UTC(targetYear, monthInYear + 1, 0)).getUTCDate();
  const anniversary = new Date(Date.UTC(
    targetYear,
    monthInYear,
    Math.min(firstDay.getUTCDate(), lastTargetDay),
  ));
  anniversary.setUTCDate(anniversary.getUTCDate() - 1);
  return anniversary;
}

/** @deprecated Prefer coverageEnd; this alias now follows inclusive-end rules. */
export const extendDate = coverageEnd;

function utcDate(isoDay: string): Date {
  return new Date(`${isoDay}T00:00:00Z`);
}

// Monthly-equivalent price, to compare plans of different lengths (a ₦2,000/week
// plan ≈ ₦8,673/mo).
export function monthlyEquivalent(price: number, p: PlanDuration): number {
  const d = p.duration_days ?? 0;
  if (d > 0) return price * (DAYS_PER_MONTH / d);
  return price / Math.max(1, p.duration_months ?? 1);
}

/** What a member on this plan brings in each month, for "monthly recurring". A
 *  pass for a few days isn't a monthly income: counted as 30 of them a month,
 *  one ₦5,000 day pass added ₦152,000 to the gym's figure. */
export function monthlyRecurring(price: number, p: PlanDuration): number {
  const days = p.duration_days ?? 0;
  return days > 0 && days < 7 ? 0 : monthlyEquivalent(price, p);
}

/**
 * The price to put after "from": the lowest per month, among plans that last a
 * month or longer. A gym that only sells passes has no price per month, so it
 * gets its cheapest pass with the pass's own period.
 */
export function priceFrom(plans: (PlanDuration & { price: number | null })[]): { amount: number; per: string } | null {
  const priced = plans.filter((p) => Number(p.price) > 0);
  const months = priced.filter((p) => (p.duration_days ?? 0) === 0 || p.duration_days! >= 28);
  if (months.length) {
    return { amount: Math.round(Math.min(...months.map((p) => monthlyEquivalent(Number(p.price), p)))), per: '/mo' };
  }
  const [cheapest] = priced.sort((a, b) => Number(a.price) - Number(b.price));
  return cheapest ? { amount: Number(cheapest.price), per: planPeriodLabel(cheapest) } : null;
}

export type PlanBadge = { label: string; best: boolean };

/**
 * The badge each plan has earned, by plan id. Plans without one are left out.
 *
 * "Save 22%" is measured against the gym's own monthly plan, the choice a member
 * is really weighing. It used to be measured against the dearest plan per month,
 * which at most gyms is a day pass bought every single day, so even the plain
 * monthly plan claimed to save 70% or more.
 *
 * "Best value" is the one plan that costs least per month. Nobody gets it on a
 * tie, or when every plan is the same length: then it is only the cheapest.
 */
export function planBadges(plans: (PlanDuration & { id: string; price: number | null })[]): Map<string, PlanBadge> {
  const priced = plans.filter((p) => Number(p.price) > 0).map((p) => ({
    id: p.id,
    length: planLength(p),
    perMonth: Math.round(monthlyEquivalent(Number(p.price), p)),
    isMonthly: planIntervalFor(p.duration_days ?? null, p.duration_months ?? null) === 'monthly',
  }));
  const badges = new Map<string, PlanBadge>();

  const monthly = priced.filter((p) => p.isMonthly).map((p) => p.perMonth);
  if (monthly.length) {
    const usual = Math.min(...monthly);
    for (const p of priced) {
      const save = Math.round((1 - p.perMonth / usual) * 100);
      if (save >= 5) badges.set(p.id, { label: `Save ${save}%`, best: false });
    }
  }

  const least = Math.min(...priced.map((p) => p.perMonth));
  const cheapest = priced.filter((p) => p.perMonth === least);
  if (cheapest.length === 1 && new Set(priced.map((p) => p.length)).size > 1) {
    badges.set(cheapest[0].id, { label: 'Best value', best: true });
  }
  return badges;
}
