import { beforeAll, describe, expect, it } from 'vitest';
import { asSuperuser, withSession } from './db';
import { IDS, seed } from './seed';

// Regression tests for 20261212100000_platform_audit_fixes.sql.

const MANAGER_A = 'e1111111-1111-1111-1111-111111111111';
const INSTRUCTOR_A = 'e2222222-2222-2222-2222-222222222222';
const DESK_A = 'e3333333-3333-3333-3333-333333333333';
const INVITEE = 'e4444444-4444-4444-4444-444444444444';
const TOKEN = 'platform-audit-invite-token-0001';

describe('platform audit database fixes', () => {
  beforeAll(async () => {
    await seed();
    await asSuperuser(async (c) => {
      await c.query(
        `insert into auth.users (id, email, email_confirmed_at) values
           ($1, 'pa-mgr@example.com', now()), ($2, 'pa-coach@example.com', now()),
           ($3, 'pa-desk@example.com', now()), ($4, 'pa-invitee@example.com', now())
         on conflict (id) do nothing`,
        [MANAGER_A, INSTRUCTOR_A, DESK_A, INVITEE],
      );
      for (const [user, role] of [[MANAGER_A, 'manager'], [INSTRUCTOR_A, 'instructor'], [DESK_A, 'front_desk']] as const) {
        await c.query(
          `insert into public.gym_staff_links (gym_id, user_id, role, is_active) values ($1, $2, $3, true) on conflict do nothing`,
          [IDS.gymA, user, role],
        );
      }
      await c.query(
        `insert into public.gym_ai_settings (gym_id, provider_slug, enabled, tokens_used_this_month)
         select $1, slug, false, 500 from public.ai_providers order by sort_order limit 1
         on conflict (gym_id) do update set tokens_used_this_month = 500`,
        [IDS.gymA],
      );
    });
  });

  describe('platform-owned gym columns', () => {
    const PLATFORM_ONLY: Array<[string, string]> = [
      ['subscription_status', `'active'`],
      ['subscription_plan', `'pro'`],
      ['trial_ends_at', `now() + interval '10 years'`],
      ['platform_commission_pct', `0`],
      ['legacy_full_access', `not legacy_full_access`],
      ['subscription_current_period_end', `now() + interval '10 years'`],
      ['paystack_subscription_code', `'SUB_forged'`],
    ];

    it('refuses the gym owner on every billing, commission and entitlement column', async () => {
      for (const [col, value] of PLATFORM_ONLY) {
        await withSession({ role: 'authenticated', uid: IDS.ownerA }, async (c) => {
          await expect(
            c.query(`update public.gyms set ${col} = ${value} where id = $1`, [IDS.gymA]),
            col,
          ).rejects.toThrow(/Only GymFlow can change this field/);
        });
      }
    });

    it('refuses a suspended gym’s owner reactivating it', async () => {
      await withSession({ role: 'authenticated', uid: IDS.ownerA }, async (c) => {
        await expect(
          c.query(`update public.gyms set status = 'suspended' where id = $1`, [IDS.gymA]),
        ).rejects.toThrow(/Only GymFlow can change this field/);
      });
    });

    it('still lets the owner and a manager edit ordinary settings', async () => {
      for (const uid of [IDS.ownerA, MANAGER_A]) {
        await withSession({ role: 'authenticated', uid }, async (c) => {
          const r = await c.query(`update public.gyms set tagline = 'Stronger every day' where id = $1`, [IDS.gymA]);
          expect(r.rowCount).toBe(1);
        });
      }
    });

    it('keeps the payout subaccount owner-only', async () => {
      await withSession({ role: 'authenticated', uid: IDS.ownerA }, async (c) => {
        const r = await c.query(`update public.gyms set paystack_subaccount_code = 'ACCT_owner' where id = $1`, [IDS.gymA]);
        expect(r.rowCount).toBe(1);
      });
      await withSession({ role: 'authenticated', uid: MANAGER_A }, async (c) => {
        await expect(
          c.query(`update public.gyms set paystack_subaccount_code = 'ACCT_mgr' where id = $1`, [IDS.gymA]),
        ).rejects.toThrow(/Only the gym owner or a platform admin/);
      });
    });

    it('leaves the service role free to write billing state', async () => {
      await withSession({ role: 'service_role' }, async (c) => {
        const r = await c.query(`update public.gyms set subscription_status = subscription_status, trial_ends_at = now() where id = $1`, [IDS.gymA]);
        expect(r.rowCount).toBe(1);
      });
    });
  });

  describe('AI usage counters', () => {
    it('cannot be reset or raised by the owner or a manager', async () => {
      for (const uid of [IDS.ownerA, MANAGER_A]) {
        await withSession({ role: 'authenticated', uid }, async (c) => {
          await expect(
            c.query(`update public.gym_ai_settings set tokens_used_this_month = 0 where gym_id = $1`, [IDS.gymA]),
          ).rejects.toThrow(/permission denied/i);
        });
        await withSession({ role: 'authenticated', uid }, async (c) => {
          await expect(
            c.query(`delete from public.gym_ai_settings where gym_id = $1`, [IDS.gymA]),
          ).rejects.toThrow(/permission denied/i);
        });
      }
    });

    it('can still be read by staff and written by the service role', async () => {
      await withSession({ role: 'authenticated', uid: MANAGER_A }, async (c) => {
        const r = await c.query(`select tokens_used_this_month from public.gym_ai_settings where gym_id = $1`, [IDS.gymA]);
        expect(r.rows[0].tokens_used_this_month).toBe(500);
      });
      await withSession({ role: 'service_role' }, async (c) => {
        const r = await c.query(`update public.gym_ai_settings set tokens_used_this_month = 501 where gym_id = $1`, [IDS.gymA]);
        expect(r.rowCount).toBe(1);
      });
    });
  });

  describe('reporting RPCs', () => {
    it('refuse an instructor', async () => {
      await withSession({ role: 'authenticated', uid: INSTRUCTOR_A }, async (c) => {
        await expect(c.query(`select public.gym_reporting_summary($1)`, [IDS.gymA])).rejects.toThrow(/restricted to verified gym staff/);
      });
      await withSession({ role: 'authenticated', uid: INSTRUCTOR_A }, async (c) => {
        await expect(c.query(`select public.gym_member_roster($1)`, [IDS.gymA])).rejects.toThrow(/restricted to verified gym staff/);
      });
    });

    it('still answer admin-console staff', async () => {
      for (const uid of [IDS.ownerA, MANAGER_A, DESK_A]) {
        await withSession({ role: 'authenticated', uid }, async (c) => {
          expect((await c.query(`select public.gym_reporting_summary($1) as s`, [IDS.gymA])).rows[0].s).toBeTruthy();
          expect((await c.query(`select public.gym_member_roster($1) as r`, [IDS.gymA])).rows[0].r).toBeTruthy();
        });
      }
    });

    it('refuse staff of another gym', async () => {
      await withSession({ role: 'authenticated', uid: IDS.ownerB }, async (c) => {
        await expect(c.query(`select public.gym_reporting_summary($1)`, [IDS.gymA])).rejects.toThrow(/restricted to verified gym staff/);
      });
    });
  });

  it('accepting an invite works when the invitee already holds two links at the gym', async () => {
    await asSuperuser(async (c) => {
      await c.query(
        `insert into public.gym_staff_links (gym_id, user_id, role, is_active, created_at) values
           ($1, $2, 'instructor', true, now() - interval '2 days'),
           ($1, $2, 'front_desk', false, now() - interval '1 day')
         on conflict do nothing`,
        [IDS.gymA, INVITEE],
      );
      await c.query(
        `insert into public.staff_invites (gym_id, email, role, token_hash, invited_by, expires_at)
         values ($1, 'pa-invitee@example.com', 'front_desk', encode(sha256(convert_to($2, 'UTF8')), 'hex'), $3, now() + interval '1 day')`,
        [IDS.gymA, TOKEN, IDS.ownerA],
      );
    });
    await withSession({ role: 'authenticated', uid: INVITEE }, async (c) => {
      const r = await c.query(`select public.accept_staff_invite($1) as out`, [TOKEN]);
      expect(r.rows[0].out.status).toBe('accepted');
      const links = await c.query(
        `select role, is_active from public.gym_staff_links where gym_id = $1 and user_id = $2 order by role`,
        [IDS.gymA, INVITEE],
      );
      expect(links.rows).toEqual(expect.arrayContaining([{ role: 'front_desk', is_active: true }]));
    });
  });
});
