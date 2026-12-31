// The canonical public origin of the app (scheme + host, no trailing slash).
//
// Every top-level module-eval caller — root layout metadata, robots, sitemap,
// pricing structured data — needs a value it can hand to `new URL()` without
// crashing the build. `process.env.NEXT_PUBLIC_SITE_URL ?? 'https://gymflow.ng'`
// only catches `undefined`, not empty strings or schemeless values, and a bad
// value fails page-data collection with `TypeError: Invalid URL` — silent in
// dev, fatal in `next build`. Parse-and-fallback is the only safe form.

const FALLBACK = 'https://www.gymflow.ng';

function safeParse(raw: string | undefined): string {
  const v = raw?.trim();
  if (!v) return FALLBACK;
  try {
    const url = new URL(v);
    // Vercel redirects the apex to www. Keep canonical URLs and sitemap entries
    // on the final destination even when the legacy env var uses the apex.
    if (url.hostname === 'gymflow.ng') url.hostname = 'www.gymflow.ng';
    return url.toString().replace(/\/$/, '');
  } catch {
    return FALLBACK;
  }
}

export const SITE_URL = safeParse(process.env.NEXT_PUBLIC_SITE_URL);
