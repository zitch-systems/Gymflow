import 'server-only';
import { createAdminClient } from '@/lib/supabase/admin';
import { logAudit } from '@/lib/audit';
import { fmtDate } from '@/lib/format';
import type { EmailContent } from '@/lib/email';
import { sendPlatformEmail, platformAppUrl } from '@/lib/email/send';
import { getContact, type EmailContact } from '@/lib/email/recipients';
import { payoutCompleted, payoutFailed } from '@/lib/email/templates/platform';
import { isOtherTransferAttempt, shouldApplyTransferEvent } from '@/lib/paystack-event-state';
import { saveExtra } from '@/lib/load';
import { redactOperationalText } from '@/lib/operational-core';
import { captureServerEvent } from '@/lib/server-error';

// How an instructor payout ends, once Paystack knows. Completes the async half
// of lib/actions/payouts.ts payPayout():
//
//   transfer.success  → status 'paid'
//   transfer.failed   → back to 'requested' with a note, so staff can retry
//   transfer.reversed → back to 'requested' (the money came back)
//
// The webhook below and the reconciliation run (lib/reconcile.ts), which asks
// Paystack when no webhook came, both record the ending through settlePayout.
//
// Rows are matched by paystack_transfer_code (stored at initiation), with the
// reference `payout-<uuid>-<nonce>` as fallback for when the code was never
// saved.

type Json = Record<string, unknown>;
export type TransferResult = { ok: boolean; error?: string; permanent?: boolean };

type Admin = ReturnType<typeof createAdminClient>;

export const PAYOUT_COLUMNS = 'id, gym_id, instructor_id, amount, status, processed_at, paystack_transfer_code, paystack_transfer_reference, bank_name, account_number, gyms(name)';

export type PayoutRow = {
  id: string;
  gym_id: string;
  instructor_id: string;
  amount: number;
  status: string;
  processed_at: string | null;
  paystack_transfer_code: string | null;
  paystack_transfer_reference: string | null;
  bank_name: string | null;
  account_number: string | null;
  /** Embedded via instructor_payouts.gym_id → gyms. */
  gyms: { name: string | null } | null;
};

const TRANSFER_EVENTS = new Set(['transfer.success', 'transfer.failed', 'transfer.reversed']);

function str(v: unknown): string | null {
  return typeof v === 'string' && v.length ? v : null;
}

export function isTransferEvent(event: Json): boolean {
  return TRANSFER_EVENTS.has(str(event.event) ?? '');
}

// Locate the payout this event is about, by transfer code first and the
// `payout-<uuid>-<nonce>` reference second. The select carries the bank
// snapshot and the gym's name because the emails need both and neither is on
// the event — "your payout failed" that names neither the gym nor the account
// is unactionable.
async function findPayout(
  admin: Admin,
  transferCode: string | null,
  reference: string | null,
): Promise<{ ok: true; payout: PayoutRow | null } | { ok: false; error: string }> {
  const find = (column: 'paystack_transfer_code' | 'id', value: string) =>
    admin.from('instructor_payouts').select(PAYOUT_COLUMNS).eq(column, value).maybeSingle();
  if (transferCode) {
    const { data, error } = await find('paystack_transfer_code', transferCode);
    if (error) return { ok: false, error: error.message };
    if (data) return { ok: true, payout: data as PayoutRow };
  }
  const id = /^payout-([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})-/i.exec(reference ?? '')?.[1];
  if (id) {
    const { data, error } = await find('id', id);
    if (error) return { ok: false, error: error.message };
    if (data) return { ok: true, payout: data as PayoutRow };
  }
  return { ok: true, payout: null };
}

// Neither mail below may fail the webhook: Paystack retries a non-2xx, and a
// retry would re-run the state transition for a message that didn't send.
async function mailInstructor(
  admin: Admin,
  instructorId: string,
  build: (instructor: EmailContact) => EmailContent,
  template: string,
): Promise<void> {
  if (!process.env.RESEND_API_KEY) return;
  try {
    const instructor = await getContact(admin, instructorId);
    if (!instructor?.email) return;
    await sendPlatformEmail({ to: instructor.email, ...build(instructor), template });
  } catch (e) {
    // The in-app row above is the system of record.
    console.error(`[payout] ${template} email not sent:`, redactOperationalText((e as Error).message, 300));
  }
}

/** What became of a transfer. `never_sent`: Paystack never received it. */
export type TransferOutcome = 'success' | 'failed' | 'reversed' | 'never_sent';

// Shown to the gym and the instructor. Paystack gives no usable reason: the
// `reason` on a transfer is the text we sent with it.
const WHY: Record<Exclude<TransferOutcome, 'success'>, string> = {
  failed: 'The transfer didn’t go through.',
  reversed: 'The bank sent the money back.',
  never_sent: 'The transfer didn’t start, so no money moved.',
};

const CAN_LEAVE: Record<TransferOutcome, string[]> = {
  success: ['approved', 'requested'],
  failed: ['approved'],
  reversed: ['approved', 'paid'],
  never_sent: ['approved'],
};

/**
 * Record how a payout ended and tell the instructor.
 *
 * The change of status IS the lock. Guarding on the prior status and asking for
 * the changed rows back means exactly one caller, the webhook or the
 * reconciliation run, makes the change and sends the message. Setting a row to
 * 'paid' twice is harmless; telling someone their money arrived twice is not.
 */
