import { cronAuthorized } from '@/lib/cron-auth';
import { createAdminClient } from '@/lib/supabase/admin';
import { markJobFailed, markJobStarted, markJobSucceeded } from '@/lib/operational-jobs';

export const dynamic = 'force-dynamic';
export const maxDuration = 60;

const JOB = 'free_trials';

// Every quarter of an hour, so the Growth features stop when the trial does and
// not up to a day later. The database picks the gyms and changes them in one
// step: one that pays at that moment gets the plan it paid for.
export async function GET(req: Request) {
  if (!cronAuthorized(req)) return new Response('Unauthorized', { status: 401 });

  let admin: ReturnType<typeof createAdminClient>;
  try { admin = createAdminClient(); }
  catch { return Response.json({ ok: false, error: 'service role unavailable' }, { status: 503 }); }

  try {
    await markJobStarted(admin, JOB);
    const { data: changed, error } = await admin.rpc('sync_trial_plans');
    if (error) throw new Error(`keeping plans in step with trials: ${error.message}`);
    await markJobSucceeded(admin, JOB);
    return Response.json({ ok: true, changed });
  } catch (e) {
    await markJobFailed(admin, JOB, e).catch(() => undefined);
    return Response.json({ ok: false, error: 'free trial job failed' }, { status: 500 });
  }
}
