'use server';

import type { Route } from 'next';
import { revalidatePath } from 'next/cache';
import { redirect } from 'next/navigation';
import { getGymBillingStatus, getGymPrivateSettings, requireStaff } from '@/lib/auth/dal';
import { createAdminClient } from '@/lib/supabase/admin';
import { requestOrigin } from '@/lib/request-origin';
import { cardPage } from '@/lib/card-page';
import { initSubscription, getSubscription, disableSubscription } from '@/lib/paystack';
import { PLATFORM_PLANS, isPlanTier, isBillingCycle, planPrice, CYCLE_LABEL, type PlanTier, type BillingCycle } from '@/lib/platform-plans';
import { fmtDate } from '@/lib/format';
import { sendPlatformEmail, platformAppUrl } from '@/lib/email/send';
import { adminOrNull, getGymOwnerEmails } from '@/lib/email/recipients';
import { subscriptionCancelled } from '@/lib/email/templates/platform';
import { logAudit } from '@/lib/audit';
import { saveExtra } from '@/lib/load';
import { redactOperationalText } from '@/lib/operational-core';
import { BILLING_UNAVAILABLE, CHECKOUT_NOT_OPENED, reportProviderProblem } from '@/lib/provider-problem';
import { actionError } from '@/lib/action-error';

// Platform (gym → GymFlow) subscription management. OWNER-only: the dal treats
// 'manager' as "all but billing", so paying for GymFlow is the owner's call.
const OWNER_ROLES = ['gym_owner', 'owner'] as const;

export type StartResult = { ok: true; url: string } | { ok: false; error: string };

// Begin a Paystack Subscription checkout for the gym's GymFlow plan. Returns the
// authorization URL for the client to redirect to. Recurring billing + status
// are then driven entirely by the webhook (lib/platform-fulfill.ts).
export async function startPlatformSubscription(tier: string, cycle: string): Promise<StartResult> {
  if (!isPlanTier(tier)) return { ok: false, error: 'Unknown plan.' };
  if (!isBillingCycle(cycle)) return { ok: false, error: 'Unknown billing cycle.' };
  try {
    return await openCheckout(tier, cycle);
  } catch (e) {
    return { ok: false, error: actionError(e, CHECKOUT_NOT_OPENED) };
  }
}

async function openCheckout(tier: PlanTier, cycle: BillingCycle): Promise<StartResult> {
  const { user, gym } = await requireStaff(OWNER_ROLES);
  const plan = PLATFORM_PLANS[tier];
  const price = planPrice(tier, cycle);
  const planCode = process.env[price.planCodeEnv];
  const report = (reason: string) =>
    reportProviderProblem('a gym could not subscribe to GymFlow', reason, { gymId: gym.id, source: 'platform-billing' });
  if (!process.env.PAYSTACK_SECRET_KEY) {
    await report('PAYSTACK_SECRET_KEY is not set');
    return { ok: false, error: BILLING_UNAVAILABLE };
  }
  if (!planCode) {
    await report(`${price.planCodeEnv} is not set`);
    return { ok: false, error: `The ${CYCLE_LABEL[cycle].toLowerCase()} ${plan.name} plan can’t be bought online yet. Please contact GymFlow support.` };
  }

  // A checkout for the plan the gym is already subscribed to buys nothing and
  // mints a duplicate Paystack mandate that would bill alongside the first, so
  // refuse it: the card for the current tier+cycle renders disabled
  // (components/admin/plan-cards.tsx), which makes this a double-click or a
  // stale tab, not an intent. A DIFFERENT tier or cycle is the switch the UI
  // deliberately allows and goes through — the mandate it replaces is disabled
  // by the fulfiller once the new subscription's first charge settles
  // (retireSupersededMandate in lib/platform-fulfill.ts).
  // The Paystack subscription code is a private gym column: read it through the
  // owner/manager-only RPC rather than the session's gym row.
  // Status and cycle are lifecycle columns, read through gym_billing_status.
  const [privateSettings, billing] = await Promise.all([getGymPrivateSettings(gym.id), getGymBillingStatus(gym.id)]);
  const subscriptionCode = privateSettings?.paystack_subscription_code ?? null;
  if (subscriptionCode && billing?.subscription_status === 'active'
      && gym.subscription_plan === tier && billing.subscription_billing_cycle === cycle) {
    return { ok: false, error: `You’re already on the ${CYCLE_LABEL[cycle].toLowerCase()} ${plan.name} plan.` };
  }
  // Owners reach the console on the apex and on their gym's subdomain; return
  // them to whichever they were using, or the session is gone on arrival.
  const site = await requestOrigin();
  const res = await initSubscription({
    email: gym.email ?? user.email ?? '',
    planCode,
    // Paystack requires an amount even alongside a plan code; the plan's own
    // price is still what recurs. Catalogue value, kept in sync with the
    // Paystack Plan (lib/platform-plans.ts).
    amountKobo: price.amountKobo,
    // `cycle` rides along so the first charge can be fulfilled even if the plan
    // code isn't recognised on the way back (lib/platform-fulfill.ts).
    metadata: { kind: 'platform_subscription', gym_id: gym.id, plan: tier, cycle },
    callbackUrl: site ? `${site}/billing/callback` : undefined,
  });
  if (res.ok) return { ok: true, url: res.authorization_url };
  await report(res.error);
  return { ok: false, error: CHECKOUT_NOT_OPENED };
}

