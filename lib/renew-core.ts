import type { SupabaseClient } from '@supabase/supabase-js';
import { openGymCheckout } from '@/lib/gym-checkout';
import { PAY_AT_THE_DESK, reportProviderProblem } from '@/lib/provider-problem';
import { reserveMemberCheckout } from '@/lib/member-checkout';
import { gymCommission } from '@/lib/paystack-payloads';
import { offersTrainer, planTotalKobo, trainerAddonPrice } from '@/lib/plan-addon';
import { isOfflineGym } from '@/lib/gym-status';
import type { Gym } from '@/lib/gym-columns';
import { loadGymSettlement } from '@/lib/gym-settlement';
import { friendlyDbError } from '@/lib/db-error';

// Opening a Paystack checkout for a membership renewal. Shared by the web
// Server Action (lib/actions/renew.ts) and the Android app's /api/app/renew —
// the two differ only in where Paystack sends the member afterwards, so that is
// the one thing passed in.

/* eslint-disable @typescript-eslint/no-explicit-any */
// See lib/checkin-core.ts for why the client type is loose here.
type Sb = SupabaseClient<any, any, any>;
type GymRow = Gym;

export type RenewResult = { ok: true; url: string; reference?: string } | { ok: false; error: string };

/**
 * Initialize a renewal checkout and hand back the authorization URL.
 *
 * Validates the plan belongs to the member's gym, prices it (plan + optional
 * trainer add-on) and initializes the transaction. Nothing here credits the
 * membership: the webhook — and the callback, as backup — record the payment
 * and extend the subscription once Paystack confirms charge.success.
 *
 * `withTrainer` is the member's opt-in to the plan's private-trainer add-on.
 * It's a request, not an instruction: the plan row decides whether the add-on
 * exists and what it costs, so a client that asks for a trainer on a plan that
 * doesn't offer one simply pays the plan price.
 */
export async function startRenewalCore(
  supabase: Sb,
  user: { id: string; email?: string | null },
  gym: GymRow,
  planId: string,
  withTrainer: boolean,
  callbackUrl: string | undefined,
): Promise<RenewResult> {
  if (!process.env.PAYSTACK_SECRET_KEY) {
    await reportProviderProblem('member payments are not set up', 'PAYSTACK_SECRET_KEY is not set', { gymId: gym.id, source: 'renewal' });
    return { ok: false, error: PAY_AT_THE_DESK };
  }
  // Never open a checkout for a gym the platform has switched off. `subaccount`
  // below routes the split straight to the gym's own bank, so without this a
  // suspended tenant kept taking real money — and GymFlow would owe the member
  // either a membership it has disabled or a refund. Checked before the plan
  // lookup: the answer doesn't depend on which plan was asked for.
  if (isOfflineGym(gym)) {
    return { ok: false, error: 'This gym is not accepting payments right now. Please contact the gym.' };
  }

  const { data: plan, error: planError } = await supabase
    .from('membership_plans')
    .select('id, name, price, duration_days, duration_months, trainer_addon_enabled, trainer_addon_price')
    .eq('id', planId).eq('gym_id', gym.id).eq('is_active', true)
    .maybeSingle();
  if (planError) return { ok: false, error: friendlyDbError(planError, 'We couldn’t load that plan just now. Please try again.') };
  if (!plan) return { ok: false, error: 'Plan not found.' };

  // Settlement routing and commission are private gym columns (the member's
  // session can't read them); load them on the service role. Without them the
  // split can't be built, and opening the checkout anyway would settle the
  // gym's money to the platform account — so refuse instead.
  const settlement = await loadGymSettlement(gym.id);
  if (!settlement) {
    return { ok: false, error: 'Payments are temporarily unavailable. Please try again shortly.' };
  }

  const trainerAddon = withTrainer && offersTrainer(plan);
  const amountKobo = planTotalKobo(plan, trainerAddon);
  const checkout = await reserveMemberCheckout({
    gymId: gym.id, memberId: user.id, planId: plan.id, amountKobo,
    durationDays: plan.duration_days, durationMonths: plan.duration_months, trainerAddon,
    trainerAddonPriceKobo: trainerAddon ? Math.round(trainerAddonPrice(plan) * 100) : 0,
  });
  if (!checkout.ok) return checkout;

  return openGymCheckout({
    reference: checkout.reference,
    email: user.email ?? '',
    amountKobo,
    metadata: {
      member_id: user.id, gym_id: gym.id, plan_id: plan.id,
      duration_days: plan.duration_days, duration_months: plan.duration_months,
      trainer_addon: trainerAddon,
      expected_amount_kobo: amountKobo,
      kind: 'membership_renewal',
    },
    callbackUrl,
    subaccount: (settlement.paystack_subaccount_code ?? '').trim() || null,
    // The gym's commission arrangement travels with the charge: a fixed-mode
    // gym owes a flat fee per payment, and it has to be the same flat fee
    // whichever door the member paid through (web, WhatsApp, the app).
    commission: gymCommission(settlement),
  }, { gymId: gym.id, source: 'renewal' });
}
