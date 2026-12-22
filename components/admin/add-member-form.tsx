'use client';

import Link from 'next/link';
import { UserPlus, AlertCircle } from 'lucide-react';
import { addMember, type ActionState } from '@/lib/actions/admin-member';
import { useKeepFormValues } from '@/lib/use-keep-form-values';
import { useServerAction } from '@/lib/use-server-action';

const INIT: ActionState = { ok: false, error: null };

export function AddMemberForm() {
  const [state, action, pending] = useServerAction(addMember, INIT);
  const keep = useKeepFormValues(state);
  // addMember validates full_name and phone specifically ("Enter the member's
  // name." / "Enter a valid phone number…") — tie the error to those two.
  const errorId = 'add-member-error';
  return (
    <form {...keep} action={action} className="addmember" aria-busy={pending}>
      <div className="af-grid">
        <label>Full name *<input name="full_name" className="gf-input" placeholder="e.g. Ada Obi" required aria-invalid={state.error ? true : undefined} aria-describedby={state.error ? errorId : undefined} /></label>
        <label>Email<input name="email" type="email" className="gf-input" placeholder="ada@email.com" /></label>
        <label>Phone *<input name="phone" type="tel" inputMode="tel" className="gf-input" placeholder="0801 234 5678" required aria-invalid={state.error ? true : undefined} aria-describedby={state.error ? errorId : undefined} /></label>

      </div>
      <p className="addmember-note">Creates the member’s record. Record their payment on the next screen to start membership. If you add their email, they can use the app later by choosing “Forgot password?” with that address. An email that already has a GymFlow account can’t be added here — share your join link instead.</p>
      {state.error && <p id={errorId} role="alert" className="act-fb err"><AlertCircle size={15} strokeWidth={2} /> {state.error}</p>}
      <div className="addmember-actions">
        <button className="gf-btn gf-btn-primary" disabled={pending}><UserPlus strokeWidth={1.9} size={16} /> {pending ? 'Adding…' : 'Add member'}</button>
        <Link href="/admin/members" className="gf-btn gf-btn-secondary">Cancel</Link>
      </div>
    </form>
  );
}
