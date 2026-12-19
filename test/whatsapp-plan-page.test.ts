import { describe, expect, it } from 'vitest';
import { planPage } from '@/lib/whatsapp/membership';

// A WhatsApp list holds 10 rows. Plans come cheapest first, so a straight cut
// hid a gym's longest packages; past 10 the list now pages.
const plans = (n: number) => Array.from({ length: n }, (_, i) => i + 1);

describe('planPage', () => {
  it('shows every plan when they fit', () => {
    expect(planPage(plans(10), 0)).toEqual({ rows: plans(10), nextOffset: null });
    expect(planPage([], 0)).toEqual({ rows: [], nextOffset: null });
  });

  it('keeps a row for "More packages" once there are more than 10', () => {
    const first = planPage(plans(23), 0);
    expect(first.rows).toEqual(plans(9));
    expect(first.nextOffset).toBe(9);

    const second = planPage(plans(23), 9);
    expect(second.rows).toEqual([10, 11, 12, 13, 14, 15, 16, 17, 18]);
    expect(second.nextOffset).toBe(18);

    const last = planPage(plans(23), 18);
    expect(last).toEqual({ rows: [19, 20, 21, 22, 23], nextOffset: null });
  });

  it('reaches every plan exactly once', () => {
    const seen: number[] = [];
    let offset: number | null = 0;
    while (offset != null) {
      const page: { rows: number[]; nextOffset: number | null } = planPage(plans(31), offset);
      expect(page.rows.length + (page.nextOffset != null ? 1 : 0)).toBeLessThanOrEqual(10);
      seen.push(...page.rows);
      offset = page.nextOffset;
    }
    expect(seen).toEqual(plans(31));
  });

  it('starts over on a bad offset rather than showing nothing', () => {
    for (const bad of [Number.NaN, -3, 2.5, 99]) {
      expect(planPage(plans(12), bad).rows[0]).toBe(1);
    }
  });
});
