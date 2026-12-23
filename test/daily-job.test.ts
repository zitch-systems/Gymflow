import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fakeDb, type Row } from './fake-supabase';

// The morning job, over a database with rows in it. It runs once a day for every
// gym, so whatever one bad row costs, it costs everybody until somebody notices.

const db = fakeDb();
const m = vi.hoisted(() => ({
  mail: vi.fn(async (_mail: { to: { email: string } }) => ({ ok: true })),
  remind: vi.fn(async (_gym: { id: string }, _to: { memberId?: string | null }) => ({ email: true, whatsapp: false })),
  expired: vi.fn(async (_gym: { id: string }, _to: { memberId?: string | null }) => ({ email: true, whatsapp: false })),
  report: vi.fn(async () => {}),
}));
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => db.client }));
vi.mock('@/lib/email/send', () => ({
  memberAppUrl: () => 'https://iron.example/classes', platformAppUrl: () => 'https://gymflow.example/admin/billing',
  sendGymEmail: m.mail, sendPlatformEmail: m.mail,
}));
vi.mock('@/lib/notify', async (original) => ({
  ...await original<typeof import('@/lib/notify')>(), deliverRenewalReminder: m.remind, deliverMembershipExpired: m.expired,
}));
vi.mock('@/lib/server-error', () => ({ captureServerEvent: m.report }));

import { GET } from '@/app/api/cron/route';

const run = () => GET(new Request('https://gymflow.example/api/cron', { headers: { authorization: 'Bearer expected-secret' } }));
const person = (id: string): Row => ({ id, email: `${id}@example.com`, phone: null, full_name: id, notification_email: true });
const membership = (id: string, end: string, more: Row = {}): Row => ({
  id, gym_id: 'gym', member_id: id, status: 'active', end_date: end, auto_debit_enabled: false, membership_plans: { name: 'Monthly' }, ...more,
});
const reminded = () => m.remind.mock.calls.map(([gym, to]) => `${gym.id}:${to.memberId}`);
const told = () => m.expired.mock.calls.map(([, to]) => to.memberId);
const job = () => db.tables.operational_job_state[0];

beforeEach(() => {
  vi.clearAllMocks();
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-12-22T08:00:00Z')); // 09:00 in Lagos, when it runs.
  vi.stubEnv('CRON_SECRET', 'expected-secret');
  vi.stubEnv('RESEND_API_KEY', 'test-only');
  vi.spyOn(console, 'error').mockImplementation(() => {});
  db.reset();
  db.tables.gyms = [
    { id: 'gym', name: 'Iron Temple', status: 'active' }, { id: 'other', name: 'Lagos Lifts', status: 'active' },
    { id: 'closed', name: 'Shut Gym', status: 'suspended' },
  ];
});
afterEach(() => vi.useRealTimers());

