import { readdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { PoolClient } from 'pg';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { asSuperuser, withSession } from './db';
import { fakeDb } from './fake-supabase';
import { seed } from './seed';

// A free trial is the whole of Growth. The gym's plan says so while the trial
// runs, and goes back to what the gym paid for, or Starter, when it is over. So
// every place that asks "can this gym use this?" gets the right answer.

const memory = fakeDb();
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => memory.client }));
vi.mock('@/lib/auth/dal', () => ({ requirePlatformAdmin: async () => ({ id: 'operator' }) }));
vi.mock('@/lib/audit', () => ({ logAudit: vi.fn() }));
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }));

import { GET } from '@/app/api/cron/trials/route';
import { provisionGym } from '@/lib/actions/onboard';
import { extendGymTrial, setGymSubscription } from '@/lib/actions/platform-gym';
import { featuresFor, gymHasFeature } from '@/lib/entitlements';
import { handlePlatformEvent } from '@/lib/platform-fulfill';
import { gymBillingState, isBlocked } from '@/lib/platform-plans';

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

describe('changing a trial ourselves', () => {
  const id = '11111111-1111-4111-8111-111111111111';
  const put = (gym: Gym) => { memory.tables.gyms = [{ id, name: 'Iron Temple', status: 'active', ...gym }]; };
  const now = () => memory.tables.gyms[0] as Gym;
  const extend = async (gym: Gym) => {
    put(gym);
    expect(await extendGymTrial({ ok: false, error: null }, form({ gymId: id, days: '7' }))).toMatchObject({ ok: true });
    return now();
  };

  it.each(['trial', 'past_due', 'cancelled'])('gives a gym everything when its trial is extended (it was: %s)', async (status) => {
    const gym = await extend({ subscription_plan: 'starter', subscription_status: status, trial_ends_at: daysFromNow(-2) });
    expect(gymBillingState(gym)).toBe('trial');
    expect(missing(gym)).toEqual([]);
  });

  it('leaves a paying gym on the plan it pays for', async () => {
    const gym = await extend({ subscription_plan: 'starter', subscription_status: 'active', trial_ends_at: daysFromNow(-2) });
    expect(gym).toMatchObject({ subscription_plan: 'starter', subscription_status: 'active' });
  });

  it.each([
    ['trial', 'growth'],
    ['active', 'starter'],
    ['cancelled', 'starter'],
  ])('saves the plan picked by hand, except in a trial (%s)', async (status, plan) => {
    put({ subscription_plan: 'starter', subscription_status: 'past_due', trial_ends_at: daysFromNow(5) });
    expect(await setGymSubscription({ ok: false, error: null }, form({ gymId: id, plan: 'starter', status }))).toMatchObject({ ok: true });
    expect(now()).toMatchObject({ subscription_plan: plan, subscription_status: status });
  });
});

// We extend the trial of a gym whose card has failed, and Paystack tries that
// card again the next day.
describe('news of the subscription a gym had before its trial', () => {
  const hear = async (event: string, gym: Gym) => {
    memory.tables.gyms = [{ id: 'gym', name: 'Iron Temple', paystack_subscription_code: 'SUB_old', ...gym }];
    expect(await handlePlatformEvent({ event, data: { subscription_code: 'SUB_old' } })).toEqual({ ok: true, handled: true });
    return memory.tables.gyms[0] as Gym;
  };
  const EVENTS = [['invoice.payment_failed', 'past_due'], ['subscription.disable', 'cancelled'], ['subscription.not_renew', 'cancelled']];

  it.each(EVENTS)('doesn’t end the trial (%s)', async (event) => {
    const gym = await hear(event, { subscription_plan: 'growth', subscription_status: 'trial', trial_ends_at: daysFromNow(5) });
    expect(gymBillingState(gym)).toBe('trial');
    expect(missing(gym)).toEqual([]);
  });

  it.each(EVENTS)('counts again once the trial is over (%s)', async (event, status) => {
    expect(await hear(event, { subscription_plan: 'growth', subscription_status: 'trial', trial_ends_at: daysFromNow(-1) }))
      .toMatchObject({ subscription_status: status });
  });

  it.each(EVENTS)('counts for a gym that started paying before its trial was over (%s)', async (event, status) => {
    expect(await hear(event, { subscription_plan: 'growth', subscription_status: 'active', trial_ends_at: daysFromNow(5) }))
      .toMatchObject({ subscription_status: status });
  });
});

