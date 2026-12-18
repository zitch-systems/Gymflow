import { beforeEach, describe, expect, it, vi } from 'vitest';

// setActivePayoutAccount moves a gym's payouts with two writes (clear the
// active row, then mark the new one). These tests pin what happens when a
// write fails, and that re-picking the current account changes nothing.

const GYM = { id: '11111111-1111-1111-1111-111111111111', name: 'Iron Republic' };
const OLD = '22222222-2222-4222-8222-222222222222';
const NEW = '33333333-3333-4333-8333-333333333333';

type Op = { kind: 'select' | 'update'; values?: Record<string, unknown>; filters: [string, unknown][] };
const ops: Op[] = [];
let failActivate = false;
let failUndo = false;
let failDeactivate = false;
let target: Record<string, unknown> = {};

function builder(kind: 'select' | 'update', values?: Record<string, unknown>) {
  const op: Op = { kind, values, filters: [] };
  ops.push(op);
  const result = () => {
    if (kind === 'select') {
      const id = op.filters.find(([c]) => c === 'id')?.[1];
      if (id) return { data: target, error: null };
      return { data: { id: OLD }, error: null };
    }
    const id = op.filters.find(([c]) => c === 'id')?.[1];
    if (values?.is_active === false && failDeactivate) return { error: { message: 'deactivate boom' } };
    if (values?.is_active === true && id === NEW && failActivate) return { error: { message: 'duplicate key value violates unique constraint' } };
    if (values?.is_active === true && id === OLD && failUndo) return { error: { message: 'undo boom' } };
    return { error: null };
  };
  const b: Record<string, unknown> = {
    select: () => b,
    eq: (c: string, v: unknown) => { op.filters.push([c, v]); return b; },
    maybeSingle: async () => result(),
    then: (res: (v: unknown) => unknown, rej?: (e: unknown) => unknown) => Promise.resolve(result()).then(res, rej),
  };
  return b;
}

const supabase = {
  from: () => ({
    select: () => builder('select'),
    update: (v: Record<string, unknown>) => builder('update', v),
  }),
};

const ensureSubaccount = vi.fn(async () => undefined);
const syncGymFromActive = vi.fn(async () => undefined);
const alertGymPayoutChanged = vi.fn(async () => undefined);
const logAudit = vi.fn();

vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }));
vi.mock('@/lib/auth/dal', () => ({ requireStaff: vi.fn(async () => ({ user: { id: 'u1' }, gym: GYM })) }));
vi.mock('@/lib/auth/actions', () => ({ verifyPassword: vi.fn(async () => ({ error: null })) }));
vi.mock('@/lib/supabase/server', () => ({ createClient: vi.fn(async () => supabase) }));
vi.mock('@/lib/audit', () => ({ logAudit: (...a: unknown[]) => logAudit(...a) }));
vi.mock('@/lib/payout-alerts', () => ({ alertGymPayoutChanged: (...a: unknown[]) => alertGymPayoutChanged(...(a as [])) }));
vi.mock('@/lib/paystack', () => ({ resolveAccount: vi.fn() }));
vi.mock('@/lib/payout-sync', () => ({
  ensureSubaccount: (...a: unknown[]) => ensureSubaccount(...(a as [])),
  syncGymFromActive: (...a: unknown[]) => syncGymFromActive(...(a as [])),
}));
vi.mock('@/lib/gym-settlement', () => ({ loadGymSettlement: vi.fn(async () => null) }));

const { setActivePayoutAccount } = await import('@/lib/actions/payout-accounts');

function form(id = NEW) {
  const f = new FormData();
  f.set('account_id', id);
  f.set('password', 'pw');
  return f;
}

beforeEach(() => {
  ops.length = 0;
  failActivate = false;
  failUndo = false;
  failDeactivate = false;
  target = {
    id: NEW, gym_id: GYM.id, bank_name: 'GTBank', bank_code: '058', account_number: '0123456789',
    account_name: 'Iron Republic', verified: true, is_active: false, paystack_subaccount_code: null,
  };
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  ensureSubaccount.mockClear();
  syncGymFromActive.mockClear();
  alertGymPayoutChanged.mockClear();
  logAudit.mockClear();
});

const updates = () => ops.filter((o) => o.kind === 'update');

describe('setActivePayoutAccount', () => {
  it('switches accounts, syncs the gym and alerts once', async () => {
    const r = await setActivePayoutAccount({ ok: false, error: null }, form());
    expect(r).toEqual({ ok: true, error: null });
    expect(updates().map((u) => u.values?.is_active)).toEqual([false, true]);
    expect(updates()[1].filters).toContainEqual(['gym_id', GYM.id]);
    expect(syncGymFromActive).toHaveBeenCalledTimes(1);
    expect(alertGymPayoutChanged).toHaveBeenCalledTimes(1);
  });

  it('does nothing when the account is already active', async () => {
    target.is_active = true;
    const r = await setActivePayoutAccount({ ok: false, error: null }, form());
    expect(r).toEqual({ ok: true, error: null });
    expect(updates()).toHaveLength(0);
    expect(alertGymPayoutChanged).not.toHaveBeenCalled();
    expect(syncGymFromActive).not.toHaveBeenCalled();
  });

  it('stops before activating when clearing the old account fails', async () => {
    failDeactivate = true;
    const r = await setActivePayoutAccount({ ok: false, error: null }, form());
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/Nothing was changed/);
    expect(updates()).toHaveLength(1);
    expect(alertGymPayoutChanged).not.toHaveBeenCalled();
  });

  it('restores the previous account when activation fails, without leaking the DB error', async () => {
    failActivate = true;
    const r = await setActivePayoutAccount({ ok: false, error: null }, form());
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/previous account is still active/);
    expect(r.error).not.toMatch(/constraint/);
    const last = updates().at(-1)!;
    expect(last.values?.is_active).toBe(true);
    expect(last.filters).toContainEqual(['id', OLD]);
    expect(syncGymFromActive).not.toHaveBeenCalled();
    expect(alertGymPayoutChanged).not.toHaveBeenCalled();
  });

  it('tells the owner honestly when the restore also fails', async () => {
    failActivate = true;
    failUndo = true;
    const r = await setActivePayoutAccount({ ok: false, error: null }, form());
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/no account is marked active/);
  });
});
