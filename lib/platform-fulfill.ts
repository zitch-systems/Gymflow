import 'server-only';
import { createAdminClient } from '@/lib/supabase/admin';
import { gymBillingState, isPlanTier, normalizeCycle, planAmountKobo, PLATFORM_PLANS } from '@/lib/platform-plans';
import { planFromCharge } from '@/lib/platform-charge';
import { fmtDate } from '@/lib/format';
import type { EmailContent } from '@/lib/email';
import { sendPlatformEmail, platformAppUrl } from '@/lib/email/send';
import { getGymOwnerEmails } from '@/lib/email/recipients';
import { subscriptionCancelled, subscriptionPastDue, subscriptionReceipt } from '@/lib/email/templates/platform';
import type { Database } from '@/lib/database.types';
import { settledAmountMatches } from '@/lib/paystack-event-state';
import { getSubscription, disableSubscription } from '@/lib/paystack';
import { mandateGoneAtPaystack } from '@/lib/member-sub-core';
import { logAudit } from '@/lib/audit';
import { loadAll, saveExtra } from '@/lib/load';
import { redactOperationalText } from '@/lib/operational-core';
import { captureServerEvent } from '@/lib/server-error';
import { AUTOMATIC_PAYMENT, reportProblem } from '@/lib/user-problem';

type GymUpdate = Database['public']['Tables']['gyms']['Update'];

// Fulfillment for the PLATFORM (gym → GymFlow) billing flow, driven by Paystack
// Subscriptions. Separate from lib/paystack-fulfill.ts, which handles the
// member → gym flow. Service-role: platform_payments + gyms are RLS-locked and
// the webhook has no user session.

type Json = Record<string, unknown>;
type Admin = ReturnType<typeof createAdminClient>;

export type PlatformResult = { ok: boolean; handled: boolean; error?: string; permanent?: boolean };

const PLATFORM_EVENTS = new Set([
  'charge.success', 'subscription.create', 'subscription.disable',
  'subscription.not_renew', 'invoice.payment_failed',
]);

function str(v: unknown): string | null {
  return typeof v === 'string' && v.length ? v : null;
}

// Which tier and cycle a charge is for, and how far it moves the paid-through
// date, live in lib/platform-charge.ts — pure, so the resolution and the period
// arithmetic are unit-tested without a Paystack account.

// Does this event belong to the platform flow? True for any subscription/invoice
// lifecycle event, and for charge.success on a SUBSCRIPTION charge (vs a member
// one-off membership charge).
export function isPlatformEvent(event: Json): boolean {
  const name = str(event.event) ?? '';
  if (name.startsWith('subscription.') || name.startsWith('invoice.')) return PLATFORM_EVENTS.has(name) || name === 'invoice.create' || name === 'invoice.update';
  if (name !== 'charge.success') return false;
  const data = (event.data as Json) ?? {};
  const meta = (data.metadata as Json) ?? {};
  if (str(meta.kind) === 'platform_subscription') return true;
  // A Paystack `plan` object only appears on SUBSCRIPTION charges; member
  // (one-off) charges never carry one. Keying on its presence — not on the
  // plan code matching an env var — means recurring charges are still classified
  // correctly even if PAYSTACK_PLAN_* drifts or our metadata isn't echoed back.
  // Charges without a unique gym mapping remain in the repair queue; they
  // must never be silently acknowledged as fulfilled.
  return str((data.plan as Json)?.plan_code) !== null;
}

async function gymIdByColumn(admin: Admin, column: 'paystack_subscription_code' | 'paystack_customer_code', value: string): Promise<string | null> {
  // subscription_code should be unique. customer_code is explicitly NOT: a
  // multi-gym owner may reuse one Paystack customer. Never choose the first row
  // in an ambiguous set and apply money/state to the wrong tenant.
  const { data, error } = await admin.from('gyms').select('id').eq(column, value).limit(2);
  // PostgREST returns failures in-band. Treating a failed lookup as "no gym"
  // would dead-letter a valid charge or allow an unverified metadata fallback.
  if (error) throw new Error('Platform gym mapping lookup failed');
  return data?.length === 1 ? data[0].id : null;
}

