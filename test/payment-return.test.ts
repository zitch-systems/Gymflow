import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { unpaidOutcome, NOT_FOUND_MESSAGE } from '@/lib/payment-return';
import { readSplit } from '@/lib/paystack-split';
import type { VerifyResult } from '@/lib/paystack';

const fetchMock = vi.fn();
vi.stubGlobal('fetch', fetchMock);
const { verifyTransaction } = await import('@/lib/paystack');

const okWith = (status: string): VerifyResult => ({
  ok: true, status, amountKobo: 100, currency: 'NGN', reference: 'r', metadata: {},
  channel: 'card', split: readSplit({}), memberEventData: {},
});

beforeEach(() => { process.env.PAYSTACK_SECRET_KEY = 'sk_test_not_real'; fetchMock.mockReset(); });
afterEach(() => { delete process.env.PAYSTACK_SECRET_KEY; });

describe('verifyTransaction failure classification', () => {
  it('treats Paystack’s "no such reference" as definite', async () => {
    fetchMock.mockResolvedValue(new Response(JSON.stringify({ status: false, message: 'Transaction reference not found' }), { status: 400 }));
    expect(await verifyTransaction('nope')).toEqual({ ok: false, error: 'Transaction reference not found', definiteFailure: true });
  });

  it.each([500, 502, 429, 401])('treats HTTP %i as unknown, not a failed payment', async (status) => {
    fetchMock.mockResolvedValue(new Response(JSON.stringify({ status: false, message: 'x' }), { status }));
    expect(await verifyTransaction('ref')).toMatchObject({ ok: false, definiteFailure: false });
  });

  it('treats a network failure, a non-JSON body and a missing key as unknown', async () => {
    fetchMock.mockRejectedValueOnce(new TypeError('fetch failed'));
    expect(await verifyTransaction('ref')).toMatchObject({ ok: false, definiteFailure: false });
    fetchMock.mockResolvedValueOnce(new Response('<html>Bad gateway</html>', { status: 502 }));
    expect(await verifyTransaction('ref')).toMatchObject({ ok: false, definiteFailure: false });
    delete process.env.PAYSTACK_SECRET_KEY;
    expect(await verifyTransaction('ref')).toMatchObject({ ok: false, definiteFailure: false });
  });
});

describe('which plan a verified payment was for', () => {
  const details = { plan_code: 'PLN_x', amount: 100, interval: 'monthly', currency: 'NGN' };
  it.each([
    ['the details next to the code', { plan: 'PLN_x', plan_object: details }, details],
    ['the code alone', { plan: 'PLN_x', plan_object: {} }, { plan_code: 'PLN_x' }],
    ['the details in the place of the code', { plan: details }, details],
    ['no plan', { plan: null, plan_object: {} }, null],
  ])('is read from %s', async (_what, plan, read) => {
    fetchMock.mockResolvedValue(new Response(JSON.stringify({ status: true, data: { status: 'success', reference: 'r', amount: 100, currency: 'NGN', ...plan } })));
    expect(await verifyTransaction('r')).toMatchObject({ ok: true, memberEventData: { plan: read } });
  });
});

describe('unpaidOutcome', () => {
  it('never shows provider error text and never calls an unverifiable payment failed', () => {
    const o = unpaidOutcome({ ok: false, error: 'PAYSTACK_SECRET_KEY is not set', definiteFailure: false }, 'membership');
    expect(o.kind).toBe('unconfirmed');
    expect(o.message).not.toContain('PAYSTACK');
    expect(o.message).toContain('don’t pay again');
  });

  it('reports a definite not-found as not charged', () => {
    expect(unpaidOutcome({ ok: false, error: 'x', definiteFailure: true }, 'membership'))
      .toEqual({ kind: 'not_charged', message: NOT_FOUND_MESSAGE });
  });

  it.each(['ongoing', 'pending', 'processing', 'queued', 'some_new_status', 'success'])('keeps %s unconfirmed', (status) => {
    expect(unpaidOutcome(okWith(status), 'subscription').kind).toBe('unconfirmed');
  });

  it.each(['failed', 'abandoned', 'reversed'])('reports %s as not charged', (status) => {
    expect(unpaidOutcome(okWith(status), 'membership').kind).toBe('not_charged');
  });

  it('does not treat inherited object keys as statuses', () => {
    expect(unpaidOutcome(okWith('toString'), 'membership').kind).toBe('unconfirmed');
  });
});
