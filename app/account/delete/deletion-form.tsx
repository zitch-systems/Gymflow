'use client';

import { submitAccountDeletion, type DeletionState } from '@/lib/actions/account-deletion';
import { useKeepFormValues } from '@/lib/use-keep-form-values';
import { useServerAction } from '@/lib/use-server-action';

export function AccountDeletionForm({ authenticated, email, initial }: { authenticated: boolean; email: string | null; initial: DeletionState }) {
  const [state, action, pending] = useServerAction(submitAccountDeletion, initial);
  const keep = useKeepFormValues(state);
  return (
    <form {...keep} action={action} aria-busy={pending} style={{ display: 'grid', gap: 16 }}>
      <input type="hidden" name="mode" value={authenticated ? 'session' : 'credentials'} />
      {authenticated ? <p style={{ margin: 0 }}>Account: <strong>{email ?? 'Your signed-in account'}</strong></p> : <>
        <p style={{ margin: 0, color: 'var(--gf-text-secondary)', fontSize: '0.92rem', lineHeight: 1.5 }}>Verify the account you want to delete. This works even if your gym membership is inactive.</p>
        <div className="gf-form-group"><label className="gf-form-label" htmlFor="del-email">Email</label><input className="gf-input" id="del-email" type="email" name="email" autoComplete="username" maxLength={254} required /></div>
        <div className="gf-form-group"><label className="gf-form-label" htmlFor="del-password">Password</label><input className="gf-input" id="del-password" type="password" name="password" autoComplete="current-password" maxLength={1024} required /></div>
      </>}
      {state.request && <div role="status">
        <strong>{state.request.status === 'completed' ? 'Deletion completed' : state.request.status === 'processing' ? 'Deletion in progress' : 'Deletion requested'}</strong>
        <p>Requested {new Date(state.request.requested_at).toLocaleDateString('en-GB', { timeZone: 'UTC' })}. Target completion {new Date(state.request.due_at).toLocaleDateString('en-GB', { timeZone: 'UTC' })}.</p>
      </div>}
      <div className="gf-form-group"><label className="gf-form-label" htmlFor="del-confirm">Type DELETE to confirm</label><input className="gf-input" id="del-confirm" name="confirmation" autoComplete="off" maxLength={6} placeholder="DELETE" /></div>
      <p style={{ margin: 0, fontSize: '0.84rem', lineHeight: 1.5, color: 'var(--gf-text-muted)' }}>This requests deletion of your whole GymFlow account across all gyms, including personal data that we are not legally required to keep. It cannot be undone after processing.</p>
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 12 }}>
        <button className="gf-btn gf-btn-danger" type="submit" name="intent" value="request" disabled={pending}>{pending ? 'Please wait…' : 'Request account deletion'}</button>
        <button className="gf-btn gf-btn-secondary" type="submit" name="intent" value="status" disabled={pending}>Check request status</button>
      </div>
      {state.error && <p role="alert" style={{ color: 'var(--gf-danger)' }}>{state.error}</p>}
      {state.ok && state.message && <p role="status">{state.message}</p>}
    </form>
  );
}
