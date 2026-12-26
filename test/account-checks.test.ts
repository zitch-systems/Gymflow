import { beforeEach, describe, expect, it, vi } from 'vitest';

// "We could not find out" is not "no".
//
// The role checks ignored their own read errors, so a query that failed looked
// like a person with no role: staff were bounced to sign-in, and gym members
// were asked to name a gym of their own (which created it). A blank profile
// read opened the edit form empty, and saving that erased what was on file.

type DbError = { code?: string; message: string };
type Reply = { data?: unknown; error?: DbError | null };
type Call = { table: string; op: string; payload?: unknown };

const mocks = vi.hoisted(() => ({
  session: { data: {}, error: null } as Record<string, unknown>,
  admin: { data: {}, error: null } as Record<string, unknown>,
  calls: [] as { table: string; op: string; payload?: unknown }[],
  auth: { user: { id: 'u1', email: 'ada@example.com', created_at: new Date().toISOString(), user_metadata: {} } as Record<string, unknown> | null, error: null as unknown },
  rpc: { data: true as unknown, error: null as unknown },
  issueChallenge: vi.fn(async () => ({ ok: true })),
  sendGymEmail: vi.fn(async () => ({ ok: true })),
}));

// Replies are looked up as "table:op", then "table". A list is used up in order.
function fakeClient(source: 'session' | 'admin') {
  const reply = (table: string, op: string): Reply => {
    const from = mocks[source] as Record<string, Reply | Reply[]>;
    const found = from[`${table}:${op}`] ?? from[table];
    const one = Array.isArray(found) ? (found.length > 1 ? found.shift()! : found[0]) : found;
    return { data: null, error: null, ...one };
  };
  return {
    auth: { getUser: async () => ({ data: { user: mocks.auth.user }, error: mocks.auth.error }) },
    rpc: async () => mocks.rpc,
    from: (table: string) => {
      let op = 'select';
      const chain: Record<string, unknown> = {};
      for (const m of ['select', 'eq', 'not', 'in', 'order', 'limit', 'gte']) chain[m] = () => chain;
      for (const m of ['insert', 'upsert', 'update', 'delete']) {
        chain[m] = (payload?: unknown) => { op = m; mocks.calls.push({ table, op, payload }); return chain; };
      }
      const settle = async () => reply(table, op);
      chain.maybeSingle = settle;
      chain.single = settle;
      chain.then = (ok: (r: Reply) => unknown, bad?: (e: unknown) => unknown) => settle().then(ok, bad);
      return chain;
    },
  };
}

vi.mock('next/navigation', () => ({
  redirect: (url: string) => { throw new Error(`REDIRECT ${url}`); },
  unstable_rethrow: (e: unknown) => { if (e instanceof Error && e.message.startsWith('REDIRECT')) throw e; },
}));
vi.mock('next/headers', () => ({
  headers: async () => new Headers({ host: 'localhost:3000' }),
  cookies: async () => ({ get: () => undefined }),
}));
vi.mock('@/lib/supabase/server', () => ({ createClient: async () => fakeClient('session') }));
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => fakeClient('admin') }));
vi.mock('@/lib/auth/two-factor', () => ({ issueChallenge: mocks.issueChallenge, readPendingChallenge: async () => null }));
vi.mock('@/lib/auth/actions', () => ({ completeSetup: vi.fn(), signOut: vi.fn() }));
vi.mock('@/lib/platform-settings', () => ({
  getPlatformSettings: async () => ({ defaultTrialDays: 14, defaultCommissionPct: 5 }),
  trialEndsAt: () => '2027-01-05T00:00:00.000Z',
}));
vi.mock('@/lib/email/send', () => ({
  sendGymEmail: mocks.sendGymEmail, sendPlatformEmail: vi.fn(async () => ({ ok: true })),
  memberAppUrl: () => 'https://iron.example', platformAppUrl: (p: string) => p,
}));
vi.mock('@/lib/rate-limit', () => ({ clientIp: async () => '203.0.113.9', rateLimit: async () => true }));

