import { beforeEach, describe, expect, it, vi } from 'vitest';

// Signing in and out, and the emails that go with it, when something is wrong.

type Refusal = { code?: string; message?: string; status?: number } | null;

const mocks = vi.hoisted(() => {
  const user = { id: 'user-1', email: 'ada@example.com' };
  /** One client: what Supabase answers, and what it was asked. */
  const client = () => ({
    refuse: {} as Record<string, unknown>,
    signOut: vi.fn(async (_options?: { scope?: string }) => ({ error: null })),
  });
  const page = client();
  const headless = client();
  const auth = (c: typeof page) => ({
    auth: {
      signInWithPassword: vi.fn(async () => ({ data: c.refuse.signIn ? {} : { user, session: { access_token: 't' } }, error: (c.refuse.signIn ?? null) as Refusal })),
      getUser: async () => (c.refuse.getUser ? { data: { user: null }, error: c.refuse.getUser as Refusal } : { data: { user }, error: null }),
      signOut: c.signOut,
      resetPasswordForEmail: vi.fn(async () => ({ error: (c.refuse.reset ?? null) as Refusal })),
      resend: vi.fn(async () => ({ error: (c.refuse.resend ?? null) as Refusal })),
      updateUser: async () => ({ data: { user }, error: (c.refuse.updateUser ?? null) as Refusal }),
    },
  });
  return {
    page, headless, pageClient: auth(page), headlessClient: auth(headless),
    host: 'www.gymflow.ng',
    limited: false,
    needsCode: false,
    challenge: vi.fn(async () => ({ ok: true })),
    reported: vi.fn(async () => {}),
    revoked: vi.fn(async () => {}),
    cookies: new Map<string, string>(),
    memberOf: null as string | null,
  };
});

vi.mock('next/navigation', () => ({
  redirect: (url: string) => { throw new Error(`REDIRECT ${url}`); },
  unstable_rethrow: (e: Error) => { if (e.message.startsWith('REDIRECT')) throw e; },
}));
vi.mock('next/headers', () => ({
  headers: async () => new Headers({ host: mocks.host }),
  cookies: async () => ({
    getAll: () => [...mocks.cookies].map(([name, value]) => ({ name, value })),
    get: (name: string) => (mocks.cookies.has(name) ? { name, value: mocks.cookies.get(name)! } : undefined),
    set: (name: string, value: string) => { mocks.cookies.set(name, value); },
    delete: (name: string) => { mocks.cookies.delete(name); },
  }),
}));
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }));
vi.mock('@/lib/rate-limit', () => ({ clientIp: async () => '203.0.113.9', rateLimit: async () => !mocks.limited }));
vi.mock('@/lib/server-error', () => ({ captureServerEvent: mocks.reported }));
vi.mock('@/lib/provision', () => ({ provisionOwner: vi.fn() }));
vi.mock('@/lib/auth/repeat-signup', () => ({ replaceEarlierSignup: vi.fn(), passwordChosen: async () => false }));
vi.mock('@/lib/auth/two-factor', () => ({
  twoFactorTargetByEmail: async (email: string) => (mocks.needsCode ? { required: true, userId: 'user-1', email } : null),
  twoFactorRequiredForUser: async () => mocks.needsCode,
  trustedDeviceForUser: async () => null,
  issueChallenge: mocks.challenge,
  revokeCurrentPrivilegedSession: mocks.revoked,
  clearPendingChallenge: async () => { mocks.cookies.delete('gf_2fa'); },
}));
vi.mock('@/lib/supabase/server', () => ({ createClient: async () => mocks.pageClient }));
vi.mock('@/lib/gym-signup', () => ({ createApiAuthClient: () => mocks.headlessClient }));
vi.mock('@/lib/supabase/admin', () => ({
  createAdminClient: () => ({
    from: (table: string) => {
      const row = table === 'gym_member_links' && mocks.memberOf ? { gym_id: 'gym-1' } : table === 'gyms' ? { slug: mocks.memberOf, name: 'Iron Republic' } : null;
      const query = { select: () => query, eq: () => query, order: () => query, limit: () => query, maybeSingle: async () => ({ data: row, error: null }) };
      return query;
    },
  }),
}));

