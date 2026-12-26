import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fakeDb } from './fake-supabase';

// When someone at a gym, or a member, is told that something failed, GymFlow's
// operators have to hear which gym it was and what kind of person.

const db = fakeDb();
const request = vi.hoisted(() => ({ headers: new Headers() }));
const events = vi.hoisted(() => ({ all: [] as [string, Record<string, unknown>][] }));
const limits = vi.hoisted(() => ({ ok: true }));
vi.mock('next/headers', () => ({ headers: async () => request.headers, cookies: async () => ({ getAll: () => [] }) }));
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => db.client }));
vi.mock('@/lib/rate-limit', () => ({ clientIp: async () => '1.2.3.4', rateLimit: async () => limits.ok }));
vi.mock('@/lib/server-error', () => ({ captureServerEvent: async (kind: string, extra: Record<string, unknown>) => { events.all.push([kind, extra]); } }));

import { NextRequest } from 'next/server';
import { POST } from '@/app/api/problem/route';
import { actionError, UserError } from '@/lib/action-error';
import { friendlyDbError } from '@/lib/db-error';
import { loadExtra } from '@/lib/load';
import { personOn, safePage, whoIsAsking } from '@/lib/request-person';
import { reportNotApplied, reportUnverified } from '@/lib/user-problem';

const USER = '11111111-1111-4111-8111-111111111111';
const [IRON, FLEX] = ['aaaaaaaa-0000-4000-8000-000000000001', 'aaaaaaaa-0000-4000-8000-000000000002'];
const token = `x.${Buffer.from(JSON.stringify({ sub: USER })).toString('base64url')}.x`;
const session = `base64-${Buffer.from(JSON.stringify({ access_token: token })).toString('base64url')}`;
const from = (path: string, more: Record<string, string> = {}) => {
  request.headers = new Headers({ host: 'gymflow.ng', referer: `https://gymflow.ng${path}`, cookie: `sb-abc-auth-token=${session}`, ...more });
};
const settled = () => vi.waitFor(() => expect(events.all.length).toBeGreaterThan(0));
const quiet = async () => { await new Promise((r) => setTimeout(r, 20)); expect(events.all).toEqual([]); };

beforeEach(() => {
  db.reset(); events.all.length = 0; limits.ok = true;
  vi.spyOn(console, 'error').mockImplementation(() => {});
  db.tables.gyms = [{ id: IRON, slug: 'iron' }, { id: FLEX, slug: 'flex' }];
  db.tables.gym_staff_links = [{ user_id: USER, gym_id: IRON, is_active: true }, { user_id: USER, gym_id: FLEX, is_active: true }];
  db.tables.gym_member_links = [{ user_id: USER, gym_id: FLEX, is_active: true, joined_at: '2026-01-01' }];
  from('/admin/members');
});
afterEach(() => { vi.restoreAllMocks(); });

describe('who hit it', () => {
  const ask = () => whoIsAsking((n) => request.headers.get(n));

  it('is staff of the gym they have open', async () => {
    expect(await ask()).toEqual({ who: 'gym staff', page: '/admin/members', gymId: IRON });
    from('/admin/members', { cookie: `sb-abc-auth-token=${session}; gf-active-gym=${FLEX}` });
    expect((await ask()).gymId).toBe(FLEX);
  });

  it('is found when the session is split over two cookies', async () => {
    from('/admin', { cookie: `sb-abc-auth-token.1=${session.slice(40)}; sb-abc-auth-token.0=${session.slice(0, 40)}` });
    expect((await ask()).gymId).toBe(IRON);
  });

  it('is a member at the gym whose site they are on', async () => {
    from('/dashboard/renew', { host: 'iron.gymflow.ng' });
    expect(await ask()).toEqual({ who: 'a member', page: '/dashboard/renew', gymId: IRON });
  });

  it('is a member of the gym picked in the phone app, and only of a gym they are in', async () => {
    request.headers = new Headers({ host: 'gymflow.ng', authorization: `Bearer ${token}`, 'x-gym-id': IRON });
    expect(await ask()).toEqual({ who: 'a member', page: 'the phone app', gymId: FLEX });
  });

  it('is left out when it can’t be worked out', async () => {
    from('/admin', { cookie: 'sb-abc-auth-token=base64-rubbish' });
    expect(await ask()).toEqual({ who: 'gym staff', page: '/admin', gymId: undefined });
    db.fail('gym_staff_links');
    from('/admin');
    expect((await ask()).who).toBe('gym staff');
    request.headers = new Headers({ authorization: 'Bearer cron-secret' });
    expect(await ask()).toEqual({ who: undefined, page: undefined, gymId: undefined });
  });

  it('keeps ids and invite tokens out of the page', () => {
    expect(safePage(`/admin/members/${USER}?q=ada`)).toBe('/admin/members/…');
    expect(safePage('/staff-invite/0f8fad5bd9cb469fa16570867728950e')).toBe('/staff-invite/…');
    expect(personOn('/(member)/dashboard/page')).toBe('a member');
    expect(personOn('/(admin)/admin/billing/page')).toBe('gym staff');
  });
});

