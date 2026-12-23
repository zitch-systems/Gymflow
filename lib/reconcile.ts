import 'server-only';
import { createAdminClient } from '@/lib/supabase/admin';
import { listTransactionsPage, getTransfer, getSubaccount, updateSubaccountCommission } from '@/lib/paystack';
import { missingLocally, unknownAtPaystack, chunk, planGymSplitFix, type SubaccountLookupStatus } from '@/lib/reconcile-core';
import { createAccountSubaccount, switchPayoutAccount, PAYOUT_ACCOUNT_COLUMNS, type PayoutAccount } from '@/lib/payout-sync';
import { logAudit } from '@/lib/audit';
import { alertGymPayoutChanged } from '@/lib/payout-alerts';
import { captureServerEvent } from '@/lib/server-error';
import { PAYOUT_COLUMNS, settlePayout, type PayoutRow, type TransferOutcome } from '@/lib/transfer-fulfill';
import { enqueueReconciledCharges } from '@/lib/webhook-recovery';

// Daily Paystack ↔ DB reconciliation (called from the cron). Webhooks are the
// primary delivery channel and Paystack retries them, but retries are finite —
// a sustained outage silently drops money events. This sweep is the backstop:
//
//   1. Charges: every successful Paystack charge in the window must exist in
//      payments or platform_payments (by paystack_reference). Misses are
//      audit-logged + sent to Sentry — flagged for a human, NOT auto-fulfilled
//      (routing a stale charge through the wrong fulfillment path unattended
//      is riskier than a superadmin acting on the audit entry).
//   2. Local sanity: recent local rows with a real (non-MANUAL-*) reference
//      should appear in the same Paystack window.
//   3. Stuck payouts: rows in 'approved' whose transfer.success/failed webhook
//      never arrived, or whose transfer we never got an answer to, are resolved
//      by asking Paystack what became of it.
//   4. Gym splits: a gym's stored paystack_subaccount_code can stop resolving
//      at Paystack (created under a different key/mode, or deleted there), or
//      its live percentage_charge can drift from platform_commission_pct
//      (setGymCommission writes the DB first and pushes to Paystack second, by
//      design — see that function — so a Paystack rejection leaves the two out
//      of sync). Checked gyms are flagged (or cleared) via
//      gyms.paystack_sync_error / paystack_sync_checked_at. Gyms on a FIXED
//      commission are swept identically — their percentage is still the live
//      fallback on the subaccount, so it is still the thing to keep in sync.
//      See planGymSplitFix for why this needs no mode awareness.

type Admin = ReturnType<typeof createAdminClient>;

export type ReconcileSummary = {
  ran: boolean;
  checked: number;
  missingLocally: number;
  unknownAtPaystack: number;
  payoutsResolved: number;
  gymSplitsFixed: number;
  complete?: boolean;
  phase?: 'provider' | 'local';
  error?: string;
};

const LOG_CAP = 25; // per-run audit-entry cap so a systemic outage can't flood audit_logs
const PROVIDER_PAGES_PER_RUN = 4;
const LOCAL_PAGES_PER_RUN = 5;
const PAGE_SIZE = 200;
const GYM_SPLIT_RECHECK_MS = 7 * 24 * 60 * 60 * 1000; // revisit every subaccount gym at least weekly
const GYM_SPLIT_CAP = 25; // bounded — each candidate costs a Paystack round-trip, shares the cron's 60s budget

type ReconcileCursor = {
  from: string;
  to: string;
  phase: 'provider' | 'local';
  providerPage: number;
  localTable: 'payments' | 'platform_payments';
  localAfterId: string | null;
};

