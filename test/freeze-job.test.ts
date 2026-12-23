import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { EmailContent } from '@/lib/email/layout';
import { asSuperuser, withSession } from './db';
import { emailText } from './email-text';
import { fakeDb, type Row } from './fake-supabase';
import { pgSupabase } from './pg-supabase';
import { IDS, seed } from './seed';

// The job that runs every quarter of an hour, starts the freezes booked for today
// and ends the ones that are over. The database counts the days, in Lagos time,
// so what it does to a membership is tested on the real one.

const memory = fakeDb();
type Mail = EmailContent & { to: { email: string }; template: string };
const m = vi.hoisted(() => ({
  mail: vi.fn(async (_mail: unknown): Promise<{ ok: boolean; skipped?: string; error?: string }> => ({ ok: true })),
  report: vi.fn(async () => {}),
}));
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => memory.client }));
vi.mock('@/lib/email/send', () => ({ memberAppUrl: () => 'https://gym-a.example/classes', sendGymEmail: m.mail }));
vi.mock('@/lib/server-error', () => ({ captureServerEvent: m.report }));

import { GET } from '@/app/api/cron/freezes/route';
import { runFreezeSchedule } from '@/lib/freeze-schedule';
import { fmtDate, watDateISO } from '@/lib/format';

const mails = () => m.mail.mock.calls.map(([mail]) => mail as Mail);
const day = (offset: number) => watDateISO(new Date(Date.now() + offset * 86_400_000));

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv('CRON_SECRET', 'expected-secret');
  vi.stubEnv('RESEND_API_KEY', 'test-only');
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

describe('starting and ending freezes', () => {
  const today = `(now() at time zone 'Africa/Lagos')::date`;
  const midnight = (offset: number) => `((${today} + ${offset})::timestamp at time zone 'Africa/Lagos')`;
  const set = (columns: string, member: string = IDS.memberA) =>
    asSuperuser((c) => c.query(`update public.member_subscriptions set ${columns} where member_id = $1`, [member]));
  /** Dates as days from today, so that nobody has to count. */
  const membership = (member: string = IDS.memberA) => asSuperuser(async (c) => (await c.query(
    `select status, end_date - ${today} as ends, pause_start - ${today} as "from", pause_end - ${today} as back,
            (paused_at at time zone 'Africa/Lagos')::date - ${today} as paused, pause_reason as reason
       from public.member_subscriptions where member_id = $1`, [member])).rows[0]);
  const audited = () => asSuperuser(async (c) => (await c.query(
    `select action from public.audit_logs where record_id = (select id from public.member_subscriptions where member_id = $1) order by created_at`,
    [IDS.memberA])).rows.map((r) => r.action));
  const run = (fail?: Parameters<typeof pgSupabase>[1]) =>
    withSession({ role: 'service_role', commit: true }, (c) => runFreezeSchedule(pgSupabase(c, fail)));
  const mayEnter = (member: string = IDS.memberA, gym: string = IDS.gymA) => withSession({ role: 'authenticated', uid: member }, async (c) => {
    try {
      await c.query(`insert into public.check_ins (gym_id, member_id, status, check_in_method) values ($1, $2, 'active', 'self')`, [gym, member]);
      return true;
    } catch (e) {
      if ((e as { code?: string }).code !== '42501') throw e;
      return false;
    }
  });

  beforeEach(async () => {
    await seed();
    await asSuperuser((c) => c.query(`delete from public.audit_logs`));
    await set(`start_date = ${today} - 10, end_date = ${today} + 20`);
  });

  it('starts a booked freeze on its first day and not before', async () => {
    await set(`pause_start = ${today} + 1, pause_end = ${today} + 6, pause_reason = 'Travel'`);
    expect(await run()).toMatchObject({ started: 0, ended: 0, failures: [] });
    expect(await mayEnter()).toBe(true);

    await set(`pause_start = ${today}, pause_end = ${today} + 5`);
    expect(await run()).toMatchObject({ started: 1, ended: 0, failures: [] });
    expect(await membership()).toEqual({ status: 'paused', ends: 20, from: 0, back: 5, paused: 0, reason: 'Travel' });
    expect(await mayEnter()).toBe(false);
    expect(await audited()).toEqual(['membership_freeze_started']);
  });

  it('lets them in on the day they are back, with every frozen day returned', async () => {
    await set(`status = 'paused', pause_start = ${today} - 5, pause_end = ${today}, paused_at = ${midnight(-5)}`);
    expect(await mayEnter()).toBe(false);

    expect(await run()).toMatchObject({ started: 0, ended: 1, told: 1, failures: [], warnings: [] });
    expect(await membership()).toEqual({ status: 'active', ends: 25, from: null, back: null, paused: null, reason: null });
    expect(await mayEnter()).toBe(true);
    expect(mails()).toHaveLength(1);
    expect(mails()[0]).toMatchObject({ to: { email: 'memberA@example.com' }, template: 'member_freeze_resumed' });
    expect(emailText(mails()[0])).toContain(fmtDate(day(25)));

    expect(await run()).toMatchObject({ ended: 0, told: 0 });
  });

  // paused_at used to be the moment somebody pressed the button.
  it('gives back the days from the first one, however late it runs', async () => {
    await set(`pause_start = ${today} - 2, pause_end = ${today} + 3`);
    expect(await run()).toMatchObject({ started: 1 });
    expect(await membership()).toMatchObject({ status: 'paused', paused: -2 });
    const resumed = await withSession({ role: 'service_role' }, async (c) => (await c.query(
      `select public.resume_member_freeze($1, id) as r from public.member_subscriptions where member_id = $2`, [IDS.gymA, IDS.memberA])).rows[0].r);
    expect(resumed).toMatchObject({ created: true, days_credited: 2, end_date: day(22) });
  });

  it.each([
    ['its days have all gone by', `pause_start = ${today} - 5, pause_end = ${today}`, 20],
    ['the membership ended first', `end_date = ${today} - 1, pause_start = ${today}, pause_end = ${today} + 5`, -1],
  ])('drops a booked freeze when %s', async (_why, columns, ends) => {
    await set(columns);
    expect(await run()).toMatchObject({ started: 0, ended: 0, failures: [] });
    expect(await membership()).toEqual({ status: 'active', ends, from: null, back: null, paused: null, reason: null });
    expect(await audited()).toEqual([]);
  });

  it('leaves a request to staff while the membership runs, and closes it once it has ended', async () => {
    await set(`status = 'pause_requested', pause_start = ${today} - 3, pause_end = ${today} + 5, end_date = ${today}`);
    await run();
    expect(await membership()).toMatchObject({ status: 'pause_requested', from: -3, back: 5 });
    expect(await mayEnter()).toBe(true);

    await set(`end_date = ${today} - 1`);
    await run();
    expect(await membership()).toMatchObject({ status: 'active', ends: -1, from: null, back: null });
    expect(await mayEnter()).toBe(false);
  });

  it('brings everybody else back when one membership can’t be changed', async () => {
    for (const [member, back] of [[IDS.memberA, -1], [IDS.memberB, 0]] as const) {
      await set(`status = 'paused', start_date = ${today} - 10, end_date = ${today} + 20, pause_start = ${today} - 5, pause_end = ${today} + ${back}, paused_at = ${midnight(-5)}`, member);
    }
    let first = true;
    const outcome = await run({ fail: (on) => { if (on !== 'resume_member_freeze' || !first) return null; first = false; return 'canceling statement due to lock timeout'; } });
    expect(outcome.failures).toEqual([expect.stringMatching(/^ending the freeze on membership [\w-]{36}: canceling statement/)]);
    expect(await membership(IDS.memberA)).toMatchObject({ status: 'paused' });
    expect(await membership(IDS.memberB)).toMatchObject({ status: 'active' });
    expect(mails().map((mail) => mail.to.email)).toEqual(['memberB@example.com']);
  });

  it('brings a member of a switched-off gym back without writing in its name', async () => {
    await set(`status = 'paused', pause_start = ${today} - 5, pause_end = ${today}, paused_at = ${midnight(-5)}`);
    await asSuperuser((c) => c.query(`update public.gyms set status = 'suspended' where id = $1`, [IDS.gymA]));
    expect(await run()).toMatchObject({ ended: 1, told: 0, failures: [], warnings: [] });
    expect(m.mail).not.toHaveBeenCalled();
  });
});

