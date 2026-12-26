import 'server-only';
import { zipSync, strToU8 } from 'fflate';
import { createAdminClient } from '@/lib/supabase/admin';
import { toCsv } from '@/lib/csv';
import { chunk } from '@/lib/reconcile-core';
import { load } from '@/lib/load';
import { readBoundedPages, type PageResult } from '@/lib/paged-query';
import { backupFilename, EXCLUDED_COLUMNS, EXCLUDED_TABLES } from '@/lib/backup-plan';

// Scheduling, naming and the exclusion list live in lib/backup-plan.ts — pure,
// so the suite can exercise them without a server-only import. Re-exported here
// so callers have one import for "backups".
export {
  backupDue, backupFilename, backupStoragePath, humanSize,
  EXCLUDED_COLUMNS, EXCLUDED_TABLES, KEEP_BACKUPS, type BackupFrequency,
} from '@/lib/backup-plan';

// Building a gym's data backup: a zip of one CSV per table, plus a manifest.
//
// Shape of the thing: CSVs rather than a SQL dump because the audience is a gym
// owner, not a DBA — the failure this guards against is "GymFlow went away" or
// "we deleted something we shouldn't have", and both are answered by opening
// the file in a spreadsheet. lib/csv.ts does the escaping, including the
// formula-injection guard, so a member named `=HYPERLINK(...)` can't execute in
// whoever opens the archive.

// ── What goes in, and what deliberately does not ──────────────────────────
//
// The gym's operating record. Each entry is a table plus the columns worth
// keeping: `select *` would drag in whatever sensitive column someone adds next.
//
// A list by name goes stale the other way. Refunds, freezes and split opening
// hours were all added to the app and never to this file, so a refunded payment
// looked like a full one in it. test/backup-archive.test.ts now holds it
// against the real database: a new table or column goes in here, or on the lists
// of what is left out in lib/backup-plan.ts.
//
// `person` names the column that points at profiles(id). Those two tables hold
// ids and nothing else, so their CSVs are completed from profiles below — see
// PEOPLE_COLUMNS. `key` is the unique column of a table that has no id.
export const TABLES: { table: string; label: string; columns: string; order: string; key?: string; person?: string }[] = [
  { table: 'membership_plans', label: 'plans', columns: 'id, name, description, price, currency, duration_months, duration_days, is_active, features, trainer_addon_enabled, trainer_addon_price, created_at', order: 'created_at' },
  { table: 'gym_member_links', label: 'members', columns: 'id, user_id, member_id, joined_at, onboarding_method, is_active', order: 'joined_at', person: 'member_id' },
  { table: 'member_subscriptions', label: 'subscriptions', columns: 'id, member_id, plan_id, status, start_date, end_date, paused_at, pause_start, pause_end, auto_debit_enabled, trainer_addon, payment_method, created_at', order: 'created_at' },
  { table: 'memberships', label: 'memberships', columns: 'id, member_id, plan_id, status, start_date, end_date, paused_at, pause_start, pause_end, auto_renew, auto_debit_enabled, payment_method, created_at', order: 'created_at' },
  { table: 'payments', label: 'payments', columns: 'id, member_id, plan_id, amount, refunded_amount, currency, status, payment_status, payment_method, paystack_reference, payment_date, platform_settlement, platform_commission_pct, platform_commission_amount, platform_commission_basis, metadata, created_at', order: 'payment_date' },
  { table: 'payment_coverage_allocations', label: 'payment-coverage', columns: 'payment_id, member_id, subscription_id, coverage_start, coverage_end, original_start, original_end, amount_kobo, with_trainer, revoked_at, revoked_days, created_at', order: 'created_at', key: 'payment_id' },
  { table: 'check_ins', label: 'check-ins', columns: 'id, member_id, status, check_in_method, checked_in_at, checked_out_at', order: 'checked_in_at' },
  { table: 'classes', label: 'classes', columns: 'id, name, description, category, level, instructor, instructor_id, max_capacity, duration_minutes, is_active, created_at', order: 'created_at' },
  { table: 'class_schedules', label: 'class-schedules', columns: 'id, class_id, instructor_id, day_of_week, start_time, end_time, room, is_active', order: 'day_of_week' },
  { table: 'class_bookings', label: 'class-bookings', columns: 'id, member_id, class_id, class_schedule_id, booking_date, status, checked_in, booked_at, cancelled_at', order: 'booked_at' },
  { table: 'gym_staff_links', label: 'staff', columns: 'id, user_id, role, is_active, joined_at', order: 'joined_at', person: 'user_id' },
  { table: 'instructor_subscriptions', label: 'personal-training', columns: 'id, instructor_id, member_id, plan_id, status, start_date, end_date, amount_paid, created_at', order: 'created_at' },
  { table: 'instructor_sessions', label: 'pt-sessions', columns: 'id, instructor_id, member_id, scheduled_at, duration_minutes, status, marked_at', order: 'scheduled_at' },
  { table: 'instructor_payouts', label: 'instructor-payouts', columns: 'id, instructor_id, amount, status, requested_at, processed_at, paystack_transfer_reference, notes', order: 'requested_at' },
  { table: 'business_hours', label: 'business-hours', columns: 'id, day_of_week, session, open_time, close_time, is_closed', order: 'day_of_week' },
  { table: 'gym_zones', label: 'zones', columns: 'id, name, blurb, photo_path, sort_order, created_at', order: 'sort_order' },
  { table: 'expenses', label: 'expenses', columns: 'id, category, description, amount, expense_date, receipt_url, is_recurring, recurring_frequency, created_by, created_at', order: 'created_at' },
  { table: 'equipment', label: 'equipment', columns: 'id, name, category, description, serial_number, purchase_date, purchase_price, vendor, warranty_expiry, status, location, photo_url, last_maintenance_date, next_maintenance_date, maintenance_notes, created_at', order: 'created_at' },
  { table: 'waivers', label: 'waivers', columns: 'id, title, content, version, is_active, created_at', order: 'created_at' },
  // This table has no created_at, and ordering on a column that does not exist
  // is a 400 from PostgREST, not an empty file.
  { table: 'waiver_signatures', label: 'waiver-signatures', columns: 'id, waiver_id, member_id, signed_at, signature, signature_data, ip_address, user_agent', order: 'signed_at' },
];

