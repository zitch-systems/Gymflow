import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { PoolClient } from 'pg';
import { beforeAll, describe, expect, it } from 'vitest';
import { asSuperuser, withSession } from './db';
import { IDS, seed } from './seed';

// Regression tests for the follow-up fixes to the 2026-12-11 audit:
//   20261211150000_notification_and_pt_session_tenant_pins.sql
//   scripts/schema-fingerprint.sql (views, table/column/schema grants)

const MANAGER_A = 'f1111111-1111-1111-1111-111111111111';
const FRONT_DESK_A = 'f2222222-2222-2222-2222-222222222222';
const INSTRUCTOR_A = 'f3333333-3333-3333-3333-333333333333';
const STRANGER = 'f4444444-4444-4444-4444-444444444444';
const LAPSED_A = 'f5555555-5555-5555-5555-555555555555';

const NOTIFY = `insert into public.notifications (gym_id, user_id, type, channel, title, body)
  values ($1, $2, 'payment', 'in_app', 'Payment received', 'x')`;

describe('2026-12 audit policy fixes', () => {
  beforeAll(async () => {
    await seed();
    await asSuperuser(async (c) => {
      await c.query(
        `insert into auth.users (id, email) values
           ($1, 'mgrA@example.com'), ($2, 'deskA@example.com'), ($3, 'coachA@example.com'),
           ($4, 'stranger@example.com'), ($5, 'lapsedA@example.com')
         on conflict (id) do nothing`,
        [MANAGER_A, FRONT_DESK_A, INSTRUCTOR_A, STRANGER, LAPSED_A],
      );
      for (const [user, role] of [[MANAGER_A, 'manager'], [FRONT_DESK_A, 'front_desk'], [INSTRUCTOR_A, 'instructor']] as const) {
        await c.query(
          `insert into public.gym_staff_links (gym_id, user_id, role, is_active) values ($1, $2, $3, true) on conflict do nothing`,
          [IDS.gymA, user, role],
        );
      }
      await c.query(
        `insert into public.gym_member_links (gym_id, user_id, member_id, is_active, status)
         values ($1, $2, $2, false, 'inactive')`,
        [IDS.gymA, LAPSED_A],
      );
    });
  });

  describe('notif_insert_staff only reaches the gym’s own people', () => {
    it('staff can notify their own members, lapsed ones included (receipts, reminders)', async () => {
      for (const staff of [MANAGER_A, FRONT_DESK_A, IDS.ownerA]) {
        await withSession({ role: 'authenticated', uid: staff }, async (c) => {
          expect((await c.query(NOTIFY, [IDS.gymA, IDS.memberA])).rowCount).toBe(1);
          expect((await c.query(NOTIFY, [IDS.gymA, LAPSED_A])).rowCount).toBe(1);
        });
      }
    });

    it('a manager can notify the gym’s instructor (payout decisions)', async () => {
      await withSession({ role: 'authenticated', uid: MANAGER_A }, async (c) => {
        expect((await c.query(NOTIFY, [IDS.gymA, INSTRUCTOR_A])).rowCount).toBe(1);
      });
    });

    it('a staff-wide row with no recipient is still allowed', async () => {
      await withSession({ role: 'authenticated', uid: MANAGER_A }, async (c) => {
        expect((await c.query(NOTIFY, [IDS.gymA, null])).rowCount).toBe(1);
      });
    });

    it('staff cannot notify another gym’s member or an unrelated user under their gym', async () => {
      for (const target of [IDS.memberB, IDS.ownerB, STRANGER]) {
        await withSession({ role: 'authenticated', uid: MANAGER_A }, async (c) => {
          await expect(c.query(NOTIFY, [IDS.gymA, target])).rejects.toThrow(/row-level security/i);
        });
      }
    });

    it('staff cannot notify a member of a gym they do not work at', async () => {
      await withSession({ role: 'authenticated', uid: MANAGER_A }, async (c) => {
        await expect(c.query(NOTIFY, [IDS.gymB, IDS.memberB])).rejects.toThrow(/row-level security/i);
      });
    });

    it('a user can still write their own notification (booking, payout request)', async () => {
      await withSession({ role: 'authenticated', uid: IDS.memberA }, async (c) => {
        expect((await c.query(NOTIFY, [IDS.gymA, IDS.memberA])).rowCount).toBe(1);
      });
      await withSession({ role: 'authenticated', uid: INSTRUCTOR_A }, async (c) => {
        expect((await c.query(NOTIFY, [IDS.gymA, INSTRUCTOR_A])).rowCount).toBe(1);
      });
    });

    it('the recipient check is not a membership oracle for non-staff', async () => {
      await withSession({ role: 'authenticated', uid: IDS.memberB }, async (c) => {
        const { rows } = await c.query(`select private.notification_recipient_in_gym($1, $2) as ok`, [IDS.gymA, IDS.memberA]);
        expect(rows[0].ok).toBe(false);
      });
      await withSession({ role: 'anon' }, async (c) => {
        await expect(c.query(`select private.notification_recipient_in_gym($1, $2)`, [IDS.gymA, IDS.memberA]))
          .rejects.toThrow(/permission denied/i);
      });
    });

    it('service-role jobs are unaffected', async () => {
      await withSession({ role: 'service_role' }, async (c) => {
        expect((await c.query(NOTIFY, [IDS.gymA, STRANGER])).rowCount).toBe(1);
      });
    });
  });

  describe('instructor sessions stay where they were booked', () => {
    async function session(): Promise<string> {
      return asSuperuser(async (c) => (await c.query<{ id: string }>(
        `insert into public.instructor_sessions (gym_id, instructor_id, member_id, scheduled_at)
         values ($1, $2, $3, now() - interval '1 hour') returning id`,
        [IDS.gymA, INSTRUCTOR_A, IDS.memberA],
      )).rows[0].id);
    }

    it('the instructor can still mark attendance (markSession)', async () => {
      const id = await session();
      await withSession({ role: 'authenticated', uid: INSTRUCTOR_A }, async (c) => {
        const { rowCount } = await c.query(
          `update public.instructor_sessions set status = 'completed', marked_at = now()
           where id = $1 and instructor_id = $2 and gym_id = $3 and status <> 'cancelled'`,
          [id, INSTRUCTOR_A, IDS.gymA],
        );
        expect(rowCount).toBe(1);
      });
    });

    it.each([
      ['gym_id', `gym_id = '${IDS.gymB}'`],
      ['member_id', `member_id = '${IDS.memberB}'`],
      ['scheduled_at', `scheduled_at = scheduled_at - interval '40 days'`],
      ['duration_minutes', `duration_minutes = 600`],
    ])('the instructor cannot change %s', async (_col, set) => {
      const id = await session();
      await withSession({ role: 'authenticated', uid: INSTRUCTOR_A }, async (c) => {
        await expect(c.query(`update public.instructor_sessions set ${set}, status = 'completed' where id = $1`, [id]))
          .rejects.toThrow(/cannot be changed/i);
      });
    });

    it('an instructor can book a session only for a member of the gym', async () => {
      const INSERT = `insert into public.instructor_sessions (gym_id, instructor_id, member_id, scheduled_at)
        values ($1, $2, $3, now() + interval '1 day')`;
      await withSession({ role: 'authenticated', uid: INSTRUCTOR_A }, async (c) => {
        expect((await c.query(INSERT, [IDS.gymA, INSTRUCTOR_A, IDS.memberA])).rowCount).toBe(1);
        await expect(c.query(INSERT, [IDS.gymA, INSTRUCTOR_A, IDS.memberB])).rejects.toThrow(/member of this gym/i);
      });
    });

    it('the service role can still correct a session', async () => {
      const id = await session();
      await withSession({ role: 'service_role' }, async (c) => {
        const { rowCount } = await c.query(`update public.instructor_sessions set scheduled_at = now() where id = $1`, [id]);
        expect(rowCount).toBe(1);
      });
    });
  });

  describe('schema fingerprint covers views and grants', () => {
    // psql meta-commands are formatting only; the rest is plain SQL, so the
    // file runs as one multi-statement query.
    const FINGERPRINT_SQL = readFileSync(join(__dirname, '..', 'scripts', 'schema-fingerprint.sql'), 'utf8')
      .split('\n').filter((l) => !l.startsWith('\\')).join('\n');

    async function fingerprint(c: PoolClient): Promise<string[]> {
      const results = (await c.query(FINGERPRINT_SQL)) as unknown as { rows: { line: string }[] }[];
      return results.flatMap((r) => r.rows.map((row) => row.line));
    }

    it('is deterministic and each section is sorted', async () => {
      await asSuperuser(async (c) => {
        const a = await fingerprint(c);
        const b = await fingerprint(c);
        expect(a).toEqual(b);
        for (const prefix of ['TABLEGRANT ', 'COLUMNGRANT ', 'SCHEMAGRANT ', 'VIEW ']) {
          const section = a.filter((l) => l.startsWith(prefix));
          expect(section.length).toBeGreaterThan(0);
          expect([...section].sort((x, y) => (x < y ? -1 : x > y ? 1 : 0))).toEqual(section);
        }
      });
    });

    it('records the REVOKE-based protections and view options as they stand', async () => {
      await asSuperuser(async (c) => {
        const lines = await fingerprint(c);
        expect(lines).toContain('TABLEGRANT public.webhook_events anon=-');
        expect(lines).toContain('TABLEGRANT public.webhook_events authenticated=-');
        expect(lines).toContain('COLUMNGRANT public.notifications.is_read authenticated=UPDATE');
        expect(lines).toContain('COLUMNGRANT public.account_deletion_requests.status authenticated=SELECT');
        expect(lines).toContain('SCHEMAGRANT private anon=false');
        expect(lines.some((l) => /^VIEW public\.pricing_plans kind=view options=security_invoker=on [0-9a-f]{32}$/.test(l))).toBe(true);
        // The shadow follows live: baseline objects keep the dump's grants,
        // later tables get Supabase's default privileges.
        expect(lines).toContain('TABLEGRANT public.pricing_plans anon=SELECT');
        expect(lines).toContain('TABLEGRANT public.gym_zones authenticated=SELECT,INSERT,UPDATE,DELETE');
      });
    });

    it('anon holds no default grant on tables meant for signed-in users only', async () => {
      const lines = await asSuperuser(fingerprint);
      for (const table of ['checkin_codes', 'gym_payout_accounts', 'gym_backups']) {
        expect(lines).toContain(`TABLEGRANT public.${table} anon=-`);
        await withSession({ role: 'anon' }, async (c) => {
          await expect(c.query(`select count(*) from public.${table}`)).rejects.toThrow(/permission denied/i);
        });
      }
    });

    it('anon holds no UPDATE on notifications (live drift fixed in 20261211160000)', async () => {
      const lines = await asSuperuser(fingerprint);
      expect(lines).toContain('TABLEGRANT public.notifications anon=SELECT,INSERT,DELETE');
      await asSuperuser(async (c) => {
        const { rows } = await c.query(`select has_table_privilege('anon', 'public.notifications', 'UPDATE') as can`);
        expect(rows[0].can).toBe(false);
      });
    });

    it('records the 2026121117 open-item fixes', async () => {
      const lines = await asSuperuser(fingerprint);
      // account_deletion_events is append-only for the service role.
      expect(lines).toContain('TABLEGRANT public.account_deletion_events service_role=SELECT,INSERT');
      expect(lines).toContain('TABLEGRANT public.account_deletion_events authenticated=-');
      // Billing lifecycle columns left the end-user grant; the tier stayed.
      expect(lines).toContain('COLUMNGRANT public.gyms.subscription_plan authenticated=SELECT');
      for (const col of ['subscription_status', 'trial_ends_at', 'subscription_current_period_end', 'subscription_billing_cycle']) {
        expect(lines.filter((l) => l.startsWith(`COLUMNGRANT public.gyms.${col} `))).toEqual([]);
      }
      expect(lines).toContain('FUNCTIONGRANT public.gym_billing_status(p_gym_ids uuid[]) anon=false');
      expect(lines).toContain('FUNCTIONGRANT public.gym_billing_status(p_gym_ids uuid[]) authenticated=true');
      // Staff can no longer insert profiles; the self-insert policy is the only one.
      expect(lines.filter((l) => /^POLICY profiles\.\S+ cmd=INSERT /.test(l))).toEqual(['POLICY profiles.profiles_insert cmd=INSERT roles=authenticated']);
      expect(lines).toContain('POLICY notifications.notif_insert_self cmd=INSERT roles=authenticated');
    });

    it('changes when a grant is restored or a view loses security_invoker', async () => {
      await asSuperuser(async (c) => {
        await c.query('begin');
        try {
          const before = await fingerprint(c);
          await c.query(`grant select on public.webhook_events to anon`);
          await c.query(`grant update (title) on public.notifications to authenticated`);
          await c.query(`grant usage on schema private to anon`);
          await c.query(`alter view public.pricing_plans reset (security_invoker)`);
          const after = await fingerprint(c);
          const added = after.filter((l) => !before.includes(l));
          expect(added).toContain('TABLEGRANT public.webhook_events anon=SELECT');
          expect(added).toContain('COLUMNGRANT public.notifications.title authenticated=UPDATE');
          expect(added).toContain('SCHEMAGRANT private anon=true');
          expect(added.some((l) => l.startsWith('VIEW public.pricing_plans kind=view options=- '))).toBe(true);
        } finally {
          await c.query('rollback');
        }
      });
    });

    it('changes when a view’s query changes under the same name', async () => {
      await asSuperuser(async (c) => {
        await c.query('begin');
        try {
          await c.query(`create view public.fp_probe with (security_invoker = on) as select 1 as x`);
          const before = (await fingerprint(c)).filter((l) => l.startsWith('VIEW public.fp_probe '));
          await c.query(`create or replace view public.fp_probe with (security_invoker = on) as select 2 as x`);
          const after = (await fingerprint(c)).filter((l) => l.startsWith('VIEW public.fp_probe '));
          expect(before).toHaveLength(1);
          expect(after).toHaveLength(1);
          expect(after[0]).not.toBe(before[0]);
        } finally {
          await c.query('rollback');
        }
      });
    });
  });
});
