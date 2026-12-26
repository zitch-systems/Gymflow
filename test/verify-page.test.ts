import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// A signed-in owner who still owes a code (every new gym's, straight after the
// confirmation email) lands on /verify without one. The page may not send it: Next.js
// refuses cookies while a page renders. The button does.

const mocks = vi.hoisted(() => ({
  user: null as { id: string; email: string } | null,
  pending: null as { id: string; userId: string; email: string } | null,
  verified: false,
  required: true,
  issue: vi.fn(async () => ({ ok: true })),
}));
vi.mock('next/navigation', () => ({ redirect: (to: string) => { throw new Error(`REDIRECT ${to}`); }, unstable_rethrow: () => {} }));
vi.mock('next/headers', () => ({ headers: async () => new Headers(), cookies: async () => ({ get: () => undefined }) }));
vi.mock('next/link', () => ({ default: ({ children, href }: { children: React.ReactNode; href: string }) => React.createElement('a', { href }, children) }));
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    auth: { getUser: async () => ({ data: { user: mocks.user }, error: mocks.user ? null : { status: 400 } }) },
    rpc: async () => ({ data: mocks.verified, error: null }),
  }),
}));
vi.mock('@/lib/auth/two-factor', () => ({
  issueChallenge: mocks.issue, readPendingChallenge: async () => mocks.pending, twoFactorRequiredForUser: async () => mocks.required,
}));

import VerifyPage from '@/app/verify/page';
import { resendTwoFactor } from '@/lib/auth/actions';

const show = async () => {
  try { return renderToStaticMarkup(await VerifyPage()); } catch (e) { return (e as Error).message; }
};
const owner = { id: 'u1', email: 'ada@example.com' };

beforeEach(() => {
  vi.stubGlobal('React', React);
  Object.assign(mocks, { user: owner, pending: null, verified: false, required: true });
  mocks.issue.mockClear();
});
afterEach(() => { vi.unstubAllGlobals(); });

describe('/verify', () => {
  it('offers a signed-in owner a code, and sends none by being opened', async () => {
    const page = await show();
    expect(page).toContain('Email me a code');
    expect(page).not.toContain('Verification code');
    expect(mocks.issue).not.toHaveBeenCalled();
  });

  it('sends it at the press of the button', async () => {
    expect(await resendTwoFactor()).toEqual({ error: null, sent: true });
    expect(mocks.issue).toHaveBeenCalledWith({ userId: 'u1', email: 'ada@example.com' });
  });

  it('asks for the code once one is on its way', async () => {
    mocks.pending = { id: 'c1', userId: 'u1', email: 'ada@example.com' };
    for (const user of [owner, null]) {
      mocks.user = user;
      expect(await show()).toContain('Verification code');
    }
  });

  it('sends everyone else on', async () => {
    mocks.verified = true;
    expect(await show()).toBe('REDIRECT /launch');
    Object.assign(mocks, { verified: false, required: false });
    expect(await show()).toBe('REDIRECT /launch');
    expect((await resendTwoFactor()).error).toMatch(/Sign in again/);
    mocks.user = null;
    expect(await show()).toBe('REDIRECT /login');
    expect((await resendTwoFactor()).error).toMatch(/Sign in again/);
    expect(mocks.issue).not.toHaveBeenCalled();
  });
});
