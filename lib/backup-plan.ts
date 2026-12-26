// Pure decision logic for gym backups: what is due, what a file is called,
// what never goes in, how many to keep.
//
// Deliberately free of `server-only` and of any Supabase import so the vitest
// suite exercises it directly — the same split as lib/csv.ts and
// scripts/migrate-plan.mjs. The scheduling rule in particular fails silently
// when it is wrong (a gym simply stops being backed up), which is the worst
// possible thing to leave untested.

export type BackupFrequency = 'off' | 'daily' | 'weekly' | 'monthly';

const PERIOD_DAYS: Record<Exclude<BackupFrequency, 'off'>, number> = {
  daily: 1,
  weekly: 7,
  monthly: 30,
};

/**
 * Tables held back from the archive on purpose, and why. The reasons go into every
 * archive's manifest.
 *
 * Written down because the instinct on a "backup" feature is to include
 * everything, and the first four of these would put payment credentials and
 * bank account numbers into a zip that people download and pass on.
 */
export const EXCLUDED_TABLES: Record<string, string> = {
  saved_cards: 'payment credentials — never leaves the database',
  gym_payout_accounts: 'bank account numbers',
  instructor_bank_details: 'bank account numbers',
  payout_change_requests: 'contains bank details mid-change',
  audit_logs: 'operational log, not the gym’s record, and far larger than everything else combined',
  notifications: 'transient in-app messages',
  email_events: 'delivery telemetry',
  reminder_logs: 'delivery telemetry',
  export_logs: 'delivery telemetry',
  client_errors: 'crash telemetry',
  checkin_codes: 'short-lived one-time codes',
  platform_payments: 'GymFlow’s billing of the gym, not the gym’s own data',
  platform_payment_coverage: 'GymFlow’s billing of the gym, not the gym’s own data',
  profiles: 'names and contact details are in members.csv and staff.csv',
  profile_health_note_audit: 'health notes are left out, and so is who changed them',
  staff_invites: 'open invitations and their secret codes',
  staff_financial_operations: 'what staff entered for a desk payment — payments.csv has the receipt number and reason',
  member_payment_checkouts: 'checkouts opened at Paystack — payments.csv has the ones that were paid',
  member_auto_renewal_intents: 'checkouts opened at Paystack',
  whatsapp_payment_intents: 'checkouts opened at Paystack',
  whatsapp_messages: 'private conversations, not the gym’s record',
  whatsapp_contact_gyms: 'who wrote to the gym on WhatsApp',
  whatsapp_email_otps: 'short-lived one-time codes',
  whatsapp_flow_sessions: 'half-filled WhatsApp forms',
  gym_whatsapp_settings: 'a few switches, set again on the WhatsApp page',
  gym_ai_settings: 'holds the gym’s own AI key',
  support_tickets: 'messages to GymFlow',
  gym_backups: 'the list of these archives',
  gym_backup_jobs: 'when the next archive is due',
  equipment_maintenance: 'not used by GymFlow',
  instructor_pricing: 'not used by GymFlow',
  reminders: 'not used by GymFlow',
  salary_payments: 'not used by GymFlow',
  staff: 'not used by GymFlow',
};

/** Columns held back from the tables that do go in, by reason. */
export const EXCLUDED_COLUMNS: Record<string, readonly string[]> = {
  'which gym it is — the whole archive is one gym’s, and gym.csv has its id': ['*.gym_id'],
  'kept by the database itself': ['*.created_at', '*.updated_at', 'gyms.backup_last_run_at'],
  'bank details and payment credentials': [
    'gyms.bank_code', 'gyms.bank_name', 'gyms.account_number', 'gyms.account_name',
    'gym_staff_links.bank_name', 'gym_staff_links.bank_account_number',
    'instructor_payouts.bank_code', 'instructor_payouts.bank_name', 'instructor_payouts.account_number', 'instructor_payouts.account_name',
    'payments.paystack_authorization_code', 'member_subscriptions.paystack_email_token',
  ],
  'can say something about a person’s health': [
    'profiles.health_notes', 'member_subscriptions.pause_reason', 'memberships.pause_reason', 'instructor_sessions.notes',
  ],
  'means nothing outside GymFlow’s Paystack account': [
    'gyms.paystack_subaccount_code', 'gyms.paystack_customer_code', 'gyms.paystack_subscription_code',
    'gyms.paystack_sync_error', 'gyms.paystack_sync_checked_at',
    'membership_plans.paystack_plan_code', 'membership_plans.paystack_plan_code_trainer',
    'member_subscriptions.paystack_subscription_code', 'member_subscriptions.paystack_customer_code',
    'instructor_payouts.paystack_transfer_code', 'instructor_payouts.paystack_recipient_code',
  ],
  'between the gym and GymFlow, not the gym’s own data': [
    'gyms.status', 'gyms.trial_ends_at', 'gyms.subscription_status', 'gyms.subscription_plan', 'gyms.subscription_billing_cycle',
    'gyms.subscription_current_period_end', 'gyms.max_members', 'gyms.legacy_full_access',
    'gyms.platform_commission_mode', 'gyms.platform_commission_pct', 'gyms.platform_commission_fixed_amount',
    'gyms.payouts_locked', 'gyms.payout_name_match_override', 'gyms.cac_certificate_path',
  ],
  'in the file somewhere else': [
    'profiles.waiver_signature', 'profiles.member_id', 'profiles.user_id', 'profiles.role', 'profiles.is_active',
    'classes.day_of_week', 'classes.start_time', 'classes.end_time',
  ],
  'in GymFlow’s audit log': ['instructor_payouts.processed_by'],
  'not used by GymFlow': [
    'gym_member_links.status', 'gym_staff_links.status', 'gym_staff_links.salary', 'gym_staff_links.salary_frequency',
    'gym_staff_links.hire_date', 'gym_staff_links.terminated_at', 'gym_staff_links.termination_reason',
    'check_ins.notes', 'check_ins.device_info', 'class_bookings.cancellation_reason',
    'instructor_subscriptions.payment_reference', 'instructor_subscriptions.auto_renew',
  ],
};

