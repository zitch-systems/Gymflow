'use client';

import Link from 'next/link';
import { AlertCircle, RotateCcw } from 'lucide-react';
import { RetryButton } from '@/components/ui/retry-button';
import { useReportedError } from '@/lib/report-browser-problem';

export default function MemberError({ error, retry }: { error: Error & { digest?: string }; retry: () => void }) {
  useReportedError(error);
  return <section className="view on">
    <div className="empty" role="alert">
      <div className="eic"><AlertCircle strokeWidth={1.6} /></div>
      <h1>We couldn’t load this page</h1>
      <p>Please check your connection and try again.</p>
      <RetryButton retry={retry} icon={<RotateCcw size={16} />} />
      <Link href="/dashboard" className="gf-btn gf-btn-secondary" style={{ marginTop: 10 }}>Back to home</Link>
    </div>
  </section>;
}
