import { beforeAll, describe, expect, it } from 'vitest';
import { asSuperuser, withSession } from './db';
import { IDS, seed } from './seed';
import { GYM_BILLING_COLUMNS, GYM_COLUMNS } from '@/lib/gym-columns';

// Regression tests for the two access findings left open by the 2026-12-11
// audit:
//   20261211140000_consented_gym_links.sql   — staff could link any account
//   20261211140100_gym_private_columns.sql   — members could read bank/billing

const MANAGER_A = 'f1111111-1111-1111-1111-111111111111';
const FRONT_DESK_A = 'f2222222-2222-2222-2222-222222222222';
const OUTSIDER = 'f3333333-3333-3333-3333-333333333333'; // signed up, never joined gym A
const ADMIN = 'f4444444-4444-4444-4444-444444444444';
const JOINER = 'f5555555-5555-5555-5555-555555555555';

const PRIVATE_COLUMNS = [
  'bank_code', 'bank_name', 'account_number', 'account_name',
  'paystack_subaccount_code', 'paystack_customer_code', 'paystack_subscription_code',
  'paystack_sync_error', 'paystack_sync_checked_at', 'payout_name_match_override',
  'platform_commission_pct', 'platform_commission_mode', 'platform_commission_fixed_amount',
  'cac_number', 'cac_certificate_path',
];

type Err = { code?: string; message?: string };
async function attempt(fn: () => Promise<unknown>): Promise<Err | null> {
  try { await fn(); return null; } catch (e) { return e as Err; }
}

