import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { EmailContent } from '@/lib/email/layout';
import { watDateISO } from '@/lib/format';
import { emailText } from './email-text';
import { fakeDb } from './fake-supabase';

// Saving a plan or a class and removing a class, also when the database doesn't
// answer halfway.

const db = fakeDb();
const m = vi.hoisted(() => ({ mail: vi.fn(async () => ({ ok: true })), audit: vi.fn() }));
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }));
vi.mock('next/navigation', () => ({
  redirect: (url: string) => { throw Object.assign(new Error('NEXT_REDIRECT'), { url }); },
  unstable_rethrow: (e: object) => { if ('url' in e) throw e; },
}));
vi.mock('@/lib/auth/dal', () => ({ ADMIN_ROLES: [], MANAGER_ROLES: [], requireStaff: async () => ({ user: { id: 'owner' }, gym: { id: 'gym', name: 'Iron Temple', subscription_plan: 'growth' } }) }));
vi.mock('@/lib/supabase/server', () => ({ createClient: async () => db.client }));
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => db.client }));
vi.mock('@/lib/audit', () => ({ logAudit: m.audit }));
vi.mock('@/lib/email/send', () => ({ memberAppUrl: () => 'https://iron.example/classes', sendGymEmail: m.mail }));

import { createClass, deleteClass, savePlan, updateClass } from '@/lib/actions/admin-class';

const form = (values: Record<string, string>) => {
  const f = new FormData();
  for (const [k, v] of Object.entries(values)) f.set(k, v);
  return f;
};
const NONE = { ok: false, error: null };

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv('RESEND_API_KEY', 'test-only');
  vi.spyOn(console, 'error').mockImplementation(() => {});
  db.reset();
});

describe('changing a plan’s price', () => {
  const save = (price: string) => savePlan(NONE, form({ id: 'plan', name: 'Monthly', price, interval: 'monthly', is_active: 'on' }));
  beforeEach(() => {
    db.tables.membership_plans = [{ id: 'plan', gym_id: 'gym', name: 'Monthly', price: 10_000, duration_days: null, duration_months: 1, trainer_addon_enabled: false, trainer_addon_price: 0, paystack_plan_code: 'PLN_old', paystack_plan_code_trainer: 'PLN_old_trainer' }];
  });

  it('drops the Paystack plans made for the old price', async () => {
    await expect(save('15000')).rejects.toMatchObject({ url: '/admin/pricing' });
    expect(db.tables.membership_plans[0]).toMatchObject({ price: 15_000, paystack_plan_code: null, paystack_plan_code_trainer: null });
  });

  it('keeps them when the price is the same', async () => {
    await expect(save('10000')).rejects.toMatchObject({ url: '/admin/pricing' });
    expect(db.tables.membership_plans[0].paystack_plan_code).toBe('PLN_old');
  });

  // Saving anyway would have gone on charging new auto-renew members the old price.
  it('saves nothing when the old price can’t be read', async () => {
    db.fail('membership_plans', 'select');
    expect(await save('15000')).toEqual({ ok: false, error: expect.stringMatching(/Please try again\.$/) });
    expect(db.tables.membership_plans[0]).toMatchObject({ price: 10_000, paystack_plan_code: 'PLN_old' });
    expect(m.audit).not.toHaveBeenCalled();
  });
});

