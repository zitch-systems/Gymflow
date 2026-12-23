import { beforeEach, describe, expect, it, vi } from 'vitest';

// "Remind everyone due" used an unordered LIMIT 100 and de-duplicated after it,
// so a gym with more than 100 expiring members could keep getting the same
// already-reminded hundred back and never reach the rest.
const mocks = vi.hoisted(() => ({
  subs: [] as { id: string; member_id: string; end_date: string }[],
  reminded: new Set<string>(),
  order: [] as unknown[][],
  limit: 0,
  inSizes: [] as number[],
  inserted: [] as { user_id: string; body: string }[],
  dupesError: null as { message: string } | null,
  notifEq: [] as unknown[][],
  or: [] as string[],
  not: [] as unknown[][],
  contactsError: null as { message: string } | null,
  insertError: null as { message: string } | null,
  delivered: vi.fn(async () => ({ email: false, whatsapp: false })),
}));
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }));
vi.mock('@/lib/auth/dal', () => ({ ADMIN_ROLES: ['owner'], requireStaff: async () => ({ user: { id: 'staff' }, gym: { id: 'gym', name: 'Gym' } }) }));
vi.mock('@/lib/notify', () => ({
  deliverRenewalReminder: mocks.delivered,
  inSlices: async <T,>(rows: T[], _n: number, fn: (r: T) => Promise<void>) => { for (const r of rows) await fn(r); },
}));
vi.mock('@/lib/supabase/server', () => ({ createClient: async () => ({
  from: (table: string) => {
    let ids: string[] = [];
    const q: Record<string, unknown> = {
      select: () => q, eq: (...a: unknown[]) => { if (table === 'notifications') mocks.notifEq.push(a); return q; }, gte: () => q, lt: () => q, filter: () => q,
      or: (filter: string) => { if (table === 'member_subscriptions') mocks.or.push(filter); return q; },
      not: (...a: unknown[]) => { if (table === 'member_subscriptions') mocks.not.push(a); return q; },
      maybeSingle: async () => {
        if (table === 'member_subscriptions') return { data: mocks.subs[0] ?? null, error: null };
        if (table === 'notifications') return mocks.dupesError ? { data: null, error: mocks.dupesError } : { data: null, error: null };
        return { data: null, error: mocks.contactsError };
      },
      order: (...a: unknown[]) => { if (table === 'member_subscriptions') mocks.order.push(a); return q; },
      limit: (n: number) => { mocks.limit = n; return q; },
      in: (_c: string, v: string[]) => { ids = v; if (table === 'notifications') mocks.inSizes.push(v.length); return q; },
      insert: (rows: unknown) => { if (table === 'notifications' && mocks.insertError) return Promise.resolve({ error: mocks.insertError }); if (table === 'notifications') mocks.inserted.push(...([rows].flat() as { user_id: string; body: string }[])); return Promise.resolve({ error: null }); },
      then: (resolve: (v: unknown) => unknown) => {
        if (table === 'member_subscriptions') return resolve({ data: mocks.subs.slice(0, mocks.limit || mocks.subs.length), error: null });
        if (table === 'notifications') {
          if (mocks.dupesError) return resolve({ data: null, error: mocks.dupesError });
          return resolve({ data: mocks.subs.filter((s) => ids.includes(s.member_id) && mocks.reminded.has(s.id)).map((s) => ({ user_id: s.member_id, subscription_id: s.id })), error: null });
        }
        return resolve(mocks.contactsError ? { data: null, error: mocks.contactsError } : { data: ids.map((id) => ({ id, email: `${id}@test.invalid`, phone: null, full_name: null, notification_email: true })), error: null });
      },
    };
    return q;
  },
}) }));

import { remindAllDue, remindMember } from '@/lib/actions/reminders';
import { REMINDABLE } from '@/lib/reminders';

const end = new Date(Date.now() + 3 * 86_400_000).toISOString().slice(0, 10);
beforeEach(() => {
  mocks.subs = Array.from({ length: 320 }, (_, i) => ({ id: `sub-${i}`, member_id: `member-${i}`, end_date: end }));
  mocks.reminded = new Set(); mocks.order = []; mocks.limit = 0; mocks.inSizes = []; mocks.inserted = []; mocks.dupesError = null; mocks.notifEq = [];
  mocks.not = []; mocks.or = []; mocks.contactsError = null; mocks.insertError = null; mocks.delivered.mockClear();
});

