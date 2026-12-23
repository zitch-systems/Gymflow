'use client';

import { useState, useTransition } from 'react';
import { useRouter } from 'next/navigation';
import { MailCheck, X } from 'lucide-react';
import { revokeStaffInvite, type StaffState } from '@/lib/actions/admin-staff';
import { callAction } from '@/lib/use-server-action';

export type PendingInviteRow = {
  id: string;
  email: string;
  name: string | null;
  role: string;
  createdAt: string;
  expiresAt: string;
};

const INIT: StaffState = { ok: false, error: null };

function fmt(iso: string): string {
  return new Date(iso).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', timeZone: 'Africa/Lagos' });
}

// Invites sent to people who already had a GymFlow account. They have not
// joined yet: each row becomes a team member only when its owner accepts.
// Withdrawing closes the link; adding the same email again sends a fresh one.
export function PendingInvites({ rows, roleLabels }: { rows: PendingInviteRow[]; roleLabels: Record<string, string> }) {
  const router = useRouter();
  const [pending, start] = useTransition();
  const [busyId, setBusyId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  if (rows.length === 0) return null;

  function revoke(id: string) {
    setError(null); setBusyId(id);
    const fd = new FormData(); fd.set('invite_id', id);
    start(async () => {
      const r = await callAction(() => revokeStaffInvite(INIT, fd));
      if (!r.ok) setError(r.error); else router.refresh();
      setBusyId(null);
    });
  }

  const now = Date.now();
  return (
    <div className="panel">
      <div className="panel-h"><div><h2>Pending invites</h2><div className="sub">Waiting for the person to accept · add them again to send a new link</div></div></div>
      {error && <p role="alert" className="act-fb err" style={{ marginBottom: 10 }}>{error}</p>}
      <div className="tbl-scroll" tabIndex={0} role="region" aria-label="Pending invites table">
        <table className="tbl staff-tbl">
          <thead><tr><th>Invited</th><th>Role</th><th>Status</th><th style={{ textAlign: 'right' }}>Action</th></tr></thead>
          <tbody>
            {rows.map((r) => {
              const expired = new Date(r.expiresAt).getTime() <= now;
              return (
                <tr key={r.id} style={expired ? { opacity: 0.55 } : undefined}>
                  <td>
                    <div className="who"><span className="gf-avatar gf-avatar-sm"><MailCheck size={13} strokeWidth={2} /></span><div><strong>{r.name ?? r.email}</strong>{r.name && <small style={{ display: 'block', color: 'var(--gf-text-muted)' }}>{r.email}</small>}</div></div>
                  </td>
                  <td><span className="role-chip" style={{ background: 'var(--gf-elevated)' }}>{roleLabels[r.role] ?? r.role}</span></td>
                  <td>{expired ? <span className="gf-badge gf-badge-neutral">Expired {fmt(r.expiresAt)}</span> : <span className="gf-badge gf-badge-warning">Sent {fmt(r.createdAt)} · expires {fmt(r.expiresAt)}</span>}</td>
                  <td style={{ textAlign: 'right' }}>
                    <button type="button" className="gf-btn gf-btn-sm gf-btn-secondary" disabled={pending} onClick={() => revoke(r.id)}>
                      <X size={13} strokeWidth={2} /> {pending && busyId === r.id ? '…' : expired ? 'Remove' : 'Withdraw'}
                    </button>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </div>
  );
}
