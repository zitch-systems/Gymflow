import 'server-only';
import { isChargeableKobo, subscriptionInitBody, transactionChargeKobo, type GymCommission } from '@/lib/paystack-payloads';
import { readSplit, type SplitRecord } from '@/lib/paystack-split';
import type { BillingInterval } from '@/lib/plan-duration';
import { redactOperationalText } from '@/lib/operational-core';
import { reportProblem } from '@/lib/user-problem';
// Paystack server helpers. Uses PAYSTACK_SECRET_KEY (server-only). All calls
// are no-throw on missing key at module load — callers check + surface errors.

const PAYSTACK_BASE = 'https://api.paystack.co';

// How long to wait for Paystack before giving up. A stuck connection used to
// hold the member's page, or the whole reconciliation run, until the server
// killed it. Giving up means "we don't know", never "it failed": the request
// may have been acted on, and each caller already treats it that way.
const TIMEOUT_MS = 20_000;
/** For checks a person is watching. */
const QUICK_TIMEOUT_MS = 15_000;

function secret(): string {
  const k = process.env.PAYSTACK_SECRET_KEY;
  if (!k) throw new Error('PAYSTACK_SECRET_KEY is not set');
  return k;
}

/** With a test key no real money moves, anyone can pay with a test card, and
 *  Paystack checks only three real bank accounts a day. */
export const paystackInTestMode = (): boolean => (process.env.PAYSTACK_SECRET_KEY ?? '').startsWith('sk_test_');

export type InitResult =
  | { ok: true; authorization_url: string; reference: string }
  | { ok: false; error: string; definiteFailure?: boolean };

// Where a member's money settles: the gym's own bank, less our commission. With
// no payout account there is nothing to split, and the whole amount lands in the
// platform account.
function gymRouting(params: {
  amountKobo: number;
  metadata: Record<string, unknown>;
  subaccount?: string | null;
  commission?: GymCommission | null;
}): { metadata: Record<string, unknown>; routing: Record<string, unknown> } {
  if (!params.subaccount) return { metadata: params.metadata, routing: {} };
  const flatKobo = transactionChargeKobo({ commission: params.commission, amountKobo: params.amountKobo });
  return {
    // Our own record of what we ASKED for, carried on the charge's metadata.
    // Paystack echoes metadata back on charge.success verbatim, and it is the
    // only field in the payload we control — whether the charge event also
    // repeats `transaction_charge` is Paystack's choice, and lib/paystack-split
    // must not have to guess a basis when it doesn't. Kobo, matching the field
    // it mirrors.
    metadata: flatKobo !== null ? { ...params.metadata, platform_commission_flat_kobo: flatKobo } : params.metadata,
    routing: {
      // Settle this charge to the gym's subaccount (its own bank); the platform
      // keeps its commission and the subaccount bears the fees.
      subaccount: params.subaccount,
      bearer: 'subaccount',
      // Flat commission for this charge, in kobo. Paystack sends exactly this
      // much to the main account and the remainder to the subaccount,
      // overriding the subaccount's percentage_charge for this transaction.
      ...(flatKobo !== null ? { transaction_charge: flatKobo } : {}),
    },
  };
}

// Initialize a transaction. amountKobo = naira × 100. metadata carries the
// member/gym/plan so the webhook can record the payment + extend the sub.
//
// `commission` is the gym's arrangement. In percentage mode nothing extra is
// sent and Paystack splits on the subaccount's own percentage_charge, exactly
// as before. In fixed mode a flat `transaction_charge` (kobo) rides along and
// overrides that percentage for this one charge.
//
// The subaccount's percentage_charge is deliberately LEFT AS THE GYM'S
// PERCENTAGE even for a fixed-mode gym (setGymCommission keeps pushing it).
// It is the fallback: any charge that somehow reaches Paystack without a
// transaction_charge — a call site added later that doesn't thread this
// through, a fixed amount that resolved to null — still splits at the stored
// rate. The alternative, zeroing it, makes that same slip settle 100% to the
// gym with the platform earning nothing, and a 0% main-account share also
// flips who bears the Paystack fee onto the platform. Both failure directions
// are wrong in favour of the platform's own error; this one is wrong in favour
// of "the old arrangement still applied", which is recoverable and visible in
// what gets recorded on the payment.
export async function initTransaction(params: {
  reference?: string;
  email: string;
  amountKobo: number;
  metadata: Record<string, unknown>;
  callbackUrl?: string;
  subaccount?: string | null;
  commission?: GymCommission | null;
}): Promise<InitResult> {
  try {
    const { metadata, routing } = gymRouting(params);
    const res = await fetch(`${PAYSTACK_BASE}/transaction/initialize`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${secret()}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email: params.email,
        reference: params.reference,
        amount: params.amountKobo,
        currency: 'NGN',
        metadata,
        callback_url: params.callbackUrl,
        ...routing,
      }),
      cache: 'no-store',
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    const json = await res.json();
    if (!res.ok || !json.status || !json.data) return { ok: false, error: json.message ?? 'Paystack init failed' };
    return { ok: true, authorization_url: json.data.authorization_url, reference: json.data.reference };
  } catch (e) {
    return { ok: false, error: (e as Error).message };
  }
}

