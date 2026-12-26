import 'server-only';
import { createHash } from 'crypto';
import { createAdminClient } from '@/lib/supabase/admin';
import { problemAlertRecipients } from '@/lib/email';
import { platformAppUrl, sendPlatformEmail } from '@/lib/email/send';
import { alertsStopped, databaseUnreachable, problemsFound, type ProblemLine } from '@/lib/email/templates/platform';
import { fmtDateTime } from '@/lib/format';
import { load, loadAll, loadExtra } from '@/lib/load';
import { markJobFailed, markJobStarted, markJobSucceeded } from '@/lib/operational-jobs';
import { redactOperationalText } from '@/lib/operational-core';
import { jobDisplayStatus, OPERATIONAL_JOB_SCHEDULES, type OperationalJobName } from '@/lib/operations-status';
import { sa } from '@/lib/superadmin-path';

// Emails GymFlow's operators when something goes wrong.
//
// The rest of the code writes its problems down: crashes in client_errors,
// handled failures in operational_incidents, scheduled jobs in
// operational_job_state. Nobody was told. This reads all three every ten minutes
// (app/api/cron/alerts) and sends one email with what is new.
//
// It reads the records instead of sending from the failing request, so a busy
// failure is one line with a count, and mail trouble can't slow a member down.

type Admin = ReturnType<typeof createAdminClient>;

export const ALERTS_JOB: OperationalJobName = 'problem_alerts';
/** The same problem is mailed again only when it is still happening this much later. */
export const REPEAT_MS = 6 * 60 * 60 * 1000;
const LOOK_BACK_MS = 24 * 60 * 60 * 1000;
const PAYMENT_STUCK_MS = 30 * 60 * 1000;
/** The rest are counted, and listed on the Job health page. */
const MAX_LISTED = 15;
const READ_MAX = 500;

type Job = { job_name: string; last_succeeded_at: string | null; last_error: string | null; consecutive_failures: number };
type Incident = {
  dedupe_key: string; kind: string; error: string; reference: string | null;
  attempts: number; last_seen_at: string; context: { gymId?: unknown } | null;
};
type Crash = { page: string | null; message: string | null; created_at: string };
type Problem = ProblemLine & { key: string; lastSeen: number };
type Sent = Record<string, number>;

const keyOf = (...parts: string[]) => createHash('sha256').update(parts.join('\0')).digest('hex').slice(0, 24);

/** The same crash for two people differs only in ids and numbers. */
const sameCrash = (text: string) => text.replace(/[0-9a-f]{8}-[0-9a-f-]{27}/gi, '#').replace(/\d+/g, '#');

function jobProblems(jobs: Job[], now: number): Problem[] {
  const byName = new Map(jobs.map((j) => [j.job_name, j]));
  return (Object.keys(OPERATIONAL_JOB_SCHEDULES) as OperationalJobName[]).flatMap((name) => {
    if (name === ALERTS_JOB) return []; // the daily job watches this one
    const job = byName.get(name);
    const status = jobDisplayStatus(name, job, now);
    if (status.tone === 'healthy') return [];
    // One failed run of a job that runs again within minutes usually mends itself.
    const overdue = jobDisplayStatus(name, job && { ...job, consecutive_failures: 0 }, now).tone === 'danger';
    if (!overdue && name !== 'notifications' && (job?.consecutive_failures ?? 0) < 2) return [];
    return [{
      key: keyOf('job', name), lastSeen: now,
      title: `Scheduled job “${OPERATIONAL_JOB_SCHEDULES[name].label}”: ${status.label.toLowerCase()}`,
      detail: job?.last_error ?? null,
      when: job?.last_succeeded_at ? `last worked ${fmtDateTime(job.last_succeeded_at)}` : 'has never worked',
    }];
  });
}

function crashProblems(crashes: Crash[]): Problem[] {
  const groups = new Map<string, { crash: Crash; count: number }>();
  for (const crash of crashes) { // newest first
    const key = keyOf('crash', crash.page ?? '', sameCrash(crash.message ?? ''));
    const group = groups.get(key);
    if (group) group.count += 1;
    else groups.set(key, { crash, count: 1 });
  }
  return [...groups].map(([key, { crash, count }]) => ({
    key, lastSeen: Date.parse(crash.created_at),
    title: `A page crashed: ${crash.page ?? 'unknown page'}`,
    detail: crash.message,
    when: `${count === 1 ? 'once' : `${count} times`} in 24 hours, last ${fmtDateTime(crash.created_at)}`,
  }));
}

