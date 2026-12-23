import { watDateISO } from '@/lib/format';

type Dates = { status: string | null; start_date: string | null; end_date: string | null };

export type PackageState = 'running' | 'upcoming' | 'ended';

/**
 * Whether a coach's package with a member is on today.
 *
 * Its status stays 'active' after the last day (nothing switches it off), so the
 * dates decide. Going by the status alone, coaches kept every client they ever
 * had as an "active pack", marked "expiring soon" for ever.
 */
export function packageState(p: Dates, today = watDateISO()): PackageState {
  if (p.status !== 'active' || (p.end_date !== null && p.end_date < today)) return 'ended';
  return p.start_date !== null && p.start_date > today ? 'upcoming' : 'running';
}

/** The PostgREST filter for "not over yet", to go with `status = 'active'`. */
export const notOverYet = (today = watDateISO()) => `end_date.is.null,end_date.gte.${today}`;

/** The day a package stopped. One the gym moved to another coach keeps the end
 *  date it started with, so there the day of the change counts. */
export function packageEndedOn(p: Dates & { updated_at: string | null }): string | null {
  const changed = p.status === 'active' ? null : p.updated_at;
  return changed && (p.end_date === null || changed.slice(0, 10) < p.end_date) ? changed : p.end_date;
}
