import 'server-only';
import { createHash } from 'crypto';
import { createAdminClient } from '@/lib/supabase/admin';
import { ACCOUNT_PROBLEM, ACCOUNT_UNAVAILABLE } from '@/lib/auth/unreachable';
import { problemAlertRecipients } from '@/lib/email';
import { platformAppUrl, sendPlatformEmail } from '@/lib/email/send';
import { alertsStopped, databaseUnreachable, problemsFound, type ProblemLine } from '@/lib/email/templates/platform';
import { fmtDateTime, fmtNaira } from '@/lib/format';
import { load, loadAll, loadExtra, saveExtra } from '@/lib/load';
import { markJobFailed, markJobStarted, markJobSucceeded } from '@/lib/operational-jobs';
import { redactOperationalText } from '@/lib/operational-core';
import { jobDisplayStatus, OPERATIONAL_JOB_SCHEDULES, type OperationalJobName } from '@/lib/operations-status';
import { listTransactionsPage, type PaystackTxn } from '@/lib/paystack';
import { personOn } from '@/lib/request-person';
import { sa } from '@/lib/superadmin-path';
import { AUTOMATIC_PAYMENT, BROWSER_PROBLEMS } from '@/lib/user-problem';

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
/** One person's trouble that hasn't come back for this long is closed. */
const QUIET_MS = 7 * LOOK_BACK_MS;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** The rest are counted, and listed on the Job health page. */
const MAX_LISTED = 15;
const READ_MAX = 500;

type Job = { job_name: string; last_succeeded_at: string | null; last_error: string | null; consecutive_failures: number };
type Incident = {
  dedupe_key: string; kind: string; error: string; reference: string | null;
  attempts: number; last_seen_at: string; context: { gymId?: unknown; who?: unknown; page?: unknown; trigger?: unknown } | null;
};
type Crash = { page: string | null; message: string | null; created_at: string; gym_id: string | null };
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

function crashProblems(crashes: Crash[], gymName: Map<string, string>): Problem[] {
  const groups = new Map<string, { crash: Crash; count: number; gyms: Set<string> }>();
  for (const crash of crashes) { // newest first
    const key = keyOf('crash', crash.page ?? '', sameCrash(crash.message ?? ''));
    const group = groups.get(key) ?? { crash, count: 0, gyms: new Set<string>() };
    group.count += 1;
    const gym = gymName.get(crash.gym_id ?? '');
    if (gym) group.gyms.add(gym);
    groups.set(key, group);
  }
  return [...groups].map(([key, { crash, count, gyms }]) => ({
    key, lastSeen: Date.parse(crash.created_at),
    title: `A page crashed for ${personOn(crash.page ?? '') ?? 'someone'}${gyms.size ? ` · ${[...gyms].slice(0, 3).join(', ')}${gyms.size > 3 ? ` and ${gyms.size - 3} more gyms` : ''}` : ''}`,
    detail: `${crash.page ?? 'unknown page'}: ${crash.message ?? 'no message'}`,
    when: `${count === 1 ? 'once' : `${count} times`} in 24 hours, last ${fmtDateTime(crash.created_at)}`,
  }));
}

/** Payments that were declined, from Paystack's own list: someone who gives up
 *  at the checkout never comes back to a page of ours. */
async function declinedPayments(now: number): Promise<PaystackTxn[]> {
  if (!process.env.PAYSTACK_SECRET_KEY) return [];
  const list = await listTransactionsPage({ from: new Date(now - LOOK_BACK_MS), status: 'failed', page: 1, perPage: 100 });
  // Paystack not answering is reported by the job that reconciles payments.
  if (!list.ok) console.error('[alerts] declined payments could not be read:', redactOperationalText(list.error, 300));
  return list.ok ? list.transactions : [];
}

const metaOf = (txn: PaystackTxn) => (txn.memberEventData.metadata ?? {}) as { gym_id?: unknown; kind?: unknown };

/** Made by Paystack for a subscription, not by someone at our checkout
 *  (lib/member-checkout.ts names those GYM-…). */
const isAutomatic = (txn: PaystackTxn) =>
  Boolean((txn.memberEventData.plan as { plan_code?: unknown } | null)?.plan_code) && !txn.reference.startsWith('GYM-');

function declinedTitle(txn: PaystackTxn): string {
  const { kind, gym_id } = metaOf(txn);
  if (kind === 'platform_subscription') return 'a gym’s payment for GymFlow was declined';
  if (gym_id) return 'a member’s payment was declined';
  return isAutomatic(txn) ? 'an automatic payment was declined' : 'a payment was declined';
}

/** "A member, on /dashboard/renew, " */
const askedBy = ({ who, page }: { who?: unknown; page?: unknown }) => {
  const said = [who, page && `on ${page}`].filter(Boolean).join(', ');
  return said ? `${said.charAt(0).toUpperCase()}${said.slice(1)}. ` : '';
};

