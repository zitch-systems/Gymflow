import 'server-only';
import { createAdminClient } from '@/lib/supabase/admin';
import { LEGACY_PLANS, platformPlanCodes } from '@/lib/platform-charge';
import { isPlatformEvent } from '@/lib/platform-fulfill';

// Which subscription flow owns a Paystack charge/subscription/invoice event:
// member auto-renew (member → gym) or platform billing (gym → GymFlow).
//
// One person can be both: an owner whose GymFlow billing email is also the
// email on their own member auto-renew is ONE Paystack customer with two
// mandates. The customer code therefore can't tell the flows apart, and
// checking it first sent that owner's platform charges and dunning to the
// member handler. Signals are taken strongest first, and each one identifies
// a single mandate or plan:
//
//   1. our own metadata.kind (echoed on first charges and subscription.create)
//   2. the Paystack plan code: platform plans come from PAYSTACK_PLAN_*, member
//      plans are created per gym and cached on membership_plans / checkouts
//   3. the subscription code, against both flows' stored mandates
//   4. the customer code, but only when exactly one flow knows that customer
//
// When the customer is known to both flows and nothing above decides it, the
// event is held instead of guessed: a retry if it names a subscription code
// that may yet be bound by its first charge, otherwise a dead letter for
// review.

type Json = Record<string, unknown>;
// Only the generic select/eq/limit chain is needed; the lookups span tables
// whose generated row types differ.
type Lookup = {
  from: (table: string) => {
    select: (columns: string) => {
      eq: (column: string, value: string) => {
        limit: (n: number) => PromiseLike<{ data: unknown[] | null; error: unknown }>;
      };
    };
  };
};

export type PaystackRoute =
  | { kind: 'member' }
  | { kind: 'platform' }
  | { kind: 'other' }
  | { kind: 'ambiguous'; error: string; permanent: boolean };

function str(v: unknown): string | null {
  return typeof v === 'string' && v.length ? v : null;
}

function obj(v: unknown): Json {
  return v && typeof v === 'object' ? v as Json : {};
}

export function isPlatformPlanCode(code: string): boolean {
  if (platformPlanCodes().has(code)) return true;
  return LEGACY_PLANS.some((legacy) => process.env[legacy.env] === code);
}

// A failed lookup must not read as "no match": that would fall through to a
// weaker signal and could route money to the wrong flow. Throw, and let the
// queue retry the event.
async function has(admin: Lookup, table: string, column: string, value: string): Promise<boolean> {
  const { data, error } = await admin.from(table).select(column).eq(column, value).limit(1);
  if (error) throw new Error('Paystack routing lookup failed');
  return Boolean(data?.length);
}

async function anyOf(admin: Lookup, value: string, places: Array<[string, string]>): Promise<boolean> {
  for (const [table, column] of places) {
    if (await has(admin, table, column, value)) return true;
  }
  return false;
}

function decide(member: boolean, platform: boolean): PaystackRoute | null {
  if (member && !platform) return { kind: 'member' };
  if (platform && !member) return { kind: 'platform' };
  return null;
}

export async function routePaystackSubscriptionEvent(event: Json): Promise<PaystackRoute> {
  const name = str(event.event) ?? '';
  const data = obj(event.data);
  const meta = obj(data.metadata);

  const kind = str(meta.kind);
  if (kind === 'member_subscription') return { kind: 'member' };
  if (kind === 'platform_subscription') return { kind: isPlatformEvent(event) ? 'platform' : 'other' };
  // Any other explicit kind (membership_renewal, …) belongs to a flow that is
  // not a subscription; leave the platform classifier's answer unchanged.
  if (kind) return { kind: isPlatformEvent(event) ? 'platform' : 'other' };

  const subscription = obj(data.subscription);
  const planCode = str(obj(data.plan).plan_code) ?? str(obj(subscription.plan).plan_code);
  const lifecycle = name.startsWith('subscription.') || name.startsWith('invoice.');
  // A metadata-less charge.success is a subscription cycle only when Paystack
  // attached the plan object; one-off charges never carry one.
  if (!lifecycle && !(name === 'charge.success' && planCode)) return { kind: 'other' };

  const admin = createAdminClient() as unknown as Lookup;

  if (planCode) {
    if (isPlatformPlanCode(planCode)) return { kind: 'platform' };
    const memberPlan = await anyOf(admin, planCode, [
      ['membership_plans', 'paystack_plan_code'],
      ['membership_plans', 'paystack_plan_code_trainer'],
      ['member_payment_checkouts', 'provider_plan_code'],
    ]);
    if (memberPlan) return { kind: 'member' };
  }

  const subCode = str(data.subscription_code) ?? str(subscription.subscription_code);
  if (subCode) {
    const member = await has(admin, 'member_subscriptions', 'paystack_subscription_code', subCode);
    const platform = await anyOf(admin, subCode, [
      ['gyms', 'paystack_subscription_code'],
      ['platform_payment_coverage', 'subscription_code'],
      ['platform_payment_coverage', 'superseded_subscription_code'],
    ]);
    const decided = decide(member, platform);
    if (decided) return decided;
    if (member && platform) {
      return { kind: 'ambiguous', permanent: true, error: 'subscription code is bound to both member and platform billing' };
    }
  }

  const custCode = str(obj(data.customer).customer_code);
  if (custCode) {
    const member = await has(admin, 'member_subscriptions', 'paystack_customer_code', custCode);
    const platform = await has(admin, 'gyms', 'paystack_customer_code', custCode);
    const decided = decide(member, platform);
    if (decided) return decided;
    if (member && platform) {
      return {
        kind: 'ambiguous',
        // An unbound subscription code can become decisive once its first
        // charge binds it; without one, nothing later will settle the question.
        permanent: !subCode,
        error: 'Paystack customer has both member and platform mandates and the event names neither plan nor a bound subscription',
      };
    }
  }

  // Nothing local recognises the event. Keep the platform classifier as the
  // default so unmatched platform charges still reach its repair path.
  return { kind: isPlatformEvent(event) ? 'platform' : 'other' };
}
