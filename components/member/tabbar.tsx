'use client';

import Image from 'next/image';
import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { Home, ScanLine, CalendarDays, Wallet, User } from 'lucide-react';

const TABS = [
  { href: '/dashboard', label: 'Home', icon: Home, app: true, match: (p: string) => p === '/dashboard' },
  { href: '/checkin', label: 'Check in', icon: ScanLine, app: true, match: (p: string) => p.startsWith('/checkin') },
  { href: '/classes', label: 'Classes', icon: CalendarDays, app: true, match: (p: string) => p.startsWith('/classes') },
  { href: '/dashboard/wallet', label: 'Wallet', icon: Wallet, app: false, match: (p: string) => p.startsWith('/dashboard/wallet') || p.startsWith('/dashboard/renew') },
  { href: '/dashboard/profile', label: 'Profile', icon: User, app: false, match: (p: string) => p.startsWith('/dashboard/profile') || p.startsWith('/dashboard/inbox') || p.startsWith('/dashboard/documents') },
] as const;

/** `fullApp` is false on a gym plan without the member app: paying and the profile remain. */
export function MemberTabBar({ gymName, gymLogo, fullApp }: { gymName: string; gymLogo?: string | null; fullApp: boolean }) {
  const pathname = usePathname() ?? '/dashboard';
  return (
    <nav className="tabbar" aria-label="Member navigation">
      {/* Gym identity — shown only when the bar is the desktop sidebar (≥960px). */}
      <div className="tabbar-gym">
        {gymLogo
          ? <Image className="gym-logo" src={gymLogo} alt="" width={42} height={42} />
          : <span className="gf-avatar gf-avatar-md" aria-hidden="true">{gymName.charAt(0).toUpperCase()}</span>}
        <strong>{gymName}</strong>
      </div>
      {TABS.filter((t) => fullApp || !t.app).map(({ href, label, icon: Icon, match }) => (
        <Link key={href} href={href} className={match(pathname) ? 'on' : undefined} aria-current={match(pathname) ? 'page' : undefined} style={{ textDecoration: 'none' }}>
          <Icon strokeWidth={1.9} aria-hidden="true" />
          {label}
        </Link>
      ))}
    </nav>
  );
}
