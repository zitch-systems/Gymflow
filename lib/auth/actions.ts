'use server';

import { redirect } from 'next/navigation';
import type { Route } from 'next';
import { cookies, headers } from 'next/headers';
import { revalidatePath } from 'next/cache';
import { createClient } from '@/lib/supabase/server';
import { createAdminClient } from '@/lib/supabase/admin';
import { actionError } from '@/lib/action-error';
import { gymSignInUrl, isPlatformWebsite, memberBelongsOnGymSite } from '@/lib/web-signin';
import { provisionOwner } from '@/lib/provision';
import { GYM_NAME_MAX } from '@/lib/tenant';
import { createApiAuthClient } from '@/lib/gym-signup';
import { validatePassword } from '@/lib/auth/password';
import {
  alreadyAnswered, authErrorCode, CANT_CREATE_ACCOUNT, emailHeldBack, friendlyAuthError, SIGN_IN_EXPIRED, signUpUnavailable,
  WRONG_CREDENTIALS, type AuthFailure,
} from '@/lib/auth/auth-error';
import { passwordChosen, replaceEarlierSignup, type SignupDetails } from '@/lib/auth/repeat-signup';
import { accountUnavailable, authUnreachable } from '@/lib/auth/unreachable';
import { confirmationHandoff } from '@/lib/auth/confirmation';
import { captureServerEvent } from '@/lib/server-error';
import {
  clearPendingChallenge, establishSession, grantTrustedSession, issueChallenge, readPendingChallenge,
  rememberDevice, revokeCurrentPrivilegedSession, trustedDeviceForUser,
  twoFactorRequiredForUser, twoFactorTargetByEmail, verifyPendingCode, type PendingChallenge,
} from '@/lib/auth/two-factor';
import { isWellFormedCode } from '@/lib/two-factor';
import { normalizeNgPhone } from '@/lib/format';
import { load, loadAll } from '@/lib/load';
import { redactOperationalText } from '@/lib/operational-core';
import { clientIp, rateLimit } from '@/lib/rate-limit';
import { afterLoginPath, rememberAfterLogin, takeAfterLogin } from '@/lib/auth/after-login';
import { lockedOut } from '@/lib/user-problem';

// `code` lets the client react to specific failures (e.g. offer a resend
// button when the email is unconfirmed) without string-matching messages.
//
// 'member_site' isn't a failure: the credentials were right, but this is a
// member signing in on GymFlow's website instead of their gym's page. The
// client turns it into a way through, not an error — see lib/web-signin.ts.
export type AuthState = {
  error: string | null;
  code?: 'unconfirmed' | 'member_site';
  memberSiteUrl?: string;
  gymName?: string | null;
};

// Two-factor verification state for /verify. `sent` drives the "a new code is
// on its way" line without overloading `error` with success messages.
export type TwoFactorState = { error: string | null; sent?: boolean };

function signInRefused(error: AuthFailure): AuthState {
  if (authErrorCode(error) === 'email_not_confirmed') {
    return { error: 'Your email isn’t confirmed yet. Check your inbox (and spam) for the confirmation link, or resend it below.', code: 'unconfirmed' };
  }
  return { error: friendlyAuthError(error, 'We couldn’t sign you in. Please try again.') };
}

// RFC 5321's limit. Longer is never a real address, and it would become part of
// a rate-limit key.
const EMAIL_MAX = 254;
const isEmail = (value: string) => value.length <= EMAIL_MAX && /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(value);

// Undo only the sign-in that was just made. Supabase signs out every device by
// default, so dropping one session here ended the person's others: a member who
// tried GymFlow's own website was signed out of the phone app.
const THIS_SIGN_IN = { scope: 'local' } as const;

