import Link from 'next/link';
import { CreditCard } from 'lucide-react';

/** For a membership whose automatic payment failed (`past_due`). */
export function PaymentFailed() {
  return (
    <div
      role="alert"
      style={{
        display: 'flex', alignItems: 'center', gap: 10,
        background: 'var(--gf-danger-soft)', color: 'var(--gf-danger)',
        border: '1px solid var(--gf-danger)', borderRadius: 12,
        padding: '10px 14px', margin: '0 0 12px', fontSize: '0.86rem',
      }}
    >
      <CreditCard strokeWidth={2} style={{ flexShrink: 0 }} />
      <div style={{ flex: 1 }}>
        <strong>Your automatic payment didn’t go through.</strong> Pay now to keep training.
      </div>
      <Link href="/dashboard/renew" className="gf-btn gf-btn-primary gf-btn-sm">Pay now</Link>
    </div>
  );
}
