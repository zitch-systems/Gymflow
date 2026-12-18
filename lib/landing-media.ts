// Media an owner sets in Settings → Gym profile, checked again before the
// public landing page renders it. The save actions already validate both
// lists, but the values round-trip through the database and could have been
// written another way; the page must only ever hand next/image a URL from our
// own storage bucket and Instagram's embed a real post permalink.

const MAX_GALLERY = 12;
const MAX_INSTAGRAM = 6;

const INSTAGRAM_POST = /^https:\/\/(www\.)?instagram\.com\/(p|reel|reels|tv)\/[A-Za-z0-9_-]+\/?$/i;

/** Gallery photos that live in this project's public gym-assets bucket under
 *  this gym's own folder. Anything else is dropped rather than rendered. */
export function publicGalleryUrls(urls: unknown, supabaseUrl: string | undefined, gymId: string): string[] {
  if (!Array.isArray(urls) || !supabaseUrl) return [];
  let origin: string;
  try { origin = new URL(supabaseUrl).origin; } catch { return []; }
  const prefix = `${origin}/storage/v1/object/public/gym-assets/${gymId}/`;
  const out: string[] = [];
  for (const u of urls) {
    if (typeof u !== 'string' || !u.startsWith(prefix)) continue;
    try {
      const parsed = new URL(u);
      // No "..", no query or fragment tricks: the path must stay inside the folder.
      if (parsed.origin !== origin || parsed.search || parsed.hash) continue;
      if (!parsed.pathname.startsWith(new URL(prefix).pathname) || parsed.pathname.includes('/../')) continue;
    } catch { continue; }
    if (!out.includes(u)) out.push(u);
    if (out.length >= MAX_GALLERY) break;
  }
  return out;
}

/** Public Instagram post/reel permalinks, normalised to https with the
 *  tracking query string removed (Instagram's "Copy link" adds ?igsh=…). */
export function publicInstagramPosts(urls: unknown): string[] {
  if (!Array.isArray(urls)) return [];
  const out: string[] = [];
  for (const raw of urls) {
    if (typeof raw !== 'string') continue;
    let u: URL;
    try { u = new URL(raw.trim()); } catch { continue; }
    if (u.protocol !== 'https:' && u.protocol !== 'http:') continue;
    if (u.username || u.password || u.port) continue;
    u.protocol = 'https:';
    u.search = '';
    u.hash = '';
    const clean = u.toString();
    if (!INSTAGRAM_POST.test(clean)) continue;
    if (!out.includes(clean)) out.push(clean);
    if (out.length >= MAX_INSTAGRAM) break;
  }
  return out;
}
