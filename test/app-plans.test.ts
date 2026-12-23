import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fakeDb } from './fake-supabase';

// GET /api/app/plans: what the mobile app offers for sale.

const db = fakeDb();
vi.mock('@/lib/api-app', async (original) => ({
  ...await original<typeof import('@/lib/api-app')>(),
  requireApiMember: async () => ({ ok: true, ctx: { user: { id: 'member' }, gym: { id: 'gym' }, supabase: db.client } }),
}));

import { GET } from '@/app/api/app/plans/route';

const plan = (id: string, days: number | null, months: number) => ({
  id, name: id, gym_id: 'gym', is_active: true, price: 5000, description: null,
  duration_days: days, duration_months: months, trainer_addon_enabled: false, trainer_addon_price: 0,
});
const lengths = async () => {
  const { plans } = await (await GET(new Request('https://gymflow.ng/api/app/plans'))).json() as {
    plans: { id: string; duration_days: number | null; duration_months: number | null; auto_renew_available: boolean }[];
  };
  return Object.fromEntries(plans.map((p) => [p.id, [p.duration_days, p.duration_months, p.auto_renew_available]]));
};

beforeEach(() => db.reset());

describe('the plans an app can sell', () => {
  // Installed apps show the months when there are any, and the months column of a
  // weekly plan holds a 1: members were offered "1 month" for the price of a week.
  it('gives each plan one length: days or months', async () => {
    db.tables.membership_plans = [plan('weekly', 7, 1), plan('monthly', null, 1), plan('two weeks', 14, 1)];
    expect(await lengths()).toEqual({
      weekly: [7, null, true], monthly: [null, 1, true], 'two weeks': [14, null, false],
    });
  });
});