// Resolve the gym using unique provider mappings, checking any metadata for
// conflicts. Metadata is a fallback only after successful mapping reads.
async function resolveGymId(admin: Admin, hints: { metaGymId?: string | null; subscriptionCode?: string | null; customerCode?: string | null }): Promise<string | null> {
  let subscriptionGym: string | null = null;
  if (hints.subscriptionCode) {
    subscriptionGym = await gymIdByColumn(admin, 'paystack_subscription_code', hints.subscriptionCode);
  }
  let customerGym: string | null = null;
  if (hints.customerCode) {
    customerGym = await gymIdByColumn(admin, 'paystack_customer_code', hints.customerCode);
  }
  // Provider-held mandate/customer mappings outrank event metadata. If they
  // disagree, refuse the charge instead of applying it to the metadata gym.
  const mapped = subscriptionGym ?? customerGym;
  if (mapped && hints.metaGymId && mapped !== hints.metaGymId) return null;
  if (subscriptionGym && customerGym && subscriptionGym !== customerGym) return null;
  if (mapped) return mapped;
  if (!hints.metaGymId) return null;
  const { data, error } = await admin.from('gyms').select('id').eq('id', hints.metaGymId).limit(1);
  if (error) throw new Error('Platform gym mapping lookup failed');
  return data?.length === 1 ? data[0].id : null;
}

// ── Owner mail ───────────────────────────────────────────────────────────────

type BillingGym = {
  name: string | null;
  subscription_plan: string | null;
  subscription_billing_cycle: string | null;
  subscription_current_period_end: string | null;
};

/** 'growth' → 'Growth'. The column holds the plan code; an owner reading a
 *  receipt should see the name that's on the pricing page. */
function planLabel(plan: string | null | undefined): string {
  const p = (plan ?? '').trim();
  return isPlanTier(p) ? PLATFORM_PLANS[p].name : 'GymFlow';
}

/** Price to quote when the event carries no amount. An unrecognised plan falls
 *  back to the entry tier rather than zero: an owner who reads "₦0 was
 *  declined" concludes the email is broken and ignores the deadline it
 *  carries. */
function planKobo(plan: string | null | undefined, cycle: string | null | undefined): number {
  const p = (plan ?? '').trim();
  return planAmountKobo(isPlanTier(p) ? p : 'starter', normalizeCycle(cycle));
}

/** The paid-through date is what makes both the dunning and the cancellation
 *  mail actionable; a gym with none recorded gets the honest vague form rather
 *  than an em dash. */
function accessUntil(iso: string | null): string {
  return iso ? fmtDate(iso) : 'the end of your paid period';
}

/**
 * Mail a gym's owners about its GymFlow subscription.
 *
 * All three billing emails go to the same audience off the same two reads, so
 * they live here once. Skipped wholesale when email is off — a webhook must not
 * pay for two round-trips to discover it has nothing to send — and never
 * allowed to fail fulfilment: the money has already moved, and a non-2xx makes
 * Paystack redeliver an event we have already applied.
 */
async function mailOwners(
  admin: Admin,
  gymId: string,
  build: (gym: BillingGym) => EmailContent,
  template: string,
  idempotencyKey?: string,
): Promise<boolean> {
  if (!process.env.RESEND_API_KEY) return false;
  try {
    const [{ data: gym }, owners] = await loadAll([
      admin.from('gyms').select('name, subscription_plan, subscription_billing_cycle, subscription_current_period_end').eq('id', gymId).maybeSingle(),
      getGymOwnerEmails(admin, gymId),
    ]);
    if (!gym || owners.length === 0) return false;
    const mail = await sendPlatformEmail({ to: owners, ...build(gym as BillingGym), template, idempotencyKey });
    return mail.ok || Boolean(mail.error?.startsWith('Resend 409')); // 409: they already have this one
  } catch (e) {
    // The payment is already settled: a missing email never undoes that.
    console.error(`[platform-billing] ${template} email for gym ${gymId} not sent:`, redactOperationalText((e as Error).message, 300));
    return false;
  }
}