describe('keeping a gym’s plan in step with its trial', () => {
  /** `paid`: the plans it has paid for, oldest first. `until`: when the time it
   *  paid for is up. `then`: the plan it should be on. */
  type Kind = { plan: string | null; status: string | null; ends: string | null; paid?: string[]; until?: string; then: string };
  const GYMS: Record<string, Kind> = {
    'trial running': { plan: 'growth', status: 'trial', ends: '1 second', then: 'growth' },
    'trial running, with no end': { plan: 'growth', status: 'trial', ends: null, then: 'growth' },
    'trial running, on Starter': { plan: 'starter', status: 'trial', ends: '5 days', then: 'growth' },
    'trial running, with no end, on Starter': { plan: 'starter', status: 'trial', ends: null, then: 'growth' },
    'trial running, with no plan': { plan: null, status: null, ends: '5 days', then: 'growth' },
    'trial running, paid for Starter before': { plan: 'starter', status: 'trial', ends: '5 days', paid: ['starter'], then: 'growth' },

    'trial just over': { plan: 'growth', status: 'trial', ends: '-1 second', then: 'starter' },
    'trial long over, status never set': { plan: 'growth', status: null, ends: '-40 days', then: 'starter' },
    'trial over, already on Starter': { plan: 'starter', status: 'trial', ends: '-1 day', then: 'starter' },
    'trial over, paid for Starter before': { plan: 'growth', status: 'trial', ends: '-1 day', paid: ['growth', 'starter'], then: 'starter' },
    'trial over, paid for Growth before': { plan: 'growth', status: 'trial', ends: '-1 day', paid: ['starter', 'growth'], then: 'growth' },
    // Scale became Growth. Payments from before that still say Scale.
    'trial over, paid for Scale before': { plan: 'growth', status: 'trial', ends: '-1 day', paid: ['starter', 'scale'], then: 'growth' },
    'trial over, with paid time left': { plan: 'growth', status: 'trial', ends: '-1 day', paid: ['starter'], until: '20 days', then: 'starter' },

    'never paid, cancelled by hand': { plan: 'growth', status: 'cancelled', ends: '5 days', then: 'starter' },
    'never paid, past due by hand': { plan: 'growth', status: 'past_due', ends: '-1 day', then: 'starter' },
    'paid for Growth, then cancelled': { plan: 'growth', status: 'cancelled', ends: '-40 days', paid: ['growth'], then: 'growth' },
    'paid for Growth, then a payment failed': { plan: 'growth', status: 'past_due', ends: '-40 days', paid: ['growth'], then: 'growth' },
    // We gave them Growth for a month, and then their old subscription closed.
    // The email about that says nothing goes before the month is up.
    'given Growth, then cancelled': { plan: 'growth', status: 'cancelled', ends: '-40 days', paid: ['starter'], until: '20 days', then: 'growth' },
    'given Growth, then a payment failed': { plan: 'growth', status: 'past_due', ends: '-40 days', paid: ['starter'], until: '20 days', then: 'growth' },
    'given Growth, then cancelled, month up': { plan: 'growth', status: 'cancelled', ends: '-40 days', paid: ['starter'], until: '-1 second', then: 'starter' },
    'given Growth, then a payment failed, month up': { plan: 'growth', status: 'past_due', ends: '-40 days', paid: ['starter'], until: '-1 second', then: 'starter' },

    'pays for Growth': { plan: 'growth', status: 'active', ends: '-40 days', paid: ['growth'], then: 'growth' },
    'pays for Starter, from inside its trial': { plan: 'starter', status: 'active', ends: '5 days', paid: ['starter'], then: 'starter' },
    'given Growth by us': { plan: 'growth', status: 'active', ends: '-40 days', then: 'growth' },
  };
  const names = Object.keys(GYMS);
  const should = Object.fromEntries(names.map((name) => [name, GYMS[name].then]));
  const wrong = names.filter((name) => GYMS[name].plan !== GYMS[name].then);
  type Saved = Gym & { name: string; subscription_current_period_end: string | null; now: string };

  /** Runs with one gym of each kind, then takes them all away again. */
  async function withGyms(work: (c: PoolClient, read: () => Promise<Record<string, Saved>>) => Promise<void>) {
    await asSuperuser(async (c) => {
      await c.query('begin');
      try {
        for (const [name, gym] of Object.entries(GYMS)) {
          const { rows: [{ id }] } = await c.query(
            `insert into public.gyms (name, slug, subscription_plan, subscription_status, trial_ends_at, subscription_current_period_end)
             values ($1, $2, $3, $4, now() + $5::interval, now() + $6::interval) returning id`,
            [name, `kind-${name.toLowerCase().replace(/[^a-z]+/g, '-')}`, gym.plan, gym.status, gym.ends, gym.until ?? null],
          );
          for (const [n, plan] of [...(gym.paid ?? []), 'failed'].entries()) {
            // Everyone also has a newer payment that failed, for the other plan.
            const failed = plan === 'failed';
            await c.query(
              `insert into public.platform_payments (gym_id, plan, payment_status, billing_period_start, billing_period_end, created_at)
               values ($1, $2, $3, current_date - 60, current_date - 30, now() - interval '60 days' + $4 * interval '1 day')`,
              [id, failed ? (gym.then === 'growth' ? 'starter' : 'growth') : plan, failed ? 'failed' : 'successful', n],
            );
          }
        }
        await work(c, async () => Object.fromEntries((await c.query(
          `select name, subscription_plan, subscription_status, trial_ends_at, subscription_current_period_end, now()
             from public.gyms where slug like 'kind-%'`,
        )).rows.map((row) => [row.name, row])));
      } finally {
        await c.query('rollback');
      }
    });
  }
  const run = async (c: PoolClient) => (await c.query('select public.sync_trial_plans() as changed')).rows[0].changed;
  const plans = (gyms: Record<string, Saved>) => Object.fromEntries(names.map((name) => [name, gyms[name].subscription_plan]));

  beforeAll(async () => {
    await seed();
    // The sample gyms are on a trial as well, and would be counted.
    await asSuperuser((c) => c.query('select public.sync_trial_plans()'));
  });

  it('puts every gym on the plan it should have', async () => {
    await withGyms(async (c, read) => {
      await c.query('set local role service_role');
      expect(await run(c)).toBe(wrong.length);
      await c.query('reset role');
      const after = await read();
      expect(plans(after)).toEqual(should);
      // The database and the app have to agree on which trials are running.
      const state = (name: string) => gymBillingState(after[name], new Date(after[name].now).getTime());
      const trials = names.filter((name) => state(name) === 'trial');
      expect(trials).toEqual(names.filter((name) => name.startsWith('trial running')));
      for (const name of trials) expect(missing(after[name]), name).toEqual([]);
      // And on which gyms are locked: nobody loses a feature before that.
      const lost = names.filter((name) => GYMS[name].plan === 'growth' && after[name].subscription_plan !== 'growth');
      expect(lost.filter((name) => !isBlocked(state(name)))).toEqual([]);
    });
  });

  it('writes each change down, once', async () => {
    await withGyms(async (c) => {
      await run(c);
      expect(await run(c)).toBe(0);
      const { rows } = await c.query(
        `select g.name, a.action, a.table_name, a.record_id = g.id as names_the_gym, a.new_values ->> 'subscription_plan' as plan
           from public.audit_logs a join public.gyms g on g.id = a.gym_id where g.slug like 'kind-%'`);
      expect(rows.sort((x, y) => names.indexOf(x.name) - names.indexOf(y.name))).toEqual(wrong.map((name) => ({
        name, action: should[name] === 'growth' ? 'gym_trial_started' : 'gym_trial_ended',
        table_name: 'gyms', names_the_gym: true, plan: should[name],
      })));
    });
  });

  // Their welcome email already said that every feature is on.
  it('reaches gyms that were on a trial before this existed', async () => {
    const folder = resolve(__dirname, '../supabase/migrations');
    const file = readdirSync(folder).find((name) => name.endsWith('_trial_includes_growth.sql'));
    expect(file).toBeDefined();
    await withGyms(async (c, read) => {
      await c.query(readFileSync(resolve(folder, file!), 'utf8'));
      expect(plans(await read())).toEqual(should);
    });
  });
});