// Sign in with email + password, then route by role (member/staff/platform).
export async function signIn(_prev: AuthState, formData: FormData): Promise<AuthState> {
  const email = String(formData.get('email') ?? '').trim();
  const password = String(formData.get('password') ?? '');
  if (!email || !password) return { error: 'Enter your email and password.' };
  if (email.length > EMAIL_MAX || password.length > 1024) return { error: WRONG_CREDENTIALS };
  // Only a staff-invite link may be returned to; see lib/auth/after-login.ts.
  const afterLogin = afterLoginPath(formData.get('next'));

  // Throttle the credential-guessing surface — per target email (defends one
  // account) and per caller IP (defends the whole endpoint), mirroring signUp
  // and requestPasswordReset. Fail-open if the limiter is unavailable.
  const ip = await clientIp();
  const [ipOk, emailOk] = await Promise.all([
    rateLimit(`login:ip:${ip}`, 30, 900),
    rateLimit(`login:email:${email.toLowerCase()}`, 10, 900),
  ]);
  if (!ipOk || !emailOk) {
    return { error: lockedOut('signing in', 'They tried to sign in too many times. It clears within 15 minutes.',
      'Too many sign-in attempts. Please wait a few minutes and try again.') };
  }

  // Does this account need a second factor? Asked BEFORE the password is
  // checked so the common (no-2FA) path keeps its single sign-in round-trip.
  // The answer never reaches the caller: both branches return the same errors
  // for a wrong password, so this can't be used to enumerate staff accounts.
  const target = await twoFactorTargetByEmail(email);

  const precheckedDeviceId = target?.required ? await trustedDeviceForUser(target.userId) : null;
  if (target?.required && !precheckedDeviceId) {
    // Verify the password WITHOUT establishing cookies. A session created
    // before the second factor is a session an attacker holding the password
    // could lift straight out of their own browser and use against PostgREST,
    // where no app-layer check applies — the challenge would be theatre.
    const headless = createApiAuthClient();
    const { error } = await headless.auth.signInWithPassword({ email, password });
    if (error) return signInRefused(error);
    await headless.auth.signOut(THIS_SIGN_IN);

    const issued = await issueChallenge({ userId: target.userId, email: target.email });
    if (!issued.ok) return { error: issued.error ?? 'Could not send your sign-in code.' };
    await rememberAfterLogin(afterLogin);
    redirect('/verify');
  }

  const supabase = await createClient();
  const { data: signedIn, error } = await supabase.auth.signInWithPassword({ email, password });
  if (error) return signInRefused(error);

  // Safety net: the pre-check resolves the account by profiles.email, so an
  // account whose profile row is missing or holds a different address would
  // slip past it. Now that the user id is known for certain, ask again — and
  // if the answer is yes, drop the session we just created and challenge.
  const { data: { user } } = await supabase.auth.getUser();
  if (!user) {
    await supabase.auth.signOut(THIS_SIGN_IN);
    return { error: 'Could not validate this sign-in. Please try again.' };
  }
  if (user && await twoFactorRequiredForUser(user.id)) {
    const trustedDeviceId = precheckedDeviceId ?? await trustedDeviceForUser(user.id);
    if (!trustedDeviceId) {
      await supabase.auth.signOut(THIS_SIGN_IN);
      const issued = await issueChallenge({ userId: user.id, email: user.email ?? email });
      if (!issued.ok) return { error: issued.error ?? 'Could not send your sign-in code.' };
      await rememberAfterLogin(afterLogin);
      redirect('/verify');
    }
    if (!signedIn.session) {
      await supabase.auth.signOut(THIS_SIGN_IN);
      return { error: 'Could not verify this sign-in session. Please sign in again.' };
    }
    const proof = await grantTrustedSession(supabase, user.id, signedIn.session, trustedDeviceId);
    if (!proof.ok) {
      await supabase.auth.signOut(THIS_SIGN_IN);
      return { error: proof.error ?? 'Could not complete two-factor verification.' };
    }
  }

  // Members sign in on their own gym's page, not on GymFlow's website — see
  // lib/web-signin.ts. Checked here, while we can still drop the session we
  // just minted: leaving it in place would put a member session on the apex
  // host, which is exactly what this rule exists to prevent.
  if (user) {
    const target = await memberSiteFor(user.id);
    if (target) {
      await supabase.auth.signOut(THIS_SIGN_IN);
      return {
        error: null,
        code: 'member_site',
        memberSiteUrl: target.url,
        gymName: target.gymName,
      };
    }
  }

  // Route by role on the NEXT request (/launch) — not here. Inside this action
  // the just-created session isn't attached to data queries yet, so role
  // lookups run as the anon role and return nothing. /launch re-runs the lookup
  // on a fresh request where the auth cookie applies. See app/launch/page.tsx.
  // A staff invitee goes back to the invite instead: that page reads the
  // session on its own request, and accepting routes through /launch.
  redirect((afterLogin ?? '/launch') as Route);
}

