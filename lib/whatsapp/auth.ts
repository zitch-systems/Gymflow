import 'server-only';
import type { SupabaseClient } from '@supabase/supabase-js';
import { createAdminClient } from '@/lib/supabase/admin';
import { createApiAuthClient, provisionMember } from '@/lib/gym-signup';
import { unconfirmedAccount } from '@/lib/auth/repeat-signup';
import { splitName } from '@/lib/format';
import { loadExtra, saveExtra } from '@/lib/load';
import { redactOperationalText } from '@/lib/operational-core';
import { ROOT_DOMAIN } from '@/lib/tenant';
import { sendGymEmail } from '@/lib/email/send';
import { whatsappSignupCode, whatsappSignupExistingAccount } from '@/lib/email/templates/whatsapp';
import { hashCode, numericCode } from '@/lib/crypto/secret-box';
import { gymById, gymByMemberCode, type WhatsAppGym } from '@/lib/whatsapp/settings';
import { activeGymIds } from '@/lib/whatsapp/contacts';
import { waIdToLocal } from '@/lib/whatsapp/phone';
import { rateLimit } from '@/lib/rate-limit';
import { authErrorCode, friendlyAuthError } from '@/lib/auth/auth-error';
import { PASSWORD_MAX_BYTES, passwordTooLong } from '@/lib/auth/password';
import type { Database } from '@/lib/database.types';
import { lockedOut, reportProblem } from '@/lib/user-problem';

type Admin = SupabaseClient<Database>;

// The bridge between a WhatsApp Flow submission and a GymFlow account.
//
// THE ONE IMPORTANT PROPERTY: a WhatsApp sign-up produces an ORDINARY Supabase
// auth user with an ordinary password hash. There is no WhatsApp-specific
// credential anywhere. That is what makes "the same password works in the
// mobile app" true by construction rather than by a synchronisation job that
// could drift — /api/app/signin calls signInWithPassword against the same user
// record this file creates.
//
// EMAIL VERIFICATION IS REAL HERE. The account is created with
// email_confirm: false and only flipped to confirmed once the six-digit code
// comes back. That is deliberately stricter than /api/app/signup, which
// auto-confirms so signup never depends on mail delivery; here the member is
// mid-conversation and can be walked through it, so there is no reason to skip
// proving they own the address.

const OTP_TTL_MIN = 15;
const OTP_MAX_ATTEMPTS = 5;
const MIN_PASSWORD = 8;
const EMAIL_RE = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;

export type AuthOutcome =
  | { ok: true; userId: string; gym: WhatsAppGym; needsVerification: boolean; fullName: string | null }
  | { ok: false; error: string };

/** Sign-in can succeed without settling on a gym: an account at several gyms
 *  that named none of them is asked which one in the conversation instead.
 *
 *  `unfinished`: the password is right, and the account is a sign-up from this
 *  number that never got its code entered. A new code is on its way to it. */
export type SigninOutcome =
  | { ok: true; userId: string; gym: WhatsAppGym | null; needsVerification: false; fullName: string | null }
  | { ok: false; error: string; unfinished?: undefined }
  | { ok: false; unfinished: { userId: string; gym: WhatsAppGym; fullName: string | null } };

// ── Account-existence privacy ───────────────────────────────────────────────
//
// The sign-up form must not be a way to test whether an address has an
// account. So an address that is already registered gets exactly what a new
// one gets — the same "we sent you a code" screen, the same answers on the code
// screen, in about the same time — and the difference is told only to the
// mailbox: a new address gets a code, a registered one gets a "you already
// have an account, sign in instead" email with no code in it.
//
// The code screen for a registered address runs on a DECOY challenge kept in
// the server-side Flow session (lib/whatsapp/flow-session.ts), not in
// whatsapp_email_otps: that table allows one live challenge per address, so a
// decoy row there would let a stranger cancel someone's genuine pending code.
// The decoy counts attempts, expires and locks exactly like
// consume_whatsapp_email_otp, and can never succeed.
//
// One registered address does get a code: an account this same number started
// and never confirmed (unfinishedSignup). Whoever holds the number knows about
// that one already.
//
// Timing: the two branches do different work (creating a user hashes a
// password and writes rows; a registered address fails fast), so every
// response on these paths is held to a fixed floor. The floors sit well above
// the normal cost of either branch and well below Meta's 10-second limit on a
// Flow data exchange. Mutable only so tests can shorten them.
export const FLOW_RESPONSE_FLOOR_MS = { signup: 2500, resend: 1500, verify: 600 };