describe('removing a class people have booked', () => {
  const remove = () => deleteClass(NONE, form({ class_id: 'spin' }));
  beforeEach(() => {
    db.tables.classes = [{ id: 'spin', gym_id: 'gym', name: 'Spin', instructor: 'Tunde' }];
    db.tables.class_schedules = [{ id: 'slot', gym_id: 'gym', class_id: 'spin', start_time: '18:00:00', room: 'Studio 1' }];
    db.tables.class_bookings = [
      { id: 'b1', gym_id: 'gym', class_schedule_id: 'slot', member_id: 'ada', status: 'booked', booking_date: watDateISO() },
      { id: 'b2', gym_id: 'gym', class_schedule_id: 'slot', member_id: 'ben', status: 'cancelled', booking_date: watDateISO() },
    ];
    db.tables.profiles = [{ id: 'ada', email: 'ada@example.com', full_name: 'Ada Obi' }, { id: 'ben', email: 'ben@example.com', full_name: 'Ben Eze' }];
  });
  const told = () => (m.mail.mock.calls as unknown as [{ to: { email: string } }][]).map(([mail]) => mail.to.email);

  // Written at noon, or "later today" would be over by the evening.
  beforeEach(() => { vi.useFakeTimers({ now: new Date(`${watDateISO()}T11:00:00Z`), toFake: ['Date'] }); });
  afterEach(() => { vi.useRealTimers(); });

  it('tells whoever holds a seat', async () => {
    await expect(remove()).rejects.toMatchObject({ url: '/admin/classes' });
    expect(db.tables.classes).toEqual([]);
    await vi.waitFor(() => expect(told()).toEqual(['ada@example.com']));
    expect(db.tables.notifications).toEqual([expect.objectContaining({ user_id: 'ada', title: 'Spin is cancelled' })]);
    expect(m.audit).toHaveBeenCalledWith(expect.objectContaining({ action: 'class_deleted', recordId: 'spin' }));
  });

  it.each(['classes', 'class_schedules', 'class_bookings', 'profiles'])('removes nothing when it can’t find out who that is (%s)', async (table) => {
    db.fail(table, 'select');
    expect(await remove()).toEqual({ ok: false, error: 'We couldn’t check who is booked on this class, so it hasn’t been removed. Please try again.' });
    expect(db.tables.classes).toHaveLength(1);
    expect(db.tables.class_schedules).toHaveLength(1);
    expect(told()).toEqual([]);
  });

  it('stops when the timetable can’t be removed: nobody has lost a seat yet', async () => {
    db.fail('class_schedules', 'delete');
    expect((await remove()).ok).toBe(false);
    expect(db.tables.classes).toHaveLength(1);
    expect(told()).toEqual([]);
  });

  // Their bookings go with the timetable. A second try would find nobody to tell.
  it('still tells them when only the class itself stays behind', async () => {
    db.fail('classes', 'delete');
    expect((await remove()).ok).toBe(false);
    await vi.waitFor(() => expect(told()).toEqual(['ada@example.com']));
    expect(m.audit).not.toHaveBeenCalled();
  });
});

