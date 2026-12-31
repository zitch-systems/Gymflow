import Link from 'next/link';
import { ThemeToggle } from '@/components/theme-toggle';
import { LogoMark } from '@/components/ui/logo';

// Shared marketing nav + footer, recreated from revamp/marketing.html chrome.
// `cur` highlights the active top-level link.
export function MarketingNav({ cur }: { cur?: 'features' | 'pricing' | 'about' | 'contact' | 'guides' }) {
  return (
    <nav className="nav" aria-label="Main">
      <Link href="/" className="brand" aria-label="GymFlow home">
        <span className="brand-mark-spin"><LogoMark size={30} className="mark-sm" /></span>
        <span className="brand-tx">Gym<em>Flow</em></span>
      </Link>
      <div className="links">
        <Link href="/features" aria-current={cur === 'features' ? 'page' : undefined} className={cur === 'features' ? 'cur' : undefined}>Features</Link>
        <Link href="/pricing" aria-current={cur === 'pricing' ? 'page' : undefined} className={cur === 'pricing' ? 'cur' : undefined}>Pricing</Link>
        <Link href="/guides" aria-current={cur === 'guides' ? 'page' : undefined} className={cur === 'guides' ? 'cur' : undefined}>Guides</Link>
        <Link href="/about" aria-current={cur === 'about' ? 'page' : undefined} className={cur === 'about' ? 'cur' : undefined}>About</Link>
        <Link href="/contact" aria-current={cur === 'contact' ? 'page' : undefined} className={cur === 'contact' ? 'cur' : undefined}>Contact</Link>
        <Link href="/login" className="mobile-signin">Sign in</Link>
        <ThemeToggle size={38} />
        <Link href="/signup" className="gf-btn gf-btn-primary btnlink" style={{ color: '#fff', background: 'linear-gradient(135deg, #0c8659, #06603f)' }}>Get started</Link>
      </div>
    </nav>
  );
}

export function MarketingFooter() {
  return (
    <footer>
      <div className="wrap foot">
        <div>
          <Link href="/" className="brand">
            <span className="brand-mark-spin"><LogoMark size={30} className="mark-sm" /></span>
            <span className="brand-tx">Gym<em>Flow</em></span>
          </Link>
          <p>Modern gym management for Nigerian fitness businesses · hello@gymflow.ng</p>
        </div>
        <div>
          <h2 className="foot-h">Product</h2>
          <Link href="/features">Features</Link>
          <Link href="/pricing">Pricing</Link>
          {/* This is GymFlow's own site, so its sign-in is the staff one. A
              member signing in here is sent to their gym's page instead
              (lib/web-signin.ts), and the label used to promise otherwise —
              "Member sign-in" pointed at a door that now hands them straight
              back out. Members reach their gym by its own link, or the app. */}
          <Link href="/login">Gym sign-in</Link>
          <Link href="/admin">For owners</Link>
          {/* No "Platform admin" link here any more. The console answers on a
              secret, per-deployment path (SUPERADMIN_PATH — lib/superadmin-path.ts),
              and a footer link on the busiest public page would have handed that
              path to everyone who ever scrolled to the bottom of gymflow.ng,
              which is the entire point of moving it. Platform admins reach it by
              signing in: /launch routes them there. */}
        </div>
        <div>
          <h2 className="foot-h">Company</h2>
          <Link href="/about">About</Link>
          <Link href="/gallery">Gallery</Link>
          <Link href="/guides">Guides</Link>
          <Link href="/contact">Contact</Link>
          <Link href="/careers">Careers</Link>
        </div>
        <div>
          <h2 className="foot-h">Legal</h2>
          <Link href="/legal#privacy">Privacy</Link>
          <Link href="/legal#terms">Terms</Link>
          <Link href="/legal#waiver">Waiver</Link>
          <Link href="/legal#security">Security</Link>
        </div>
      </div>
    </footer>
  );
}
