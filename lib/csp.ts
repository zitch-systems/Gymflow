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
// Styles keep 'unsafe-inline' on purpose: the UI sets style={{…}} attributes
// throughout, and a nonce cannot cover an attribute. Putting a nonce in
// style-src would also make browsers ignore 'unsafe-inline'. Inline style is
// not a script-execution vector, which is what this policy exists to close.
//
// Payments never load Paystack's inline script: checkout is a top-level
// redirect to Paystack's hosted page, which CSP does not govern.
//
// Every HTML page must be rendered per request for the nonce to reach it —
// app/layout.tsx reads it with headers(), which does that. A prerendered page
// would carry scripts without the nonce and be blocked.

export const NONCE_HEADER = 'x-nonce';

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
    "style-src 'self' 'unsafe-inline' https://client.crisp.chat https://*.tawk.to",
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