/**
 * Disable the mandate a newly-confirmed subscription replaces.
 *
 * An owner changing tier or cycle checks out a SECOND Paystack subscription —
 * the plan cards deliberately keep every other tier/cycle clickable
 * (components/admin/plan-cards.tsx) — and nothing in that flow cancels the
 * first. Left alone Paystack bills both mandates forever, and both charges
 * resolve back to this gym, so its tier flip-flops between the two plans on
 * every renewal and gymCanUse() intermittently demotes a paying gym.
 *
 * Retiring the old mandate belongs HERE and nowhere earlier: a charge.success
 * carrying a different subscription code is the first moment the replacement
 * is known to be live, so there is neither a gap (an abandoned checkout never
 * reaches this code, and the existing mandate keeps billing untouched) nor an
 * overlap. The atomic settlement allocation preserves the old code before the
 * gym row changes, so retries and incidents retain the provider handle.
 */
async function retireSupersededMandate(admin: Admin, gymId: string, oldCode: string | null, newCode: string): Promise<boolean> {
  // No mandate yet (first subscription), or this is the same one renewing.
  if (!oldCode || oldCode === newCode) return true;

  // A 4xx from either call means Paystack has nothing live under the old code —
  // already disabled, or unknown (see mandateGoneAtPaystack). That is the state
  // we were trying to reach, so it is not a failure. A 5xx or a dropped
  // connection is: the mandate may still be billing.
  const sub = await getSubscription(oldCode);
  let failure: string | null = null;
  if (!sub.ok) {
    failure = mandateGoneAtPaystack(sub) ? null : sub.error;
  } else {
    const disabled = await disableSubscription(oldCode, sub.data.emailToken);
    if (!disabled.ok && !mandateGoneAtPaystack(disabled)) failure = disabled.error ?? 'Disable failed';
  }
  if (!failure) return true;

  // Same posture as the reconciliation sweep (lib/reconcile.ts): a money event
  // we could not complete unattended is recorded for a human rather than
  // guessed at or swallowed. Awaited so the old code is durable before the
  // update below takes the column.
  await logAudit({
    action: 'platform_subscription_orphaned',
    table: 'gyms',
    gymId,
    recordId: gymId,
    values: { old_subscription_code: oldCode, new_subscription_code: newCode, error: failure },
  });
  void captureServerEvent('platform billing: superseded Paystack subscription could not be disabled', {
    gymId, reference: oldCode, error: failure,
  });
  return false;
}