/** The gym's own row: its details, its public page and the settings it chose. */
export const GYM_DETAILS = 'id, name, slug, email, phone, website, address, city, state, country, timezone, currency, description, tagline, logo_url, hero_image_url, gallery_urls, instagram_posts, social_links, amenities, landing_enabled, landing_content, integrations, brand_color, accent_color, accent_ink, capacity, joining_fee, day_pass_price, instructor_revenue_share_pct, cac_number, member_code, member_freeze_enabled, two_factor_required, notif_class_reminders, notif_renewal_nudges, notif_payment_receipts, notif_membership_updates, backup_frequency, backup_email, created_at';

// ── Identity ──────────────────────────────────────────────────────────────
//
// Everything that makes a member or a staffer a person — name, phone, email,
// emergency contact — lives in profiles, not in the link tables, which hold
// ids and dates. Without this, members.csv is a column of UUIDs: it satisfies
// nobody trying to reach their members after "GymFlow went away", which is the
// scenario at the top of this file.
//
// Scoped through the gym's OWN link rows, never through profiles.gym_id: that
// column records a single gym, so a member who trains at two carries whichever
// was written last. Trusting it would both miss this gym's own members and risk
// handing a gym somebody else's.
//
// Deliberately withheld: `waiver_signature`, which holds the signature itself
// (a drawn signature arrives as a base64 data URL) — kilobytes in one
// spreadsheet cell, per member, and already exported in full in
// waiver-signatures.csv. `waiver_signed_at` carries the fact of signing.
//
// No column here may share a name with a column of either link table, or the
// merge below would silently overwrite the link's value — which is why
// profiles' own `is_active`, `role`, `user_id` and `member_id` are absent.
// Health notes are deliberately absent. This builder runs scheduled and
// manager-accessible backups without an owner actor. A future health export
// must be a separate owner-only, audited artifact rather than silently putting
// sensitive notes in every general archive.
export const PEOPLE_COLUMNS = 'id, first_name, last_name, full_name, email, phone, date_of_birth, gender, address, emergency_contact_name, emergency_contact_phone, nok_name, nok_relationship, nok_phone, nok_address, bio, specialisation, certifications, availability, photo_url, avatar_url, notification_email, notification_whatsapp, waiver_signed_at';

// The merged shape, minus the join key. Written onto every row whether or not a
// profile was found, so a member without one doesn't shorten the CSV header —
// which rowsToCsv takes from the first row.
const PEOPLE_FIELDS = PEOPLE_COLUMNS.split(',').map((c) => c.trim()).filter((c) => c !== 'id');

// PostgREST URLs have a practical length limit, so ids are matched in slices —
// the same reason lib/reconcile.ts chunks its reference lookups.
const PEOPLE_CHUNK = 150;

