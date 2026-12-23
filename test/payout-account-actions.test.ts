import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fakeDb, type Row } from './fake-supabase';

// The owner adds, switches and removes the bank accounts members' payments go to.
// Whatever goes wrong on the way, the gym must never end up with an active account
// Paystack can't pay, nor be told it worked. The database half, which is all or
// nothing, is tested for real in test/payout-accounts.test.ts.

const GYM = { id: '11111111-1111-1111-1111-111111111111', name: 'Iron Republic' };
const OLD = '22222222-2222-4222-8222-222222222222';
const NEW = '33333333-3333-4333-8333-333333333333';
const OTHER = '44444444-4444-4444-8444-444444444444';

const db = fakeDb();
const m = vi.hoisted(() => ({
  settlement: null as null | Record<string, unknown>,
  resolve: vi.fn(), create: vi.fn(), lookup: vi.fn(), push: vi.fn(),
  alert: vi.fn(), audit: vi.fn(), event: vi.fn(),
}));

vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }));
vi.mock('@/lib/auth/dal', () => ({ requireStaff: async () => ({ user: { id: 'owner' }, gym: GYM }) }));
vi.mock('@/lib/auth/actions', () => ({ verifyPassword: async (p: string) => ({ error: p === 'pw' ? null : 'Wrong password.' }) }));
vi.mock('@/lib/supabase/server', () => ({ createClient: async () => db.client }));
vi.mock('@/lib/audit', () => ({ logAudit: m.audit }));
vi.mock('@/lib/payout-alerts', () => ({ alertGymPayoutChanged: m.alert }));
vi.mock('@/lib/server-error', () => ({ captureServerEvent: m.event }));
vi.mock('@/lib/gym-settlement', () => ({ loadGymSettlement: async () => m.settlement }));
vi.mock('@/lib/paystack', () => ({
  DEFAULT_PLATFORM_COMMISSION_PCT: 1,
  resolveAccount: m.resolve, createSubaccount: m.create, getSubaccount: m.lookup, updateSubaccountCommission: m.push,
}));

import { addPayoutAccount, removePayoutAccount, setActivePayoutAccount } from '@/lib/actions/payout-accounts';

const account = (id: string, over: Row = {}): Row => ({
  id, gym_id: GYM.id, bank_name: 'GTBank', bank_code: '058', account_number: `00000000${id.slice(0, 2)}`,
  account_name: 'Iron', verified: true, is_active: false, paystack_subaccount_code: null, created_at: '2026-01-01', ...over,
});
const INIT = { ok: false, error: null };
const form = (fields: Row) => {
  const f = new FormData();
  for (const [k, v] of Object.entries({ password: 'pw', ...fields })) f.set(k, String(v));
  return f;
};
const switchTo = (id = NEW) => setActivePayoutAccount(INIT, form({ account_id: id }));
const remove = (id = OLD) => removePayoutAccount(INIT, form({ account_id: id }));
const saved = (id: string) => db.tables.gym_payout_accounts.find((a) => a.id === id);
const changes = () => db.ran('use_payout_account').map((c) => c.values);

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv('PAYSTACK_SECRET_KEY', 'sk_test');
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  db.reset();
  db.functions.use_payout_account = () => null;
  db.tables.gym_payout_accounts = [
    account(OLD, { is_active: true, paystack_subaccount_code: 'ACCT_old', bank_name: 'UBA' }),
    account(NEW, { created_at: '2026-02-01' }),
  ];
  m.settlement = { platform_commission_pct: 5 };
  m.resolve.mockResolvedValue({ ok: true, accountName: 'IRON REPUBLIC LTD' });
  m.create.mockResolvedValue({ ok: true, subaccountCode: 'ACCT_new' });
  m.lookup.mockResolvedValue({ ok: true, data: { percentageCharge: 5 } });
  m.push.mockResolvedValue({ ok: true });
});

