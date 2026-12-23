import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fakeAuth } from './fake-auth';
import { fakeDb } from './fake-supabase';

// A WhatsApp sign-up whose form was closed before the code was entered. The
// account exists by then, so signing up again said "sign in instead" and signing
// in said "confirm your email first", and nowhere could the code be entered.

const db = fakeDb();
const auth = fakeAuth((account) => { (db.tables.profiles ??= []).push({ id: account.id, email: account.email, phone: null }); });
const m = vi.hoisted(() => ({ mail: [] as { template: string; subject: string }[], full: new Set<string>() }));
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => ({ ...db.client, auth: { admin: auth.admin } }) }));
vi.mock('@/lib/gym-signup', async (original) => ({ ...await original<typeof import('@/lib/gym-signup')>(), createApiAuthClient: () => ({ auth: auth.client }) }));
vi.mock('@/lib/rate-limit', () => ({ rateLimit: async (key: string) => !m.full.has(key) }));
vi.mock('@/lib/email/send', () => ({ sendGymEmail: async (mail: { template: string; subject: string }) => { m.mail.push(mail); return { ok: true }; } }));

import { beginSignup, FLOW_RESPONSE_FLOOR_MS, issueEmailOtp, signinWithPassword, verifyEmailOtp } from '@/lib/whatsapp/auth';

const EMAIL = 'ada@example.com', PASSWORD = 'My-password-1', ADA = '2348031234567', STRANGER = '2348039999999';
Object.assign(FLOW_RESPONSE_FLOOR_MS, { signup: 0, resend: 0, verify: 0 });

const signUp = (waId = ADA, more: Partial<Parameters<typeof beginSignup>[0]> = {}) =>
  beginSignup({ gymCode: 'IRON1', fullName: 'Ada Obi', email: EMAIL, password: PASSWORD, confirmPassword: more.password ?? PASSWORD, waId, ...more });
const signIn = (waId = ADA, password = PASSWORD) => signinWithPassword({ email: EMAIL, password, waId });
const enter = (code: string, waId = ADA) => verifyEmailOtp({ email: EMAIL, code, waId });
/** What was emailed: the code, or which other message. */
const mailed = () => m.mail.map(({ template, subject }) => /^(\d{6}) /.exec(subject)?.[1] ?? template);
const newestCode = () => mailed().at(-1)!;
const isMember = () => (db.tables.gym_member_links ?? []).some((l) => l.user_id === auth.byEmail(EMAIL)!.id && l.is_active);

beforeEach(() => {
  auth.reset(); db.reset(); m.mail.length = 0; m.full.clear();
  vi.spyOn(console, 'error').mockImplementation(() => {});
  db.tables.gyms = [{ id: 'gym', name: 'Iron Temple', slug: 'iron-temple', status: 'active', member_code: 'IRON1', legacy_full_access: true }];
  db.functions.auth_user_id_for_email = ({ p_email }) => auth.byEmail(String(p_email))?.id ?? null;
  // Tested against the real database in whatsapp-otp-atomic.test.ts.
  db.functions.consume_whatsapp_email_otp = ({ p_email, p_wa_id, p_code_hash }) => {
    const otp = db.tables.whatsapp_email_otps.find((o) => o.email === p_email && o.wa_id === p_wa_id && !o.consumed_at);
    if (!otp) return [{ status: 'missing' }];
    if (otp.code_hash !== p_code_hash) return [{ status: 'mismatch', attempts_remaining: 4 }];
    otp.consumed_at = new Date().toISOString();
    return [{ status: 'matched', user_id: otp.user_id, gym_id: otp.gym_id }];
  };
});

