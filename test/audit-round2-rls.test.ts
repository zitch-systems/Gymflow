import type { PoolClient } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { asSuperuser, withSession } from './db';
import { IDS, seed } from './seed';

// Regression tests for 20261213100000_staff_role_scoping.sql.
//
// Several policies admitted "any active staff link", which includes
// instructors, on tables the admin console only opens to its own roles. The
// server actions gate correctly, but the anon key is public, so a signed-in
// instructor could reach the same rows through PostgREST directly.

const MANAGER_A = 'e1111111-1111-1111-1111-111111111111';
const FRONT_DESK_A = 'e2222222-2222-2222-2222-222222222222';
const INSTRUCTOR_A = 'e3333333-3333-3333-3333-333333333333';
const CONTACT = 'e4444444-4444-4444-4444-444444444444';
const EXPENSE = 'e5555555-5555-5555-5555-555555555555';
const EQUIPMENT = 'e6666666-6666-6666-6666-666666666666';
const CLASS = 'e7777777-7777-7777-7777-777777777777';
const SCHEDULE = 'e8888888-8888-8888-8888-888888888888';
const BOOKING = 'e9999999-9999-9999-9999-999999999999';

const as = <T>(uid: string, fn: (c: PoolClient) => Promise<T>) => withSession({ role: 'authenticated', uid }, fn);
const count = async (c: PoolClient, sql: string, args: unknown[] = []) =>
  Number((await c.query(`select count(*)::int as n from (${sql}) q`, args)).rows[0].n);
// A write refused by RLS either raises (WITH CHECK) or touches no rows (USING).
const writes = async (c: PoolClient, sql: string, args: unknown[] = []) => {
  await c.query('savepoint w');
  try {
    return (await c.query(sql, args)).rowCount ?? 0;
  } catch (e) {
    await c.query('rollback to savepoint w');
    if ((e as { code?: string }).code === '42501') return 0;
    throw e;
  }
};

// The shared reset() in seed.ts does not know these tables, and several of
// them hold foreign keys to profiles and gyms, so this file removes its own rows.
async function cleanup(c: PoolClient) {
  await c.query(`delete from public.whatsapp_payment_intents where contact_id = $1`, [CONTACT]);
  await c.query(`delete from public.whatsapp_messages where contact_id = $1`, [CONTACT]);
  await c.query(`delete from public.whatsapp_contact_gyms where contact_id = $1`, [CONTACT]);
  await c.query(`delete from public.whatsapp_contacts where id = $1`, [CONTACT]);
  await c.query(`delete from public.class_bookings where id = $1`, [BOOKING]);
  await c.query(`delete from public.class_schedules where id = $1`, [SCHEDULE]);
  await c.query(`delete from public.classes where id = $1`, [CLASS]);
  for (const t of ['expenses', 'equipment', 'staff', 'reminder_logs']) {
    await c.query(`delete from public.${t} where gym_id = $1`, [IDS.gymA]);
  }
}

