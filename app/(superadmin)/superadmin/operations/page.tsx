import { Activity, AlertTriangle, DatabaseBackup, RefreshCw } from 'lucide-react';
import { requirePlatformAdmin } from '@/lib/auth/dal';
import { createAdminClient } from '@/lib/supabase/admin';
import { fmtDateTime } from '@/lib/format';
import { requeuePaymentWebhook } from '@/lib/actions/operations';
import { jobDisplayStatus, OPERATIONAL_JOB_SCHEDULES, type OperationalJobName } from '@/lib/operations-status';
import { ActionForm } from '@/components/ui/action-form';

export const metadata = { title: 'Job health' };
export const dynamic = 'force-dynamic';

type Job = {
  job_name: string; last_heartbeat_at: string | null; last_succeeded_at: string | null;
  last_error: string | null; consecutive_failures: number; watermark: string | null;
};
type Incident = {
  id: string; kind: string; reference: string | null; error: string; attempts: number; last_seen_at: string;
};
type QueueItem = {
  body_hash: string; event_name: string; reference: string | null; status: string;
  attempts: number; last_error: string | null; next_attempt_at: string;
};

function when(value: string | null | undefined): string {
  return value ? fmtDateTime(value) : 'Never';
}

export default async function OperationsPage() {
  await requirePlatformAdmin();
  const admin = createAdminClient();
  // Not loadAll: this is where an operator looks when things are failing, so
  // each panel says for itself when it couldn't be read.
  const [jobsRes, incidentsRes, webhookRes, backupRes] = await Promise.all([
    admin.from('operational_job_state')
      .select('job_name, last_heartbeat_at, last_succeeded_at, last_error, consecutive_failures, watermark')
      .order('job_name'),
    admin.from('operational_incidents')
      .select('id, kind, reference, error, attempts, last_seen_at')
      .is('resolved_at', null).order('last_seen_at', { ascending: false }).limit(50),
    admin.from('payment_webhook_jobs')
      .select('body_hash, event_name, reference, status, attempts, last_error, next_attempt_at')
      .in('status', ['retry', 'dead', 'processing']).order('next_attempt_at').limit(50),
    admin.from('gym_backup_jobs')
      .select('gym_id, due_at, status, attempts, last_error, next_attempt_at')
      .order('due_at').limit(50),
  ]);
  const jobs = (jobsRes.data ?? []) as unknown as Job[];
  const incidents = (incidentsRes.data ?? []) as unknown as Incident[];
  const webhook = (webhookRes.data ?? []) as unknown as QueueItem[];
  const backups = (backupRes.data ?? []) as unknown as Array<{
    gym_id: string; due_at: string; status: string; attempts: number; last_error: string | null; next_attempt_at: string;
  }>;
  const jobsByName = new Map(jobs.map((job) => [job.job_name, job]));
  const scheduledJobs = Object.keys(OPERATIONAL_JOB_SCHEDULES).map((jobName) => ({
    jobName: jobName as OperationalJobName,
    job: jobsByName.get(jobName),
  }));
  const unavailable = (message: string) => (
    <div className="empty sm"><h2>Unavailable</h2><p>{message}</p></div>
  );

  return (
    <>
      <div className="hdr"><div><span className="pill-plat">Operations</span><h1>Job health</h1><p>Durable queues, checkpoints, and handled failures</p></div></div>

      <div className="grid-2">
        <div className="panel">
          <div className="panel-h"><div><h2>Scheduled jobs</h2><div className="sub">A missed success stays visible after logs expire</div></div><Activity size={18} /></div>
          {jobsRes.error ? unavailable('Scheduled job state could not be loaded.') : scheduledJobs.map(({ jobName, job }) => {
            const status = jobDisplayStatus(jobName, job);
            return (
            <div className="act-row" key={jobName}>
              <div className="ic"><RefreshCw strokeWidth={1.8} /></div>
              <div className="m"><strong>{OPERATIONAL_JOB_SCHEDULES[jobName].label}</strong><small>Last success {when(job?.last_succeeded_at)}{job?.watermark ? ` · through ${when(job.watermark)}` : ''}</small>{job?.last_error && <small style={{ color: 'var(--gf-danger)' }}>{job.last_error}</small>}</div>
              <span className="t" style={status.tone === 'danger' ? { color: 'var(--gf-danger)' } : undefined}>{status.label}</span>
            </div>
          );})}
        </div>

        <div className="panel">
          <div className="panel-h"><div><h2>Backup queue</h2><div className="sub">Oldest due first; failed work backs off and retries</div></div><DatabaseBackup size={18} /></div>
          {backupRes.error ? unavailable('Backup queue state could not be loaded.') : backups.length === 0 ? <div className="empty sm"><h2>Queue drained</h2><p>No gym backup is waiting.</p></div> : backups.map((job) => (
            <div className="act-row" key={job.gym_id}>
              <div className="m"><strong>Gym {job.gym_id.slice(0, 8)}</strong><small>Due {when(job.due_at)} · {job.status} · attempt {job.attempts}</small>{job.last_error && <small style={{ color: 'var(--gf-danger)' }}>{job.last_error}</small>}</div>
            </div>
          ))}
        </div>
      </div>

      <div className="panel" style={{ marginTop: 16 }}>
        <div className="panel-h"><div><h2>Payment recovery queue</h2><div className="sub">Provider payloads stay restricted and are never rendered here</div></div><RefreshCw size={18} /></div>
        {webhookRes.error ? unavailable('Payment recovery queue state could not be loaded.') : webhook.length === 0 ? <div className="empty sm"><h2>No stuck payment events</h2><p>Retry and repair work is clear.</p></div> : webhook.map((job) => (
          <div className="act-row" key={job.body_hash}>
            <div className="m"><strong>{job.event_name} · {job.reference ?? 'no reference'}</strong><small>{job.status} · attempt {job.attempts} · next {when(job.next_attempt_at)}</small>{job.last_error && <small style={{ color: 'var(--gf-danger)' }}>{job.last_error}</small>}</div>
            {job.status === 'dead' && <ActionForm action={requeuePaymentWebhook}><input type="hidden" name="body_hash" value={job.body_hash} /><button className="gf-btn gf-btn-secondary gf-btn-sm" type="submit">Verify &amp; retry</button></ActionForm>}
          </div>
        ))}
      </div>

      <div className="panel" style={{ marginTop: 16 }}>
        <div className="panel-h"><div><h2>Open incidents</h2><div className="sub">Repeated handled errors collapse into one incident with an attempt count</div></div><AlertTriangle size={18} /></div>
        {incidentsRes.error ? unavailable('Open incident state could not be loaded.') : incidents.length === 0 ? <div className="empty sm"><h2>No open incidents</h2><p>Handled operational errors will appear here.</p></div> : incidents.map((incident) => (
          <div className="act-row" key={incident.id}>
            <div className="m"><strong>{incident.kind}</strong><small>{incident.reference ? `${incident.reference} · ` : ''}{incident.error}</small></div>
            <span className="t">{incident.attempts}× · {when(incident.last_seen_at)}</span>
          </div>
        ))}
      </div>
    </>
  );
}
