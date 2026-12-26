import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fakeDb } from './fake-supabase';

// GymFlow's operators get one email about what is new, and the same problem
// again only when it is still happening six hours later.

const db = fakeDb();
const mails = vi.hoisted(() => ({ sent: [] as Record<string, unknown>[], answer: { ok: true } as { ok: boolean; error?: string } }));
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => db.client }));
vi.mock('@/lib/email/send', () => ({
  platformAppUrl: (path: string) => `https://gymflow.example${path}`,
  sendPlatformEmail: async (mail: Record<string, unknown>) => { mails.sent.push(mail); return mails.answer; },
}));

import { GET } from '@/app/api/cron/alerts/route';
import { platformBrand } from '@/lib/email/brand';
import { renderEmail, type Block } from '@/lib/email/layout';
import { OPERATIONAL_JOB_SCHEDULES } from '@/lib/operations-status';
import { ACCOUNT_PROBLEM, ACCOUNT_UNAVAILABLE } from '@/lib/auth/unreachable';
import { checkAlertsStillRun, sendProblemAlerts } from '@/lib/problem-alerts';
import { AUTOMATIC_PAYMENT } from '@/lib/user-problem';

const NOW = Date.parse('2026-12-26T12:00:00Z');
const GYM = 'aaaaaaaa-0000-4000-8000-000000000001';
const MINUTE = 60_000, HOUR = 60 * MINUTE;
const ago = (ms: number, now = NOW) => new Date(now - ms).toISOString();
const text = (n = 0) => renderEmail({
  brand: platformBrand(), title: String(mails.sent[n].subject), blocks: mails.sent[n].blocks as Block[], preferencesUrl: null,
}).text;
const job = (name: string) => db.tables.operational_job_state.find((j) => j.job_name === name)!;
const healthy = (now = NOW) => {
  for (const j of db.tables.operational_job_state) Object.assign(j, { last_succeeded_at: ago(MINUTE, now), last_error: null, consecutive_failures: 0 });
};
const incident = (over = {}) => ({
  dedupe_key: 'k1', kind: 'a refund could not be recorded', error: 'timeout', reference: 'REF1', attempts: 1,
  last_seen_at: ago(MINUTE), resolved_at: null, context: { gymId: GYM }, ...over,
});
const crash = (message: string, page = '/dashboard') => ({ page, message, severity: 'fatal', created_at: ago(MINUTE) });

beforeEach(() => {
  vi.useFakeTimers({ now: NOW, toFake: ['Date'] });
  db.reset();
  mails.sent.length = 0;
  mails.answer = { ok: true };
  vi.stubEnv('OPS_ALERT_EMAILS', 'operator@example.com');
  vi.stubEnv('PLATFORM_ALERT_EMAILS', 'support@example.com');
  vi.stubEnv('CRON_SECRET', 'expected-secret');
  vi.spyOn(console, 'error').mockImplementation(() => {});
  db.tables.operational_job_state = Object.keys(OPERATIONAL_JOB_SCHEDULES).map((job_name) => ({ job_name, cursor: {} }));
  db.tables.gyms = [{ id: GYM, name: 'Iron Hall' }];
  healthy();
});

afterEach(() => { vi.useRealTimers(); vi.unstubAllEnvs(); vi.unstubAllGlobals(); });

