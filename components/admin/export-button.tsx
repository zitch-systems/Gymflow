import { Download } from 'lucide-react';
import { GrowthButton } from '@/components/admin/growth-button';

/** A CSV download. On a plan without exports it says so and leads to Billing:
 *  the plain link took every Starter gym to a bare page of text instead of a
 *  file. The export routes still check the plan themselves. */
export function ExportButton({ href, label, title, included, role }: {
  href: string; label: string; title?: string; included: boolean; role: string;
}) {
  if (!included) return <GrowthButton label={label} title="Exports are part of the Growth plan" role={role} />;
  // A plain <a>: the address streams a file, and <Link> would navigate to it.
  return (
    <a className="gf-btn gf-btn-secondary gf-btn-sm" href={href} title={title} style={{ textDecoration: 'none', flexShrink: 0 }}>
      <Download strokeWidth={1.9} size={15} aria-hidden /> {label}
    </a>
  );
}