/**
 * Where this account should be signing in, if not here — or null to proceed.
 *
 * Runs on the service role, not the caller's session, for the reason the
 * comment below the call site gives: inside this action the session isn't
 * attached to queries yet, so a role lookup on the user's own client comes back
 * empty and every account would look like "not staff". Reading roles as anon
 * and acting on the answer would send owners to the member sign-in.
 *
 * Fails OPEN. Without a service key (preview builds) or on a query error the
 * answer is null and sign-in proceeds as before: this is a routing rule, and
 * `requireMember` is the boundary that actually holds it.
 */
async function memberSiteFor(userId: string): Promise<{ url: string; gymName: string | null } | null> {
  const host = (await headers()).get('x-forwarded-host') ?? (await headers()).get('host');
  if (!isPlatformWebsite(host)) return null;

  try {
    const admin = createAdminClient();
    const [{ data: pa }, { data: staff }, { data: member }] = await loadAll([
      admin.from('platform_admins').select('id').eq('user_id', userId).eq('is_active', true).limit(1).maybeSingle(),
      admin.from('gym_staff_links').select('id').eq('user_id', userId).eq('is_active', true).limit(1).maybeSingle(),
      admin.from('gym_member_links').select('gym_id').eq('user_id', userId).eq('is_active', true)
        .order('joined_at', { ascending: false }).limit(1).maybeSingle(),
    ]);
    if (pa || staff || !member?.gym_id) return null;

    const { data: gym } = await load(admin.from('gyms').select('slug, name').eq('id', member.gym_id).maybeSingle());
    const slug = (gym as { slug?: string | null } | null)?.slug ?? null;
    if (!memberBelongsOnGymSite(host, { isPlatformAdmin: false, isStaff: false, memberGymSlug: slug })) return null;
    return { url: gymSignInUrl(slug), gymName: (gym as { name?: string | null } | null)?.name ?? null };
  } catch (e) {
    // No service key here, or the roles couldn't be read. Let them through: the
    // DAL still gates.
    console.error('[auth] where this member signs in could not be worked out:', redactOperationalText((e as Error).message, 300));
    return null;
  }
}

/**
 * Second step of a staff sign-in: check the emailed code, then mint the session.
 *
 * The password was already verified (headlessly) by signIn — this action is
 * reachable only with the httpOnly challenge cookie that step set, and the
 * challenge is single-use.
 */
export async function verifyTwoFactor(_prev: TwoFactorState, formData: FormData): Promise<TwoFactorState> {
  const code = String(formData.get('code') ?? '');
  const trust = formData.get('trust') === 'on';
  if (!isWellFormedCode(code)) return { error: 'Enter the 6-digit code from your email.' };

  // Throttle the submit endpoint itself, on top of the per-challenge attempt
  // cap: without it, an attacker holding a challenge cookie could cycle
  // challenges to keep guessing.
  const ip = await clientIp();
  if (!(await rateLimit(`2fa-verify:ip:${ip}`, 30, 900))) {
    return { error: lockedOut('signing in', 'They entered too many codes. It clears within 15 minutes.',
      'Too many attempts. Please wait a few minutes and try again.', { who: 'gym staff' }) };
  }

  const result = await verifyPendingCode(code);
  if (!result.ok) return { error: result.error };

  const session = await establishSession(result.userId, result.email);
  if (!session.ok) return { error: session.error ?? 'Could not complete sign-in.' };

  if (trust) await rememberDevice(result.userId);
  redirect(((await takeAfterLogin()) ?? '/launch') as Route);
}

/** Send a code: a fresh one for the pending challenge, or the first one for a
 *  session that still owes it. Takes neither the previous state nor the form: who
 *  it goes to comes from the cookies, never from anything the client posts. */
export async function resendTwoFactor(): Promise<TwoFactorState> {
  let pending: PendingChallenge | null;
  try { pending = await readPendingChallenge(); } catch (e) { return { error: actionError(e) }; }
  let to = pending && { userId: pending.userId, email: pending.email };
  if (!to) {
    const { data: { user } } = await (await createClient()).auth.getUser();
    if (user?.email && await twoFactorRequiredForUser(user.id)) to = { userId: user.id, email: user.email };
  }
  if (!to) return { error: 'Your verification session expired. Sign in again.' };
  const issued = await issueChallenge(to);
  if (!issued.ok) return { error: issued.error ?? 'Could not send a new code.' };
  return { error: null, sent: true };
}

