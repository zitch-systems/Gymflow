'use client';

import { RetryButton } from '@/components/ui/retry-button';
import { useReportedError } from '@/lib/report-browser-problem';

export function ConsoleError({ error, retry }: { error: Error & { digest?: string }; retry: () => void }) {
  useReportedError(error);
  return <div className="panel" role="alert" style={{ maxWidth: 640, margin: '24px auto', padding: 24 }}>
    <h1 style={{ fontSize: '1.4rem', marginBottom: 10 }}>This page could not load</h1>
    <p style={{ color: 'var(--gf-text-muted)', marginBottom: 18 }}>Please try again. You can also use the menu to open another page.</p>
    <RetryButton retry={retry} />
  </div>;
}
