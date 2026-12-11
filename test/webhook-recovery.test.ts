import { beforeEach, describe, expect, it, vi } from 'vitest';

const calls = vi.hoisted(() => ({
  dispatch: vi.fn(),
  verify: vi.fn(),
  capture: vi.fn(),
}));

vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: vi.fn() }));
vi.mock('@/lib/paystack-webhook', () => ({
  processPaystackEvent: calls.dispatch,
  eventReference: (event: { data?: { reference?: unknown } }) =>
    typeof event.data?.reference === 'string' ? event.data.reference : null,
}));
vi.mock('@/lib/paystack', () => ({ verifyTransaction: calls.verify }));
vi.mock('@/lib/server-error', () => ({ captureServerEvent: calls.capture }));
vi.mock('@/lib/webhook-payload', () => ({
  decryptWebhookPayload: (ciphertext: string) => JSON.parse(ciphertext),
  encryptWebhookPayload: (event: unknown) => JSON.stringify(event),
}));

import { processClaimedPaystackEvent, withSignedRouting, type WebhookJob } from '@/lib/webhook-recovery';

function harness() {
  const select = vi.fn().mockResolvedValue({ data: [{ body_hash: 'a'.repeat(64) }], error: null });
  const chain = { eq: vi.fn(), select };
  chain.eq.mockReturnValue(chain);
  const update = vi.fn().mockReturnValue(chain);
  const admin = { from: vi.fn().mockReturnValue({ update }) };
  return { admin, update };
}

function job(event: Record<string, unknown>): WebhookJob {
  return {
    body_hash: 'a'.repeat(64), event_name: String(event.event), reference: 'ref_verified',
    source: 'webhook', payload_ciphertext: JSON.stringify(event), attempts: 1, lock_token: 'lock_fixture',
  };
}

describe('durable webhook recovery', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    calls.dispatch.mockResolvedValue({ outcome: 'completed', status: 200 });
    calls.capture.mockResolvedValue(undefined);
  });

  it('rebuilds an HMAC-ingested charge from Paystack verification before dispatch', async () => {
    calls.verify.mockResolvedValue({
      ok: true, status: 'success', channel: 'bank', memberEventData: {
        reference: 'ref_verified', amount: 90_000, metadata: { member_id: 'member_verified' },
      },
    });
    const { admin, update } = harness();

    await expect(processClaimedPaystackEvent(admin as never, job({
      event: 'charge.success', data: { reference: 'ref_verified', amount: 1, metadata: { member_id: 'tampered' } },
    }))).resolves.toEqual({ outcome: 'completed', status: 200 });

    expect(calls.verify).toHaveBeenCalledWith('ref_verified');
    expect(calls.dispatch).toHaveBeenCalledWith({
      event: 'charge.success',
      data: { reference: 'ref_verified', amount: 90_000, metadata: { member_id: 'member_verified' }, channel: 'bank' },
    });
    expect(update).toHaveBeenCalledWith(expect.objectContaining({ status: 'completed' }));
  });

  it('passes the queued delivery identity to non-charge events (id-less refunds key on it)', async () => {
    const { admin } = harness();
    const refund = { event: 'refund.processed', data: { transaction_reference: 'ref_verified', amount: '2500', currency: 'NGN' } };
    await expect(processClaimedPaystackEvent(admin as never, job(refund))).resolves.toEqual({ outcome: 'completed', status: 200 });
    expect(calls.verify).not.toHaveBeenCalled();
    expect(calls.dispatch).toHaveBeenCalledWith(refund, { deliveryId: 'a'.repeat(64) });
  });

  it('retries a provider-verified charge when the gym lookup is temporarily unavailable', async () => {
    calls.verify.mockResolvedValue({ ok: true, status: 'success', channel: 'card', memberEventData: { reference: 'ref_verified' } });
    calls.dispatch.mockRejectedValue(new Error('Platform gym mapping lookup failed'));
    const { admin, update } = harness();
    expect(await processClaimedPaystackEvent(admin as never, job({ event: 'charge.success', data: {} })))
      .toEqual({ outcome: 'retry', status: 500, error: 'Platform gym mapping lookup failed' });
    expect(update).toHaveBeenCalledWith(expect.objectContaining({ status: 'retry' }));
    expect(calls.capture).not.toHaveBeenCalled();
  });

  it('dead-letters a charge the provider says is not successful', async () => {
    calls.verify.mockResolvedValue({ ok: true, status: 'failed', channel: null, memberEventData: {} });
    const { admin, update } = harness();

    await expect(processClaimedPaystackEvent(admin as never, job({
      event: 'charge.success', data: { reference: 'ref_verified' },
    }))).resolves.toEqual({ outcome: 'permanent_failure', status: 422, error: 'provider status is failed' });

    expect(calls.dispatch).not.toHaveBeenCalled();
    expect(update).toHaveBeenCalledWith(expect.objectContaining({ status: 'dead' }));
    expect(calls.capture).toHaveBeenCalledWith(
      'paystack recovery requires operator repair',
      expect.objectContaining({ reference: 'ref_verified', attempts: 1 }),
    );
  });

  it('keeps the signed webhook\'s subscription/customer codes when verify omits them', async () => {
    calls.verify.mockResolvedValue({
      ok: true, status: 'success', channel: 'card', memberEventData: {
        reference: 'ref_verified', amount: 90_000, metadata: {},
        customer: { customer_code: undefined }, subscription: { subscription_code: undefined },
      },
    });
    const { admin } = harness();
    await processClaimedPaystackEvent(admin as never, job({
      event: 'charge.success',
      data: {
        reference: 'ref_verified', amount: 1,
        customer: { customer_code: 'CUS_signed' }, subscription_code: 'SUB_signed', plan: { plan_code: 'PLN_x' },
      },
    }));
    const dispatched = calls.dispatch.mock.calls[0][0].data;
    expect(dispatched.amount).toBe(90_000); // money facts still come from verify
    expect(dispatched.customer).toEqual({ customer_code: 'CUS_signed' });
    expect(dispatched.subscription_code).toBe('SUB_signed');
    expect(dispatched.subscription).toEqual({ subscription_code: 'SUB_signed' });
    expect(dispatched.plan).toEqual({ plan_code: 'PLN_x' });
  });

  it('never lets the signed body override a code verify returned, or borrow from another reference', () => {
    const verified = { reference: 'r1', customer: { customer_code: 'CUS_v' }, subscription_code: 'SUB_v' };
    expect(withSignedRouting(verified, { reference: 'r1', customer: { customer_code: 'CUS_s' }, subscription_code: 'SUB_s' }))
      .toMatchObject({ customer: { customer_code: 'CUS_v' }, subscription_code: 'SUB_v' });
    expect(withSignedRouting({ reference: 'r1' }, { reference: 'r2', subscription_code: 'SUB_other' }))
      .toEqual({ reference: 'r1' });
  });
});
