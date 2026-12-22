import 'server-only';
import { createAdminClient } from '@/lib/supabase/admin';
import { buildGymBackup, type BackupArchive } from '@/lib/backup';
import { backupStoragePath, humanSize, KEEP_BACKUPS } from '@/lib/backup-plan';
import { platformAppUrl, sendPlatformEmail } from '@/lib/email/send';
import { getGymOwnerEmails } from '@/lib/email/recipients';
import { gymBackupReady } from '@/lib/email/templates/platform';
import { fmtDate, watDateISO } from '@/lib/format';
import { redactOperationalText } from '@/lib/operational-core';
import { captureServerEvent } from '@/lib/server-error';

// Running one gym's backup end to end: build the archive, store it, log the
// run, notify the owners, prune old copies.
//
// Order matters and is deliberate. The archive is STORED before its email
// notification, and the run is logged before notification can fail: delivery
// is optional, while the authenticated console is the source of the archive.

const BUCKET = 'gym-backups';

export type BackupRunResult = {
  ok: boolean;
  /** True only when every requested table was read and the schedule advanced. */
  complete: boolean;
  gymId: string;
  /** Bytes of the produced archive, 0 on failure. */
  size: number;
  emailed: boolean;
  /** Why there is no file, in words for the gym. */
  error?: string;
  /** What actually went wrong, for GymFlow's operators. Never shown to a gym. */
  reason?: string;
  /** Everything wrong with this run that isn't the run failing: tables that
   *  could not be read, and tables cut short by the row cap. Stored on the row,
   *  shown in Settings, and put in the email. */
  problems: string[];
};

/** All a gym can act on: there is no file from this run. The cause is ours, and
 *  goes to the operators. */
const NO_FILE = 'This backup didn’t finish, so there is no file from it.';

/** Cadence in the voice the email uses. */
const CADENCE: Record<string, string> = { daily: 'Daily', weekly: 'Weekly', monthly: 'Monthly', manual: 'On demand' };

/**
 * Record a failed attempt, and report it.
 *
 * A failure row matters more than a success one: without it, backups that stop
 * working look identical to backups that were never scheduled, and the first
 * anyone hears of it is when they need the file. But the row is only visible to
 * whoever opens Settings → Backups, and nobody opens that page because backups
 * are working — so the failure also goes to Sentry, the same channel the money
 * paths use for handled-but-noteworthy conditions (lib/reconcile.ts).
 */
async function logFailure(
  admin: ReturnType<typeof createAdminClient>,
  gymId: string,
  trigger: string,
  reason: string,
  problems: string[] = [],
) {
  await captureServerEvent('gym backup failed', { gymId, trigger, error: reason });
  const { error } = await admin.from('gym_backups').insert({
    gym_id: gymId, status: 'failed', error: NO_FILE, trigger, problems,
  } as never);
  if (error) console.error('[backup] failed run could not be recorded:', error.message);
}

/** Keep a bounded history of both complete and partial archives.
 *
 * Partial archives are useful recovery material, but they must not evict the
 * complete copies and they must not live forever. Keep an independent window
 * for each status. Delete the index rows only after Storage confirms deletion;
 * otherwise a transient Storage failure would turn the objects into orphaned
 * PII that no retention run can find again. */
async function prune(admin: ReturnType<typeof createAdminClient>, gymId: string): Promise<void> {
  for (const status of ['success', 'partial'] as const) {
    const { data: old, error: listError } = await admin.from('gym_backups')
      .select('id, storage_path')
      .eq('gym_id', gymId).eq('status', status)
      .order('created_at', { ascending: false })
      .range(KEEP_BACKUPS, KEEP_BACKUPS + 50);
    if (listError) throw new Error(`could not list old ${status} backups: ${listError.message}`);

    const rows = (old ?? []) as { id: string; storage_path: string | null }[];
    if (rows.length === 0) continue;
    const paths = rows.map((r) => r.storage_path).filter(Boolean) as string[];
    if (paths.length) {
      const { error: removeError } = await admin.storage.from(BUCKET).remove(paths);
      if (removeError) throw new Error(`could not remove old ${status} backup objects: ${removeError.message}`);
    }
    const { error: deleteError } = await admin.from('gym_backups')
      .delete().in('id', rows.map((r) => r.id));
    if (deleteError) throw new Error(`could not remove old ${status} backup rows: ${deleteError.message}`);
  }
}

/**
 * Build, store, log, email and prune one gym's backup.
 *
 * Never throws: the caller is either a cron iterating many gyms (where one
 * gym's failure must not abort the rest) or a button (which wants a message,
 * not a stack trace).
 */
