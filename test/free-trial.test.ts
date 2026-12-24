import { readdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { PoolClient } from 'pg';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { asSuperuser, withSession } from './db';
import { fakeDb } from './fake-supabase';
import { seed } from './seed';

// A free trial is the whole of Growth. The gym's plan says so from its first
// day, and goes back to Starter if the trial ends without a payment, so every
// place that asks "can this gym use this?" gets the right answer.

const memory = fakeDb();
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => memory.client }));
vi.mock('@/lib/auth/dal', () => ({ requirePlatformAdmin: async () => ({ id: 'operator' }) }));
vi.mock('@/lib/audit', () => ({ logAudit: vi.fn() }));
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }));

import { GET } from '@/app/api/cron/trials/route';
import { provisionGym } from '@/lib/actions/onboard';
import { extendGymTrial } from '@/lib/actions/platform-gym';
import { featuresFor, gymHasFeature } from '@/lib/entitlements';
import { gymBillingState } from '@/lib/platform-plans';

type Gym = { subscription_plan: string | null; subscription_status: string | null; trial_ends_at: string | null };
/** The Growth features a gym can't use. */
const missing = (gym: unknown) => featuresFor('growth').filter((f) => !gymHasFeature(gym as Gym, f));
const form = (values: Record<string, string>) => {
  const data = new FormData();
  for (const [name, value] of Object.entries(values)) data.set(name, value);
  return data;
};
const DAY = 86_400_000;
const daysFromNow = (n: number) => new Date(Date.now() + n * DAY).toISOString();

