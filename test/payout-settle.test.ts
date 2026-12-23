import { beforeEach, describe, expect, it, vi } from 'vitest';

// How an instructor payout ends: through Paystack's webhook, or through the
// reconciliation run that asks Paystack when no webhook (or no answer) came.
// A payout wrongly put back in the queue can be paid twice; one that is never
// settled leaves the instructor unpaid and unable to ask again.
type Row = Record<string, unknown>;
const m = vi.hoisted(() => ({
  rows: [] as Record<string, unknown>[],
  notified: [] as Record<string, unknown>[],
  incidents: [] as { message: string; extra: Record<string, unknown> }[],
  lookups: [] as unknown[],
  transfer: { ok: false, error: 'unset' } as Record<string, unknown>,
  readError: null as string | null,
  beforeUpdate: null as null | (() => void),
}));

function table(name: string) {
  if (name === 'notifications') return { insert: async (row: Row) => { m.notified.push(row); return { error: null }; } };
  const tests: ((r: Row) => boolean)[] = [];
  let patch: Row | null = null;
  const run = () => {
    if (!patch && m.readError) return { data: null, error: { message: m.readError } };
    if (patch) { m.beforeUpdate?.(); m.beforeUpdate = null; }
    const hit = m.rows.filter((r) => tests.every((t) => t(r)));
    if (patch) hit.forEach((r) => Object.assign(r, patch));
    return { data: hit.map((r) => ({ ...r })), error: null };
  };
  const q: Record<string, unknown> = {
    select: () => q,
    update: (p: Row) => { patch = p; return q; },
    eq: (c: string, v: unknown) => { tests.push((r) => r[c] === v); return q; },
    is: (c: string, v: unknown) => { tests.push((r) => (r[c] ?? null) === v); return q; },
    not: (c: string, _op: string, v: unknown) => { tests.push((r) => (r[c] ?? null) !== v); return q; },
    in: (c: string, v: unknown[]) => { tests.push((r) => v.includes(r[c])); return q; },
    lt: (c: string, v: string) => { tests.push((r) => String(r[c]) < v); return q; },
    order: () => q, limit: () => q,
    maybeSingle: async () => { const { data, error } = run(); return { data: data?.[0] ?? null, error }; },
    then: (ok: (v: unknown) => unknown) => Promise.resolve(run()).then(ok),
  };
  return q;
}

vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => ({ from: table }) }));
vi.mock('@/lib/audit', () => ({ logAudit: vi.fn() }));
vi.mock('@/lib/server-error', () => ({ captureServerEvent: async (message: string, extra: Record<string, unknown>) => { m.incidents.push({ message, extra }); } }));
vi.mock('@/lib/payout-sync', () => ({ createAccountSubaccount: vi.fn(), switchPayoutAccount: vi.fn(), PAYOUT_ACCOUNT_COLUMNS: 'id' }));
vi.mock('@/lib/payout-alerts', () => ({ alertGymPayoutChanged: vi.fn() }));
vi.mock('@/lib/webhook-recovery', () => ({ enqueueReconciledCharges: vi.fn() }));
vi.mock('@/lib/paystack', () => ({
  getTransfer: async (by: unknown) => { m.lookups.push(by); return m.transfer; },
  listTransactionsPage: vi.fn(), getSubaccount: vi.fn(), updateSubaccountCommission: vi.fn(),
}));

import { createAdminClient } from '@/lib/supabase/admin';
import { handleTransferEvent } from '@/lib/transfer-fulfill';
import { reconcilePayouts } from '@/lib/reconcile';

const ID = '11111111-1111-4111-8111-111111111111';
const REF = `payout-${ID}-current`;
const hoursAgo = (h: number) => new Date(Date.now() - h * 3_600_000).toISOString();
const row = () => m.rows[0];
const event = (name: string, data: Row = {}) => handleTransferEvent({ event: name, data: { transfer_code: 'TRF_1', reference: REF, ...data } });
const reconcile = () => reconcilePayouts(createAdminClient());

beforeEach(() => {
  m.rows = [{
    id: ID, gym_id: 'gym', instructor_id: 'coach', amount: 5000, status: 'approved', processed_at: hoursAgo(2),
    paystack_transfer_code: 'TRF_1', paystack_transfer_reference: REF,
    bank_name: 'GTBank', account_number: '0123456789', gyms: { name: 'Gym' }, notes: null,
  }];
  m.notified = []; m.incidents = []; m.lookups = [];
  m.transfer = { ok: false, error: 'unset' };
  m.readError = null; m.beforeUpdate = null;
  delete process.env.RESEND_API_KEY;
});

