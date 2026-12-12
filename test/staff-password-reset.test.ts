import { beforeEach, describe, expect, it, vi } from 'vitest';

// resetStaffPassword hands the caller a working login for the target account.
// One login spans every gym a person belongs to, so the action must refuse
// whenever the account reaches beyond the caller's gym.

const GYM = { id: '11111111-1111-1111-1111-111111111111', name: 'Gym A', slug: 'gym-a' };
const ACTOR = 'a1111111-1111-1111-1111-111111111111';
const TARGET = 'e3333333-3333-3333-3333-333333333333';

type Result = { data?: unknown; count?: number | null; error: { message: string } | null };
const m = vi.hoisted(() => ({
  requireStaff: vi.fn(),
  updateUser: vi.fn(),
  send: vi.fn(),
  audit: vi.fn(),
  results: {} as Record<string, Result>,
}));

function admin() {
  return {
    auth: { admin: { updateUserById: m.updateUser } },
    from(table: string) {
      let scope = 'here';
      const q: Record<string, unknown> = {};
      const chain = (fn?: () => void) => () => { fn?.(); return q; };
      q.select = chain();
      q.eq = chain();
      q.neq = chain(() => { scope = 'elsewhere'; });
      q.then = (ok: (v: Result) => unknown, bad: (e: unknown) => unknown) =>
        Promise.resolve(m.results[`${table}:${scope}`] ?? { data: [], count: 0, error: null }).then(ok, bad);
      return q;
    },
  };
}

vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }));
vi.mock('@/lib/auth/dal', () => ({ requireStaff: m.requireStaff }));
vi.mock('@/lib/account-lookup', () => ({ findAccountByEmail: vi.fn() }));
vi.mock('@/lib/audit', () => ({ logAudit: m.audit }));
vi.mock('@/lib/email/send', () => ({ sendPlatformEmail: m.send, platformAppUrl: (p = '/') => `https://app.test${p}` }));
vi.mock('@/lib/email/recipients', () => ({ getContact: vi.fn(async () => ({ email: 'staff@example.com', fullName: 'Ada' })) }));
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => admin() }));
vi.mock('@/lib/supabase/server', () => ({ createClient: vi.fn() }));

import { resetStaffPassword } from '@/lib/actions/admin-staff';

function form() { const fd = new FormData(); fd.set('user_id', TARGET); return fd; }
const INIT = { ok: false, error: null };

describe('resetStaffPassword', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    process.env.SUPABASE_SERVICE_ROLE_KEY = 'test-key';
    m.requireStaff.mockResolvedValue({ user: { id: ACTOR }, gym: GYM, role: 'manager' });
    m.updateUser.mockResolvedValue({ error: null });
    m.send.mockResolvedValue({ ok: true });
    m.results = {
      'gym_staff_links:here': { data: [{ role: 'front_desk', is_active: true }], error: null },
      'platform_admins:here': { count: 0, error: null },
    };
  });

  it('resets a login that only exists at this gym, with an unpredictable password', async () => {
    const a = await resetStaffPassword(INIT, form());
    const b = await resetStaffPassword(INIT, form());
    expect(a.ok).toBe(true);
    expect(a.tempPassword).toMatch(/^Gym-[a-z2-9]{6}-[a-z2-9]{6}$/);
    expect(a.tempPassword).not.toBe(b.tempPassword);
    expect(m.updateUser).toHaveBeenCalledWith(TARGET, { password: a.tempPassword });
  });

  it.each([
    ['staff at another gym', 'gym_staff_links:elsewhere'],
    ['a member of another gym', 'gym_member_links:elsewhere'],
    ['a platform admin', 'platform_admins:here'],
  ])('refuses when the account is also %s', async (_label, key) => {
    m.results[key] = { count: 1, error: null };
    const r = await resetStaffPassword(INIT, form());
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/also used outside this gym/);
    expect(r.tempPassword).toBeUndefined();
    expect(m.updateUser).not.toHaveBeenCalled();
  });

  it('refuses a deactivated staff member', async () => {
    m.results['gym_staff_links:here'] = { data: [{ role: 'front_desk', is_active: false }], error: null };
    const r = await resetStaffPassword(INIT, form());
    expect(r).toMatchObject({ ok: false, error: expect.stringMatching(/active staff/) });
    expect(m.updateUser).not.toHaveBeenCalled();
  });

  it('refuses the owner even when they also hold a second link', async () => {
    m.results['gym_staff_links:here'] = { data: [{ role: 'instructor', is_active: true }, { role: 'gym_owner', is_active: true }], error: null };
    const r = await resetStaffPassword(INIT, form());
    expect(r).toMatchObject({ ok: false, error: expect.stringMatching(/owner/) });
    expect(m.updateUser).not.toHaveBeenCalled();
  });

  it('fails closed when the cross-gym check errors', async () => {
    m.results['gym_member_links:elsewhere'] = { count: null, error: { message: 'boom' } };
    const r = await resetStaffPassword(INIT, form());
    expect(r.ok).toBe(false);
    expect(m.updateUser).not.toHaveBeenCalled();
  });
});