async function findProblems(admin: Admin, now: number): Promise<Problem[]> {
  const since = new Date(now - LOOK_BACK_MS).toISOString();
  const [refused, jobs, incidents, crashes, stuck] = await loadAll([
    declinedPayments(now),
    admin.from('operational_job_state').select('job_name, last_succeeded_at, last_error, consecutive_failures'),
    admin.from('operational_incidents')
      .select('dedupe_key, kind, error, reference, attempts, last_seen_at, context')
      .is('resolved_at', null).gte('last_seen_at', since).order('last_seen_at', { ascending: false }).limit(READ_MAX),
    admin.from('client_errors').select('page, message, created_at, gym_id')
      .eq('severity', 'fatal').gte('created_at', since).order('created_at', { ascending: false }).limit(READ_MAX),
    admin.from('payment_webhook_jobs').select('body_hash', { count: 'exact', head: true })
      .in('status', ['queued', 'retry']).lt('next_attempt_at', new Date(now - PAYMENT_STUCK_MS).toISOString()),
  ]);

  const open = (incidents.data ?? []) as unknown as Incident[];
  // Two faults are written down twice. The incident says more, so it is the one we keep.
  const declined = refused.filter((t) => !(isAutomatic(t) && open.some((i) =>
    (Object.values(AUTOMATIC_PAYMENT) as string[]).includes(i.kind) && [undefined, i.context?.gymId].includes(metaOf(t).gym_id))));
  const causeKnown = open.some((i) => i.kind === ACCOUNT_PROBLEM);
  const crashed = ((crashes.data ?? []) as unknown as Crash[]).filter((c) => !(causeKnown && c.message?.endsWith(ACCOUNT_UNAVAILABLE)));
  const gymIds = [...new Set([...declined.map((t) => metaOf(t).gym_id), ...open.map((i) => i.context?.gymId), ...crashed.map((c) => c.gym_id)]
    .filter((id): id is string => typeof id === 'string' && UUID.test(id)))];
  const gyms = gymIds.length
    // gym-status: n/a, only names for GymFlow's own operators, switched-off gyms included.
    ? await loadExtra('the names of gyms with a problem', admin.from('gyms').select('id, name').in('id', gymIds.slice(0, 100)))
    : null;
  const gymName = new Map((gyms?.data ?? []).map((g) => [g.id, g.name]));

  const incident = (i: Incident): Problem => ({
    key: keyOf('incident', i.dedupe_key), lastSeen: Date.parse(i.last_seen_at),
    title: [i.kind, gymName.get(String(i.context?.gymId ?? ''))].filter(Boolean).join(' · '),
    detail: i.error === i.kind ? null : i.error,
    when: `${askedBy(i.context ?? {})}${i.reference && i.reference !== i.context?.gymId ? `${i.reference}, ` : ''}${i.attempts === 1 ? 'once' : `${i.attempts} times`}, last ${fmtDateTime(i.last_seen_at)}`,
  });
  // One person's trouble comes after money, and what a browser says last of all:
  // anybody can send that, so it must not push the rest off the list.
  const fromBrowser = (i: Incident) => Object.values(BROWSER_PROBLEMS).includes(i.kind);
  const trouble = (i: Incident) => i.context?.trigger === 'person';

  // Money first: the email lists the first fifteen.
  return [
    ...(stuck.count ? [{
      key: 'payments-stuck', lastSeen: now,
      title: `${stuck.count} payment ${stuck.count === 1 ? 'event is' : 'events are'} waiting too long`,
      detail: 'Paystack told us about a payment and it hasn’t been processed for over 30 minutes.',
      when: 'now',
    }] : []),
    ...declined.map((t) => {
      const at = t.createdAt && !Number.isNaN(Date.parse(t.createdAt)) ? t.createdAt : null;
      return {
        key: keyOf('declined', t.reference), lastSeen: at ? Date.parse(at) : 0, // mailed once
        title: [declinedTitle(t),
          gymName.get(String(metaOf(t).gym_id ?? ''))].filter(Boolean).join(' · '),
        detail: `${fmtNaira(t.amountKobo / 100)}: ${redactOperationalText(t.reason ?? 'no reason given', 200)}`,
        when: `${t.reference}${at ? `, ${fmtDateTime(at)}` : ''}`,
      };
    }),
    ...open.filter((i) => !trouble(i)).map(incident),
    ...jobProblems((jobs.data ?? []) as unknown as Job[], now),
    ...crashProblems(crashed, gymName),
    ...open.filter(trouble).sort((a, b) => Number(fromBrowser(a)) - Number(fromBrowser(b))).map(incident),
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
    await saveExtra('closing old problems', admin.from('operational_incidents')
      .update({ resolved_at: new Date(now).toISOString() } as never)
      .is('resolved_at', null).eq('context->>trigger', 'person').lt('last_seen_at', new Date(now - QUIET_MS).toISOString()));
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
