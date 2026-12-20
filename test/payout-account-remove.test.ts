import { beforeEach, describe, expect, it, vi } from 'vitest';

// Removing the active payout account promotes the newest remaining one. That
// promoted account must get the same Paystack subaccount setup as one chosen by
// hand — otherwise the gym row is synced with a null subaccount code and member
// payments stop splitting to the gym.

const GYM = { id: '11111111-1111-1111-1111-111111111111', name: 'Iron Republic' };
const REMOVED = '22222222-2222-4222-8222-222222222222';
const NEXT = { id: '33333333-3333-4333-8333-333333333333', gym_id: GYM.id, bank_name: 'GTBank', bank_code: '058', account_number: '0123456789', account_name: 'Iron', verified: true, is_active: false, paystack_subaccount_code: null };

const m = vi.hoisted(() => ({
  ensureSubaccount: vi.fn(),
  sync: vi.fn(),
  updates: [] as { values: unknown; filters: unknown[][] }[],
  next: null as Record<string, unknown> | null,
}));

function builder(kind: 'select' | 'update' | 'delete', values?: unknown) {
  const filters: unknown[][] = [];
  if (kind === 'update') m.updates.push({ values, filters });
  const b: Record<string, unknown> = {};
  for (const f of ['select', 'order', 'limit']) b[f] = () => b;
  b.eq = (...a: unknown[]) => { filters.push(a); return b; };
  b.maybeSingle = async () => {
    // First lookup is the account being removed (filtered by id); the second
    // is "newest remaining" (no id filter).
    if (filters.some(([c]) => c === 'id')) return { data: { id: REMOVED, is_active: true, account_number: '9999999999', bank_name: 'Old' }, error: null };
    return { data: m.next, error: null };
  };
  b.then = (res: (v: unknown) => unknown) => Promise.resolve({ error: null }).then(res);
  return b;
}
const supabase = { from: () => ({
  select: () => builder('select'),
  update: (v: unknown) => builder('update', v),
  delete: () => builder('delete'),
}) };

vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }));
vi.mock('@/lib/auth/dal', () => ({ requireStaff: vi.fn(async () => ({ user: { id: 'u1' }, gym: GYM })) }));
vi.mock('@/lib/auth/actions', () => ({ verifyPassword: vi.fn(async () => ({ error: null })) }));
vi.mock('@/lib/supabase/server', () => ({ createClient: vi.fn(async () => supabase) }));
vi.mock('@/lib/audit', () => ({ logAudit: vi.fn() }));
vi.mock('@/lib/payout-alerts', () => ({ alertGymPayoutChanged: vi.fn(async () => undefined) }));
vi.mock('@/lib/paystack', () => ({ resolveAccount: vi.fn() }));
vi.mock('@/lib/payout-sync', () => ({ ensureSubaccount: m.ensureSubaccount, syncGymFromActive: m.sync }));
vi.mock('@/lib/gym-settlement', () => ({ loadGymSettlement: vi.fn(async () => ({ platform_commission_pct: 5 })) }));

const { removePayoutAccount } = await import('@/lib/actions/payout-accounts');

function form() {
  const f = new FormData();
  f.set('account_id', REMOVED);
  f.set('password', 'pw');
  return f;
}

beforeEach(() => {
  vi.clearAllMocks();
  m.updates.length = 0;
  m.next = { ...NEXT };
});

describe('removePayoutAccount', () => {
  it('sets up a Paystack subaccount for the promoted account before syncing the gym', async () => {
    const r = await removePayoutAccount({ ok: false, error: null }, form());
    expect(r.ok).toBe(true);
    expect(m.updates[0]).toEqual({ values: { is_active: true }, filters: [['id', NEXT.id], ['gym_id', GYM.id]] });
    expect(m.ensureSubaccount).toHaveBeenCalledWith(supabase, expect.objectContaining({ id: NEXT.id, is_active: true }), GYM.name, 5);
    expect(m.ensureSubaccount.mock.invocationCallOrder[0]).toBeLessThan(m.sync.mock.invocationCallOrder[0]);
  });

  it('only re-syncs the gym when nothing remains to promote', async () => {
    m.next = null;
    expect((await removePayoutAccount({ ok: false, error: null }, form())).ok).toBe(true);
    expect(m.ensureSubaccount).not.toHaveBeenCalled();
    expect(m.sync).toHaveBeenCalledOnce();
  });
});
