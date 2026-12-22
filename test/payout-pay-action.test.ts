import { beforeEach, describe, expect, it, vi } from 'vitest';

// payPayout claims the row (requested → approved) before it moves money. Any
// setup that can throw must happen before that claim: a throw after it would
// leave the payout 'approved' with no transfer behind it, and the one-open
// index would then block the instructor from asking again.
const mocks = vi.hoisted(() => ({
  updates: [] as unknown[],
  adminThrows: true,
  claimed: [] as Record<string, unknown>[],
  /** Everything done with the service role, in order, with the calls to Paystack. */
  steps: [] as { what: string; values?: Record<string, unknown> }[],
  markFails: false,
  recipient: { ok: true, recipientCode: 'RCP_1' } as Record<string, unknown>,
  transfer: { ok: true, transferCode: 'TRF_1', status: 'pending' } as Record<string, unknown>,
  incidents: [] as { message: string; extra: Record<string, unknown> }[],
}));
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }));
vi.mock('@/lib/auth/dal', () => ({
  MANAGER_ROLES: ['owner'],
  requireInstructor: vi.fn(),
  requireStaff: async () => ({ user: { id: 'staff' }, gym: { id: 'gym', name: 'Gym' } }),
}));
vi.mock('@/lib/entitlements', () => ({ gymHasFeature: () => true, upgradeMessage: () => 'upgrade' }));
vi.mock('@/lib/audit', () => ({ logAudit: vi.fn() }));
vi.mock('@/lib/server-error', () => ({ captureServerEvent: async (message: string, extra: Record<string, unknown>) => { mocks.incidents.push({ message, extra }); } }));
vi.mock('@/lib/payout-balance', () => ({ availableBalance: vi.fn(), payoutBalanceParts: async () => ({ earned: 10_000, committed: 5_000 }) }));
vi.mock('@/lib/paystack', () => ({
  createTransferRecipient: async () => { mocks.steps.push({ what: 'recipient' }); return mocks.recipient; },
  initiateTransfer: async (values: Record<string, unknown>) => { mocks.steps.push({ what: 'transfer', values }); return mocks.transfer; },
}));
vi.mock('@/lib/email/send', () => ({ sendPlatformEmail: vi.fn(), platformAppUrl: () => 'https://x' }));
vi.mock('@/lib/email/recipients', () => ({ adminOrNull: () => null, getContact: vi.fn(), getGymOwnerEmails: vi.fn() }));
vi.mock('@/lib/supabase/admin', () => ({
  createAdminClient: () => {
    if (mocks.adminThrows) throw new Error('SUPABASE_SERVICE_ROLE_KEY is not set');
    return { from: (table: string) => {
      let values: Record<string, unknown> = {};
      const q: Record<string, unknown> = {
        update: (v: Record<string, unknown>) => { values = v; mocks.steps.push({ what: 'update', values: v }); return q; },
        insert: async () => { mocks.steps.push({ what: table }); return { error: null }; },
        eq: () => q,
        select: () => q,
        then: (ok: (v: unknown) => unknown) => Promise.resolve(
          mocks.markFails && 'paystack_transfer_reference' in values && values.paystack_transfer_reference
            ? { data: null, error: { message: 'connection refused' } }
            : { data: [{ id: 'p' }], error: null },
        ).then(ok),
      };
      return q;
    } };
  },
}));
vi.mock('@/lib/supabase/server', () => ({ createClient: async () => ({
  from: () => {
    const q: Record<string, unknown> = {
      update: (v: unknown) => { mocks.updates.push(v); return q; },
      eq: () => q,
      select: async () => ({ data: mocks.claimed, error: null }),
    };
    return q;
  },
}) }));

import { payPayout } from '@/lib/actions/payouts';

const ID = '11111111-1111-4111-8111-111111111111';
const INIT = { ok: false, error: null };
const pay = () => { const f = new FormData(); f.set('payoutId', ID); return payPayout(INIT, f); };
const lastUpdate = () => mocks.steps.filter((s) => s.what === 'update').at(-1)?.values ?? {};
const PROVIDER_WORDS = /paystack|secret|key|otp|balance is not enough|TRF_|fetch failed/i;

beforeEach(() => {
  mocks.updates.length = 0; mocks.steps.length = 0; mocks.incidents.length = 0;
  mocks.adminThrows = true; mocks.markFails = false; mocks.claimed = [];
  mocks.recipient = { ok: true, recipientCode: 'RCP_1' };
  mocks.transfer = { ok: true, transferCode: 'TRF_1', status: 'pending' };
  process.env.PAYSTACK_SECRET_KEY = 'sk_test_x';
});

