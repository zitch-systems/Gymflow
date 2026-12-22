import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fakeDb, type Row } from './fake-supabase';

// The 15-minute check that each gym's bank connection still works, so members'
// payments reach the gym and not GymFlow.

const GYM = '11111111-1111-1111-1111-111111111111';
const db = fakeDb();
const m = vi.hoisted(() => ({ lookup: vi.fn(), create: vi.fn(), push: vi.fn(), alert: vi.fn(), audit: vi.fn(), event: vi.fn() }));

vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => db.client }));
vi.mock('@/lib/audit', () => ({ logAudit: m.audit }));
vi.mock('@/lib/payout-alerts', () => ({ alertGymPayoutChanged: m.alert }));
vi.mock('@/lib/server-error', () => ({ captureServerEvent: m.event }));
vi.mock('@/lib/webhook-recovery', () => ({ enqueueReconciledCharges: vi.fn() }));
vi.mock('@/lib/transfer-fulfill', () => ({ PAYOUT_COLUMNS: '*', settlePayout: async () => ({ ok: true, changed: true }) }));
vi.mock('@/lib/paystack', () => ({
  getSubaccount: m.lookup, createSubaccount: m.create, updateSubaccountCommission: m.push,
  getTransfer: vi.fn(), listTransactionsPage: vi.fn(),
}));

import { reconcileGymSplits, runReconciliation } from '@/lib/reconcile';

const gym = () => db.tables.gyms[0];
const account = () => db.tables.gym_payout_accounts[0];
const sweep = () => reconcileGymSplits(db.client as never);

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv('PAYSTACK_SECRET_KEY', 'sk_test');
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  db.reset();
  db.settings.or = (row) => row.paystack_sync_error != null || row.paystack_sync_checked_at == null;
  db.tables.gyms = [{ id: GYM, name: 'Iron', paystack_subaccount_code: 'ACCT_old', platform_commission_pct: 5, paystack_sync_error: null, paystack_sync_checked_at: null }];
  db.tables.gym_payout_accounts = [{
    id: 'account', gym_id: GYM, bank_name: 'GTBank', bank_code: '058', account_number: '0123456789', account_name: 'Iron',
    verified: true, is_active: true, paystack_subaccount_code: 'ACCT_old',
  }];
  db.functions.use_payout_account = ({ p_gym_id, p_account_id }: Row) => {
    const from = db.tables.gym_payout_accounts.find((a) => a.id === p_account_id);
    Object.assign(db.tables.gyms.find((g) => g.id === p_gym_id)!, { paystack_subaccount_code: from?.paystack_subaccount_code });
  };
  m.lookup.mockResolvedValue({ ok: false, status: 404, error: 'Subaccount not found' });
  m.create.mockResolvedValue({ ok: true, subaccountCode: 'ACCT_new' });
  m.push.mockResolvedValue({ ok: true });
});

describe('a bank connection Paystack no longer knows', () => {
  it('is replaced, copied to the gym, and the owner is told', async () => {
    expect(await sweep()).toBe(1);
    expect(account().paystack_subaccount_code).toBe('ACCT_new');
    expect(gym()).toMatchObject({ paystack_subaccount_code: 'ACCT_new', paystack_sync_error: null });
    expect(m.alert).toHaveBeenCalledWith(expect.objectContaining({ action: 'recreated', last4: '6789' }));
  });

  it('stays on the list until the gym has the new one, without opening another', async () => {
    db.fail('use_payout_account', 'rpc');
    expect(await sweep()).toBe(0);
    expect(gym()).toMatchObject({ paystack_subaccount_code: 'ACCT_old', paystack_sync_error: expect.stringContaining('could not be copied') });
    expect(m.alert).not.toHaveBeenCalled();

    db.heal();
    expect(await sweep()).toBe(1);
    expect(m.create).toHaveBeenCalledTimes(1);
    expect(gym()).toMatchObject({ paystack_subaccount_code: 'ACCT_new', paystack_sync_error: null });
  });

  it('is not reported as "no account on file" when the account can’t be read', async () => {
    db.fail('gym_payout_accounts', 'select');
    expect(await sweep()).toBe(0);
    expect(gym().paystack_sync_error).toMatch(/could not be read/);
    expect(m.create).not.toHaveBeenCalled();
  });

  it('is left alone while Paystack just isn’t answering', async () => {
    m.lookup.mockResolvedValue({ ok: false, error: 'timeout' });
    expect(await sweep()).toBe(0);
    expect(m.create).not.toHaveBeenCalled();
    expect(gym().paystack_sync_error).toBe('timeout');
  });
});

describe('a gym whose commission changed', () => {
  beforeEach(() => m.lookup.mockResolvedValue({ ok: true, data: { percentageCharge: 2 } }));

  it('gets the current one at Paystack', async () => {
    expect(await sweep()).toBe(1);
    expect(m.push).toHaveBeenCalledWith('ACCT_old', 5);
  });

  it('is not set to a guess when it can’t be read', async () => {
    db.fail('gyms', 'select', { after: 1 });
    expect(await sweep()).toBe(0);
    expect(m.push).not.toHaveBeenCalled();
    expect(gym().paystack_sync_checked_at).toBeNull();
  });
});

describe('the whole run', () => {
  it('does the other parts when one of them fails, and still reports the failure', async () => {
    db.fail('operational_job_state');
    db.fail('instructor_payouts');
    const summary = await runReconciliation();
    expect(summary).toMatchObject({ ran: false, gymSplitsFixed: 1 });
    expect(summary.error).toMatch(/payments: .*; coach payouts: /);
    expect(m.event.mock.calls.map(([what]) => what)).toEqual(['reconciliation sweep failed', 'reconciliation sweep failed']);
  });

  it('doesn’t read "couldn’t look" as "nothing to check"', async () => {
    db.fail('gyms', 'select');
    await expect(sweep()).rejects.toThrow('gyms to check could not be read');
  });
});