describe('who teaches a class', () => {
  const EMEKA = 'c0000000-0000-4000-8000-000000000001';
  const ADE = 'c0000000-0000-4000-8000-000000000002';
  const facts = { name: 'Spin', category: 'Cardio', max_capacity: '20', duration_minutes: '45', start_time: '18:00', end_time: '18:45' };
  const create = (values: Record<string, string>) => createClass(NONE, form({ ...facts, day_1: 'on', day_3: 'on', ...values }));
  const edit = (values: Record<string, string>) => updateClass(NONE, form({ ...facts, class_id: 'spin', schedule_id: 'mon', day_of_week: '1', ...values }));
  const saved = { url: '/admin/classes' };
  const link = (user_id: string, over: object = {}) => ({ id: `l-${user_id}`, gym_id: 'gym', user_id, role: 'instructor', is_active: true, ...over });
  const teaching = () => db.tables.class_schedules.map((s) => [s.day_of_week, s.instructor_id]);

  beforeEach(() => {
    db.tables.gym_staff_links = [link(EMEKA), link(ADE)];
    db.tables.profiles = [{ id: EMEKA, full_name: 'Emeka Obi', email: 'emeka@example.com' }, { id: ADE, full_name: null, email: 'ade@example.com' }];
    db.tables.classes = [];
    db.tables.class_schedules = [];
  });

  it('goes to members by name and to the instructor on every day it runs', async () => {
    await expect(create({ instructor_id: EMEKA, level: 'beginner', description: ' Bring a towel. ' })).rejects.toMatchObject(saved);
    expect(db.tables.classes).toMatchObject([{ name: 'Spin', instructor: 'Emeka Obi', level: 'beginner', description: 'Bring a towel.' }]);
    expect(teaching()).toEqual([[1, EMEKA], [3, EMEKA]]);
  });

  it('can wait', async () => {
    await expect(create({ instructor_id: '', level: 'expert' })).rejects.toMatchObject(saved);
    expect(db.tables.classes[0]).toMatchObject({ instructor: null, level: 'all', description: null });
    expect(teaching()).toEqual([[1, null], [3, null]]);
  });

  it('never shows members an email address for a name', async () => {
    await expect(create({ instructor_id: ADE })).rejects.toMatchObject(saved);
    expect(db.tables.classes[0].instructor).toBeNull();
    expect(teaching()[0]).toEqual([1, ADE]);
  });

  it.each([
    ['has left', () => link(EMEKA, { is_active: false }), EMEKA],
    ['works at another gym', () => link(EMEKA, { gym_id: 'other' }), EMEKA],
    ['works at the front desk', () => link(EMEKA, { role: 'front_desk' }), EMEKA],
    ['is nobody', () => link(ADE), 'emeka'],
  ])('can’t be someone who %s', async (_, staff, id) => {
    db.tables.gym_staff_links = [staff()];
    expect(await create({ instructor_id: id })).toEqual({ ok: false, error: 'That instructor isn’t on your staff any more. Choose someone else.' });
    expect(db.tables.classes).toEqual([]);
  });

  describe('when a class changes', () => {
    beforeEach(() => {
      db.tables.classes = [{ id: 'spin', gym_id: 'gym', name: 'Spin', instructor: 'Tunde' }];
      db.tables.class_schedules = [
        { id: 'mon', gym_id: 'gym', class_id: 'spin', day_of_week: 1, start_time: '18:00:00', room: null, instructor_id: null },
        { id: 'wed', gym_id: 'gym', class_id: 'spin', day_of_week: 3, start_time: '07:00:00', room: null, instructor_id: null },
      ];
      db.tables.class_bookings = [];
    });

    it('changes on every day it runs, while the time stays that session’s own', async () => {
      await expect(edit({ instructor_id: EMEKA, start_time: '19:00', end_time: '19:45' })).rejects.toMatchObject(saved);
      expect(db.tables.classes[0].instructor).toBe('Emeka Obi');
      expect(teaching()).toEqual([[1, EMEKA], [3, EMEKA]]);
      expect(db.tables.class_schedules.map((s) => s.start_time)).toEqual(['19:00', '07:00:00']);
    });

    it('keeps a name that isn’t on the staff list until somebody changes it', async () => {
      await expect(edit({ instructor_id: 'same', category: 'Cycling' })).rejects.toMatchObject(saved);
      expect(db.tables.classes[0]).toMatchObject({ instructor: 'Tunde', category: 'Cycling' });
      await expect(edit({ instructor_id: '' })).rejects.toMatchObject(saved);
      expect(db.tables.classes[0].instructor).toBeNull();
    });
  });
});