// charge.success for a platform subscription: record the payment (idempotent on
// reference) and advance the gym's paid-through. Also captures the Paystack
// customer/subscription codes so future recurring events resolve back here.
async function fulfillCharge(admin: Admin, data: Json): Promise<PlatformResult> {
  const reference = str(data.reference);
  if (!reference) return { ok: false, handled: true, error: 'missing reference', permanent: true };

  const meta = (data.metadata as Json) ?? {};
  const customer = (data.customer as Json) ?? {};
  const plan = (data.plan as Json) ?? {};
  const customerCode = str(customer.customer_code);
  const subscriptionCode = str(data.subscription_code) ?? str((data.subscription as Json)?.subscription_code);

  const gymId = await resolveGymId(admin, { metaGymId: str(meta.gym_id), subscriptionCode, customerCode });
  if (!gymId) return { ok: false, handled: true, error: 'could not resolve gym for charge', permanent: true };

  const charged = planFromCharge(meta, plan);
  if (!charged) {
    return { ok: false, handled: true, error: 'unrecognized platform plan code' };
  }
  const tier = charged.tier;

  const amountKobo = Number(data.amount ?? 0);
  if (!settledAmountMatches(amountKobo, charged.expectedKobo)) {
    return { ok: false, handled: true, error: 'platform charge amount does not match plan', permanent: true };
  }

  const paidAtText = str(data.paid_at);
  const paidAt = paidAtText ? new Date(paidAtText) : null;
  if (!paidAt || !Number.isFinite(paidAt.getTime())) {
    return { ok: false, handled: true, error: 'platform charge has no valid paid_at', permanent: true };
  }

  // The RPC owns the reference lock, gym lock, ledger insert, immutable period
  // allocation, entitlement update and audit row in one transaction.
  const { data: committed, error: commitError } = await admin.rpc('settle_platform_charge' as never, {
    p_reference: reference,
    p_gym_id: gymId,
    p_amount_kobo: amountKobo,
    p_currency: typeof data.currency === 'string' ? data.currency : 'NGN',
    p_plan: tier,
    p_billing_cycle: charged.cycle,
    p_paid_at: paidAt.toISOString(),
    p_customer_code: customerCode,
    p_subscription_code: subscriptionCode,
  } as never);
  if (commitError || !committed) return { ok: false, handled: true, error: commitError?.message ?? 'platform charge commit failed' };
  const settlement = committed as unknown as {
    created: boolean;
    payment_id: string;
    coverage_end: string;
    old_subscription_code: string | null;
    new_subscription_code: string | null;
    superseded_retired_at: string | null;
    fully_refunded: boolean;
  };

  if (settlement.fully_refunded) {
    await captureServerEvent('platform billing: settled charge was already fully refunded', {
      gymId, reference, status: 'mandate_review_required',
    });
    return {
      ok: false, handled: true, permanent: true,
      error: 'platform charge was fully refunded before fulfillment; mandate review required',
    };
  }

  // External mandate retirement starts only after the database transaction has
  // committed. The immutable allocation retains the old code so a replay can
  // retry a provider failure without losing the only handle to that mandate.
  if (settlement.old_subscription_code && settlement.new_subscription_code && !settlement.superseded_retired_at) {
    const retired = await retireSupersededMandate(
      admin, gymId, settlement.old_subscription_code, settlement.new_subscription_code,
    );
    if (retired) {
      await saveExtra('that a replaced GymFlow subscription was stopped', admin.from('platform_payment_coverage')
        .update({ superseded_retired_at: new Date().toISOString() } as never)
        .eq('payment_id', settlement.payment_id));
    }
  }

  if (!settlement.created) {
    // A replay of an already-settled charge. The first writer may have been a
    // path that lacked the provider codes (an old callback, a verify response
    // without the subscription), so fill in whichever mapping is still empty.
    // Only empty columns are claimed: an existing code is never overwritten
    // here, so a plan switch still goes through the superseded-mandate path.
    const backfilled = await backfillProviderCodes(admin, gymId, customerCode, subscriptionCode);
    if (!backfilled) return { ok: false, handled: true, error: 'could not backfill platform provider codes' };
    return { ok: true, handled: true };
  }
  const periodEnd = new Date(settlement.coverage_end);

  // Only the writer that recorded the payment gets here, so the receipt is sent
  // once per charge; the reference keys it so a Resend-side retry can't double
  // it either.
  await mailOwners(admin, gymId, (gym) => subscriptionReceipt({
    gymName: gym.name ?? 'your gym',
    amountNaira: amountKobo / 100,
    tier: planLabel(tier),
    paidDate: fmtDate(paidAt.toISOString()),
    periodEnd: fmtDate(periodEnd.toISOString()),
    reference,
    billingUrl: platformAppUrl('/admin/billing'),
  }), 'subscription_receipt', `platform-receipt-${reference}`);

  return { ok: true, handled: true };
}

