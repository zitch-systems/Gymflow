'use client';

import { useState, useTransition } from 'react';
import { DatabaseBackup, Download, Check, AlertCircle } from 'lucide-react';
import { HeldTick } from '@/components/saved-fields';
import { saveBackupSettings, runBackupNow, backupDownloadUrl, type BackupState } from '@/lib/actions/backup';
import { useKeepFormValues } from '@/lib/use-keep-form-values';
import { callAction, useServerAction } from '@/lib/use-server-action';
import { KEEP_BACKUPS } from '@/lib/backup-plan';

const INIT: BackupState = { ok: false, error: null };

export type BackupRow = {
  id: string;
  created_at: string;
  size_bytes: number | null;
  status: string;
  trigger: string;
  error: string | null;
  /** Tables missing from or cut short in this archive. Empty on a clean run. */
  problems: string[];
  rows: number;
};

// Cadence first, opt-out last. Backups are on by default, so "Off" is the
// exception rather than the starting point, and leading with it would read as
// the neutral choice it no longer is.
const FREQUENCIES: [string, string, string][] = [
  ['daily', 'Daily', 'Every day, overnight'],
  ['weekly', 'Weekly', 'Once a week'],
  ['monthly', 'Monthly', 'Once a month'],
  ['off', 'Off', 'No automatic backups'],
];

function size(bytes: number | null): string {
  if (!bytes) return '—';
  if (bytes < 1024) return `${bytes} B`;
  const kb = bytes / 1024;
  return kb < 1024 ? `${kb.toFixed(0)} KB` : `${(kb / 1024).toFixed(1)} MB`;
}

function when(iso: string): string {
  return new Date(iso).toLocaleString('en-NG', { day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false, timeZone: 'Africa/Lagos' });
}

/**
 * Settings → Backups.
 *
 * Two things on one screen because they answer the same question: the schedule
 * is a promise about the future, and the list is the evidence it has been kept.
 * A schedule with nothing under it is how gyms discover a year later that
 * backups stopped in March.
 */
