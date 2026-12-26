import { memberBrandVars } from '@/lib/accent';
import type { CSSProperties } from 'react';
import { MemberTabBar } from '@/components/member/tabbar';
import { WaiverWall } from '@/components/member/waiver-wall';
import { SuspendedWall } from '@/components/admin/suspended-wall';
import { requireMember } from '@/lib/auth/dal';
import { createClient } from '@/lib/supabase/server';
import { getWaiverState } from '@/lib/waiver-core';
import { isOfflineGym } from '@/lib/gym-status';
import { membersCan } from '@/lib/entitlements';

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

  const waiver = await getWaiverState(await createClient(), user.id, gym);
  const style = memberBrandVars((gym as { brand_color?: string | null }).brand_color) as CSSProperties | undefined;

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
      <MemberTabBar gymName={gym.name} gymLogo={(gym as { logo_url?: string | null }).logo_url ?? null} fullApp={membersCan(gym).useApp} />
    </div>
  );
}