async function readReconcileCursor(admin: Admin): Promise<ReconcileCursor> {
  const { data, error } = await admin.from('operational_job_state')
    .select('cursor, watermark').eq('job_name', 'paystack_reconciliation').maybeSingle();
  if (error) throw new Error(`could not read reconciliation checkpoint: ${error.message}`);
  const row = data as unknown as { cursor?: Partial<ReconcileCursor>; watermark?: string | null } | null;
  const cursor = row?.cursor;
  if (cursor?.from && cursor?.to && (cursor.phase === 'provider' || cursor.phase === 'local')) {
    return {
      from: cursor.from,
      to: cursor.to,
      phase: cursor.phase,
      providerPage: Math.max(1, Number(cursor.providerPage ?? 1)),
      localTable: cursor.localTable === 'platform_payments' ? 'platform_payments' : 'payments',
      localAfterId: typeof cursor.localAfterId === 'string' ? cursor.localAfterId : null,
    };
  }
  // The initial pass deliberately starts before Paystack existed. It may take
  // several bounded invocations, but there is no hidden 48-hour launch gap.
  return {
    from: row?.watermark ?? '2000-01-01T00:00:00.000Z',
    to: new Date(Date.now() - 5 * 60_000).toISOString(),
    phase: 'provider',
    providerPage: 1,
    localTable: 'payments',
    localAfterId: null,
  };
}

async function saveReconcileCursor(admin: Admin, cursor: ReconcileCursor, watermark?: string): Promise<void> {
  const now = new Date().toISOString();
  const { error } = await admin.from('operational_job_state').upsert({
    job_name: 'paystack_reconciliation', cursor,
    ...(watermark ? { watermark } : {}),
    last_heartbeat_at: now, updated_at: now,
  } as never, { onConflict: 'job_name' });
  if (error) throw new Error(`could not save reconciliation checkpoint: ${error.message}`);
}

