import { describe, expect, it } from 'vitest';
import { isUpcomingMemberBooking, memberScheduleDays, memberSessionKey, nextMemberBooking } from '@/lib/member-schedule';

describe('member timetable dates', () => {
  const saturday = new Date('2026-10-17T21:00:00Z'); // WAT-shifted wall clock.

  it('shows the upcoming Monday, not a past date whose booking silently moves a week', () => {
    const days = memberScheduleDays(saturday, '1');
    expect(days.map((day) => day.date)).toEqual([
      '2026-10-17', '2026-10-18', '2026-10-19', '2026-10-20',
      '2026-10-21', '2026-10-22', '2026-10-23',
    ]);
    expect(days.find((day) => day.selected)?.date).toBe('2026-10-19');
  });

  it('rejects fractional, infinite and out-of-range weekday parameters', () => {
    for (const requested of ['1.5', 'Infinity', '-1', '8', '', 'bad']) {
      expect(memberScheduleDays(saturday, requested).find((day) => day.selected)?.dow).toBe(6);
    }
  });

  it('handles year boundaries and distinguishes occurrences of the same weekly class', () => {
    expect(memberScheduleDays(new Date('2026-12-31T23:59:00Z'))[1].date).toBe('2027-01-01');
    expect(memberSessionKey('yoga', '2026-10-19')).not.toBe(memberSessionKey('yoga', '2026-10-26'));
  });

  it('excludes a class that already started today from upcoming bookings', () => {
    expect(isUpcomingMemberBooking('2026-10-17', '07:00:00', saturday)).toBe(false);
    expect(isUpcomingMemberBooking('2026-10-17', '21:00:00', saturday)).toBe(false);
    expect(isUpcomingMemberBooking('2026-10-17', '21:01:00', saturday)).toBe(true);
    expect(isUpcomingMemberBooking('2026-10-18', '07:00:00', saturday)).toBe(true);
    expect(isUpcomingMemberBooking('2026-10-16', '23:00:00', saturday)).toBe(false);
  });
});

describe('nextMemberBooking', () => {
  const now = new Date('2026-12-20T14:30:00Z'); // WAT-shifted wall clock: 2:30 PM.
  const at = (id: string, date: string, start: string | null) =>
    ({ id, booking_date: date, class_schedules: start ? { start_time: start } : null });

  it('skips a class that already started today', () => {
    const next = nextMemberBooking([at('morning', '2026-12-20', '07:00:00'), at('tomorrow', '2026-12-21', '07:00:00')], now);
    expect(next?.id).toBe('tomorrow');
  });

  it('orders same-day bookings by the booked slot’s start time, not query order', () => {
    const next = nextMemberBooking([at('late', '2026-12-20', '19:00:00'), at('soon', '2026-12-20', '16:00:00')], now);
    expect(next?.id).toBe('soon');
    expect(next?.startTime).toBe('16:00:00');
  });

  it('returns nothing when every booking has started', () => {
    expect(nextMemberBooking([at('done', '2026-12-20', '09:00:00')], now)).toBeUndefined();
  });
});
