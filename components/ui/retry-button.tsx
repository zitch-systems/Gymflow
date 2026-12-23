'use client';

import { useTransition, type ReactNode } from 'react';

/** "Try again" for an error page.
 *
 *  Takes Next's `retry`, not `reset`: reset only draws the page again from the
 *  answer that failed, so the same error came straight back however often it was
 *  pressed. retry asks the server again, which takes a moment, so the button
 *  says so and can't be pressed twice. */
export function RetryButton({ retry, className = 'gf-btn gf-btn-primary', icon }: { retry: () => void; className?: string; icon?: ReactNode }) {
  const [pending, startTransition] = useTransition();
  return (
    <button type="button" className={className} disabled={pending} aria-busy={pending} onClick={() => startTransition(() => retry())}>
      {icon} {pending ? 'Loading…' : 'Try again'}
    </button>
  );
}
