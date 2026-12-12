// Normalizes a gym's website as typed in settings. Owners usually type a bare
// domain ("powerhouse.ng"), so a missing scheme becomes https://. Only http(s)
// URLs with a dotted host are accepted; anything else (javascript:, mailto:,
// "my gym", embedded sign-in details) returns null so the caller can reject it
// instead of storing it.
export function normalizeWebsite(input: string): string | null {
  const raw = input.trim();
  if (!raw || /\s/.test(raw)) return null;
  const hasScheme = /^[a-z][a-z0-9+.-]*:/i.test(raw);
  if (hasScheme && !/^https?:\/\//i.test(raw)) return null;
  let url: URL;
  try {
    url = new URL(hasScheme ? raw : `https://${raw.replace(/^\/+/, '')}`);
  } catch {
    return null;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
  if (!/^[^.]+(\.[^.]+)+$/.test(url.hostname) || url.username || url.password) return null;
  const bare = url.pathname === '/' && !url.search && !url.hash;
  return bare ? url.href.slice(0, -1) : url.href;
}