export async function reconcilePayments(admin: Admin): Promise<ReconcileSummary> {
  const cursor = await readReconcileCursor(admin);
  let checked = 0;
  let missingCount = 0;
  let unknownCount = 0;

  if (cursor.phase === 'provider') {
    for (let pass = 0; pass < PROVIDER_PAGES_PER_RUN; pass++) {
      const listed = await listTransactionsPage({
        from: new Date(cursor.from), to: new Date(cursor.to), status: 'success',
        page: cursor.providerPage, perPage: PAGE_SIZE,
      });
      if (!listed.ok) return { ran: false, checked, missingLocally: missingCount, unknownAtPaystack: 0, payoutsResolved: 0, gymSplitsFixed: 0, phase: 'provider', error: listed.error };

      const paystackRefs = listed.transactions.map((t) => t.reference);
      checked += paystackRefs.length;
      if (listed.transactions.length) {
        const { error: seenError } = await admin.from('paystack_reconciliation_refs').upsert(
          listed.transactions.map((t) => ({ reference: t.reference, paid_at: t.paidAt, observed_at: new Date().toISOString() })) as never,
          { onConflict: 'reference' },
        );
        if (seenError) throw new Error(`could not persist provider references: ${seenError.message}`);
      }

      const localRefs = new Set<string>();
      for (const slice of chunk(paystackRefs, 150)) {
        const [{ data: mem, error: memError }, { data: plat, error: platError }] = await Promise.all([
          admin.from('payments').select('paystack_reference').in('paystack_reference', slice),
          admin.from('platform_payments').select('paystack_reference').in('paystack_reference', slice),
        ]);
        if (memError || platError) throw new Error(`local reference lookup failed: ${(memError ?? platError)?.message}`);
        for (const r of mem ?? []) if (r.paystack_reference) localRefs.add(r.paystack_reference);
        for (const r of plat ?? []) if (r.paystack_reference) localRefs.add(r.paystack_reference);
      }

      const missing = missingLocally(paystackRefs, localRefs);
      missingCount += missing.length;
      if (missing.length) {
        await enqueueReconciledCharges(admin, missing);
        for (const ref of missing.slice(0, LOG_CAP)) {
          void logAudit({ action: 'reconciliation_missing_payment', table: 'payments', values: { paystack_reference: ref } });
        }
        await captureServerEvent('reconciliation: Paystack charges missing locally', { count: missing.length, reference: missing[0] });
      }

      cursor.providerPage++;
      if (listed.complete) {
        cursor.phase = 'local';
        cursor.localTable = 'payments';
        cursor.localAfterId = null;
        await saveReconcileCursor(admin, cursor);
        break;
      }
      await saveReconcileCursor(admin, cursor);
    }
    if (cursor.phase === 'provider') {
      return { ran: true, checked, missingLocally: missingCount, unknownAtPaystack: 0, payoutsResolved: 0, gymSplitsFixed: 0, complete: false, phase: 'provider' };
    }
  }

  for (let pass = 0; pass < LOCAL_PAGES_PER_RUN; pass++) {
    const table = cursor.localTable;
    let query = admin.from(table).select('id, paystack_reference')
      .gte('created_at', cursor.from).lte('created_at', cursor.to)
      .not('paystack_reference', 'is', null).order('id', { ascending: true }).limit(PAGE_SIZE);
    if (cursor.localAfterId) query = query.gt('id', cursor.localAfterId);
    const { data, error } = await query;
    if (error) throw new Error(`could not page ${table}: ${error.message}`);
    const rows = (data ?? []) as Array<{ id: string; paystack_reference: string | null }>;
    const refs = rows.map((r) => r.paystack_reference).filter((r): r is string => Boolean(r));
    const seen = new Set<string>();
    for (const slice of chunk(refs, 150)) {
      const { data: known, error: knownError } = await admin.from('paystack_reconciliation_refs')
        .select('reference').in('reference', slice);
      if (knownError) throw new Error(`could not compare local references: ${knownError.message}`);
      for (const row of (known ?? []) as unknown as Array<{ reference: string }>) seen.add(row.reference);
    }
    const unknown = unknownAtPaystack(refs, seen);
    unknownCount += unknown.length;
    for (const ref of unknown.slice(0, LOG_CAP)) {
      void logAudit({ action: 'reconciliation_unknown_reference', table, values: { paystack_reference: ref } });
    }
    if (unknown.length) await captureServerEvent('reconciliation: local references unknown at Paystack', { count: unknown.length, reference: unknown[0] });

    if (rows.length === PAGE_SIZE) {
      cursor.localAfterId = rows[rows.length - 1].id;
      await saveReconcileCursor(admin, cursor);
      continue;
    }
    if (table === 'payments') {
      cursor.localTable = 'platform_payments';
      cursor.localAfterId = null;
      await saveReconcileCursor(admin, cursor);
      continue;
    }

    const completedTo = cursor.to;
    const next: ReconcileCursor = {
      from: completedTo,
      to: new Date(Date.now() - 5 * 60_000).toISOString(),
      phase: 'provider', providerPage: 1, localTable: 'payments', localAfterId: null,
    };
    await saveReconcileCursor(admin, next, completedTo);
    const stale = new Date(Date.now() - 14 * 86_400_000).toISOString();
    const { error: tidyError } = await admin.from('paystack_reconciliation_refs').delete().lt('observed_at', stale);
    if (tidyError) console.error('[reconcile] old references could not be cleared:', tidyError.message);
    return { ran: true, checked, missingLocally: missingCount, unknownAtPaystack: unknownCount, payoutsResolved: 0, gymSplitsFixed: 0, complete: true, phase: 'local' };
  }

  return { ran: true, checked, missingLocally: missingCount, unknownAtPaystack: unknownCount, payoutsResolved: 0, gymSplitsFixed: 0, complete: false, phase: 'local' };
}

const HOUR_MS = 60 * 60 * 1000;

// Paystack's final answers. 'abandoned' is an approval code nobody entered in
// time; 'blocked' and 'rejected' were turned down. No money moved in any of
// them. 'pending', 'queued', 'otp' and 'received' are still in progress.
const TRANSFER_ENDINGS: Record<string, TransferOutcome> = {
  success: 'success', reversed: 'reversed',
  failed: 'failed', abandoned: 'failed', blocked: 'failed', rejected: 'failed',
};

/** What became of a payout's transfer, or null while Paystack can't say. */
async function transferOutcome(p: PayoutRow): Promise<{ outcome: TransferOutcome | null; detail: string }> {
  const code = p.paystack_transfer_code;
  const reference = p.paystack_transfer_reference;
  // payPayout saves the reference before it asks Paystack for anything, so with
  // neither of these it stopped before any money could move.
  if (!code && !reference) return { outcome: 'never_sent', detail: 'no transfer was started' };
  const tr = await getTransfer(code ? { code } : { reference: reference as string });
  if (!tr.ok) return { outcome: tr.neverReceived ? 'never_sent' : null, detail: tr.error };
  return { outcome: TRANSFER_ENDINGS[tr.status] ?? null, detail: `Paystack says "${tr.status}"` };
}