describe('the transfer webhook', () => {
  it('marks the payout paid once, however often Paystack says so', async () => {
    await event('transfer.success');
    await event('transfer.success');
    expect(row().status).toBe('paid');
    expect(m.notified).toHaveLength(1);
    expect(m.incidents).toEqual([]);
  });

  it('asks Paystack to send it again when the payout could not be read', async () => {
    m.readError = 'connection refused';
    expect((await event('transfer.success')).ok).toBe(false);
  });

  it('does not pass off our own transfer text as the reason it failed', async () => {
    await event('transfer.failed', { reason: 'GymFlow payout — Gym' });
    expect(row()).toMatchObject({ status: 'requested', paystack_transfer_code: null });
    expect(String(row().notes)).not.toMatch(/GymFlow payout/i);
    expect(String(m.notified[0].body)).not.toMatch(/GymFlow payout/i);
    expect(String(m.notified[0].body)).toMatch(/₦5,000/);
  });

  it('a late failure of an earlier attempt does not reopen the one in progress', async () => {
    row().paystack_transfer_code = null; // the new attempt has not been answered yet
    await event('transfer.failed', { transfer_code: 'TRF_old', reference: `payout-${ID}-earlier` });
    expect(row()).toMatchObject({ status: 'approved', paystack_transfer_reference: REF });
  });

  it('raises an alert when an earlier attempt pays out after all', async () => {
    row().paystack_transfer_code = 'TRF_new';
    expect(await event('transfer.success', { transfer_code: 'TRF_old', reference: `payout-${ID}-earlier` })).toEqual({ ok: true });
    expect(row().status).toBe('approved');
    expect(m.incidents).toHaveLength(1);
    expect(m.incidents[0].message).toMatch(/paid twice/);
    expect(m.incidents[0].extra.gymId).toBe('gym');
  });
});

describe('payouts Paystack never confirmed', () => {
  it('finds one by our reference when Paystack’s answer was lost', async () => {
    row().paystack_transfer_code = null;
    m.transfer = { ok: true, status: 'success', transferCode: 'TRF_1' };
    expect(await reconcile()).toBe(1);
    expect(m.lookups).toEqual([{ reference: REF }]);
    expect(row().status).toBe('paid');
    expect(m.notified).toHaveLength(1);
  });

  it('returns it to the queue when Paystack never received it, without worrying the instructor', async () => {
    row().paystack_transfer_code = null;
    m.transfer = { ok: false, error: 'Transfer not found', neverReceived: true };
    expect(await reconcile()).toBe(1);
    expect(row()).toMatchObject({ status: 'requested', paystack_transfer_reference: null });
    expect(m.notified).toEqual([]);
  });

  it('returns one that stopped before anything was sent, without asking Paystack', async () => {
    Object.assign(row(), { paystack_transfer_code: null, paystack_transfer_reference: null });
    expect(await reconcile()).toBe(1);
    expect(m.lookups).toEqual([]);
    expect(row().status).toBe('requested');
  });

  it.each(['abandoned', 'blocked', 'rejected', 'failed'])('returns one that ended as "%s"', async (status) => {
    m.transfer = { ok: true, status, transferCode: 'TRF_1' };
    expect(await reconcile()).toBe(1);
    expect(row().status).toBe('requested');
  });

  it.each(['pending', 'otp', 'received', 'something new'])('leaves one that is "%s" alone', async (status) => {
    m.transfer = { ok: true, status, transferCode: 'TRF_1' };
    expect(await reconcile()).toBe(0);
    expect(row().status).toBe('approved');
    expect(m.incidents).toEqual([]);
  });

  it('never reopens one because Paystack could not be reached, and says so after a day', async () => {
    m.transfer = { ok: false, error: 'fetch failed' };
    await reconcile();
    expect(m.incidents).toEqual([]);
    row().processed_at = hoursAgo(25);
    await reconcile();
    expect(row().status).toBe('approved');
    expect(m.incidents).toHaveLength(1);
    expect(m.incidents[0].extra).toMatchObject({ gymId: 'gym', reference: REF, error: 'fetch failed' });
  });

  it('does not reopen an attempt that started while it was asking', async () => {
    m.transfer = { ok: true, status: 'failed', transferCode: 'TRF_1' };
    m.beforeUpdate = () => { Object.assign(row(), { paystack_transfer_code: null, paystack_transfer_reference: `payout-${ID}-newer` }); };
    expect(await reconcile()).toBe(0);
    expect(row()).toMatchObject({ status: 'approved', paystack_transfer_reference: `payout-${ID}-newer` });
  });

  it('does not report a clean run when the payouts could not be read', async () => {
    m.readError = 'connection refused';
    await expect(reconcile()).rejects.toThrow(/could not be read/);
  });
});
