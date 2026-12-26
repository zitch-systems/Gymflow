'use client';

import { Repeat, Check, AlertCircle, ChevronRight, CreditCard } from 'lucide-react';
import { cancelAutoRenewSelf, changeAutoRenewCard } from '@/lib/actions/member-billing';
import type { ActionState } from '@/lib/actions/member-billing';
import { ActionForm } from '@/components/ui/action-form';
import { useServerAction } from '@/lib/use-server-action';

const INIT: ActionState = { ok: false, error: null };

// Turning auto-renew off and changing its card, on the member's profile. Renders
// only when the member has an active Paystack Subscription (auto_debit_enabled +
// a subscription code). Nothing shown for one-off members.
export function AutoRenewRow({ subId }: { subId: string | null }) {
  const [state, action, pending] = useServerAction(cancelAutoRenewSelf, INIT);

  // Before the check for a subscription: the page is refreshed along with the
  // answer, and by then there is none to show.
  if (state.ok) {
    return (
      <div className="row" aria-live="polite">
        <span className="ic" style={{ background: 'var(--gf-success-soft)', color: 'var(--gf-success)' }}><Check strokeWidth={1.9} /></span>
        <div className="m"><strong>Auto-renew off</strong><small>Access continues until the current period ends.</small></div>
      </div>
    );
  }
  if (!subId) return null;

  return (
    <>
      <div className="row">
        <span className="ic" style={{ background: 'var(--gf-info-soft)', color: 'var(--gf-info)' }}><Repeat strokeWidth={1.9} /></span>
        <div className="m"><strong>Auto-renew is on</strong><small>Charged automatically each period</small></div>
        <form action={action}>
          <input type="hidden" name="subId" value={subId} />
          <button className="gf-btn gf-btn-secondary gf-btn-sm" disabled={pending}>
            {pending ? 'Turning off…' : 'Turn off'}
          </button>
        </form>
      </div>
      {state.error && (
        <p className="act-fb err" role="alert" style={{ padding: '0 16px 8px' }}>
          <AlertCircle size={15} strokeWidth={2} /> {state.error}
        </p>
      )}
      <ActionForm action={changeAutoRenewCard}>
        <button type="submit" className="row" style={{ borderTop: '1px solid var(--gf-border)' }}>
          <span className="ic"><CreditCard strokeWidth={1.9} /></span>
          <div className="m"><strong>Change card</strong><small>For your next automatic payment, on Paystack’s secure page</small></div>
          <ChevronRight className="chev" strokeWidth={1.9} />
        </button>
      </ActionForm>
    </>
  );
}
