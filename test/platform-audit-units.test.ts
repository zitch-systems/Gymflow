import { describe, expect, it } from 'vitest';
import { planIntervalFor } from '@/lib/plan-duration';

// Unit regressions for the 2026-12-12 platform audit.

describe('planIntervalFor', () => {
  it('maps plan lengths that are exactly a Paystack billing period', () => {
    expect(planIntervalFor(1, null)).toBe('daily');
    expect(planIntervalFor(7, null)).toBe('weekly');
    expect(planIntervalFor(30, null)).toBe('monthly');
    expect(planIntervalFor(90, null)).toBe('quarterly');
    expect(planIntervalFor(182, null)).toBe('biannually');
    expect(planIntervalFor(365, null)).toBe('annually');
    expect(planIntervalFor(null, 1)).toBe('monthly');
    expect(planIntervalFor(null, 3)).toBe('quarterly');
    expect(planIntervalFor(null, 6)).toBe('biannually');
    expect(planIntervalFor(null, 12)).toBe('annually');
  });

  it('refuses auto-renew when billing would run on a different rhythm from access', () => {
    // Each of these used to snap to the nearest interval.
    expect(planIntervalFor(null, 24)).toBeNull(); // was billed yearly: double the price
    expect(planIntervalFor(null, 2)).toBeNull();  // was quarterly: a month locked out
    expect(planIntervalFor(null, 4)).toBeNull();
    expect(planIntervalFor(14, null)).toBeNull(); // was monthly
    expect(planIntervalFor(3, null)).toBeNull();  // was weekly
    expect(planIntervalFor(60, null)).toBeNull();
    expect(planIntervalFor(730, null)).toBeNull();
  });

  it('lets days win over months, as the access window does', () => {
    expect(planIntervalFor(7, 1)).toBe('weekly');
    expect(planIntervalFor(null, null)).toBeNull();
    expect(planIntervalFor(0, 0)).toBeNull();
  });
});
