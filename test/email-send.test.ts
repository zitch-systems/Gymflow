import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// Callers carry on without the email, so a refusal has to be reported here: a
// revoked key would otherwise stop every email without anybody knowing.

const report = vi.hoisted(() => vi.fn(async () => {}));
vi.mock('@/lib/server-error', () => ({ captureServerEvent: report }));

import { ATTACHMENT_LIMIT, sendEmail } from '@/lib/email';

const fetched = vi.fn();
const mail = { to: 'ada@example.com', subject: 'Hello', html: '<p>Hello</p>', tags: [{ name: 'template', value: 'receipt' }] };

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubGlobal('fetch', fetched);
  vi.stubEnv('RESEND_API_KEY', 'test-only');
  vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); });

describe('sending an email', () => {
  it('reports nothing when it was accepted', async () => {
    fetched.mockResolvedValue(new Response(JSON.stringify({ id: 'email-1' })));
    expect(await sendEmail(mail)).toEqual({ ok: true, id: 'email-1' });
    expect(report).not.toHaveBeenCalled();
  });

  it('reports a refusal once, with the kind of email but not whose', async () => {
    fetched.mockResolvedValue(new Response('{"message":"API key is invalid (sent to ada@example.com)"}', { status: 401 }));
    expect((await sendEmail(mail)).ok).toBe(false);
    expect(report).toHaveBeenCalledTimes(1);
    expect(report).toHaveBeenCalledWith('an email could not be sent', { source: 'receipt', status: 401, error: expect.stringContaining('API key is invalid') });
    expect(JSON.stringify(report.mock.calls)).not.toContain('ada@example.com');
  });

  it('stops waiting for a service that doesn’t answer', async () => {
    let signal: AbortSignal | undefined;
    fetched.mockImplementation((_url: string, init: RequestInit) => { signal = init.signal ?? undefined; return Promise.reject(new DOMException('The operation was aborted due to timeout', 'TimeoutError')); });
    expect(await sendEmail(mail)).toEqual({ ok: false, error: 'The operation was aborted due to timeout' });
    expect(signal).toBeInstanceOf(AbortSignal);
    expect(report).toHaveBeenCalledTimes(1);
  });

  it('reports nothing when there was nothing to send', async () => {
    expect(await sendEmail({ ...mail, to: 'not an address' })).toEqual({ ok: false, skipped: true });
    vi.stubEnv('RESEND_API_KEY', '');
    expect(await sendEmail(mail)).toEqual({ ok: false, skipped: true });
    expect(fetched).not.toHaveBeenCalled();
    expect(report).not.toHaveBeenCalled();
  });

  // The backup job reads this answer and sends a link instead.
  it('leaves an attachment that is too big to its sender', async () => {
    const content = { byteLength: ATTACHMENT_LIMIT + 1 } as Uint8Array;
    expect((await sendEmail({ ...mail, attachments: [{ filename: 'backup.zip', content }] })).error).toContain('over the');
    expect(fetched).not.toHaveBeenCalled();
    expect(report).not.toHaveBeenCalled();
  });
});
