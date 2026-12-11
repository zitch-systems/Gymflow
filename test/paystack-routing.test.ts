import type { PoolClient } from 'pg';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { asSuperuser, withSession } from './db';
import { IDS, seed } from './seed';

const deps = vi.hoisted(() => ({ admin: null as unknown, failLookups: false }));
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => deps.admin }));

// Only the select/eq/limit chain the router uses, executed against the real
// migrations-built database as the service role.
function transport(c: PoolClient) {
  return {
    from(table: string) {
      let column = '';
      const where: string[] = [];
      const params: unknown[] = [];
      const b = {
        select(c: string) { column = c; return b; },
        eq(k: string, v: unknown) { params.push(v); where.push(`${k}=$${params.length}`); return b; },
        async limit(n: number) {
          if (deps.failLookups) return { data: null, error: { message: 'injected lookup failure' } };
          const sql = `select ${column} from public.${table} where ${where.join(' and ')} limit ${n}`;
          return { data: (await c.query(sql, params)).rows, error: null };
        },
      };
      return b;
    },
  };
}

const { routePaystackSubscriptionEvent } = await import('@/lib/paystack-routing');

const route = (event: Record<string, unknown>) => withSession({ role: 'service_role' }, async (c) => {
  deps.admin = transport(c);
  return routePaystackSubscriptionEvent(event);
});

const PLATFORM_PLAN = 'PLN_platform_growth_test';
const previousPlanEnv = process.env.PAYSTACK_PLAN_GROWTH;
process.env.PAYSTACK_PLAN_GROWTH = PLATFORM_PLAN;
afterAll(() => {
  if (previousPlanEnv === undefined) delete process.env.PAYSTACK_PLAN_GROWTH;
  else process.env.PAYSTACK_PLAN_GROWTH = previousPlanEnv;
});

// The owner of gym A also holds an auto-renew membership at gym A under the
// same email, so Paystack gave both mandates ONE customer.
beforeEach(async () => {
  deps.failLookups = false;
  await seed();
  await asSuperuser(async (c) => {
    await c.query(`update public.gyms set paystack_customer_code='CUS_shared', paystack_subscription_code='SUB_platform' where id=$1`, [IDS.gymA]);
    await c.query(`update public.member_subscriptions set paystack_customer_code='CUS_shared', paystack_subscription_code='SUB_member'
      where gym_id=$1 and member_id=$2`, [IDS.gymA, IDS.memberA]);
    await c.query(`update public.member_subscriptions set paystack_customer_code='CUS_member_only'
      where gym_id=$1 and member_id=$2`, [IDS.gymB, IDS.memberB]);
    await c.query(`update public.membership_plans set paystack_plan_code='PLN_member_week' where id=$1`, [IDS.planA]);
  });
});

const shared = { customer: { customer_code: 'CUS_shared' } };

describe('Paystack subscription routing with a customer shared by owner and member', () => {
  it('routes a metadata-less platform renewal by its platform plan code, not the shared customer', async () => {
    expect(await route({ event: 'charge.success', data: {
      ...shared, reference: 'r1', plan: { plan_code: PLATFORM_PLAN }, subscription: { subscription_code: 'SUB_unbound' },
    } })).toEqual({ kind: 'platform' });
  });

  it('routes a metadata-less member renewal by its member plan code', async () => {
    expect(await route({ event: 'charge.success', data: {
      ...shared, reference: 'r2', plan: { plan_code: 'PLN_member_week' },
    } })).toEqual({ kind: 'member' });
  });

  it('routes plan-less lifecycle events by the mandate they name', async () => {
    expect(await route({ event: 'invoice.payment_failed', data: { ...shared, subscription: { subscription_code: 'SUB_platform' } } }))
      .toEqual({ kind: 'platform' });
    expect(await route({ event: 'subscription.disable', data: { ...shared, subscription_code: 'SUB_member' } }))
      .toEqual({ kind: 'member' });
  });

  it('holds a shared-customer event it cannot attribute: retry while its mandate may still bind, dead-letter otherwise', async () => {
    expect(await route({ event: 'invoice.payment_failed', data: { ...shared, subscription: { subscription_code: 'SUB_new' } } }))
      .toMatchObject({ kind: 'ambiguous', permanent: false });
    expect(await route({ event: 'invoice.payment_failed', data: { ...shared } }))
      .toMatchObject({ kind: 'ambiguous', permanent: true });
  });

  it('still uses the customer code when only one flow knows that customer', async () => {
    expect(await route({ event: 'invoice.payment_failed', data: { customer: { customer_code: 'CUS_member_only' } } }))
      .toEqual({ kind: 'member' });
    await asSuperuser((c) => c.query(`update public.gyms set paystack_customer_code='CUS_owner_only' where id=$1`, [IDS.gymB]));
    expect(await route({ event: 'subscription.not_renew', data: { customer: { customer_code: 'CUS_owner_only' } } }))
      .toEqual({ kind: 'platform' });
  });

  it('honours our own metadata stamp first and leaves one-off charges alone', async () => {
    expect(await route({ event: 'subscription.create', data: { ...shared, metadata: { kind: 'member_subscription' } } }))
      .toEqual({ kind: 'member' });
    expect(await route({ event: 'charge.success', data: { ...shared, metadata: { kind: 'platform_subscription' } } }))
      .toEqual({ kind: 'platform' });
    expect(await route({ event: 'charge.success', data: { ...shared, metadata: { kind: 'membership_renewal' } } }))
      .toEqual({ kind: 'other' });
    expect(await route({ event: 'charge.success', data: { ...shared, reference: 'one-off' } }))
      .toEqual({ kind: 'other' });
  });

  it('defaults an event nobody recognises to the platform repair path, as before', async () => {
    expect(await route({ event: 'subscription.disable', data: { subscription_code: 'SUB_unknown', customer: { customer_code: 'CUS_unknown' } } }))
      .toEqual({ kind: 'platform' });
  });

  it('a failed lookup is retried rather than read as "no match"', async () => {
    deps.failLookups = true;
    await expect(route({ event: 'invoice.payment_failed', data: { ...shared, subscription_code: 'SUB_platform' } }))
      .rejects.toThrow('Paystack routing lookup failed');
  });
});
