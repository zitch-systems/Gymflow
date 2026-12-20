import { beforeEach, describe, expect, it, vi } from 'vitest';

// payPayout claims the row (requested → approved) before it moves money. Any
// setup that can throw must happen before that claim: a throw after it would
// leave the payout 'approved' with no transfer behind it, and the one-open
// index would then block the instructor from asking again.
const mocks = vi.hoisted(() => ({
  updates: [] as unknown[],
  adminThrows: true,
}));
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }));
vi.mock('@/lib/auth/dal', () => ({
  MANAGER_ROLES: ['owner'],
  requireInstructor: vi.fn(),
  requireStaff: async () => ({ user: { id: 'staff' }, gym: { id: 'gym', name: 'Gym' } }),
}));
vi.mock('@/lib/entitlements', () => ({ gymHasFeature: () => true, upgradeMessage: () => 'upgrade' }));
vi.mock('@/lib/audit', () => ({ logAudit: vi.fn() }));
vi.mock('@/lib/paystack', () => ({ createTransferRecipient: vi.fn(), initiateTransfer: vi.fn() }));
vi.mock('@/lib/email/send', () => ({ sendPlatformEmail: vi.fn(), platformAppUrl: () => 'https://x' }));
vi.mock('@/lib/email/recipients', () => ({ adminOrNull: () => null, getContact: vi.fn(), getGymOwnerEmails: vi.fn() }));
vi.mock('@/lib/supabase/admin', () => ({
  createAdminClient: () => {
    if (mocks.adminThrows) throw new Error('SUPABASE_SERVICE_ROLE_KEY is not set');
    return {};
  },
}));
vi.mock('@/lib/supabase/server', () => ({ createClient: async () => ({
  from: () => {
    const q: Record<string, unknown> = {
      update: (v: unknown) => { mocks.updates.push(v); return q; },
      eq: () => q,
      select: async () => ({ data: [], error: null }),
    };
    return q;
  },
}) }));

import { payPayout } from '@/lib/actions/payouts';

const ID = '11111111-1111-4111-8111-111111111111';
const INIT = { ok: false, error: null };

beforeEach(() => {
  mocks.updates.length = 0;
  mocks.adminThrows = true;
  process.env.PAYSTACK_SECRET_KEY = 'sk_test_x';
});

describe('payPayout', () => {
  it('does not claim the payout when the service-role client cannot be built', async () => {
    const f = new FormData();
    f.set('payoutId', ID);
    const res = await payPayout(INIT, f);
    expect(res.ok).toBe(false);
    expect(res.error).toMatch(/SUPABASE_SERVICE_ROLE_KEY/);
    expect(mocks.updates).toEqual([]);
  });

  it('claims the payout once the service-role client is available', async () => {
    mocks.adminThrows = false;
    const f = new FormData();
    f.set('payoutId', ID);
    const res = await payPayout(INIT, f);
    expect(mocks.updates).toHaveLength(1);
    expect(res.error).toMatch(/no longer open/);
  });
});
