'use client';

import { useMemo, useState, type ComponentProps } from 'react';
import { createPortal } from 'react-dom';
import { callAction } from '@/lib/use-server-action';

/** A form for an action that answers by moving on (sign out, switch gym), and
 *  so has no state to show an error in. If it can't be reached, or answers with
 *  an `error`, the page stays and a message appears over it, instead of the
 *  full-page error.
 *
 *  `ifUnanswered` adds what that means here, e.g. "You may still be signed in." */
export function ActionForm({ action, ifUnanswered, children, ...props }: Omit<ComponentProps<'form'>, 'action'> & {
  action: (formData: FormData) => Promise<unknown>;
  ifUnanswered?: string;
}) {
  const [error, setError] = useState<string | null>(null);
  const run = useMemo(() => {
    // As in useServerAction: the server render needs the action itself.
    const send = action as (formData: FormData) => Promise<void>;
    if (typeof window === 'undefined') return send;
    return async (formData: FormData) => {
      setError(null);
      const res = await callAction(() => send(formData));
      if (res) setError(res.error);
    };
  }, [action]);
  return (
    <form {...props} action={run}>
      {children}
      {/* On the body: a sidebar that slides in would otherwise trap it. */}
      {error && createPortal(
        <p role="alert" className="toast show wraps">{error}{ifUnanswered ? ` ${ifUnanswered}` : ''}</p>,
        document.body,
      )}
    </form>
  );
}
