import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fakeAuth } from './fake-auth';
import { fakeDb } from './fake-supabase';

// Signing up with an address whose account was never confirmed. Supabase keeps
// the first attempt's password and details, so somebody who used your address
// before you did could sign in to your account once you had confirmed it.

const db = fakeDb();
// The database makes this row for every new account.
const auth = fakeAuth((account) => {
  const { full_name, phone } = account.user_metadata as { full_name?: string; phone?: string };
  (db.tables.profiles ??= []).push({ id: account.id, email: account.email, ...splitName(full_name), phone: phone ?? null });
});
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }));
vi.mock('next/navigation', () => ({
  redirect: (url: string) => { throw Object.assign(new Error('NEXT_REDIRECT'), { url }); },
  unstable_rethrow: (e: object) => { if ('url' in e) throw e; },
}));
vi.mock('next/headers', () => ({ headers: async () => new Headers({ host: 'gymflow.example' }), cookies: async () => ({ get: () => undefined }) }));
vi.mock('@/lib/rate-limit', () => ({ clientIp: async () => '203.0.113.9', rateLimit: async () => true }));
vi.mock('@/lib/supabase/server', () => ({ createClient: async () => ({ ...db.client, auth: auth.client }) }));
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => ({ ...db.client, auth: { admin: auth.admin } }) }));
vi.mock('@/lib/gym-signup', async (original) => ({ ...await original<typeof import('@/lib/gym-signup')>(), createApiAuthClient: () => ({ auth: auth.client }) }));

import { POST as appSignUp } from '@/app/api/app/signup/route';
import { GET as openLink } from '@/app/auth/confirm/route';
import { joinAsNew } from '@/lib/actions/join';
import { signUp, updatePassword } from '@/lib/auth/actions';
import { CANT_CREATE_ACCOUNT } from '@/lib/auth/auth-error';
import { splitName } from '@/lib/format';

const EMAIL = 'ada@example.com';
const MINE = 'My-password-1!', THEIRS = 'Their-password-2!';
const REFUSED = { ok: false, code: 'invalid_credentials' }, IN = { ok: true, code: undefined };

const form = (values: Record<string, string>) => {
  const f = new FormData();
  for (const [k, v] of Object.entries(values)) f.set(k, v);
  return f;
};
/** Where an action sent the browser, or what it answered instead. */
const after = async (run: Promise<unknown>) => run.then((answer) => answer, (e: { url?: string }) => { if (e.url) return e.url; throw e; });
const join = (values: Record<string, string> = {}) =>
  after(joinAsNew({ error: null }, form({ slug: 'iron-temple', full_name: 'Ada Obi', email: EMAIL, phone: '08031234567', password: MINE, ...values })));
const register = (values: Record<string, string> = {}) =>
  after(signUp({ error: null }, form({ gym: 'Iron Temple', email: EMAIL, password: MINE, confirm_password: values.password ?? MINE, ...values })));
/** Open the newest link in the mailbox. */
const confirm = async (next = '/launch') => {
  const url = Object.assign(new URL(`https://gymflow.example/auth/confirm?type=signup&token_hash=${auth.linkFor(EMAIL)}&next=${encodeURIComponent(next)}`));
  const response = await openLink({ nextUrl: url } as unknown as Parameters<typeof openLink>[0]);
  return response.headers.get('location')!.replace('https://gymflow.example', '');
};
const signsIn = async (password: string) => {
  const { error } = await auth.client.signInWithPassword({ email: EMAIL, password });
  await auth.client.signOut();
  return { ok: !error, code: (error as { code?: string } | null)?.code };
};
const profile = () => { const { first_name, last_name, phone } = db.tables.profiles[0]; return { name: [first_name, last_name].join(' ').trim(), phone }; };

beforeEach(() => {
  auth.reset(); db.reset();
  vi.spyOn(console, 'error').mockImplementation(() => {});
  db.tables.gyms = [{ id: 'gym', name: 'Iron Temple', slug: 'iron-temple', status: 'active', member_code: 'ABC123', legacy_full_access: true }];
  db.functions.auth_user_id_for_email = ({ p_email }) => auth.byEmail(String(p_email))?.id ?? null;
});