/** Run `work`, and don't settle before `ms` has passed — success or failure. */
export async function atLeast<T>(ms: number, work: () => Promise<T>): Promise<T> {
  const started = Date.now();
  try {
    return await work();
  } finally {
    const left = ms - (Date.now() - started);
    if (left > 0) await new Promise((r) => setTimeout(r, left));
  }
}

export type DecoyChallenge = { attempts: number; expires_at: string; consumed: boolean };

function freshDecoy(): DecoyChallenge {
  return { attempts: 0, expires_at: new Date(Date.now() + OTP_TTL_MIN * 60_000).toISOString(), consumed: false };
}

// One copy of every code-screen message, shared by the real and decoy paths so
// they cannot drift apart.
const ON_WHATSAPP = { who: 'a visitor', page: 'WhatsApp' } as const;

const MSG = {
  badFormat: 'Enter the 6-digit code from your email.',
  expired: 'That code has expired. Tap “Send a new code”.',
  locked: 'Too many wrong codes. Tap “Send a new code” to start again.',
  mismatch: (left: number) => `That code isn’t right. ${left} attempt${left === 1 ? '' : 's'} left.`,
  sendFailed: 'We couldn’t send the confirmation email. Please check the address, or ask your gym to add you.',
  tooManyCodes: 'Too many codes requested. Please wait an hour and try again.',
  cantCreate: 'We couldn’t create your account just now. Please try again shortly.',
  // The code is used up by the time this can happen, so "try again" needs a new one.
  cantFinish: 'We couldn’t finish setting up your account just now. Tap “Send a new code” to try again.',
};

/**
 * Kept on an account until its email is confirmed: the number its sign-up was
 * started from, and the gym. Only the service role can write app_metadata.
 */
type StartedOnWhatsApp = { wa_id: string; gym_id: string };
const startedOnWhatsApp = (waId: string, gym: WhatsAppGym) => ({ whatsapp_signup: { wa_id: waId, gym_id: gym.id } satisfies StartedOnWhatsApp });

/**
 * A sign-up started from this number that never got as far as its code: the form
 * was closed, or the email didn't go out. The account exists, so its address
 * counts as taken, and nobody can sign in to it before the code is entered. That
 * used to be the end of it: signing up again said to sign in, and signing in said
 * to confirm the email first, with nowhere to do so.
 *
 * Only the number that started it may carry on, and only while the address is
 * unconfirmed. Null as well when it can't be found out: then the address gets the
 * answer every registered address gets.
 */
async function unfinishedSignup(
  admin: Admin, email: string, waId: string,
): Promise<{ userId: string; gymId: string; fullName: string | null } | null> {
  try {
    const user = await unconfirmedAccount(admin, email);
    const started = user?.app_metadata?.whatsapp_signup as Partial<StartedOnWhatsApp> | null | undefined;
    if (!user || started?.wa_id !== waId || !started.gym_id) return null;
    return { userId: user.id, gymId: started.gym_id, fullName: (user.user_metadata?.full_name as string | undefined) ?? null };
  } catch (e) {
    console.error('[whatsapp/auth] unfinished sign-up could not be looked up:', redactOperationalText((e as Error).message, 300));
    return null;
  }
}

