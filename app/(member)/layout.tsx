import { inkFor, normalizeHex } from '@/lib/accent';
import type { CSSProperties } from 'react';
import { MemberTabBar } from '@/components/member/tabbar';
import { WaiverWall } from '@/components/member/waiver-wall';
import { SuspendedWall } from '@/components/admin/suspended-wall';
import { FeatureLockWall } from '@/components/admin/feature-lock-wall';
import { requireMember } from '@/lib/auth/dal';
import { createClient } from '@/lib/supabase/server';
import { getWaiverState } from '@/lib/waiver-core';
import { isOfflineGym } from '@/lib/gym-status';
import { gymCanUse } from '@/lib/entitlements';

// See app/(admin)/layout.tsx — headroom for a resuming Supabase project.
export const maxDuration = 60;

// Authenticated member PWA — keep out of search indexes.
export const metadata = { robots: { index: false, follow: false } };

// Member PWA shell — the .ds-member wrapper scopes the member design system
// and provides the mobile app frame + bottom tab bar. requireMember() gates the
// group and resolves the gym, whose accent colour (if set) re-tints the brand
// tokens across the member app.
export default async function MemberLayout({ children }: { children: React.ReactNode }) {
  const { user, gym } = await requireMember();

  // A gym the platform has switched off stops being a place you can book,
  // check into or pay — before the waiver gate, which is a formality by
  // comparison. The member-facing Server Actions refuse independently
  // (lib/actions/renew.ts, member-billing.ts, checkin.ts): a layout is chrome,
  // and chrome does not run for a Server Action invocation.
  if (isOfflineGym(gym)) return <SuspendedWall gymName={gym.name} audience="member" />;

  // Starter is the gym admin portal only — the member app is a Growth surface.
  // gymCanUse grandfathers gyms that already existed before this change (see
  // gyms.legacy_full_access), so only a gym that signed up as Starter AFTER
  // the repositioning hits this. Checked after the offline wall (an offline
  // gym isn't reachable regardless of plan) but before the waiver, which
  // presumes the app is even available.
  if (!gymCanUse(gym, 'member_app')) return <FeatureLockWall gymName={gym.name} featureLabel="The member app" audience="member" />;

  const waiver = await getWaiverState(await createClient(), user.id, gym);
  const brand = (gym as { brand_color?: string | null }).brand_color;
  const style: CSSProperties | undefined = brand
    ? ({
        '--gf-brand': brand,
        '--gf-brand-dark': brand,
        '--gf-brand-soft': `color-mix(in srgb, ${brand} 12%, transparent)`,
        '--gf-brand-glow': `color-mix(in srgb, ${brand} 30%, transparent)`,
        // Labels on solid brand fills must stay readable on whatever colour the gym picked.
        ...(normalizeHex(brand) ? { '--gf-on-brand': inkFor(normalizeHex(brand)!) } : {}),
      } as CSSProperties)
    : undefined;

  if (!waiver.accepted) {
    return (
      <div className="ds-member" style={style}>
        <main id="main-content"><WaiverWall gymId={gym.id} gymName={gym.name} document={waiver.document} /></main>
      </div>
    );
  }

  return (
    <div className="ds-member" style={style}>
      <main id="main-content">{children}</main>
      <MemberTabBar />
    </div>
  );
}
