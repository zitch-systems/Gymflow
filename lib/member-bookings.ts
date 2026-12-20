import type { SupabaseClient } from '@supabase/supabase-js';
import type { Database } from '@/lib/database.types';

type Client = Pick<SupabaseClient<Database>, 'from'>;

export type MemberBookingRow = {
  id: string;
  booking_date: string | null;
  status: string | null;
  class_schedule_id: string | null;
  class_id: string | null;
};

/** Upcoming bookings shown, soonest first. Far more than a member can hold. */
export const UPCOMING_LIMIT = 100;
/** Most recent past bookings shown, newest first. */
export const PAST_LIMIT = 30;

const COLUMNS = 'id, booking_date, status, class_schedule_id, class_id';

/**
 * A member's bookings at one gym, for "My bookings" on the web and in the app.
 *
 * Two bounded reads instead of the whole history in date order. The old single
 * query put upcoming classes, the ones a member can still cancel, below every
 * class they had ever been to. Past the API's row cap it cut off the newest
 * rows, so a long-standing member's upcoming bookings vanished from the list.
 *
 * Result order: upcoming (today onward) soonest first, then past newest first.
 * gym_id as well as member_id: a member of two gyms must not see the other
 * gym's bookings matched against this gym's timetable.
 */
export async function loadMemberBookings(
  supabase: Client,
  gymId: string,
  memberId: string,
  today: string,
): Promise<{ data: MemberBookingRow[]; error: boolean }> {
  const base = () => supabase.from('class_bookings').select(COLUMNS)
    .eq('gym_id', gymId).eq('member_id', memberId).neq('status', 'cancelled');
  const [upcoming, past] = await Promise.all([
    base().gte('booking_date', today).order('booking_date', { ascending: true }).limit(UPCOMING_LIMIT),
    base().lt('booking_date', today).order('booking_date', { ascending: false }).limit(PAST_LIMIT),
  ]);
  if (upcoming.error || past.error) return { data: [], error: true };
  return {
    data: [...((upcoming.data ?? []) as MemberBookingRow[]), ...((past.data ?? []) as MemberBookingRow[])],
    error: false,
  };
}