export async function settlePayout(
  admin: Admin,
  payout: PayoutRow,
  outcome: TransferOutcome,
  { reference, audit }: { reference: string | null; audit: string },
): Promise<{ ok: true; changed: boolean } | { ok: false; error: string }> {
  let change = admin.from('instructor_payouts')
    .update(outcome === 'success'
      ? { status: 'paid', processed_at: new Date().toISOString(), notes: null }
      // Cleared so the next payPayout starts a fresh transfer.
      : { status: 'requested', paystack_transfer_code: null, paystack_transfer_reference: null, notes: WHY[outcome] })
    .eq('id', payout.id)
    .in('status', CAN_LEAVE[outcome]);
  // A reopened payout can be paid again, so only end the attempt we were asked
  // about: staff may have started a newer one since this row was read.
  if (outcome !== 'success') {
    change = payout.paystack_transfer_reference
      ? change.eq('paystack_transfer_reference', payout.paystack_transfer_reference)
      : change.is('paystack_transfer_reference', null);
  }
  const { data: moved, error } = await change.select('id');
  if (error) return { ok: false, error: error.message };
  if (!moved || moved.length === 0) return { ok: true, changed: false };

  const amount = `₦${Number(payout.amount).toLocaleString('en-NG')}`;
  const shared = {
    gymName: payout.gyms?.name ?? 'your gym',
    amountNaira: Number(payout.amount),
    bankName: payout.bank_name,
    last4: (payout.account_number ?? '').slice(-4),
  };
  // Nobody told the instructor about a transfer that never started.
  if (outcome === 'success') {
    await saveExtra('the notice “Payout completed”', admin.from('notifications').insert({
      gym_id: payout.gym_id, user_id: payout.instructor_id, type: 'payment', channel: 'in_app',
      title: 'Payout completed', body: `${amount} has landed in your bank account.`,
    }));
    await mailInstructor(admin, payout.instructor_id, (instructor) => payoutCompleted({
      ...shared, instructorName: instructor.fullName,
      paidDate: fmtDate(new Date().toISOString()), reference,
      earningsUrl: platformAppUrl('/coach/earnings'),
    }), 'payout_completed');
  } else if (outcome !== 'never_sent') {
    await saveExtra('the notice “Payout delayed”', admin.from('notifications').insert({
      gym_id: payout.gym_id, user_id: payout.instructor_id, type: 'warning', channel: 'in_app',
      title: 'Payout delayed', body: `Your ${amount} payout didn’t reach your bank. ${WHY[outcome]} Check your bank details with the gym, who can send it again.`,
    }));
    await mailInstructor(admin, payout.instructor_id, (instructor) => payoutFailed({
      ...shared, instructorName: instructor.fullName, reason: WHY[outcome],
      payoutSettingsUrl: platformAppUrl('/coach/payouts'),
    }), 'payout_failed');
  }

  void logAudit({
    action: audit, table: 'instructor_payouts',
    gymId: payout.gym_id, recordId: payout.id,
    values: { amount: payout.amount, instructor_id: payout.instructor_id, transfer_code: payout.paystack_transfer_code, reference, outcome },
  });
  return { ok: true, changed: true };
}

export async function handleTransferEvent(event: Json): Promise<TransferResult> {
  const name = str(event.event) ?? '';
  const data = (event.data as Json) ?? {};
  const transferCode = str(data.transfer_code);
  const reference = str(data.reference);

  let admin: Admin;
  try { admin = createAdminClient(); } catch (e) { return { ok: false, error: (e as Error).message }; }

  const found = await findPayout(admin, transferCode, reference);
  // Not "no such payout": we couldn't look. Paystack must send it again.
  if (!found.ok) return { ok: false, error: found.error };
  const { payout } = found;
  if (!payout) {
    // Not one of ours (e.g. a manual dashboard transfer) — ack so Paystack
    // stops resending; nothing to update.
    console.warn(`[transfer] no payout row for ${name} (${transferCode ?? reference ?? 'no id'})`);
    return { ok: true };
  }

  // The reference fallback intentionally finds a row whose transfer code was
  // never saved. Once a newer attempt is on the row, however, an old event must
  // not mutate it. The same guard prevents a delayed failure from regressing a
  // paid row to requested.
  const ids = {
    currentTransferCode: payout.paystack_transfer_code, eventTransferCode: transferCode,
    currentReference: payout.paystack_transfer_reference, eventReference: reference,
  };
  if (!shouldApplyTransferEvent({ event: name, currentStatus: payout.status, ...ids })) {
    console.warn(`[transfer] ignored stale transition ${name} for payout ${payout.id}`);
    // Money for an attempt we had given up on, while another one is on the row.
    if (name === 'transfer.success' && isOtherTransferAttempt(ids)) {
      await captureServerEvent('an instructor payout may have been paid twice', {
        gymId: payout.gym_id, reference: reference ?? transferCode ?? undefined, source: 'payout',
        error: `payout ${payout.id} is already on another transfer`,
      });
    }
    return { ok: true };
  }

  const outcome = name.slice('transfer.'.length) as 'success' | 'failed' | 'reversed';
  const settled = await settlePayout(admin, payout, outcome, { reference, audit: name.replace('.', '_') });
  return settled.ok ? { ok: true } : settled;
}
