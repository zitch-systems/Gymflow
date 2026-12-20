import { describe, expect, it, vi } from 'vitest';

// Cancelling the gym's GymFlow plan ends paid access, so it is audit-logged
// once Paystack has actually disabled the subscription.
const m = vi.hoisted(() => ({ audit: vi.fn(), disableOk: true }));
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }));
vi.mock('next/navigation', () => ({ redirect: (url: string) => { throw Object.assign(new Error('NEXT_REDIRECT'), { url }); } }));
vi.mock('@/lib/auth/dal', () => ({
  requireStaff: async () => ({ user: { id: 'owner' }, gym: { id: 'gym', name: 'Gym' } }),
  getGymPrivateSettings: async () => ({ paystack_subscription_code: 'SUB_x' }),
  getGymBillingStatus: async () => ({ subscription_current_period_end: '2027-01-31' }),
}));
vi.mock('@/lib/audit', () => ({ logAudit: m.audit }));
vi.mock('@/lib/request-origin', () => ({ requestOrigin: async () => null }));
vi.mock('@/lib/paystack', () => ({
  initSubscription: vi.fn(),
  getSubscription: async () => ({ ok: true, data: { emailToken: 't' } }),
  disableSubscription: async () => (m.disableOk ? { ok: true } : { ok: false, error: 'nope' }),
}));
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => ({ from: () => ({ update: () => ({ eq: async () => ({ error: null }) }) }) }) }));
vi.mock('@/lib/email/recipients', () => ({ adminOrNull: () => null, getGymOwnerEmails: vi.fn() }));
vi.mock('@/lib/email/send', () => ({ sendPlatformEmail: vi.fn(), platformAppUrl: () => 'https://x' }));

import { cancelPlatformSubscription } from '@/lib/actions/platform-billing';

describe('cancelPlatformSubscription', () => {
  it('audit-logs a completed cancel', async () => {
    process.env.PAYSTACK_SECRET_KEY = 'sk_test_x';
    await expect(cancelPlatformSubscription()).rejects.toMatchObject({ url: '/admin/billing?billing_cancelled=1' });
    expect(m.audit).toHaveBeenCalledWith(expect.objectContaining({ action: 'platform_subscription_cancelled', actorId: 'owner', gymId: 'gym' }));
  });

  it('logs nothing when Paystack refuses the cancel', async () => {
    m.audit.mockClear(); m.disableOk = false;
    await expect(cancelPlatformSubscription()).rejects.toMatchObject({ url: expect.stringContaining('billing_error') });
    expect(m.audit).not.toHaveBeenCalled();
  });
});
