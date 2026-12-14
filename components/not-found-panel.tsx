import Link from 'next/link';
import type { Route } from 'next';
import { ArrowRight } from 'lucide-react';

// The "Page not found" body shared by the root 404 and the portal ones.
// Server-only markup with inline styling, so it renders correctly whichever
// shell (or none) it lands in. It's a plain <div>: the caller supplies the
// <main> landmark — the root 404 wraps it in one, and inside a portal the
// shell's own <main id="main-content"> already holds it.
export function NotFoundPanel({
  href = '/',
  cta = 'Back to home',
  inShell = false,
}: {
  href?: Route;
  cta?: string;
  /** Rendered inside a portal shell: no full-viewport height or own colours. */
  inShell?: boolean;
}) {
  return (
    <div
      style={{
        minHeight: inShell ? '60vh' : '100dvh',
        display: 'grid',
        placeItems: 'center',
        padding: '2rem',
        textAlign: 'center',
        ...(inShell ? {} : { background: 'var(--gf-bg, #0a0a12)', color: 'var(--gf-text, #f4f4f7)' }),
      }}
    >
      <div style={{ maxWidth: 460 }}>
        {/* --gf-brand-ink is the text-safe shade of a gym's accent (member app);
            elsewhere it's unset and the platform brand colour applies. */}
        <p style={{ fontSize: '3.5rem', fontWeight: 800, margin: 0, color: 'var(--gf-brand-ink, var(--gf-brand, #6c5ce7))' }}>404</p>
        <h1 style={{ fontSize: '1.5rem', margin: '0.25rem 0 0.5rem' }}>Page not found</h1>
        <p style={{ color: 'var(--gf-text-muted, #9a9aa8)', margin: '0 0 1.5rem' }}>
          The page you’re looking for doesn’t exist or has moved.
        </p>
        <Link href={href} className="gf-btn gf-btn-primary gf-btn-lg" style={{ textDecoration: 'none', display: 'inline-flex', alignItems: 'center', gap: 6 }}>
          {cta} <ArrowRight strokeWidth={2} style={{ width: 17, height: 17 }} />
        </Link>
      </div>
    </div>
  );
}