async function findProblems(admin: Admin, now: number): Promise<Problem[]> {
  const since = new Date(now - LOOK_BACK_MS).toISOString();
  const [jobs, incidents, crashes, stuck] = await loadAll([
    admin.from('operational_job_state').select('job_name, last_succeeded_at, last_error, consecutive_failures'),
    admin.from('operational_incidents')
      .select('dedupe_key, kind, error, reference, attempts, last_seen_at, context')
      .is('resolved_at', null).gte('last_seen_at', since).order('last_seen_at', { ascending: false }).limit(READ_MAX),
    admin.from('client_errors').select('page, message, created_at')
      .eq('severity', 'fatal').gte('created_at', since).order('created_at', { ascending: false }).limit(READ_MAX),
    admin.from('payment_webhook_jobs').select('body_hash', { count: 'exact', head: true })
      .in('status', ['queued', 'retry']).lt('next_attempt_at', new Date(now - PAYMENT_STUCK_MS).toISOString()),
  ]);

  const open = (incidents.data ?? []) as unknown as Incident[];
  const gymIds = [...new Set(open.map((i) => i.context?.gymId).filter((id): id is string => typeof id === 'string'))];
  const gyms = gymIds.length
    // gym-status: n/a, only names for GymFlow's own operators, switched-off gyms included.
    ? await loadExtra('the names of gyms with a problem', admin.from('gyms').select('id, name').in('id', gymIds.slice(0, 100)))
    : null;
  const gymName = new Map((gyms?.data ?? []).map((g) => [g.id, g.name]));

  return [
    ...jobProblems((jobs.data ?? []) as unknown as Job[], now),
    ...(stuck.count ? [{
      key: 'payments-stuck', lastSeen: now,
      title: `${stuck.count} payment ${stuck.count === 1 ? 'event is' : 'events are'} waiting too long`,
      detail: 'Paystack told us about a payment and it hasn’t been processed for over 30 minutes.',
      when: 'now',
    }] : []),
    ...open.map((i) => ({
      key: keyOf('incident', i.dedupe_key), lastSeen: Date.parse(i.last_seen_at),
      title: [i.kind, gymName.get(String(i.context?.gymId ?? ''))].filter(Boolean).join(' · '),
      detail: i.error === i.kind ? null : i.error,
      when: `${i.reference && i.reference !== i.context?.gymId ? `${i.reference}, ` : ''}${i.attempts === 1 ? 'once' : `${i.attempts} times`}, last ${fmtDateTime(i.last_seen_at)}`,
    })),
    ...crashProblems((crashes.data ?? []) as unknown as Crash[]),
  ];
}

const jobsPage = () => platformAppUrl(sa('/operations'));

const notSent = (error?: string) => `the alert email was not sent: ${error ?? 'email is off or the address is blocked'}`;

/** Resend drops a second mail with the same key for 24 hours. */
const once = (what: string, now: number) => `${what}:${Math.floor(now / REPEAT_MS)}`;

export type AlertRun = { ok: boolean; found?: number; mailed?: number; note?: string };

export async function sendProblemAlerts(now = Date.now()): Promise<AlertRun> {
  const to = problemAlertRecipients();
  let admin: Admin;
  try { admin = createAdminClient(); } catch { return { ok: false, note: 'service role unavailable' }; }

  try {
    await markJobStarted(admin, ALERTS_JOB);
    const [state, problems] = await Promise.all([
      load(admin.from('operational_job_state').select('cursor').eq('job_name', ALERTS_JOB).maybeSingle()),
      findProblems(admin, now),
    ]);
    const saved = (state.data as { cursor?: { sent?: Sent } } | null)?.cursor?.sent ?? {};
    const sent: Sent = Object.fromEntries(Object.entries(saved).filter(([, at]) => now - at < LOOK_BACK_MS));
    // New, or still happening six hours after we last said so.
    const due = problems.filter(({ key, lastSeen }) => !(key in sent) || (now - sent[key] >= REPEAT_MS && lastSeen > sent[key]));

    if (!to.length) {
      await markJobSucceeded(admin, ALERTS_JOB);
      return { ok: true, found: due.length, mailed: 0, note: 'nobody is set to receive alerts' };
    }
    if (due.length) {
      const mail = await sendPlatformEmail({
        to, template: 'problems_found',
        ...problemsFound({ problems: due.slice(0, MAX_LISTED), more: Math.max(0, due.length - MAX_LISTED), url: jobsPage() }),
        // The key also stops a second mail when the first went out but wasn't noted.
        idempotencyKey: once(`problems:${keyOf(...due.map((p) => p.key).sort())}`, now),
      });
      // 409: Resend already took a mail with this key, so it did go out before.
      if (!mail.ok && !mail.error?.startsWith('Resend 409')) throw new Error(notSent(mail.error));
      for (const { key } of due) sent[key] = now;
      await load(admin.from('operational_job_state').update({ cursor: { sent } } as never).eq('job_name', ALERTS_JOB));
    }
    await markJobSucceeded(admin, ALERTS_JOB);
    return { ok: true, found: due.length, mailed: due.length };
  } catch (e) {
    const reason = redactOperationalText((e as Error).message, 300);
    console.error('[alerts]', reason);
    const noted = await markJobFailed(admin, ALERTS_JOB, e).then(() => true, () => false);
    // Neither read nor written: the database itself is out of reach, and
    // everything that would record a problem is silent.
    if (!noted && to.length) {
      await sendPlatformEmail({
        to, template: 'database_unreachable', ...databaseUnreachable({ reason }),
        idempotencyKey: once('database-unreachable', now),
      });
    }
    return { ok: false, note: 'problem alerts failed' };
  }
}

/** Called by the daily job: the alerts can't report that they themselves stopped. */
export async function checkAlertsStillRun(admin: Admin, now = Date.now()): Promise<void> {
  const to = problemAlertRecipients();
  if (!to.length) return;
  const { data } = await load(admin.from('operational_job_state')
    .select('last_succeeded_at, last_error, consecutive_failures').eq('job_name', ALERTS_JOB).maybeSingle());
  const job = data as unknown as Omit<Job, 'job_name'> | null;
  if (jobDisplayStatus(ALERTS_JOB, job ?? undefined, now).tone === 'healthy') return;
  const mail = await sendPlatformEmail({
    to, template: 'alerts_stopped',
    ...alertsStopped({ since: job?.last_succeeded_at ? fmtDateTime(job.last_succeeded_at) : null, reason: job?.last_error ?? null, url: jobsPage() }),
  });
  if (!mail.ok) throw new Error(notSent(mail.error));
}