describe('GET /api/cron/trials', () => {
  const call = (secret = 'expected-secret') => GET(new Request('https://gymflow.example/api/cron/trials', { headers: { authorization: `Bearer ${secret}` } }));
  const job = () => memory.tables.operational_job_state[0];

  beforeEach(() => {
    vi.stubEnv('CRON_SECRET', 'expected-secret');
    memory.functions.sync_trial_plans = () => 2;
  });

  it('does nothing for a caller without the secret', async () => {
    expect((await call('guess')).status).toBe(401);
    expect(memory.calls).toEqual([]);
  });

  it('says how many gyms it put on another plan', async () => {
    const response = await call();
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true, changed: 2 });
    expect(job()).toMatchObject({ job_name: 'free_trials', consecutive_failures: 0, last_error: null });
  });

  it('fails when the plans can’t be changed, and says why', async () => {
    memory.fail('sync_trial_plans', 'rpc', { message: 'permission denied' });
    const response = await call();
    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({ ok: false, error: 'free trial job failed' });
    expect(job()).toMatchObject({ consecutive_failures: 1, last_error: 'keeping plans in step with trials: permission denied' });
  });
});

describe('the database', () => {
  it.each([
    ['sync_trial_plans()', 0],
    ['plan_after_trial(gen_random_uuid())', 'starter'],
  ])('lets nobody but our own jobs call %s', async (call, answer) => {
    const run = (role: 'anon' | 'authenticated' | 'service_role') => withSession({ role }, async (c) => {
      try { return (await c.query(`select public.${call} as answer`)).rows[0].answer; } catch (e) { return (e as { code?: string }).code; }
    });
    expect(await run('anon')).toBe('42501');
    expect(await run('authenticated')).toBe('42501');
    expect(await run('service_role')).toBe(answer);
  });
});