describe('GET /api/cron/freezes', () => {
  const call = (secret = 'expected-secret') => GET(new Request('https://gymflow.example/api/cron/freezes', { headers: { authorization: `Bearer ${secret}` } }));
  const job = () => memory.tables.operational_job_state[0];
  const frozen = (id: string): Row => ({ id, gym_id: 'gym', member_id: id, status: 'paused', pause_end: '2026-12-20' });

  beforeEach(() => {
    memory.reset();
    memory.tables.gyms = [{ id: 'gym', name: 'Iron Temple', status: 'active' }];
    memory.tables.profiles = ['ada', 'ben'].map((id) => ({ id, email: `${id}@example.com`, full_name: id, notification_email: true }));
    memory.tables.member_subscriptions = [frozen('ada'), frozen('ben')];
    memory.functions.start_due_member_freezes = () => 3;
    memory.functions.resume_member_freeze = (args) => {
      Object.assign(memory.tables.member_subscriptions.find((s) => s.id === args.p_subscription_id)!, { status: 'active' });
      return { created: true, member_id: args.p_subscription_id, end_date: '2027-01-22', days_credited: 2 };
    };
  });

  it('does nothing for a caller without the secret', async () => {
    expect((await call('guess')).status).toBe(401);
    expect(memory.calls).toEqual([]);
  });

  it('says what it did', async () => {
    const response = await call();
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true, started: 3, ended: 2, told: 2 });
    expect(job()).toMatchObject({ job_name: 'membership_freezes', consecutive_failures: 0, last_error: null });
    expect(m.report).not.toHaveBeenCalled();
  });

  it('fails when a freeze didn’t end, names it, and still ends the others', async () => {
    memory.fail('resume_member_freeze', 'rpc', { message: 'this membership is locked', times: 1 });
    const response = await call();
    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({ ok: false, started: 3, ended: 1, told: 1, failed: 1 });
    expect(job()).toMatchObject({ consecutive_failures: 1, last_error: 'ending the freeze on membership ada: this membership is locked' });
  });

  it('fails when booked freezes can’t be started', async () => {
    memory.fail('start_due_member_freezes', 'rpc', { message: 'permission denied' });
    expect((await call()).status).toBe(500);
    expect(job()).toMatchObject({ last_error: 'starting booked freezes: permission denied' });
    expect(memory.tables.member_subscriptions.map((s) => s.status)).toEqual(['active', 'active']);
  });

  // They are back either way, so the job did its work; somebody should still know.
  it('reports emails that didn’t go out without failing', async () => {
    m.mail.mockResolvedValueOnce({ ok: false, error: 'rejected' }).mockResolvedValueOnce({ ok: false, skipped: 'opted out' });
    expect((await call()).status).toBe(200);
    expect(job()).toMatchObject({ consecutive_failures: 0 });
    expect(m.report).toHaveBeenCalledTimes(1);
    expect(m.report).toHaveBeenCalledWith('membership freezes finished with problems', {
      job: 'membership_freezes', count: 1, error: '“your freeze has ended” emails were not sent',
    });
  });
});
