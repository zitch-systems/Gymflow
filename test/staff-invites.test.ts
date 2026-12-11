import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { asSuperuser, withSession } from './db';
import { IDS, seed } from './seed';
import { hashInviteToken, newInviteToken } from '@/lib/staff-invites';

// 20261211180000_staff_invites.sql — Add staff for an existing account is a
// pending invite the account holder accepts, not a link staff write for them.

const MANAGER_A = 'e1111111-1111-1111-1111-111111111111';
const FRONT_DESK_A = 'e2222222-2222-2222-2222-222222222222';
const INVITEE = 'e3333333-3333-3333-3333-333333333333'; // existing account, no gym
const OTHER = 'e4444444-4444-4444-4444-444444444444'; // someone else, signed in
const UNCONFIRMED = 'e5555555-5555-5555-5555-555555555555';
const ADMIN = 'e6666666-6666-6666-6666-666666666666';

const INVITEE_EMAIL = 'invitee@example.com';

type Err = { code?: string; message?: string };
async function attempt(fn: () => Promise<unknown>): Promise<Err | null> {
  try { await fn(); return null; } catch (e) { return e as Err; }
}

// Insert an invite as the superuser (the action writes it under the manager's
// RLS; that path is covered separately below). Returns the raw token.
async function invite(opts: { gym?: string; email?: string; role?: string; expiresIn?: string; revoked?: boolean } = {}): Promise<{ id: string; token: string }> {
  const token = newInviteToken();
  const id = await asSuperuser(async (c) => {
    await c.query(
      `update public.staff_invites set revoked_at = now() where gym_id = $1 and email = $2 and accepted_at is null and revoked_at is null`,
      [opts.gym ?? IDS.gymA, opts.email ?? INVITEE_EMAIL],
    );
    const { rows } = await c.query<{ id: string }>(
      `insert into public.staff_invites (gym_id, email, full_name, role, invited_by, token_hash, created_at, expires_at, revoked_at)
       values ($1, $2, 'Invited Person', $3::public.user_role, $4, $5,
               now() - interval '1 day', now() + ($6)::interval, case when $7 then now() end)
       returning id`,
      [opts.gym ?? IDS.gymA, opts.email ?? INVITEE_EMAIL, opts.role ?? 'instructor', MANAGER_A, hashInviteToken(token), opts.expiresIn ?? '6 days', opts.revoked ?? false],
    );
    return rows[0].id;
  });
  return { id, token };
}

async function accept(c: import('pg').PoolClient, token: string) {
  const { rows } = await c.query<{ r: { status: string; gym_id?: string; role?: string } }>(`select public.accept_staff_invite($1) as r`, [token]);
  return rows[0].r;
}

