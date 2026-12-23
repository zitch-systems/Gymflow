import { daysLeft } from '@/lib/format';

export type MembershipDisplayState =
  | 'active'
  | 'scheduled'
  | 'expired'
  | 'frozen'
  | 'freeze_pending';

type MembershipDisplayInput = {
  status: string | null | undefined;
  startDate: string | null | undefined;
  daysRemaining: number;
  today: string;
};

/**
 * The member-facing state for a subscription row.
 *
 * Database status alone is not enough: a paid subscription may be created
 * before its access period starts. Access and the UI both become active on the
 * WAT start date, while freeze states continue to take precedence.
 */
export function membershipDisplayState({
  status,
  startDate,
  daysRemaining,
  today,
}: MembershipDisplayInput): MembershipDisplayState {
  if (status === 'paused') return 'frozen';
  // A request nobody answered in time has no days left to freeze.
  if (status === 'pause_requested') return daysRemaining > 0 ? 'freeze_pending' : 'expired';

  const accessStatus = status === 'active' || status === 'past_due';
  if (accessStatus && startDate && startDate > today) return 'scheduled';
  if (accessStatus && startDate && startDate <= today && daysRemaining > 0) return 'active';
  return 'expired';
}

/** The statuses that open the door while the dates allow it. A freeze somebody
 *  asked for changes nothing until the gym agrees to it. The database has the
 *  last word: private.membership_admits(). */
export const ADMITTING_STATUSES = ['active', 'past_due', 'pause_requested'] as const;

type FreezeRow = { status: string | null | undefined; pause_start?: string | null; pause_end?: string | null };

/** Days left to use. A freeze stops the count on its first day, because every
 *  day after that is given back when it ends. */
export function daysToUse(sub: FreezeRow & { end_date: string | null }): number {
  const frozenFrom = sub.status === 'paused' ? sub.pause_start : null;
  return daysLeft(sub.end_date, frozenFrom ? new Date(`${frozenFrom}T12:00:00Z`) : new Date());
}

/** A freeze that is agreed but hasn't started. The member trains as usual until
 *  its first day, when a scheduled job starts it (lib/freeze-schedule.ts). */
export function bookedFreeze(sub: FreezeRow | null | undefined): { start: string; end: string } | null {
  if (sub?.status !== 'active' && sub?.status !== 'past_due') return null;
  return sub.pause_start && sub.pause_end ? { start: sub.pause_start, end: sub.pause_end } : null;
}

/** The freeze that covers `date`, whether it is running or booked. The day the
 *  member is back, pause_end, isn't part of it. */
export function freezeOn(sub: FreezeRow | null | undefined, date: string): { start: string | null; end: string | null } | null {
  const freeze = sub?.status === 'paused' ? { start: sub.pause_start ?? null, end: sub.pause_end ?? null } : bookedFreeze(sub);
  if (!freeze || (freeze.start && date < freeze.start) || (freeze.end && date >= freeze.end)) return null;
  return freeze;
}
