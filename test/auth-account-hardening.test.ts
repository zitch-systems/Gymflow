import { beforeEach, describe, expect, it, vi } from 'vitest';

// Audit 2026-12-11 follow-ups on the public auth surface:
//   • a password reset signs out every OTHER session (the current one stays);
//   • signup paths answer an already-registered email exactly like a new one,
//     so they can't be used to test which addresses have accounts.

const mocks = vi.hoisted(() => {
  const existing = { user: { id: 'obfuscated', identities: [] }, session: null };
  const created = { user: { id: 'new-user', identities: [{ id: 'identity' }] }, session: null };
  return {
    existing,
    created,
    signUpResult: { data: existing as unknown, error: null as { message: string } | null },
    updateUser: vi.fn(async () => ({ data: { user: { id: 'user' } }, error: null as { message: string; code?: string; status?: number } | null })),
    signOut: vi.fn(async () => ({ error: null as { message: string } | null })),
    provisionMember: vi.fn(async () => ({ ok: true, created: true })),
    gym: { id: 'gym', name: 'Iron', slug: 'iron', brand_color: null, logo_url: null, member_code: 'IRON', plan_tier: 'pro', status: 'active' },
  };
});

vi.mock('next/navigation', () => ({
  redirect: (url: string) => { throw new Error(`REDIRECT ${url}`); },
  unstable_rethrow: (e: Error) => { if (e.message.startsWith('REDIRECT')) throw e; },
}));
vi.mock('next/headers', () => ({ headers: async () => new Headers() }));
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }));
vi.mock('@/lib/rate-limit', () => ({ clientIp: async () => '203.0.113.9', rateLimit: async () => true }));
vi.mock('@/lib/auth/two-factor', () => ({}));
vi.mock('@/lib/provision', () => ({ provisionOwner: vi.fn() }));
vi.mock('@/lib/email/send', () => ({ sendGymEmail: vi.fn(), memberAppUrl: () => 'https://iron.example' }));
// Nobody signed up with this address before (test/repeat-signup.test.ts).
vi.mock('@/lib/auth/repeat-signup', () => ({
  replaceEarlierSignup: async (_email: string, _password: string, details: unknown) => details,
  passwordChosen: async () => false,
}));
vi.mock('@/lib/entitlements', () => ({ gymCanUse: () => true, memberLockedMessage: () => '' }));
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    auth: {
      signUp: async () => mocks.signUpResult,
      updateUser: mocks.updateUser,
      signOut: mocks.signOut,
    },
  }),
}));
vi.mock('@/lib/supabase/admin', () => ({
  createAdminClient: () => {
    const query = {
      from: () => query, select: () => query, eq: () => query, not: () => query,
      maybeSingle: async () => ({ data: mocks.gym, error: null }),
    };
    return query;
  },
}));
vi.mock('@/lib/gym-signup', () => ({
  createApiAuthClient: () => ({ auth: { signUp: async () => mocks.signUpResult } }),
  resolveGymByCode: async () => mocks.gym,
  provisionMember: mocks.provisionMember,
}));

import { signUp, updatePassword } from '@/lib/auth/actions';
import { joinAsNew } from '@/lib/actions/join';
import { POST as appSignup } from '@/app/api/app/signup/route';

const PASSWORD = 'Correct-Horse-Battery-9';

function form(fields: Record<string, string>): FormData {
  const data = new FormData();
  for (const [key, value] of Object.entries(fields)) data.set(key, value);
  return data;
}

beforeEach(() => {
  mocks.signUpResult = { data: mocks.existing, error: null };
  mocks.updateUser.mockClear();
  mocks.signOut.mockReset();
  mocks.signOut.mockImplementation(async () => ({ error: null }));
  mocks.provisionMember.mockClear();
});

