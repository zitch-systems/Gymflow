'use client';

import { useLayoutEffect } from 'react';

// THEME_INIT (app/layout.tsx) sets <html data-theme> before first paint, but
// only on the server-rendered document. When React has to render the document
// on the client instead of hydrating it — notFound() on a public page with no
// Suspense boundary above it, e.g. /g/<unknown-gym> — it rebuilds <html> from
// the layout's props and the visitor's theme falls back to the dark default.
// Re-apply the stored choice (same rule as THEME_INIT) before that commit
// paints. On a normal hydration the attribute already matches: a no-op.
export function ThemeSync() {
  useLayoutEffect(() => {
    try {
      let t = localStorage.getItem('gf-theme');
      if (!t) t = window.matchMedia?.('(prefers-color-scheme: light)').matches ? 'light' : 'dark';
      const root = document.documentElement;
      if (root.getAttribute('data-theme') !== t) root.setAttribute('data-theme', t);
    } catch { /* storage blocked: keep whatever is set */ }
  }, []);
  return null;
}
