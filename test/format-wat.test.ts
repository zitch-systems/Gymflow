import { describe, expect, it } from 'vitest';
import { fmtDate, fmtDateTime, daysLeft, daysUntilDate, endsInPhrase, watDateISO, watDayStartUtc, watMonthStartISO } from '@/lib/format';

// Servers run in UTC; gyms run in WAT (UTC+1). The hour after WAT midnight is
// still the previous UTC day, which is where "today" and "this month" went wrong.
describe('WAT calendar helpers', () => {
  it('puts 00:30 WAT on the new WAT day and month', () => {
    const justAfterMidnightWat = new Date('2026-08-31T23:30:00Z');
    expect(watDateISO(justAfterMidnightWat)).toBe('2026-09-01');
    expect(watMonthStartISO(justAfterMidnightWat)).toBe('2026-09-01');
  });

  it('keeps 23:30 WAT in the current month', () => {
    expect(watMonthStartISO(new Date('2026-09-30T22:30:00Z'))).toBe('2026-09-01');
  });

  it('turns a WAT month start into the matching UTC instant', () => {
    expect(watDayStartUtc(watMonthStartISO(new Date('2026-09-15T12:00:00Z')))).toBe('2026-08-31T23:00:00.000Z');
  });
});

describe('inclusive paid calendar dates', () => {
  it.each(['2026-09-30T23:00:00Z', '2026-10-01T11:00:00Z', '2026-10-01T22:59:59Z'])(
    'keeps the entire final WAT day active at %s', (instant) => {
      expect(daysLeft('2026-10-01', new Date(instant))).toBe(1);
    },
  );
  it('expires exactly at the next WAT midnight', () => {
    expect(daysLeft('2026-10-01', new Date('2026-10-01T23:00:00Z'))).toBe(0);
  });
  it('handles malformed and impossible dates without displaying NaN', () => {
    expect(daysLeft('not-a-date')).toBe(0);
    expect(daysLeft('2026-02-30')).toBe(0);
  });
});


describe('consistent Nigerian display timestamps', () => {
  it('renders the Nigerian calendar date after WAT midnight', () => {
    expect(fmtDate('2026-09-30T23:30:00Z')).toBe(fmtDate('2026-10-01T12:00:00Z'));
    expect(fmtDateTime('2026-09-30T23:30:00Z')).toContain('00:30');
  });
});

describe('reminder day counts', () => {
  it('counts calendar days on the WAT calendar, 0 on the final day', () => {
    const noon = new Date('2026-12-17T11:00:00Z'); // 12:00 WAT
    expect(daysUntilDate('2026-12-22', noon)).toBe(5);
    expect(daysUntilDate('2026-12-18', noon)).toBe(1);
    expect(daysUntilDate('2026-12-17', noon)).toBe(0);
    expect(daysUntilDate('2026-12-01', noon)).toBe(0);
    expect(daysUntilDate(null, noon)).toBe(0);
    expect(daysUntilDate('not-a-date', noon)).toBe(0);
  });

  it('does not call the final day "tomorrow" between midnight and 01:00 WAT', () => {
    // 00:30 WAT on the 22nd is still the 21st in UTC.
    const justAfterMidnightWat = new Date('2026-12-21T23:30:00Z');
    expect(daysUntilDate('2026-12-22', justAfterMidnightWat)).toBe(0);
  });

  it('stays one behind the inclusive days-of-access count', () => {
    const now = new Date('2026-12-17T11:00:00Z');
    expect(daysLeft('2026-12-22', now) - daysUntilDate('2026-12-22', now)).toBe(1);
  });

  it('never says "in 0 days"', () => {
    expect(endsInPhrase(0)).toBe('today');
    expect(endsInPhrase(-2)).toBe('today');
    expect(endsInPhrase(1)).toBe('tomorrow');
    expect(endsInPhrase(5)).toBe('in 5 days');
  });
});
