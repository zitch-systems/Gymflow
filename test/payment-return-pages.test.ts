import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { verifyTransaction } from '@/lib/paystack';
import { fulfillVerifiedMemberCharge } from '@/lib/member-payment-callback';
import { readSplit } from '@/lib/paystack-split';

vi.mock('@/lib/auth/dal', () => ({ requireMember: vi.fn(async () => ({ user: { id: 'm1' }, gym: { id: 'g1' } })) }));
vi.mock('@/lib/paystack', () => ({ verifyTransaction: vi.fn() }));
vi.mock('@/lib/member-payment-callback', () => ({ fulfillVerifiedMemberCharge: vi.fn() }));
vi.mock('@/lib/rate-limit', () => ({ clientIp: vi.fn(async () => '1.2.3.4'), rateLimit: vi.fn(async () => true) }));
vi.mock('next/navigation', () => ({ redirect: vi.fn(() => { throw new Error('NEXT_REDIRECT'); }) }));
vi.mock('next/link', () => ({ default: ({ children }: { children: React.ReactNode }) => React.createElement('a', null, children) }));

const RenewCallback = (await import('@/app/(member)/dashboard/renew/callback/page')).default;
const WhatsAppPayCallback = (await import('@/app/pay/whatsapp/callback/page')).default;
const { GET: appCallback } = await import('@/app/api/app/pay/callback/route');

const unreachable = { ok: false as const, error: 'fetch failed', definiteFailure: false };
const inFlight = {
  ok: true as const, status: 'pending', amountKobo: 100, currency: 'NGN', reference: 'r', metadata: {},
  channel: 'bank_transfer', split: readSplit({}), memberEventData: {},
};

beforeEach(() => { vi.stubGlobal('React', React); vi.spyOn(console, 'error').mockImplementation(() => {}); });
afterEach(() => { vi.restoreAllMocks(); vi.clearAllMocks(); vi.unstubAllGlobals(); });

describe('member renewal return', () => {
  it.each([['unreachable', unreachable], ['in flight', inFlight]])('%s: no failure heading, no Try again', async (_l, v) => {
    vi.mocked(verifyTransaction).mockResolvedValue(v);
    const html = renderToStaticMarkup(await RenewCallback({ searchParams: Promise.resolve({ reference: 'r' }) }));
    expect(html).toContain('Payment not confirmed yet');
    expect(html).not.toContain('Try again');
    expect(html).not.toContain('fetch failed');
    expect(fulfillVerifiedMemberCharge).not.toHaveBeenCalled();
  });

  it('offers Try again when Paystack says the payment failed', async () => {
    vi.mocked(verifyTransaction).mockResolvedValue({ ...inFlight, status: 'failed' });
    const html = renderToStaticMarkup(await RenewCallback({ searchParams: Promise.resolve({ reference: 'r' }) }));
    expect(html).toContain('Payment not completed');
    expect(html).toContain('Try again');
  });
});

describe('WhatsApp checkout return', () => {
  it('does not call an unverifiable payment failed or leak the error', async () => {
    vi.mocked(verifyTransaction).mockResolvedValue(unreachable);
    const html = renderToStaticMarkup(await WhatsAppPayCallback({ searchParams: Promise.resolve({ reference: 'r' }) }));
    expect(html).toContain('Payment not confirmed yet');
    expect(html).not.toContain('fetch failed');
  });
});

describe('Android app hand-off', () => {
  it('hands back status=pending when Paystack cannot be asked', async () => {
    vi.mocked(verifyTransaction).mockResolvedValue(unreachable);
    const html = await (await appCallback(new Request('https://x.test/api/app/pay/callback?reference=r'))).text();
    expect(html).toContain('status=pending');
    expect(html).toContain('Payment not confirmed yet');
    expect(html).not.toContain('fetch failed');
  });

  it('hands back status=failed when Paystack says nothing was charged', async () => {
    vi.mocked(verifyTransaction).mockResolvedValue({ ...inFlight, status: 'abandoned' });
    const html = await (await appCallback(new Request('https://x.test/api/app/pay/callback?reference=r'))).text();
    expect(html).toContain('status=failed');
    expect(html).toContain('Payment not completed');
  });

  it.each(['<script>x</script>', 'a'.repeat(101), 'GYM ref', 'ref/../x'])('answers a malformed reference %j without verifying or echoing it', async (reference) => {
    const html = await (await appCallback(new Request(`https://x.test/api/app/pay/callback?reference=${encodeURIComponent(reference)}`))).text();
    expect(verifyTransaction).not.toHaveBeenCalled();
    expect(html).toContain('status=failed');
    expect(html).not.toContain(encodeURIComponent(reference));
    expect(html).not.toContain(reference);
  });

  it('still verifies a real-shaped reference', async () => {
    vi.mocked(verifyTransaction).mockResolvedValue(unreachable);
    await appCallback(new Request('https://x.test/api/app/pay/callback?reference=GYM-0b6f3c1e-1d2a-4c55-9a3e-7f2b1c0d9e8a'));
    expect(verifyTransaction).toHaveBeenCalledWith('GYM-0b6f3c1e-1d2a-4c55-9a3e-7f2b1c0d9e8a');
  });
});

