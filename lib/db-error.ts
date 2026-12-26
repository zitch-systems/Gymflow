// Turn a Postgres/PostgREST error into something a person can act on.
//
// Our own functions and triggers raise sentences about the gym's rules ("Only
// the gym owner …"). They use the same SQLSTATEs Postgres uses for its own
// refusals (42501, 22023, 23514 …), so the code cannot tell the two apart. The
// exact message can: OUR_MESSAGES maps each sentence a person can cause to what
// that person reads.
//
// Everything else is Postgres talking about constraints, policies and columns
// ("new row violates row-level security policy for table "gyms""). That tells a
// gym owner nothing and describes the schema to anyone reading the network tab,
// so it becomes a plain sentence chosen by code, and the original is logged.
//
// Adding a `raise exception` in a migration? Add its text here, or to the
// internal list in test/db-messages.test.ts if no person can ever cause it. That
// test reads the finished database and fails when a message is in neither.

import { redactOperationalText } from '@/lib/operational-core';
import { reportProblem } from '@/lib/user-problem';

type DbError = { message?: string | null; code?: string | null } | null | undefined;

const GENERIC = 'That could not be saved. Please try again.';

/** What people cause themselves: something typed twice, badly, or on a page that
 *  was left open. Any other refusal means a screen offered what the database
 *  won't take, and the operators hear of it. */
const THEIR_OWN = new Set(['23505', '23503', '22001', '22P02', '22003', '22007', '22008']);

