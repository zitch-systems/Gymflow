import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fakeDb } from './fake-supabase';

// The inbox sorted, grouped and dated messages by `sent_at`, which nothing ever
// fills in. Every message stood under "Earlier" without a time, in no order, and a
// member with more than 50 might never have been shown the newest.

const db = fakeDb();
const me = { id: 'member' };
vi.mock('@/lib/auth/dal', () => ({ requireMember: async () => ({ user: me, gym: { id: 'gym', name: 'Gym' } }) }));
vi.mock('@/lib/supabase/server', () => ({ createClient: async () => db.client }));
vi.mock('@/lib/actions/notifications', () => ({ markAllRead: vi.fn() }));
vi.mock('next/link', () => ({ default: ({ children, href }: { children: React.ReactNode; href: string }) => React.createElement('a', { href }, children) }));
vi.mock('@/lib/api-app', async (original) => ({
  ...await original<typeof import('@/lib/api-app')>(),
  requireApiMember: async () => ({ ok: true, ctx: { user: me, gym: { id: 'gym' }, link: {}, supabase: db.client } }),
}));

import InboxPage from '@/app/(member)/dashboard/inbox/page';
import { GET } from '@/app/api/app/notifications/route';

const NOW = new Date('2026-12-23T09:00:00Z'); // 10:00 in Lagos
const notice = (id: string, created_at: string, more: Record<string, unknown> = {}) => ({
  id, user_id: 'member', gym_id: 'gym', title: id, body: null, type: 'info', is_read: true,
  sent_at: null, metadata: null, created_at, ...more,
});

beforeEach(() => {
  vi.stubGlobal('React', React);
  vi.useFakeTimers({ now: NOW, toFake: ['Date'] });
  db.reset();
  db.tables.notifications = [
    notice('three weeks ago', '2026-12-02T08:00:00Z'),
    notice('just now', '2026-12-23T08:50:00Z', { type: 'payment', metadata: { payment_id: 'pay-1' } }),
    notice('on Monday', '2026-12-21T16:30:00Z'),
    // Already today in Lagos, still yesterday in UTC.
    notice('just after midnight', '2026-12-22T23:10:00Z'),
  ];
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

const inTheApp = async () => (await (await GET(new Request('https://gymflow.ng/api/app/notifications'))).json()).notifications as { title: string; sent_at: string }[];
const onThePage = async () => renderToStaticMarkup(await InboxPage());
const words = (html: string) => html.replace(/<[^>]+>/g, '|').replace(/\|+/g, '|');

describe('the inbox', () => {
  it('shows the newest message first, on its day, with its time', async () => {
    expect(words(await onThePage())).toMatch(
      /Today\|just now\|.*Today · 09:50\|just after midnight\|Today · 00:10\|This week\|on Monday\|Mon · 17:30\|Earlier\|three weeks ago\|2 Dec/);
  });

  it('gives the app the same order and times', async () => {
    expect((await inTheApp()).map((n) => [n.title, n.sent_at])).toEqual([
      ['just now', '2026-12-23T08:50:00Z'], ['just after midnight', '2026-12-22T23:10:00Z'],
      ['on Monday', '2026-12-21T16:30:00Z'], ['three weeks ago', '2026-12-02T08:00:00Z'],
    ]);
  });

  it('always includes the newest, however many there are', async () => {
    db.tables.notifications.push(...Array.from({ length: 60 }, (_, i) => notice(`old ${i}`, new Date(Date.UTC(2026, 9, 1) + i * 3600_000).toISOString())));
    db.tables.notifications.push(notice('the newest', '2026-12-23T08:59:00Z'));
    expect((await inTheApp())[0].title).toBe('the newest');
    expect(await onThePage()).toContain('the newest');
  });

  it('links a payment to its receipt, and marks a reminder with the bell', async () => {
    db.tables.notifications.push(notice('reminder', '2026-12-23T07:00:00Z', { type: 'warning' }));
    const html = await onThePage();
    expect(html).toContain('href="/dashboard/wallet/pay-1"');
    expect(html).toMatch(/class="nic reminder"/);
  });
});
