import type { Route } from 'next';
import Link from 'next/link';
import { Lock } from 'lucide-react';

const FINANCE = new Set(['gym_owner', 'owner', 'manager', 'accountant']);

/** In place of a button the gym's plan doesn't include: says so and leads to
 *  Billing. Nothing for staff who can't open Billing. */
export function GrowthButton({ label, title, role }: { label: string; title: string; role: string }) {
  if (!FINANCE.has(role)) return null;
  return (
    <Link className="gf-btn gf-btn-ghost gf-btn-sm" href={'/admin/billing' as Route} title={title} style={{ textDecoration: 'none', flexShrink: 0 }}>
      <Lock strokeWidth={1.9} size={15} aria-hidden /> {label} · Growth plan
    </Link>
  );
}