describe('what is mailed', () => {
  it('stays quiet when nothing is wrong', async () => {
    expect(await sendProblemAlerts()).toEqual({ ok: true, found: 0, mailed: 0 });
    expect(mails.sent).toEqual([]);
  });

  it('puts everything new in one email', async () => {
    db.tables.operational_incidents = [incident(), incident({ dedupe_key: 'k2', resolved_at: ago(0) })];
    db.tables.client_errors = [crash('GET no gym 11111111-2222-3333-4444-555555555555'), crash('GET no gym 99999999-2222-3333-4444-555555555555')];
    db.tables.payment_webhook_jobs = [
      { status: 'retry', next_attempt_at: ago(HOUR) }, { status: 'retry', next_attempt_at: ago(MINUTE) }, { status: 'completed', next_attempt_at: ago(HOUR) },
    ];
    Object.assign(job('gym_backups'), { last_succeeded_at: ago(2 * HOUR) });

    expect(await sendProblemAlerts()).toMatchObject({ ok: true, mailed: 4 });
    expect(mails.sent).toHaveLength(1);
    expect(mails.sent[0]).toMatchObject({ to: ['operator@example.com'], subject: 'GymFlow: 4 problems to look at' });
    const body = text();
    expect(body).toContain('A refund could not be recorded · Iron Hall');
    expect(body).toContain('REF1, once');
    expect(body).toContain('A page crashed for a member');
    expect(body).toContain('2 times in 24 hours');
    expect(body).toContain('1 payment event is waiting too long');
    expect(body).toContain('Scheduled job “gym backups”: overdue');
  });

  it('names the gym and the person, and puts money first', async () => {
    db.tables.gyms = [{ id: GYM, name: 'Iron Hall' }];
    db.tables.operational_incidents = [
      incident({ dedupe_key: 'b', kind: 'a page broke in the browser', context: { trigger: 'person' } }),
      incident({ dedupe_key: 'p', kind: 'an action failed', reference: GYM, context: { gymId: GYM, who: 'gym staff', page: '/admin/members', trigger: 'person' } }),
    ];
    db.tables.client_errors = [{ ...crash('GET boom', '/(member)/dashboard/page'), gym_id: GYM }];
    vi.stubEnv('PAYSTACK_SECRET_KEY', 'sk_test_x');
    vi.stubGlobal('fetch', async (url: string) => {
      expect(url).toContain('status=failed');
      return Response.json({ status: true, data: [
        { reference: 'GYM-1', status: 'failed', amount: 1500000, created_at: ago(HOUR), gateway_response: 'Insufficient funds', metadata: { gym_id: GYM } },
        { reference: 'GYM-2', status: 'failed', amount: 2000000, created_at: ago(HOUR), metadata: { gym_id: GYM, kind: 'platform_subscription' } },
      ] });
    });
    await sendProblemAlerts();
    const body = text();
    const places = ['A member’s payment was declined · Iron Hall', 'Insufficient funds', 'A gym’s payment for GymFlow was declined · Iron Hall',
      'A page crashed for a member · Iron Hall', 'An action failed · Iron Hall', 'Gym staff, on /admin/members. ', 'A page broke in the browser'].map((s) => body.indexOf(s));
    expect(places).not.toContain(-1);
    expect(places).toEqual([...places].sort((a, b) => a - b));

    vi.setSystemTime(NOW + 7 * HOUR);
    healthy(NOW + 7 * HOUR);
    await sendProblemAlerts(); // a declined payment is mailed once
    expect(mails.sent).toHaveLength(1);
  });

  describe('a charge Paystack made by itself', () => {
    const charge = (over = {}) => ({ reference: 'auto1', status: 'failed', amount: 1500000, created_at: ago(HOUR), plan: 'PLN_1', ...over });
    const list = (...data: object[]) => {
      vi.stubEnv('PAYSTACK_SECRET_KEY', 'sk_test_x');
      vi.stubGlobal('fetch', async () => Response.json({ status: true, data }));
    };
    const told = (kind = AUTOMATIC_PAYMENT.member) => incident({ kind, reference: 'SUB_1' });

    it('is one line once Paystack’s event has named the gym', async () => {
      db.tables.operational_incidents = [told()];
      list(charge(), charge({ reference: 'auto2', metadata: { gym_id: GYM } }));
      expect(await sendProblemAlerts()).toMatchObject({ mailed: 1 });
      expect(text()).toContain('A member’s automatic payment failed · Iron Hall');
    });

    it('is still mailed when that event never came, without guessing whose it was', async () => {
      list(charge(), charge({ reference: 'other', plan: {} }));
      expect(await sendProblemAlerts()).toMatchObject({ mailed: 2 });
      expect(text()).toContain('An automatic payment was declined');
      expect(text()).toContain('A payment was declined');
      expect(text()).not.toContain('member');
    });

    it('doesn’t hide a member whose own checkout was declined', async () => {
      db.tables.operational_incidents = [told()];
      list(charge({ reference: 'GYM-1', metadata: { gym_id: GYM } }));
      expect(await sendProblemAlerts()).toMatchObject({ mailed: 2 });
    });
  });

  it('gives an account that wouldn’t load one line, with the cause', async () => {
    const crashed = crash(`GET ${ACCOUNT_UNAVAILABLE}`);
    db.tables.client_errors = [crashed];
    db.tables.operational_incidents = [incident({ kind: ACCOUNT_PROBLEM, error: 'fetch failed' })];
    expect(await sendProblemAlerts()).toMatchObject({ mailed: 1 });
    expect(text()).toContain('fetch failed');

    db.tables.operational_incidents = [];
    vi.setSystemTime(NOW + MINUTE);
    expect(await sendProblemAlerts()).toMatchObject({ mailed: 1 }); // the cause wasn't written down: the crash is all there is
  });

  it('closes one person’s trouble after a quiet week, and never a payment', async () => {
    const old = { last_seen_at: ago(8 * 24 * HOUR), resolved_at: null };
    db.tables.operational_incidents = [incident({ ...old, dedupe_key: 'a', context: { trigger: 'person' } }), incident({ ...old, dedupe_key: 'b' })];
    await sendProblemAlerts();
    expect(db.tables.operational_incidents.map((i) => Boolean(i.resolved_at))).toEqual([true, false]);
  });

  it('counts what doesn’t fit', async () => {
    db.tables.operational_incidents = Array.from({ length: 20 }, (_, i) => incident({ dedupe_key: `k${i}` }));
    await sendProblemAlerts();
    expect(text()).toContain('And 5 more.');
  });

  it('gives a frequent job a second chance, and the daily one none', async () => {
    Object.assign(job('gym_backups'), { consecutive_failures: 1 });
    await sendProblemAlerts();
    expect(mails.sent).toEqual([]);
    Object.assign(job('gym_backups'), { consecutive_failures: 2 });
    Object.assign(job('notifications'), { consecutive_failures: 1, last_error: 'renewal reminders: timeout' });
    await sendProblemAlerts();
    expect(text()).toContain('gym backups”: 2 failed');
    expect(text()).toContain('renewal reminders: timeout');
  });

  it('goes to the support list when there is no list of its own', async () => {
    vi.stubEnv('OPS_ALERT_EMAILS', '');
    db.tables.operational_incidents = [incident()];
    await sendProblemAlerts();
    expect(mails.sent[0].to).toEqual(['support@example.com']);
  });

  it('is off, and says so, when no address is set', async () => {
    vi.stubEnv('OPS_ALERT_EMAILS', '');
    vi.stubEnv('PLATFORM_ALERT_EMAILS', '');
    db.tables.operational_incidents = [incident()];
    expect(await sendProblemAlerts()).toMatchObject({ ok: true, found: 1, mailed: 0, note: 'nobody is set to receive alerts' });
    expect(mails.sent).toEqual([]);
  });
});