beforeEach(() => {
  memory.reset();
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

describe('starting a trial', () => {
  it('gives a gym we add ourselves everything in Growth', async () => {
    memory.tables.platform_settings = [{ default_commission_pct: '5.00', default_trial_days: 14 }];
    memory.tables.profiles = [{ id: 'ada', gym_id: null }];
    memory.functions.auth_user_id_for_email = () => 'ada';
    const added = await provisionGym({ ok: false, error: null }, form({
      name: 'Iron Temple', slug: 'iron-temple', city: 'Lagos', owner_name: 'Ada Bello', owner_email: 'ada@example.com',
    }));
    expect(added).toMatchObject({ ok: true, error: null });
    const [gym] = memory.tables.gyms;
    expect(gymBillingState(gym as Gym)).toBe('trial');
    expect(missing(gym)).toEqual([]);
  });
});

describe('extending a trial', () => {
  const id = '11111111-1111-4111-8111-111111111111';
  const extend = async (gym: Gym) => {
    memory.tables.gyms = [{ id, name: 'Iron Temple', status: 'active', ...gym }];
    expect(await extendGymTrial({ ok: false, error: null }, form({ gymId: id, days: '7' }))).toMatchObject({ ok: true });
    return memory.tables.gyms[0] as Gym;
  };

  it('gives a gym whose trial had ended everything back', async () => {
    const gym = await extend({ subscription_plan: 'starter', subscription_status: 'trial', trial_ends_at: daysFromNow(-2) });
    expect(gymBillingState(gym)).toBe('trial');
    expect(missing(gym)).toEqual([]);
  });

  it('leaves a paying gym on the plan it pays for', async () => {
    const gym = await extend({ subscription_plan: 'starter', subscription_status: 'active', trial_ends_at: daysFromNow(-2) });
    expect(gym).toMatchObject({ subscription_plan: 'starter', subscription_status: 'active' });
  });
});

describe('ending a trial', () => {
  type Kind = { plan: string | null; status: string | null; ends: string | null };
  const GYMS: Record<string, Kind> = {
    'trial just over': { plan: 'growth', status: 'trial', ends: '-1 second' },
    'trial long over, status never set': { plan: 'growth', status: null, ends: '-40 days' },
    'trial still running': { plan: 'growth', status: 'trial', ends: '1 second' },
    'trial with no end': { plan: 'growth', status: 'trial', ends: null },
    'trial over, already on Starter': { plan: 'starter', status: 'trial', ends: '-1 day' },
    'pays for Growth': { plan: 'growth', status: 'active', ends: '-40 days' },
    'pays for Starter, inside its trial': { plan: 'starter', status: 'active', ends: '5 days' },
    'payment failed': { plan: 'growth', status: 'past_due', ends: '-40 days' },
    'cancelled': { plan: 'growth', status: 'cancelled', ends: '-40 days' },
    'on Starter in a running trial': { plan: 'starter', status: 'trial', ends: '5 days' },
    'no plan in a running trial': { plan: null, status: null, ends: '5 days' },
  };
  type Saved = Gym & { name: string; now: string };

  /** Runs with one gym of each kind, then takes them all away again. */
  async function withGyms(work: (c: PoolClient, read: () => Promise<Record<string, Saved>>) => Promise<void>) {
    await asSuperuser(async (c) => {
      await c.query('begin');
      try {
        for (const [name, gym] of Object.entries(GYMS)) {
          await c.query(
            `insert into public.gyms (name, slug, subscription_plan, subscription_status, trial_ends_at)
             values ($1, $2, $3, $4, now() + $5::interval)`,
            [name, `kind-${name.toLowerCase().replace(/[^a-z]+/g, '-')}`, gym.plan, gym.status, gym.ends],
          );
        }
        await work(c, async () => Object.fromEntries((await c.query(
          `select name, subscription_plan, subscription_status, trial_ends_at, now() from public.gyms where slug like 'kind-%'`,
        )).rows.map((row) => [row.name, row])));
      } finally {
        await c.query('rollback');
      }
    });
  }
  const changed = (before: Record<string, Saved>, after: Record<string, Saved>) =>
    Object.keys(before).filter((name) => before[name].subscription_plan !== after[name].subscription_plan);

  beforeAll(async () => {
    await seed();
    await asSuperuser((c) => c.query('delete from public.audit_logs'));
  });

  it('puts the gym back on Starter, and touches nobody else', async () => {
    await withGyms(async (c, read) => {
      const before = await read();
      await c.query('set local role service_role');
      expect((await c.query('select public.end_finished_trials() as ended')).rows[0].ended).toBe(2);
      await c.query('reset role');
      const after = await read();
      expect(changed(before, after)).toEqual(['trial just over', 'trial long over, status never set']);
      // The database and the app have to agree on what an ended trial is.
      expect(Object.values(before).filter((g) => g.subscription_plan === 'growth'
        && gymBillingState(g, new Date(g.now).getTime()) === 'trial_expired').map((g) => g.name)).toEqual(changed(before, after));
      for (const name of changed(before, after)) {
        expect(after[name].subscription_plan, name).toBe('starter');
        expect(missing(after[name]).length, name).toBeGreaterThan(0);
      }
    });
  });

  it('writes each one down, once', async () => {
    await withGyms(async (c) => {
      await c.query('select public.end_finished_trials()');
      expect((await c.query('select public.end_finished_trials() as ended')).rows[0].ended).toBe(0);
      const { rows } = await c.query(
        `select g.name, a.table_name, a.record_id = g.id as names_the_gym, a.old_values, a.new_values ->> 'subscription_plan' as plan
           from public.audit_logs a join public.gyms g on g.id = a.gym_id where a.action = 'gym_trial_ended' order by g.name`);
      expect(rows).toEqual(['trial just over', 'trial long over, status never set'].map((name) => ({
        name, table_name: 'gyms', names_the_gym: true, old_values: { subscription_plan: 'growth' }, plan: 'starter',
      })));
    });
  });

  // Their welcome email already said that every feature is on.
  it('reaches gyms that were on a trial before this existed', async () => {
    const folder = resolve(__dirname, '../supabase/migrations');
    const file = readdirSync(folder).find((name) => name.endsWith('_trial_includes_growth.sql'));
    expect(file).toBeDefined();
    await withGyms(async (c, read) => {
      const before = await read();
      await c.query(readFileSync(resolve(folder, file!), 'utf8'));
      const after = await read();
      expect(changed(before, after)).toEqual(['on Starter in a running trial', 'no plan in a running trial']);
      for (const name of changed(before, after)) expect(missing(after[name]), name).toEqual([]);
    });
  });
});

describe('GET /api/cron/trials', () => {
  const call = (secret = 'expected-secret') => GET(new Request('https://gymflow.example/api/cron/trials', { headers: { authorization: `Bearer ${secret}` } }));
  const job = () => memory.tables.operational_job_state[0];

  beforeEach(() => {
    vi.stubEnv('CRON_SECRET', 'expected-secret');
    memory.functions.end_finished_trials = () => 2;
  });

  it('does nothing for a caller without the secret', async () => {
    expect((await call('guess')).status).toBe(401);
    expect(memory.calls).toEqual([]);
  });

  it('says how many trials it ended', async () => {
    const response = await call();
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true, ended: 2 });
    expect(job()).toMatchObject({ job_name: 'free_trials', consecutive_failures: 0, last_error: null });
  });

  it('fails when the trials can’t be ended, and says why', async () => {
    memory.fail('end_finished_trials', 'rpc', { message: 'permission denied' });
    const response = await call();
    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({ ok: false, error: 'free trial job failed' });
    expect(job()).toMatchObject({ consecutive_failures: 1, last_error: 'ending finished trials: permission denied' });
  });
});

describe('the database', () => {
  it('lets nobody but the job end trials', async () => {
    const run = (role: 'anon' | 'authenticated' | 'service_role') => withSession({ role }, async (c) => {
      try { return (await c.query('select public.end_finished_trials() as ended')).rows[0].ended; } catch (e) { return (e as { code?: string }).code; }
    });
    expect(await run('anon')).toBe('42501');
    expect(await run('authenticated')).toBe('42501');
    expect(await run('service_role')).toBe(0);
  });
});