export const OUR_MESSAGES: Readonly<Record<string, string>> = {
  // Gym settings
  'Only GymFlow can change this field.': 'Only GymFlow can change this. Contact support if it looks wrong.',
  'Only the gym owner or a platform admin may change this field.': 'Only the gym owner can change this.',

  // Members and staff
  'A membership link cannot be moved to another person or gym': 'A membership can’t be moved to another person or gym.',
  'Only the account holder can link their account to a gym': 'Only the account holder can join a gym with their account. Send them your join link.',
  'A staff link cannot be moved to another person or gym': 'A staff record can’t be moved to another person or gym.',
  'Staff are added from the Staff page, not by account id': 'Invite staff from the Staff page.',
  'Sign in to accept this invite': 'Sign in to accept this invite.',
  'Verified gym staff required': 'We couldn’t confirm you’re on this gym’s staff. Sign in again and retry.',
  'Verified gym administrator required': 'We couldn’t confirm you’re on this gym’s staff. Sign in again and retry.',
  'member is not active in this gym': 'This member isn’t active in your gym.',
  'Member is not eligible in this gym': 'This member isn’t active in your gym.',
  'health note exceeds 5000 characters': 'Health notes can be up to 5,000 characters.',
  'not permitted to manage this health note': 'You don’t have permission to change this health note.',
  'no permitted gym scope for legacy health note': 'You don’t have permission to change this health note.',

  // Payments, memberships and freezes
  'Record the payment with a receipt to grant membership dates': 'Record the payment with a receipt to change membership dates.',
  'A receipt reference and payment reason are required': 'Enter the receipt number and what the payment is for.',
  'This receipt was already used for a different payment': 'This receipt was already used for a different payment.',
  'Plan not available in this gym': 'That plan isn’t available at your gym. Choose another.',
  'Choose a membership plan': 'Choose a membership plan.',
  'Payment must match the chosen plan price; record partial payments without extending': 'To extend the membership, the amount must be the full price. Record a part payment without extending it.',
  'Invalid payment amount': 'Enter a valid payment amount.',
  'A private trainer can only be added to a plan that offers one': 'That plan doesn’t include a private trainer. Choose another plan or leave the trainer out.',
  'This member has no private trainer time left': 'This member has no private-trainer time left. You can choose a trainer once they pay for one.',
  'That trainer is not an active instructor at this gym': 'That trainer isn’t an active instructor at this gym. Choose another.',
  'Subscription not found in this gym': 'That membership wasn’t found at your gym. Reload the page.',
  'A freeze starts now; paused_at cannot be backdated': 'A freeze starts now. It can’t be backdated.',
  'Original purchased coverage is immutable': 'The dates a payment covers can’t be changed after it’s recorded.',

  // Auto-renewal
  'Active member link required': 'You’re not an active member of this gym.',
  'Active gym plan required': 'That plan is no longer available. Choose another.',
  'Invalid auto-renewal checkout': 'Auto-renew couldn’t be started for this plan. Reload the page and try again.',
  'Auto-renew is already on; confirm cancellation before starting again': 'Auto-renew is already on. Turn it off before starting again.',
  'An auto-renew checkout is already pending for another plan; contact the gym before switching': 'An auto-renew payment is already pending for another plan. Contact your gym before switching.',

  // Coaches
  'A session can only be booked for a member of this gym': 'A session can only be booked for a member of this gym.',
  'A session\'s gym, member, instructor and time cannot be changed': 'A session’s member, coach and time can’t be changed once it’s booked.',
  'Payout amount and destination cannot be changed': 'A payout’s amount and bank account can’t be changed once it’s requested.',

  // The gym's own bank accounts
  'That payout account is no longer saved': 'That account is no longer saved. Reload the page to see the current list.',

  // Classes
  'Booking member is not active in this gym': 'This member isn’t active in your gym.',
  'Not authorized to move this class booking': 'You don’t have permission to change this booking.',
  'Booking references an unknown class schedule': 'That class is no longer on the timetable. Reload the page.',
  'Booking does not match its class schedule': 'That booking no longer matches the timetable. Reload the page and try again.',
  'Invalid member class booking': 'That class can’t be booked right now. Reload the page and try again.',
  'Members may only cancel their own booking': 'You can only cancel your own booking.',

  // Check-in
  'Active gym membership is required for check-in': 'An active membership at this gym is needed to check in.',
  'Active subscription is required for check-in': 'An active membership is needed to check in.',
  'Current paid membership is required for check-in': 'An active membership is needed to check in.',
  'Current paid membership is required for entry code': 'An active membership is needed to get an entry code.',
  'Invalid self check-in state': 'We couldn’t check you in. Reload the page and try again.',
  'Members may only close their own open visit': 'We couldn’t check you out. Reload the page and try again.',
  'Invalid member check-in code': 'We couldn’t create an entry code. Reload the page and try again.',
  'Members may only invalidate their own unused code': 'We couldn’t replace your entry code. Reload the page and try again.',
  'Not authorized to change this check-in code': 'You don’t have permission to change this entry code.',

  // Notifications
  'Users may only mark their own notification as read': 'You can only mark your own notifications as read.',

  // GymFlow's own console
  'Verified platform administrator required': 'We couldn’t confirm you’re a GymFlow admin. Sign in again and retry.',
  'verified platform administrator required': 'We couldn’t confirm you’re a GymFlow admin. Sign in again and retry.',
  'Invalid account deletion transition': 'This request has already moved on. Reload the queue.',
  'Erasure, confirmation and completion evidence are required': 'Record the erasure, the confirmation and the evidence before completing this request.',
};

/** What a person should read for one of our own raised messages, or null when
 *  the error is not one of ours. */
export function ourDbMessage(error: DbError): string | null {
  const message = (error?.message ?? '').trim();
  return Object.hasOwn(OUR_MESSAGES, message) ? OUR_MESSAGES[message] : null;
}

export function friendlyDbError(error: DbError, fallback = GENERIC): string {
  const ours = ourDbMessage(error);
  if (ours) return ours;

  const code = error?.code ?? '';
  // Every other refusal is logged, including the ones with a plain sentence
  // below: an RLS refusal on a screen that should have worked is a bug report.
  console.error('[db-error]', JSON.stringify({
    code: code || null,
    message: redactOperationalText(error?.message ?? '', 500),
  }));
  if (!THEIR_OWN.has(code)) reportProblem('the database refused to save or read something', error);

  switch (code) {
    case '23505':
      return 'That already exists. Reload the page to see the current version.';
    case '23503':
      return 'Something this refers to no longer exists. Reload the page and try again.';
    case '42501':
      return 'You don’t have permission to do that.';
    case '23502':
    case '23514':
    case '22001':
    case '22P02':
    case '22003':
    case '22007':
    case '22008':
      return 'Some of the details aren’t valid. Check them and try again.';
  }
  return fallback;
}
