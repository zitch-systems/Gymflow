// What a person reads when Supabase Auth refuses something.
//
// Its own text ("For security purposes, you can only request this after 43
// seconds.", "Unable to validate email address: invalid format") used to go
// straight to the screen. It is written for developers, and some of it says
// whether an address has an account. So: a sentence of ours for each refusal a
// person can cause, one for "no answer", and a fallback for the rest, which is
// logged.

import { redactOperationalText } from '@/lib/operational-core';
import { authUnreachable } from '@/lib/auth/unreachable';
import { captureServerEvent } from '@/lib/server-error';
import { reportProblem } from '@/lib/user-problem';

export type AuthFailure = { message?: string; code?: string; status?: number; name?: string } | null | undefined;

export const WRONG_CREDENTIALS = 'Wrong email or password. Try again, or use “Forgot password?”.';
export const SIGN_IN_EXPIRED = 'Your sign-in has expired. Please sign in again.';
export const CANT_CREATE_ACCOUNT = 'We couldn’t create your account just now. Please try again in a few minutes.';
const NO_ANSWER = 'We couldn’t reach the sign-in service. Please try again in a moment.';

const BY_CODE: Record<string, string> = {
  invalid_credentials: WRONG_CREDENTIALS,
  weak_password: 'That password is too easy to guess. Please choose a different one.',
  same_password: 'That’s already your password. Please choose a different one.',
  email_exists: 'That email already has a GymFlow account.',
  user_already_exists: 'That email already has a GymFlow account.',
  email_address_invalid: 'Enter a valid email address.',
  email_address_not_authorized: 'We can’t send email to that address. Please use a different one.',
  signup_disabled: 'New accounts can’t be created right now. Please contact GymFlow support.',
  email_provider_disabled: 'New accounts can’t be created right now. Please contact GymFlow support.',
  user_banned: 'This account has been blocked. Please contact GymFlow support.',
  over_request_rate_limit: 'Too many attempts. Please wait a few minutes and try again.',
  session_expired: SIGN_IN_EXPIRED,
  session_not_found: SIGN_IN_EXPIRED,
  bad_jwt: SIGN_IN_EXPIRED,
  no_authorization: SIGN_IN_EXPIRED,
  refresh_token_not_found: SIGN_IN_EXPIRED,
  refresh_token_already_used: SIGN_IN_EXPIRED,
  user_not_found: SIGN_IN_EXPIRED,
};

/** Our settings or the service's own limit, not something this person did: the
 *  next one gets the same answer. */
const OURS = new Set(['over_request_rate_limit', 'signup_disabled', 'email_provider_disabled', 'email_address_not_authorized']);

/** The refusal's code. The two that matter most are recognised by their text as
 *  well, so an answer without a code still reads as "wrong password". */
export function authErrorCode(error: AuthFailure): string | null {
  if (!error) return null;
  if (error.code) return error.code;
  if (error.name === 'AuthSessionMissingError') return 'session_not_found';
  if (/invalid login credentials/i.test(error.message ?? '')) return 'invalid_credentials';
  if (/email not confirmed/i.test(error.message ?? '')) return 'email_not_confirmed';
  return null;
}

/** The sentence to show. `fallback` says what could not be done and what to try. */
export function friendlyAuthError(error: AuthFailure, fallback: string): string {
  const code = authErrorCode(error);
  if (code && Object.hasOwn(BY_CODE, code)) {
    if (OURS.has(code)) reportProblem('the sign-in service is turning people away', error, { saw: BY_CODE[code] });
    return BY_CODE[code];
  }
  console.error('[auth-error]', JSON.stringify({
    code, status: error?.status ?? null, message: redactOperationalText(error?.message ?? '', 300),
  }));
  reportProblem('signing in or an account change failed', error, { saw: fallback });
  return error && authUnreachable(error) ? NO_ANSWER : fallback;
}

/** What to answer when a sign-up can't go ahead for a reason that isn't theirs. */
export function signUpUnavailable(source: string, reason: unknown): string {
  console.error(`[${source}] could not go ahead:`, redactOperationalText((reason as Error)?.message ?? reason, 300));
  reportProblem('someone could not sign up', reason, { saw: CANT_CREATE_ACCOUNT });
  return CANT_CREATE_ACCOUNT;
}

/** True when the email was held back because too many have been sent.
 *
 *  Auth only gets that far for an address that has an account, so showing it as
 *  an error tells a stranger the account exists. Callers answer exactly as they
 *  do when the email goes out. For "you asked again within a minute" that is
 *  also accurate: the first one is on its way. When the whole project has hit
 *  its limit nobody gets their email, so that one goes to the operators. */
export async function emailHeldBack(error: AuthFailure, source: string): Promise<boolean> {
  if (authErrorCode(error) !== 'over_email_send_rate_limit') return false;
  if (!/after \d+ seconds?/i.test(error?.message ?? '')) {
    await captureServerEvent('sign-in emails are being held back', { source, error: error?.message ?? 'email limit reached' });
  }
  return true;
}

/** True when a sign-up should be answered as if it had worked: the address
 *  already has an account, or its confirmation email is being held back.
 *  Answering differently would let anyone test which addresses are registered. */
export async function alreadyAnswered(error: AuthFailure, source: string): Promise<boolean> {
  return ['user_already_exists', 'email_exists'].includes(authErrorCode(error) ?? '') || await emailHeldBack(error, source);
}