export function BackupSettings({
  frequency, emailOn, lastRunAt, backups,
}: { frequency: string; emailOn: boolean; lastRunAt: string | null; /** null when the list couldn't be read */ backups: BackupRow[] | null }) {
  const [saveState, saveAction, savePending] = useServerAction(saveBackupSettings, INIT);
  const [runState, runAction, runPending] = useServerAction(runBackupNow, INIT);
  const [freq, setFreq] = useState(frequency || 'off');
  const keep = useKeepFormValues(saveState);
  const [dlError, setDlError] = useState<string | null>(null);
  const [dlPending, startDl] = useTransition();

  // The signed URL is minted on demand rather than rendered into the page: a
  // link in the HTML would still work after the reader closed the tab, and
  // these point at a full member export.
  function download(id: string) {
    setDlError(null);
    startDl(async () => {
      const res = await callAction(() => backupDownloadUrl(id));
      if (res.ok) window.location.href = res.url;
      else setDlError(res.error);
    });
  }

  return (
    <section className="sec on">
      <form {...keep} className="panel" action={saveAction} aria-busy={savePending}>
        <div className="panel-title" style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
          <DatabaseBackup size={17} strokeWidth={1.9} /> Backups
        </div>
        <div className="panel-desc">
          A copy of your members and their details, subscriptions, payments, check-ins and
          classes — one spreadsheet per table, in a zip. This runs automatically, and the
          {' '}{KEEP_BACKUPS} newest are kept here for you to download. Change the schedule or
          switch it off below. It is a copy to keep, read or move elsewhere: it holds no passwords,
          and putting it back into GymFlow is a job for support rather than an upload.
        </div>

        <div className="bk-freq" role="radiogroup" aria-label="Backup schedule">
          {FREQUENCIES.map(([value, label, hint]) => (
            <label key={value} className={`bk-opt${freq === value ? ' on' : ''}`}>
              <HeldTick
                type="radio" name="backup_frequency" value={value}
                checked={freq === value} onChange={() => setFreq(value)}
              />
              <span className="bk-opt-tx"><strong>{label}</strong><small>{hint}</small></span>
            </label>
          ))}
        </div>

        <label className="set-row" style={{ cursor: 'pointer', marginTop: 4 }}>
          <div className="m">
            <strong>Email the gym owner when a backup is ready</strong>
            <small>The email links to this page. The file isn&rsquo;t attached, because it holds your members&rsquo; details.</small>
          </div>
          <input
            type="checkbox" name="backup_email" defaultChecked={emailOn}
            style={{ width: 20, height: 20, accentColor: 'var(--gf-brand)', cursor: 'pointer', flexShrink: 0 }}
          />
        </label>

        <div className="panel-desc" style={{ marginTop: 2 }}>
          Card details and bank account numbers are deliberately left out of the file.
        </div>

        <div style={{ display: 'flex', alignItems: 'center', gap: 12, marginTop: 16, flexWrap: 'wrap' }}>
          <button className="gf-btn gf-btn-primary" type="submit" disabled={savePending}>
            {savePending ? 'Saving…' : 'Save changes'}
          </button>
          {saveState.ok && <span role="status" style={{ color: 'var(--gf-success)', fontSize: '0.84rem', fontWeight: 600 }}>{saveState.message ?? 'Saved ✓'}</span>}
          {saveState.error && <span role="alert" style={{ color: 'var(--gf-danger)', fontSize: '0.84rem', fontWeight: 600 }}>{saveState.error}</span>}
        </div>
      </form>

      <div className="panel">
        <div className="panel-title">Recent backups</div>
        <div className="panel-desc">
          {lastRunAt
            ? <>Last backup {when(lastRunAt)}.</>
            : <>No backup has run yet. Take one now to see what the file contains.</>}
        </div>

        <form action={runAction} style={{ display: 'flex', alignItems: 'center', gap: 12, flexWrap: 'wrap', margin: '12px 0 4px' }}>
          <button className="gf-btn gf-btn-secondary gf-btn-sm" type="submit" disabled={runPending}>
            <DatabaseBackup size={15} strokeWidth={1.9} /> {runPending ? 'Backing up…' : 'Back up now'}
          </button>
          {runState.ok && <span role="status" className="act-fb ok" style={{ margin: 0 }}><Check size={15} strokeWidth={2.5} /> {runState.message}</span>}
          {runState.error && <span role="alert" className="act-fb err" style={{ margin: 0 }}><AlertCircle size={15} strokeWidth={2} /> {runState.error}</span>}
        </form>

        {dlError && <p role="alert" className="act-fb err"><AlertCircle size={15} strokeWidth={2} /> {dlError}</p>}

        {!backups ? (
          <p className="panel-desc" style={{ marginTop: 12 }}>The list of backups couldn’t be loaded. Refresh the page to try again.</p>
        ) : backups.length === 0 ? (
          <p className="panel-desc" style={{ marginTop: 12 }}>Nothing stored yet.</p>
        ) : (
          <ul className="bk-list">
            {backups.map((b) => (
              <li key={b.id} className={b.status === 'failed' ? 'failed' : undefined}>
                <span className="bk-when">
                  <strong>{when(b.created_at)}</strong>
                  <small>
                    {b.status === 'failed'
                      ? (b.error ?? 'Failed')
                      : `${size(b.size_bytes)}${b.rows ? ` · ${b.rows.toLocaleString('en-NG')} records` : ''}${b.trigger === 'manual' ? ' · manual' : ''}`}
                  </small>
                  {/* Said on the row itself, not behind a click: this file
                      downloads and opens like any other, and the only place the
                      gap is visible is here and in the manifest. */}
                  {b.status !== 'failed' && b.problems.length > 0 && (
                    <small style={{ color: 'var(--gf-warning)' }}>
                      Incomplete — {b.problems.join('; ')}
                    </small>
                  )}
                </span>
                {b.status === 'failed'
                  ? <span className="gf-badge gf-badge-danger">Failed</span>
                  : (
                    <button type="button" className="gf-btn gf-btn-ghost gf-btn-sm" onClick={() => download(b.id)} disabled={dlPending}>
                      <Download size={15} strokeWidth={1.9} /> Download
                    </button>
                  )}
              </li>
            ))}
          </ul>
        )}
      </div>
    </section>
  );
}