describe('a sign-up that was left before its code', () => {
  beforeEach(async () => { await signUp(ADA, { fullName: 'Ada', password: 'First-password-1' }); });

  it('starts over from the same number, with what was typed now', async () => {
    const first = newestCode();
    const again = await signUp();
    expect(again).toMatchObject({ ok: true, userId: auth.byEmail(EMAIL)!.id, decoy: null });
    expect(auth.accounts).toHaveLength(1);
    expect(isMember()).toBe(false);

    expect(await enter(first)).toMatchObject({ ok: false });
    expect(await enter(newestCode())).toMatchObject({ ok: true, fullName: 'Ada Obi' });
    expect(isMember()).toBe(true);
    expect(auth.byEmail(EMAIL)).toMatchObject({ password: PASSWORD, app_metadata: {}, email_confirmed_at: expect.any(String) });
  });

  it('goes on from the code when they come back to sign in', async () => {
    expect(await signIn(ADA, 'First-password-1')).toMatchObject({ ok: false, unfinished: { gym: { id: 'gym' }, fullName: 'Ada' } });
    expect(mailed()).toHaveLength(2);
    expect(await enter(newestCode())).toMatchObject({ ok: true });
    expect(await signIn(ADA, 'First-password-1')).toMatchObject({ ok: true, gym: { id: 'gym' } });
  });

  it('needs the right password for that', async () => {
    expect(await signIn(ADA, 'Something-else-1')).toEqual({ ok: false, error: 'Wrong email or password.' });
    expect(mailed()).toHaveLength(1);
  });

  // The address may not be theirs, so another number learns nothing and changes
  // nothing.
  it('stays shut to any other number', async () => {
    const before = structuredClone(auth.accounts);
    expect(await signUp(STRANGER)).toMatchObject({ ok: true, userId: null, decoy: { attempts: 0 } });
    expect(await signIn(STRANGER, 'First-password-1')).toMatchObject({ ok: false, error: expect.stringContaining('confirm your email first') });
    expect(auth.accounts).toEqual(before);
    expect(mailed()).toEqual([expect.stringMatching(/^\d{6}$/), 'whatsapp_signup_existing']);
  });

  it('can’t be used to get code after code', async () => {
    m.full.add(`wa-resend:wa:${ADA}`);
    expect(await signIn(ADA, 'First-password-1')).toEqual({ ok: false, error: 'Too many codes requested. Please wait an hour and try again.' });
    expect(mailed()).toHaveLength(1);
  });

  it.each([
    ['the account can’t be looked up', () => db.fail('auth_user_id_for_email', 'rpc')],
    ['the account can’t be read', () => auth.fail('getUserById')],
  ])('gives the answer any registered address gets when %s', async (_what, breakIt) => {
    breakIt();
    expect(await signUp()).toMatchObject({ ok: true, userId: null, decoy: { attempts: 0 } });
    expect(auth.byEmail(EMAIL)!.password).toBe('First-password-1');
  });
});

describe('an account that is confirmed already', () => {
  it('isn’t started over, even from the number that made it', async () => {
    await signUp();
    await enter(newestCode());
    expect(await signUp(ADA, { password: 'Another-password-2' })).toMatchObject({ ok: true, userId: null, decoy: { attempts: 0 } });
    expect(auth.byEmail(EMAIL)!.password).toBe(PASSWORD);
    expect(newestCode()).toBe('whatsapp_signup_existing');
  });
});

describe('when the last step fails after a right code', () => {
  it.each([
    ['the gym can’t be read', () => db.fail('gyms', 'select')],
    ['the email can’t be confirmed', () => auth.fail('updateUserById')],
    ['they can’t be added to the gym', () => db.fail('gym_member_links')],
  ])('says to ask for a new code when %s, and that code works', async (_what, breakIt) => {
    const started = await signUp();
    if (!started.ok) throw new Error(started.error);
    breakIt();
    expect(await enter(newestCode())).toEqual({ ok: false, error: 'We couldn’t finish setting up your account just now. Tap “Send a new code” to try again.' });

    db.heal(); auth.heal();
    await issueEmailOtp(db.client as unknown as Parameters<typeof issueEmailOtp>[0], { email: EMAIL, userId: started.userId, gym: started.gym, waId: ADA });
    expect(await enter(newestCode())).toMatchObject({ ok: true });
    expect(isMember()).toBe(true);
  });
});