describe('2026-12 audit: link consent and gym private columns', () => {
  beforeAll(async () => {
    await seed();
    await asSuperuser(async (c) => {
      for (const [id, email] of [
        [MANAGER_A, 'manager.a@example.com'], [FRONT_DESK_A, 'desk.a@example.com'],
        [OUTSIDER, 'outsider@example.com'], [ADMIN, 'ops@example.com'], [JOINER, 'joiner@example.com'],
      ] as const) {
        await c.query(`insert into auth.users (id, email) values ($1, $2) on conflict (id) do nothing`, [id, email]);
      }
      await c.query(`update public.profiles set phone = '08099990000' where id = $1`, [OUTSIDER]);
      await c.query(
        `insert into public.gym_staff_links (gym_id, user_id, role, is_active)
         values ($1, $2, 'manager', true), ($1, $3, 'front_desk', true)
         on conflict do nothing`,
        [IDS.gymA, MANAGER_A, FRONT_DESK_A],
      );
      await c.query(`delete from public.platform_admins where user_id = $1`, [ADMIN]);
      await c.query(`insert into public.platform_admins (user_id, name, email) values ($1, 'Ops', 'ops@example.com')`, [ADMIN]);
      await c.query(
        `update public.gyms set bank_name = 'Test Bank', bank_code = '058', account_number = '0123456789',
           account_name = 'GYM A LTD', paystack_subaccount_code = 'ACCT_gymA', paystack_customer_code = 'CUS_gymA',
           paystack_subscription_code = 'SUB_gymA', cac_number = 'RC1234567', platform_commission_pct = 7
         where id = $1`,
        [IDS.gymA],
      );
    });
  });

  // ── Finding 1: linking needs the account holder ────────────────────────────
  describe('staff cannot link someone else’s account', () => {
    for (const [label, uid] of [['owner', IDS.ownerA], ['manager', MANAGER_A], ['front desk', FRONT_DESK_A]] as const) {
      it(`${label}: member link by user_id is refused`, async () => {
        const err = await withSession({ role: 'authenticated', uid }, (c) => attempt(() => c.query(
          `insert into public.gym_member_links (gym_id, user_id, member_id, is_active) values ($1, $2, $2, true)`,
          [IDS.gymA, OUTSIDER],
        )));
        expect(err?.code).toBe('42501');
      });
    }

    it('member link by member_id alone (another gym’s member) is refused', async () => {
      const err = await withSession({ role: 'authenticated', uid: IDS.ownerA }, (c) => attempt(() => c.query(
        `insert into public.gym_member_links (gym_id, member_id, is_active) values ($1, $2, true)`,
        [IDS.gymA, IDS.memberB],
      )));
      expect(err?.code).toBe('42501');
    });

    it('an existing member link cannot be repointed at another account', async () => {
      const err = await withSession({ role: 'authenticated', uid: IDS.ownerA }, (c) => attempt(() => c.query(
        `update public.gym_member_links set user_id = $2, member_id = $2 where gym_id = $1 and user_id = $3`,
        [IDS.gymA, OUTSIDER, IDS.memberA],
      )));
      expect(err?.code).toBe('42501');
    });

    it('after a refused link the outsider’s profile stays invisible to gym A staff', async () => {
      const rows = await withSession({ role: 'authenticated', uid: IDS.ownerA }, async (c) => {
        await c.query('savepoint try_link');
        const err = await attempt(() => c.query(
          `insert into public.gym_member_links (gym_id, user_id, member_id, is_active) values ($1, $2, $2, true)`,
          [IDS.gymA, OUTSIDER],
        ));
        expect(err?.code).toBe('42501');
        await c.query('rollback to savepoint try_link');
        return (await c.query(`select id from public.profiles where id = $1`, [OUTSIDER])).rows;
      });
      expect(rows).toHaveLength(0);
    });

    it('owner cannot add another account as staff by id', async () => {
      const err = await withSession({ role: 'authenticated', uid: IDS.ownerA }, (c) => attempt(() => c.query(
        `insert into public.gym_staff_links (gym_id, user_id, role, is_active) values ($1, $2, 'front_desk', true)`,
        [IDS.gymA, OUTSIDER],
      )));
      expect(err?.code).toBe('42501');
    });

    it('manager cannot add another account as staff by id', async () => {
      const err = await withSession({ role: 'authenticated', uid: MANAGER_A }, (c) => attempt(() => c.query(
        `insert into public.gym_staff_links (gym_id, user_id, role, is_active) values ($1, $2, 'instructor', true)`,
        [IDS.gymA, OUTSIDER],
      )));
      expect(err?.code).toBe('42501');
    });

    it('an existing staff link cannot be repointed at another account', async () => {
      const err = await withSession({ role: 'authenticated', uid: IDS.ownerA }, (c) => attempt(() => c.query(
        `update public.gym_staff_links set user_id = $2 where gym_id = $1 and user_id = $3`,
        [IDS.gymA, OUTSIDER, FRONT_DESK_A],
      )));
      expect(err?.code).toBe('42501');
    });
  });

  describe('legitimate link flows still work', () => {
    it('staff can still suspend and reactivate a member (is_active only)', async () => {
      const counts = await withSession({ role: 'authenticated', uid: FRONT_DESK_A }, async (c) => {
        const off = await c.query(`update public.gym_member_links set is_active = false where gym_id = $1 and member_id = $2`, [IDS.gymA, IDS.memberA]);
        const on = await c.query(`update public.gym_member_links set is_active = true where gym_id = $1 and member_id = $2`, [IDS.gymA, IDS.memberA]);
        return [off.rowCount, on.rowCount];
      });
      expect(counts).toEqual([1, 1]);
    });

    it('managers can still change a staff member’s role and deactivate them', async () => {
      const counts = await withSession({ role: 'authenticated', uid: MANAGER_A }, async (c) => {
        const role = await c.query(`update public.gym_staff_links set role = 'accountant' where gym_id = $1 and user_id = $2`, [IDS.gymA, FRONT_DESK_A]);
        const off = await c.query(`update public.gym_staff_links set is_active = false where gym_id = $1 and user_id = $2`, [IDS.gymA, FRONT_DESK_A]);
        return [role.rowCount, off.rowCount];
      });
      expect(counts).toEqual([1, 1]);
    });

    it('staff can attach a member record the gym holds (addMember shape: member_id only)', async () => {
      const rowCount = await withSession({ role: 'authenticated', uid: IDS.ownerA }, async (c) => {
        return (await c.query(
          `insert into public.gym_member_links (gym_id, member_id, is_active, onboarding_method) values ($1, $2, true, 'admin')`,
          [IDS.gymA, IDS.memberA],
        )).rowCount;
      });
      expect(rowCount).toBe(1);
    });

    it('self-join on the service role (join link / gym signup / WhatsApp) links the account', async () => {
      const rowCount = await withSession({ role: 'service_role', uid: JOINER }, (c) => c.query(
        `insert into public.gym_member_links (gym_id, user_id, member_id, is_active, onboarding_method) values ($1, $2, $2, true, 'join_link')`,
        [IDS.gymA, JOINER],
      ).then((r) => r.rowCount));
      expect(rowCount).toBe(1);
    });

    it('signup with a gym slug links the new account (handle_new_user)', async () => {
      const id = 'f6666666-6666-6666-6666-666666666666';
      // GoTrue inserts auth.users with no end-user JWT; the trigger links.
      const linked = await asSuperuser(async (c) => {
        await c.query('begin');
        try {
          await c.query(
            `insert into auth.users (id, email, raw_user_meta_data) values ($1, 'signup@example.com', $2::jsonb)`,
            [id, JSON.stringify({ signup_gym_slug: 'gym-a', full_name: 'New Signup' })],
          );
          return (await c.query(`select 1 from public.gym_member_links where gym_id = $1 and user_id = $2`, [IDS.gymA, id])).rowCount;
        } finally {
          await c.query('rollback');
        }
      });
      expect(linked).toBe(1);
    });

    it('Add staff on the service role links an account by sign-in email', async () => {
      const rowCount = await withSession({ role: 'service_role' }, (c) => c.query(
        `insert into public.gym_staff_links (gym_id, user_id, role, is_active) values ($1, $2, 'instructor', true)`,
        [IDS.gymA, OUTSIDER],
      ).then((r) => r.rowCount));
      expect(rowCount).toBe(1);
    });

    it('a platform admin can still add staff directly', async () => {
      const rowCount = await withSession({ role: 'authenticated', uid: ADMIN }, (c) => c.query(
        `insert into public.gym_staff_links (gym_id, user_id, role, is_active) values ($1, $2, 'instructor', true)`,
        [IDS.gymA, OUTSIDER],
      ).then((r) => r.rowCount));
      expect(rowCount).toBe(1);
    });
  });

  // ── Finding 2: gym bank / billing columns ──────────────────────────────────
  describe('gyms private columns', () => {
    for (const col of PRIVATE_COLUMNS) {
      it(`a member cannot read gyms.${col}`, async () => {
        const err = await withSession({ role: 'authenticated', uid: IDS.memberA }, (c) => attempt(() => c.query(
          `select ${col} from public.gyms where id = $1`, [IDS.gymA],
        )));
        expect(err?.code).toBe('42501');
      });
    }

    it('select * on gyms is refused for an end-user session', async () => {
      const err = await withSession({ role: 'authenticated', uid: IDS.memberA }, (c) => attempt(() => c.query(`select * from public.gyms`)));
      expect(err?.code).toBe('42501');
    });

    it('the app’s explicit column list still reads the member’s own gym', async () => {
      const rows = await withSession({ role: 'authenticated', uid: IDS.memberA }, async (c) =>
        (await c.query(`select ${GYM_COLUMNS} from public.gyms`)).rows);
      expect(rows.map((r) => r.id)).toEqual([IDS.gymA]);
      for (const col of PRIVATE_COLUMNS) expect(rows[0]).not.toHaveProperty(col);
      // Billing lifecycle columns moved behind gym_billing_status (20261211170300);
      // the feature tier stays readable.
      expect(rows[0]).not.toHaveProperty('subscription_status');
      expect(rows[0]).toHaveProperty('subscription_plan');
    });

    it('a member gets nothing from gym_private_settings', async () => {
      const rows = await withSession({ role: 'authenticated', uid: IDS.memberA }, async (c) =>
        (await c.query(`select * from public.gym_private_settings(array[$1]::uuid[])`, [IDS.gymA])).rows);
      expect(rows).toHaveLength(0);
    });

    it('front desk gets nothing from gym_private_settings', async () => {
      const rows = await withSession({ role: 'authenticated', uid: FRONT_DESK_A }, async (c) =>
        (await c.query(`select * from public.gym_private_settings(array[$1]::uuid[])`, [IDS.gymA])).rows);
      expect(rows).toHaveLength(0);
    });

    it('owner and manager read their own gym’s private settings, not another gym’s', async () => {
      for (const uid of [IDS.ownerA, MANAGER_A]) {
        const rows = await withSession({ role: 'authenticated', uid }, async (c) =>
          (await c.query(`select * from public.gym_private_settings(array[$1, $2]::uuid[])`, [IDS.gymA, IDS.gymB])).rows);
        expect(rows.map((r) => r.id)).toEqual([IDS.gymA]);
        expect(rows[0]).toMatchObject({ account_number: '0123456789', paystack_subaccount_code: 'ACCT_gymA', cac_number: 'RC1234567' });
      }
    });

    it('owner needs a verified session to read private settings', async () => {
      const rows = await withSession({ role: 'authenticated', uid: IDS.ownerA, verified: false }, async (c) =>
        (await c.query(`select * from public.gym_private_settings(array[$1]::uuid[])`, [IDS.gymA])).rows);
      expect(rows).toHaveLength(0);
    });

    it('a platform admin reads every gym’s private settings', async () => {
      const rows = await withSession({ role: 'authenticated', uid: ADMIN }, async (c) =>
        (await c.query(`select id from public.gym_private_settings(array[$1, $2]::uuid[]) order by id`, [IDS.gymA, IDS.gymB])).rows);
      expect(rows.map((r) => r.id)).toEqual([IDS.gymA, IDS.gymB]);
    });

    it('anon cannot call gym_private_settings', async () => {
      const err = await withSession({ role: 'anon' }, (c) => attempt(() => c.query(
        `select * from public.gym_private_settings(array[$1]::uuid[])`, [IDS.gymA],
      )));
      expect(err?.code).toMatch(/^42(501|883)$/);
    });

    it('owners can still save private columns (update without reading them)', async () => {
      const rowCount = await withSession({ role: 'authenticated', uid: IDS.ownerA }, (c) => c.query(
        `update public.gyms set cac_number = 'RC7654321' where id = $1`, [IDS.gymA],
      ).then((r) => r.rowCount));
      expect(rowCount).toBe(1);
    });

    it('the service role still reads every column', async () => {
      const rows = await withSession({ role: 'service_role' }, async (c) =>
        (await c.query(`select * from public.gyms where id = $1`, [IDS.gymA])).rows);
      expect(rows[0]).toMatchObject({ paystack_subaccount_code: 'ACCT_gymA' });
    });

    it('the column grant matches lib/gym-columns.ts exactly', async () => {
      const granted = await asSuperuser(async (c) => (await c.query<{ column_name: string }>(
        `select column_name from information_schema.column_privileges
         where table_schema = 'public' and table_name = 'gyms' and grantee = 'authenticated' and privilege_type = 'SELECT'`,
      )).rows.map((r) => r.column_name).sort());
      expect(granted).toEqual(GYM_COLUMNS.split(', ').sort());
      const all = await asSuperuser(async (c) => (await c.query<{ column_name: string }>(
        `select column_name from information_schema.columns where table_schema = 'public' and table_name = 'gyms'`,
      )).rows.map((r) => r.column_name).sort());
      expect([...granted, ...PRIVATE_COLUMNS, ...GYM_BILLING_COLUMNS].sort()).toEqual(all);
    });
  });
});
