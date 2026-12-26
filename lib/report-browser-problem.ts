'use client';

import { useEffect } from 'react';

// Tells the server about an error only the browser knows of. An error with a
// digest came from the server, which has already written it down.

const told = new Set<string>();
/** No signal, or a page from before an update: nothing for us to fix. */
const CONNECTION = /failed to fetch|load failed|networkerror|network error|chunk/i;

export function reportBrowserProblem(what: 'page' | 'action', error: unknown): void {
  if (typeof window === 'undefined' || navigator.onLine === false) return;
  const { name, message, digest } = (error ?? {}) as { name?: string; message?: string; digest?: string };
  const text = [name, message].filter(Boolean).join(': ').slice(0, 300);
  if (digest || !text || CONNECTION.test(text) || told.has(text)) return;
  told.add(text);
  void fetch('/api/problem', {
    method: 'POST', keepalive: true, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ what, message: text }),
  }).catch(() => {});
}

/** For error pages. */
export function useReportedError(error: unknown): void {
  useEffect(() => { reportBrowserProblem('page', error); }, [error]);
}
