import { beforeAll, describe, expect, it } from 'vitest';
import { asSuperuser, withSession } from './db';
import { IDS, seed } from './seed';
import { GYM_BILLING_COLUMNS, GYM_COLUMNS } from '@/lib/gym-columns';
import { gymBillingState } from '@/lib/platform-plans';

// Regression tests for the items the 2026-12-11 audit left open:
//   20261211170000_drop_profiles_insert_staff.sql
//   20261211170100_pin_self_notification_gym.sql
//   20261211170200_account_deletion_events_append_only.sql
//   20261211170300_gym_billing_status_private.sql

const MANAGER_A = 'e1111111-1111-1111-1111-111111111111';
const FRONT_DESK_A = 'e2222222-2222-2222-2222-222222222222';
const ACCOUNTANT_A = 'e3333333-3333-3333-3333-333333333333';
const INSTRUCTOR_A = 'e4444444-4444-4444-4444-444444444444';
const ORPHAN = 'e5555555-5555-5555-5555-555555555555'; // sign-in account with no profile
const ADMIN = 'e6666666-6666-6666-6666-666666666666';
const STRANGER = 'e7777777-7777-7777-7777-777777777777'; // signed up, no gym

type Err = { code?: string; message?: string };
async function attempt(fn: () => Promise<unknown>): Promise<Err | null> {
  try { await fn(); return null; } catch (e) { return e as Err; }
}

const NOTIFY = `insert into public.notifications (gym_id, user_id, type, channel, title, body)
  values ($1, $2, 'class', 'in_app', 'Class booked', 'x')`;

