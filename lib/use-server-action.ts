'use client';

import { useActionState, useMemo, useState } from 'react';
import { reportBrowserProblem } from '@/lib/report-browser-problem';
import { unstable_isUnrecognizedActionError, unstable_rethrow } from 'next/navigation';

// A server action can fail before it answers: no signal, a gateway timeout, a
// page left open while a new version went out. React hands an error like that
// to the error page, which replaced the whole screen and threw away everything
// typed into the form. Every action in the browser goes through this file, so
// it comes back as an ordinary `error` on the form instead.

/** What an action that never answered looks like to the code that called it. */
export type Unanswered = { ok: false; error: string; code?: undefined };

export type ActionOptions = {
  /** Repeating this could do it twice (a second expense, a second message).
   *  When we can't tell whether it arrived, say to check first. */
  notTwice?: boolean;
};

const OFFLINE = 'You’re offline. Connect to the internet, then try again.';
const UNREACHABLE = 'We couldn’t reach GymFlow. Check your connection and try again.';
const UNSURE = 'The connection dropped, so we can’t tell whether this went through. Check before you try again.';
const UPDATED = 'GymFlow was updated while this page was open. Refresh the page, then try again.';
const FAILED = 'Something went wrong on our side. Please try again.';

/** The sentence for an action that threw. Redirects and not-found aren't
 *  failures: they are rethrown for Next to act on. */
export function unansweredMessage(e: unknown, { notTwice = false, wasOffline = false }: ActionOptions & { wasOffline?: boolean } = {}): string {
  unstable_rethrow(e);
  if (unstable_isUnrecognizedActionError(e)) return UPDATED;
  // Nothing left the device, so nothing can have been done.
  if (wasOffline) return OFFLINE;
  if (notTwice) return UNSURE;
  // fetch rejects with a TypeError when no answer came back. Anything else is
  // an answer we couldn't use: an error on the server, or a gateway's page.
  return e instanceof TypeError ? UNREACHABLE : FAILED;
}

async function attempt<T>(run: () => Promise<T>, options?: ActionOptions): Promise<{ answer: T } | { failed: string }> {
  const wasOffline = typeof navigator !== 'undefined' && navigator.onLine === false;
  try {
    return { answer: await run() };
  } catch (e) {
    const failed = unansweredMessage(e, { ...options, wasOffline });
    // A TypeError is a lost connection, and an old page only needs a refresh.
    if (!wasOffline && !(e instanceof TypeError) && failed !== UPDATED) reportBrowserProblem('action', e);
    return { failed };
  }
}

/** Call a server action from an event handler:
 *
 *    const res = await callAction(() => remindMember(id));
 *    if (!res.ok) setError(res.error);
 */
export async function callAction<T>(run: () => Promise<T>, options?: ActionOptions): Promise<T | Unanswered> {
  const r = await attempt(run, options);
  return 'failed' in r ? { ok: false, error: r.failed } : r.answer;
}

/** useActionState for a server action. Use it for every form. */
export function useServerAction<S extends { error: string | null }>(
  action: (prev: S, formData: FormData) => Promise<S>,
  initial: S,
  options?: ActionOptions,
) {
  const notTwice = options?.notTwice;
  const [blank] = useState(initial);
  const run = useMemo(() => {
    // While rendering on the server, React needs the action itself: that is
    // what lets the form post before its code has loaded.
    if (typeof window === 'undefined') return action;
    return async (prev: S, formData: FormData): Promise<S> => {
      const r = await attempt(() => action(prev, formData), { notTwice });
      return 'failed' in r ? { ...blank, error: r.failed } : r.answer;
    };
  }, [action, blank, notTwice]);
  return useActionState(run as (prev: Awaited<S>, formData: FormData) => Promise<S>, blank as Awaited<S>);
}

/** The newest of several actions' answers, for buttons that share one message
 *  line. Showing the first one with an error left "This member is suspended" on
 *  screen after they had been reactivated. */
export function useNewest<S>(...answers: S[]): S {
  const [seen, setSeen] = useState(answers);
  const [newest, setNewest] = useState(answers[0]);
  const changed = answers.find((answer, i) => answer !== seen[i]);
  if (changed === undefined) return newest;
  setSeen(answers);
  setNewest(changed);
  return changed;
}