describe('switching the active account', () => {
  it('connects it at the gym’s own commission first, then switches in one step', async () => {
    m.create.mockImplementation(async () => { expect(changes()).toEqual([]); return { ok: true, subaccountCode: 'ACCT_new' }; });
    expect(await switchTo()).toEqual({ ok: true, error: null });
    expect(m.create).toHaveBeenCalledWith(expect.objectContaining({ bankCode: '058', percentageCharge: 5 }));
    expect(saved(NEW)?.paystack_subaccount_code).toBe('ACCT_new');
    expect(changes()).toEqual([{ p_gym_id: GYM.id, p_account_id: NEW, p_remove_id: undefined }]);
    expect(m.alert).toHaveBeenCalledTimes(1);
    expect(m.alert).toHaveBeenCalledWith(expect.objectContaining({ action: 'activated', bankName: 'GTBank' }));
  });

  it.each([
    ['Paystack refuses', () => m.create.mockResolvedValue({ ok: false, error: 'Invalid key' }), 'Invalid key'],
    ['the commission can’t be read', () => { m.settlement = null; }, 'commission could not be read'],
    ['Paystack’s code can’t be saved', () => db.fail('gym_payout_accounts', 'update'), 'its code could not be saved'],
  ])('changes nothing when %s, and tells the operators why', async (_when, arrange, reason) => {
    arrange();
    const r = await switchTo();
    expect(r).toMatchObject({ ok: false, error: expect.stringContaining('Nothing was changed') });
    expect(r.error).not.toContain(reason);
    expect(changes()).toEqual([]);
    expect(m.alert).not.toHaveBeenCalled();
    expect(m.event).toHaveBeenCalledWith('a gym’s bank account could not be connected', expect.objectContaining({ gymId: GYM.id, error: expect.stringContaining(reason) }));
  });

  it('brings an account used before up to today’s commission', async () => {
    Object.assign(saved(NEW)!, { paystack_subaccount_code: 'ACCT_before' });
    m.lookup.mockResolvedValue({ ok: true, data: { percentageCharge: 2 } });
    expect((await switchTo()).ok).toBe(true);
    expect(m.push).toHaveBeenCalledWith('ACCT_before', 5);
    expect(m.create).not.toHaveBeenCalled();

    m.push.mockResolvedValue({ ok: false, error: 'timeout' });
    expect((await switchTo()).ok).toBe(false);
    expect(changes()).toHaveLength(1);
  });

  it('opens a new subaccount when Paystack no longer knows the old one, but not when it just didn’t answer', async () => {
    Object.assign(saved(NEW)!, { paystack_subaccount_code: 'ACCT_gone' });
    m.lookup.mockResolvedValue({ ok: false, error: 'timeout' });
    expect((await switchTo()).ok).toBe(false);
    expect(m.create).not.toHaveBeenCalled();

    m.lookup.mockResolvedValue({ ok: false, status: 404, error: 'not found' });
    expect((await switchTo()).ok).toBe(true);
    expect(saved(NEW)?.paystack_subaccount_code).toBe('ACCT_new');
  });

  it('says nothing changed when the database refuses, without its words', async () => {
    db.fail('use_payout_account', 'rpc', { message: 'duplicate key value violates unique constraint', code: '23505', status: 409 });
    const r = await switchTo();
    expect(r.ok).toBe(false);
    expect(r.error).not.toMatch(/constraint/);
    expect(m.alert).not.toHaveBeenCalled();
    expect(m.audit).not.toHaveBeenCalled();
  });

  it('doesn’t claim to know what happened when no answer came back', async () => {
    db.fail('use_payout_account', 'rpc', { message: 'fetch failed', code: '', status: 0 });
    expect((await switchTo()).error).toMatch(/Reload the page to see which account is active/);
  });

  it('does nothing for the account that is already active', async () => {
    expect(await switchTo(OLD)).toEqual({ ok: true, error: null });
    expect(changes()).toEqual([]);
    expect(m.lookup).not.toHaveBeenCalled();
    expect(m.alert).not.toHaveBeenCalled();
  });

  it('refuses an unverified account, a wrong password and an account that isn’t there', async () => {
    Object.assign(saved(NEW)!, { verified: false });
    expect((await switchTo()).error).toMatch(/needs bank verification/);
    expect((await setActivePayoutAccount(INIT, form({ account_id: NEW, password: 'x' }))).error).toBe('Wrong password.');
    expect((await switchTo(OTHER)).error).toMatch(/no longer saved/);
    expect((await switchTo('not-an-id')).error).toBe('Invalid account.');
    db.fail('gym_payout_accounts', 'select');
    expect((await switchTo()).error).toMatch(/couldn’t load that account/);
    expect(changes()).toEqual([]);
  });
});