// Create a gym workspace + owner account. Two steps, by design:
//   1. auth.signUp (gym name kept in user_metadata as the provisioning
//      breadcrumb) → Supabase sends a confirmation link, rendered by our own
//      branded template via the Send Email hook
//   2. the owner clicks it → /auth/confirm exchanges it for a session →
//      /launch provisions gym + profile + owner staff link and lands on /admin
//
// This used to auto-confirm the address with the service role and sign the
// owner straight in, because Supabase's built-in mail is rate-limited without
// custom SMTP and stranded every new account. That constraint is gone now that
// auth mail goes out through Resend — and self-confirming meant GymFlow never
// actually proved the owner controlled the mailbox that receives their payout
// alerts, password resets and (now) their two-factor codes. So: no gym exists
// until the address is verified, which also keeps unverified junk signups out
// of the gyms table entirely.
export async function signUp(_prev: AuthState, formData: FormData): Promise<AuthState> {
  const email = String(formData.get('email') ?? '').trim();
  const password = String(formData.get('password') ?? '');
  const confirmPassword = String(formData.get('confirm_password') ?? '');
  const gymName = String(formData.get('gym') ?? '').trim();
  if (!gymName) return { error: 'Enter your gym’s name.' };
  if (gymName.length > GYM_NAME_MAX) return { error: `Your gym’s name must be ${GYM_NAME_MAX} characters or fewer.` };
  if (!email || !password) return { error: 'Enter your email and password.' };
  if (!isEmail(email)) return { error: 'Enter a valid email address.' };
  const pwErr = validatePassword(password);
  if (pwErr) return { error: pwErr };
  // Checked server-side as well as in the browser: the client comparison is a
  // convenience, and an action that trusts it would accept a typo'd password
  // from any form post that skips the UI.
  if (password !== confirmPassword) return { error: 'The two passwords don’t match.' };

  // Signup is a public endpoint that creates auth users and sends mail, so it
  // gets its own throttle. Must run BEFORE supabase.auth.signUp so a blocked
  // attempt leaves no half-created user.
  const ip = await clientIp();
  const [ipOk, emailOk] = await Promise.all([
    rateLimit(`signup:ip:${ip}`, 5, 3600),
    rateLimit(`signup:email:${email.toLowerCase()}`, 3, 3600),
  ]);
  if (!ipOk || !emailOk) {
    return { error: lockedOut('signing up', 'Too many sign-ups with this email or from this internet connection. It clears within an hour.',
      'Too many sign-up attempts. Please wait an hour and try again.') };
  }

  let details: SignupDetails;
  try {
    details = await replaceEarlierSignup(email, password, { gym_name: gymName });
  } catch (e) {
    return { error: signUpUnavailable('sign-up', e) };
  }

  const supabase = await createClient();
  const { data, error } = await supabase.auth.signUp({
    email,
    password,
    options: {
      // Through /auth/confirm rather than straight to /login: it exchanges the
      // link for a session, so the owner lands on /launch already signed in
      // and their gym is provisioned on the spot instead of asking them to
      // type the password they just chose all over again.
      emailRedirectTo: `${process.env.NEXT_PUBLIC_SITE_URL ?? ''}/auth/confirm?next=/launch`,
      data: details,
    },
  });
  if (error) {
    if (await alreadyAnswered(error, 'sign-up')) redirect('/login?check-email=1');
    return { error: friendlyAuthError(error, CANT_CREATE_ACCOUNT) };
  }

  // With confirmations enabled Supabase obfuscates "email already registered"
  // by returning a user with no identities. Keep it obfuscated: answering
  // differently here would let anyone test which addresses have an account.
  // The check-email notice tells an existing owner to sign in instead.
  if (data.user && (data.user.identities?.length ?? 0) === 0) redirect('/login?check-email=1');
  if (!data.user) return { error: 'Could not create the account. Please try again.' };

  // No gym is provisioned here. If the project has confirmations turned off,
  // signUp hands back a session immediately and /launch does the provisioning
  // from user_metadata.gym_name on the next request — the same self-heal path
  // that has always covered a failed provision. Otherwise the owner gets a
  // confirmation email and nothing exists in the gyms table until they prove
  // they can read it.
  if (data.session) redirect('/launch');
  redirect('/login?check-email=1');
}

/** The email could not be sent at all. Someone is locked out until it can, and
 *  every person who tries meets the same thing, so the operators hear of it. */
