import type { NextConfig } from 'next';

function supabaseImageHost(): string {
  try {
    const host = new URL(process.env.NEXT_PUBLIC_SUPABASE_URL ?? '').hostname;
    if (host) return host;
  } catch { /* unset or malformed — fall through */ }
  // No project configured at build time (local tooling): keep images working
  // rather than failing the build. Production always sets the URL.
  return '*.supabase.co';
}

const config: NextConfig = {
  reactStrictMode: true,
  // Statically-typed routes: every <Link href> / router target is checked
  // against the real route tree at build time. All linked routes now exist.
  typedRoutes: true,
  // Tree-shake lucide-react per-route so pages only ship the icons they use.
  // bodySizeLimit lifts the 1 MB default on Server Action payloads: equipment
  // photos and gym logos are validated up to 2 MB before upload, but the action
  // request itself was rejected at 1 MB ("Body exceeded 1 MB limit"), so a valid
  // 1–2 MB photo failed to save. 3 MB covers a 2 MB file plus multipart/form
  // overhead.
  experimental: {
    optimizePackageImports: ['lucide-react'],
    serverActions: { bodySizeLimit: '3mb' },
    // Upgrade reminders in `next dev`/`next build` flag only versions with a
    // published security advisory (this is also Next's default policy).
    agentUpgrade: 'security',
  },

  // Serve modern formats and allow optimizing the per-gym images hosted on
  // Supabase storage (gym logos / hero / equipment photos).
  images: {
    formats: ['image/avif', 'image/webp'],
    // Only this deployment's own Supabase project. `*.supabase.co` let the
    // optimizer fetch (and serve from our origin, on our bill) images from
    // any Supabase project in existence.
    remotePatterns: [{ protocol: 'https', hostname: supabaseImageHost() }],
  },

  // Baseline security headers applied to every response. The
  // Content-Security-Policy is not here: it carries a per-request nonce, so
  // proxy.ts sets it (lib/csp.ts).
  async headers() {
    return [
      {
        source: '/:path*',
        headers: [
          { key: 'X-Content-Type-Options', value: 'nosniff' },
          { key: 'X-Frame-Options', value: 'DENY' },
          { key: 'Referrer-Policy', value: 'strict-origin-when-cross-origin' },
          // Allow the camera for our own origin so the member QR check-in
          // scanner can request it (camera=() blocks getUserMedia outright,
          // before any permission prompt can appear). Mic stays disabled — unused.
          { key: 'Permissions-Policy', value: 'camera=(self), microphone=(), geolocation=(self)' },
          { key: 'Strict-Transport-Security', value: 'max-age=63072000; includeSubDomains; preload' },
        ],
      },
    ];
  },
};

export default config;
