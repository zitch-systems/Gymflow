import { afterEach, describe, expect, it, vi } from 'vitest';
import { smsSafeGymName } from '@/lib/sms';
import { DEFAULT_PLATFORM_TOKEN_CAP, effectiveTokenCap } from '@/lib/ai/settings';
import { initiateTransfer } from '@/lib/paystack';

describe('smsSafeGymName', () => {
  it('keeps ordinary names and strips links from names sent under the platform sender ID', () => {
    expect(smsSafeGymName('Iron Temple')).toBe('Iron Temple');
    expect(smsSafeGymName('GymFlow: verify card at evil.tld now')).not.toMatch(/evil/);
    expect(smsSafeGymName('Go to https://x.io/a')).not.toMatch(/x\.io/);
    expect(smsSafeGymName('a'.repeat(200))).toHaveLength(40);
    expect(smsSafeGymName('')).toBe('Your gym');
  });
});

describe('effectiveTokenCap', () => {
  afterEach(() => { delete process.env.PLATFORM_AI_MONTHLY_TOKEN_CAP; });

  it('lets a gym on its own key run uncapped', () => {
    expect(effectiveTokenCap(0, 'gym')).toBe(0);
    expect(effectiveTokenCap(5000, 'gym')).toBe(5000);
  });

  it('always caps the platform key, and the gym can only lower it', () => {
    expect(effectiveTokenCap(0, 'platform')).toBe(DEFAULT_PLATFORM_TOKEN_CAP);
    expect(effectiveTokenCap(10 ** 9, 'platform')).toBe(DEFAULT_PLATFORM_TOKEN_CAP);
    expect(effectiveTokenCap(1000, 'platform')).toBe(1000);
    process.env.PLATFORM_AI_MONTHLY_TOKEN_CAP = '50000';
    expect(effectiveTokenCap(0, 'platform')).toBe(50000);
  });
});

describe('initiateTransfer outcome classification', () => {
  afterEach(() => { vi.unstubAllGlobals(); });

  it('marks network failures and 5xx as ambiguous, and a 4xx rejection as definite', async () => {
    process.env.PAYSTACK_SECRET_KEY = 'sk_test_x';
    const params = { amountKobo: 100, recipientCode: 'RCP', reference: 'payout-x' };

    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('socket hang up')));
    expect(await initiateTransfer(params)).toMatchObject({ ok: false, ambiguous: true });

    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(JSON.stringify({ status: false, message: 'busy' }), { status: 502 })));
    expect(await initiateTransfer(params)).toMatchObject({ ok: false, ambiguous: true });

    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(JSON.stringify({ status: false, message: 'Insufficient balance' }), { status: 400 })));
    const definite = await initiateTransfer(params);
    expect(definite).toMatchObject({ ok: false, error: 'Insufficient balance' });
    expect((definite as { ambiguous?: boolean }).ambiguous).toBeFalsy();
  });
});
