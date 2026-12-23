import { beforeEach, describe, expect, it, vi } from 'vitest';
import { asSuperuser, withSession } from './db';
import { pgSupabase } from './pg-supabase';
import { IDS, seed } from './seed';

// The receipt promised in the member's WhatsApp chat is sent by whoever records
// the payment: Paystack's event, or the page the member lands on after paying.
// Both usually arrive within a second or two of each other, and only the event
// used to send it, so a member whose page was quicker never got one.
//
// Runs against the real database, because it is the database that decides which
// of the two recorded it.

const deps = vi.hoisted(() => ({ admin: (() => { throw new Error('no session'); }) as () => unknown, receipt: vi.fn(async () => {}) }));
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => deps.admin() }));
vi.mock('@/lib/audit', () => ({ logAudit: async () => undefined }));
vi.mock('@/lib/server-error', () => ({ captureServerEvent: async () => undefined }));
vi.mock('@/lib/whatsapp/notify', () => ({ confirmWhatsAppPayment: deps.receipt }));

import { fulfillCharge } from '@/lib/paystack-fulfill';

const REF = 'wa-receipt-1';
const charge = (over: Partial<Parameters<typeof fulfillCharge>[0]> = {}) => ({
  reference: REF, amountKobo: 1_000_000, currency: 'NGN', channel: 'card', split: null,
  metadata: { kind: 'membership_renewal', gym_id: IDS.gymA, member_id: IDS.memberA, plan_id: IDS.planA, expected_amount_kobo: 1_000_000 },
  ...over,
});
const record = (over?: Partial<Parameters<typeof fulfillCharge>[0]>) => withSession({ role: 'service_role', commit: true }, async (c) => {
  // Read once, straight away: two of these run at the same time below.
  const client = pgSupabase(c);
  deps.admin = () => client;
  return fulfillCharge(charge(over));
});

beforeEach(async () => {
  deps.receipt.mockClear();
  await seed();
});

describe('the WhatsApp receipt', () => {
  it('goes out once, whoever records the payment first', async () => {
    expect(await record()).toEqual({ ok: true, created: true });
    expect(deps.receipt).toHaveBeenCalledTimes(1);
    expect(deps.receipt).toHaveBeenCalledWith(expect.anything(), {
      reference: REF, amountKobo: 1_000_000, memberId: IDS.memberA, gymId: IDS.gymA, channel: 'card',
    });

    expect(await record()).toEqual({ ok: true, created: false });
    expect(deps.receipt).toHaveBeenCalledTimes(1);
  });

  it('goes out once when both arrive at the same moment', async () => {
    const results = await Promise.all([record(), record()]);
    expect(results.map((r) => r.created).sort()).toEqual([false, true]);
    expect(deps.receipt).toHaveBeenCalledTimes(1);
  });

  it('is not sent for a payment that was already refunded', async () => {
    await asSuperuser((c) => c.query(
      `insert into public.payment_refund_events (event_key, reference, event_name, amount_kobo, currency, is_full_dispute)
       values ('refund-1', $1, 'refund.processed', 1000000, 'NGN', false)`, [REF]));
    expect(await record()).toEqual({ ok: true, created: false });
    expect(deps.receipt).not.toHaveBeenCalled();
  });

  it('is not sent for a payment that was refused', async () => {
    expect(await record({ amountKobo: 500_000 })).toMatchObject({ ok: false, permanent: true });
    expect(deps.receipt).not.toHaveBeenCalled();
  });
});
