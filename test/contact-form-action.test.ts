import { beforeEach, describe, expect, it, vi } from 'vitest';

// submitContact is public and mails whatever address was typed, so the
// acknowledgement may only carry a topic from the form's own list, and it is
// capped per recipient on top of the per-IP limit.

const m = vi.hoisted(() => ({
  insert: vi.fn(async (_row: Record<string, unknown>) => ({ error: null })),
  send: vi.fn(async (_opts: { to: string | string[]; template: string; html?: string; subject?: string }) => ({ ok: true })),
  limits: new Map<string, boolean>(),
}));

vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => ({ from: () => ({ insert: m.insert }) }) }));
vi.mock('@/lib/rate-limit', () => ({
  clientIp: async () => '203.0.113.9',
  rateLimit: vi.fn(async (key: string) => m.limits.get(key.split(':')[0]) ?? true),
}));
vi.mock('@/lib/email', () => ({ platformAlertRecipients: () => ['ops@gymflow.test'] }));
vi.mock('@/lib/email/send', () => ({ sendPlatformEmail: m.send, platformAppUrl: (p: string) => `https://gymflow.test${p}` }));

import { submitContact } from '@/lib/actions/contact';

function form(fields: Record<string, string>) {
  const fd = new FormData();
  for (const [k, v] of Object.entries({ first: 'Ada', email: 'ada@example.com', ...fields })) fd.set(k, v);
  return fd;
}
const ack = () => m.send.mock.calls.map(([o]) => o).find((o) => o.template === 'contact_ack');

beforeEach(() => { m.insert.mockClear(); m.send.mockClear(); m.limits.clear(); });

describe('submitContact', () => {
  it('keeps a topic the form offers', async () => {
    expect(await submitContact({ ok: false, error: null }, form({ topic: 'Booking a demo' }))).toEqual({ ok: true, error: null });
    expect(m.insert).toHaveBeenCalledWith(expect.objectContaining({ subject: 'Booking a demo — Ada', priority: 'high' }));
    expect(ack()).toBeTruthy();
  });

  it('turns a made-up topic into "Something else" before it reaches the ticket or the email', async () => {
    await submitContact({ ok: false, error: null }, form({ topic: 'Claim your prize at evil.example' }));
    expect(m.insert).toHaveBeenCalledWith(expect.objectContaining({ subject: 'Something else — Ada', priority: 'normal' }));
    expect(JSON.stringify(m.send.mock.calls)).not.toContain('evil.example');
  });

  it('still opens the ticket but sends no acknowledgement once that address has had its share', async () => {
    m.limits.set('contact-ack', false);
    expect(await submitContact({ ok: false, error: null }, form({ topic: 'Partnership' }))).toEqual({ ok: true, error: null });
    expect(m.insert).toHaveBeenCalledTimes(1);
    expect(ack()).toBeUndefined();
    expect(m.send.mock.calls.some(([o]) => o.template === 'contact_received')).toBe(true);
  });
});