/**
 * Every resend mints a fresh code with a fresh attempt allowance, so an unlimited
 * resend is an unlimited number of guesses at the code (and an email cannon aimed
 * at whoever owns the address). Same ceiling as sign-up itself.
 */
export async function mayResendCode(params: { waId: string; email: string }): Promise<{ ok: true } | { ok: false; error: string }> {
  const [numberOk, emailOk] = await Promise.all([
    rateLimit(`wa-resend:wa:${params.waId}`, 5, 3600),
    rateLimit(`wa-resend:email:${params.email.toLowerCase()}`, 5, 3600),
  ]);
  if (numberOk && emailOk) return { ok: true };
  return { ok: false, error: lockedOut('signing up', 'They asked for too many codes. It clears within an hour.', MSG.tooManyCodes, ON_WHATSAPP) };
}

export type SignupOutcome =
  | {
      ok: true;
      gym: WhatsAppGym;
      fullName: string;
      /** The new, unconfirmed account. Null when the address was already registered. */
      userId: string | null;
      /** Set (and only set) when the address was already registered. */
      decoy: DecoyChallenge | null;
    }
  | { ok: false; error: string };

/**
 * Step 1 of sign-up: validate, create the (unconfirmed) auth user, email a code.
 * An address that is already registered gets a decoy instead — same answer
 * here, a "sign in instead" email to the mailbox (see above). A sign-up this
 * number started and didn't finish starts over with what was typed now.
 *
 * Nothing is written to gym_member_links yet. An account that never confirms
 * its email must not appear in a gym's member list, and reversing that later is
 * far messier than simply not doing it until the code comes back.
 */
export async function beginSignup(params: {
  gymCode: string;
  fullName: string;
  email: string;
  password: string;
  confirmPassword: string;
  waId: string;
}): Promise<SignupOutcome> {
  const email = params.email.trim().toLowerCase();
  const fullName = params.fullName.trim();

  // Everything up to the gym lookup depends only on what was typed, never on
  // whether an account exists, so it may answer straight away.
  if (!EMAIL_RE.test(email)) return { ok: false, error: 'That email address doesn’t look right. Please check it.' };
  if (!fullName) return { ok: false, error: 'Please enter your full name.' };
  if (params.password.length < MIN_PASSWORD) {
    return { ok: false, error: `Your password needs at least ${MIN_PASSWORD} characters.` };
  }
  if (passwordTooLong(params.password)) {
    return { ok: false, error: `Your password can have at most ${PASSWORD_MAX_BYTES} characters.` };
  }
  // The whole reason the Flow asks twice. Compared here rather than in the Flow
  // JSON because client-side validation is a convenience, not a guarantee.
  if (params.password !== params.confirmPassword) {
    return { ok: false, error: 'The two passwords don’t match. Please type them again.' };
  }

  // Per-number and per-address throttles. Account creation sends mail and is
  // the one path here that a stranger can reach without any credential. They
  // count registered and new addresses alike.
  const [numberOk, emailOk] = await Promise.all([
    rateLimit(`wa-signup:wa:${params.waId}`, 5, 3600),
    rateLimit(`wa-signup:email:${email}`, 5, 3600),
  ]);
  if (!numberOk || !emailOk) {
    return { ok: false, error: lockedOut('signing up', 'They tried to sign up too many times. It clears within an hour.',
      'Too many attempts. Please wait an hour and try again.', ON_WHATSAPP) };
  }

  const admin = createAdminClient();
  const gym = await gymByMemberCode(admin, params.gymCode);
  if (!gym) return { ok: false, error: 'We couldn’t find a gym with that code. Please check it with your gym.' };

  // From here on the work differs between a new and a registered address.
  return atLeast(FLOW_RESPONSE_FLOOR_MS.signup, () => createOrDecoy(admin, { ...params, email, fullName, gym }));
}

