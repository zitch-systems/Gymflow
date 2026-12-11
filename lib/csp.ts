// The Content-Security-Policy, built per request by proxy.ts.
//
// Scripts are locked to a per-request nonce plus 'strict-dynamic': Next.js
// reads the nonce out of the request's CSP header and stamps it on its own
// bootstrap, chunks and inline flight data, and anything those trusted scripts
// load (next/script, a tracker snippet's createElement('script')) inherits the
// trust. An injected <script> or inline handler has no nonce and never runs.
// No 'unsafe-inline' and, outside `next dev`, no 'unsafe-eval' for scripts.
//
// The host list after the nonce is the fallback for CSP2-only browsers; any
// browser that understands 'strict-dynamic' ignores it. It names the
// third parties a gym's public landing can load (components/marketing/
// landing-trackers.tsx, instagram-embeds.tsx).
//
// Styles are split the way CSP Level 3 allows:
//   - <style> elements and stylesheets (style-src, which style-src-elem falls
//     back to): 'self' plus the same per-request nonce. Next.js stamps the
//     nonce it reads from the request's CSP on any inline CSS it emits; an
//     injected <style> has none and is ignored, which closes CSS-injection
//     tricks (attribute-selector exfiltration, UI redressing) along with it.
//   - style="…" attributes (style-src-attr): 'unsafe-inline'. React renders
//     style={{…}} props as attributes in server HTML and the UI uses them in
//     well over a hundred components; a nonce cannot cover an attribute. An
//     attribute can only restyle the element it sits on, which is far
//     narrower than a whole injected stylesheet.
//
// One exception: a gym's public landing page (/g/<slug>, or the tenant's
// subdomain root) may run Crisp or Tawk.to live chat, and both inject their
// own <style> elements, which cannot carry our nonce. That page keeps
// 'unsafe-inline' for style elements — and therefore no style nonce, because
// a nonce makes browsers ignore 'unsafe-inline'. Scripts stay nonce-locked
// there like everywhere else. proxy.ts decides which page is which.
//
// Payments never load Paystack's inline script: checkout is a top-level
// redirect to Paystack's hosted page, which CSP does not govern.
//
// Every HTML page must be rendered per request for the nonce to reach it —
// app/layout.tsx reads it with headers(), which does that. A prerendered page
// would carry scripts without the nonce and be blocked.

import { gymSlugFromHost } from '@/lib/tenant';

export const NONCE_HEADER = 'x-nonce';

/** A gym's public landing: /g/<slug> on any host, or a gym subdomain's root. */
export function isGymLandingPage(pathname: string, host: string | null): boolean {
  if (pathname.startsWith('/g/')) return true;
  return pathname === '/' && gymSlugFromHost(host) !== null;
}

/** 128 random bits, base64. Fresh for every request; never reuse one. */
export function createNonce(): string {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

/** https://<key>@<host>/<project> → Sentry's CSP report endpoint, or null. */
export function sentryReportUri(dsn: string | undefined): string | null {
  if (!dsn) return null;
  try {
    const u = new URL(dsn);
    const project = u.pathname.replace(/^\//, '');
    if (!u.username || !project) return null;
    return `${u.protocol}//${u.host}/api/${project}/security/?sentry_key=${u.username}`;
  } catch {
    return null; // malformed DSN — no reporting rather than a broken header
  }
}

/** This deployment's Supabase origin, or the platform wildcard when unset. */
function supabaseOrigin(url: string | undefined): string {
  try {
    if (url) return new URL(url).origin;
  } catch { /* fall through */ }
  return 'https://*.supabase.co';
}

export function contentSecurityPolicy(opts: {
  nonce: string;
  dev?: boolean;
  supabaseUrl?: string;
  reportUri?: string | null;
  /** Only for a gym's public landing page, whose chat widgets inject <style>. */
  inlineStyleElements?: boolean;
}): string {
  const supabase = supabaseOrigin(opts.supabaseUrl);
  const supabaseWs = supabase.replace(/^https:/, 'wss:');
  const directives = [
    "default-src 'self'",
    [
      "script-src 'self'", `'nonce-${opts.nonce}'`, "'strict-dynamic'",
      // React's dev build reconstructs server stacks with eval; prod never does.
      ...(opts.dev ? ["'unsafe-eval'"] : []),
      'https://www.googletagmanager.com https://www.google-analytics.com https://connect.facebook.net',
      'https://client.crisp.chat https://embed.tawk.to https://*.tawk.to https://www.instagram.com',
    ].join(' '),
    [
      "style-src 'self'",
      opts.inlineStyleElements ? "'unsafe-inline'" : `'nonce-${opts.nonce}'`,
      'https://client.crisp.chat https://*.tawk.to',
    ].join(' '),
    "style-src-attr 'unsafe-inline'",
    "img-src 'self' data: blob: https:",
    "font-src 'self' data: https://client.crisp.chat https://*.tawk.to",
    `connect-src 'self' ${supabase} ${supabaseWs} https://www.google-analytics.com https://*.google-analytics.com https://*.facebook.com https://client.crisp.chat wss://client.relay.crisp.chat https://*.tawk.to wss://*.tawk.to`,
    "frame-src 'self' https://*.tawk.to https://www.instagram.com",
    // Explicit, because 'strict-dynamic' would otherwise block /sw.js.
    "worker-src 'self'",
    "manifest-src 'self'",
    "object-src 'none'",
    "frame-ancestors 'none'",
    "base-uri 'self'",
    "form-action 'self'",
  ];
  if (opts.reportUri) directives.push(`report-uri ${opts.reportUri}`);
  return directives.join('; ');
}

/**
 * The policy for a self-contained HTML page a route handler writes by hand
 * (e.g. /api/app/pay/callback). Nothing is allowed by default; its one inline
 * <script> and one inline <style> run only because they carry `nonce`. The
 * page loads nothing else, submits no forms and may not be framed.
 */
export function standalonePagePolicy(nonce: string): string {
  return [
    "default-src 'none'",
    `script-src 'nonce-${nonce}'`,
    `style-src 'nonce-${nonce}'`,
    "base-uri 'none'",
    "form-action 'none'",
    "frame-ancestors 'none'",
  ].join('; ');
}
