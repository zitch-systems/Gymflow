/** Dates in the next seven WAT calendar days, including today. */
export function memberScheduleDays(now: Date, requestedDay?: string) {
  const requested = Number(requestedDay);
  const selected = requestedDay !== undefined && /^[0-6]$/.test(requestedDay)
    ? requested : now.getUTCDay();
  return Array.from({ length: 7 }, (_, offset) => {
    const date = new Date(now);
    date.setUTCDate(date.getUTCDate() + offset);
    return {
      date: date.toISOString().slice(0, 10),
      dow: date.getUTCDay(),
      dom: date.getUTCDate(),
      selected: date.getUTCDay() === selected,
    };
  });
}

/** An existing booking stays on its recorded date; it never rolls a week. */
export function isUpcomingMemberBooking(date: string | null, startTime: string | null | undefined, now: Date): boolean {
  if (!date) return false;
  const today = now.toISOString().slice(0, 10);
  if (date !== today) return date > today;
  if (!startTime) return true;
  return startTime.slice(0, 5) > now.toISOString().slice(11, 16);
}

type UpcomingRow = {
  booking_date: string | null;
  class_schedules?: unknown;
};

/**
 * The member's next class: the earliest booking that has not started yet.
 * The booked slot's start time is the authority (a class can run in several
 * weekly slots), and a class that already started today is not "next".
 * Shared by the web dashboard and the app's /api/app/me.
 */
export function nextMemberBooking<T extends UpcomingRow>(rows: T[], now: Date): (T & { startTime: string | null }) | undefined {
  return rows.map((row) => ({
    ...row,
    startTime: (row.class_schedules as { start_time?: string | null } | null | undefined)?.start_time ?? null,
  }))
    .filter((row) => isUpcomingMemberBooking(row.booking_date, row.startTime, now))
    .sort((a, b) => `${a.booking_date}T${a.startTime ?? '23:59'}`.localeCompare(`${b.booking_date}T${b.startTime ?? '23:59'}`))[0];
}

export function memberSessionKey(scheduleId: string, date: string): string {
  return `${scheduleId}:${date}`;
}
