'use client';

import Link from 'next/link';
import { acceptStaffInvite, type AcceptInviteState } from '@/lib/actions/staff-invite';
import { useKeepFormValues } from '@/lib/use-keep-form-values';
import { useServerAction } from '@/lib/use-server-action';

const INIT: AcceptInviteState = { ok: false, error: null };

export function AcceptInviteForm({ token, gymName }: { token: string; gymName: string }) {
  const [state, action, pending] = useServerAction(acceptStaffInvite, INIT);
  const keep = useKeepFormValues(state);
  return (
    <form {...keep} action={action} style={{ display: 'grid', gap: 12 }}>
      <input type="hidden" name="token" value={token} />
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 12 }}>
        <button className="gf-btn gf-btn-primary gf-btn-wrap" type="submit" disabled={pending}>{pending ? 'Joining…' : `Join ${gymName}`}</button>
        <Link href="/launch" className="gf-btn gf-btn-secondary">Not now</Link>
      </div>
      {state.error && <p role="alert" className="act-fb err">{state.error}</p>}
    </form>
  );
}