async function emailNotSent(error: AuthFailure, source: string): Promise<string> {
  await captureServerEvent('a sign-in email could not be sent', { source, error: error?.message ?? 'no reason given' });
  return friendlyAuthError(error, 'We couldn’t send the email just now. Please try again in a few minutes.');
}

// Resend the signup confirmation email (for accounts created before
// auto-confirm, or when the service-role key isn't configured).
export async function resendConfirmation(_prev: AuthState, formData: FormData): Promise<AuthState> {
  const email = String(formData.get('email') ?? '').trim();
  if (!email) return { error: 'Enter your email above first, then resend.' };
  if (!isEmail(email)) return { error: 'Enter a valid email address.' };
  // Each call sends a real (now branded) confirmation email to an arbitrary
  // address with no auth — throttle per target inbox and per caller IP so it
  // can't be turned into a free mail cannon that torches the sending domain's
  // reputation. Fail-open, like the other auth limiters.
  const ip = await clientIp();
  const [ipOk, emailOk] = await Promise.all([
    rateLimit(`resend:ip:${ip}`, 5, 3600),
    rateLimit(`resend:email:${email.toLowerCase()}`, 3, 3600),
  ]);
  if (!ipOk || !emailOk) {
    return { error: lockedOut('signing up', 'They asked for the confirmation email too many times. It clears within an hour.',
      'Too many requests. Please wait a while and try again.') };
  }
  const supabase = await createClient();
  const { error } = await supabase.auth.resend({
    type: 'signup',
    email,
    // Same landing as the first email: the link signs them in, so asking for
    // the password again ("Email confirmed — sign in below") is a wasted step.
    options: { emailRedirectTo: `${process.env.NEXT_PUBLIC_SITE_URL ?? ''}/auth/confirm?next=/launch` },
  });
  if (error && !(await emailHeldBack(error, 'confirmation'))) return { error: await emailNotSent(error, 'confirmation') };
  return { error: null };
}

export async function signOut() {
  // Sign-out must always end at /login, even if revoking the Supabase session
  // throws (a transient network/Supabase outage) — otherwise the redirect never
  // runs and the user is stranded on the error boundary, still signed in. Best-
  // effort the revoke + challenge cleanup, then redirect regardless. redirect()
  // itself throws NEXT_REDIRECT by design, so it stays OUTSIDE the try/catch.
  //
  // This device only. "Sign out" on the front-desk computer used to sign the
  // same person out of their phone as well. A password reset is what ends the
  // sessions on every other device (updatePassword).
  try {
    const supabase = await createClient();
    await revokeCurrentPrivilegedSession();
    await supabase.auth.signOut({ scope: 'local' });
  } catch { /* revoke is best-effort; forgetSession below still signs them out */ }
  try {
    await forgetSession();
    // Drop any half-finished two-factor challenge too, so signing out mid-verify
    // doesn't leave a live challenge cookie for the next person at this browser.
    await clearPendingChallenge();
  } catch { /* nothing to clear */ }
  revalidatePath('/', 'layout');
  redirect('/login');
}

// Remove the session cookies whatever Supabase answered. With an expired access
// token and Auth unreachable, its client keeps the session, so "Sign out" on a
// shared computer left the next person signed in as the last one.
async function forgetSession(): Promise<void> {
  const jar = await cookies();
  for (const { name } of jar.getAll()) {
    if (/^sb-.+-auth-token(\.\d+)?$/.test(name)) jar.delete(name);
  }
}

// Step-up re-authentication: confirms the signed-in user still knows their
// password before a sensitive, hard-to-reverse action proceeds (e.g.
// redirecting payouts to a different bank account).
//
// The check runs on a cookie-less client. signInWithPassword on the cookie
// client mints a NEW GoTrue session and writes it over the current one: that
// new session carries no second-factor proof, so the privileged write the
// step-up was protecting then failed RLS, and the verified session it
// replaced was left alive but orphaned. The throwaway session is revoked
// locally (only itself), never globally.
export async function verifyPassword(password: string): Promise<AuthState> {
  if (!password) return { error: 'Enter your password to confirm.' };
  const supabase = await createClient();
  const { data: { user }, error: userError } = await supabase.auth.getUser();
  if (!user?.email) {
    return { error: authUnreachable(userError) ? accountUnavailable('password check', userError).message : SIGN_IN_EXPIRED };
  }
  // Throttle per account (defends against a stolen-session attacker
  // brute-forcing the password) and per IP (defends the check itself).
  const ip = await clientIp();
  const [userOk, ipOk] = await Promise.all([
    rateLimit(`reauth:user:${user.id}`, 8, 600),
    rateLimit(`reauth:ip:${ip}`, 30, 600),
  ]);
  if (!userOk || !ipOk) return { error: 'Too many attempts. Please wait a few minutes and try again.' };
  const headless = createApiAuthClient();
  const { error } = await headless.auth.signInWithPassword({ email: user.email, password });
  if (error) {
    return {
      error: authErrorCode(error) === 'invalid_credentials'
        ? 'Wrong password.'
        : friendlyAuthError(error, 'We couldn’t check your password just now. Please try again.'),
    };
  }
  await headless.auth.signOut(THIS_SIGN_IN);
  return { error: null };
}

