import type { Route } from 'next';
import Link from 'next/link';
import { Download, Lock } from 'lucide-react';

const FINANCE = new Set(['gym_owner', 'owner', 'manager', 'accountant']);

/** A CSV download. On a plan without exports it says so and leads to Billing:
 *  the plain link took every Starter gym to a bare page of text instead of a
 *  file. The export routes still check the plan themselves. */
export function ExportButton({ href, label, title, included, role }: {
  href: string; label: string; title?: string; included: boolean; role: string;
}) {
  if (included) {
    // A plain <a>: the address streams a file, and <Link> would navigate to it.
    return (
      <a className="gf-btn gf-btn-secondary gf-btn-sm" href={href} title={title} style={{ textDecoration: 'none', flexShrink: 0 }}>
        <Download strokeWidth={1.9} size={15} aria-hidden /> {label}
      </a>
    );
  }
  // Front desk can't open Billing, so there is nothing useful to offer them.
  if (!FINANCE.has(role)) return null;
  return (
    <Link className="gf-btn gf-btn-ghost gf-btn-sm" href={'/admin/billing' as Route} title="Exports are part of the Growth plan" style={{ textDecoration: 'none', flexShrink: 0 }}>
      <Lock strokeWidth={1.9} size={15} aria-hidden /> {label} · Growth plan
    </Link>
  );
}
