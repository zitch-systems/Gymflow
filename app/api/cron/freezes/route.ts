import { cronAuthorized } from '@/lib/cron-auth';
import { createAdminClient } from '@/lib/supabase/admin';
import { runFreezeSchedule } from '@/lib/freeze-schedule';
import { markJobFailed, markJobStarted, markJobSucceeded } from '@/lib/operational-jobs';
import { captureServerEvent } from '@/lib/server-error';

export const dynamic = 'force-dynamic';
export const maxDuration = 60;

const JOB = 'membership_freezes';

// Every quarter of an hour, so a freeze starts and ends on its own day. The
// daily job used to end them at 09:00, hours after the early members had been
// turned away at the door.
export async function GET(req: Request) {
  if (!cronAuthorized(req)) return new Response('Unauthorized', { status: 401 });

  let admin: ReturnType<typeof createAdminClient>;
  try { admin = createAdminClient(); }
  catch { return Response.json({ ok: false, error: 'service role unavailable' }, { status: 503 }); }

  try {
    await markJobStarted(admin, JOB);
    const { failures, warnings, ...done } = await runFreezeSchedule(admin);
    if (warnings.length) {
      await captureServerEvent('membership freezes finished with problems', {
        job: JOB, count: warnings.length, error: [...new Set(warnings)].join('; '),
      });
    }
    if (failures.length) {
      await markJobFailed(admin, JOB, [...new Set(failures)].join('; '));
      return Response.json({ ok: false, ...done, failed: failures.length }, { status: 500 });
    }
    await markJobSucceeded(admin, JOB);
    return Response.json({ ok: true, ...done });
  } catch (e) {
    await markJobFailed(admin, JOB, e).catch(() => undefined);
    return Response.json({ ok: false, error: 'membership freeze job failed' }, { status: 500 });
  }
}