import { requestPasswordReset, resendConfirmation, signIn, signOut, updatePassword, verifyPassword } from '@/lib/auth/actions';

const form = (entries: Record<string, string>) => {
  const data = new FormData();
  for (const [name, value] of Object.entries(entries)) data.set(name, value);
  return data;
};
const START = { error: null };
const details = { email: 'ada@example.com', password: 'Aa1!aaaa' };
const DOWN = { message: 'fetch failed', status: 0 };

vi.spyOn(console, 'error').mockImplementation(() => {});
beforeEach(() => {
  vi.clearAllMocks();
  Object.assign(mocks, { host: 'www.gymflow.ng', limited: false, needsCode: false, memberOf: null });
  mocks.page.refuse = {};
  mocks.headless.refuse = {};
  mocks.cookies.clear();
});

describe('signing in', () => {
  it('goes on to /launch', async () => {
    await expect(signIn(START, form(details))).rejects.toThrow('REDIRECT /launch');
  });

  it('says the same for a wrong password whether or not a code would follow', async () => {
    const wrong = { code: 'invalid_credentials', message: 'Invalid login credentials', status: 400 };
    mocks.page.refuse.signIn = wrong;
    const member = await signIn(START, form(details));
    mocks.needsCode = true;
    mocks.headless.refuse.signIn = wrong;
    expect(await signIn(START, form(details))).toEqual(member);
    expect(member.error).toMatch(/Wrong email or password/);
    expect(mocks.challenge).not.toHaveBeenCalled();
  });

  it('does not call it a wrong password when the service is down', async () => {
    mocks.page.refuse.signIn = DOWN;
    expect((await signIn(START, form(details))).error).toMatch(/couldn’t reach the sign-in service/);
  });

  it('offers to send the confirmation again', async () => {
    mocks.page.refuse.signIn = { code: 'email_not_confirmed', message: 'Email not confirmed', status: 400 };
    expect(await signIn(START, form(details))).toMatchObject({ code: 'unconfirmed' });
  });

  it('only undoes the sign-in it just made when staff still need a code', async () => {
    mocks.needsCode = true;
    await expect(signIn(START, form(details))).rejects.toThrow('REDIRECT /verify');
    expect(mocks.headless.signOut.mock.calls).toEqual([[{ scope: 'local' }]]);
    expect(mocks.page.signOut).not.toHaveBeenCalled();
  });

  it('leaves a member’s phone signed in when it sends them to their gym’s page', async () => {
    mocks.memberOf = 'iron-republic';
    expect(await signIn(START, form(details))).toMatchObject({ code: 'member_site', gymName: 'Iron Republic' });
    expect(mocks.page.signOut.mock.calls).toEqual([[{ scope: 'local' }]]);
  });

  it('refuses a huge password without asking Supabase to check it', async () => {
    expect((await signIn(START, form({ ...details, password: 'a'.repeat(1025) }))).error).toMatch(/Wrong email or password/);
    expect(mocks.pageClient.auth.signInWithPassword).not.toHaveBeenCalled();
  });

  it('stops after too many tries', async () => {
    mocks.limited = true;
    expect((await signIn(START, form(details))).error).toMatch(/Too many sign-in attempts/);
  });
});

describe('signing out', () => {
  beforeEach(() => {
    mocks.cookies.set('sb-kdbb-auth-token.0', 'a').set('sb-kdbb-auth-token.1', 'b').set('gf_2fa', 'c').set('gf_theme', 'dark');
  });

  it('is for this device only', async () => {
    await expect(signOut()).rejects.toThrow('REDIRECT /login');
    expect(mocks.page.signOut.mock.calls).toEqual([[{ scope: 'local' }]]);
    expect([...mocks.cookies.keys()]).toEqual(['gf_theme']);
  });

  it('still works on this device when Supabase can’t be reached', async () => {
    mocks.page.signOut.mockRejectedValueOnce(new Error('fetch failed'));
    await expect(signOut()).rejects.toThrow('REDIRECT /login');
    expect([...mocks.cookies.keys()]).toEqual(['gf_theme']);
  });

  it('still works when the second-factor session can’t be ended', async () => {
    mocks.revoked.mockRejectedValueOnce(new Error('fetch failed'));
    await expect(signOut()).rejects.toThrow('REDIRECT /login');
    expect([...mocks.cookies.keys()]).toEqual(['gf_theme']);
  });
});