async function backfillProviderCodes(
  admin: Admin, gymId: string, customerCode: string | null, subscriptionCode: string | null,
): Promise<boolean> {
  if (!customerCode && !subscriptionCode) return true;
  const { data: gym, error } = await admin.from('gyms')
    .select('paystack_customer_code, paystack_subscription_code').eq('id', gymId).maybeSingle();
  if (error || !gym) return false;
  const patch: GymUpdate = {};
  if (customerCode && !gym.paystack_customer_code) patch.paystack_customer_code = customerCode;
  if (subscriptionCode && !gym.paystack_subscription_code) patch.paystack_subscription_code = subscriptionCode;
  if (Object.keys(patch).length === 0) return true;
  patch.updated_at = new Date().toISOString();
  // Compare-and-set on the empty columns so a concurrent writer that claimed a
  // code first is never overwritten.
  let q = admin.from('gyms').update(patch).eq('id', gymId);
  if (patch.paystack_customer_code) q = q.is('paystack_customer_code', null);
  if (patch.paystack_subscription_code) q = q.is('paystack_subscription_code', null);
  const { error: writeError } = await q;
  return !writeError;
}

// subscription.create: store the subscription + customer codes so we can match
// recurring charges and cancellations back to this gym. Deliberately does NOT
// set 'active' — only a recorded charge.success activates a gym, so a
// subscription.create can never grant access without a confirmed payment.
async function onSubscriptionCreate(admin: Admin, data: Json): Promise<PlatformResult> {
  const subscriptionCode = str(data.subscription_code);
  const customer = (data.customer as Json) ?? {};
  const customerCode = str(customer.customer_code);
  const gymId = await resolveGymId(admin, { customerCode, subscriptionCode });
  if (!gymId) return { ok: true, handled: true }; // first charge.success will link it; ack
  const patch: GymUpdate = { updated_at: new Date().toISOString() };
  // Claim the code only when the gym has none. A subscription.create naming a
  // DIFFERENT code is the first half of a plan switch, and a switch is not real
  // until its charge settles: overwriting here would drop the live mandate's
  // code before fulfillCharge could disable it (orphaning it at Paystack), and
  // would hand the not-yet-paid subscription the stale-event guard in
  // setStatusBySubscription. The new code takes the column in fulfillCharge,
  // where a settled charge proves it.
  if (subscriptionCode) {
    const { data: gym, error } = await admin.from('gyms').select('paystack_subscription_code').eq('id', gymId).maybeSingle();
    if (error || !gym) return { ok: false, handled: true, error: 'Platform subscription state unavailable' };
    if (!gym?.paystack_subscription_code) patch.paystack_subscription_code = subscriptionCode;
  }
  if (customerCode) patch.paystack_customer_code = customerCode;
  const { error } = await admin.from('gyms').update(patch).eq('id', gymId);
  if (error) return { ok: false, handled: true, error: error.message };
  return { ok: true, handled: true };
}