export async function requestPasswordReset(_prev: AuthState, formData: FormData): Promise<AuthState> {
  const email = String(formData.get('email') ?? '').trim();
  if (!email) return { error: 'Enter your email.' };
  if (!isEmail(email)) return { error: 'Enter a valid email address.' };
  // Each call sends a real email — throttle per target address (defends the
  // victim's inbox) and per caller IP (defends the send quota).
  const ip = await clientIp();
  const [ipOk, emailOk] = await Promise.all([
    rateLimit(`pwreset:ip:${ip}`, 8, 3600),
    rateLimit(`pwreset:email:${email.toLowerCase()}`, 3, 3600),
  ]);
  if (!ipOk || !emailOk) {
    return { error: lockedOut('resetting a password', 'They asked for too many reset emails. It clears within an hour.',
      'Too many reset requests. Please wait an hour and try again.') };
  }
  const supabase = await createClient();
  const { error } = await supabase.auth.resetPasswordForEmail(email, {
    redirectTo: `${process.env.NEXT_PUBLIC_SITE_URL ?? ''}/auth/confirm?next=/reset-password`,
  });
  if (error && !(await emailHeldBack(error, 'password-reset'))) return { error: await emailNotSent(error, 'password-reset') };
  return { error: null };
}

export async function updatePassword(_prev: AuthState, formData: FormData): Promise<AuthState> {
  const password = String(formData.get('password') ?? '');
  const pwErr = validatePassword(password);
  if (pwErr) return { error: pwErr };
  // Only asked as the last step of some sign-ups.
  const phone = formData.has('phone') ? normalizeNgPhone(String(formData.get('phone'))) : null;
  if (formData.has('phone') && !phone) return { error: 'Enter a valid phone number (e.g. 080 1234 5678).' };
  const supabase = await createClient();
  const { data, error } = await supabase.auth.updateUser({ password });
  if (error) {
    const message = friendlyAuthError(error, 'We couldn’t change your password. Please try again.');
    return { error: message === SIGN_IN_EXPIRED ? 'This reset link has expired. Go to “Forgot password?” and request a new one.' : message };
  }
  // A reset is how someone takes their account back. Any session minted with
  // the old password (a stolen laptop, a phished login) must die with it, so
  // revoke every refresh token except the one this browser is using.
  const { error: revokeError } = await supabase.auth.signOut({ scope: 'others' });
  if (revokeError) {
    return { error: 'Your password was changed, but we could not sign out your other devices. Reset it once more (with a different password) to sign them out.' };
  }
  // They are signed in, and carry on to where their confirmation link was going.
  if (await passwordChosen(data.user, phone)) {
    const next = confirmationHandoff(String(formData.get('next') ?? ''), '/launch');
    redirect((/^\/launch(\?|$)/.test(next) ? next : '/launch') as Route);
  }
  redirect('/login?reset=1');
}

// Finish setup for an authenticated account with no role anywhere — i.e. a
// signup from before provisioning existed, or one whose provisioning failed.
// Rendered by /launch as a one-field "name your gym" form.
export async function completeSetup(_prev: AuthState, formData: FormData): Promise<AuthState> {
  const gymName = String(formData.get('gym') ?? '').trim();
  if (!gymName) return { error: 'Enter your gym’s name.' };

  const supabase = await createClient();
  const { data: { user }, error } = await supabase.auth.getUser();
  if (!user && authUnreachable(error)) return { error: accountUnavailable('setup', error).message };
  if (!user) redirect('/login');

  const prov = await provisionOwner({ userId: user.id, email: user.email ?? '', gymName });
  if (!prov.ok) return { error: prov.error };
  redirect('/launch');
}