describe('somebody else signed up with your address first', () => {
  beforeEach(async () => { await join({ full_name: 'Not Ada', phone: '08039999999', password: THEIRS }); });

  it('leaves them no way in, and lets you choose the password from your own mailbox', async () => {
    expect(await join()).toBe('/login?check-email=1');
    expect(await signsIn(THEIRS)).toEqual(REFUSED);

    // Whoever opens the link has the mailbox. Nobody else has shown anything yet,
    // so neither password counts, and nor does either phone number.
    const step = await confirm('/launch?class=spin');
    expect(step).toBe('/reset-password?new=1&phone=1&next=%2Flaunch%3Fclass%3Dspin');
    expect(await after(updatePassword({ error: null }, form({ password: 'Chosen-now-3!', phone: '0803 123 4567', next: '/launch?class=spin' })))).toBe('/launch?class=spin');

    expect(await signsIn('Chosen-now-3!')).toEqual(IN);
    expect(await signsIn(THEIRS)).toEqual(REFUSED);
    expect(await signsIn(MINE)).toEqual(REFUSED);
    expect(profile()).toEqual({ name: 'Ada Obi', phone: '08031234567' });
    expect(auth.byEmail(EMAIL)).toMatchObject({ user_metadata: { full_name: 'Ada Obi', phone: '08031234567' }, app_metadata: {} });
  });

  // WhatsApp recognises a member by this number.
  it('forgets the phone numbers typed before anybody opened the link', async () => {
    await join();
    expect(profile().phone).toBeNull();
    expect(auth.byEmail(EMAIL)!.user_metadata).not.toHaveProperty('phone');
  });

  it('works the same in the app and when you register a gym', async () => {
    const answer = await appSignUp(new Request('https://gymflow.example/api/app/signup', { method: 'POST', body: JSON.stringify({ code: 'ABC123', email: EMAIL, password: MINE, full_name: 'Ada Obi', phone: '08031234567' }) }));
    expect(answer.status).toBe(200);
    expect(await signsIn(THEIRS)).toEqual(REFUSED);
    expect(profile()).toEqual({ name: 'Ada Obi', phone: null });

    await register();
    // An owner is never asked for a phone number, and the link to the gym that
    // was typed before is gone.
    expect(auth.byEmail(EMAIL)!.user_metadata).toEqual({ gym_name: 'Iron Temple' });
    expect(await confirm()).toBe('/reset-password?new=1&next=%2Flaunch');
  });

  it('makes no difference which of you came first', async () => {
    auth.reset(); db.tables.profiles = [];
    await join();
    await join({ full_name: 'Not Ada', phone: '08039999999', password: THEIRS });
    expect(await confirm()).toContain('/reset-password?new=1');
    expect(await signsIn(THEIRS)).toEqual(REFUSED);
  });
});

describe('you sign up again yourself', () => {
  beforeEach(async () => { await join({ full_name: 'Ada' }); });

  it('keeps your password, and takes the details you typed last', async () => {
    const before = auth.linkFor(EMAIL);
    expect(await join({ full_name: 'Ada Obi', phone: '08035555555' })).toBe('/login?check-email=1');
    expect(auth.linkFor(EMAIL)).not.toBe(before);
    expect(await confirm()).toBe('/launch');
    expect(await signsIn(MINE)).toEqual(IN);
    expect(profile()).toEqual({ name: 'Ada Obi', phone: '08035555555' });
  });

  it('forgets that a WhatsApp number had started it', async () => {
    auth.byEmail(EMAIL)!.app_metadata.whatsapp_signup = '2348031234567';
    await join();
    expect(auth.byEmail(EMAIL)!.app_metadata).toEqual({});
  });
});

describe('the front desk added you', () => {
  it('keeps the name and phone number they wrote down', async () => {
    const account = auth.add({ email: EMAIL });
    Object.assign(db.tables.profiles[0], splitName('Adaeze Obi'), { phone: '08030000000' });
    db.tables.gym_member_links = [{ id: 'link', gym_id: 'gym', user_id: account.id, onboarding_method: 'admin' }];
    await join({ full_name: 'Somebody', phone: '08039999999' });
    expect(profile()).toEqual({ name: 'Adaeze Obi', phone: '08030000000' });
    expect(await confirm()).toContain('/reset-password?new=1');
  });
});

describe('an account that is confirmed already', () => {
  it('isn’t touched, and the answer doesn’t give away that it exists', async () => {
    auth.add({ email: EMAIL, password: THEIRS, email_confirmed_at: '2026-01-01T00:00:00Z', user_metadata: { full_name: 'Ada Obi' } });
    const before = structuredClone(auth.accounts);
    expect(await join()).toBe('/login?check-email=1');
    expect(await register()).toBe('/login?check-email=1');
    expect(auth.accounts).toEqual(before);
    expect(auth.links).toEqual([]);
  });

  it('goes to sign-in after an ordinary password reset', async () => {
    auth.add({ email: EMAIL, password: THEIRS, email_confirmed_at: '2026-01-01T00:00:00Z' });
    auth.links.push({ to: EMAIL, token: 'reset' });
    expect(await confirm('/reset-password')).toBe('/reset-password');
    expect(await after(updatePassword({ error: null }, form({ password: MINE })))).toBe('/login?reset=1');
    expect(await signsIn(MINE)).toEqual(IN);
  });
});

// Going ahead would send a link that confirms whatever was on the account before.
describe('when it can’t tell whether the address was used before', () => {
  beforeEach(async () => { await join({ full_name: 'Not Ada', password: THEIRS }); });

  it.each([
    ['the account can’t be looked up', () => db.fail('auth_user_id_for_email', 'rpc')],
    ['the account can’t be read', () => auth.fail('getUserById')],
    ['the password can’t be checked', () => auth.fail('signInWithPassword')],
    ['who added them can’t be read', () => db.fail('gym_member_links', 'select')],
    ['the account can’t be changed', () => auth.fail('updateUserById')],
    ['the profile can’t be changed', () => db.fail('profiles', 'update')],
  ])('sends no link when %s', async (_what, breakIt) => {
    breakIt();
    expect(await join()).toEqual({ error: CANT_CREATE_ACCOUNT });
    expect(auth.links).toHaveLength(1);
  });
});
