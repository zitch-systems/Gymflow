import { beforeEach, describe, expect, it, vi } from 'vitest';
import { watDateISO } from '@/lib/format';
import { fakeDb } from './fake-supabase';

// Saving a plan and removing a class, when the database doesn't answer halfway.

const db = fakeDb();
const m = vi.hoisted(() => ({ mail: vi.fn(async () => ({ ok: true })), audit: vi.fn() }));
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }));
vi.mock('next/navigation', () => ({
  redirect: (url: string) => { throw Object.assign(new Error('NEXT_REDIRECT'), { url }); },
  unstable_rethrow: (e: object) => { if ('url' in e) throw e; },
}));
vi.mock('@/lib/auth/dal', () => ({ ADMIN_ROLES: [], MANAGER_ROLES: [], requireStaff: async () => ({ user: { id: 'owner' }, gym: { id: 'gym', name: 'Iron Temple' } }) }));
vi.mock('@/lib/supabase/server', () => ({ createClient: async () => db.client }));
vi.mock('@/lib/audit', () => ({ logAudit: m.audit }));
vi.mock('@/lib/email/send', () => ({ memberAppUrl: () => 'https://iron.example/classes', sendGymEmail: m.mail }));

import { deleteClass, savePlan } from '@/lib/actions/admin-class';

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

  it('tells whoever holds a seat', async () => {
    await expect(remove()).rejects.toMatchObject({ url: '/admin/classes' });
    expect(db.tables.classes).toEqual([]);
    expect(told()).toEqual(['ada@example.com']);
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
    expect(told()).toEqual(['ada@example.com']);
    expect(m.audit).not.toHaveBeenCalled();
  });
});
