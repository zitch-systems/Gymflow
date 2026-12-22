import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { asSuperuser, withSession } from './db';
import { IDS, seed } from './seed';

// gym_payout_accounts (20260713_gym_payout_accounts.sql): multiple payout
// accounts per gym with exactly one active, managed self-service by the gym's
// own owner/manager. Covers:
//   - owner/manager of the gym can insert their own accounts (RLS allow)
//   - the partial unique index enforces at most ONE active account per gym
//   - many INACTIVE accounts are allowed alongside the single active one
//   - a plain member cannot write, and another gym's owner cannot read or
//     write this gym's accounts (tenant isolation)

async function countFor(gymId: string) {
  return asSuperuser(async (c) => {
    const { rows } = await c.query<{ total: string; active: string }>(
      `select count(*)::int total, count(*) filter (where is_active)::int active
         from public.gym_payout_accounts where gym_id = $1`, [gymId]);
    return { total: Number(rows[0].total), active: Number(rows[0].active) };
  });
}

const INSERT = `insert into public.gym_payout_accounts
  (gym_id, bank_name, bank_code, account_number, account_name, is_active)
  values ($1, $2, $3, $4, $5, $6)`;

// The account in use is also copied to the gym's own row, which is what every
// checkout reads. public.use_payout_account changes both in one step.
describe('public.use_payout_account', () => {
  const A = 'd1111111-1111-4111-8111-111111111111';
  const B = 'd2222222-2222-4222-8222-222222222222';
  const FOREIGN = 'd3333333-3333-4333-8333-333333333333';
  const MANAGER = 'a3333333-3333-4333-8333-333333333333';
  type Who = Parameters<typeof withSession>[0];
  const OWNER: Who = { role: 'authenticated', uid: IDS.ownerA, commit: true };

  const use = (who: Who, to: string | null, remove: string | null = null, gym: string = IDS.gymA) =>
    withSession(who, (c) => c.query('select public.use_payout_account($1, $2, $3)', [gym, to, remove]));
  const state = () => asSuperuser(async (c) => {
    const accounts = await c.query(`select id, is_active from public.gym_payout_accounts where gym_id = $1 order by id`, [IDS.gymA]);
    const gym = await c.query(
      `select bank_name, bank_code, account_number, account_name, paystack_subaccount_code, payouts_locked from public.gyms where id = $1`, [IDS.gymA]);
    return { active: accounts.rows.filter((r) => r.is_active).map((r) => r.id), saved: accounts.rows.map((r) => r.id), gym: gym.rows[0] };
  });
  const ROW_B = {
    bank_name: 'Bank B', bank_code: '058', account_number: '0000000002', account_name: 'Name B',
    paystack_subaccount_code: 'ACCT_B', payouts_locked: true,
  };
  const NONE = {
    bank_name: null, bank_code: null, account_number: null, account_name: null,
    paystack_subaccount_code: null, payouts_locked: false,
  };

  beforeAll(async () => {
    await seed();
    await asSuperuser(async (c) => {
      await c.query(`insert into auth.users (id, email) values ($1, 'managerA@example.com')`, [MANAGER]);
      await c.query(`insert into public.gym_staff_links (gym_id, user_id, role, is_active) values ($1, $2, 'manager', true)`, [IDS.gymA, MANAGER]);
    });
  });
  beforeEach(async () => {
    await asSuperuser(async (c) => {
      await c.query('delete from public.gym_payout_accounts');
      for (const [id, gym, n, active] of [[A, IDS.gymA, 'A', true], [B, IDS.gymA, 'B', false], [FOREIGN, IDS.gymB, 'C', false]] as const) {
        await c.query(
          `insert into public.gym_payout_accounts (id, gym_id, bank_name, bank_code, account_number, account_name, is_active, paystack_subaccount_code)
           values ($1, $2, $3, '058', $4, $5, $6, $7)`,
          [id, gym, `Bank ${n}`, `000000000${'ABC'.indexOf(n) + 1}`, `Name ${n}`, active, `ACCT_${n}`]);
      }
      await c.query(`update public.gyms set bank_name = null, bank_code = null, account_number = null, account_name = null,
        paystack_subaccount_code = null, payouts_locked = false where id = $1`, [IDS.gymA]);
    });
  });

  it('lets the owner switch, and copies the new account to the gym', async () => {
    await use(OWNER, B);
    expect(await state()).toEqual({ active: [B], saved: [A, B], gym: ROW_B });
    // The same again changes nothing.
    await use(OWNER, B);
    expect((await state()).active).toEqual([B]);
  });

  it('removes one account and puts another in its place', async () => {
    await use(OWNER, B, A);
    expect(await state()).toEqual({ active: [B], saved: [B], gym: ROW_B });
  });

  it('disconnects the gym when the last account goes', async () => {
    await use(OWNER, B, A);
    await use(OWNER, null, B);
    expect(await state()).toEqual({ active: [], saved: [], gym: NONE });
  });

  it('works for the server, which has no person signed in', async () => {
    await use({ role: 'service_role', commit: true }, B);
    expect(await state()).toMatchObject({ active: [B], gym: ROW_B });
  });

  it.each([
    ['another gym’s account', FOREIGN, null],
    ['an account that has gone', 'd9999999-9999-4999-8999-999999999999', null],
    ['another gym’s account to remove', B, FOREIGN],
    // It is deleted first, so there is nothing left to use.
    ['the account it is removing', A, A],
  ])('changes nothing when given %s', async (_what, to, remove) => {
    const before = await state();
    await expect(use(OWNER, to, remove)).rejects.toMatchObject({ code: 'P0002', message: 'That payout account is no longer saved' });
    expect(await state()).toEqual(before);
  });

  it.each([
    ['a manager', { role: 'authenticated', uid: MANAGER, commit: true } as Who],
    ['another gym’s owner', { role: 'authenticated', uid: IDS.ownerB, commit: true } as Who],
    ['a member', { role: 'authenticated', uid: IDS.memberA, commit: true } as Who],
    ['an owner who hasn’t entered their emailed code', { ...OWNER, verified: false } as Who],
    ['a visitor', { role: 'anon', commit: true } as Who],
  ])('refuses %s', async (_who, who) => {
    const before = await state();
    await expect(use(who, B)).rejects.toMatchObject({ code: '42501' });
    expect(await state()).toEqual(before);
  });
});