export async function runGymBackup(
  gymId: string,
  opts: { trigger: 'scheduled' | 'manual'; cadence: string; email: boolean },
): Promise<BackupRunResult> {
  const noFile = (reason: string, size = 0, problems: string[] = []): BackupRunResult =>
    ({ ok: false, complete: false, gymId, size, emailed: false, error: NO_FILE, reason, problems });

  let admin: ReturnType<typeof createAdminClient>;
  try { admin = createAdminClient(); } catch (e) {
    return noFile((e as Error).message);
  }

  const now = new Date();
  const { data: gym, error: gymError } = await admin.from('gyms').select('id, name, slug').eq('id', gymId).maybeSingle();
  if (!gym) return noFile(gymError?.message ?? 'gym not found');
  const gymName = (gym.name ?? '').trim() || 'Your gym';

  let archive: BackupArchive;
  try {
    archive = await buildGymBackup(gymId, gym.name ?? null, now);
  } catch (e) {
    const msg = (e as Error).message;
    await logFailure(admin, gymId, opts.trigger, msg);
    return noFile(msg);
  }
  const problems = [...archive.failures, ...archive.warnings];

  // Every table failed. buildGymBackup does not throw for a single table's
  // sake, so what comes back here is a valid zip of a manifest and nothing
  // else — a few hundred bytes that would store, log as 'success' and look
  // entirely normal in the console. A run that backed up nothing is a failed
  // run, and is recorded as one; the alternative is the false confidence this
  // whole feature exists to remove.
  if (archive.failures.length > 0 && Object.keys(archive.rowCounts).length === 0) {
    const msg = `no table could be read: ${archive.reasons.join('; ')}`;
    await logFailure(admin, gymId, opts.trigger, msg, problems);
    return noFile(msg, 0, problems);
  }

  // Store first — see the note at the top of this file.
  const path = backupStoragePath(gymId, archive.filename, now);
  const { error: upErr } = await admin.storage.from(BUCKET).upload(path, archive.bytes, {
    contentType: 'application/zip', upsert: false,
  });
  if (upErr) {
    const msg = `upload failed: ${upErr.message}`;
    await logFailure(admin, gymId, opts.trigger, msg, problems);
    return noFile(msg, archive.bytes.byteLength, problems);
  }

  // Distinguish a complete run from a partial one at the row level, not just
  // in the problems array. archive.failures are TABLES that couldn't be read
  // — those rows are missing from the archive; archive.warnings are per-table
  // notes like row-cap truncation, which mean the data IS in the archive.
  // Only real failures downgrade to 'partial'. prune() keeps independent
  // windows for complete and partial archives, so useful recovery material is
  // bounded without letting an incomplete copy evict a complete one.
  const backupStatus = archive.failures.length > 0 ? 'partial' : 'success';
  const { error: logErr } = await admin.from('gym_backups').insert({
    gym_id: gymId,
    storage_path: path,
    size_bytes: archive.bytes.byteLength,
    row_counts: archive.rowCounts,
    status: backupStatus,
    trigger: opts.trigger,
    // Stored rather than only emailed: the email goes to whoever was an owner
    // that day, and a partial backup has to still be visible in Settings months
    // later, when someone is deciding whether to trust this file.
    problems,
  } as never);
  if (logErr) {
    // The file is in storage but unlisted, so nobody can reach it. Remove it
    // rather than leave an orphan nothing points at: prune() only knows the
    // listed ones, and this holds the whole gym's personal data.
    const { error: removeError } = await admin.storage.from(BUCKET).remove([path]);
    await captureServerEvent('gym backup could not be logged', {
      gymId, trigger: opts.trigger,
      error: removeError ? `${logErr.message}; ${path} is still in storage: ${removeError.message}` : logErr.message,
    });
    return noFile(logErr.message, archive.bytes.byteLength, problems);
  }

  // Only a complete archive satisfies the schedule. Advancing this timestamp
  // for a partial archive suppresses the retry for a week/month and describes
  // an incomplete export as the last completed backup in Settings.
  if (backupStatus === 'success') {
    const { error: stampError } = await admin.from('gyms')
      .update({ backup_last_run_at: now.toISOString() } as never).eq('id', gymId);
    if (stampError) {
      await captureServerEvent('gym backup completion timestamp failed', {
        gymId, trigger: opts.trigger, error: stampError.message,
      });
    }
  }

  // A partial run is the dangerous one: it looks like a backup, it downloads
  // like a backup, and it is missing whatever failed. Reported even though the
  // run succeeded, because nothing else asks GymFlow to go and look.
  if (problems.length) {
    await captureServerEvent('gym backup completed with problems', {
      gymId, trigger: opts.trigger, error: [...archive.reasons, ...archive.warnings].join('; '),
    });
  }

  // Email is a notification channel only. These archives contain member PII,
  // health notes and signatures, so never copy one into a mailbox or an email
  // provider. Owners download from the authenticated console using the existing
  // short-lived signed URL flow.
  let emailed = false;
  if (opts.email && process.env.RESEND_API_KEY) {
    try {
      const to = await getGymOwnerEmails(admin, gymId);
      if (to.length) {
        const counts = Object.entries(archive.rowCounts).sort((a, b) => b[1] - a[1]);
        const res = await sendPlatformEmail({
          to,
          template: 'gym_backup_ready',
          ...gymBackupReady({
            gymName,
            runOn: fmtDate(watDateISO(now)),
            cadence: CADENCE[opts.cadence] ?? 'Scheduled',
            counts,
            size: humanSize(archive.bytes.byteLength),
            backupsUrl: platformAppUrl('/admin/settings?section=backups'),
            problems,
          }),
          // One mail per stored archive, so a cron retry can't send twice.
          idempotencyKey: `gym_backup:${path}`,
        });
        emailed = res.ok;
      }
    } catch (e) {
      // Delivery is a bonus channel — the backup is already safe.
      console.error('[backup] owners could not be told by email:', redactOperationalText((e as Error).message, 300));
    }
  }

  await prune(admin, gymId).catch(async (e) => {
    // The archive itself is valid, but a retention failure leaves sensitive
    // exports beyond their intended lifetime and therefore needs an alert.
    await captureServerEvent('gym backup retention failed', {
      gymId, trigger: opts.trigger, error: (e as Error).message,
    });
  });

  return { ok: true, complete: backupStatus === 'success', gymId, size: archive.bytes.byteLength, emailed, problems };
}