// Resolve payouts stuck in 'approved': the confirmation webhook never landed, or
// Paystack's answer to the transfer itself was lost.
export async function reconcilePayouts(admin: Admin): Promise<number> {
  const { data, error } = await admin.from('instructor_payouts')
    .select(PAYOUT_COLUMNS)
    .eq('status', 'approved')
    .lt('processed_at', new Date(Date.now() - HOUR_MS).toISOString()) // give the webhook an hour
    .order('processed_at')
    .limit(20); // bounded — each row costs a Paystack round-trip
  if (error) throw new Error(`payouts in progress could not be read: ${error.message}`);

  let resolved = 0;
  for (const p of (data ?? []) as PayoutRow[]) {
    const { outcome, detail } = await transferOutcome(p);
    const reference = p.paystack_transfer_reference ?? p.paystack_transfer_code;
    if (outcome) {
      const done = await settlePayout(admin, p, outcome, {
        reference, audit: outcome === 'success' ? 'payout_reconciled_paid' : 'payout_reconciled_reopened',
      });
      if (done.ok && done.changed) resolved++;
      if (!done.ok) console.error(`[reconcile] payout ${p.id} could not be settled: ${done.error}`);
    } else if (p.processed_at && Date.now() - new Date(p.processed_at).getTime() > 24 * HOUR_MS) {
      // Until someone looks, the instructor has no money and cannot ask again.
      await captureServerEvent('an instructor payout is still unconfirmed after a day', {
        gymId: p.gym_id, reference: reference ?? undefined, source: 'payout', error: detail,
      });
    }
  }
  return resolved;
}

type GymSplitCandidate = {
  id: string;
  name: string | null;
  paystack_subaccount_code: string | null;
  platform_commission_pct: number | string | null;
};

// Gyms whose Paystack split needs (re)checking this run: ones a previous push
// already flagged as failing, plus — oldest-checked first — any gym with a
// subaccount that hasn't been verified in a week. The second half is what
// catches a gym that went stale silently, with no commission edit ever
// re-triggering the push that would have flagged it.
async function gymSplitCandidates(admin: Admin): Promise<GymSplitCandidate[]> {
  const staleBefore = new Date(Date.now() - GYM_SPLIT_RECHECK_MS).toISOString();
  const { data, error } = await admin.from('gyms')
    .select('id, name, paystack_subaccount_code, platform_commission_pct')
    .not('paystack_subaccount_code', 'is', null)
    .or(`paystack_sync_error.not.is.null,paystack_sync_checked_at.is.null,paystack_sync_checked_at.lt.${staleBefore}`)
    .order('paystack_sync_checked_at', { ascending: true, nullsFirst: true })
    .limit(GYM_SPLIT_CAP);
  // "No gym needs checking" and "we couldn't look" must not read the same: the
  // second would leave a broken payout connection with nobody the wiser.
  if (error) throw new Error(`gyms to check could not be read: ${error.message}`);
  return (data ?? []) as unknown as GymSplitCandidate[];
}

// `expectedPct`, when given, guards this write the same way reconcilePayouts
// guards its own state transitions with `.eq('status','approved')`: it only
// applies if platform_commission_pct still matches the value this run last
// acted on. Pass it whenever the write is declaring "this gym is in sync" —
// if a human edit (setGymCommission) landed a new rate in the gap between our
// read and this write, that declaration would be stale, so the row-affected
// check quietly no-ops instead of certifying a rate we didn't verify.
// Omit it for failure writes, where recording the error is correct regardless
// of a concurrent rate change.
async function markGymSplitChecked(admin: Admin, gymId: string, error: string | null, expectedPct?: number): Promise<void> {
  let q = admin.from('gyms').update({
    paystack_sync_error: error,
    paystack_sync_checked_at: new Date().toISOString(),
  } as never).eq('id', gymId);
  if (expectedPct != null) q = q.eq('platform_commission_pct', expectedPct);
  const { error: writeError } = await q;
  // Only the note is lost: the gym stays on the list and is checked again.
  if (writeError) console.error(`[reconcile] gym ${gymId}: the result of its bank check could not be saved:`, writeError.message);
}

