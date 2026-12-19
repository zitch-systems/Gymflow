import { beforeAll, describe, expect, it } from 'vitest';
import { withSession } from './db';
import { IDS, seed } from './seed';

// Audit O8. A gym_backup_jobs row queued while the gym was eligible stayed in
// the queue forever once the owner turned backups off or the gym was
// suspended: the claim skips such gyms, so nothing ever took or removed the
// row, and backupQueueHealth reported the queue as 48+ hours overdue on every
// worker pass. enqueue_due_gym_backup_jobs (run at the start of each pass) now
// drops waiting rows whose gym the claim would never take.

beforeAll(async () => { await seed(); });

async function run(setup: string, params: unknown[]) {
  return withSession({ role: 'service_role' }, async (c) => {
    await c.query('reset role');
    await c.query(`select set_config('request.jwt.claims', '{"role":"service_role"}', true)`);
    await c.query(setup, params);
    await c.query(`delete from public.gym_backup_jobs where gym_id = $1`, [IDS.gymA]);
    await c.query(
      `insert into public.gym_backup_jobs (gym_id, due_at, status)
       values ($1, now() - interval '5 days', 'queued')`,
      [IDS.gymA],
    );
    await c.query('set local role service_role');
    await c.query('select public.enqueue_due_gym_backup_jobs()');
    const { rows } = await c.query(
      `select status from public.gym_backup_jobs where gym_id = $1`,
      [IDS.gymA],
    );
    return rows.map((r) => r.status as string);
  });
}

describe('backup queue drops rows the claim would never take', () => {
  it('drops a queued row once the gym turns backups off', async () => {
    expect(await run(`update public.gyms set backup_frequency = 'off' where id = $1`, [IDS.gymA])).toEqual([]);
  });

  it('drops a queued row once the gym is suspended', async () => {
    expect(await run(
      `update public.gyms set backup_frequency = 'daily', status = 'suspended' where id = $1`,
      [IDS.gymA],
    )).toEqual([]);
  });

  it('keeps the row for a gym that is still eligible', async () => {
    expect(await run(
      `update public.gyms set backup_frequency = 'daily', status = 'active' where id = $1`,
      [IDS.gymA],
    )).toEqual(['queued']);
  });
});