describe('gym_payout_accounts', () => {
  beforeAll(async () => { await seed(); });
  beforeEach(async () => {
    await asSuperuser((c) => c.query(`delete from public.gym_payout_accounts`));
  });

  it('gym owner can add a payout account for their own gym', async () => {
    await withSession({ role: 'authenticated', uid: IDS.ownerA, commit: true }, async (c) => {
      const { rowCount } = await c.query(INSERT, [IDS.gymA, 'GTBank', '058', '0123456789', 'Gym A', true]);
      expect(rowCount).toBe(1);
    });
    expect(await countFor(IDS.gymA)).toEqual({ total: 1, active: 1 });
  });

  it('enforces at most one ACTIVE account per gym (partial unique index)', async () => {
    await asSuperuser((c) => c.query(INSERT, [IDS.gymA, 'GTBank', '058', '0000000001', 'A', true]));
    await withSession({ role: 'authenticated', uid: IDS.ownerA }, async (c) => {
      await expect(
        c.query(INSERT, [IDS.gymA, 'UBA', '033', '0000000002', 'B', true]),
      ).rejects.toThrow(/unique|duplicate/i);
    });
  });

  it('allows many inactive accounts alongside the single active one', async () => {
    await withSession({ role: 'authenticated', uid: IDS.ownerA, commit: true }, async (c) => {
      await c.query(INSERT, [IDS.gymA, 'GTBank', '058', '0000000001', 'A', true]);
      await c.query(INSERT, [IDS.gymA, 'UBA', '033', '0000000002', 'B', false]);
      await c.query(INSERT, [IDS.gymA, 'Zenith', '057', '0000000003', 'C', false]);
    });
    expect(await countFor(IDS.gymA)).toEqual({ total: 3, active: 1 });
  });

  it('a plain member cannot add a payout account', async () => {
    await withSession({ role: 'authenticated', uid: IDS.memberA }, async (c) => {
      await expect(
        c.query(INSERT, [IDS.gymA, 'GTBank', '058', '0123456789', 'X', true]),
      ).rejects.toThrow(/row-level security/i);
    });
  });

  it("another gym's owner cannot add an account to this gym", async () => {
    await withSession({ role: 'authenticated', uid: IDS.ownerB }, async (c) => {
      await expect(
        c.query(INSERT, [IDS.gymA, 'GTBank', '058', '0123456789', 'X', true]),
      ).rejects.toThrow(/row-level security/i);
    });
  });

  it("another gym's owner cannot read this gym's accounts (tenant isolation)", async () => {
    await asSuperuser((c) => c.query(INSERT, [IDS.gymA, 'GTBank', '058', '0000000009', 'A', true]));
    await withSession({ role: 'authenticated', uid: IDS.ownerB }, async (c) => {
      const { rows } = await c.query(`select id from public.gym_payout_accounts where gym_id = $1`, [IDS.gymA]);
      expect(rows).toHaveLength(0);
    });
  });
});
