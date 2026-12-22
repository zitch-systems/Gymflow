import { describe, it, expect, vi, beforeEach } from 'vitest';

const { rateLimit, signIn } = vi.hoisted(() => ({ rateLimit: vi.fn(async () => true), signIn: vi.fn() }));
vi.mock('@/lib/rate-limit', () => ({ clientIp: async () => '203.0.113.1', rateLimit }));
vi.mock('@/lib/gym-signup', () => ({
  resolveGymByCode: async () => null,
  createApiAuthClient: () => ({ auth: { signInWithPassword: signIn } }),
}));
vi.mock('@/lib/auth/two-factor', () => ({ twoFactorRequiredForUser: async () => false }));

import { POST } from '@/app/api/app/signin/route';

function post(body: Record<string, unknown>) {
  return POST(new Request('https://gymflow.test/api/app/signin', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  }));
}

describe('app sign-in input bounds', () => {
  beforeEach(() => { rateLimit.mockClear(); signIn.mockClear(); });

  it('refuses an over-long email before it reaches the rate limiter or Supabase', async () => {
    const res = await post({ code: 'GYM1', email: `${'a'.repeat(250)}@example.com`, password: 'secret' });
    expect(res.status).toBe(400);
    expect(rateLimit).not.toHaveBeenCalled();
    expect(signIn).not.toHaveBeenCalled();
  });

  it('refuses an over-long password', async () => {
    const res = await post({ code: 'GYM1', email: 'member@example.com', password: 'x'.repeat(1025) });
    expect(res.status).toBe(400);
    expect(signIn).not.toHaveBeenCalled();
  });

  it('lets a normal request through to the gym lookup', async () => {
    const res = await post({ code: 'GYM1', email: 'member@example.com', password: 'secret' });
    expect(res.status).toBe(404); // no gym for the code in this mock
    expect(rateLimit).toHaveBeenCalled();
  });
});