async function createOrDecoy(
  admin: Admin,
  params: { email: string; fullName: string; password: string; waId: string; gym: WhatsAppGym },
): Promise<SignupOutcome> {
  const { email, fullName, gym } = params;
  const { data: created, error } = await admin.auth.admin.createUser({
    email,
    password: params.password,
    // Held back until the code is verified — this is the verification.
    email_confirm: false,
    user_metadata: { full_name: fullName, signup_source: 'whatsapp' },
    app_metadata: startedOnWhatsApp(params.waId, gym),
  });

  let userId = created?.user?.id ?? null;
  if (error) {
    // Supabase reports an existing address as a 422. Answer exactly as for a
    // new address and tell only the mailbox (see "Account-existence privacy").
    const msg = error.message.toLowerCase();
    const refusal = authErrorCode(error);
    const registered = refusal === 'email_exists' || refusal === 'user_already_exists'
      || msg.includes('already') || msg.includes('registered') || msg.includes('exists');
    if (!registered) return { ok: false, error: friendlyAuthError(error, MSG.cantCreate) };

    const unfinished = await unfinishedSignup(admin, email, params.waId);
    if (!unfinished) {
      const sent = await sendExistingAccountNotice({ email, gym, fullName });
      if (!sent.ok) return { ok: false, error: sent.error };
      return { ok: true, gym, fullName, userId: null, decoy: freshDecoy() };
    }

    userId = unfinished.userId;
    const { error: restartErr } = await admin.auth.admin.updateUserById(userId, {
      password: params.password,
      user_metadata: { full_name: fullName },
      app_metadata: startedOnWhatsApp(params.waId, gym),
    });
    if (restartErr) return { ok: false, error: friendlyAuthError(restartErr, MSG.cantCreate) };
    await saveExtra('the name on a restarted sign-up', admin.from('profiles').update(splitName(fullName)).eq('id', userId));
  }
  if (!userId) return { ok: false, error: MSG.cantCreate };

  const sent = await issueEmailOtp(admin, { email, userId, gym, waId: params.waId, fullName });
  if (!sent.ok) return { ok: false, error: sent.error };

  return { ok: true, gym, fullName, userId, decoy: null };
}

/**
 * The registered-address counterpart of issueEmailOtp: same category, same
 * failure message, but the mail says "sign in instead" and carries no code.
 */
export async function sendExistingAccountNotice(params: {
  email: string;
  gym: WhatsAppGym;
  fullName?: string | null;
}): Promise<{ ok: true } | { ok: false; error: string }> {
  const email = params.email.trim().toLowerCase();
  const res = await sendGymEmail({
    gym: { id: params.gym.id, name: params.gym.name, slug: params.gym.slug },
    to: { email, fullName: params.fullName ?? null },
    category: 'critical',
    template: 'whatsapp_signup_existing',
    ...whatsappSignupExistingAccount({ gymName: params.gym.name, fullName: params.fullName, email }),
  });
  return res.ok ? { ok: true } : { ok: false, error: MSG.sendFailed };
}

/** "Send a new code" on a decoy: a fresh notice and a fresh decoy challenge. */
export async function resendDecoy(params: {
  email: string;
  gym: WhatsAppGym;
  fullName?: string | null;
}): Promise<{ ok: true; decoy: DecoyChallenge } | { ok: false; error: string }> {
  const sent = await sendExistingAccountNotice(params);
  return sent.ok ? { ok: true, decoy: freshDecoy() } : sent;
}

/**
 * The code screen for a registered address. Mirrors consume_whatsapp_email_otp
 * step for step (missing/expired, locked, mismatch with attempts left) and
 * never matches. Returns the next state for the caller to store.
 */