/** Goes to Paystack's page for changing the card, or says why it can't. */
export async function changePlatformCard(): Promise<{ error: string }> {
  try {
    const { gym } = await requireStaff(OWNER_ROLES);
    const code = (await getGymPrivateSettings(gym.id))?.paystack_subscription_code;
    if (!code) return { error: 'This gym has no automatic GymFlow payment.' };
    const page = await cardPage(code, {
      gymId: gym.id, source: 'platform-billing',
      ifEnded: 'Paystack has already ended this subscription. Choose a plan below to start again.',
    });
    if (page.ok) redirect(page.url as Route);
    return { error: page.error };
  } catch (e) {
    return { error: actionError(e) };
  }
}

// Cancel the gym's GymFlow subscription. Disables it at Paystack (stops future
// charges) and reflects 'cancelled' immediately; the subscription.disable webhook
// is the authoritative confirmation. Zero-arg form action — outcome is surfaced
// back on /admin/billing via the query string. The gym keeps access until the
// current period ends.
//
// The query string carries a code, not a sentence. The page used to print
// whatever text was in the link, so anyone could send an owner a link to their
// own billing page that said anything at all. The sentences live on the page
// (app/(admin)/admin/billing/page.tsx).
function backWithError(problem: 'unavailable' | 'none' | 'unconfirmed'): never {
  redirect(`/admin/billing?billing_error=${problem}`);
}

export async function cancelPlatformSubscription(): Promise<void> {
  const { user, gym } = await requireStaff(OWNER_ROLES);
  const report = (reason: string) =>
    reportProviderProblem('a gym could not cancel its GymFlow subscription', reason, { gymId: gym.id, source: 'platform-billing' });
  if (!process.env.PAYSTACK_SECRET_KEY) {
    await report('PAYSTACK_SECRET_KEY is not set');
    backWithError('unavailable');
  }
  const settings = await getGymPrivateSettings(gym.id).catch(() => null);
  // No row is a failed read, not "no subscription": saying there is nothing to
  // cancel would leave an owner being billed and believing they are not.
  if (!settings) backWithError('unconfirmed');
  const code = settings.paystack_subscription_code ?? null;
  if (!code) backWithError('none');
  // Read before the cancel flips the status; only the paid-through date is used.
  const periodEnd = (await getGymBillingStatus(gym.id).catch(() => null))?.subscription_current_period_end ?? null;

  const sub = await getSubscription(code);
  if (!sub.ok) {
    await report(sub.error);
    backWithError('unconfirmed');
  }
  const disabled = await disableSubscription(code, sub.data.emailToken);
  if (!disabled.ok) {
    await report(disabled.error ?? 'no reason given');
    backWithError('unconfirmed');
  }
  // Ends the gym's paid access at period end — which owner did it, and when,
  // has to be answerable from the audit log.
  logAudit({ action: 'platform_subscription_cancelled', table: 'gyms', actorId: user.id, gymId: gym.id, recordId: gym.id, values: { current_period_end: periodEnd } });

  // Owner-verified for this gym → reflect the cancel immediately (service role,
  // since gyms billing columns are not client-writable).
  try {
    const admin = createAdminClient();
    await saveExtra('that a gym cancelled its GymFlow subscription', admin.from('gyms').update({ subscription_status: 'cancelled', updated_at: new Date().toISOString() }).eq('id', gym.id));
  } catch { /* webhook will still flip it */ }

  // Confirmation to every owner, not just whoever clicked: cancelling reads as
  // "did I just delete my gym?", and the paid-through date is the answer. The
  // subscription.disable webhook sends the same mail, and Resend's idempotency
  // key collapses the pair into one delivery.
  if (process.env.RESEND_API_KEY) {
    try {
      const admin = adminOrNull();
      const owners = admin ? await getGymOwnerEmails(admin, gym.id) : [];
      if (owners.length) {
        await sendPlatformEmail({
          to: owners,
          ...subscriptionCancelled({
            gymName: gym.name,
            // Not computed here — the paid period is whatever the last charge
            // bought, and cancelling doesn't shorten it.
            accessEndDate: periodEnd
              ? fmtDate(periodEnd)
              : 'the end of your paid period',
            billingUrl: platformAppUrl('/admin/billing'),
          }),
          template: 'subscription_cancelled',
          idempotencyKey: `platform-cancelled-${code}`,
        });
      }
    } catch (e) {
      // The cancel itself stands.
      console.error('[platform-billing] cancellation email not sent:', redactOperationalText((e as Error).message, 300));
    }
  }

  revalidatePath('/admin/billing');
  redirect('/admin/billing?billing_cancelled=1');
}
