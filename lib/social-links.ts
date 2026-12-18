// Turning what a gym typed into its Settings "Social media" fields into links
// that are safe to put on its public page.
//
// Owners type a handle ("@ironrepublic"), a bare name, or paste a full link.
// Every value becomes an https URL on that platform's own domain, or is
// dropped: a stored value can never become a javascript: link or send a
// visitor to some other site under a platform's name.

export type SocialPlatform = 'instagram' | 'facebook' | 'x' | 'tiktok' | 'youtube';

type Rule = {
  label: string;
  /** Domains a pasted link may use (subdomains included). */
  hosts: readonly string[];
  /** A bare handle, after any leading @ is removed. */
  handle: RegExp;
  /** The profile URL for a handle. */
  profile: (handle: string) => string;
};

const RULES: Record<SocialPlatform, Rule> = {
  instagram: {
    label: 'Instagram',
    hosts: ['instagram.com'],
    handle: /^[A-Za-z0-9._]{1,30}$/,
    profile: (h) => `https://www.instagram.com/${h}/`,
  },
  facebook: {
    label: 'Facebook',
    hosts: ['facebook.com', 'fb.com'],
    handle: /^[A-Za-z0-9.]{3,50}$/,
    profile: (h) => `https://www.facebook.com/${h}`,
  },
  x: {
    label: 'X',
    hosts: ['x.com', 'twitter.com'],
    handle: /^[A-Za-z0-9_]{1,15}$/,
    profile: (h) => `https://x.com/${h}`,
  },
  tiktok: {
    label: 'TikTok',
    hosts: ['tiktok.com'],
    handle: /^[A-Za-z0-9._]{2,24}$/,
    profile: (h) => `https://www.tiktok.com/@${h}`,
  },
  youtube: {
    label: 'YouTube',
    hosts: ['youtube.com', 'youtu.be'],
    handle: /^[A-Za-z0-9._-]{3,30}$/,
    profile: (h) => `https://www.youtube.com/@${h}`,
  },
};

export const SOCIAL_PLATFORMS = Object.keys(RULES) as SocialPlatform[];

function onHost(hostname: string, hosts: readonly string[]): boolean {
  const h = hostname.toLowerCase();
  return hosts.some((d) => h === d || h.endsWith(`.${d}`));
}

/** The public link for one platform's stored value, or null if it isn't one. */
export function socialHref(platform: SocialPlatform, raw: string | null | undefined): string | null {
  const rule = RULES[platform];
  const value = (raw ?? '').trim();
  if (!rule || !value || value.length > 200) return null;

  const handle = value.replace(/^@/, '');
  if (rule.handle.test(handle)) return rule.profile(handle);

  // A pasted link, with or without its scheme ("instagram.com/ironrepublic").
  const candidate = /^[a-z][a-z0-9+.-]*:/i.test(value) ? value : `https://${value}`;
  let url: URL;
  try {
    url = new URL(candidate);
  } catch {
    return null;
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
  if (url.username || url.password) return null;
  if (!onHost(url.hostname, rule.hosts)) return null;
  if (url.pathname === '/' || url.pathname === '') return null; // the platform's home page, not the gym
  url.protocol = 'https:';
  url.hash = '';
  return url.toString();
}

export type SocialLink = { platform: SocialPlatform; label: string; href: string };

/** Every usable social link a gym has entered, in a fixed display order. */
export function publicSocialLinks(links: Record<string, string> | null | undefined): SocialLink[] {
  if (!links || typeof links !== 'object') return [];
  const out: SocialLink[] = [];
  for (const platform of SOCIAL_PLATFORMS) {
    const href = socialHref(platform, links[platform]);
    if (href) out.push({ platform, label: RULES[platform].label, href });
  }
  return out;
}
