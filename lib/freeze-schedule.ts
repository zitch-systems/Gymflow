import 'server-only';
import type { createAdminClient } from '@/lib/supabase/admin';
import { memberAppUrl, sendGymEmail } from '@/lib/email/send';
import { emailTargets, gymNameOf } from '@/lib/email/targets';
import { freezeResumed, MEMBER_TEMPLATES } from '@/lib/email/templates/member';
import { firstName, fmtDate, watDateISO } from '@/lib/format';
import { inSlices } from '@/lib/notify';
import { redactOperationalText } from '@/lib/operational-core';
import { chunksOf, readBoundedPages } from '@/lib/paged-query';

type Admin = ReturnType<typeof createAdminClient>;

// How many people one step brings back and writes to, and when to stop starting
// new steps so that the last one still finishes inside the route's limit.
// Whoever is left over is first in line a quarter of an hour later.
const BATCH = 20;
const BUDGET_MS = 30_000;
const SCAN_MAX = 20_000;

export type FreezeRun = {
  started: number;
  ended: number;
  told: number;
  /** Freezes that should have started or ended and didn't. */
  failures: string[];
  /** What went wrong with telling people. They are back either way. */
  warnings: string[];
};

/**
 * Starts the freezes booked for today and ends the ones that are over, at both
 * ends of the dates the member was promised.
 *
 * One membership that can't be changed must not keep everybody else out, so a
 * failure is noted and the rest goes on.
 */
export async function runFreezeSchedule(admin: Admin): Promise<FreezeRun> {
  const run: FreezeRun = { started: 0, ended: 0, told: 0, failures: [], warnings: [] };
  const note = (list: string[], what: string, error?: unknown) => {
    const reason = error ? redactOperationalText((error as Error).message ?? error, 300) : '';
    list.push(reason ? `${what}: ${reason}` : what);
    console.error(`[freezes] ${what}`, reason);
  };

  const { data: started, error: startError } = await admin.rpc('start_due_member_freezes');
  if (startError) note(run.failures, 'starting booked freezes', startError);
  else run.started = started ?? 0;

  let due: { id: string; gym_id: string }[] = [];
  try {
    // pause_end is the day the member comes back, a Lagos calendar date.
    ({ rows: due } = await readBoundedPages<{ id: string; gym_id: string }>((from, to) => admin.from('member_subscriptions')
      .select('id, gym_id')
      .eq('status', 'paused').not('pause_end', 'is', null).lte('pause_end', watDateISO())
      .order('pause_end', { ascending: true }).order('id', { ascending: true }).range(from, to), SCAN_MAX));
  } catch (e) { note(run.failures, 'finding freezes that are over', e); }

  const deadline = Date.now() + BUDGET_MS;
  for (const batch of chunksOf(due, BATCH)) {
    if (Date.now() > deadline) { note(run.warnings, 'ran out of time; the rest come back on the next run'); break; }

    // resume_member_freeze() owns the calendar sums, the lock it shares with
    // payments, the days given back and the audit entry. Staff use the same one.
    const back: { gymId: string; memberId: string; daysCredited: number; newEndDate: string }[] = [];
    await inSlices(batch, 10, async (sub) => {
      const { data, error } = await admin.rpc('resume_member_freeze', { p_gym_id: sub.gym_id, p_subscription_id: sub.id });
      if (error) { note(run.failures, `ending the freeze on membership ${sub.id}`, error); return; }
      const result = data as unknown as {
        created: boolean; member_id: string; end_date: string; days_credited: number;
      } | null;
      if (!result?.created) return;
      run.ended++;
      back.push({ gymId: sub.gym_id, memberId: result.member_id, daysCredited: result.days_credited, newEndDate: result.end_date });
    });

    if (!back.length || !process.env.RESEND_API_KEY) continue;
    try {
      const { gymById, contactById } = await emailTargets(admin, back.map((b) => b.gymId), back.map((b) => b.memberId));
      const spec = MEMBER_TEMPLATES.freezeResumed;
      await inSlices(back, 10, async (b) => {
        const gym = gymById.get(b.gymId);
        const contact = contactById.get(b.memberId);
        if (!gym || !contact?.email) return;
        const res = await sendGymEmail({
          gym,
          to: { email: contact.email, fullName: contact.fullName, wantsEmail: contact.wantsEmail },
          template: spec.template,
          category: spec.category,
          ...freezeResumed({
            gymName: gymNameOf(gym),
            firstName: firstName(contact.fullName),
            daysCredited: b.daysCredited,
            newEndDate: fmtDate(b.newEndDate),
            classesUrl: memberAppUrl(gym, '/classes'),
          }),
          idempotencyKey: `freeze_resumed:${b.memberId}:${b.newEndDate}`,
        });
        if (res.ok) run.told++;
        else if (!res.skipped) note(run.warnings, '“your freeze has ended” emails were not sent');
      });
    } catch (e) { note(run.warnings, '“your freeze has ended” emails', e); }
  }
  return run;
}
