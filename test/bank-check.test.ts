import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// "Verify account" on the payout form. When Paystack wouldn't look an account up
// because of our own key, the owner was told to try again in a few minutes, which
// could never work, and nobody at GymFlow heard about it.

const report = vi.hoisted(() => vi.fn());
vi.mock('@/lib/user-problem', () => ({ reportProblem: report }));

import { paystackInTestMode, resolveAccount } from '@/lib/paystack';

const answers = (status: number, body: unknown) => vi.fn(async () => new Response(JSON.stringify(body), { status }));
const check = () => resolveAccount('0000000000', '058');

beforeEach(() => {
  report.mockClear();
  vi.stubEnv('PAYSTACK_SECRET_KEY', 'sk_test_x');
  vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); });

describe('resolveAccount', () => {
  it('gives the bank’s name for the account, and lets Next reuse the answer when the form is saved', async () => {
    const fetched = answers(200, { status: true, data: { account_name: 'IRON REPUBLIC LTD' } });
    vi.stubGlobal('fetch', fetched);
    expect(await check()).toEqual({ ok: true, accountName: 'IRON REPUBLIC LTD' });
    expect(fetched).toHaveBeenCalledWith(expect.stringContaining('account_number=0000000000&bank_code=058'), expect.objectContaining({ next: { revalidate: 900 } }));
    expect(report).not.toHaveBeenCalled();
  });

  it.each([400, 422])('asks for other details when the bank doesn’t know the account (%i)', async (status) => {
    vi.stubGlobal('fetch', answers(status, { status: false, message: 'Could not resolve account name' }));
    expect(await check()).toEqual({ ok: false, error: expect.stringContaining('Check the number and the bank') });
    expect(report).not.toHaveBeenCalled(); // a typing mistake
  });

  it.each([
    [429, 'Test mode daily limit of 3 live bank resolves exceeded.'],
    [401, 'Invalid key'],
  ])('says the fault is ours when Paystack refuses us (%i), and tells the operators why', async (status, message) => {
    vi.stubGlobal('fetch', answers(status, { status: false, message }));
    const result = await check();
    expect(result).toEqual({ ok: false, error: expect.stringContaining('on our side, not with your details') });
    expect(result).not.toEqual({ ok: false, error: expect.stringContaining(message) });
    expect(report).toHaveBeenCalledWith('a bank account could not be checked', `Paystack refused (${status}): ${message}`, { saw: !result.ok && result.error });
  });

  it.each([
    ['is down', answers(503, { status: false, message: 'Service unavailable' }), '503'],
    ['doesn’t answer', vi.fn(async () => { throw new Error('The operation was aborted due to timeout'); }), 'timeout'],
  ])('offers another try when Paystack %s', async (_how, fetched, reason) => {
    vi.stubGlobal('fetch', fetched);
    expect(await check()).toEqual({ ok: false, error: expect.stringContaining('try again in a few minutes') });
    expect(report).toHaveBeenCalledWith('a bank account could not be checked', expect.stringContaining(reason), expect.anything());
  });
});

describe('paystackInTestMode', () => {
  it.each([['sk_test_x', true], ['sk_live_x', false], ['', false]])('%s: %s', (key, expected) => {
    vi.stubEnv('PAYSTACK_SECRET_KEY', key);
    expect(paystackInTestMode()).toBe(expected);
  });
});
