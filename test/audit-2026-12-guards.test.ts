import { beforeAll, describe, expect, it } from 'vitest';
import { asSuperuser, withSession } from './db';
import { IDS, seed } from './seed';

// Regression tests for the 2026-12-11 audit fixes:
//   20261211120000_profile_email_identity.sql
//   20261211120100_staff_money_write_guards.sql

const MANAGER_A = 'e1111111-1111-1111-1111-111111111111';
const ATTACKER = 'e2222222-2222-2222-2222-222222222222';

describe('2026-12 audit guards', () => {
  beforeAll(async () => {
    await seed();
    await asSuperuser(async (c) => {
      await c.query(`insert into auth.users (id, email) values ($1, 'managerA@example.com'), ($2, 'attacker@example.com') on conflict (id) do nothing`, [MANAGER_A, ATTACKER]);
      await c.query(
        `insert into public.gym_staff_links (gym_id, user_id, role, is_active) values ($1, $2, 'manager', true) on conflict do nothing`,
        [IDS.gymA, MANAGER_A],
      );
    });
  });

  describe('profiles.email is not self-editable', () => {
    it('a user cannot plant someone else’s address on their own profile', async () => {
      await withSession({ role: 'authenticated', uid: ATTACKER }, async (c) => {
        await expect(c.query(`update public.profiles set email = 'new.hire@gym-b.example' where id = $1`, [ATTACKER]))
          .rejects.toThrow(/row-level security/i);
      });
    });

    it('other self-service profile edits still work', async () => {
      await withSession({ role: 'authenticated', uid: ATTACKER }, async (c) => {
        const { rowCount } = await c.query(`update public.profiles set phone = '08000000000' where id = $1`, [ATTACKER]);
        expect(rowCount).toBe(1);
      });
    });

    it('account lookup by email reads auth.users and is service-role only', async () => {
      await asSuperuser((c) => c.query(`update public.profiles set email = 'decoy@example.com' where id = $1`, [ATTACKER]));
      await withSession({ role: 'service_role' }, async (c) => {
        const { rows } = await c.query(`select public.auth_user_id_for_email('  ATTACKER@example.com ') as id`);
        expect(rows[0].id).toBe(ATTACKER);
        const decoy = await c.query(`select public.auth_user_id_for_email('decoy@example.com') as id`);
        expect(decoy.rows[0].id).toBeNull();
      });
      await withSession({ role: 'authenticated', uid: ATTACKER }, async (c) => {
        await expect(c.query(`select public.auth_user_id_for_email('managerA@example.com')`))
          .rejects.toThrow(/permission denied/i);
      });
    });
  });

  describe('gym payout accounts are owner-written', () => {
    const INSERT = `insert into public.gym_payout_accounts
      (gym_id, bank_name, bank_code, account_number, account_name, is_active, verified, paystack_subaccount_code)
      values ($1, 'GTBank', '058', '0123456789', 'X', false, true, 'ACCT_attacker')`;

    it('a manager can read but not write them', async () => {
      await withSession({ role: 'authenticated', uid: MANAGER_A }, async (c) => {
        await expect(c.query(INSERT, [IDS.gymA])).rejects.toThrow(/row-level security/i);
      });
      await asSuperuser((c) => c.query(INSERT.replace('ACCT_attacker', 'ACCT_owner'), [IDS.gymA]));
      await withSession({ role: 'authenticated', uid: MANAGER_A }, async (c) => {
        const { rows } = await c.query(`select id from public.gym_payout_accounts where gym_id = $1`, [IDS.gymA]);
        expect(rows.length).toBeGreaterThan(0);
        const upd = await c.query(`update public.gym_payout_accounts set paystack_subaccount_code = 'ACCT_x' where gym_id = $1`, [IDS.gymA]);
        expect(upd.rowCount).toBe(0);
      });
    });

    it('the owner still can', async () => {
      await withSession({ role: 'authenticated', uid: IDS.ownerA }, async (c) => {
        const { rowCount } = await c.query(INSERT, [IDS.gymA]);
        expect(rowCount).toBe(1);
      });
    });
  });

  // 20261222090000_payout_transfer_reference.sql. The reference decides whether
  // a payout may be sent again from GymFlow's balance, so nobody signed in to
  // the app may set, change or clear it.
  describe('a payout’s transfer reference is written by the server only', () => {
    const COACH_A = 'e3333333-3333-3333-3333-333333333333';
    beforeAll(() => asSuperuser(async (c) => {
      await c.query(`insert into auth.users (id, email) values ($1, 'coachGuard@example.com') on conflict (id) do nothing`, [COACH_A]);
      await c.query(`insert into public.gym_staff_links (gym_id, user_id, role, is_active) values ($1, $2, 'instructor', true) on conflict do nothing`, [IDS.gymA, COACH_A]);
    }));

    it('an instructor’s request cannot arrive with one', async () => {
      await withSession({ role: 'authenticated', uid: COACH_A }, async (c) => {
        const { rows } = await c.query(
          `insert into public.instructor_payouts (gym_id, instructor_id, amount, status, paystack_transfer_reference)
           values ($1, $2, 1000, 'requested', 'payout-forged') returning paystack_transfer_reference`, [IDS.gymA, COACH_A],
        );
        expect(rows[0].paystack_transfer_reference).toBeNull();
      });
    });

    it('staff cannot change it, and can still leave a note', async () => {
      const id = await asSuperuser(async (c) => (await c.query<{ id: string }>(
        `insert into public.instructor_payouts (gym_id, instructor_id, amount, status, paystack_transfer_reference)
         values ($1, $2, 1000, 'approved', 'payout-real') returning id`, [IDS.gymA, COACH_A],
      )).rows[0].id);
      for (const value of [`'payout-forged'`, 'null']) {
        await withSession({ role: 'authenticated', uid: IDS.ownerA }, async (c) => {
          await expect(c.query(`update public.instructor_payouts set paystack_transfer_reference = ${value} where id = $1`, [id]))
            .rejects.toThrow(/cannot be changed/i);
        });
      }
      await withSession({ role: 'authenticated', uid: IDS.ownerA }, async (c) => {
        expect((await c.query(`update public.instructor_payouts set notes = 'ok' where id = $1`, [id])).rowCount).toBe(1);
      });
      await asSuperuser((c) => c.query(`delete from public.instructor_payouts where id = $1`, [id]));
    });
  });

  describe('freeze clock', () => {
    async function activeSub(): Promise<string> {
      return asSuperuser(async (c) => {
        await c.query(`delete from public.member_subscriptions where member_id = $1`, [IDS.memberA]);
        return (await c.query<{ id: string }>(
        `insert into public.member_subscriptions (gym_id, member_id, start_date, end_date, status)
         values ($1, $2, current_date - 10, current_date + 20, 'active') returning id`,
        [IDS.gymA, IDS.memberA],
      )).rows[0].id;
      });
    }

    it('staff cannot backdate paused_at to manufacture freeze credit', async () => {
      const id = await activeSub();
      await withSession({ role: 'authenticated', uid: IDS.ownerA }, async (c) => {
        await expect(c.query(
          `update public.member_subscriptions set status = 'paused', paused_at = now() - interval '30 days',
             pause_start = current_date - 30 where id = $1`, [id],
        )).rejects.toThrow(/backdated/i);
      });
    });

    it('a freeze that starts now is still allowed', async () => {
      const id = await activeSub();
      await withSession({ role: 'authenticated', uid: IDS.ownerA }, async (c) => {
        const { rowCount } = await c.query(
          `update public.member_subscriptions set status = 'paused', paused_at = now(),
             pause_start = current_date, pause_end = current_date + 7 where id = $1`, [id],
        );
        expect(rowCount).toBe(1);
      });
    });
  });

  it('pricing_plans runs with the caller’s privileges', async () => {
    const { rows } = await asSuperuser((c) => c.query(
      `select reloptions from pg_class where oid = 'public.pricing_plans'::regclass`,
    ));
    expect(rows[0].reloptions).toContain('security_invoker=on');
  });
});
