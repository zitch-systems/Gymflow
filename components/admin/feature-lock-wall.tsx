import { Lock, LogOut } from 'lucide-react';
import { SignOutForm } from '@/components/ui/sign-out-form';

// Full-screen wall for a staff surface that needs the Growth plan (the instructor
// portal, the WhatsApp console) on a Starter gym. Distinct from SuspendedWall (a
// platform-level suspension, fixed by contacting GymFlow support) and BillingWall
// (a lapsed subscription, fixed by paying again): this one is a plan choice, fixed
// by upgrading. See lib/entitlements.ts.
//
// Only staff with billing access get a billing link. Instructors cannot enter
// the admin console and otherwise loop straight back to this wall.
export function FeatureLockWall({
  gymName, featureLabel, canManageBilling = true,
}: {
  gymName: string;
  featureLabel: string;
  canManageBilling?: boolean;
}) {
  return (
    <div
      className="ds-admin"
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
        <span className="pill-plat">GymFlow plan</span>
        <h1 style={{ margin: '10px 0 6px' }}>{featureLabel} isn’t on {gymName}’s plan</h1>
        <p style={{ color: 'var(--gf-text-muted)', margin: '0 auto 22px' }}>
          {featureLabel} is part of GymFlow’s Growth plan. The gym owner can switch plans
          from Billing → Plans in the admin console — nothing about {gymName}’s existing data changes either way.
        </p>
        <div style={{ display: 'flex', gap: 10, justifyContent: 'center', flexWrap: 'wrap' }}>
          {canManageBilling && (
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
