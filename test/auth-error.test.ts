import { beforeEach, describe, expect, it, vi } from 'vitest';

const reported = vi.hoisted(() => vi.fn(async () => {}));
vi.mock('@/lib/server-error', () => ({ captureServerEvent: reported }));

import {
  alreadyAnswered, authErrorCode, emailHeldBack, friendlyAuthError, SIGN_IN_EXPIRED, signUpUnavailable, CANT_CREATE_ACCOUNT, WRONG_CREDENTIALS,
} from '@/lib/auth/auth-error';
import { validatePassword } from '@/lib/auth/password';

const log = vi.spyOn(console, 'error').mockImplementation(() => {});
beforeEach(() => { log.mockClear(); reported.mockClear(); });

describe('what a person reads when Supabase Auth refuses', () => {
  it('is our own sentence for each refusal they can cause', () => {
    expect(friendlyAuthError({ code: 'invalid_credentials', message: 'Invalid login credentials' }, 'x')).toBe(WRONG_CREDENTIALS);
    expect(friendlyAuthError({ code: 'weak_password', message: 'Password should contain…' }, 'x')).toMatch(/too easy to guess/);
    expect(friendlyAuthError({ code: 'session_not_found' }, 'x')).toBe(SIGN_IN_EXPIRED);
    expect(log).not.toHaveBeenCalled();
  });

  it('recognises the important ones without a code', () => {
    expect(authErrorCode({ message: 'Invalid login credentials' })).toBe('invalid_credentials');
    expect(authErrorCode({ message: 'Email not confirmed' })).toBe('email_not_confirmed');
    expect(authErrorCode({ name: 'AuthSessionMissingError', message: 'Auth session missing!' })).toBe('session_not_found');
    expect(authErrorCode({ message: 'something else' })).toBeNull();
    expect(authErrorCode(null)).toBeNull();
  });

  it('says there was no answer when there was none, and blames nobody', () => {
    for (const status of [0, 429, 500, 503]) {
      expect(friendlyAuthError({ message: 'fetch failed', status }, 'We couldn’t sign you in.')).toMatch(/couldn’t reach the sign-in service/);
    }
  });

  it('is what could not be done for anything else, with the cause in the log', () => {
    expect(friendlyAuthError({ code: 'validation_failed', message: 'For ada@example.com: bad request', status: 400 }, 'We couldn’t sign you in.'))
      .toBe('We couldn’t sign you in.');
    const line = String(log.mock.calls[0][1]);
    expect(line).toContain('validation_failed');
    expect(line).not.toContain('ada@example.com');
  });

  it('does not mistake a name every object has for a code', () => {
    expect(friendlyAuthError({ code: 'constructor', status: 400 }, 'Try again.')).toBe('Try again.');
  });
});

describe('an email that is held back', () => {
  const asked = { code: 'over_email_send_rate_limit', message: 'For security purposes, you can only request this after 43 seconds.' };

  it('is not an error to show: only an address with an account gets this far', async () => {
    expect(await emailHeldBack(asked, 'password-reset')).toBe(true);
    expect(reported).not.toHaveBeenCalled();
  });

  it('goes to the operators when it is the whole project that has run out', async () => {
    const limit = { code: 'over_email_send_rate_limit', message: 'email rate limit exceeded' };
    expect(await emailHeldBack(limit, 'password-reset')).toBe(true);
    expect(reported).toHaveBeenCalledWith('sign-in emails are being held back', { source: 'password-reset', error: 'email rate limit exceeded' });
  });

  it('is told apart from any other failure', async () => {
    expect(await emailHeldBack({ code: 'unexpected_failure', message: 'Error sending recovery email', status: 500 }, 'x')).toBe(false);
  });

  it('makes a sign-up look the same as one that worked, and so does a taken address', async () => {
    expect(await alreadyAnswered(asked, 'sign-up')).toBe(true);
    expect(await alreadyAnswered({ code: 'user_already_exists' }, 'sign-up')).toBe(true);
    expect(await alreadyAnswered({ code: 'email_exists' }, 'sign-up')).toBe(true);
    expect(await alreadyAnswered({ code: 'weak_password' }, 'sign-up')).toBe(false);
  });
});

it('a sign-up that can’t go ahead for our reasons says so, and logs why', () => {
  expect(signUpUnavailable('sign-up', new Error('the account could not be read: fetch failed'))).toBe(CANT_CREATE_ACCOUNT);
  expect(log).toHaveBeenCalledWith('[sign-up] could not go ahead:', expect.stringContaining('fetch failed'));
});

describe('validatePassword', () => {
  const strong = 'Aa1!';

  it('counts bytes, because Supabase refuses more than 72 of them', () => {
    expect(validatePassword(strong + 'a'.repeat(68))).toBeNull();
    expect(validatePassword(strong + 'a'.repeat(69))).toMatch(/72 characters or fewer/);
    // 39 characters, 74 bytes.
    expect(validatePassword(strong + 'é'.repeat(35))).toMatch(/72 characters or fewer/);
  });

  it('asks for the same mix the page lists', () => {
    for (const [password, says] of [['Aa1!aaa', /at least 8/], ['aaaa1111!', /uppercase/], ['Aaaaaaaa!', /number/], ['Aaaaaaa1', /symbol/]] as const) {
      expect(validatePassword(password), password).toMatch(says);
    }
  });
});