export function verifyDecoy(
  decoy: DecoyChallenge,
  rawCode: string,
): { error: string; next: DecoyChallenge } {
  const code = rawCode.replace(/\D/g, '');
  if (code.length !== 6) return { error: MSG.badFormat, next: decoy };
  if (decoy.consumed) return { error: MSG.expired, next: decoy };
  if (new Date(decoy.expires_at).getTime() <= Date.now()) {
    return { error: MSG.expired, next: { ...decoy, consumed: true } };
  }
  if (decoy.attempts >= OTP_MAX_ATTEMPTS) return { error: MSG.locked, next: { ...decoy, consumed: true } };
  const attempts = decoy.attempts + 1;
  if (attempts >= OTP_MAX_ATTEMPTS) return { error: MSG.locked, next: { ...decoy, attempts, consumed: true } };
  return { error: MSG.mismatch(OTP_MAX_ATTEMPTS - attempts), next: { ...decoy, attempts } };
}

/** Parse a decoy stored in Flow session JSON; anything malformed is not a decoy. */
export function readDecoy(v: unknown): DecoyChallenge | null {
  if (!v || typeof v !== 'object') return null;
  const d = v as Record<string, unknown>;
  if (typeof d.attempts !== 'number' || typeof d.expires_at !== 'string' || typeof d.consumed !== 'boolean') return null;
  return { attempts: d.attempts, expires_at: d.expires_at, consumed: d.consumed };
}

/**
 * Mint a fresh six-digit code, store only its hash, and email it.
 *
 * Any earlier unconsumed code for this address is retired first, so a member
 * who taps "send a new code" is never left with two codes where the older one
 * still works.
 */
export async function issueEmailOtp(
  admin: Admin,
  params: { email: string; userId: string | null; gym: WhatsAppGym; waId: string; fullName?: string | null },
): Promise<{ ok: true } | { ok: false; error: string }> {
  const email = params.email.trim().toLowerCase();
  const code = numericCode(6);
  const saved = await saveExtra('that an earlier WhatsApp code no longer works', admin
    .from('whatsapp_email_otps')
    .update({ consumed_at: new Date().toISOString() })
    .eq('email', email)
    .eq('purpose', 'signup')
    .is('consumed_at', null))
  && await saveExtra('a WhatsApp code', admin.from('whatsapp_email_otps').insert({
    email,
    code_hash: hashCode(code),
    purpose: 'signup',
    user_id: params.userId,
    gym_id: params.gym.id,
    wa_id: params.waId,
    expires_at: new Date(Date.now() + OTP_TTL_MIN * 60_000).toISOString(),
  }));
  if (!saved) return { ok: false, error: 'We couldn’t start email verification. Please try again.' };

  const res = await sendGymEmail({
    gym: { id: params.gym.id, name: params.gym.name, slug: params.gym.slug },
    to: { email, fullName: params.fullName ?? null },
    // 'critical' so it bypasses the gym's marketing toggles: this is not a
    // nudge, it is the only way the member can finish signing up.
    category: 'critical',
    template: 'whatsapp_signup_code',
    ...whatsappSignupCode({
      code,
      minutes: OTP_TTL_MIN,
      gymName: params.gym.name,
      fullName: params.fullName,
      email,
    }),
  });

  // Skipped means Resend isn't configured or the address is suppressed. Either
  // way the member will never receive a code, so say so rather than parking
  // them on a screen waiting for mail that isn't coming.
  if (!res.ok) return { ok: false, error: MSG.sendFailed };
  return { ok: true };
}

/**
 * Step 2 of sign-up: check the code, confirm the address, join the gym.
 *
 * The database locks the challenge and atomically counts/consumes it. This is
 * the security boundary: two concurrent requests cannot both verify one code,
 * and a failed update cannot race a successful consume.
 */