describe('updatePassword', () => {
  it('signs out every other session, keeping this one, then sends the user to sign in', async () => {
    await expect(updatePassword({ error: null }, form({ password: PASSWORD }))).rejects.toThrow('REDIRECT /login?reset=1');
    expect(mocks.updateUser).toHaveBeenCalledWith({ password: PASSWORD });
    expect(mocks.signOut).toHaveBeenCalledTimes(1);
    expect(mocks.signOut).toHaveBeenCalledWith({ scope: 'others' });
  });

  it('does not report success when the other sessions could not be revoked', async () => {
    mocks.signOut.mockImplementation(async () => ({ error: { message: 'network' } }));
    const result = await updatePassword({ error: null }, form({ password: PASSWORD }));
    expect(result.error).toMatch(/could not sign out your other devices/);
  });

  it('revokes nothing when the password change itself fails', async () => {
    mocks.updateUser.mockImplementationOnce(async () => ({ data: { user: { id: 'user' } }, error: { message: 'Password is known to be weak', code: 'weak_password', status: 422 } }));
    expect(await updatePassword({ error: null }, form({ password: PASSWORD })))
      .toEqual({ error: 'That password is too easy to guess. Please choose a different one.' });
    expect(mocks.signOut).not.toHaveBeenCalled();
  });
});

describe('signup does not reveal whether an email is registered', () => {
  const ownerForm = () => form({ email: 'owner@example.com', password: PASSWORD, confirm_password: PASSWORD, gym: 'Iron' });
  const joinForm = () => form({ slug: 'iron', full_name: 'Ada Obi', email: 'ada@example.com', password: PASSWORD, phone: '08012345678' });

  it('owner signup: existing and new emails both land on "check your email"', async () => {
    await expect(signUp({ error: null }, ownerForm())).rejects.toThrow('REDIRECT /login?check-email=1');
    mocks.signUpResult = { data: mocks.created, error: null };
    await expect(signUp({ error: null }, ownerForm())).rejects.toThrow('REDIRECT /login?check-email=1');
  });

  it('member join: existing and new emails both land on "check your email"', async () => {
    await expect(joinAsNew({ error: null }, joinForm())).rejects.toThrow('REDIRECT /login?check-email=1');
    mocks.signUpResult = { data: mocks.created, error: null };
    await expect(joinAsNew({ error: null }, joinForm())).rejects.toThrow('REDIRECT /login?check-email=1');
  });

  it('app signup: an existing email gets the same 200 confirmation body and provisions nothing', async () => {
    const request = () => new Request('https://app.example/api/app/signup', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ code: 'IRON', email: 'ada@example.com', password: PASSWORD, full_name: 'Ada Obi' }),
    });

    const existing = await appSignup(request());
    expect(mocks.provisionMember).not.toHaveBeenCalled();

    mocks.signUpResult = { data: mocks.created, error: null };
    const fresh = await appSignup(request());
    expect(mocks.provisionMember).toHaveBeenCalledTimes(1);

    expect(existing.status).toBe(200);
    expect(fresh.status).toBe(200);
    const [a, b] = [await existing.json(), await fresh.json()];
    expect(Object.keys(a).sort()).toEqual(Object.keys(b).sort());
    expect({ ...a, user: { ...a.user, id: 'x' } }).toEqual({ ...b, user: { ...b.user, id: 'x' } });
    expect(a).toMatchObject({ session: null, needs_email_confirmation: true });
  });
});

describe('app signup input limits match the web join form', () => {
  const send = (fields: Record<string, string>) => appSignup(new Request('https://app.example/api/app/signup', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ code: 'IRON', email: 'ada@example.com', password: PASSWORD, full_name: 'Ada Obi', ...fields }),
  }));

  it.each([
    [{ full_name: 'A'.repeat(121) }, /too long/],
    [{ email: `${'a'.repeat(250)}@x.co` }, /valid email/],
    [{ phone: '12345' }, /valid Nigerian phone/],
  ])('refuses %j before any account is created', async (fields, message) => {
    const response = await send(fields);
    expect(response.status).toBe(400);
    expect((await response.json()).error).toMatch(message);
    expect(mocks.provisionMember).not.toHaveBeenCalled();
  });

  it('still allows a blank phone, and stores a typed one normalised', async () => {
    mocks.signUpResult = { data: mocks.created, error: null };
    expect((await send({ phone: '' })).status).toBe(200);
    expect(mocks.provisionMember).toHaveBeenLastCalledWith(expect.objectContaining({ phone: null }));
    expect((await send({ phone: '+234 803 555 1212' })).status).toBe(200);
    expect(mocks.provisionMember).toHaveBeenLastCalledWith(expect.objectContaining({ phone: '08035551212' }));
  });
});
