'use client';

import { cancelPlatformSubscription, changePlatformCard } from '@/lib/actions/platform-billing';
import { ActionForm } from '@/components/ui/action-form';

/** Owner-only: Paystack's own page for the card this subscription is charged to. */
export function ChangeCard() {
  return (
    <ActionForm action={changePlatformCard} style={{ marginTop: 14 }}>
      <button type="submit" className="gf-btn gf-btn-secondary">Change card</button>
    </ActionForm>
  );
}

// Owner-only "cancel subscription" control. Confirms client-side, then calls the
// owner-gated server action, which redirects back to /admin/billing with the
// outcome in the query string (rendered by the page).
export function CancelSubscription() {
  return (
    <ActionForm
      action={cancelPlatformSubscription}
      ifUnanswered="Check whether your subscription still shows as active here."
      onSubmit={(e) => { if (!confirm('Cancel your GymFlow subscription? You keep access until the current period ends.')) e.preventDefault(); }}
      style={{ marginTop: 14 }}
    >
      <button type="submit" className="gf-btn gf-btn-ghost" style={{ color: 'var(--gf-danger, #ff4560)' }}>
        Cancel subscription
      </button>
    </ActionForm>
  );
}
