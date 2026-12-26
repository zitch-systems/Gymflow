// "We could not find out" is not "no".
//
// Every page and action asks two questions first: who is this, and what may
// they open? When the answer failed to arrive (Auth down, a query timed out) the
// code used to carry on with "nobody" or "no role". Signed-in people were sent
// to the sign-in form, and gym members were asked to name a gym of their own.
// These helpers keep the failure separate so the page can offer a retry.

import { UserError } from '@/lib/action-error';
import { redactOperationalText } from '@/lib/operational-core';
import { reportProblem } from '@/lib/user-problem';

/** True when Auth did not answer, so whether this person is signed in is
 *  unknown. A missing, expired or revoked session answers with a 4xx. */
export function authUnreachable(error: unknown): boolean {
  if (!error) return false;
  const status = (error as { status?: unknown }).status;
  return typeof status !== 'number' || status === 429 || status < 400 || status >= 500;
}

/** Read again if the first try failed: one blip should not cost anyone their
 *  page. Only for reads, which are safe to repeat. */
export async function tryTwice<T extends { error: unknown }>(read: () => PromiseLike<T>): Promise<T> {
  const first = await read();
  return worthRepeating(first) ? read() : first;
}

function worthRepeating(answer: { error: unknown; status?: unknown }): boolean {
  if (!answer.error) return false;
  // From the database. Its client already waits and repeats when it can't
  // connect (0) or is told to come back (503, 520); doing that twice would hold
  // the page for a quarter of a minute. A timed-out query (500) it gives up on.
  if (typeof answer.status === 'number') return answer.status >= 500 && ![503, 520].includes(answer.status);
  // From Auth. "Your session expired" will not change if we ask again.
  return authUnreachable(answer.error);
}

export const ACCOUNT_UNAVAILABLE = 'We couldn’t load your account. Please try again.';
/** Holds the cause. A page that stops on this error is written down as a crash too. */
export const ACCOUNT_PROBLEM = 'an account could not be loaded';

/** Log what failed, and build the error a page's "Try again" screen or an
 *  action's message shows for it. */
export function accountUnavailable(what: string, error: unknown): UserError {
  const { code, message } = (error ?? {}) as { code?: unknown; message?: unknown };
  console.error(`[auth] ${what} failed:`, redactOperationalText([code, message].filter(Boolean).join(' ') || error));
  reportProblem(ACCOUNT_PROBLEM, error);
  return new UserError(ACCOUNT_UNAVAILABLE);
}