describe('staff invites', () => {
  beforeAll(async () => {
    await seed();
    await asSuperuser(async (c) => {
      for (const [id, email, confirmed] of [
        [MANAGER_A, 'mgr.invites@example.com', true], [FRONT_DESK_A, 'desk.invites@example.com', true],
        [INVITEE, INVITEE_EMAIL, true], [OTHER, 'other@example.com', true],
        [UNCONFIRMED, 'unconfirmed@example.com', false], [ADMIN, 'ops.invites@example.com', true],
      ] as const) {
        await c.query(
          `insert into auth.users (id, email, email_confirmed_at) values ($1, $2, case when $3 then now() end) on conflict (id) do nothing`,
          [id, email, confirmed],
        );
      }
      await c.query(
        `insert into public.gym_staff_links (gym_id, user_id, role, is_active)
         values ($1, $2, 'manager', true), ($1, $3, 'front_desk', true)
         on conflict do nothing`,
        [IDS.gymA, MANAGER_A, FRONT_DESK_A],
      );
      await c.query(`delete from public.platform_admins where user_id = $1`, [ADMIN]);
      await c.query(`insert into public.platform_admins (user_id, name, email) values ($1, 'Ops', 'ops.invites@example.com')`, [ADMIN]);
    });
  });

  beforeEach(async () => {
    await asSuperuser((c) => c.query(`delete from public.staff_invites`));
  });

  describe('table access', () => {
    it('anon has no grant on the table and cannot run the accept function', async () => {
      await withSession({ role: 'anon' }, async (c) => {
        await expect(c.query(`select count(*) from public.staff_invites`)).rejects.toThrow(/permission denied/i);
      });
      await withSession({ role: 'anon' }, async (c) => {
        await expect(c.query(`select public.accept_staff_invite('x')`)).rejects.toThrow(/permission denied/i);
      });
      const grants = await asSuperuser(async (c) => (await c.query(
        `select privilege_type from information_schema.role_table_grants where table_schema = 'public' and table_name = 'staff_invites' and grantee = 'anon'`,
      )).rows);
      expect(grants).toEqual([]);
    });

    it('owner and manager see their own gym’s invites; front desk, other gyms and the invitee do not', async () => {
      await invite();
      await invite({ gym: IDS.gymB, email: 'someone.b@example.com' });
      const seen = async (uid: string) => withSession({ role: 'authenticated', uid }, async (c) =>
        (await c.query<{ gym_id: string }>(`select gym_id from public.staff_invites order by gym_id`)).rows.map((r) => r.gym_id));
      expect(await seen(IDS.ownerA)).toEqual([IDS.gymA]);
      expect(await seen(MANAGER_A)).toEqual([IDS.gymA]);
      expect(await seen(IDS.ownerB)).toEqual([IDS.gymB]);
      expect(await seen(FRONT_DESK_A)).toEqual([]);
      expect(await seen(INVITEE)).toEqual([]);
      expect(await seen(ADMIN)).toEqual([IDS.gymA, IDS.gymB]);
    });

    it('an unverified (password-only) manager session sees nothing', async () => {
      await invite();
      const rows = await withSession({ role: 'authenticated', uid: MANAGER_A, verified: false }, async (c) =>
        (await c.query(`select id from public.staff_invites`)).rows);
      expect(rows).toEqual([]);
    });

    it('token_hash is not readable by staff', async () => {
      await invite();
      const err = await withSession({ role: 'authenticated', uid: MANAGER_A }, (c) => attempt(() => c.query(`select token_hash from public.staff_invites`)));
      expect(err?.code).toBe('42501');
    });

    it('a manager can create an invite for their gym (the action’s shape)', async () => {
      const rowCount = await withSession({ role: 'authenticated', uid: MANAGER_A }, async (c) => (await c.query(
        `insert into public.staff_invites (gym_id, email, full_name, role, invited_by, token_hash, expires_at)
         values ($1, $2, 'X', 'instructor', $3, $4, now() + interval '7 days')`,
        [IDS.gymA, INVITEE_EMAIL, MANAGER_A, hashInviteToken(newInviteToken())],
      )).rowCount);
      expect(rowCount).toBe(1);
    });

    it('nobody else can create one, for another gym, or on someone else’s name', async () => {
      const ins = (gym: string, by: string) => `insert into public.staff_invites (gym_id, email, role, invited_by, token_hash)
        values ('${gym}', 'x@example.com', 'instructor', '${by}', '${hashInviteToken(newInviteToken())}')`;
      for (const [uid, gym, by] of [
        [FRONT_DESK_A, IDS.gymA, FRONT_DESK_A],
        [IDS.ownerB, IDS.gymA, IDS.ownerB],
        [MANAGER_A, IDS.gymB, MANAGER_A],
        [MANAGER_A, IDS.gymA, IDS.ownerA],
        [INVITEE, IDS.gymA, INVITEE],
      ] as const) {
        const err = await withSession({ role: 'authenticated', uid }, (c) => attempt(() => c.query(ins(gym, by))));
        expect(err?.code, `${uid} → ${gym}`).toBe('42501');
      }
    });

    it('staff cannot pre-accept or mint an owner invite', async () => {
      const err = await withSession({ role: 'authenticated', uid: IDS.ownerA }, (c) => attempt(() => c.query(
        `insert into public.staff_invites (gym_id, email, role, invited_by, token_hash, accepted_at, accepted_by)
         values ($1, $2, 'instructor', $3, $4, now(), $5)`,
        [IDS.gymA, INVITEE_EMAIL, IDS.ownerA, hashInviteToken(newInviteToken()), INVITEE],
      )));
      expect(err?.code).toBe('42501');
      const owner = await withSession({ role: 'authenticated', uid: IDS.ownerA }, (c) => attempt(() => c.query(
        `insert into public.staff_invites (gym_id, email, role, invited_by, token_hash) values ($1, $2, 'gym_owner', $3, $4)`,
        [IDS.gymA, INVITEE_EMAIL, IDS.ownerA, hashInviteToken(newInviteToken())],
      )));
      expect(owner?.code).toBe('23514');
    });

    it('a manager can revoke their gym’s open invite; other gyms cannot, and only revocation is editable', async () => {
      const { id } = await invite();
      const other = await withSession({ role: 'authenticated', uid: IDS.ownerB }, async (c) => (await c.query(
        `update public.staff_invites set revoked_at = now(), revoked_by = $2 where id = $1`, [id, IDS.ownerB],
      )).rowCount);
      expect(other).toBe(0);
      const roleEdit = await withSession({ role: 'authenticated', uid: MANAGER_A }, (c) => attempt(() => c.query(
        `update public.staff_invites set role = 'manager' where id = $1`, [id],
      )));
      expect(roleEdit?.code).toBe('42501');
      const mine = await withSession({ role: 'authenticated', uid: MANAGER_A }, async (c) => (await c.query(
        `update public.staff_invites set revoked_at = now(), revoked_by = $2 where id = $1`, [id, MANAGER_A],
      )).rowCount);
      expect(mine).toBe(1);
    });

    it('one open invite per address per gym', async () => {
      await invite();
      const err = await asSuperuser((c) => attempt(() => c.query(
        `insert into public.staff_invites (gym_id, email, role, token_hash) values ($1, $2, 'instructor', $3)`,
        [IDS.gymA, INVITEE_EMAIL, hashInviteToken(newInviteToken())],
      )));
      expect(err?.code).toBe('23505');
    });
  });

  describe('accept_staff_invite', () => {
    it('the invited account accepts: staff link, profile gym and role, invite closed — in one go', async () => {
      const { id, token } = await invite({ role: 'front_desk' });
      const out = await withSession({ role: 'authenticated', uid: INVITEE }, async (c) => {
        const r = await accept(c, token);
        const link = (await c.query(`select role::text, is_active from public.gym_staff_links where gym_id = $1 and user_id = $2`, [IDS.gymA, INVITEE])).rows;
        return { r, link };
      });
      expect(out.r.status).toBe('accepted');
      expect(out.link).toEqual([{ role: 'front_desk', is_active: true }]);
      // withSession rolled back; check the side effects in a committed run.
      await withSession({ role: 'authenticated', uid: INVITEE, commit: true }, (c) => accept(c, token));
      const after = await asSuperuser(async (c) => ({
        profile: (await c.query(`select gym_id, role from public.profiles where id = $1`, [INVITEE])).rows[0],
        invite: (await c.query(`select accepted_by, accepted_at is not null as accepted from public.staff_invites where id = $1`, [id])).rows[0],
      }));
      expect(after.profile).toEqual({ gym_id: IDS.gymA, role: 'staff' });
      expect(after.invite).toEqual({ accepted_by: INVITEE, accepted: true });
      // Accepting twice is harmless.
      const again = await withSession({ role: 'authenticated', uid: INVITEE }, (c) => accept(c, token));
      expect(again.status).toBe('already_accepted');
      await asSuperuser(async (c) => {
        await c.query(`delete from public.gym_staff_links where user_id = $1`, [INVITEE]);
        await c.query(`update public.profiles set gym_id = null, role = 'member' where id = $1`, [INVITEE]);
      });
    });

    it('someone signed in with a different address cannot accept it', async () => {
      const { token } = await invite();
      const out = await withSession({ role: 'authenticated', uid: OTHER }, async (c) => ({
        r: await accept(c, token),
        links: (await c.query(`select 1 from public.gym_staff_links where user_id = $1`, [OTHER])).rowCount,
      }));
      expect(out).toEqual({ r: { status: 'wrong_email' }, links: 0 });
    });

    it('the manager who sent it cannot accept it for the invitee', async () => {
      const { token } = await invite();
      const r = await withSession({ role: 'authenticated', uid: MANAGER_A }, (c) => accept(c, token));
      expect(r.status).toBe('wrong_email');
    });

    it('an unconfirmed sign-in address cannot accept', async () => {
      const { token } = await invite({ email: 'unconfirmed@example.com' });
      const r = await withSession({ role: 'authenticated', uid: UNCONFIRMED }, (c) => accept(c, token));
      expect(r.status).toBe('unconfirmed_email');
    });

    it('matches the address case-insensitively', async () => {
      const { token } = await invite();
      await asSuperuser((c) => c.query(`update auth.users set email = 'Invitee@Example.com' where id = $1`, [INVITEE]));
      try {
        const r = await withSession({ role: 'authenticated', uid: INVITEE }, (c) => accept(c, token));
        expect(r.status).toBe('accepted');
      } finally {
        await asSuperuser((c) => c.query(`update auth.users set email = $2 where id = $1`, [INVITEE, INVITEE_EMAIL]));
      }
    });

    it('expired, revoked, unknown and malformed tokens do nothing', async () => {
      const expired = await invite({ expiresIn: '-1 hour' });
      const expiredR = await withSession({ role: 'authenticated', uid: INVITEE }, (c) => accept(c, expired.token));
      expect(expiredR.status).toBe('expired');

      const revoked = await invite({ revoked: true });
      const revokedR = await withSession({ role: 'authenticated', uid: INVITEE }, (c) => accept(c, revoked.token));
      expect(revokedR.status).toBe('revoked');

      for (const t of [newInviteToken(), 'short', '']) {
        const r = await withSession({ role: 'authenticated', uid: INVITEE }, (c) => accept(c, t));
        expect(r.status).toBe('not_found');
      }
      const links = await asSuperuser(async (c) => (await c.query(`select 1 from public.gym_staff_links where user_id = $1`, [INVITEE])).rowCount);
      expect(links).toBe(0);
    });

    it('a used invite cannot be replayed by another account', async () => {
      const { token } = await invite();
      await withSession({ role: 'authenticated', uid: INVITEE, commit: true }, (c) => accept(c, token));
      try {
        const r = await withSession({ role: 'authenticated', uid: OTHER }, (c) => accept(c, token));
        expect(r.status).toBe('used');
      } finally {
        await asSuperuser(async (c) => {
          await c.query(`delete from public.gym_staff_links where user_id = $1`, [INVITEE]);
          await c.query(`update public.profiles set gym_id = null, role = 'member' where id = $1`, [INVITEE]);
        });
      }
    });

    it('a profile in another gym keeps its gym; the staff link still lands', async () => {
      const { token } = await invite({ email: 'memberb@example.com', role: 'instructor' });
      await asSuperuser((c) => c.query(`update auth.users set email_confirmed_at = now() where id = $1`, [IDS.memberB]));
      const out = await withSession({ role: 'authenticated', uid: IDS.memberB }, async (c) => ({
        r: await accept(c, token),
        profile: (await c.query(`select gym_id, role from public.profiles where id = $1`, [IDS.memberB])).rows[0],
        link: (await c.query(`select role::text from public.gym_staff_links where gym_id = $1 and user_id = $2`, [IDS.gymA, IDS.memberB])).rows,
      }));
      expect(out.r.status).toBe('accepted');
      expect(out.profile).toEqual({ gym_id: IDS.gymB, role: 'member' });
      expect(out.link).toEqual([{ role: 'instructor' }]);
    });

    it('reactivates a suspended staff link with the invited role', async () => {
      await asSuperuser((c) => c.query(
        `insert into public.gym_staff_links (gym_id, user_id, role, is_active) values ($1, $2, 'instructor', false)`,
        [IDS.gymA, INVITEE],
      ));
      try {
        const { token } = await invite({ role: 'manager' });
        const link = await withSession({ role: 'authenticated', uid: INVITEE }, async (c) => {
          expect((await accept(c, token)).status).toBe('accepted');
          return (await c.query(`select role::text, is_active from public.gym_staff_links where gym_id = $1 and user_id = $2`, [IDS.gymA, INVITEE])).rows;
        });
        expect(link).toEqual([{ role: 'manager', is_active: true }]);
      } finally {
        await asSuperuser((c) => c.query(`delete from public.gym_staff_links where user_id = $1`, [INVITEE]));
      }
    });

    it('never rewrites the gym owner’s link', async () => {
      const { token } = await invite({ email: 'ownera@example.com', role: 'instructor' });
      await asSuperuser((c) => c.query(`update auth.users set email_confirmed_at = now() where id = $1`, [IDS.ownerA]));
      const out = await withSession({ role: 'authenticated', uid: IDS.ownerA }, async (c) => ({
        r: await accept(c, token),
        roles: (await c.query(`select role::text from public.gym_staff_links where gym_id = $1 and user_id = $2`, [IDS.gymA, IDS.ownerA])).rows,
      }));
      expect(out.r.status).toBe('already_owner');
      expect(out.roles).toEqual([{ role: 'gym_owner' }]);
    });

    it('needs a signed-in caller', async () => {
      const { token } = await invite();
      const err = await withSession({ role: 'authenticated' }, (c) => attempt(() => accept(c, token)));
      expect(err?.code).toBe('42501');
    });

    it('staff still cannot link the invitee directly while the invite is pending', async () => {
      await invite();
      const err = await withSession({ role: 'authenticated', uid: MANAGER_A }, (c) => attempt(() => c.query(
        `insert into public.gym_staff_links (gym_id, user_id, role, is_active) values ($1, $2, 'instructor', true)`,
        [IDS.gymA, INVITEE],
      )));
      expect(err?.code).toBe('42501');
    });
  });
});