async function setStatusBySubscription(admin: Admin, data: Json, status: 'past_due' | 'cancelled'): Promise<PlatformResult> {
  const subscriptionCode = str(data.subscription_code) ?? str((data.subscription as Json)?.subscription_code);
  const customer = (data.customer as Json) ?? {};
  const gymId = await resolveGymId(admin, { subscriptionCode, customerCode: str(customer.customer_code) });
  if (!gymId) return { ok: true, handled: true };

  const { data: gym, error } = await admin.from('gyms')
    .select('paystack_subscription_code, subscription_status, trial_ends_at').eq('id', gymId).maybeSingle();
  if (error || !gym) return { ok: false, handled: true, error: 'Platform subscription state unavailable' };

  // Stale-event guard: a disable/dunning event names the subscription it is
  // about. If the gym has since re-subscribed, its stored code is the NEW
  // subscription — an event carrying a DIFFERENT code is about a superseded
  // subscription (a delayed retry or a replayed capture) and must not demote
  // the gym's current, paid state. Events without a code (rare) pass through.
  const current = gym.paystack_subscription_code;
  if (subscriptionCode && current && current !== subscriptionCode) return { ok: true, handled: true };

  // Only we can put a gym that has subscribed back on a trial. It runs to the
  // date we chose, whatever Paystack still has to say about the old card.
  if (gymBillingState(gym) === 'trial') return { ok: true, handled: true };

  const { error: statusErr } = await admin.from('gyms')
    .update({ subscription_status: status, updated_at: new Date().toISOString() })
    .eq('id', gymId);
  if (statusErr) return { ok: false, handled: true, error: statusErr.message };

  // Both states lock the console at a date the owner has no other way of
  // learning — the console itself is what stops opening.
  if (status === 'past_due') {
    const amountKobo = Number(data.amount ?? 0);
    // Keyed per subscription per DAY, not per event. Paystack dunning fires a
    // separate invoice.payment_failed for each retry, and the owner should hear
    // about a failing card — but once a day, not once per attempt. The date
    // stamp lets tomorrow's attempt through while collapsing a same-day retry
    // (and any webhook redelivery that slips past the replay ledger).
    const stamp = new Date().toISOString().slice(0, 10);
    const told = await mailOwners(admin, gymId, (gym) => subscriptionPastDue({
      gymName: gym.name ?? 'your gym',
      amountNaira: (amountKobo > 0 ? amountKobo : planKobo(gym.subscription_plan, gym.subscription_billing_cycle)) / 100,
      tier: planLabel(gym.subscription_plan),
      attemptedDate: fmtDate(new Date().toISOString()),
      graceEndDate: accessUntil(gym.subscription_current_period_end),
      billingUrl: platformAppUrl('/admin/billing'),
    }), 'subscription_past_due', `platform-pastdue-${subscriptionCode ?? gymId}:${stamp}`);
    reportProblem(AUTOMATIC_PAYMENT.gym, `Paystack couldn’t charge its card. ${told ? 'We emailed the owner.' : 'The owner doesn’t know: our email to them didn’t go out.'}`,
      { who: 'gym staff', gymId, reference: subscriptionCode });
  } else {
    // Keyed on the subscription so this and the owner-initiated cancel in
    // lib/actions/platform-billing.ts — which fire seconds apart for the same
    // cancellation — arrive as one email. Falls back to the gym id so the rare
    // code-less event is still deduped against its own redelivery.
    await mailOwners(admin, gymId, (gym) => subscriptionCancelled({
      gymName: gym.name ?? 'your gym',
      accessEndDate: accessUntil(gym.subscription_current_period_end),
      billingUrl: platformAppUrl('/admin/billing'),
    }), 'subscription_cancelled', `platform-cancelled-${subscriptionCode ?? gymId}`);
  }

  return { ok: true, handled: true };
}

// Top-level dispatcher the webhook calls once it knows the event is platform.
export async function handlePlatformEvent(event: Json): Promise<PlatformResult> {
  let admin: Admin;
  try { admin = createAdminClient(); } catch (e) { return { ok: false, handled: true, error: (e as Error).message }; }

  const name = str(event.event) ?? '';
  const data = (event.data as Json) ?? {};
  try {
    switch (name) {
      case 'charge.success': return await fulfillCharge(admin, data);
      case 'subscription.create': return await onSubscriptionCreate(admin, data);
      case 'subscription.disable':
      case 'subscription.not_renew': return await setStatusBySubscription(admin, data, 'cancelled');
      case 'invoice.payment_failed': return await setStatusBySubscription(admin, data, 'past_due');
      default: return { ok: true, handled: true }; // invoice.create/update etc. — ack, no-op
    }
  } catch (e) {
    // A lookup failed, so nothing is decided yet. The webhook delivers the event
    // again; the page an owner lands on after paying says the payment was
    // received, where a throw would show it as an error.
    return { ok: false, handled: true, error: (e as Error).message };
  }
}