// Recreate a gym's subaccount when the stored code no longer resolves at
// Paystack, reusing the exact create step the owner's payout settings use
// (lib/payout-sync.ts) rather than a second implementation. `staleCode` guards
// a race: if the active payout account's code has already moved off it since
// this run looked it up — a concurrent sweep, or a human re-editing payouts —
// this uses whatever is there now instead of creating a second subaccount.
async function recreateGymSubaccount(
  admin: Admin, gymId: string, gymName: string, staleCode: string, dbPct: number,
): Promise<{ ok: true; subaccountCode: string } | { ok: false; error: string }> {
  const { data, error } = await admin.from('gym_payout_accounts')
    .select(PAYOUT_ACCOUNT_COLUMNS)
    .eq('gym_id', gymId).eq('is_active', true).maybeSingle();
  if (error) return { ok: false, error: `The gym’s payout account could not be read: ${error.message}` };
  const account = data as unknown as PayoutAccount | null;
  if (!account) return { ok: false, error: 'No active payout account on file to recreate the subaccount from.' };

  // Only mints a new subaccount when the active account's code is still the one
  // this run found dead (or was never set). Any other code is newer than the
  // gym's row: a person, or an earlier run that got no further, already replaced
  // it, and the row only has to catch up.
  const current = account.paystack_subaccount_code;
  const mint = !current || current === staleCode;
  const created = mint
    ? await createAccountSubaccount(admin, account, gymName, dbPct)
    : { ok: true as const, subaccountCode: current };
  if (!created.ok) return created;

  // Checkouts read the gym's row. Until it has the new code they keep failing on
  // the old one, so this gym isn't fixed yet; the next run picks it up here.
  const failed = await switchPayoutAccount(admin, gymId, { to: account.id });
  if (failed) return { ok: false, error: `The new subaccount could not be copied to the gym: ${failed.error.message}` };

  // A genuine mint repoints where this gym's real member payments settle —
  // the same class of change lib/actions/payout-accounts.ts always audits and
  // alerts the owner about (see alertGymPayoutChanged's header comment: this
  // is the second line of defense against a hijacked session that survives
  // re-auth). When nothing was minted the destination was changed by someone
  // else, who was told about it then.
  if (mint) {
    void logAudit({
      action: 'gym_subaccount_recreated',
      table: 'gyms',
      gymId,
      recordId: gymId,
      values: { from: staleCode, to: created.subaccountCode, reason: 'stored subaccount code stopped resolving at Paystack (404)' },
    });
    await alertGymPayoutChanged({
      gymId, gymName, action: 'recreated',
      bankName: account.bank_name, last4: account.account_number.slice(-4),
      actorId: null, // automated — see alertGymPayoutChanged's null-actorId branch
    });
  }

  return created;
}