describe('2026-12 audit: open items', () => {
  beforeAll(async () => {
    await seed();
    await asSuperuser(async (c) => {
      for (const [id, email] of [
        [MANAGER_A, 'oi.manager@example.com'], [FRONT_DESK_A, 'oi.desk@example.com'],
        [ACCOUNTANT_A, 'oi.accounts@example.com'], [INSTRUCTOR_A, 'oi.coach@example.com'],
        [ORPHAN, 'oi.orphan@example.com'], [ADMIN, 'oi.ops@example.com'], [STRANGER, 'oi.stranger@example.com'],
      ] as const) {
        await c.query(`insert into auth.users (id, email) values ($1, $2) on conflict (id) do nothing`, [id, email]);
      }
      // The case profiles_insert_staff opened: an account whose profile is gone.
      await c.query(`delete from public.profiles where id = $1`, [ORPHAN]);
      for (const [user, role] of [
        [MANAGER_A, 'manager'], [FRONT_DESK_A, 'front_desk'], [ACCOUNTANT_A, 'accountant'], [INSTRUCTOR_A, 'instructor'],
      ] as const) {
        await c.query(
          `insert into public.gym_staff_links (gym_id, user_id, role, is_active) values ($1, $2, $3, true) on conflict do nothing`,
          [IDS.gymA, user, role],
        );
      }
      await c.query(`delete from public.platform_admins where user_id = $1`, [ADMIN]);
      await c.query(`insert into public.platform_admins (user_id, name, email) values ($1, 'Ops', 'oi.ops@example.com')`, [ADMIN]);
      await c.query(
        `update public.gyms set subscription_status = 'trial', subscription_plan = 'growth',
           trial_ends_at = now() - interval '2 days', subscription_current_period_end = null,
           subscription_billing_cycle = 'quarterly'
         where id = $1`,
        [IDS.gymA],
      );
    });
  });

  // ── 1. profiles_insert_staff ───────────────────────────────────────────────
  describe('staff cannot create a profile for an existing account', () => {
    for (const [label, uid] of [
      ['owner', IDS.ownerA], ['manager', MANAGER_A], ['front desk', FRONT_DESK_A], ['accountant', ACCOUNTANT_A],
    ] as const) {
      it(`${label}: inserting a member profile for an account with none is refused`, async () => {
        const err = await withSession({ role: 'authenticated', uid }, (c) => attempt(() => c.query(
          `insert into public.profiles (id, gym_id, role, first_name, is_active) values ($1, $2, 'member', 'Claimed', true)`,
          [ORPHAN, IDS.gymA],
        )));
        expect(err?.code).toBe('42501');
      });
    }

    it('so the orphan account cannot then be attached as a gym member', async () => {
      const err = await withSession({ role: 'authenticated', uid: IDS.ownerA }, async (c) => {
        await c.query('savepoint s');
        await attempt(() => c.query(
          `insert into public.profiles (id, gym_id, role, first_name, is_active) values ($1, $2, 'member', 'Claimed', true)`,
          [ORPHAN, IDS.gymA],
        ));
        await c.query('rollback to savepoint s');
        return attempt(() => c.query(
          `insert into public.gym_member_links (gym_id, member_id, is_active, onboarding_method) values ($1, $2, true, 'admin')`,
          [IDS.gymA, ORPHAN],
        ));
      });
      expect(err?.code).toBe('42501');
    });

    it('the policy is gone; the self-insert policy remains', async () => {
      const names = await asSuperuser(async (c) => (await c.query<{ polname: string }>(
        `select polname from pg_policy where polrelid = 'public.profiles'::regclass and polcmd = 'a' order by polname`,
      )).rows.map((r) => r.polname));
      expect(names).toEqual(['profiles_insert']);
    });

    it('the account holder can still create their own profile', async () => {
      const rowCount = await withSession({ role: 'authenticated', uid: ORPHAN }, (c) => c.query(
        `insert into public.profiles (id, user_id, role, first_name, is_active) values ($1, $1, 'member', 'Me', true)`,
        [ORPHAN],
      ).then((r) => r.rowCount));
      expect(rowCount).toBe(1);
    });

    it('signup (handle_new_user) and the service role still create profiles', async () => {
      const id = 'e8888888-8888-8888-8888-888888888888';
      const created = await asSuperuser(async (c) => {
        await c.query('begin');
        try {
          await c.query(`insert into auth.users (id, email) values ($1, 'oi.signup@example.com')`, [id]);
          return (await c.query(`select 1 from public.profiles where id = $1`, [id])).rowCount;
        } finally {
          await c.query('rollback');
        }
      });
      expect(created).toBe(1);
      const rowCount = await withSession({ role: 'service_role' }, (c) => c.query(
        `insert into public.profiles (id, gym_id, role, first_name, is_active) values ($1, $2, 'member', 'Joined', true)`,
        [ORPHAN, IDS.gymA],
      ).then((r) => r.rowCount));
      expect(rowCount).toBe(1);
    });
  });

  // ── 2. notif_insert_self ───────────────────────────────────────────────────
  describe('a self-notification stays in the caller’s own gym', () => {
    it('a member can write their own notification under their gym (class booking)', async () => {
      const rowCount = await withSession({ role: 'authenticated', uid: IDS.memberA }, (c) =>
        c.query(NOTIFY, [IDS.gymA, IDS.memberA]).then((r) => r.rowCount));
      expect(rowCount).toBe(1);
    });

    it('an instructor can write their own notification under their gym (payout request)', async () => {
      const rowCount = await withSession({ role: 'authenticated', uid: INSTRUCTOR_A }, (c) =>
        c.query(NOTIFY, [IDS.gymA, INSTRUCTOR_A]).then((r) => r.rowCount));
      expect(rowCount).toBe(1);
    });

    it('an instructor without a verified session cannot use the staff link', async () => {
      const err = await withSession({ role: 'authenticated', uid: INSTRUCTOR_A, verified: false }, (c) =>
        attempt(() => c.query(NOTIFY, [IDS.gymA, INSTRUCTOR_A])));
      expect(err?.code).toBe('42501');
    });

    it('a lapsed member can still write under the gym they were linked to', async () => {
      await asSuperuser((c) => c.query(`update public.gym_member_links set is_active = false where user_id = $1`, [IDS.memberA]));
      try {
        const rowCount = await withSession({ role: 'authenticated', uid: IDS.memberA }, (c) =>
          c.query(NOTIFY, [IDS.gymA, IDS.memberA]).then((r) => r.rowCount));
        expect(rowCount).toBe(1);
      } finally {
        await asSuperuser((c) => c.query(`update public.gym_member_links set is_active = true where user_id = $1`, [IDS.memberA]));
      }
    });

    for (const [label, uid] of [['member', IDS.memberA], ['instructor', INSTRUCTOR_A], ['unlinked user', STRANGER]] as const) {
      it(`${label}: writing to themselves under another gym is refused`, async () => {
        const err = await withSession({ role: 'authenticated', uid }, (c) => attempt(() => c.query(NOTIFY, [IDS.gymB, uid])));
        expect(err?.code).toBe('42501');
      });
    }

    it('a null gym_id is refused for a self-notification', async () => {
      const err = await withSession({ role: 'authenticated', uid: IDS.memberA }, (c) => attempt(() => c.query(NOTIFY, [null, IDS.memberA])));
      expect(err?.code).toBe('42501');
    });

    it('the gym check answers only about the caller', async () => {
      const rows = await withSession({ role: 'authenticated', uid: IDS.memberB }, async (c) =>
        (await c.query(`select private.caller_belongs_to_gym($1) as a, private.caller_belongs_to_gym($2) as b`, [IDS.gymA, IDS.gymB])).rows);
      expect(rows[0]).toEqual({ a: false, b: true });
      const err = await withSession({ role: 'anon' }, (c) => attempt(() => c.query(`select private.caller_belongs_to_gym($1)`, [IDS.gymA])));
      expect(err?.code).toBe('42501');
    });

    it('the service role still writes any notification (cron, webhooks)', async () => {
      const rowCount = await withSession({ role: 'service_role' }, (c) =>
        c.query(NOTIFY, [IDS.gymB, IDS.memberA]).then((r) => r.rowCount));
      expect(rowCount).toBe(1);
    });
  });

  // ── 3. account_deletion_events ─────────────────────────────────────────────
  describe('account_deletion_events is append-only', () => {
    const privilege = (role: string, priv: string) => asSuperuser(async (c) =>
      (await c.query(`select has_table_privilege($1, 'public.account_deletion_events', $2) as ok`, [role, priv])).rows[0].ok as boolean);

    it('the service role keeps SELECT and INSERT', async () => {
      expect(await privilege('service_role', 'SELECT')).toBe(true);
      expect(await privilege('service_role', 'INSERT')).toBe(true);
    });

    for (const priv of ['UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER']) {
      it(`the service role has no ${priv}`, async () => {
        expect(await privilege('service_role', priv)).toBe(false);
      });
    }

    it('end-user roles hold nothing', async () => {
      for (const role of ['anon', 'authenticated']) {
        for (const priv of ['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE']) {
          expect(await privilege(role, priv)).toBe(false);
        }
      }
    });

    it('a service-role UPDATE, DELETE or TRUNCATE is refused', async () => {
      for (const sql of [
        `update public.account_deletion_events set new_status = 'pending'`,
        'delete from public.account_deletion_events',
        'truncate public.account_deletion_events',
      ]) {
        const err = await withSession({ role: 'service_role' }, (c) => attempt(() => c.query(sql)));
        expect(err?.code).toBe('42501');
      }
    });
  });

  // ── 4. gyms billing lifecycle columns ──────────────────────────────────────
  describe('gym billing lifecycle columns', () => {
    for (const col of GYM_BILLING_COLUMNS) {
      it(`a member cannot read gyms.${col}`, async () => {
        const err = await withSession({ role: 'authenticated', uid: IDS.memberA }, (c) => attempt(() => c.query(
          `select ${col} from public.gyms where id = $1`, [IDS.gymA],
        )));
        expect(err?.code).toBe('42501');
      });

      it(`a member cannot filter on gyms.${col} either`, async () => {
        const err = await withSession({ role: 'authenticated', uid: IDS.memberA }, (c) => attempt(() => c.query(
          `select id from public.gyms where ${col} is not null`,
        )));
        expect(err?.code).toBe('42501');
      });
    }

    it('the feature tier stays readable (entitlements gate the member app on it)', async () => {
      const rows = await withSession({ role: 'authenticated', uid: IDS.memberA }, async (c) =>
        (await c.query(`select subscription_plan, legacy_full_access from public.gyms where id = $1`, [IDS.gymA])).rows);
      expect(rows).toEqual([{ subscription_plan: 'growth', legacy_full_access: expect.anything() }]);
    });

    it('GYM_COLUMNS does not name a billing column', () => {
      const cols = GYM_COLUMNS.split(', ');
      for (const col of GYM_BILLING_COLUMNS) expect(cols).not.toContain(col);
    });

    it('a member gets nothing from gym_billing_status', async () => {
      const rows = await withSession({ role: 'authenticated', uid: IDS.memberA }, async (c) =>
        (await c.query(`select * from public.gym_billing_status(array[$1]::uuid[])`, [IDS.gymA])).rows);
      expect(rows).toHaveLength(0);
    });

    it('an instructor gets nothing from gym_billing_status (no admin console)', async () => {
      const rows = await withSession({ role: 'authenticated', uid: INSTRUCTOR_A }, async (c) =>
        (await c.query(`select * from public.gym_billing_status(array[$1]::uuid[])`, [IDS.gymA])).rows);
      expect(rows).toHaveLength(0);
    });

    it('every admin-console role reads its own gym, not another gym, and the gate works on it', async () => {
      for (const uid of [IDS.ownerA, MANAGER_A, FRONT_DESK_A, ACCOUNTANT_A]) {
        const rows = await withSession({ role: 'authenticated', uid }, async (c) =>
          (await c.query(`select * from public.gym_billing_status(array[$1, $2]::uuid[])`, [IDS.gymA, IDS.gymB])).rows);
        expect(rows.map((r) => r.id)).toEqual([IDS.gymA]);
        expect(rows[0]).toMatchObject({ subscription_status: 'trial', subscription_billing_cycle: 'quarterly', subscription_current_period_end: null });
        // Same shape the admin layout passes to gymBillingState: lapsed trial blocks.
        const r = rows[0];
        expect(gymBillingState({
          subscription_status: r.subscription_status,
          trial_ends_at: r.trial_ends_at.toISOString(),
          subscription_current_period_end: r.subscription_current_period_end,
        })).toBe('trial_expired');
      }
    });

    it('staff need a verified session', async () => {
      const rows = await withSession({ role: 'authenticated', uid: IDS.ownerA, verified: false }, async (c) =>
        (await c.query(`select * from public.gym_billing_status(array[$1]::uuid[])`, [IDS.gymA])).rows);
      expect(rows).toHaveLength(0);
    });

    it('a platform admin reads every gym', async () => {
      const rows = await withSession({ role: 'authenticated', uid: ADMIN }, async (c) =>
        (await c.query(`select id from public.gym_billing_status(array[$1, $2]::uuid[]) order by id`, [IDS.gymA, IDS.gymB])).rows);
      expect(rows.map((r) => r.id)).toEqual([IDS.gymA, IDS.gymB]);
    });

    it('anon cannot call gym_billing_status', async () => {
      const err = await withSession({ role: 'anon' }, (c) => attempt(() => c.query(
        `select * from public.gym_billing_status(array[$1]::uuid[])`, [IDS.gymA],
      )));
      expect(err?.code).toMatch(/^42(501|883)$/);
    });

    it('the service role still reads the columns directly (cron, fulfilment)', async () => {
      const rows = await withSession({ role: 'service_role' }, async (c) =>
        (await c.query(`select subscription_status, subscription_billing_cycle from public.gyms where id = $1`, [IDS.gymA])).rows);
      expect(rows[0]).toEqual({ subscription_status: 'trial', subscription_billing_cycle: 'quarterly' });
    });
  });
});