export async function verifyEmailOtp(params: {
  email: string;
  code: string;
  waId: string;
}): Promise<AuthOutcome> {
  const email = params.email.trim().toLowerCase();
  const code = params.code.replace(/\D/g, '');
  if (code.length !== 6) return { ok: false, error: MSG.badFormat };

  const admin = createAdminClient();
  const { data, error: consumeError } = await admin.rpc('consume_whatsapp_email_otp', {
    p_email: email,
    p_wa_id: params.waId,
    p_code_hash: hashCode(code),
    p_max_attempts: OTP_MAX_ATTEMPTS,
  });
  if (consumeError) {
    console.error('[whatsapp/auth] code could not be checked:', redactOperationalText(consumeError.message, 300));
    reportProblem('a sign-up code could not be checked', consumeError, ON_WHATSAPP);
    return { ok: false, error: 'We couldn’t check that code. Please try again.' };
  }
  const otp = data?.[0];
  if (!otp || otp.status === 'missing' || otp.status === 'expired') {
    return { ok: false, error: MSG.expired };
  }
  if (otp.status === 'locked') return { ok: false, error: MSG.locked };
  if (otp.status === 'mismatch') return { ok: false, error: MSG.mismatch(otp.attempts_remaining) };
  if (otp.status !== 'matched' || !otp.user_id || !otp.gym_id) {
    return { ok: false, error: 'Something went wrong. Please start again.' };
  }

  const stuck = (what: string, reason: string): AuthOutcome => {
    console.error(`[whatsapp/auth] sign-up not finished, ${what}:`, redactOperationalText(reason, 300));
    reportProblem('someone could not sign up', `${what}: ${reason}`, { ...ON_WHATSAPP, gymId: otp.gym_id ?? undefined });
    return { ok: false, error: MSG.cantFinish };
  };

  let gym: WhatsAppGym | null;
  try {
    gym = await gymById(admin, otp.gym_id);
  } catch (e) {
    return stuck('gym not read', (e as Error).message);
  }
  if (!gym) return { ok: false, error: 'That gym is no longer available. Please contact your gym.' };

  // The address is proven. Confirm it, which is what lets the member sign in on
  // the app and the web with the password they just chose.
  const { error: confirmErr } = await admin.auth.admin.updateUserById(otp.user_id, {
    email_confirm: true, app_metadata: { whatsapp_signup: null },
  });
  if (confirmErr) return stuck('email not confirmed', confirmErr.message);

  const { data: userRes } = await admin.auth.admin.getUserById(otp.user_id);
  const fullName = (userRes?.user?.user_metadata?.full_name as string | undefined) ?? null;

  const prov = await provisionMember({
    userId: otp.user_id,
    email,
    gymId: gym.id,
    fullName,
    // Their WhatsApp number becomes their profile phone, which is what lets us
    // recognise them on future messages without asking them to sign in again.
    phone: waIdToLocal(params.waId),
    onboardingMethod: 'whatsapp',
  });
  if (!prov.ok) return stuck('gym not joined', prov.error);

  return { ok: true, userId: otp.user_id, gym, needsVerification: false, fullName };
}

/** Carry a sign-up on from its code, for someone who came back to sign in. Null when
 *  the account isn't one this number started. */
async function resumeSignup(email: string, waId: string): Promise<SigninOutcome | null> {
  const admin = createAdminClient();
  const unfinished = await unfinishedSignup(admin, email, waId);
  const gym = unfinished && await gymById(admin, unfinished.gymId);
  if (!unfinished || !gym) return null;
  const { userId, fullName } = unfinished;

  const allowed = await mayResendCode({ waId, email });
  if (!allowed.ok) return allowed;
  const sent = await issueEmailOtp(admin, { email, userId, gym, waId, fullName });
  return sent.ok ? { ok: false, unfinished: { userId, gym, fullName } } : sent;
}

/**
 * Sign in with an existing GymFlow password.
 *
 * We authenticate to prove identity and then immediately discard the session:
 * WhatsApp has no browser and nothing here needs a JWT. What we keep is the
 * link between this WhatsApp number and that user id, which every later request
 * in the conversation is authorised against.
 */