describe('staff role scoping (audit round 2)', () => {
  beforeAll(async () => {
    await seed();
    await asSuperuser(async (c) => {
      await c.query(
        `insert into auth.users (id, email) values
           ($1, 'mgr2@example.com'), ($2, 'desk2@example.com'), ($3, 'coach2@example.com')
         on conflict (id) do nothing`,
        [MANAGER_A, FRONT_DESK_A, INSTRUCTOR_A],
      );
      for (const [user, role] of [[MANAGER_A, 'manager'], [FRONT_DESK_A, 'front_desk'], [INSTRUCTOR_A, 'instructor']] as const) {
        await c.query(
          `insert into public.gym_staff_links (gym_id, user_id, role, is_active) values ($1, $2, $3, true) on conflict do nothing`,
          [IDS.gymA, user, role],
        );
      }
      await cleanup(c);

      await c.query(`insert into public.expenses (id, gym_id, category, amount) values ($1, $2, 'rent', 500000)`, [EXPENSE, IDS.gymA]);
      await c.query(`insert into public.equipment (id, gym_id, name) values ($1, $2, 'Treadmill')`, [EQUIPMENT, IDS.gymA]);
      await c.query(
        `insert into public.staff (gym_id, user_id, profile_id, role, salary) values
           ($1, $2, $2, 'manager', 400000), ($1, $3, $3, 'instructor', 150000)`,
        [IDS.gymA, MANAGER_A, INSTRUCTOR_A],
      );
      await c.query(`insert into public.reminder_logs (gym_id, action, message_preview) values ($1, 'remind_all', 'Hi Ada')`, [IDS.gymA]);
      await c.query(
        `insert into public.whatsapp_contacts (id, wa_id, profile_id, active_gym_id) values ($1, '2348030000001', $2, $3)`,
        [CONTACT, IDS.memberA, IDS.gymA],
      );
      await c.query(`insert into public.whatsapp_contact_gyms (contact_id, gym_id) values ($1, $2)`, [CONTACT, IDS.gymA]);
      await c.query(
        `insert into public.whatsapp_messages (contact_id, gym_id, direction, body) values ($1, $2, 'inbound', 'my card was declined')`,
        [CONTACT, IDS.gymA],
      );
      await c.query(
        `insert into public.whatsapp_payment_intents (contact_id, gym_id, member_id, reference, amount_kobo)
         values ($1, $2, $3, 'r2-intent-ref', 1500000)`,
        [CONTACT, IDS.gymA, IDS.memberA],
      );
      // A class taught by somebody else, so only the gym-wide staff policy
      // could let the instructor touch its booking.
      await c.query(`insert into public.classes (id, gym_id, name) values ($1, $2, 'Spin')`, [CLASS, IDS.gymA]);
      await c.query(
        `insert into public.class_schedules (id, gym_id, class_id, instructor_id, day_of_week, start_time, end_time)
         values ($1, $2, $3, $4, 1, '09:00', '10:00')`,
        [SCHEDULE, IDS.gymA, CLASS, MANAGER_A],
      );
      await c.query(
        `insert into public.class_bookings (id, gym_id, class_schedule_id, class_id, member_id, status)
         values ($1, $2, $3, $4, $5, 'booked')`,
        [BOOKING, IDS.gymA, SCHEDULE, CLASS, IDS.memberA],
      );
    });
  });

  afterAll(async () => {
    await asSuperuser(cleanup);
  });

  describe('instructor', () => {
    it('cannot read, add, change or delete gym expenses', async () => {
      await as(INSTRUCTOR_A, async (c) => {
        expect(await count(c, `select 1 from public.expenses`)).toBe(0);
        expect(await writes(c, `insert into public.expenses (gym_id, category, amount) values ($1, 'misc', 1)`, [IDS.gymA])).toBe(0);
        expect(await writes(c, `update public.expenses set amount = 1 where id = $1`, [EXPENSE])).toBe(0);
        expect(await writes(c, `delete from public.expenses where id = $1`, [EXPENSE])).toBe(0);
      });
    });

    it('cannot change or delete equipment', async () => {
      await as(INSTRUCTOR_A, async (c) => {
        expect(await writes(c, `insert into public.equipment (gym_id, name) values ($1, 'Fake')`, [IDS.gymA])).toBe(0);
        expect(await writes(c, `update public.equipment set status = 'retired' where id = $1`, [EQUIPMENT])).toBe(0);
        expect(await writes(c, `delete from public.equipment where id = $1`, [EQUIPMENT])).toBe(0);
      });
    });

    it('sees only their own staff row, not colleagues’ salaries', async () => {
      await as(INSTRUCTOR_A, async (c) => {
        const { rows } = await c.query(`select user_id from public.staff`);
        expect(rows.map((r) => r.user_id)).toEqual([INSTRUCTOR_A]);
      });
    });

    it('cannot read members’ WhatsApp conversations, contacts or payment links', async () => {
      await as(INSTRUCTOR_A, async (c) => {
        expect(await count(c, `select 1 from public.whatsapp_messages`)).toBe(0);
        expect(await count(c, `select 1 from public.whatsapp_contacts`)).toBe(0);
        expect(await count(c, `select 1 from public.whatsapp_contact_gyms`)).toBe(0);
        expect(await count(c, `select 1 from public.whatsapp_payment_intents`)).toBe(0);
      });
    });

    it('cannot read or forge reminder logs', async () => {
      await as(INSTRUCTOR_A, async (c) => {
        expect(await count(c, `select 1 from public.reminder_logs`)).toBe(0);
        expect(await writes(c, `insert into public.reminder_logs (gym_id, action) values ($1, 'remind_all')`, [IDS.gymA])).toBe(0);
      });
    });

    it('cannot rewrite a booking on a class they do not teach', async () => {
      await as(INSTRUCTOR_A, async (c) => {
        expect(await writes(c, `update public.class_bookings set status = 'cancelled' where id = $1`, [BOOKING])).toBe(0);
      });
    });
  });

  // Until 20261223120000 being named on a class was enough, whether or not they still
  // worked at the gym.
  describe('whoever teaches a class', () => {
    const teach = (uid: string) => asSuperuser((c) => c.query(`update public.class_schedules set instructor_id = $2 where id = $1`, [SCHEDULE, uid]));
    const mark = (c: PoolClient) => writes(c, `update public.class_bookings set status = 'attended' where id = $1`, [BOOKING]);
    const sees = (c: PoolClient) => count(c, `select 1 from public.class_bookings where id = $1`, [BOOKING]);
    beforeAll(() => teach(INSTRUCTOR_A));
    afterAll(() => teach(MANAGER_A));

    it('can mark who came', async () => {
      await as(INSTRUCTOR_A, async (c) => {
        expect(await sees(c)).toBe(1);
        expect(await mark(c)).toBe(1);
      });
    });

    it('can’t any more once they have left, even as a member there who works at another gym', async () => {
      const works = (active: boolean) => asSuperuser((c) => c.query(`update public.gym_staff_links set is_active = $3 where gym_id = $1 and user_id = $2`, [IDS.gymA, INSTRUCTOR_A, active]));
      await works(false);
      await asSuperuser(async (c) => {
        await c.query(`insert into public.gym_member_links (gym_id, user_id, is_active) values ($1, $2, true)`, [IDS.gymA, INSTRUCTOR_A]);
        await c.query(`insert into public.gym_staff_links (gym_id, user_id, role, is_active) values ($1, $2, 'instructor', true)`, [IDS.gymB, INSTRUCTOR_A]);
      });
      try {
        await as(INSTRUCTOR_A, async (c) => {
          expect(await count(c, `select 1 from public.class_schedules where id = $1`, [SCHEDULE])).toBe(1);
          expect(await sees(c)).toBe(0);
          expect(await mark(c)).toBe(0);
        });
      } finally {
        await asSuperuser(async (c) => {
          await c.query(`delete from public.gym_member_links where gym_id = $1 and user_id = $2`, [IDS.gymA, INSTRUCTOR_A]);
          await c.query(`delete from public.gym_staff_links where gym_id = $1 and user_id = $2`, [IDS.gymB, INSTRUCTOR_A]);
        });
        await works(true);
      }
    });

    it('can have their account erased, which leaves the class without one', async () => {
      await asSuperuser(async (c) => {
        await c.query('begin');
        try {
          await c.query(`delete from auth.users where id = $1`, [INSTRUCTOR_A]);
          expect((await c.query(`select instructor_id from public.class_schedules where id = $1`, [SCHEDULE])).rows).toEqual([{ instructor_id: null }]);
        } finally {
          await c.query('rollback');
        }
      });
    });
  });

  describe('front desk', () => {
    it('keeps the operations it runs from the console', async () => {
      await as(FRONT_DESK_A, async (c) => {
        expect(await count(c, `select 1 from public.expenses`)).toBe(1);
        expect(await writes(c, `insert into public.expenses (gym_id, category, amount) values ($1, 'misc', 1)`, [IDS.gymA])).toBe(1);
        expect(await writes(c, `update public.equipment set status = 'maintenance' where id = $1`, [EQUIPMENT])).toBe(1);
        expect(await writes(c, `insert into public.reminder_logs (gym_id, action) values ($1, 'remind_all')`, [IDS.gymA])).toBe(1);
        expect(await count(c, `select 1 from public.reminder_logs where gym_id = $1`, [IDS.gymA])).toBe(2);
        expect(await writes(c, `update public.class_bookings set status = 'attended' where id = $1`, [BOOKING])).toBe(1);
      });
    });

    it('does not see salaries or the WhatsApp inbox, which the console reserves for managers', async () => {
      await as(FRONT_DESK_A, async (c) => {
        expect(await count(c, `select 1 from public.staff`)).toBe(0);
        expect(await count(c, `select 1 from public.whatsapp_messages`)).toBe(0);
        expect(await count(c, `select 1 from public.whatsapp_contacts`)).toBe(0);
        expect(await count(c, `select 1 from public.whatsapp_payment_intents`)).toBe(0);
      });
    });
  });

  describe('manager and owner', () => {
    it('still see everything', async () => {
      for (const uid of [MANAGER_A, IDS.ownerA]) {
        await as(uid, async (c) => {
          expect(await count(c, `select 1 from public.expenses`)).toBe(1);
          expect(await count(c, `select 1 from public.staff`)).toBe(2);
          expect(await count(c, `select 1 from public.whatsapp_messages`)).toBe(1);
          expect(await count(c, `select 1 from public.whatsapp_contacts`)).toBe(1);
          expect(await count(c, `select 1 from public.whatsapp_contact_gyms`)).toBe(1);
          expect(await count(c, `select 1 from public.whatsapp_payment_intents`)).toBe(1);
          expect(await count(c, `select 1 from public.reminder_logs`)).toBe(1);
        });
      }
    });
  });

  describe('member and other tenants', () => {
    it('a member still sees their own WhatsApp contact and payment link, and nothing else', async () => {
      await as(IDS.memberA, async (c) => {
        expect(await count(c, `select 1 from public.whatsapp_contacts`)).toBe(1);
        expect(await count(c, `select 1 from public.whatsapp_payment_intents`)).toBe(1);
        expect(await count(c, `select 1 from public.whatsapp_messages`)).toBe(0);
        expect(await count(c, `select 1 from public.expenses`)).toBe(0);
        expect(await count(c, `select 1 from public.staff`)).toBe(0);
      });
    });

    it('another gym’s owner sees none of it', async () => {
      await as(IDS.ownerB, async (c) => {
        for (const t of ['expenses', 'staff', 'whatsapp_messages', 'whatsapp_contacts', 'whatsapp_contact_gyms', 'whatsapp_payment_intents', 'reminder_logs']) {
          expect(await count(c, `select 1 from public.${t}`), t).toBe(0);
        }
      });
    });
  });
});
