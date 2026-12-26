'use client';

import { useState, useTransition } from 'react';
import { useRouter } from 'next/navigation';
import Link from 'next/link';
import { Users, UserPlus, ChevronRight, Power, ShieldCheck, KeyRound } from 'lucide-react';
import { CopyButton } from '@/components/ui/copy-button';
import { setStaffActive, setStaffRole, resetStaffPassword, type StaffState } from '@/lib/actions/admin-staff';
import { callAction } from '@/lib/use-server-action';

export type StaffRow = { id: string; name: string; email: string | null; initial: string; role: string; isActive: boolean };

const INIT: StaffState = { ok: false, error: null };
// Roles a manager can assign (never gym_owner — a gym keeps its single owner).
const ASSIGNABLE = [
  ['manager', 'Manager'],
  ['front_desk', 'Front desk'],
  ['accountant', 'Accountant'],
  ['instructor', 'Instructor'],
] as const;

// Team table with inline role change, suspend/reactivate and password reset.
// Owner rows and the current user's own row are read-only (the server enforces
// the same rules).
export function StaffManager({ rows, currentUserId, roleLabels }: { rows: StaffRow[]; currentUserId: string; roleLabels: Record<string, string> }) {
  const router = useRouter();
  const [pending, start] = useTransition();
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  // One-time credentials from the most recent password reset.
  const [resetCreds, setResetCreds] = useState<{ name: string; email: string | null; password: string } | null>(null);

  function change(userId: string, field: string, value: string, run: (fd: FormData) => Promise<StaffState>) {
    setError(null); setDone(null); setBusyId(userId);
    const fd = new FormData(); fd.set('user_id', userId); fd.set(field, value);
    start(async () => {
      const r = await run(fd);
      if (!r.ok) setError(r.error); else { setDone(r.message ?? null); router.refresh(); }
      setBusyId(null);
    });
  }
  const changeRole = (userId: string, role: string) =>
    change(userId, 'role', role, (fd) => callAction(() => setStaffRole(INIT, fd)));
  const setActive = (userId: string, active: boolean) =>
    change(userId, 'active', String(active), (fd) => callAction(() => setStaffActive(INIT, fd)));
  function resetPassword(userId: string, name: string) {
    setError(null); setDone(null); setBusyId(userId);
    const fd = new FormData(); fd.set('user_id', userId);
    start(async () => {
      const r = await callAction(() => resetStaffPassword(INIT, fd));
      if (r.ok && r.tempPassword) setResetCreds({ name, email: r.email ?? null, password: r.tempPassword });
      else setError(r.error);
      setBusyId(null);
    });
  }

  return (
    <div className="panel">
      <div className="panel-h"><div><h2>Team</h2><div className="sub">Roles &amp; access · change a role, suspend or reset a password</div></div></div>
      {error && <p role="alert" className="act-fb err" style={{ marginBottom: 10 }}>{error}</p>}
      {done && <p role="status" className="act-fb ok" style={{ marginBottom: 10 }}>{done}</p>}

      {resetCreds && (
        <div className="staff-creds" style={{ marginBottom: 12 }}>
          <div className="staff-cred"><KeyRound size={15} strokeWidth={2} /><span>New password for {resetCreds.name}</span><code>{resetCreds.password}</code></div>
          {resetCreds.email && <div className="staff-cred" style={{ marginTop: 8 }}><KeyRound size={15} strokeWidth={2} /><span>Email</span><code>{resetCreds.email}</code></div>}
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, marginTop: 12 }}>
            <CopyButton value={resetCreds.password} label="Copy password" />
            {resetCreds.email && <CopyButton value={`Email: ${resetCreds.email}\nPassword: ${resetCreds.password}`} label="Copy login details" />}
            <button type="button" className="gf-btn gf-btn-ghost gf-btn-sm" onClick={() => setResetCreds(null)}>Dismiss</button>
          </div>
          <p className="addmember-note">Share this with {resetCreds.name} — they sign in and can change it afterwards. It won&apos;t be shown again.</p>
        </div>
      )}

      {rows.length === 0 ? (
        <div className="empty"><div className="eic"><Users strokeWidth={1.6} /></div><h2>No staff yet</h2><p>Invite instructors and front-desk staff to your gym.</p><Link href="/admin/instructors/new" className="gf-btn gf-btn-primary gf-btn-sm" style={{ marginTop: 14 }}><UserPlus strokeWidth={1.9} size={15} /> Add staff</Link></div>
      ) : (
        <div className="tbl-scroll" tabIndex={0} role="region" aria-label="Team table">
          <table className="tbl staff-tbl">
            <thead><tr><th>Member</th><th>Role</th><th style={{ textAlign: 'right' }}>Access</th><th aria-hidden /></tr></thead>
            <tbody>
              {rows.map((r) => {
                const isOwner = r.role === 'gym_owner' || r.role === 'owner';
                const isSelf = r.id === currentUserId;
                const locked = isOwner || isSelf;
                const rowBusy = pending && busyId === r.id;
                return (
                  <tr key={r.id} style={r.isActive ? undefined : { opacity: 0.55 }}>
                    <td>
                      <Link href={`/admin/instructors/${r.id}`} className="who"><span className="gf-avatar gf-avatar-sm">{r.initial}</span><div><strong>{r.name}</strong>{r.email && <small style={{ display: 'block', color: 'var(--gf-text-muted)' }}>{r.email}</small>}</div></Link>
                    </td>
                    <td>
                      {locked ? (
                        <span className="role-chip" style={{ background: 'var(--gf-elevated)' }}>{isOwner && <ShieldCheck size={12} strokeWidth={2} style={{ verticalAlign: '-2px', marginRight: 4 }} />}{roleLabels[r.role] ?? r.role}</span>
                      ) : (
                        <select className="gf-input staff-role-sel" value={r.role} disabled={pending} onChange={(e) => changeRole(r.id, e.target.value)} aria-label={`Role for ${r.name}`}>
                          {ASSIGNABLE.map(([v, l]) => <option key={v} value={v}>{l}</option>)}
                        </select>
                      )}
                    </td>
                    <td style={{ textAlign: 'right' }}>
                      {locked ? (
                        <span className="gf-badge gf-badge-success">{isOwner ? 'Owner' : 'You'}</span>
                      ) : (
                        <div style={{ display: 'inline-flex', gap: 6, flexWrap: 'wrap', justifyContent: 'flex-end' }}>
                          <button type="button" className="gf-btn gf-btn-sm gf-btn-secondary" disabled={pending} onClick={() => resetPassword(r.id, r.name)} title="Generate a new temporary password">
                            <KeyRound size={13} strokeWidth={2} /> Reset password
                          </button>
                          <button type="button" className={`gf-btn gf-btn-sm ${r.isActive ? 'gf-btn-secondary' : 'gf-btn-primary'}`} disabled={pending} onClick={() => setActive(r.id, !r.isActive)}>
                            <Power size={13} strokeWidth={2} /> {rowBusy ? '…' : r.isActive ? 'Suspend' : 'Reactivate'}
                          </button>
                        </div>
                      )}
                    </td>
                    <td style={{ textAlign: 'right', width: 36 }}><Link href={`/admin/instructors/${r.id}`} className="row-chev" aria-label={`View ${r.name}`}><ChevronRight strokeWidth={2} size={16} /></Link></td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}
