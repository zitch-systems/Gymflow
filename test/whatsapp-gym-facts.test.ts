import { afterEach, describe, expect, it, vi } from 'vitest';
import { gymFacts } from '@/lib/whatsapp/membership';
import type { WhatsAppGym } from '@/lib/whatsapp/settings';

// "Are you open?" on WhatsApp must answer on the gym's clock (WAT, UTC+1),
// not the server's UTC one. The server is UTC in production, so a bare
// `new Date()` put the answer an hour behind Lagos and, between midnight and
// 01:00, read the previous day's hours.

const GYM: WhatsAppGym = {
  id: 'g1', name: 'Powerhouse Fitness', slug: 'powerhouse', member_code: 'PWR', status: 'active', phone: null,
};

const HOURS = [
  { day_of_week: 3, open_time: '06:00', close_time: '21:00', is_closed: false }, // Wednesday
  { day_of_week: 4, open_time: '07:00', close_time: '20:00', is_closed: false }, // Thursday
];

// Only the two reads gymFacts makes: gyms (maybeSingle) and business_hours (list).
const admin = {
  from: (table: string) => ({
    select: () => ({
      eq: () => (table === 'gyms'
        ? { maybeSingle: async () => ({ data: { address: null, city: null, email: null }, error: null }) }
        : Promise.resolve({ data: HOURS, error: null })),
    }),
  }),
} as unknown as Parameters<typeof gymFacts>[0];

describe('gymFacts (WhatsApp) reads opening hours on Lagos time', () => {
  afterEach(() => { vi.useRealTimers(); });

  it('is open at 06:30 Lagos even though it is still 05:30 UTC', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-07-29T05:30:00Z')); // Wed 06:30 WAT
    const facts = await gymFacts(admin, GYM);
    expect(facts.openNow).toBe(true);
    expect(facts.todayHours).toBe('6:00 AM – 9:00 PM');
  });

  it("uses Thursday's hours at 00:30 Lagos, while UTC is still Wednesday", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-07-29T23:30:00Z')); // Thu 00:30 WAT
    const facts = await gymFacts(admin, GYM);
    expect(facts.openNow).toBe(false);
    expect(facts.todayHours).toBe('7:00 AM – 8:00 PM');
  });
});
