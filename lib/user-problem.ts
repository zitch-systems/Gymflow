import 'server-only';
import { headers } from 'next/headers';
import { finishLater } from '@/lib/finish-later';
import type { VerifyResult } from '@/lib/paystack';
import { whoIsAsking, type Asking } from '@/lib/request-person';
import { captureServerEvent } from '@/lib/server-error';

// Someone at a gym, or one of its members, was just told that something failed.
//
// They saw a sentence and we had a log line nobody reads. This writes it down
// with the gym and the kind of person, and lib/problem-alerts.ts emails it to
// GymFlow's operators. What people cause themselves (a wrong password, a missing
// field, a closed checkout) isn't a problem and doesn't come here.

export type ProblemDetails = Asking & {
  userId?: string;
  /** A payment, subscription or similar to look up. */
  reference?: string | null;
  /** The sentence they read. */
  saw?: string;
};

/** What lib/report-browser-problem.ts sends us, as the operators read it. */
export const BROWSER_PROBLEMS: Readonly<Record<string, string>> = {
  page: 'a page broke in the browser',
  action: 'a button or form got no usable answer',
};

/** Charges Paystack makes by itself. lib/problem-alerts.ts leaves the same charge
 *  out of its list of declined payments. */
export const AUTOMATIC_PAYMENT = {
  member: 'a member’s automatic payment failed',
  gym: 'a gym’s payment for GymFlow failed',
} as const;

const textOf = (reason: unknown): string => {
  if (typeof reason === 'string') return reason;
  const { code, message } = (reason ?? {}) as { code?: unknown; message?: unknown };
  return [code, message].filter(Boolean).join(' ') || 'no reason given';
};

/** The same failure for two people differs only in ids. */
const withoutIds = (text: string) => text.replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f-]{22}/gi, '…');

/** Write it down for the operators. Doesn't throw, and nothing has to wait for it. */
export function reportProblem(what: string, reason: unknown, details: ProblemDetails = {}): void {
  finishLater(record(what, reason, details).catch(() => {}));
}

async function record(what: string, reason: unknown, { reference, saw, ...known }: ProblemDetails): Promise<void> {
  // Asked for before anything is awaited: Next only answers during the request.
  const request = await (async () => headers())().catch(() => null);
  const asking = await whoIsAsking((name) => request?.get(name), known);
  await captureServerEvent(what, {
    ...asking,
    error: withoutIds(textOf(reason)) + (saw ? ` (they saw: “${saw}”)` : ''),
    // These close by themselves after a quiet week. A payment stays open until someone has looked.
    ...(reference ? { reference } : { trigger: 'person' }),
  });
}

/** Our own limits turned someone away. Often that is a real person: a gym's whole
 *  floor can share one internet address. Answers with the sentence they read. */
export function lockedOut(doing: 'signing in' | 'signing up' | 'resetting a password', why: string, saw: string, details: ProblemDetails = {}): string {
  reportProblem(`someone is locked out of ${doing}`, why, { ...details, saw });
  return saw;
}

/** After checkout: Paystack couldn't say whether the money moved. Payments that
 *  were declined are read from Paystack's own list (lib/problem-alerts.ts). */
export function reportUnverified(v: VerifyResult, reference: string, details: Asking = {}): void {
  if (v.ok || v.definiteFailure) return;
  reportProblem('a payment could not be checked with Paystack', v.error, { ...details, reference });
}

/** The money was taken and what it pays for wasn't given. */
export function reportNotApplied(what: string, v: Extract<VerifyResult, { ok: true }>, reason: string | undefined, details: Asking = {}): void {
  const gymId = typeof v.metadata?.gym_id === 'string' ? v.metadata.gym_id : undefined;
  reportProblem(what, reason, { gymId, ...details, reference: v.reference });
}