describe('payPayout', () => {
  it('does not claim the payout when the service-role client cannot be built', async () => {
    const res = await pay();
    expect(res.ok).toBe(false);
    expect(res.error).not.toMatch(/SUPABASE_SERVICE_ROLE_KEY/);
    expect(mocks.updates).toEqual([]);
  });

  it('claims the payout once the service-role client is available', async () => {
    mocks.adminThrows = false;
    const res = await pay();
    expect(mocks.updates).toHaveLength(1);
    expect(res.error).toMatch(/no longer open/);
  });

  it('tells GymFlow, not the gym, which setting is missing', async () => {
    mocks.adminThrows = false;
    delete process.env.PAYSTACK_SECRET_KEY;
    const res = await pay();
    expect(res.error).toMatch(/contact GymFlow support/);
    expect(res.error).not.toMatch(PROVIDER_WORDS);
    expect(mocks.updates).toEqual([]);
    expect(mocks.incidents[0].extra).toMatchObject({ gymId: 'gym', error: 'PAYSTACK_SECRET_KEY is not set' });
  });

  describe('moving the money', () => {
    beforeEach(() => {
      mocks.adminThrows = false;
      mocks.claimed = [{ id: ID, instructor_id: 'coach', amount: 5000, bank_code: '058', bank_name: 'GTBank', account_number: '0123456789', account_name: 'Coach' }];
    });

    it('saves the reference before it asks Paystack to send anything', async () => {
      expect((await pay()).ok).toBe(true);
      const at = mocks.steps.findIndex((s) => s.what === 'transfer');
      const sent = mocks.steps[at].values as { reference: string };
      expect(mocks.steps.slice(0, at).some((s) => s.values?.paystack_transfer_reference === sent.reference)).toBe(true);
    });

    it('sends nothing when the reference could not be saved', async () => {
      mocks.markFails = true;
      const res = await pay();
      expect(res.error).toMatch(/nothing was sent/);
      expect(mocks.steps.some((s) => s.what === 'transfer')).toBe(false);
      expect(lastUpdate()).toMatchObject({ status: 'requested', paystack_transfer_reference: null });
    });

    it('keeps a payout with an unknown outcome in progress, so it cannot be paid twice', async () => {
      mocks.transfer = { ok: false, error: 'fetch failed', ambiguous: true };
      const res = await pay();
      expect(res.error).toMatch(/can’t be paid twice/);
      expect(res.error).toContain(`payout-${ID}-`);
      expect(res.error).not.toMatch(PROVIDER_WORDS);
      expect(mocks.steps.some((s) => s.values?.status === 'requested')).toBe(false);
      expect(String(lastUpdate().notes)).not.toMatch(PROVIDER_WORDS);
    });

    it('puts a refused transfer back in the queue and tells GymFlow why', async () => {
      mocks.transfer = { ok: false, error: 'Your balance is not enough to fulfil this request' };
      const res = await pay();
      expect(res.error).toMatch(/no money has moved/);
      expect(res.error).not.toMatch(PROVIDER_WORDS);
      expect(lastUpdate()).toMatchObject({ status: 'requested' });
      expect(String(lastUpdate().notes)).not.toMatch(PROVIDER_WORDS);
      expect(mocks.incidents[0].extra.error).toMatch(/balance is not enough/);
    });

    it('does not requeue a transfer that is waiting for a one-time code: it can still pay out', async () => {
      mocks.transfer = { ok: true, transferCode: 'TRF_1', status: 'otp' };
      const res = await pay();
      expect(res.ok).toBe(true);
      expect(res.message).toMatch(/GymFlow has to approve/);
      expect(mocks.steps.some((s) => s.values?.status === 'requested')).toBe(false);
      expect(lastUpdate()).toMatchObject({ paystack_transfer_code: 'TRF_1' });
      expect(mocks.incidents[0].message).toMatch(/needs approving/);
    });

    it('blames the account only when the bank refused it', async () => {
      mocks.recipient = { ok: false, error: 'Account number is invalid', status: 422 };
      expect((await pay()).error).toMatch(/didn’t accept this account/);
      expect(mocks.incidents).toEqual([]);
      mocks.recipient = { ok: false, error: 'fetch failed' };
      const res = await pay();
      expect(res.error).toMatch(/couldn’t reach the bank/);
      expect(res.error).not.toMatch(PROVIDER_WORDS);
      expect(mocks.incidents).toHaveLength(1);
      expect(mocks.steps.some((s) => s.what === 'transfer')).toBe(false);
    });
  });
});