// Initialize a transaction tied to a Paystack Plan. Passing `plan` makes
// Paystack auto-create a Subscription after the first successful charge and
// bill it monthly thereafter (firing charge.success each cycle). Used for
// platform (gym → GymFlow) SaaS billing and member auto-renew.
//
// The amount is sent even though the plan defines the price: /transaction/
// initialize requires it, and omitting it failed every plan checkout with
// "Invalid Amount Sent". Paystack charges the plan's amount regardless.
//
// `subaccount` is for member auto-renew, whose money belongs to the gym. It was
// missing, so every automatic charge would have settled to GymFlow instead of
// the gym's bank. A gym paying GymFlow for its own plan sends none.
export async function initSubscription(params: {
  reference?: string;
  email: string;
  planCode: string;
  /** The plan's price in kobo. Required by /transaction/initialize even when a
   *  plan code is present — see subscriptionInitBody. Paystack still charges
   *  the plan's own amount. */
  amountKobo: number;
  metadata: Record<string, unknown>;
  callbackUrl?: string;
  subaccount?: string | null;
  commission?: GymCommission | null;
}): Promise<InitResult> {
  if (!isChargeableKobo(params.amountKobo)) {
    return { ok: false, error: 'This plan has no price set, so it can’t be billed.', definiteFailure: true };
  }
  try {
    const { metadata, routing } = gymRouting(params);
    const res = await fetch(`${PAYSTACK_BASE}/transaction/initialize`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${secret()}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...subscriptionInitBody({
        email: params.email,
        planCode: params.planCode,
        amountKobo: params.amountKobo,
        metadata,
        callbackUrl: params.callbackUrl,
      }), ...routing, ...(params.reference ? { reference: params.reference } : {}) }),
      cache: 'no-store',
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    const json = await res.json();
    if (!res.ok || !json.status || !json.data) {
      const error = String(json.message ?? 'Paystack init failed');
      // A duplicate reference or network/5xx failure is ambiguous. Keep its
      // reservation; creating a new one might establish two card mandates.
      return { ok: false, error, definiteFailure: res.status >= 400 && res.status < 500 && !/reference|duplicate|already/i.test(error) };
    }
    return { ok: true, authorization_url: json.data.authorization_url, reference: json.data.reference };
  } catch (e) {
    return { ok: false, error: (e as Error).message };
  }
}

// Create a Paystack Plan. Member auto-billing lazy-creates one per
// membership_plans row on first opt-in and caches the code. Paystack Plan
// intervals are fixed to a small vocabulary — we pick the closest match to
// the membership plan's duration.
export type CreatePlanResult = { ok: true; planCode: string } | { ok: false; error: string };

export async function createPlan(params: {
  name: string;
  amountKobo: number;
  interval: BillingInterval;
}): Promise<CreatePlanResult> {
  try {
    const res = await fetch(`${PAYSTACK_BASE}/plan`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${secret()}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: params.name,
        amount: params.amountKobo,
        interval: params.interval,
        currency: 'NGN',
      }),
      cache: 'no-store',
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    const json = await res.json();
    if (!res.ok || !json.status || !json.data) return { ok: false, error: json.message ?? 'Paystack plan creation failed' };
    return { ok: true, planCode: json.data.plan_code };
  } catch (e) {
    return { ok: false, error: (e as Error).message };
  }
}

export type SubscriptionInfo = { subscriptionCode: string; emailToken: string; status: string };