// Per-table row ceiling. A backup is a safety net, not an archive service: an
// unbounded select on a busy gym's check_ins would exhaust the function's
// memory and produce no backup at all, which is the one outcome worse than a
// truncated one.
//
// When it bites, it keeps the NEWEST rows: the read is ordered descending and
// the rows reversed before the CSV is written, so the file still reads oldest
// first. Keeping the oldest instead would drop the most recent payments and
// check-ins — precisely the rows a dispute or a restore is about. Truncation is
// recorded in the manifest AND raised as a warning, so it is never silent.
const MAX_ROWS = 50_000;

export type BackupTableResult = { label: string; rows: number; truncated: boolean; unreadable?: true };

/**
 * Minimal shape of a PostgREST query builder, so the table name can be a
 * variable.
 *
 * The generated Database type keys `.from()` on a literal union, which is what
 * makes every hand-written query safe — but this loop is deliberately generic
 * over a table list, so it cannot satisfy that. Narrowing the escape hatch to
 * this interface keeps the chain typed and the results explicitly `unknown`,
 * rather than casting the whole client to `any` and losing both.
 */
type LooseResult = { data: unknown; error: { message: string } | null };
type LooseQuery = PromiseLike<LooseResult> & {
  select: (columns: string) => LooseQuery;
  eq: (column: string, value: string) => LooseQuery;
  in: (column: string, values: string[]) => LooseQuery;
  range: (from: number, to: number) => LooseQuery;
  order: (column: string, opts: { ascending: boolean }) => LooseQuery;
};
type LooseFrom = { from: (table: string) => LooseQuery };

export type BackupArchive = {
  bytes: Uint8Array;
  filename: string;
  rowCounts: Record<string, number>;
  tables: BackupTableResult[];
  /** Tables that failed to read, in words for the gym. The archive is still
   *  produced — a backup missing one table beats no backup — but the manifest,
   *  Settings and the email say so. */
  failures: string[];
  /** The same failures with the database's own text, for GymFlow's operators.
   *  Never shown to a gym: "permission denied for table x" tells an owner
   *  nothing, and it is about our system, not theirs. */
  reasons: string[];
  /** Tables that were read but are incomplete (row cap hit). Not failures —
   *  the file is there and usable — but they travel the same channel, because
   *  "your payments file stops in March" is not something to find out later. */
  warnings: string[];
};

/** Rows → header + matrix, with objects/arrays flattened to JSON so a jsonb
 *  column lands as readable text rather than "[object Object]". */
function rowsToCsv(rows: Record<string, unknown>[]): string {
  if (rows.length === 0) return '';
  const header = Object.keys(rows[0]);
  const body = rows.map((r) => header.map((h) => {
    const v = r[h];
    if (v == null) return '';
    return typeof v === 'object' ? JSON.stringify(v) : v;
  }));
  return toCsv(header, body);
}

/**
 * Build the archive for one gym. Service-role: this deliberately reads across
 * every member of the gym, which no user-scoped client can do.
 *
 * Never throws for a single table's sake — a gym with one unreadable table
 * still gets all the others, and the manifest names what is missing.
 */
