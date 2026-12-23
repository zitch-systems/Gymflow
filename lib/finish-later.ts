import { after } from 'next/server';

/** Keep the server up until `work` is done, for work that nothing waits for.
 *
 *  The host may suspend a function as soon as its response has gone out, and
 *  whatever was still running is lost without a word. That is how an action
 *  could succeed and leave no trace in the audit log. */
export function finishLater(work: Promise<unknown>): void {
  try {
    after(work);
  } catch { /* not inside a request, such as a script or a test: nothing gets suspended */ }
}