/** How many stored archives to keep per gym. Older ones are pruned after each
 *  successful run — storage is not free, and a year of daily extracts of a
 *  member table is a liability rather than an asset. */
export const KEEP_BACKUPS = 8;

/** Select a bounded daily window from a stable, ordered candidate list.
 *
 * A plain `slice(0, limit)` lets one permanently failing tenant occupy a slot
 * forever. Moving the start once per UTC day eventually gives every due tenant
 * a turn while keeping the function's memory/time bound unchanged. */
export function rotatingDailyBatch<T>(rows: readonly T[], limit: number, now: Date = new Date()): T[] {
  if (limit <= 0 || rows.length === 0) return [];
  if (rows.length <= limit) return [...rows];
  const day = Math.floor(now.getTime() / 86_400_000);
  const start = (day * limit) % rows.length;
  return Array.from({ length: limit }, (_, offset) => rows[(start + offset) % rows.length]);
}

/**
 * Is a gym due for a backup?
 *
 * Compares against when the last one actually completed rather than against the
 * calendar, so a cron that didn't fire (or a gym created mid-week) catches up
 * on the next run instead of silently skipping a period. A gym that has never
 * run one is due immediately — the first backup is the one most worth having.
 *
 * The 12-hour grace stops a daily job that runs at 02:20:00 one day and
 * 02:19:58 the next from skipping a day on a technicality.
 */
export function backupDue(
  frequency: string | null | undefined,
  lastRunAt: string | Date | null | undefined,
  now: Date = new Date(),
): boolean {
  if (!frequency || frequency === 'off') return false;
  if (!(frequency in PERIOD_DAYS)) return false;
  if (lastRunAt == null) return true;
  const last = lastRunAt instanceof Date ? lastRunAt : new Date(lastRunAt);
  if (Number.isNaN(last.getTime())) return true;
  const days = PERIOD_DAYS[frequency as Exclude<BackupFrequency, 'off'>];
  const elapsedHours = (now.getTime() - last.getTime()) / 3_600_000;
  return elapsedHours >= days * 24 - 12;
}

/** `backup-<slug>-<YYYY-MM-DD>.zip`. The gym name is staff-supplied and lands
 *  in a Content-Disposition header and an email filename, so it is reduced to
 *  a slug — a quote or newline there would break the header. */
export function backupFilename(gymName: string | null | undefined, on: Date): string {
  const slug = (gymName ?? 'gym').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'gym';
  return `backup-${slug}-${on.toISOString().slice(0, 10)}.zip`;
}

/**
 * Storage key inside the gym-backups bucket.
 *
 * The first segment MUST be the gym id: the bucket's RLS policy scopes reads
 * with split_part(name, '/', 1), so anything else there makes the object
 * unreadable to the gym that owns it. The timestamp keeps two runs on the same
 * day from colliding — upload() uses upsert:false, and "Back up now" after a
 * scheduled run is an ordinary thing to do.
 */
export function backupStoragePath(gymId: string, filename: string, at: Date): string {
  return `${gymId}/${at.toISOString().slice(0, 10)}-${at.getTime()}-${filename}`;
}

/** '1.2 MB' — for an email a person reads, not a log. */
export function humanSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const kb = bytes / 1024;
  if (kb < 1024) return `${kb.toFixed(0)} KB`;
  return `${(kb / 1024).toFixed(1)} MB`;
}
