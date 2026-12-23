import { UserError } from '@/lib/action-error';
import { redactOperationalText } from '@/lib/operational-core';
import type { Database } from '@/lib/database.types';

// Since 20261211140100_gym_private_columns (and 20261211170300 for the billing
// lifecycle columns), an end-user session (members AND staff) holds SELECT on
// public.gyms only for the columns below; select('*')
// or an embedded gyms(*) on the user client fails with "permission denied".
// The private columns (settlement bank, Paystack codes, commission terms, CAC)
// are read on the service role in server code, or by owners / managers /
// platform admins through the gym_private_settings RPC.

/** Columns an end-user session may read from public.gyms. Keep in step with
 *  the GRANT in the migration: a column missing there fails the whole select. */
export const GYM_COLUMNS = [
  'id', 'name', 'slug', 'description', 'logo_url', 'address', 'city', 'state', 'country', 'phone',
  'email', 'website', 'status', 'created_at',
  'updated_at', 'timezone', 'currency', 'max_members', 'subscription_plan', 'tagline',
  'hero_image_url', 'landing_enabled', 'landing_content', 'instructor_revenue_share_pct',
  'brand_color', 'member_freeze_enabled', 'amenities',
  'instagram_posts', 'integrations', 'social_links', 'gallery_urls',
  'notif_class_reminders', 'notif_renewal_nudges', 'notif_payment_receipts',
  'payouts_locked', 'member_code', 'notif_membership_updates', 'two_factor_required',
  'accent_color', 'accent_ink', 'capacity', 'day_pass_price', 'joining_fee',
  'backup_frequency', 'backup_email', 'backup_last_run_at',
  'legacy_full_access',
].join(', ');

/** Columns only owners/managers/platform admins (via RPC) and the service role read. */
export const GYM_PRIVATE_COLUMNS = [
  'bank_code', 'bank_name', 'account_number', 'account_name',
  'paystack_subaccount_code', 'paystack_customer_code', 'paystack_subscription_code',
  'paystack_sync_error', 'paystack_sync_checked_at', 'payout_name_match_override',
  'platform_commission_pct', 'platform_commission_mode', 'platform_commission_fixed_amount',
  'cac_number', 'cac_certificate_path',
] as const;

/** The gym's GymFlow subscription lifecycle (20261211170300). Not readable by
 *  end-user sessions on the table; admin-console staff of the gym and platform
 *  admins read them through the gym_billing_status RPC, the service role
 *  directly. subscription_plan is NOT here: it is the feature tier every
 *  surface gates on (lib/entitlements.ts) and stays in GYM_COLUMNS. */
export const GYM_BILLING_COLUMNS = [
  'subscription_status', 'trial_ends_at', 'subscription_current_period_end', 'subscription_billing_cycle',
] as const;

type GymRow = Database['public']['Tables']['gyms']['Row'];
type PrivateKey = Extract<(typeof GYM_PRIVATE_COLUMNS)[number] | (typeof GYM_BILLING_COLUMNS)[number], keyof GymRow>;

/** A gym row as an end-user session can read it. */
export type Gym = Omit<GymRow, PrivateKey>;

/** gym_billing_status(p_gym_ids) row: what gymBillingState() derives from. */
export type GymBillingStatus = {
  id: string;
  subscription_status: string | null;
  trial_ends_at: string | null;
  subscription_current_period_end: string | null;
  subscription_billing_cycle: string | null;
};

/** gym_private_settings(p_gym_id) row. */
export type GymPrivateSettings = {
  id: string;
  bank_code: string | null;
  bank_name: string | null;
  account_number: string | null;
  account_name: string | null;
  paystack_subaccount_code: string | null;
  paystack_customer_code: string | null;
  paystack_subscription_code: string | null;
  paystack_sync_error: string | null;
  paystack_sync_checked_at: string | null;
  payout_name_match_override: boolean | null;
  platform_commission_pct: number | null;
  platform_commission_mode: string | null;
  platform_commission_fixed_amount: number | null;
  cac_number: string | null;
  cac_certificate_path: string | null;
};

/** Where a member's payment to this gym settles, and on what commission. */
export type GymSettlement = Pick<GymRow,
  'id' | 'paystack_subaccount_code' | 'platform_commission_pct' | 'platform_commission_mode' | 'platform_commission_fixed_amount'>;
export const GYM_SETTLEMENT_COLUMNS =
  'id, paystack_subaccount_code, platform_commission_pct, platform_commission_mode, platform_commission_fixed_amount';

type RpcCapable = { rpc: (fn: never, args: never) => PromiseLike<{ data: unknown; error: unknown }> };

/** The message is for whoever is looking at the screen; the cause goes to the log. */
function unreadable(what: string, error: unknown): UserError {
  const { code, message } = (error ?? {}) as { code?: string; message?: string };
  console.error(`[gym] ${what} could not be read:`, redactOperationalText([code, message].filter(Boolean).join(' ') || error, 500));
  return new UserError(`Could not load the gym’s ${what}. Please try again.`);
}

/** gym_private_settings for several gyms, keyed by gym id. Gyms the caller is
 *  not owner/manager of (and every gym, for a non-platform-admin) are simply
 *  absent from the map. An RPC error THROWS. It used to read as an empty map,
 *  which the screens took for real answers: the operator's gym list showed 0%
 *  commission in a box they could save, and Settings told a connected gym it
 *  had no payout account. */
export async function readGymPrivateSettings(
  supabase: RpcCapable, gymIds: string[],
): Promise<Map<string, GymPrivateSettings>> {
  if (gymIds.length === 0) return new Map();
  const { data, error } = await supabase.rpc('gym_private_settings' as never, { p_gym_ids: gymIds } as never);
  if (error) throw unreadable('payment settings', error);
  return new Map(((data as GymPrivateSettings[] | null) ?? []).map((r) => [r.id, r]));
}

/** gym_billing_status for several gyms, keyed by gym id. Gyms the caller does
 *  not work at in an admin-console role (and every gym, for a member) are
 *  absent from the map. An RPC error THROWS: the admin console gates on the
 *  result, and an empty answer must not be mistaken for "no billing state, let
 *  them in". */
export async function readGymBillingStatus(
  supabase: RpcCapable, gymIds: string[],
): Promise<Map<string, GymBillingStatus>> {
  if (gymIds.length === 0) return new Map();
  const { data, error } = await supabase.rpc('gym_billing_status' as never, { p_gym_ids: gymIds } as never);
  if (error) throw unreadable('billing status', error);
  return new Map(((data as GymBillingStatus[] | null) ?? []).map((r) => [r.id, r]));
}
