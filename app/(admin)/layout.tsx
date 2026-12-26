import { AdminShell } from '@/components/admin/admin-shell';
import { BillingWall } from '@/components/admin/billing-wall';
import { SuspendedWall } from '@/components/admin/suspended-wall';
import { OnboardingBanner } from '@/components/admin/onboarding-banner';
import { requireAdminStaff, getProfile, getStaffGyms, getGymBillingStatus, ADMIN_ROLES, MANAGER_ROLES } from '@/lib/auth/dal';
import { gymBillingState, isBlocked, isPlanTier, isBillingCycle, type PlanTier, type BillingCycle } from '@/lib/platform-plans';
import { initialsOf, roleLabel, watDateISO } from '@/lib/format';
import { createClient } from '@/lib/supabase/server';
import { loadExtra } from '@/lib/load';
import { isOfflineGym } from '@/lib/gym-status';

// The gate hits Supabase on every /admin/* request; allow headroom for a
// resuming (auto-paused) free-tier project so it doesn't 504 the first load.
export const maxDuration = 60;

// Authenticated console — keep it out of search indexes (defence-in-depth on
// top of the robots.txt Disallow, which is only advisory).
export const metadata = { robots: { index: false, follow: false } };

// Admin console shell — sidebar + topbar around every /admin/* route.
// requireAdminStaff() gates the group: owner/manager/front-desk/accountant.
// Instructors are routed to /coach (via /launch) — they must not see member
// PII, payments, pricing or gym settings. Content sits inside .ds-admin.
export default async function AdminLayout({ children }: { children: React.ReactNode }) {
  const { user, gym, role } = await requireAdminStaff();

  // Platform suspension comes first, and is checked before billing: a gym
  // GymFlow has taken offline must not be shown a checkout it can pay to get
  // back in. gyms.status is set only from /superadmin/gyms/[id].
  if (isOfflineGym(gym)) return <SuspendedWall gymName={gym.name} />;

  // Platform-billing gate: a gym whose free trial has lapsed (or whose GymFlow
  // subscription was cancelled) sees the access wall instead of the console. The
  // wall's checkout reactivates them via the webhook — no lock-out loop. past_due
  // is not blocked until the paid period is over; the page-level banner warns instead.
  // The lifecycle columns are not readable on the session's gym row
  // (20261211170300); gym_billing_status answers for admin-console staff of
  // this gym. requireAdminStaff() has already proved exactly that, so a
  // missing row is an inconsistency, not "no billing state": fail closed
  // rather than wave the gym past the wall.
  const billing = await getGymBillingStatus(gym.id);
  if (!billing) throw new Error('Could not load the gym’s billing status. Please retry.');
  const state = gymBillingState(billing);
  if (isBlocked(state)) {
    const tier = isPlanTier(gym.subscription_plan ?? '') ? gym.subscription_plan as PlanTier : null;
    const cycle = isBillingCycle(billing.subscription_billing_cycle ?? '') ? billing.subscription_billing_cycle as BillingCycle : null;
    return <BillingWall state={state} gymName={gym.name} currentTier={tier} currentCycle={cycle} canManageBilling={role === 'gym_owner' || role === 'owner'} />;
  }

  const supabase = await createClient();
  // Pending freeze requests — surfaced as a badge on the Members nav item so
  // staff can see "there's a request waiting" without opening every profile.
  const [profile, staffGyms, freezes] = await Promise.all([
    getProfile(),
    getStaffGyms(ADMIN_ROLES),
    loadExtra('the freeze request count', supabase.from('member_subscriptions').select('id', { head: true, count: 'exact' })
      .eq('gym_id', gym.id).eq('status', 'pause_requested').gte('end_date', watDateISO())),
  ]);
  const name = profile?.full_name?.trim() || user.email?.split('@')[0] || roleLabel(role);
  const meta = `${gym.city ? `${gym.city} · ` : ''}${gym.slug}.gymflow.ng`;
  const pendingFreezes = freezes?.count ?? 0;

  return (
    <AdminShell
      gymName={gym.name}
      gymMeta={meta}
      gymInitial={initialsOf(gym.name, 'G')}
      userName={name}
      userRole={roleLabel(role)}
      roleKey={role}
      userInitial={initialsOf(name)}
      gyms={staffGyms.gyms}
      activeGymId={staffGyms.activeId}
      pendingFreezes={pendingFreezes}
    >
      {/* Every setup step links to an owner/manager-only screen (settings,
          pricing), so other roles would only be bounced back. */}
      {(MANAGER_ROLES as readonly string[]).includes(role) && <OnboardingBanner gymId={gym.id} />}
      {children}
    </AdminShell>
  );
}
