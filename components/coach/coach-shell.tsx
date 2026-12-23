'use client';

import type { Route } from 'next';
import Link from 'next/link';
import { usePathname } from 'next/navigation';
import type { LucideIcon } from 'lucide-react';
import { ThemeToggle } from '@/components/theme-toggle';
import { GymSwitcher } from '@/components/gym-switcher';
import { useMobileNav, NavBurger, NavBackdrop } from '@/components/mobile-nav';
import { ConsoleTabBar, type ConsoleTab } from '@/components/console-tabbar';
import {
  CalendarCheck, CalendarDays, Users, ClipboardCheck, Wallet, Banknote, Settings, LogOut,
} from 'lucide-react';
import { LogoMark } from '@/components/ui/logo';
import { SignOutForm } from '@/components/ui/sign-out-form';

const NAV: { href: Route; label: string; icon: LucideIcon }[] = [
  { href: '/coach', label: 'Today', icon: CalendarCheck },
  { href: '/coach/classes', label: 'Classes', icon: CalendarDays },
  { href: '/coach/clients', label: 'Clients', icon: Users },
  { href: '/coach/attendance', label: 'Attendance', icon: ClipboardCheck },
  { href: '/coach/earnings', label: 'Earnings', icon: Wallet },
  { href: '/coach/payouts', label: 'Payouts', icon: Banknote },
  { href: '/coach/settings', label: 'Settings', icon: Settings },
];

export function CoachShell({ children, gymName, userName, userInitial, sharePct, gyms = [], activeGymId = '' }: {
  children: React.ReactNode; gymName: string; userName: string; userInitial: string; sharePct: number | null;
  gyms?: { id: string; name: string }[]; activeGymId?: string;
}) {
  const pathname = usePathname() ?? '';
  const { open, drawerOpen, drawerClosed, sidebarRef, burgerRef, toggle, close } = useMobileNav(pathname);
  const isActive = (href: string) => (href === '/coach' ? pathname === '/coach' : pathname.startsWith(href));

  return (
    <div className={`ds-admin app${open ? ' nav-open' : ''}`}>
      <aside
        id="console-navigation"
        ref={sidebarRef}
        className="gf-sidebar"
        role={drawerOpen ? 'dialog' : undefined}
        aria-modal={drawerOpen || undefined}
        aria-label="Console navigation"
        inert={drawerClosed}
        aria-hidden={drawerClosed || undefined}
      >
        <div className="gf-sidebar-header">
          <Link className="brand" href="/" style={{ textDecoration: 'none' }}>
            <LogoMark size={28} className="mark-sm" />
            <span className="brand-tx">Gym<em>Flow</em></span>
          </Link>
          <div className="sb-role">
            <span className="gf-avatar gf-avatar-sm">{userInitial}</span>
            <div style={{ minWidth: 0 }}>
              <strong>{userName}</strong>
              <small>Instructor · {gymName}</small>
            </div>
          </div>
          <GymSwitcher gyms={gyms} activeId={activeGymId} redirectTo="/coach" />
        </div>
        <nav className="gf-sidebar-nav" aria-label="Main navigation">
          <span className="gf-sidebar-section">Coaching</span>
          {NAV.map((n) => {
            const Icon = n.icon;
            return (
              <Link key={n.href} href={n.href} aria-current={isActive(n.href) ? 'page' : undefined} className={`gf-nav-item${isActive(n.href) ? ' active' : ''}`}>
                <Icon size={17} strokeWidth={1.75} /><span>{n.label}</span>
              </Link>
            );
          })}
        </nav>
        <div className="gf-sidebar-footer">
          <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
            <span className="gf-avatar gf-avatar-sm" style={{ background: 'var(--gf-accent-soft)', color: 'var(--gf-accent-ink)' }}>{userInitial}</span>
            <div style={{ minWidth: 0, flex: 1 }}>
              <div style={{ fontFamily: 'var(--gf-font-display)', fontSize: '0.8125rem', fontWeight: 600 }}>{userName}</div>
              <div style={{ fontSize: '0.68rem', color: 'var(--gf-text-muted)' }}>{sharePct != null ? `${sharePct}% revenue share` : 'Instructor'}</div>
            </div>
            <SignOutForm>
              <button type="submit" className="icon-btn" style={{ width: 32, height: 32 }} title="Sign out" aria-label="Sign out">
                <LogOut size={16} strokeWidth={1.75} />
              </button>
            </SignOutForm>
          </div>
        </div>
      </aside>

      <NavBackdrop open={open} onClose={close} />

      <div className="main">
        <header className="top">
          <NavBurger open={open} onClick={toggle} buttonRef={burgerRef} />
          <span className="gf-topbar-title" style={{ fontFamily: 'var(--gf-font-display)' }}>Instructor portal</span>
          <div className="top-spacer" />
          <ThemeToggle />
          <Link href="/coach/settings" className="icon-btn bell" title="Settings" aria-label="Settings"><Settings strokeWidth={1.75} /></Link>
        </header>
        <main id="main-content" className="content">{children}</main>
      </div>

      {/* Phone bottom tabs — mirrors revamp/instructor-mobile.html (Today ·
          Classes · Clients · Attendance · More). */}
      <ConsoleTabBar
        tabs={[
          { href: '/coach', label: 'Today', icon: CalendarCheck, match: (p) => p === '/coach' },
          { href: '/coach/classes', label: 'Classes', icon: CalendarDays },
          { href: '/coach/clients', label: 'Clients', icon: Users },
          { href: '/coach/attendance', label: 'Attendance', icon: ClipboardCheck },
        ] satisfies ConsoleTab[]}
        moreOpen={open}
        onMore={toggle}
      />
    </div>
  );
}
