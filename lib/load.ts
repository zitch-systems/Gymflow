import 'server-only';
import { redactOperationalText } from '@/lib/operational-core';
import { reportProblem } from '@/lib/user-problem';

// A page that could not read its data has to say so.
//
// Supabase does not throw when a query fails: it returns `{ data: null, error }`.
// Pages that looked only at `data` turned every failure into an answer. A gym
// with hundreds of payments read "no payments yet", a real member was "not
// found", and Settings showed made-up opening hours whose Save button would have
// written them over the real ones.
//
// Reading through these throws instead, which shows the area's error page. Its
// "Try again" reads everything afresh. The cause goes to the server log: Next.js
// never shows a server error's text to visitors.
//
// The same goes for code that isn't a page. A payment event whose lookup failed
// used to be marked as done, and an action told people their membership didn't
// exist. There the caller catches the failure and answers "try again".

type Failure = { code?: unknown; message?: unknown; details?: unknown };

function failureOf(result: unknown): Failure | null {
  if (!result || typeof result !== 'object' || !('error' in result)) return null;
  return (result as { error: Failure | null }).error || null;
}

/** The cause, for the log. A count-only query fails without a word of
 *  explanation, so its HTTP status has to do. */
function causeOf(result: unknown): string {
  const { code, message } = failureOf(result) ?? {};
  const said = [code, message].filter(Boolean).join(' ');
  return redactOperationalText(said || `HTTP ${(result as { status?: unknown }).status ?? 'status unknown'}`, 500);
}

/** One read the caller can't do without. */
export async function load<T>(read: PromiseLike<T>): Promise<T> {
  const result = await read;
  if (failureOf(result)) throw new Error(`could not read the data: ${causeOf(result)}`);
  return result;
}

/** Promise.all for reads the caller can't do without. Anything in the list that
 *  isn't a query result is passed through. */
export async function loadAll<T extends readonly unknown[] | []>(reads: T): Promise<{ -readonly [K in keyof T]: Awaited<T[K]> }> {
  const results = await Promise.all(reads);
  results.forEach((result, i) => {
    if (failureOf(result)) throw new Error(`could not read the data (${i + 1} of ${results.length}): ${causeOf(result)}`);
  });
  return results;
}

/** One page of a list, from a query that also asks for the exact total.
 *
 *  Asking for the total changes what happens past the end of the list: the API
 *  refuses the page (PGRST103) where it would otherwise send no rows. That is an
 *  old link, or a list that has got shorter since, and not a failure. It comes
 *  back as no rows and the real total, so the page can go to the last one. */
export async function loadPage<Row>(
  read: PromiseLike<{ data: Row[] | null; count: number | null; error: Failure | null }>,
): Promise<{ rows: Row[]; total: number }> {
  const result = await read;
  if (result.error?.code === 'PGRST103') {
    return { rows: [], total: Number(/only (\d+) rows/.exec(String(result.error.details))?.[1] ?? 0) };
  }
  const { data, count } = await load(Promise.resolve(result));
  return { rows: data ?? [], total: count ?? 0 };
}

/** A read the result is still right without, such as an unread badge. A failure
 *  is logged and comes back as null, so the caller can tell "none" from "we
 *  couldn't find out" and leave the thing out instead of giving a wrong answer. */
export async function loadExtra<T>(what: string, read: PromiseLike<T>): Promise<T | null> {
  const result = await read;
  if (!failureOf(result)) return result;
  console.error(`[load] ${what} could not be read:`, causeOf(result));
  reportProblem(`${what} could not be read`, causeOf(result));
  return null;
}

// Writes fail the same quiet way. "Stop sending me reminders" and "sign me out"
// both answered "Done" when nothing had been saved.

/** One write that has to happen before anyone is told it did. */
export async function save<T>(write: PromiseLike<T>): Promise<T> {
  const result = await write;
  if (failureOf(result)) throw new Error(`could not save the data: ${causeOf(result)}`);
  return result;
}

/** A write that follows something already done, such as a notice about a settled
 *  payment. A failure is logged and never undoes that. True when it was saved. */
export async function saveExtra(what: string, write: PromiseLike<unknown>): Promise<boolean> {
  const result = await write;
  if (!failureOf(result)) return true;
  console.error(`[load] ${what} could not be saved:`, causeOf(result));
  reportProblem(`${what} could not be saved`, causeOf(result));
  return false;
}