describe.each([
  ['asking for a new password', requestPasswordReset, 'reset', 'password-reset'],
  ['asking for the confirmation email again', resendConfirmation, 'resend', 'confirmation'],
] as const)('%s', (_what, ask, method, source) => {
  const email = form({ email: 'ada@example.com' });

  it('answers the same when the last email went out a moment ago', async () => {
    // Supabase only says this about an address that has an account.
    mocks.page.refuse[method] = { code: 'over_email_send_rate_limit', message: 'For security purposes, you can only request this after 43 seconds.', status: 429 };
    expect(await ask(START, email)).toEqual({ error: null });
    expect(mocks.reported).not.toHaveBeenCalled();
  });

  it('answers the same when no more emails can go out, and tells the operators', async () => {
    mocks.page.refuse[method] = { code: 'over_email_send_rate_limit', message: 'email rate limit exceeded', status: 429 };
    expect(await ask(START, email)).toEqual({ error: null });
    expect(mocks.reported).toHaveBeenCalledWith('sign-in emails are being held back', expect.objectContaining({ source }));
  });

  it('says so when the email could not be sent, and tells the operators', async () => {
    mocks.page.refuse[method] = { code: 'unexpected_failure', message: 'Error sending recovery email', status: 500 };
    const { error } = await ask(START, email);
    expect(error).toBeTruthy();
    expect(error).not.toContain('Error sending');
    expect(mocks.reported).toHaveBeenCalledWith('a sign-in email could not be sent', expect.objectContaining({ source }));
  });

  it('checks the address first', async () => {
    for (const bad of ['', 'ada', 'ada@example', `${'a'.repeat(250)}@example.com`]) {
      expect((await ask(START, form({ email: bad }))).error, bad).toMatch(/email/);
    }
    expect(mocks.pageClient.auth.resetPasswordForEmail).not.toHaveBeenCalled();
    expect(mocks.pageClient.auth.resend).not.toHaveBeenCalled();
  });
});

describe('confirming it’s you before a sensitive change', () => {
  it('accepts the right password, and ends only the sign-in it made to check', async () => {
    expect(await verifyPassword('Aa1!aaaa')).toEqual({ error: null });
    expect(mocks.headless.signOut.mock.calls).toEqual([[{ scope: 'local' }]]);
    expect(mocks.page.signOut).not.toHaveBeenCalled();
  });

  it('tells a wrong password from one it could not check', async () => {
    mocks.headless.refuse.signIn = { code: 'invalid_credentials', status: 400 };
    expect((await verifyPassword('nope')).error).toBe('Wrong password.');
    mocks.headless.refuse.signIn = DOWN;
    expect((await verifyPassword('Aa1!aaaa')).error).toMatch(/couldn’t reach the sign-in service/);
  });

  it('tells an expired sign-in from one it could not check', async () => {
    mocks.page.refuse.getUser = { code: 'session_not_found', status: 403 };
    expect((await verifyPassword('Aa1!aaaa')).error).toMatch(/sign-in has expired/);
    mocks.page.refuse.getUser = DOWN;
    expect((await verifyPassword('Aa1!aaaa')).error).toMatch(/couldn’t load your account/);
  });
});

describe('choosing a new password', () => {
  const choose = () => updatePassword(START, form({ password: 'Aa1!aaaa' }));

  it('says the link has expired only when it has', async () => {
    mocks.page.refuse.updateUser = { code: 'session_not_found', message: 'Auth session missing!', status: 400 };
    expect((await choose()).error).toMatch(/link has expired/);
    mocks.page.refuse.updateUser = DOWN;
    expect((await choose()).error).toMatch(/couldn’t reach the sign-in service/);
  });

  it('explains a password Supabase won’t take', async () => {
    mocks.page.refuse.updateUser = { code: 'same_password', status: 422 };
    expect((await choose()).error).toMatch(/already your password/);
  });
});