describe('bulk renewal reminders', () => {
  it('reads in a stable soonest-first order and looks past the first hundred', async () => {
    await remindAllDue();
    expect(mocks.order[0]).toEqual(['end_date', { ascending: true }]);
    expect(mocks.order[1]).toEqual(['id', { ascending: true }]);
    expect(mocks.limit).toBeGreaterThanOrEqual(320);
  });

  it('reaches members beyond the already-reminded first hundred', async () => {
    for (let i = 0; i < 100; i++) mocks.reminded.add(`sub-${i}`);
    const res = await remindAllDue();
    expect(res).toMatchObject({ ok: true, sent: 100 });
    expect(mocks.inserted[0].user_id).toBe('member-100');
    expect(mocks.inserted.at(-1)!.user_id).toBe('member-199');
  });

  it('caps one run at 100 and finishes the rest on later runs', async () => {
    let total = 0;
    for (let run = 0; run < 5; run++) {
      const before = mocks.inserted.length;
      const res = await remindAllDue();
      const sent = mocks.inserted.slice(before);
      expect(sent.length).toBeLessThanOrEqual(100);
      expect(res.sent).toBe(sent.length);
      for (const r of sent) mocks.reminded.add(`sub-${r.user_id.split('-')[1]}`);
      total += sent.length;
    }
    expect(total).toBe(320);
    expect(new Set(mocks.inserted.map((r) => r.user_id)).size).toBe(320);
  });

  it('keeps each already-reminded lookup small enough for a request URL', async () => {
    await remindAllDue();
    expect(mocks.inSizes.length).toBeGreaterThan(1);
    expect(Math.max(...mocks.inSizes)).toBeLessThanOrEqual(150);
  });

  it('only counts earlier renewal reminders, not every warning, as already sent', async () => {
    // Payout and expiry notices share the warning type; letting them into this
    // lookup can push a real reminder past the row cap and send it twice.
    await remindAllDue();
    expect(mocks.notifEq).toContainEqual(['metadata->>kind', 'renewal_reminder']);
  });

  it('sends nothing when the already-reminded lookup fails', async () => {
    mocks.dupesError = { message: 'boom' };
    const res = await remindAllDue();
    expect(res.ok).toBe(false);
    expect(mocks.inserted).toEqual([]);
  });

  it('leaves out members whose card renews it automatically', async () => {
    await remindAllDue();
    expect(mocks.not).toEqual([['auto_debit_enabled', 'is', true]]);
  });

  // Which memberships that filter lets through is tested in daily-job.test.ts.
  it('asks for the same memberships as the daily job', async () => {
    await remindAllDue();
    expect(mocks.or).toEqual([REMINDABLE]);
  });

  it('records nothing when the contact details can’t be read, so the next try still sends', async () => {
    mocks.contactsError = { message: 'boom' };
    const res = await remindAllDue();
    expect(res).toMatchObject({ ok: false, error: expect.stringContaining('no reminders were sent') });
    expect(mocks.inserted).toEqual([]);
    mocks.contactsError = null;
    expect(await remindAllDue()).toMatchObject({ ok: true, sent: 100 });
    expect(mocks.delivered).toHaveBeenCalledTimes(100);
  });

  it('says so when the reminders can’t be saved, and sends none', async () => {
    mocks.insertError = { message: 'boom' };
    expect(await remindAllDue()).toMatchObject({ ok: false, sent: 0, error: expect.stringContaining('couldn’t send') });
    expect(mocks.delivered).not.toHaveBeenCalled();
  });

  it('words the notice for humans', async () => {
    mocks.subs = [{ id: 'sub-0', member_id: 'member-0', end_date: new Date().toISOString().slice(0, 10) }];
    await remindAllDue();
    expect(mocks.inserted[0].body).not.toMatch(/in 0 days/);
  });
});

describe('single renewal reminder', () => {
  const SUB = '44444444-4444-4444-8444-444444444444';

  it('does not send when the already-reminded check cannot be read', async () => {
    mocks.dupesError = { message: 'timeout' };
    const r = await remindMember(SUB);
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/already reminded/);
    expect(mocks.inserted).toEqual([]);
  });

  it('sends when the check reads cleanly', async () => {
    const r = await remindMember(SUB);
    expect(r).toMatchObject({ ok: true, sent: 1 });
    expect(mocks.inserted).toHaveLength(1);
  });

  it('doesn’t claim it was already sent when it couldn’t be saved', async () => {
    mocks.insertError = { message: 'boom' };
    expect(await remindMember(SUB)).toEqual({ ok: false, sent: 0, error: 'We couldn’t send this reminder. Please try again.' });
    expect(mocks.delivered).not.toHaveBeenCalled();
  });

  it('records nothing when the contact details can’t be read', async () => {
    mocks.contactsError = { message: 'boom' };
    expect((await remindMember(SUB)).ok).toBe(false);
    expect(mocks.inserted).toEqual([]);
  });

  it('won’t ask someone to renew what their card renews', async () => {
    Object.assign(mocks.subs[0], { auto_debit_enabled: true });
    expect(await remindMember(SUB)).toMatchObject({ ok: false, error: expect.stringContaining('renews automatically') });
    expect(mocks.inserted).toEqual([]);
  });

  it('refuses a malformed subscription id', async () => {
    expect((await remindMember('nope')).ok).toBe(false);
    expect(mocks.inserted).toEqual([]);
  });
});
