'use client';

import { useActionState, useState } from 'react';
import Link from 'next/link';
import { UserPlus, AlertCircle, CheckCircle2, KeyRound, Copy, Check, Link2 } from 'lucide-react';
import { inviteStaff, type StaffState } from '@/lib/actions/admin-staff';
import { useKeepFormValues } from '@/lib/use-keep-form-values';

const INIT: StaffState = { ok: false, error: null };

// Copy text to the clipboard, with a document.execCommand fallback for
// browsers / contexts where the async Clipboard API is unavailable.
async function copyText(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard?.writeText) { await navigator.clipboard.writeText(text); return true; }
  } catch { /* fall through to the legacy path */ }
  try {
    const ta = document.createElement('textarea');
    ta.value = text; ta.style.position = 'fixed'; ta.style.opacity = '0';
    document.body.appendChild(ta); ta.focus(); ta.select();
    const ok = document.execCommand('copy');
    document.body.removeChild(ta);
    return ok;
  } catch { return false; }
}

function CopyButton({ value, label, small }: { value: string; label: string; small?: boolean }) {
  const [copied, setCopied] = useState(false);
  return (
    <button
      type="button"
      className={`gf-btn gf-btn-secondary${small ? ' gf-btn-sm' : ''}`}
      onClick={async () => { if (await copyText(value)) { setCopied(true); setTimeout(() => setCopied(false), 2000); } }}
      aria-label={copied ? 'Copied' : label}
    >
      {copied ? <><Check size={14} strokeWidth={2.4} /> Copied</> : <><Copy size={14} strokeWidth={2} /> {label}</>}
    </button>
  );
}

const ROLES = [
  ['instructor', 'Instructor', 'Classes & their own clients'],
  ['front_desk', 'Front desk', 'Check-in & members'],
  ['manager', 'Manager', 'Everything but billing'],
  ['accountant', 'Accountant', 'Billing & payouts'],
] as const;

export function AddStaffForm() {
  const [state, action, pending] = useActionState(inviteStaff, INIT);
  const keep = useKeepFormValues(state);

  // Success — show the message and, when the email could not go out, the link
  // the staff member needs (an invite for an existing account, a set-password
  // link for a new one).
  if (state.ok) {
    return (
      <div className="addmember">
        <p className="act-fb ok"><CheckCircle2 size={16} strokeWidth={2} /> {state.message}</p>
        {state.inviteUrl && (
          <div className="staff-creds">
            <div className="staff-cred"><Link2 size={15} strokeWidth={2} /><span>Invite link</span><code style={{ wordBreak: 'break-all' }}>{state.inviteUrl}</code></div>
            <div className="staff-cred-actions" style={{ display: 'flex', flexWrap: 'wrap', gap: 8, marginTop: 12 }}>
              <CopyButton value={state.inviteUrl} label="Copy invite link" small />
            </div>
            <p className="addmember-note">Only {state.email ?? 'the invited address'} can accept it, signed in to GymFlow. It expires in 7 days; you can withdraw it from the Staff page.</p>
          </div>
        )}
        {state.setPasswordUrl && (
          <div className="staff-creds">
            <div className="staff-cred"><KeyRound size={15} strokeWidth={2} /><span>Set-password link</span><code style={{ wordBreak: 'break-all' }}>{state.setPasswordUrl}</code></div>
            <div className="staff-cred-actions" style={{ display: 'flex', flexWrap: 'wrap', gap: 8, marginTop: 12 }}>
              <CopyButton value={state.setPasswordUrl} label="Copy set-password link" small />
            </div>
            <p className="addmember-note">Send this only to {state.email ?? 'the new staff member'}: whoever opens it can set the password. It works once and expires in about an hour; after that they can use &ldquo;Forgot password?&rdquo; on the login page. It won&apos;t be shown again.</p>
          </div>
        )}
        <div className="addmember-actions">
          <Link href="/admin/instructors" className="gf-btn gf-btn-primary">Back to staff</Link>
        </div>
      </div>
    );
  }

  return (
    <form {...keep} action={action} className="addmember">
      <div className="af-grid">
        <label>Full name *<input name="full_name" className="gf-input" placeholder="e.g. Tunde Bello" required /></label>
        <label>Email *<input name="email" type="email" className="gf-input" placeholder="tunde@email.com" required /></label>
        <label>Role *
          <select name="role" className="gf-input" defaultValue="instructor" required>
            {ROLES.map(([value, label, desc]) => <option key={value} value={value}>{label} — {desc}</option>)}
          </select>
        </label>
      </div>
      <p className="addmember-note">Creates a sign-in account linked to your gym. If this email already has a GymFlow account, they get an invite to accept instead — they join only once they say yes. Owner &amp; manager only.</p>
      {state.error && <p role="alert" className="act-fb err"><AlertCircle size={15} strokeWidth={2} /> {state.error}</p>}
      <div className="addmember-actions">
        <button className="gf-btn gf-btn-primary" disabled={pending}><UserPlus strokeWidth={1.9} size={16} /> {pending ? 'Adding…' : 'Add staff'}</button>
        <Link href="/admin/instructors" className="gf-btn gf-btn-secondary">Cancel</Link>
      </div>
    </form>
  );
}
