import type { NextRequest } from 'next/server';
import { clientIp, rateLimit } from '@/lib/rate-limit';
import { BROWSER_PROBLEMS, reportProblem } from '@/lib/user-problem';

export const dynamic = 'force-dynamic';

/** Errors only the browser knows of (lib/report-browser-problem.ts). Open to
 *  people who aren't signed in, because sign-up can break too, so it takes little
 *  and answers the same whatever happens. */
export async function POST(req: NextRequest) {
  const done = () => new Response(null, { status: 204 });
  const host = req.headers.get('x-forwarded-host') ?? req.headers.get('host');
  const origin = req.headers.get('origin');
  if (!origin || !URL.canParse(origin) || new URL(origin).host !== host) return done();
  const raw = await req.text().catch(() => '');
  if (!raw || raw.length > 1_000) return done();

  let body: { what?: unknown; message?: unknown } | null;
  try { body = JSON.parse(raw); } catch { return done(); }
  const kind = typeof body?.what === 'string' && Object.hasOwn(BROWSER_PROBLEMS, body.what) ? BROWSER_PROBLEMS[body.what] : null;
  if (!kind || typeof body?.message !== 'string' || !body.message.trim()) return done();

  const ip = await clientIp();
  if (!(await rateLimit(`browser-problem:ip:${ip}`, 5, 600)) || !(await rateLimit('browser-problem:all', 60, 3600))) return done();
  // Anybody can send this, and the operators read it: no links to click.
  reportProblem(kind, body.message.slice(0, 300).replace(/\b(?:https?:\/\/|www\.)[^\s/]+/gi, '…'));
  return done();
}