describe('what is reported', () => {
  it('is an action that failed, with what they read', async () => {
    actionError(new Error(`no row for ${USER}`), 'Couldn’t save the plan.');
    await settled();
    expect(events.all[0]).toEqual(['an action failed', {
      who: 'gym staff', page: '/admin/members', gymId: IRON, trigger: 'person',
      error: 'no row for … (they saw: “Couldn’t save the plan.”)',
    }]);
  });

  it('is not a mistake of their own', async () => {
    actionError(new UserError('Enter an amount.'));
    friendlyDbError({ code: '23505', message: 'duplicate key value' });
    friendlyDbError({ message: 'Choose a membership plan' });
    await quiet();
  });

  it('is a save the database refused', async () => {
    friendlyDbError({ code: '42501', message: 'new row violates row-level security policy' });
    await settled();
    expect(events.all[0][1].error).toContain('42501 new row violates');
  });

  it('is a part of a page that could not be read', async () => {
    await loadExtra('unread messages', Promise.resolve({ data: null, error: { message: 'timeout' } }));
    await settled();
    expect(events.all[0][0]).toBe('unread messages could not be read');
  });

  it('is money we can’t account for, and it stays open until someone looks', async () => {
    const paid = { ok: true, status: 'success', reference: 'REF1', metadata: { gym_id: FLEX } } as never;
    reportNotApplied('a member paid and it wasn’t added', paid, 'no plan', { who: 'a member' });
    await settled();
    expect(events.all[0][1]).toMatchObject({ gymId: FLEX, reference: 'REF1' });
    expect(events.all[0][1]).not.toHaveProperty('trigger');
  });

  it('is not a made-up reference, but is Paystack not answering', async () => {
    reportUnverified({ ok: false, error: 'not found', definiteFailure: true }, 'nonsense');
    await quiet();
    reportUnverified({ ok: false, error: 'timeout', definiteFailure: false }, 'REF2');
    await settled();
  });
});

describe('what a browser may tell us', () => {
  const post = (body: unknown, headers: Record<string, string> = {}) => POST(new NextRequest('https://gymflow.ng/api/problem', {
    method: 'POST', body: typeof body === 'string' ? body : JSON.stringify(body), headers: { host: 'gymflow.ng', origin: 'https://gymflow.ng', ...headers },
  }));

  it('is one short error', async () => {
    expect((await post({ what: 'page', message: 'TypeError: x is undefined' })).status).toBe(204);
    await settled();
    expect(events.all[0]).toMatchObject(['a page broke in the browser', { gymId: IRON, error: 'TypeError: x is undefined' }]);
  });

  it('is ignored from another site, over the limit, or in any other shape', async () => {
    const good = { what: 'page', message: 'x' };
    await post(good, { origin: 'https://elsewhere.example' });
    for (const bad of ['', 'not json', 'null', '[]', { what: 'toString', message: 'x' }, { what: 'page', message: 5 }, { what: 'page', message: 'x'.repeat(2000) }]) {
      expect((await post(bad)).status).toBe(204);
    }
    limits.ok = false;
    await post(good);
    await quiet();
  });
});
