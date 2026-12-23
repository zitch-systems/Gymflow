import { afterEach, describe, expect, it, vi } from 'vitest';
import { bookedFreeze, daysToUse, freezeOn, membershipDisplayState } from '@/lib/membership-display';

const today = '2026-10-01';

describe('membershipDisplayState', () => {
  it.each(['active', 'past_due'])('activates %s access on its WAT start date', (status) => {
    expect(membershipDisplayState({ status, startDate: today, daysRemaining: 1, today })).toBe('active');
  });

  it('keeps a paid future period scheduled until its WAT start date', () => {
    expect(membershipDisplayState({
      status: 'active', startDate: '2026-10-02', daysRemaining: 31, today,
    })).toBe('scheduled');
  });

  it('does not present elapsed or non-access rows as active', () => {
    expect(membershipDisplayState({ status: 'active', startDate: '2026-09-01', daysRemaining: 0, today })).toBe('expired');
    expect(membershipDisplayState({ status: 'cancelled', startDate: today, daysRemaining: 31, today })).toBe('expired');
    expect(membershipDisplayState({ status: 'active', startDate: null, daysRemaining: 31, today })).toBe('expired');
  });

  it('preserves freeze states even when their period starts in the future', () => {
    expect(membershipDisplayState({ status: 'paused', startDate: '2026-10-02', daysRemaining: 31, today })).toBe('frozen');
    expect(membershipDisplayState({ status: 'pause_requested', startDate: '2026-10-02', daysRemaining: 31, today })).toBe('freeze_pending');
  });

  it('stops asking staff about a freeze once the membership has ended', () => {
    expect(membershipDisplayState({ status: 'pause_requested', startDate: '2026-09-01', daysRemaining: 0, today })).toBe('expired');
  });
});

describe('freezes', () => {
  const dates = { pause_start: '2026-10-05', pause_end: '2026-10-10' };

  it('is booked once the gym agreed to it and until it starts', () => {
    expect(bookedFreeze({ status: 'active', ...dates })).toEqual({ start: '2026-10-05', end: '2026-10-10' });
    expect(bookedFreeze({ status: 'past_due', ...dates })).toEqual({ start: '2026-10-05', end: '2026-10-10' });
    expect(bookedFreeze({ status: 'pause_requested', ...dates })).toBeNull();
    expect(bookedFreeze({ status: 'paused', ...dates })).toBeNull();
    expect(bookedFreeze({ status: 'active', pause_start: '2026-10-05', pause_end: null })).toBeNull();
    expect(bookedFreeze(null)).toBeNull();
  });

  it.each(['active', 'paused'])('covers its first day and not the day they are back (%s)', (status) => {
    const covers = (date: string) => freezeOn({ status, ...dates }, date) !== null;
    expect(['2026-10-04', '2026-10-05', '2026-10-09', '2026-10-10'].map(covers)).toEqual([false, true, true, false]);
  });

  it('covers no day while it is only asked for, and every day without an end', () => {
    expect(freezeOn({ status: 'pause_requested', ...dates }, '2026-10-06')).toBeNull();
    expect(freezeOn({ status: 'paused', pause_start: null, pause_end: null }, '2030-01-01')).toEqual({ start: null, end: null });
  });

  describe('days left to use', () => {
    afterEach(() => { vi.useRealTimers(); });
    const on = (date: string, sub: Parameters<typeof daysToUse>[0]) => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date(`${date}T12:00:00Z`));
      return daysToUse(sub);
    };

    // They used to run down to nothing during the freeze, and jump back up after.
    it('stands still while the membership is frozen', () => {
      const frozen = { status: 'paused', end_date: '2026-10-14', ...dates };
      expect(['2026-10-05', '2026-10-09', '2026-10-20'].map((date) => on(date, frozen))).toEqual([10, 10, 10]);
    });

    it('counts down before a freeze starts', () => {
      expect(on('2026-10-01', { status: 'active', end_date: '2026-10-14', ...dates })).toBe(14);
      expect(on('2026-10-01', { status: 'active', end_date: '2026-09-30' })).toBe(0);
    });
  });
});