describe('the daily job', () => {
  // It used to stop at the first of these, and again the next day, at the same row.
  it('goes on after a visit it can’t close, and still says that it failed', async () => {
    db.tables.profiles = ['chi'].map(person);
    db.tables.member_subscriptions = [membership('chi', '2026-12-21')];
    const visit = (id: string): Row => ({ id, status: 'active', checked_out_at: null, checked_in_at: '2026-12-21T06:00:00.000Z' });
    db.tables.check_ins = [visit('visit-1'), visit('visit-2')];
    db.fail('check_ins', 'update', { message: 'this visit is locked', times: 1 });

    expect((await run()).status).toBe(500);
    expect(db.tables.check_ins).toMatchObject([{ status: 'active' }, { status: 'completed', checked_out_at: '2026-12-21T12:00:00.000Z' }]);
    expect(told()).toEqual(['chi']);
    expect(job()).toMatchObject({ job_name: 'notifications', consecutive_failures: 1, last_error: 'closing visit visit-1: this visit is locked' });

    expect((await run()).status).toBe(200);
    expect(job()).toMatchObject({ consecutive_failures: 0, last_error: null });
  });

  it('writes to everybody with a class today, however many there are', async () => {
    const people = Array.from({ length: 1200 }, (_, i) => `m${i}`);
    db.tables.profiles = people.map(person);
    db.tables.classes = [{ id: 'spin', gym_id: 'gym', name: 'Evening Spin', instructor: 'Tunde' }];
    db.tables.class_schedules = [{ id: 'slot', gym_id: 'gym', class_id: 'spin', start_time: '18:00:00', room: null }];
    db.tables.class_bookings = people.map((id) => ({ id: `b-${id}`, gym_id: 'gym', member_id: id, class_schedule_id: 'slot', booking_date: '2026-12-22', status: 'booked' }));

    expect((await run()).status).toBe(200);
    expect(new Set(m.mail.mock.calls.map(([mail]) => mail.to.email)).size).toBe(1200);
    expect(m.mail).toHaveBeenCalledTimes(1200);
    expect(JSON.stringify(m.mail.mock.calls[0][0])).toContain('Evening Spin');
  });

  describe('reminding people to renew', () => {
    beforeEach(() => {
      db.tables.profiles = ['ada', 'ben', 'chi', 'dan', 'eve', 'far', 'gus', 'hal'].map(person);
      db.tables.member_subscriptions = [
        membership('ada', '2026-12-22'), membership('ben', '2026-12-25'), membership('chi', '2026-12-24', { gym_id: 'other' }),
        membership('dan', '2026-12-24', { auto_debit_enabled: true }), membership('eve', '2026-12-24', { gym_id: 'closed' }),
        membership('far', '2026-12-26'),
        membership('gus', '2026-12-24', { pause_start: '2026-12-23', pause_end: '2027-01-02' }),
      ];
    });

    // Dan's card is charged by itself, so renewing would mean paying twice. Eve's
    // gym is switched off and takes no payments. Gus's end date moves on by the
    // days of a freeze that is already agreed.
    it('leaves out whoever can’t, or needn’t', async () => {
      expect((await run()).status).toBe(200);
      expect(reminded().sort()).toEqual(['gym:ada', 'gym:ben', 'other:chi']);
      expect(db.tables.notifications.map((n) => [n.user_id, n.body]).sort()).toEqual([
        ['ada', 'Your membership ends today. Renew to keep training.'],
        ['ben', 'Your membership ends in 3 days. Renew to keep training.'],
        ['chi', 'Your membership ends in 2 days. Renew to keep training.'],
      ]);
    });

    // Their freeze may be refused, or answered after the membership has run out.
    it('still reminds somebody whose freeze request nobody has answered', async () => {
      db.tables.member_subscriptions = [membership('hal', '2026-12-24', { status: 'pause_requested', pause_start: '2026-12-23', pause_end: '2027-01-02' })];
      await run();
      expect(reminded()).toEqual(['gym:hal']);
    });

    it('writes one line in each gym’s own list of reminders', async () => {
      await run();
      expect(db.tables.reminder_logs.map((r) => [r.gym_id, r.action, r.channel, r.recipient_count, r.sent_count]).sort()).toEqual([
        ['gym', 'Automatic reminder', 'in_app+email', 2, 2], ['other', 'Automatic reminder', 'in_app+email', 1, 1],
      ]);
    });

    it('doesn’t remind anybody twice when it runs again', async () => {
      await run();
      for (const n of db.tables.notifications) n.created_at = new Date().toISOString();
      vi.setSystemTime(new Date('2026-12-23T08:00:00Z'));
      m.remind.mockClear();
      await run();
      expect(reminded()).toEqual(['gym:far']);
    });
  });

  it('reports smaller problems together, with their reasons, and still counts as done', async () => {
    db.fail('rate_limits', 'delete', { message: 'permission denied' });
    db.fail('email_events', 'delete', { message: 'relation is locked' });
    const response = await run();
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ ok: true, bestEffortWarnings: 2 });
    expect(m.report).toHaveBeenCalledTimes(1);
    expect(m.report).toHaveBeenCalledWith('the daily job finished with problems', {
      job: 'notifications', count: 2, error: 'old rate limits were not deleted: permission denied; old email records were not deleted: relation is locked',
    });
    expect(job()).toMatchObject({ consecutive_failures: 0, last_error: null });
  });
});
