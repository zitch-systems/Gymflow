import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { NextRequest } from 'next/server';

const { sendEmail } = vi.hoisted(() => ({ sendEmail: vi.fn() }));

vi.mock('@/lib/webhook-verify', () => ({
  verifyStandardWebhook: () => true,
  standardWebhookHeaders: () => ({}),
}));
vi.mock('@/lib/email', () => ({ sendEmail, gymFromAddress: () => 'gym@example.com' }));
vi.mock('@/lib/email/recipients', () => ({ adminOrNull: () => null }));

import { POST } from '@/app/api/auth/email-hook/route';

function hookRequest(email: string) {
  return new NextRequest('https://gymflow.test/api/auth/email-hook', {
    method: 'POST',
    body: JSON.stringify({
      user: { email },
      email_data: {
        email_action_type: 'recovery',
        token_hash: 'abc123',
        redirect_to: '/reset-password',
        site_url: 'https://gymflow.test',
      },
    }),
  });
}

describe('auth email hook delivery outcome', () => {
  beforeEach(() => {
    vi.stubEnv('SUPABASE_AUTH_HOOK_SECRET', 'v1,whsec_dGVzdA==');
    vi.stubEnv('RESEND_API_KEY', 're_test');
    vi.stubEnv('NEXT_PUBLIC_SITE_URL', 'https://gymflow.test');
    sendEmail.mockReset();
  });
  afterEach(() => vi.unstubAllEnvs());

  it('returns 200 when the mail is sent', async () => {
    sendEmail.mockResolvedValue({ ok: true, id: 'e1' });
    const res = await POST(hookRequest('member@example.com'));
    expect(res.status).toBe(200);
  });

  it('fails loud instead of reporting success when the recipient is unusable', async () => {
    sendEmail.mockResolvedValue({ ok: false, skipped: true });
    const res = await POST(hookRequest('not an address'));
    expect(res.status).toBe(400);
  });

  it('returns 500 so Supabase retries a real delivery failure', async () => {
    sendEmail.mockResolvedValue({ ok: false, error: 'rate limited' });
    const res = await POST(hookRequest('member@example.com'));
    expect(res.status).toBe(500);
  });
});
