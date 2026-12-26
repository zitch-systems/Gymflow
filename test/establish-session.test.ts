import { beforeEach, expect, it, vi } from 'vitest';

// Staff often share a browser with a member account. The code just entered was for the
// staff account, so it must not be weighed against whoever was signed in before.

const SESSION = '11111111-2222-4333-8444-555555555555';
const sessionOf = (id: string) => ({
  user: { id }, access_token: `h.${Buffer.from(JSON.stringify({ session_id: SESSION })).toString('base64url')}.s`,
});
const mocks = vi.hoisted(() => ({ existing: null as unknown, verifyOtp: vi.fn(), rpc: vi.fn(async () => ({ error: null })) }));
vi.mock('next/headers', () => ({ headers: async () => new Headers(), cookies: async () => ({ get: () => undefined }) }));
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    auth: {
      getSession: async () => ({ data: { session: mocks.existing } }),
      getUser: async () => ({ data: { user: { id: 'owner' } }, error: null }),
      verifyOtp: mocks.verifyOtp,
    },
  }),
}));
vi.mock('@/lib/supabase/admin', () => ({
  createAdminClient: () => ({
    rpc: mocks.rpc,
    auth: { admin: { generateLink: async () => ({ data: { properties: { hashed_token: 'hash' } }, error: null }) } },
  }),
}));

import { establishSession } from '@/lib/auth/two-factor';

beforeEach(() => {
  mocks.verifyOtp.mockReset().mockResolvedValue({ data: { user: { id: 'owner' }, session: sessionOf('owner') }, error: null });
});

it('signs the owner in over someone else’s session', async () => {
  mocks.existing = sessionOf('a-member');
  expect(await establishSession('owner', 'ada@example.com')).toEqual({ ok: true });
  expect(mocks.verifyOtp).toHaveBeenCalledTimes(1);
});

it('keeps the owner’s own session and marks it verified', async () => {
  mocks.existing = sessionOf('owner');
  expect(await establishSession('owner', 'ada@example.com')).toEqual({ ok: true });
  expect(mocks.verifyOtp).not.toHaveBeenCalled();
  expect(mocks.rpc).toHaveBeenLastCalledWith('grant_privileged_session_verification', expect.objectContaining({ p_user_id: 'owner', p_session_id: SESSION }));
});
