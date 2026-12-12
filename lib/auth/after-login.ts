import { cookies } from 'next/headers';
import { isInviteTokenShape } from '@/lib/staff-invites';

// Where to go after signing in, when the sign-in started somewhere other than
// the login page. Only a staff-invite link qualifies: everything else routes by
// role through /launch, and a general `next=` would be an open redirect and a
// way around that routing. The value is a path on this site, never a URL.
export function afterLoginPath(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const m = /^\/staff-invite\/([^/?#]+)$/.exec(raw);
  return m && isInviteTokenShape(m[1]) ? raw : null;
}

// The two-factor path signs in on a later request (/verify), so the target
// rides along in a short-lived, httpOnly cookie and is checked again on use.
const COOKIE = 'gf_after_login';

export async function rememberAfterLogin(path: string | null): Promise<void> {
  const jar = await cookies();
  if (!path) {
    jar.delete(COOKIE);
    return;
  }
  jar.set(COOKIE, path, { httpOnly: true, secure: process.env.NODE_ENV === 'production', sameSite: 'lax', path: '/', maxAge: 15 * 60 });
}

export async function takeAfterLogin(): Promise<string | null> {
  const jar = await cookies();
  const raw = jar.get(COOKIE)?.value;
  if (raw === undefined) return null;
  jar.delete(COOKIE);
  return afterLoginPath(raw);
}