// Fetch a subscription — needed to get the email_token required to disable it.
export async function getSubscription(code: string): Promise<{ ok: true; data: SubscriptionInfo } | { ok: false; error: string; status?: number }> {
  try {
    const res = await fetch(`${PAYSTACK_BASE}/subscription/${encodeURIComponent(code)}`, {
      headers: { Authorization: `Bearer ${secret()}` },
      cache: 'no-store',
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    const json = await res.json();
    // The HTTP status rides along on failures: a 4xx here means Paystack has
    // nothing (usable) under this code, which callers treat differently from a
    // 5xx or a dropped connection. See mandateGoneAtPaystack().
    if (!res.ok || !json.status || !json.data) return { ok: false, error: json.message ?? 'Subscription fetch failed', status: res.status };
    return { ok: true, data: { subscriptionCode: json.data.subscription_code, emailToken: json.data.email_token, status: json.data.status } };
  } catch (e) {
    return { ok: false, error: (e as Error).message };
  }
}

// Cancel a subscription. Paystack requires the code + the subscription's
// email_token (fetched via getSubscription). After this Paystack stops billing
// and fires subscription.disable / subscription.not_renew.
export async function disableSubscription(code: string, emailToken: string): Promise<{ ok: boolean; error?: string; status?: number }> {
  try {
    const res = await fetch(`${PAYSTACK_BASE}/subscription/disable`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${secret()}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ code, token: emailToken }),
      cache: 'no-store',
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    const json = await res.json();
    if (!res.ok || !json.status) return { ok: false, error: json.message ?? 'Disable failed', status: res.status };
    return { ok: true };
  } catch (e) {
    return { ok: false, error: (e as Error).message };
  }
}

// A link to Paystack's page where the customer can change the card (or cancel).
export async function subscriptionCardPage(code: string): Promise<{ ok: true; url: string } | { ok: false; error: string; status?: number }> {
  try {
    const res = await fetch(`${PAYSTACK_BASE}/subscription/${encodeURIComponent(code)}/manage/link`, {
      headers: { Authorization: `Bearer ${secret()}` },
      cache: 'no-store',
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    const json = await res.json();
    if (!res.ok || !json.status || !json.data?.link) return { ok: false, error: json.message ?? 'Card page not available', status: res.status };
    return { ok: true, url: json.data.link };
  } catch (e) {
    return { ok: false, error: (e as Error).message };
  }
}

// Platform's default cut of member dues routed through a gym's subaccount, as a
// percentage. Used when a gym has no explicit platform_commission_pct set, so we
// never silently create a 0% subaccount (which would settle 100% to the gym).
export const DEFAULT_PLATFORM_COMMISSION_PCT = 1;

export type SubaccountResult = { ok: true; subaccountCode: string } | { ok: false; error: string };

// Create a Paystack subaccount for a gym so member dues settle to the gym's own
// bank. `percentageCharge` is the platform's commission (kept by the main
// account); the rest settles to the subaccount. Returns the subaccount_code to
// store on the gym and pass as `subaccount` on future charges.
export async function createSubaccount(params: {
  businessName: string;
  bankCode: string;
  accountNumber: string;
  percentageCharge: number;
}): Promise<SubaccountResult> {
  try {
    const res = await fetch(`${PAYSTACK_BASE}/subaccount`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${secret()}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        business_name: params.businessName,
        settlement_bank: params.bankCode,
        account_number: params.accountNumber,
        percentage_charge: params.percentageCharge,
      }),
      cache: 'no-store',
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    const json = await res.json();
    if (!res.ok || !json.status || !json.data) return { ok: false, error: json.message ?? 'Subaccount creation failed' };
    return { ok: true, subaccountCode: json.data.subaccount_code };
  } catch (e) {
    return { ok: false, error: (e as Error).message };
  }
}

// Update an existing subaccount's commission. Paystack locks percentage_charge
// at creation, so changing a gym's commission after the fact needs this PUT —
// without it, edits would only ever touch our DB and not the live split.
export async function updateSubaccountCommission(subaccountCode: string, percentageCharge: number): Promise<{ ok: true } | { ok: false; error: string }> {
  try {
    const res = await fetch(`${PAYSTACK_BASE}/subaccount/${encodeURIComponent(subaccountCode)}`, {
      method: 'PUT',
      headers: { Authorization: `Bearer ${secret()}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ percentage_charge: percentageCharge }),
      cache: 'no-store',
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    const json = await res.json();
    if (!res.ok || !json.status) return { ok: false, error: json.message ?? 'Subaccount update failed' };
    return { ok: true };
  } catch (e) {
    return { ok: false, error: (e as Error).message };
  }
}

export type SubaccountInfo = { subaccountCode: string; percentageCharge: number; active: boolean };

// Fetch a subaccount by code. Used by the reconciliation sweep to check
// whether a gym's stored code still resolves at Paystack — it can stop
// resolving if the subaccount was created under a different key/mode, or
// deleted there — and, when it does, to compare its live percentage_charge
// against ours before deciding whether a push is even needed.
//
// `status` on failure carries the HTTP status we actually got back (404 for a
// genuine "no such subaccount"), or null when we never got one at all — a
// thrown fetch (timeout/dropped connection) or a JSON-parse failure land in
// the same catch as network errors. Callers that need to tell "truly gone"
// apart from "this one GET hiccuped" key off that distinction — see
// lib/reconcile-core.ts planGymSplitFix.
export async function getSubaccount(code: string): Promise<{ ok: true; data: SubaccountInfo } | { ok: false; error: string; status: number | null }> {
  try {
    const res = await fetch(`${PAYSTACK_BASE}/subaccount/${encodeURIComponent(code)}`, {
      headers: { Authorization: `Bearer ${secret()}` },
      cache: 'no-store',
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    const json = await res.json();
    if (!res.ok || !json.status || !json.data) return { ok: false, error: json.message ?? 'Subaccount fetch failed', status: res.status };
    return {
      ok: true,
      data: {
        subaccountCode: json.data.subaccount_code,
        percentageCharge: Number(json.data.percentage_charge),
        active: Boolean(json.data.active),
      },
    };
  } catch (e) {
    return { ok: false, error: (e as Error).message, status: null };
  }
}

export type RecipientResult = { ok: true; recipientCode: string } | { ok: false; error: string; status?: number };

// Create a transfer recipient (NUBAN) for instructor payouts. Paystack
// de-duplicates identical recipients server-side, so calling this twice with
// the same account is harmless — but we still cache the code on the payout row.
export async function createTransferRecipient(params: {
  name: string;
  accountNumber: string;
  bankCode: string;
}): Promise<RecipientResult> {
  try {
    const res = await fetch(`${PAYSTACK_BASE}/transferrecipient`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${secret()}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        type: 'nuban',
        name: params.name,
        account_number: params.accountNumber,
        bank_code: params.bankCode,
        currency: 'NGN',
      }),
      cache: 'no-store',
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    const json = await res.json();
    if (!res.ok || !json.status || !json.data) return { ok: false, error: json.message ?? 'Recipient creation failed', status: res.status };
    return { ok: true, recipientCode: json.data.recipient_code };
  } catch (e) {
    return { ok: false, error: (e as Error).message };
  }
}

export type TransferResult =
  | { ok: true; transferCode: string; status: string }
  // `ambiguous`: the request may have reached Paystack (timeout, dropped
  // connection, 5xx, unreadable body). The transfer might be queued, so the
  // caller must NOT treat it as failed and retry with a new reference.
  | { ok: false; error: string; ambiguous?: boolean };

// Move money from the Paystack balance to a recipient. `reference` is OUR
// idempotency key — Paystack rejects a duplicate reference, so retrying a
// payout can never double-pay. Status comes back 'success' (instant),
// 'pending'/'queued' (webhook will confirm), or 'otp' (someone with access to
// the Paystack account has to approve it; Paystack abandons it after 30
// minutes). An 'otp' transfer exists and can still pay out, so it is not a
// failure.
export async function initiateTransfer(params: {
  amountKobo: number;
  recipientCode: string;
  reference: string;
  reason?: string;
}): Promise<TransferResult> {
  try {
    const res = await fetch(`${PAYSTACK_BASE}/transfer`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${secret()}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        source: 'balance',
        amount: params.amountKobo,
        recipient: params.recipientCode,
        reference: params.reference,
        reason: params.reason,
        currency: 'NGN',
      }),
      cache: 'no-store',
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    let json: { status?: boolean; message?: string; data?: { status?: string; transfer_code?: string } };
    try { json = await res.json(); } catch {
      return { ok: false, error: `Paystack returned an unreadable response (${res.status})`, ambiguous: res.ok || res.status >= 500 };
    }
    if (res.status >= 500) return { ok: false, error: json.message ?? `Paystack error ${res.status}`, ambiguous: true };
    if (!res.ok || !json.status || !json.data) return { ok: false, error: json.message ?? 'Transfer failed' };
    return { ok: true, transferCode: json.data.transfer_code ?? '', status: json.data.status ?? '' };
  } catch (e) {
    // Network failure or timeout after the request was sent: outcome unknown.
    return { ok: false, error: (e as Error).message, ambiguous: true };
  }
}

export type Bank = { name: string; code: string };

// List Nigerian banks/fintechs for the payout dropdown. Paginates via Paystack's
// cursor, de-dupes by code, sorts by name. Cached a day (the list rarely
// changes). Returns [] if Paystack isn't configured or the call fails — the
// payout form then falls back to manual bank-code entry.
export async function listBanks(): Promise<Bank[]> {
  if (!process.env.PAYSTACK_SECRET_KEY) return [];
  // One limit for the whole list, because the page is waiting for it.
  const signal = AbortSignal.timeout(8_000);
  const banks = new Map<string, Bank>();
  let next: string | null = '';
  for (let page = 0; next !== null && page < 6; page++) {
    const cursor: string = next && `&next=${encodeURIComponent(next)}`;
    // Asked for twice: stopping here leaves out every bank after this page, and
    // its owner would think we don't support it.
    const answer = await bankPage(cursor, signal) ?? await bankPage(cursor, signal);
    if (!answer) break;
    for (const b of answer.data) {
      if (b?.code && b?.name && !banks.has(String(b.code))) banks.set(String(b.code), { name: b.name, code: String(b.code) });
    }
    next = answer.next;
  }
  return [...banks.values()].sort((a, b) => a.name.localeCompare(b.name));
}

async function bankPage(cursor: string, signal: AbortSignal): Promise<{ data: Array<{ code?: string | number; name?: string }>; next: string | null } | null> {
  let reason: unknown;
  try {
    const res = await fetch(`${PAYSTACK_BASE}/bank?currency=NGN&use_cursor=true&perPage=100${cursor}`, {
      headers: { Authorization: `Bearer ${secret()}` },
      next: { revalidate: 86400 },
      signal,
    });
    const json = await res.json();
    if (res.ok && json.status && Array.isArray(json.data)) return { data: json.data, next: json.meta?.next || null };
    reason = json.message ?? `HTTP ${res.status}`;
  } catch (e) {
    reason = e;
  }
  console.error('[paystack] bank list not complete:', redactOperationalText(reason));
  return null;
}

/** `error` here is written for the person filling in the form. */
export type ResolveResult = { ok: true; accountName: string } | { ok: false; error: string };

const ACCOUNT_NOT_FOUND = 'We couldn’t find that account. Check the number and the bank, then try again.';
const ACCOUNT_NOT_CHECKED = 'We couldn’t check this account with the bank just now. Please try again in a few minutes.';
const CHECKS_REFUSED = 'We can’t check bank accounts at the moment. The problem is on our side, not with your details, and GymFlow’s team has been told. Please try again later.';

function notChecked(reason: string, saw: string): ResolveResult {
  console.error('[paystack] account check failed:', redactOperationalText(reason));
  reportProblem('a bank account could not be checked', reason, { saw });
  return { ok: false, error: saw };
}

// Verify a bank account ("resolve") — returns the real account-holder name for a
// given account number + bank code, so payouts can't be saved to a typo'd account.
//
// An answer is kept for a quarter of an hour, because the form asks twice: once
// for "Verify account" and once more when the account is saved. Next keeps only
// good answers, so a refusal is always asked again.
export async function resolveAccount(accountNumber: string, bankCode: string): Promise<ResolveResult> {
  try {
    const res = await fetch(`${PAYSTACK_BASE}/bank/resolve?account_number=${encodeURIComponent(accountNumber)}&bank_code=${encodeURIComponent(bankCode)}`, {
      headers: { Authorization: `Bearer ${secret()}` },
      next: { revalidate: 900 },
      signal: AbortSignal.timeout(QUICK_TIMEOUT_MS),
    });
    const json = await res.json();
    if (res.ok && json.status && json.data) return { ok: true, accountName: json.data.account_name };
    // 400 and 422 are about the details typed in. Anything else is not something
    // retyping the number would fix.
    if (res.status === 400 || res.status === 422) return { ok: false, error: ACCOUNT_NOT_FOUND };
    // Our key or a limit on it: waiting a few minutes won't help either.
    const refused = [401, 403, 429].includes(res.status);
    return notChecked(`Paystack refused (${res.status}): ${json.message ?? ''}`, refused ? CHECKS_REFUSED : ACCOUNT_NOT_CHECKED);
  } catch (e) {
    return notChecked((e as Error).message, ACCOUNT_NOT_CHECKED);
  }
}

// Paystack answers with a payment's plan in two fields: `plan` can be the code
// alone, and `plan_object` holds the details (an empty object without a plan).
function planOf(t: { plan?: unknown; plan_object?: { plan_code?: unknown } | null }): unknown {
  if (t.plan_object?.plan_code) return t.plan_object;
  return typeof t.plan === 'string' && t.plan ? { plan_code: t.plan } : t.plan ?? null;
}

export type PaystackTxn = {
  reference: string;
  status: string;
  amountKobo: number;
  paidAt: string | null;
  channel: string | null;
  createdAt: string | null;
  /** Why the bank or Paystack said no, in their words. */
  reason: string | null;
  /** Restricted event-shaped subset used to repair a dropped charge webhook.
   * Authorization tokens and customer contact details are deliberately absent. */
  memberEventData: Record<string, unknown>;
};

export type ListTransactionsPageResult =
  | { ok: true; transactions: PaystackTxn[]; page: number; complete: boolean }
  | { ok: false; error: string };

// Fetch exactly one bounded provider page. The reconciliation worker persists
// `page` between invocations and advances its watermark only after `complete`,
// so a high-volume window is spread across runs without a silent page cap or an
// unbounded in-memory array.
export async function listTransactionsPage(params: {
  from: Date;
  to?: Date;
  status?: 'success' | 'failed' | 'abandoned';
  page: number;
  perPage?: number;
}): Promise<ListTransactionsPageResult> {
  try {
    const perPage = Math.max(1, Math.min(params.perPage ?? 200, 200));
    const page = Math.max(1, Math.floor(params.page));
    const qs = new URLSearchParams({
      perPage: String(perPage),
      page: String(page),
      from: params.from.toISOString(),
      ...(params.to ? { to: params.to.toISOString() } : {}),
      ...(params.status ? { status: params.status } : {}),
    });
    const res = await fetch(`${PAYSTACK_BASE}/transaction?${qs}`, {
      headers: { Authorization: `Bearer ${secret()}` },
      cache: 'no-store',
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    const json = await res.json();
    if (!res.ok || !json.status || !Array.isArray(json.data)) {
      return { ok: false, error: json.message ?? 'Transaction list failed' };
    }
    const transactions: PaystackTxn[] = [];
    for (const t of json.data) {
      if (!t?.reference) continue;
      transactions.push({
        reference: String(t.reference),
        status: String(t.status ?? ''),
        amountKobo: Number(t.amount ?? 0),
        paidAt: t.paid_at ? String(t.paid_at) : null,
        channel: t.channel ? String(t.channel) : null,
        createdAt: t.created_at ? String(t.created_at) : null,
        reason: t.gateway_response ? String(t.gateway_response) : null,
        memberEventData: {
          reference: t.reference,
          amount: t.amount,
          currency: t.currency,
          channel: t.channel,
          metadata: t.metadata ?? {},
          plan: planOf(t),
          customer: { customer_code: t.customer?.customer_code },
          subscription: { subscription_code: t.subscription?.subscription_code },
          subscription_code: t.subscription_code,
          subaccount: t.subaccount,
          fees_split: t.fees_split,
        },
      });
    }
    const pageCount = Number(json.meta?.pageCount ?? json.meta?.page_count ?? 0);
    const complete = json.data.length < perPage || (Number.isFinite(pageCount) && pageCount > 0 && page >= pageCount);
    return { ok: true, transactions, page, complete };
  } catch (e) {
    return { ok: false, error: (e as Error).message };
  }
}

export type TransferVerifyResult =
  | { ok: true; status: string; transferCode: string | null }
  // `neverReceived` is true only when Paystack itself says it has no transfer
  // with that reference. A payout is sent again on the strength of it, so an
  // error, an outage or wording we don't recognise must not set it.
  | { ok: false; error: string; neverReceived?: boolean };

// Look up a transfer: by its transfer_code when Paystack gave us one, otherwise
// by the reference we saved before sending it. Payout completion normally
// arrives via the transfer.success webhook; when that delivery is dropped the
// payout sits in 'approved' forever (and blocks the instructor's next request
// via the one-open-payout guard). Reconciliation polls this to resolve them.
// The `reason` Paystack returns is the text WE sent with the transfer, not why
// it failed, so it is not read.
export async function getTransfer(by: { code: string } | { reference: string }): Promise<TransferVerifyResult> {
  const byCode = 'code' in by;
  const path = byCode ? `/transfer/${encodeURIComponent(by.code)}` : `/transfer/verify/${encodeURIComponent(by.reference)}`;
  try {
    const res = await fetch(`${PAYSTACK_BASE}${path}`, {
      headers: { Authorization: `Bearer ${secret()}` },
      cache: 'no-store',
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    const json = await res.json();
    if (!res.ok || !json.status) {
      const error = String(json.message ?? `Transfer lookup failed (${res.status})`);
      return {
        ok: false, error,
        neverReceived: !byCode && (res.status === 404 || res.status === 400)
          && /(?:transfer|reference).*(?:not found|does not exist)/i.test(error),
      };
    }
    const d = json.data ?? {};
    return { ok: true, status: String(d.status ?? ''), transferCode: d.transfer_code ? String(d.transfer_code) : null };
  } catch (e) {
    return { ok: false, error: (e as Error).message };
  }
}

export type VerifyResult =
  | { ok: true; status: string; amountKobo: number; currency: string; reference: string; metadata: Record<string, unknown>; channel: string | null; split: SplitRecord; memberEventData: Record<string, unknown> }
  // `definiteFailure` is true only when Paystack itself answered that it has no
  // such transaction (400/404). Everything else — a network failure, timeout,
  // 5xx/429, a key or config problem, an unreadable body — says nothing about
  // the payment, which may well have gone through. A return page must not tell
  // that payer the charge failed or invite them to pay again
  // (lib/payment-return.ts). `error` is for logs, never for display.
  | { ok: false; error: string; definiteFailure: boolean };

export async function verifyTransaction(reference: string): Promise<VerifyResult> {
  try {
    const res = await fetch(`${PAYSTACK_BASE}/transaction/verify/${encodeURIComponent(reference)}`, {
      headers: { Authorization: `Bearer ${secret()}` },
      cache: 'no-store',
      signal: AbortSignal.timeout(QUICK_TIMEOUT_MS),
    });
    const json = await res.json();
    if (!res.ok || !json.status || !json.data) {
      // Only Paystack's own "no such reference" is definite; a 2xx without data,
      // a 401 (our key) or a 5xx/429 leaves the payment's fate unknown.
      return { ok: false, error: json.message ?? 'Verify failed', definiteFailure: res.status === 400 || res.status === 404 };
    }
    const d = json.data;
    // The post-checkout callbacks fulfil from this response rather than the
    // webhook body, so the split has to survive the round trip too — otherwise
    // whichever of the two races in first decides whether commission is
    // recorded at all.
    // Keep just the fields needed for recurring fulfillment. Authorization
    // tokens and complete provider/customer responses never reach callbacks.
    const memberEventData = {
      reference: d.reference, amount: d.amount, currency: d.currency, metadata: d.metadata ?? {},
      paid_at: d.paid_at ?? null,
      plan: planOf(d), customer: { customer_code: d.customer?.customer_code },
      subscription: { subscription_code: d.subscription?.subscription_code },
      subscription_code: d.subscription_code, subaccount: d.subaccount, fees_split: d.fees_split,
    };
    return { ok: true, status: d.status, amountKobo: d.amount, currency: typeof d.currency === 'string' ? d.currency : '', reference: d.reference, metadata: d.metadata ?? {}, channel: d.channel ?? null, split: readSplit(d), memberEventData };
  } catch (e) {
    // Network failure, timeout, missing key, non-JSON body: Paystack was never
    // asked, or never answered.
    return { ok: false, error: (e as Error).message, definiteFailure: false };
  }
}
