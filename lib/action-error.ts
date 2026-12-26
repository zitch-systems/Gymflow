// What a person sees when a server action or API route throws.
//
// Two kinds of thing are thrown. Some are written for the person who caused them
// ("Member not found in this gym."): those are UserErrors, and they are shown.
// Everything else is a fault, such as a missing setting, a dropped connection or
// a bug. Its text names our configuration or a provider's internals and helps
// nobody at a front desk, so it is logged and replaced with a retry prompt.
//
// Catching an error also used to hide it: these messages went to one person's
// screen and nowhere else, so nobody could find out afterwards what had failed.
// GymFlow's operators now get an email about them (lib/problem-alerts.ts).

import { unstable_rethrow } from 'next/navigation';
import { redactOperationalText } from '@/lib/operational-core';
import { reportProblem } from '@/lib/user-problem';

/** Throw this when the message is meant for the person using the app. */
export class UserError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'UserError';
  }
}

const GENERIC = 'Something went wrong. Please try again.';

/** The sentence to show for something caught in an action or route.
 *
 *  Rethrows Next's own control-flow errors first: requireStaff() and friends
 *  sign people out or send them to /verify by throwing a redirect, and a catch
 *  that swallows it leaves them on a page that says "NEXT_REDIRECT". */
export function actionError(e: unknown, fallback = GENERIC): string {
  unstable_rethrow(e);
  if (e instanceof UserError) return e.message;
  // The stack, because by now the message alone does not say which action failed.
  console.error('[action-error]', redactOperationalText(e instanceof Error ? e.stack ?? e.message : e));
  reportProblem('an action failed', e, { saw: fallback });
  return fallback;
}