describe('removing an account', () => {
  it('hands payments to the newest other verified account, connected first', async () => {
    db.tables.gym_payout_accounts.push(account(OTHER, { verified: false, created_at: '2026-03-01' }));
    expect(await remove()).toEqual({ ok: true, error: null });
    expect(m.create.mock.invocationCallOrder[0]).toBeLessThan(m.alert.mock.invocationCallOrder[0]);
    expect(changes()).toEqual([{ p_gym_id: GYM.id, p_account_id: NEW, p_remove_id: OLD }]);
    // The owner hears where the money goes now, not only what went away.
    expect(m.alert.mock.calls.map(([a]) => [a.action, a.bankName])).toEqual([['removed', 'UBA'], ['activated', 'GTBank']]);
  });

  it('removes nothing when the one that would take over can’t be connected', async () => {
    m.create.mockResolvedValue({ ok: false, error: 'down' });
    const r = await remove();
    expect(r).toMatchObject({ ok: false, error: expect.stringMatching(/GTBank ••••.*Nothing was removed/) });
    expect(changes()).toEqual([]);
  });

  it('removes nothing when the others can’t be read', async () => {
    db.fail('gym_payout_accounts', 'select', { after: 1 });
    expect((await remove()).error).toMatch(/couldn’t check your other accounts/);
    expect(changes()).toEqual([]);
  });

  it('disconnects the gym when it was the only one', async () => {
    db.tables.gym_payout_accounts.pop();
    expect((await remove()).ok).toBe(true);
    expect(m.create).not.toHaveBeenCalled();
    expect(changes()).toEqual([{ p_gym_id: GYM.id, p_account_id: undefined, p_remove_id: OLD }]);
    expect(m.alert).toHaveBeenCalledTimes(1);
  });

  it('just deletes one that isn’t in use', async () => {
    expect((await remove(NEW)).ok).toBe(true);
    expect(saved(NEW)).toBeUndefined();
    expect(changes()).toEqual([]);
  });
});

describe('adding an account', () => {
  const add = (number = '0123456789') => addPayoutAccount(INIT, form({ bank_name: 'Zenith', bank_code: '057', account_number: number, account_name: 'typed' }));

  it('keeps it aside while another one is active', async () => {
    expect(await add()).toEqual({ ok: true, error: null });
    const added = db.tables.gym_payout_accounts[2];
    expect(added).toMatchObject({ is_active: false, verified: true, account_name: 'IRON REPUBLIC LTD' });
    expect(m.create).not.toHaveBeenCalled();
    expect(changes()).toEqual([]);
  });

  it('puts a first account to use straight away', async () => {
    db.tables.gym_payout_accounts = [];
    expect(await add()).toEqual({ ok: true, error: null });
    expect(changes()).toEqual([expect.objectContaining({ p_account_id: db.tables.gym_payout_accounts[0].id })]);
  });

  it.each([
    ['Paystack can’t connect it', () => m.create.mockResolvedValue({ ok: false, error: 'down' })],
    ['it can’t be made active', () => db.fail('use_payout_account', 'rpc')],
  ])('says a first account isn’t receiving payments yet when %s', async (_when, arrange) => {
    db.tables.gym_payout_accounts = [];
    arrange();
    const r = await add();
    expect(r).toMatchObject({ ok: true, note: expect.stringContaining('isn’t receiving payments yet') });
    expect(db.tables.gym_payout_accounts).toHaveLength(1);
  });

  it('saves nothing when it can’t see what is saved already', async () => {
    db.fail('gym_payout_accounts', 'select');
    expect((await add()).error).toMatch(/Nothing was saved/);
    expect(db.ran('gym_payout_accounts', 'insert')).toEqual([]);
  });
});
