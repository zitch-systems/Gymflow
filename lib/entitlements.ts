// Plan entitlements — which product features each platform tier includes.
//
// The matrix mirrors the public pricing page (app/pricing/page.tsx); keep them
// in sync. Pure module (no I/O), safe to import from server or client.
//
// This is the single source of truth for "can this gym use feature X?". Gates
// read it via `gymHasFeature(gym, feature)`; UI reads `featuresFor(tier)` to
// show what a plan includes / what an upgrade unlocks. Enforcement points are
// intentionally thin wrappers over this so the policy lives in one place.

import type { PlanTier } from '@/lib/platform-plans';
import { isPlanTier } from '@/lib/platform-plans';

export type Feature =
  | 'qr_checkin'
  | 'paystack_subscriptions'
  | 'email_reminders'
  | 'class_scheduling'
  | 'whatsapp_reminders'
  | 'ai_assistant'
  | 'analytics_exports'
  | 'multi_gym'
  | 'instructor_payouts'
  | 'instructor_portal'
  | 'member_app'
  | 'priority_support';

// Ascending capability order — a tier includes every feature at or below its
// rank ("Everything in Starter" on the pricing page).
const TIER_RANK: Record<PlanTier, number> = { starter: 0, growth: 1 };

// The minimum tier that unlocks each feature (from the pricing matrix).
const FEATURE_MIN_TIER: Record<Feature, PlanTier> = {
  // Starter and up
  paystack_subscriptions: 'starter',
  email_reminders: 'starter',
  // Growth only — "Everything in Starter" + these. Growth is the top tier, so
  // it carries what the retired Scale tier used to gate (multi-gym, payouts,
  // priority support); gyms migrated off Scale keep every feature they had.
  class_scheduling: 'growth',
  whatsapp_reminders: 'growth',
  ai_assistant: 'growth',
  analytics_exports: 'growth',
  multi_gym: 'growth',
  instructor_payouts: 'growth',
  // Starter is the gym's own admin portal, plus the pages its members pay on:
  // renew, wallet, receipts, inbox and profile. The rest of the member app and the
  // whole instructor portal (app/(coach)/layout.tsx) are Growth.
  instructor_portal: 'growth',
  member_app: 'growth',
  // Every door/print/WhatsApp QR points at /checkin inside app/(member) (see
  // app/(admin)/admin/staff-checkin/page.tsx, app/print-qr/[slug]/page.tsx) —
  // there is no check-in path that doesn't require the member app, so this
  // can't be Starter-and-up while member_app is Growth-only.
  qr_checkin: 'growth',
  priority_support: 'growth',
};

// A gym's effective tier. subscription_plan is the tier string; anything
// unrecognized (null / legacy) falls back to the most generous entry tier so a
// mis-set value never silently strips a paying gym of features — the billing
// system, not this map, is the authority on whether they've actually paid.
export function tierOf(gym: { subscription_plan: string | null }): PlanTier {
  return isPlanTier(gym.subscription_plan ?? '') ? (gym.subscription_plan as PlanTier) : 'starter';
}

export function tierHasFeature(tier: PlanTier, feature: Feature): boolean {
  return TIER_RANK[tier] >= TIER_RANK[FEATURE_MIN_TIER[feature]];
}

export function gymHasFeature(gym: { subscription_plan: string | null }, feature: Feature): boolean {
  return tierHasFeature(tierOf(gym), feature);
}

// Every feature a tier includes — for UI ("what's in your plan").
export function featuresFor(tier: PlanTier): Feature[] {
  return (Object.keys(FEATURE_MIN_TIER) as Feature[]).filter((f) => tierHasFeature(tier, f));
}

// Features that moved from "every gym gets this" to Growth-only in the
// Starter repositioning (member app, instructor portal, WhatsApp+AI console).
// Only these — never the features that were already Growth-gated before that
// change (analytics exports, instructor payouts, ...), which a legacy gym was
// never entitled to and shouldn't suddenly gain.
const GRANDFATHERED_FEATURES = new Set<Feature>(['member_app', 'instructor_portal', 'ai_assistant', 'whatsapp_reminders', 'qr_checkin']);

// gymHasFeature, but a gym stamped legacy_full_access (every gym that existed
// before the Starter repositioning — see the migration that backfills it)
// keeps the newly-Growth-gated surfaces it already had, regardless of tier.
// Use this at the surface-level gates (the member app, app/(coach)/layout.tsx,
// the WhatsApp+AI console) that are new as of that change; existing gates that
// predate it (lib/actions/admin-class.ts, the exports, ...) keep calling
// gymHasFeature directly — a legacy Starter gym was never entitled to those and
// this must not change that.
export function gymCanUse(gym: { subscription_plan: string | null; legacy_full_access?: boolean | null }, feature: Feature): boolean {
  if (gymHasFeature(gym, feature)) return true;
  return Boolean(gym.legacy_full_access) && GRANDFATHERED_FEATURES.has(feature);
}

/** What a gym's members can do themselves, for every page, email and message that
 *  offers it. `useApp` is the home screen, check-in and door codes; `book` is class
 *  booking. Paying online belongs to every plan. */
export function membersCan(gym: { subscription_plan?: string | null; legacy_full_access?: boolean | null }): { useApp: boolean; book: boolean } {
  const plan = { ...gym, subscription_plan: gym.subscription_plan ?? null };
  return { useApp: gymCanUse(plan, 'member_app'), book: gymHasFeature(plan, 'class_scheduling') };
}

// Actionable server-action error for a tier-gated feature. Enforcement points
// return this so a Starter gym sees WHY the button failed and where to fix it,
// instead of a generic error.
export function upgradeMessage(feature: Feature): string {
  const tier = requiredTier(feature);
  const label = tier.charAt(0).toUpperCase() + tier.slice(1);
  return `This feature is part of the ${label} plan. Upgrade in Billing → Plans to use it.`;
}

// The lowest tier that unlocks a feature — for upgrade prompts ("upgrade to X").
export function requiredTier(feature: Feature): PlanTier {
  return FEATURE_MIN_TIER[feature];
}

// The member-facing counterpart to upgradeMessage(). A member has no billing
// relationship with GymFlow — the gym is the one that chose the plan — so this
// points them back at the gym instead of at Billing → Plans. Used by the mobile
// API (lib/api-app.ts) and the member Server Actions; the web pages say it with
// components/member/at-the-desk.tsx.
export function memberLockedMessage(gymName: string, surface: string): string {
  return `${gymName} is on a GymFlow plan that doesn’t include ${surface}. Please contact the gym directly.`;
}
