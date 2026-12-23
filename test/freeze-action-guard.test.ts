import { beforeEach, describe, expect, it, vi } from 'vitest';

// The status check and the write in the staff freeze actions are two
// statements. The write must carry the expected status itself, and a write that
// matched nothing must be reported — not announced as a success.
const mocks = vi.hoisted(() => ({
  row: null as Record<string, unknown> | null,
  updated: [{ id: 'sub' }] as { id: string }[],
  updateFilters: [] as unknown[][],
  audit: vi.fn(),
  revalidate: vi.fn(),
}));
vi.mock('next/cache', () => ({ revalidatePath: mocks.revalidate }));
vi.mock('@/lib/auth/dal', () => ({
  ADMIN_ROLES: ['owner'],
  requireMember: async () => ({ user: { id: 'member' }, gym: { id: 'gym' } }),
  requireStaff: async () => ({ user: { id: 'staff' }, gym: { id: 'gym', name: 'Gym' } }),
}));
vi.mock('@/lib/audit', () => ({ logAudit: mocks.audit }));
vi.mock('@/lib/member-freeze-core', () => ({ requestMemberFreeze: vi.fn() }));
vi.mock('@/lib/email/send', () => ({ memberAppUrl: () => 'https://x', sendGymEmail: vi.fn(async () => ({ ok: true })) }));
vi.mock('@/lib/supabase/server', () => ({ createClient: async () => ({
  from: () => {
    let updating = false;
    const q: Record<string, unknown> = {
      select: () => q,
      update: () => { updating = true; return q; },
      eq: (...args: unknown[]) => { if (updating) mocks.updateFilters.push(args); return q; },
      is: (...args: unknown[]) => { if (updating) mocks.updateFilters.push(args); return q; },
      in: () => q,
      maybeSingle: async () => ({ data: mocks.row, error: null }),
      then: (resolve: (v: unknown) => unknown) => resolve({ data: updating ? mocks.updated : [], error: null }),
    };
    return q;
  },
}) }));

import { approveFreeze, cancelFreeze, denyFreeze, freezeMembership } from '@/lib/actions/freeze';
import { watDateISO } from '@/lib/format';

const SUB = '11111111-1111-4111-8111-111111111111';
const day = (offset: number) => watDateISO(new Date(Date.now() + offset * 86_400_000));
const membership = (more: Record<string, unknown> = {}) => ({
  id: 'sub', status: 'active', member_id: 'member', pause_reason: null, end_date: day(40), ...more,
});
function form(extra: Record<string, string> = {}) {
  const f = new FormData();
  f.set('subId', SUB);
  f.set('pauseEnd', day(10));
  for (const [k, v] of Object.entries(extra)) f.set(k, v);
  return f;
}
const INIT = { ok: false, error: null };

beforeEach(() => {
  mocks.row = membership({ status: 'pause_requested' });
  mocks.updated = [{ id: 'sub' }];
  mocks.updateFilters = [];
  mocks.audit.mockClear();
});

describe('staff freeze writes are guarded on the status they checked', () => {
  it('approve writes only while the request is still pending', async () => {
    expect((await approveFreeze(INIT, form())).ok).toBe(true);
    expect(mocks.updateFilters).toEqual(expect.arrayContaining([['id', 'sub'], ['gym_id', 'gym'], ['status', 'pause_requested']]));
  });

  it('approve reports a request another staff member already handled', async () => {
    mocks.updated = [];
    const res = await approveFreeze(INIT, form());
    expect(res.ok).toBe(false);
    expect(res.error).toMatch(/changed/i);
    expect(mocks.audit).not.toHaveBeenCalled();
  });

  it('deny is guarded the same way', async () => {
    expect((await denyFreeze(INIT, form())).ok).toBe(true);
    expect(mocks.updateFilters).toEqual(expect.arrayContaining([['status', 'pause_requested'], ['gym_id', 'gym']]));
    mocks.updated = []; mocks.audit.mockClear();
    expect((await denyFreeze(INIT, form())).ok).toBe(false);
    expect(mocks.audit).not.toHaveBeenCalled();
  });

  it('a direct freeze only lands on a membership that is still active', async () => {
    mocks.row = membership();
    expect((await freezeMembership(INIT, form())).ok).toBe(true);
    expect(mocks.updateFilters).toEqual(expect.arrayContaining([['status', 'active'], ['pause_start', null], ['gym_id', 'gym']]));
    mocks.updated = []; mocks.audit.mockClear();
    expect((await freezeMembership(INIT, form())).ok).toBe(false);
    expect(mocks.audit).not.toHaveBeenCalled();
  });

  // The scheduled job may start the freeze while somebody is calling it off.
  it('calling off only lands on the booking that was read', async () => {
    mocks.row = membership({ pause_start: day(3), pause_end: day(10) });
    expect((await cancelFreeze(INIT, form())).ok).toBe(true);
    expect(mocks.updateFilters).toEqual(expect.arrayContaining([['status', 'active'], ['pause_start', day(3)], ['gym_id', 'gym']]));
    mocks.updated = []; mocks.audit.mockClear();
    expect(await cancelFreeze(INIT, form())).toMatchObject({ ok: false, error: expect.stringMatching(/changed/) });
    expect(mocks.audit).not.toHaveBeenCalled();
  });

  it('refuses a backdated freeze start, which the resume credit would never honour', async () => {
    mocks.row = membership();
    const yesterday = day(-1);
    const res = await freezeMembership(INIT, form({ pauseStart: yesterday }));
    expect(res.ok).toBe(false);
    expect(res.error).toMatch(/before today/);
    expect(mocks.updateFilters).toEqual([]);
    expect((await approveFreeze(INIT, form({ pauseStart: yesterday }))).ok).toBe(false);
  });
});