import { getProfile, requireAuth, requireMember, requirePlatformAdmin, requireStaff } from '@/lib/auth/dal';
import { authUnreachable } from '@/lib/auth/unreachable';
import { provisionOwner } from '@/lib/provision';
import { provisionMember } from '@/lib/gym-signup';
import { healJoin } from '@/lib/actions/join';
import { featuresFor, gymHasFeature } from '@/lib/entitlements';
import Launch from '@/app/launch/page';
import type { LaunchNotice } from '@/app/launch/finish-setup';

const DOWN: DbError = { code: '57014', message: 'canceling statement due to statement timeout' };
const UNAVAILABLE = 'We couldn’t load your account. Please try again.';
const writes = () => mocks.calls.map((c: Call) => `${c.table}:${c.op}`);
const launch = async () => (await Launch({ searchParams: Promise.resolve({}) })) as unknown as { props: { email: string; notice?: LaunchNotice; defaultGymName?: string } };

beforeEach(() => {
  mocks.session = {}; mocks.admin = {}; mocks.calls.length = 0;
  mocks.auth.user = { id: 'u1', email: 'ada@example.com', created_at: new Date().toISOString(), user_metadata: {} };
  mocks.auth.error = null; mocks.rpc = { data: true, error: null };
  mocks.issueChallenge.mockClear(); mocks.sendGymEmail.mockClear();
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

describe('Auth being down is not the same as being signed out', () => {
  it('tells the two apart by status', () => {
    for (const status of [0, 429, 500, 502, 503, 504, 522]) expect(authUnreachable({ status }), String(status)).toBe(true);
    expect(authUnreachable({ name: 'AuthUnknownError' })).toBe(true);
    for (const status of [400, 401, 403, 404]) expect(authUnreachable({ status }), String(status)).toBe(false);
    expect(authUnreachable(null)).toBe(false);
  });

  it('offers a retry instead of the sign-in form', async () => {
    mocks.auth.user = null;
    mocks.auth.error = { status: 503, message: 'upstream unavailable' };
    for (const gate of [requireAuth, requireMember, requireStaff, requirePlatformAdmin, getProfile, launch]) {
      await expect((gate as () => Promise<unknown>)(), gate.name).rejects.toThrow(UNAVAILABLE);
    }
  });

  it('still sends someone who is signed out to sign in', async () => {
    mocks.auth.user = null;
    mocks.auth.error = { status: 400, message: 'Auth session missing!' };
    for (const gate of [requireAuth, requireMember, requireStaff, launch]) {
      await expect((gate as () => Promise<unknown>)(), gate.name).rejects.toThrow('REDIRECT /login');
    }
  });
});

describe('a failed role read is not "no role"', () => {
  it('stops every gate, and logs what failed', async () => {
    mocks.session = { gym_member_links: { error: DOWN }, gym_staff_links: { error: DOWN }, platform_admins: { error: DOWN } };
    for (const gate of [requireMember, requireStaff, requirePlatformAdmin, launch]) {
      await expect((gate as () => Promise<unknown>)(), gate.name).rejects.toThrow(UNAVAILABLE);
    }
    expect(vi.mocked(console.error).mock.calls.flat().join(' ')).toContain('57014');
  });

  it('stops the staff gate when the gym itself cannot be read', async () => {
    mocks.session = { gym_staff_links: { data: [{ gym_id: 'g1', role: 'gym_owner' }] }, gyms: { error: DOWN } };
    await expect(requireStaff()).rejects.toThrow(UNAVAILABLE);
  });

  it('reads once more before giving up, so one blip costs nobody their page', async () => {
    const link = { gym_id: 'g1', gyms: { id: 'g1', name: 'Iron', slug: 'iron' } };
    mocks.session = { gym_member_links: [{ error: DOWN }, { data: link }] };
    await expect(requireMember()).resolves.toMatchObject({ gym: { name: 'Iron' } });
  });

  it('still routes someone who really has no role here', async () => {
    mocks.session = { gym_staff_links: { data: [] } };
    await expect(requireMember()).rejects.toThrow('REDIRECT /launch');
    await expect(requireStaff()).rejects.toThrow('REDIRECT /launch');
    await expect(requirePlatformAdmin()).rejects.toThrow(/REDIRECT .*denied=platform/);
  });

  it('does not mail a sign-in code because the second-factor check failed', async () => {
    mocks.session = { gym_staff_links: { data: [{ gym_id: 'g1', role: 'manager' }] }, gyms: { data: { id: 'g1' } } };
    mocks.rpc = { data: null, error: DOWN };
    await expect(requireStaff()).rejects.toThrow(UNAVAILABLE);
    expect(mocks.issueChallenge).not.toHaveBeenCalled();
    mocks.rpc = { data: false, error: null };
    // Nor from a page at all: it can't store the cookie that goes with the code, so
    // new owners were mailed one on every try and never got in. /verify sends it.
    await expect(requireStaff()).rejects.toThrow('REDIRECT /verify');
    expect(mocks.issueChallenge).not.toHaveBeenCalled();
  });

  it('does not hand the edit form an empty profile', async () => {
    mocks.session = { profiles: { error: DOWN } };
    await expect(getProfile()).rejects.toThrow(UNAVAILABLE);
    mocks.session = { profiles: { data: { id: 'u1', phone: '0803' } } };
    await expect(getProfile()).resolves.toMatchObject({ phone: '0803' });
  });
});

describe('/launch for a suspended account', () => {
  it('tells a suspended member who to ask, and does not lead with creating a gym', async () => {
    mocks.session = { gym_member_links: { data: [{ gym_id: 'g1', is_active: false, gyms: null }] } };
    mocks.admin = { gyms: { data: { name: 'Iron Republic' } } };
    const { notice, email } = (await launch()).props;
    expect(notice?.title).toBe('Your membership account is suspended');
    expect(notice?.body).toContain('Iron Republic');
    expect(notice?.body).toContain('front desk');
    expect(email).toBe('ada@example.com');
    expect(writes()).toEqual([]);
  });

  it('tells suspended staff to ask the owner or a manager', async () => {
    mocks.session = { gym_staff_links: { data: [{ role: 'front_desk', gym_id: 'g1', is_active: false }] } };
    const { notice } = (await launch()).props;
    expect(notice?.title).toBe('Your staff access is suspended');
    expect(notice?.body).toMatch(/^Your gym has suspended/);
    expect(notice?.body).toContain('owner or a manager');
  });

  it('ignores a suspended link when another one is active', async () => {
    mocks.session = { gym_member_links: { data: [{ gym_id: 'g1', is_active: false, gyms: null }, { gym_id: 'g2', is_active: true, gyms: { slug: 'two' } }] } };
    await expect(launch()).rejects.toThrow('REDIRECT /dashboard');
    mocks.session = { gym_staff_links: { data: [{ role: 'manager', gym_id: 'g1', is_active: false }, { role: 'instructor', gym_id: 'g2', is_active: true }] } };
    await expect(launch()).rejects.toThrow('REDIRECT /coach');
  });

  it('sends someone who signed up to join a gym back to its join page, not to naming one', async () => {
    mocks.auth.user!.user_metadata = { join_gym_slug: 'iron' };
    mocks.admin = { gyms: { data: null } }; // the gym can't be loaded, so the join can't be finished
    const { notice } = (await launch()).props;
    expect(notice?.href).toBe('/join/iron');
    expect(notice?.title).toContain('couldn’t add you');
  });

  it('keeps the one-field form for a brand-new owner', async () => {
    const { notice } = (await launch()).props;
    expect(notice).toBeUndefined();
  });
});

describe('provisionOwner', () => {
  const run = (gymName = 'Iron Republic') => provisionOwner({ userId: 'u1', email: 'ada@example.com', gymName });

  it('does not create a second gym when it cannot tell whether there is a first', async () => {
    mocks.admin = { gym_staff_links: { error: DOWN } };
    expect(await run()).toEqual({ ok: false, error: 'We couldn’t set up your gym. Please try again.' });
    expect(writes()).toEqual([]);
  });

  it('starts the gym with everything in Growth', async () => {
    mocks.admin = { 'gyms:insert': { data: { id: 'g9' } } };
    expect(await run()).toEqual({ ok: true });
    const gym = mocks.calls.find((c) => c.table === 'gyms')!.payload as { subscription_plan: string };
    expect(featuresFor('growth').filter((f) => !gymHasFeature(gym, f))).toEqual([]);
  });

  it('takes the gym back when its owner cannot be attached', async () => {
    mocks.admin = { 'gyms:insert': { data: { id: 'g9' } }, 'gym_staff_links:insert': { error: { code: '23503', message: 'fk' } } };
    expect((await run()).ok).toBe(false);
    expect(writes()).toEqual(['gyms:insert', 'profiles:upsert', 'gym_staff_links:insert', 'gyms:delete']);
    mocks.calls.length = 0;
    mocks.admin = { 'gyms:insert': { data: { id: 'g9' } }, 'profiles:upsert': { error: DOWN } };
    expect((await run()).ok).toBe(false);
    expect(writes()).toEqual(['gyms:insert', 'profiles:upsert', 'gyms:delete']);
  });

  it('tries the next address only when the first is taken', async () => {
    mocks.admin = { 'gyms:insert': [{ error: { code: '23505', message: 'duplicate key value' } }, { data: { id: 'g9' } }] };
    expect(await run()).toEqual({ ok: true });
    expect(mocks.calls.filter((c) => c.table === 'gyms').map((c) => (c.payload as { slug: string }).slug)).toEqual(['iron-republic', 'iron-republic-2']);
    mocks.calls.length = 0;
    mocks.admin = { 'gyms:insert': { error: DOWN } };
    const failed = await run();
    expect(failed.ok === false && failed.error).not.toMatch(/statement|timeout/);
    expect(writes()).toEqual(['gyms:insert']);
  });

  it('bounds the name, which can come from metadata the account holder edits', async () => {
    expect((await run('A'.repeat(81))).ok).toBe(false);
    expect((await run('   ')).ok).toBe(false);
    expect(writes()).toEqual([]);
  });
});

describe('provisionMember', () => {
  const run = () => provisionMember({ userId: 'u1', email: 'ada@example.com', gymId: 'g1', onboardingMethod: 'join_link' });

  it('does not report a suspended member as joined, or lift the suspension', async () => {
    mocks.admin = { gym_member_links: { data: { id: 'l1', is_active: false } } };
    const r = await run();
    expect(r.ok).toBe(false);
    expect(r.ok === false && r.error).toContain('suspended');
    expect(writes()).toEqual([]);
  });

  it('writes nothing when it cannot tell whether they are linked', async () => {
    mocks.admin = { gym_member_links: { error: DOWN } };
    expect(await run()).toEqual({ ok: false, error: 'We couldn’t add you to this gym. Please try again.' });
    expect(writes()).toEqual([]);
  });

  it('treats a double tap as joined', async () => {
    mocks.admin = { profiles: { data: { id: 'u1', phone: '0803' } }, 'gym_member_links:insert': { error: { code: '23505', message: 'duplicate key value' } } };
    expect(await run()).toEqual({ ok: true, created: false });
  });
});

describe('healJoin', () => {
  const gym = { id: 'g1', name: 'Iron', slug: 'iron', member_code: 'IRON' };

  it('sends the welcome when it is the step that links the member', async () => {
    mocks.auth.user!.user_metadata = { join_gym_slug: 'iron', full_name: 'Ada Obi' };
    mocks.admin = { gyms: { data: gym }, profiles: { data: { id: 'u1' } } };
    expect(await healJoin()).toBe(true);
    expect(mocks.sendGymEmail).toHaveBeenCalledTimes(1);
    expect(mocks.sendGymEmail.mock.calls[0]).toEqual([expect.objectContaining({ to: { email: 'ada@example.com', fullName: 'Ada Obi' } })]);
  });

  it('does not send it again when another request already linked them', async () => {
    mocks.auth.user!.user_metadata = { join_gym_slug: 'iron' };
    mocks.admin = { gyms: { data: gym }, profiles: { data: { id: 'u1' } }, 'gym_member_links:insert': { error: { code: '23505', message: 'duplicate' } } };
    expect(await healJoin()).toBe(true);
    expect(mocks.sendGymEmail).not.toHaveBeenCalled();
  });
});