// Until now nobody was told, and bookings stayed on a day the class no longer ran.
describe('moving a class people have booked', () => {
  // Monday 4 January 2027, noon in Lagos.
  const TODAY = '2027-01-04';
  const NEXT_WEEK = '2027-01-11';
  const move = (values: Record<string, string>) => updateClass(NONE, form({
    name: 'Spin', class_id: 'spin', schedule_id: 'mon', instructor_id: 'same', day_of_week: '1', start_time: '18:00', end_time: '18:45', room: 'Studio 1', ...values,
  }));
  const saved = { url: '/admin/classes' };
  const booking = (id: string, member_id: string, over: object = {}) =>
    ({ id, gym_id: 'gym', class_schedule_id: 'mon', member_id, status: 'booked', booking_date: TODAY, ...over });
  const statuses = () => Object.fromEntries(db.tables.class_bookings.map((b) => [b.id, b.status]));
  const notices = () => (db.tables.notifications ?? []).map((n) => [n.user_id, n.title, n.body]);
  type Mail = EmailContent & { to: { email: string } };
  const mails = () => (m.mail.mock.calls as unknown as [Mail][]).map(([mail]) => [mail.to.email, mail.subject]);

  beforeEach(() => {
    vi.useFakeTimers({ now: new Date(`${TODAY}T11:00:00Z`), toFake: ['Date'] });
    db.tables.classes = [{ id: 'spin', gym_id: 'gym', name: 'Spin', instructor: 'Tunde' }];
    db.tables.class_schedules = [
      { id: 'mon', gym_id: 'gym', class_id: 'spin', day_of_week: 1, start_time: '18:00:00', room: 'Studio 1' },
      { id: 'wed', gym_id: 'gym', class_id: 'spin', day_of_week: 3, start_time: '18:00:00', room: 'Studio 1' },
    ];
    db.tables.profiles = [
      { id: 'ada', email: 'ada@example.com', full_name: 'Ada Obi' },
      { id: 'ben', email: null, full_name: 'Ben Eze' },
      { id: 'chi', email: 'chi@example.com', full_name: 'Chi Uba' },
    ];
    db.tables.class_bookings = [
      booking('ada', 'ada'), booking('ben', 'ben', { booking_date: NEXT_WEEK }),
      booking('waiting', 'chi', { status: 'waitlisted' }),
      booking('last-week', 'chi', { booking_date: '2026-12-28', status: 'attended' }),
      booking('other-day', 'chi', { class_schedule_id: 'wed', booking_date: '2027-01-06' }),
    ];
  });
  afterEach(() => { vi.useRealTimers(); });

  it('to another day cancels what was booked for the old one, and says when it runs now', async () => {
    await expect(move({ day_of_week: '2', start_time: '19:00', end_time: '19:45' })).rejects.toMatchObject(saved);
    expect(statuses()).toEqual({ ada: 'cancelled', ben: 'cancelled', waiting: 'cancelled', 'last-week': 'attended', 'other-day': 'booked' });
    await vi.waitFor(() => expect(mails()).toEqual([['ada@example.com', 'Spin on 4 Jan 2027 is cancelled']]));
    expect(notices()).toEqual([
      ['ada', 'Spin is cancelled', 'Iron Temple has cancelled Spin on 4 Jan 2027 at 6:00 PM, so your booking is released. It now runs on Tuesdays at 7:00 PM.'],
      ['ben', 'Spin is cancelled', 'Iron Temple has cancelled Spin on 11 Jan 2027 at 6:00 PM, so your booking is released. It now runs on Tuesdays at 7:00 PM.'],
    ]);
    expect(emailText((m.mail.mock.calls as unknown as [Mail][])[0][0])).toContain('It now runs on Tuesdays at 7:00 PM.');
  });

  it('to another time keeps every place and gives the new time', async () => {
    await expect(move({ start_time: '19:30', end_time: '20:15', room: 'Studio 2' })).rejects.toMatchObject(saved);
    expect(statuses()).toMatchObject({ ada: 'booked', ben: 'booked', waiting: 'waitlisted' });
    await vi.waitFor(() => expect(mails()).toEqual([['ada@example.com', 'Spin on 4 Jan 2027 now starts at 7:30 PM']]));
    expect(notices()[0]).toEqual(['ada', 'Spin has a new time', 'Spin on 4 Jan 2027 now starts at 7:30 PM instead of 6:00 PM. You still have your place.']);
    const text = emailText((m.mail.mock.calls as unknown as [Mail][])[0][0]);
    expect(text).toContain('from 6:00 PM to 7:30 PM');
    expect(text).toContain('Studio 2');
  });

  it('says nothing about a session that is over', async () => {
    vi.setSystemTime(new Date(`${TODAY}T18:30:00Z`)); // 19:30 in Lagos
    await expect(move({ day_of_week: '2' })).rejects.toMatchObject(saved);
    expect(statuses()).toMatchObject({ ada: 'booked', ben: 'cancelled' });
    await vi.waitFor(() => expect(notices()).toHaveLength(1));
    expect(notices()[0][0]).toBe('ben');
  });

  it('says nothing when neither the day nor the time changed', async () => {
    await expect(move({ name: 'Spin 45', room: 'Studio 2' })).rejects.toMatchObject(saved);
    expect(statuses()).toMatchObject({ ada: 'booked', ben: 'booked' });
    expect(notices()).toEqual([]);
    expect(m.mail).not.toHaveBeenCalled();
  });

  it('changes nothing when it can’t find out who booked', async () => {
    db.fail('class_bookings', 'select');
    expect((await move({ day_of_week: '2' })).ok).toBe(false);
    expect(db.tables.class_schedules[0].day_of_week).toBe(1);
  });

  it('can be finished by saving again', async () => {
    db.fail('class_bookings', 'update', { times: 1 });
    expect((await move({ day_of_week: '2' })).error).toMatch(/Save again to cancel them/);
    expect(statuses().ada).toBe('booked');
    expect(notices()).toEqual([]);
    await expect(move({ day_of_week: '2' })).rejects.toMatchObject(saved);
    expect(statuses().ada).toBe('cancelled');
    await vi.waitFor(() => expect(notices()).toHaveLength(2));
  });
});
