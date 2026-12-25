import type { ReactNode } from 'react';
import { Lock, LogOut } from 'lucide-react';
import { SignOutForm } from '@/components/ui/sign-out-form';

// Full-screen wall for a Growth-only surface (the member app, the instructor
// portal) on a Starter gym. Distinct from SuspendedWall (a platform-level
// suspension, fixed by contacting GymFlow support) and BillingWall (a lapsed
// subscription, fixed by paying again) — this one is a plan choice, fixed by
// upgrading. See lib/entitlements.ts member_app / instructor_portal.
//
// Only staff with billing access get a billing link. Instructors cannot enter
// the admin console and otherwise loop straight back to this wall. 'member' has no billing relationship with GymFlow
// at all (the gym is the one who chose Starter), so that audience gets a
// dead-end wall pointing back at the gym, matching SuspendedWall's member copy.
// They may have been using the app yesterday, on their gym's free trial, so it
// doesn't say the gym never had it. `children` is for the one thing they may
// still have to do here.
export type FeatureLockAudience = 'staff' | 'member';

export function FeatureLockWall({
  gymName, featureLabel, audience = 'staff', canManageBilling = true, children,
}: {
  gymName: string;
  featureLabel: string;
  audience?: FeatureLockAudience;
  canManageBilling?: boolean;
  children?: ReactNode;
}) {
  const staff = audience === 'staff';
  return (
    <div
      className={staff ? 'ds-admin' : 'ds-member'}
      style={{ minHeight: '100dvh', display: 'grid', placeItems: 'center', padding: '2rem' }}
    >
      <div style={{ width: '100%', maxWidth: 560, textAlign: 'center' }}>
        <div
          style={{
            width: 62, height: 62, borderRadius: 20, margin: '0 auto 18px',
            display: 'grid', placeItems: 'center',
            background: 'var(--gf-brand-soft)', color: 'var(--gf-brand)',
            border: '1px solid rgba(var(--gf-brand-rgb), 0.25)',
          }}
        >
          <Lock size={28} strokeWidth={1.8} />
        </div>
        {staff && <span className="pill-plat">GymFlow plan</span>}
        <h1 style={{ margin: '10px 0 6px' }}>
          {staff ? `${featureLabel} isn’t on ${gymName}’s plan` : `${featureLabel} isn’t available`}
        </h1>
        <p style={{ color: 'var(--gf-text-muted)', margin: '0 auto 22px', textWrap: 'balance' }}>
          {staff ? (
            <>
              {featureLabel} is part of GymFlow’s Growth plan. The gym owner can switch plans
              from Billing → Plans in the admin console — nothing about {gymName}’s existing data changes either way.
            </>
          ) : (
            <>
              {gymName}’s GymFlow plan doesn’t include it at the moment. Please contact the gym directly
              about your membership, classes or payments.
            </>
          )}
        </p>
        {children}
        <div style={{ display: 'flex', gap: 10, justifyContent: 'center', flexWrap: 'wrap' }}>
          {staff && canManageBilling && (
            <a className="gf-btn gf-btn-primary" href="/admin/billing">
              Go to Billing
            </a>
          )}
          <SignOutForm>
            <button type="submit" className="gf-btn gf-btn-ghost" style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
              <LogOut size={15} strokeWidth={1.8} /> Sign out
            </button>
          </SignOutForm>
        </div>
      </div>
    </div>
  );
}
