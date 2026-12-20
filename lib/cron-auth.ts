import { createHash, timingSafeEqual } from 'crypto';

function safeEqual(a: string, b: string): boolean {
  const ha = createHash('sha256').update(a).digest();
  const hb = createHash('sha256').update(b).digest();
  return timingSafeEqual(ha, hb);
}

// Vercel Cron sends CRON_SECRET as a Bearer token. Secrets in query strings
// leak into access and proxy logs, so there is deliberately no ?secret= form.
export function cronAuthorized(req: Request): boolean {
  const secret = process.env.CRON_SECRET;
  if (!secret) return false;
  const auth = req.headers.get('authorization');
  return auth != null && safeEqual(auth, `Bearer ${secret}`);
}