export async function signinWithPassword(params: {
  email: string;
  password: string;
  waId: string;
  gymCode?: string | null;
}): Promise<SigninOutcome> {
  const email = params.email.trim().toLowerCase();
  if (!EMAIL_RE.test(email) || !params.password) {
    return { ok: false, error: 'Enter your email and password.' };
  }

  const [numberOk, emailOk] = await Promise.all([
    rateLimit(`wa-signin:wa:${params.waId}`, 10, 900),
    rateLimit(`wa-signin:email:${email}`, 10, 900),
  ]);
  if (!numberOk || !emailOk) {
    return { ok: false, error: lockedOut('signing in', 'They tried to sign in too many times. It clears within 15 minutes.',
      'Too many sign-in attempts. Please wait a few minutes and try again.', ON_WHATSAPP) };
  }

  const auth = createApiAuthClient();
  const { data, error } = await auth.auth.signInWithPassword({ email, password: params.password });
  if (error || !data.user) {
    const refusal = authErrorCode(error);
    if (refusal === 'email_not_confirmed') {
      // The password was right, or Auth would have said so.
      return await resumeSignup(email, params.waId) ?? {
        ok: false,
        error: `Please confirm your email first. Check your inbox (and spam) for our message, or sign in at ${ROOT_DOMAIN} to get a new one.`,
      };
    }
    if (refusal === 'invalid_credentials') return { ok: false, error: 'Wrong email or password.' };
    // Anything else, such as an outage, says nothing about the password.
    return { ok: false, error: friendlyAuthError(error, 'We couldn’t sign you in just now. Please try again shortly.') };
  }
  // Nothing in WhatsApp uses the session; holding one open would be a token
  // sitting around with no owner.
  await auth.auth.signOut({ scope: 'local' });

  const admin = createAdminClient();
  const userId = data.user.id;

  // Which gym? A code may select only a gym this account is already actively
  // linked to. Member codes are deliberately public (printed at reception and
  // used by the join flow), so possession of one is not an invitation that a
  // password sign-in may turn into a new tenant membership. New members enrol
  // through the explicit signup flow; sign-in only restores an existing link.
  //
  // Without this check, any GymFlow user could submit another gym's public code
  // with their own valid password and the old provisioning call would create
  // an active link in that tenant. The mobile sign-in endpoint already observes
  // this boundary (app/api/app/signin/route.ts).
  //
  // A code that doesn't match one of the account's own gyms no longer fails the
  // sign-in, though. The Flow pre-fills the gym this number was last pointed
  // at, which is often not the member's (they typed another gym's code, or the
  // phone is shared), and refusing there left a correct password with no way
  // in. The code is simply ignored and the account's own gyms decide; it still
  // never creates a link.
  const gymIds = await activeGymIds(admin, userId);
  if (gymIds.length === 0) {
    return { ok: false, error: 'You’re signed in, but this account isn’t a member of any gym yet. Create an account with your gym’s code, or ask the front desk for help.' };
  }
  let gym: WhatsAppGym | null = null;
  if (params.gymCode) {
    const byCode = await gymByMemberCode(admin, params.gymCode);
    if (byCode && gymIds.includes(byCode.id)) gym = byCode;
  }
  // One gym: that's the one. Several and none named: leave it unset and let the
  // conversation ask, rather than signing them into whichever row came first.
  if (!gym && gymIds.length === 1) {
    gym = await gymById(admin, gymIds[0]);
    if (!gym) return { ok: false, error: 'We couldn’t load your gym. Please try again.' };
  }

  // Store the WhatsApp number on the profile if it has none, so the next
  // message is recognised without another sign-in.
  const local = waIdToLocal(params.waId);
  if (local) {
    const profile = await loadExtra('whether a member has a phone number on file', admin.from('profiles').select('phone').eq('id', userId).maybeSingle());
    if (profile?.data && !(profile.data as { phone: string | null }).phone) {
      await saveExtra('a member’s WhatsApp number', admin.from('profiles').update({ phone: local }).eq('id', userId));
    }
  }

  return {
    ok: true,
    userId,
    gym,
    needsVerification: false as const,
    fullName: (data.user.user_metadata?.full_name as string | undefined) ?? null,
  };
}