export async function buildGymBackup(gymId: string, gymName: string | null, now: Date = new Date()): Promise<BackupArchive> {
  const admin = createAdminClient();
  const loose = admin as unknown as LooseFrom;
  const files: Record<string, Uint8Array> = {};
  const rowCounts: Record<string, number> = {};
  const tables: BackupTableResult[] = [];
  const failures: string[] = [];
  const reasons: string[] = [];
  const warnings: string[] = [];
  const failed = (what: string, e: unknown) => {
    failures.push(`${what} could not be read`);
    reasons.push(`${what}: ${(e as Error).message.replace(/^Export query failed: /, '')}`);
  };
  // The link tables, held back until profiles has been read so their CSVs can
  // be written with the people in them rather than the ids alone.
  const people: { spec: (typeof TABLES)[number]; rows: Record<string, unknown>[] }[] = [];

  for (const spec of TABLES) {
    try {
      // Read in pages. The API returns at most 1,000 rows per request whatever
      // limit is asked for, so a single `.limit(MAX_ROWS)` read silently stopped
      // at 1,000 and never reached the cap that would have warned about it.
      // Descending, so the cap keeps the newest rows — see MAX_ROWS — with id
      // as a tie-breaker so page boundaries are stable.
      let rows: Record<string, unknown>[];
      let truncated: boolean;
      try {
        ({ rows, truncated } = await readBoundedPages<Record<string, unknown>>((from, to) => {
          return loose.from(spec.table).select(spec.columns).eq('gym_id', gymId)
            .order(spec.order, { ascending: false }).order(spec.key ?? 'id', { ascending: false })
            .range(from, to) as PromiseLike<PageResult<Record<string, unknown>>>;
        }, MAX_ROWS));
      } catch (e) {
        tables.push({ label: spec.label, rows: 0, truncated: false, unreadable: true });
        failed(spec.label, e);
        continue;
      }
      // Back to chronological for the reader: the file is opened in a
      // spreadsheet, where oldest-first is what anyone expects.
      rows.reverse();
      rowCounts[spec.label] = rows.length;
      tables.push({ label: spec.label, rows: rows.length, truncated });
      if (truncated) {
        warnings.push(`${spec.label}: only the most recent ${MAX_ROWS.toLocaleString('en-US')} rows are included`);
      }
      if (spec.person) { people.push({ spec, rows }); continue; }
      // An empty table still gets a file, with its header where possible: a
      // missing file reads as "we forgot to back this up", which is a worse
      // thing to believe than "there was nothing here".
      files[`${spec.label}.csv`] = strToU8(rowsToCsv(rows) || '(no rows)');
    } catch (e) {
      tables.push({ label: spec.label, rows: 0, truncated: false, unreadable: true });
      failed(spec.label, e);
    }
  }

  // Identity, merged into members.csv and staff.csv. Read once for both, keyed
  // by profiles.id, so a manager who is also a member is fetched once.
  if (people.length) {
    const ids = new Set<string>();
    for (const p of people) {
      for (const row of p.rows) {
        const id = row[p.spec.person as string];
        if (typeof id === 'string') ids.add(id);
      }
    }
    const byId = new Map<string, Record<string, unknown>>();
    try {
      for (const slice of chunk([...ids], PEOPLE_CHUNK)) {
        const { data, error } = await loose.from('profiles').select(PEOPLE_COLUMNS).in('id', slice);
        if (error) throw new Error(error.message);
        for (const row of (data ?? []) as unknown as Record<string, unknown>[]) {
          byId.set(row.id as string, row);
        }
      }
    } catch (e) {
      // The link rows still get written below, ids only — a members file
      // without names beats no members file — but this is a failure, not a
      // footnote: the archive is missing the thing it exists to carry.
      failed('member and staff details', e);
    }
    for (const p of people) {
      const merged = p.rows.map((row) => {
        const profile = byId.get(String(row[p.spec.person as string] ?? ''));
        // Every field on every row, blank where the profile is missing: the
        // header comes from the first row, so a shape that varies per row would
        // drop columns for everybody.
        const fields = Object.fromEntries(PEOPLE_FIELDS.map((f) => [f, profile?.[f] ?? null]));
        return { ...row, ...fields };
      });
      files[`${p.spec.label}.csv`] = strToU8(rowsToCsv(merged) || '(no rows)');
    }
  }

  // The gym's own record — settings, branding, opening details. One row, and the
  // third thing docs/RESTORE.md reloads: everything after it needs its id.
  try {
    // Through `loose` for the same reason as above: joining_fee and
    // day_pass_price are live columns the checked-in generated types predate.
    const { data: gymRow } = await load(loose.from('gyms').select(GYM_DETAILS).eq('id', gymId));
    const row = (gymRow as Record<string, unknown>[] | null)?.[0];
    if (row) files['gym.csv'] = strToU8(rowsToCsv([row]));
    tables.unshift({ label: 'gym', rows: row ? 1 : 0, truncated: false });
  } catch (e) {
    tables.unshift({ label: 'gym', rows: 0, truncated: false, unreadable: true });
    failed('gym details', e);
  }

  const manifest = {
    gym: { id: gymId, name: gymName },
    generated_at: now.toISOString(),
    format: 'One CSV per table. Times are UTC.',
    tables: tables.map((t) => ({
      file: `${t.label}.csv`,
      rows: t.rows,
      ...(t.truncated ? { truncated_at: MAX_ROWS, kept: 'most recent' } : {}),
      ...(t.unreadable ? { error: 'could not be read' } : {}),
    })),
    excluded: EXCLUDED_TABLES,
    excluded_columns: EXCLUDED_COLUMNS,
    note: 'Card details and bank account numbers are deliberately excluded — see "excluded" above.',
    people: 'members.csv and staff.csv carry each person\'s details alongside their ids. Signatures are not in them — waiver-signatures.csv holds those.',
    restore: 'This is an export, not a restore file: reloading it needs the procedure in docs/RESTORE.md, and it contains no passwords or sign-in credentials.',
  };
  files['manifest.json'] = strToU8(JSON.stringify(manifest, null, 2));

  return {
    bytes: zipSync(files, { level: 6 }),
    filename: backupFilename(gymName, now),
    rowCounts,
    tables,
    failures,
    reasons,
    warnings,
  };
}
