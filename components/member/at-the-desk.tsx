import Link from 'next/link';
import type { LucideIcon } from 'lucide-react';

/** Shown for a member page the gym's plan doesn't include. They can still pay online. */
export function AtTheDesk({ title, icon: Icon, heading, children }: {
  title: string; icon: LucideIcon; heading: string; children: React.ReactNode;
}) {
  return (
    <section className="view on">
      <div className="mhead" style={{ paddingBottom: 8 }}><h1 className="htitle">{title}</h1></div>
      <div className="empty">
        <div className="eic"><Icon strokeWidth={1.6} /></div>
        <h2>{heading}</h2>
        <p>{children}</p>
        <Link href="/dashboard/wallet" className="gf-btn gf-btn-primary">Your membership and payments</Link>
      </div>
    </section>
  );
}
