import { createHmac } from 'node:crypto';
import { beforeEach, describe, expect, it, vi } from 'vitest';

// The address Paystack posts events to. Paystack repeats an event for three days
// and then drops it, so one we can't take in has to reach the operators.

const m = vi.hoisted(() => ({ enqueue: vi.fn(), claim: vi.fn(), run: vi.fn(), report: vi.fn(async () => {}) }));
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => ({}) }));
vi.mock('@/lib/webhook-recovery', () => ({ enqueuePaystackEvent: m.enqueue, claimPaystackEvents: m.claim, processClaimedPaystackEvent: m.run }));
vi.mock('@/lib/server-error', () => ({ captureServerEvent: m.report }));

import { POST } from '@/app/api/paystack/webhook/route';

const SECRET = 'sk_test_webhook';
const post = (signature?: string) => {
  const body = JSON.stringify({ event: 'charge.success', data: { reference: 'ref-1', customer: { email: 'ada@example.com' } } });
  return POST(new Request('https://gymflow.ng/api/paystack/webhook', {
    method: 'POST', body,
    headers: { 'x-paystack-signature': signature ?? createHmac('sha512', SECRET).update(body).digest('hex') },
  }) as unknown as Parameters<typeof POST>[0]);
};

beforeEach(() => {
  vi.resetAllMocks();
  vi.stubEnv('PAYSTACK_SECRET_KEY', SECRET);
  vi.spyOn(console, 'error').mockImplementation(() => {});
  m.enqueue.mockResolvedValue({ ok: true, status: 'queued' });
  m.claim.mockResolvedValue({ jobs: [{ id: 'job' }] });
  m.run.mockResolvedValue({ status: 200, outcome: 'completed' });
});

describe('a Paystack event', () => {
  it('is accepted quietly when it was handled', async () => {
    expect((await post()).status).toBe(200);
    expect(m.report).not.toHaveBeenCalled();
  });

  it('is refused so that Paystack repeats it, and reported, when it can’t be stored', async () => {
    m.enqueue.mockResolvedValue({ ok: false, error: 'relation is locked' });
    expect((await post()).status).toBe(503);
    expect(m.report).toHaveBeenCalledTimes(1);
    expect(m.report).toHaveBeenCalledWith('a Paystack event could not be queued', { event: 'charge.success', reference: 'ref-1', error: 'relation is locked' });
    expect(m.run).not.toHaveBeenCalled();
  });

  it('is reported when handling it was interrupted', async () => {
    m.run.mockRejectedValue(new Error('could not finish the job'));
    expect((await post()).status).toBe(500);
    expect(m.report).toHaveBeenCalledWith('a Paystack event was interrupted', expect.objectContaining({ reference: 'ref-1', error: 'could not finish the job' }));
  });

  it('is not stored, or reported, without Paystack’s signature', async () => {
    expect((await post('0'.repeat(128))).status).toBe(401);
    expect(m.enqueue).not.toHaveBeenCalled();
    expect(m.report).not.toHaveBeenCalled();
  });
});