describe('repeats', () => {
  const later = async (ms: number, seen: number) => {
    const now = NOW + ms;
    vi.setSystemTime(now);
    healthy(now);
    db.tables.operational_incidents = [incident({ last_seen_at: new Date(NOW + seen).toISOString() })];
    await sendProblemAlerts();
  };

  it('says it again only when it is still happening six hours later', async () => {
    db.tables.operational_incidents = [incident()];
    await sendProblemAlerts();
    await later(HOUR, 50 * MINUTE);
    expect(mails.sent).toHaveLength(1);
    await later(7 * HOUR, -MINUTE); // open, but it hasn't happened since
    expect(mails.sent).toHaveLength(1);
    await later(7 * HOUR, 6 * HOUR);
    expect(mails.sent).toHaveLength(2);
  });

  it('tries again when the email was refused', async () => {
    db.tables.operational_incidents = [incident()];
    mails.answer = { ok: false, error: 'Resend 500: down' };
    expect((await sendProblemAlerts()).ok).toBe(false);
    expect(job('problem_alerts')).toMatchObject({ consecutive_failures: 1, last_error: 'the alert email was not sent: Resend 500: down' });
    mails.answer = { ok: true };
    expect(await sendProblemAlerts()).toMatchObject({ ok: true, mailed: 1 });
  });

  it('takes “already sent” for an answer', async () => {
    db.tables.operational_incidents = [incident()];
    mails.answer = { ok: false, error: 'Resend 409: invalid_idempotent_request' };
    expect((await sendProblemAlerts()).ok).toBe(true);
    await sendProblemAlerts();
    expect(mails.sent).toHaveLength(1);
  });
});

describe('when the alerts themselves are in trouble', () => {
  it('says that the database can’t be reached', async () => {
    db.fail('operational_job_state');
    expect((await sendProblemAlerts()).ok).toBe(false);
    expect(mails.sent.map((m) => m.subject)).toEqual(['GymFlow can’t reach its database']);
  });

  it('doesn’t say so when only one table can’t be read', async () => {
    db.fail('client_errors');
    expect((await sendProblemAlerts()).ok).toBe(false);
    expect(mails.sent).toEqual([]);
  });

  it('has the daily job notice when they stop', async () => {
    await checkAlertsStillRun(db.client as never);
    expect(mails.sent).toEqual([]);
    Object.assign(job('problem_alerts'), { last_succeeded_at: ago(3 * HOUR), last_error: 'timeout' });
    await checkAlertsStillRun(db.client as never);
    expect(mails.sent[0].subject).toBe('GymFlow’s problem alerts have stopped');
    expect(text()).toContain('timeout');
  });
});

describe('GET /api/cron/alerts', () => {
  const call = (secret: string) => GET(new Request('https://gymflow.example/api/cron/alerts', { headers: { authorization: `Bearer ${secret}` } }));

  it('needs the secret, and fails when the run did', async () => {
    expect((await call('guess')).status).toBe(401);
    expect(db.calls).toEqual([]);
    expect((await call('expected-secret')).status).toBe(200);
    db.fail('client_errors');
    expect((await call('expected-secret')).status).toBe(500);
  });
});
