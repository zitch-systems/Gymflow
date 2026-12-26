import { cronAuthorized } from '@/lib/cron-auth';
import { sendProblemAlerts } from '@/lib/problem-alerts';

export const dynamic = 'force-dynamic';
export const maxDuration = 60;

// Every ten minutes: emails GymFlow's operators about new crashes, failures and
// stopped jobs. See lib/problem-alerts.ts.
export async function GET(req: Request) {
  if (!cronAuthorized(req)) return new Response('Unauthorized', { status: 401 });
  const run = await sendProblemAlerts();
  return Response.json(run, { status: run.ok ? 200 : 500 });
}