// For each candidate gym, check the stored subaccount code against Paystack
// and fix whatever's wrong: recreate a missing/invalid subaccount, or push the
// DB's commission % when only that has drifted. A gym that already matches
// costs one Paystack GET and a checked_at stamp — no writes to Paystack.
// Idempotent per gym: nothing here runs unless a mismatch was just observed,
// so a gym already in sync is a fast no-op on every call.
export async function reconcileGymSplits(admin: Admin): Promise<number> {
  const candidates = await gymSplitCandidates(admin);
  let fixed = 0;

  for (const gym of candidates) {
    const code = gym.paystack_subaccount_code;
    if (!code) continue; // guarded by the query; keeps this loop self-contained

    const lookup = await getSubaccount(code);

    // Re-read the commission rate immediately before deciding/acting on it,
    // rather than trusting the batch snapshot from gymSplitCandidates. That
    // snapshot can be many candidates (and Paystack round-trips) stale by the
    // time the serial loop reaches this gym — long enough for a concurrent
    // setGymCommission edit to have written a new rate AND pushed it live in
    // between. Planning off the fresh value here means an already-corrected
    // rate reads as 'noop' instead of a "mismatch" this sweep would otherwise
    // revert back to the old number.
    const { data: freshRow, error: freshError } = await admin.from('gyms').select('platform_commission_pct').eq('id', gym.id).maybeSingle();
    const freshPct = (freshRow as { platform_commission_pct: number | string | null } | null)?.platform_commission_pct;
    // Without the current rate there is nothing to compare or push. The older
    // one could undo an edit, and no rate at all would read as 0%.
    if (freshError || freshPct == null) {
      console.error(`[reconcile] gym ${gym.id}: its commission could not be read, so its bank connection was not checked:`, freshError?.message ?? 'no such gym');
      continue;
    }
    const dbPct = Number(freshPct);

    const subaccountStatus: SubaccountLookupStatus = lookup.ok ? 'found' : (lookup.status === 404 ? 'not_found' : 'lookup_failed');
    const plan = planGymSplitFix({ subaccountStatus, livePct: lookup.ok ? lookup.data.percentageCharge : null, dbPct });

    if (plan === 'retry_later') {
      // Not evidence the subaccount is gone — this one GET failed (timeout,
      // dropped connection, 401/429/5xx, bad JSON). Record why and leave the
      // gym for the next run instead of minting a duplicate subaccount off a
      // transient hiccup — see planGymSplitFix's doc.
      await markGymSplitChecked(admin, gym.id, lookup.ok ? null : lookup.error);
      continue;
    }

    if (plan === 'noop') {
      await markGymSplitChecked(admin, gym.id, null, dbPct);
      continue;
    }

    if (plan === 'recreate') {
      const created = await recreateGymSubaccount(admin, gym.id, gym.name ?? 'Gym', code, dbPct);
      if (!created.ok) { await markGymSplitChecked(admin, gym.id, created.error); continue; }
      // A freshly created subaccount is created WITH dbPct already, but push
      // it explicitly too — this path should end no less in-sync than the
      // ordinary commission-edit flow's own push, and it's a harmless no-op
      // at Paystack if the percentage already matches.
      const push = await updateSubaccountCommission(created.subaccountCode, dbPct);
      if (!push.ok) { await markGymSplitChecked(admin, gym.id, push.error); continue; }
      fixed++;
      await markGymSplitChecked(admin, gym.id, null, dbPct);
      continue;
    }

    // plan === 'push_commission': the subaccount resolves, only the rate drifted.
    const push = await updateSubaccountCommission(code, dbPct);
    if (!push.ok) { await markGymSplitChecked(admin, gym.id, push.error); continue; }
    fixed++;
    await markGymSplitChecked(admin, gym.id, null, dbPct);
  }

  return fixed;
}

// Entrypoint for the cron. Never throws; a failed part reports itself and the
// next run covers the gap.
//
// The three parts share nothing but the schedule, so each runs whatever happened
// to the others. One payment page that couldn't be read used to stop a coach's
// stuck payout and a gym's broken bank connection from being looked at too.
export async function runReconciliation(): Promise<ReconcileSummary> {
  const empty: ReconcileSummary = { ran: false, checked: 0, missingLocally: 0, unknownAtPaystack: 0, payoutsResolved: 0, gymSplitsFixed: 0 };
  if (!process.env.PAYSTACK_SECRET_KEY) return { ...empty, error: 'PAYSTACK_SECRET_KEY is not set' };
  let admin: Admin;
  try { admin = createAdminClient(); } catch (e) { return { ...empty, error: (e as Error).message }; }

  const failures: string[] = [];
  const attempt = async <T>(part: string, run: () => Promise<T>): Promise<T | null> => {
    try {
      return await run();
    } catch (e) {
      const error = `${part}: ${(e as Error).message}`;
      failures.push(error);
      await captureServerEvent('reconciliation sweep failed', { job: 'paystack_reconciliation', error });
      return null;
    }
  };

  const payments = await attempt('payments', () => reconcilePayments(admin)) ?? empty;
  const payoutsResolved = await attempt('coach payouts', () => reconcilePayouts(admin)) ?? 0;
  const gymSplitsFixed = await attempt('gym bank connections', () => reconcileGymSplits(admin)) ?? 0;
  if (payments.error) failures.unshift(payments.error);
  return { ...payments, payoutsResolved, gymSplitsFixed, ...(failures.length ? { error: failures.join('; ') } : {}) };
}
