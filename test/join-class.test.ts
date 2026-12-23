import { beforeEach, describe, expect, it, vi } from 'vitest';

// "Book" on a gym landing page's timetable links to /join/<slug>?class=<id>.
// The id used to be dropped at the join page, so every Book button ended on
// the generic dashboard. It now rides through signup, email confirmation and
// /launch, and only ever becomes a /classes/<uuid> path.

const CLASS_ID = '6f1c2a4e-8b3d-4e5f-9a1b-2c3d4e5f6a7b';

const mocks = vi.hoisted(() => ({
  signUp: vi.fn(),
  signUpResult: { data: {} as unknown, error: null as { message: string } | null },
  gym: { id: 'gym', name: 'Iron', slug: 'iron', brand_color: null, logo_url: null, member_code: 'IRON', plan_tier: 'pro', status: 'active' },
}));

vi.mock('next/navigation', () => ({
  redirect: (url: string) => { throw new Error(`REDIRECT ${url}`); },
  unstable_rethrow: (e: Error) => { if (e.message.startsWith('REDIRECT')) throw e; },
}));
vi.mock('next/headers', () => ({ headers: async () => new Headers() }));
vi.mock('@/lib/rate-limit', () => ({ clientIp: async () => '203.0.113.9', rateLimit: async () => true }));
vi.mock('@/lib/email/send', () => ({ sendGymEmail: vi.fn(), memberAppUrl: () => 'https://iron.example' }));
// A new address: nothing to replace (test/repeat-signup.test.ts).
vi.mock('@/lib/auth/repeat-signup', () => ({ replaceEarlierSignup: async (_email: string, _password: string, details: unknown) => details }));
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    auth: {
      signUp: async (args: unknown) => { mocks.signUp(args); return mocks.signUpResult; },
    },
  }),
}));
// Every lookup finds a row: the gym for gymBySlug, and an existing member link
// for provisionMember (so it reports "already linked" and writes nothing).
vi.mock('@/lib/supabase/admin', () => ({
  createAdminClient: () => {
    const query = {
      from: () => query, select: () => query, eq: () => query, not: () => query, limit: () => query,
      maybeSingle: async () => ({ data: mocks.gym, error: null }),
    };
    return query;
  },
}));

import { classIntent, classQuery, launchWithClass, memberLanding } from '@/lib/join-class';
import { joinAsNew } from '@/lib/actions/join';

function joinForm(extra: Record<string, string> = {}): FormData {
  const data = new FormData();
  const fields = { slug: 'iron', full_name: 'Ada Obi', email: 'ada@example.com', password: 'Correct-Horse-Battery-9', phone: '08012345678', ...extra };
  for (const [k, v] of Object.entries(fields)) data.set(k, v);
  return data;
}

function redirectTo(): string {
  const opts = (mocks.signUp.mock.calls.at(-1)?.[0] as { options: { emailRedirectTo: string } }).options;
  return opts.emailRedirectTo;
}

beforeEach(() => {
  mocks.signUp.mockClear();
  mocks.signUpResult = { data: { user: { id: 'u1', identities: [{ id: 'i' }] }, session: null }, error: null };
});

describe('join-class helpers', () => {
  it('accepts only a well-formed uuid', () => {
    expect(classIntent(CLASS_ID)).toBe(CLASS_ID);
    expect(classIntent(` ${CLASS_ID.toUpperCase()} `)).toBe(CLASS_ID);
    for (const bad of [null, undefined, '', 'abc', `${CLASS_ID}/../admin`, '//evil.example', ['x'], 42]) {
      expect(classIntent(bad)).toBeNull();
    }
  });

  it('builds same-origin paths only', () => {
    expect(memberLanding(CLASS_ID)).toBe(`/classes/${CLASS_ID}`);
    expect(memberLanding(null)).toBe('/dashboard');
    expect(launchWithClass(CLASS_ID)).toBe(`/launch?class=${CLASS_ID}`);
    expect(launchWithClass(null)).toBe('/launch');
    expect(classQuery(null)).toBe('');
  });
});

describe('joinAsNew carries the chosen class', () => {
  it('through email confirmation, into /launch', async () => {
    await expect(joinAsNew({ error: null }, joinForm({ class_id: CLASS_ID }))).rejects.toThrow('REDIRECT /login?check-email=1');
    const url = new URL(redirectTo(), 'https://iron.example');
    expect(url.pathname).toBe('/auth/confirm');
    expect(url.searchParams.get('next')).toBe(`/launch?class=${CLASS_ID}`);
  });

  it('drops a malformed class id rather than forwarding it', async () => {
    await expect(joinAsNew({ error: null }, joinForm({ class_id: 'https://evil.example' }))).rejects.toThrow('REDIRECT /login?check-email=1');
    expect(new URL(redirectTo(), 'https://iron.example').searchParams.get('next')).toBe('/launch');
  });

  it('straight to the class when signup returns a session', async () => {
    mocks.signUpResult = { data: { user: { id: 'u1', identities: [{ id: 'i' }] }, session: { access_token: 't' } }, error: null };
    await expect(joinAsNew({ error: null }, joinForm({ class_id: CLASS_ID }))).rejects.toThrow(`REDIRECT /classes/${CLASS_ID}`);
    await expect(joinAsNew({ error: null }, joinForm())).rejects.toThrow('REDIRECT /dashboard');
  });
});

describe('joinAsNew bounds public input', () => {
  it('refuses an over-long name before any account is created', async () => {
    const r = await joinAsNew({ error: null }, joinForm({ full_name: 'A'.repeat(121) }));
    expect(r.error).toMatch(/too long/);
    expect(mocks.signUp).not.toHaveBeenCalled();
  });
});
