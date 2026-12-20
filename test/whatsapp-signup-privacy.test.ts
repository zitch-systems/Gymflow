import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { constants, createCipheriv, createDecipheriv, generateKeyPairSync, publicEncrypt, randomBytes } from 'node:crypto';
import { NextRequest } from 'next/server';

// WhatsApp sign-up must not reveal whether an email address already has a
// GymFlow account. These drive the real Flow endpoint (app/api/whatsapp/flow)
// end to end — encrypted the way Meta's client encrypts, decrypted the way it
// decrypts — once with a new address and once with a registered one, and
// require every screen the member sees to be byte-for-byte the same. Only the
// mailbox is told the difference.
//
// Supabase, mail, the limiter and the Flow session store are in-memory fakes.
// The OTP RPC fake mirrors consume_whatsapp_email_otp (pinned against the real
// database in test/whatsapp-otp-atomic.test.ts), so "same as a real wrong code"
// here means the same as the database would answer.

const GYM = {
  id: '00000000-0000-4000-8000-0000000000a1', name: 'Iron Temple', slug: 'iron', member_code: 'IRON1',
  status: 'active', phone: null, subscription_plan: 'pro', paystack_subaccount_code: null,
  platform_commission_mode: null, platform_commission_fixed_amount: null,
};
const WA_ID = '2348031234567';
const EMAIL = 'someone@example.com';
const PASSWORD = 'correct horse battery';

const state = vi.hoisted(() => ({
  registered: new Set<string>(),
  sessions: new Map<string, { flow_token: string; wa_id: string; gym_id: string | null; kind: string; data: Record<string, unknown>; expires_at: string; consumed_at: string | null }>(),
  otps: new Map<string, { code_hash: string; attempts: number; expires: number; consumed: boolean; user_id: string | null }>(),
  mail: [] as Array<{ template: string; subject: string; text: string }>,
  limiterOk: true,
  limiterKeys: [] as string[],
  createUserDelayMs: 0,
}));

vi.mock('@/lib/supabase/admin', () => ({
  createAdminClient: () => ({
    auth: {
      admin: {
        createUser: async ({ email }: { email: string }) => {
          if (state.createUserDelayMs) await new Promise((r) => setTimeout(r, state.createUserDelayMs));
          if (state.registered.has(email)) {
            return { data: { user: null }, error: { message: 'A user with this email address has already been registered' } };
          }
          state.registered.add(email);
          return { data: { user: { id: '00000000-0000-4000-8000-00000000beef' } }, error: null };
        },
      },
    },
    from: (table: string) => {
      if (table !== 'whatsapp_email_otps') throw new Error(`unexpected table ${table}`);
      const chain = {
        update: () => chain,
        eq: () => chain,
        is: async () => {
          for (const o of state.otps.values()) o.consumed = true;
          return { error: null };
        },
        insert: async (row: { email: string; code_hash: string; user_id: string | null; expires_at: string }) => {
          state.otps.set(row.email, {
            code_hash: row.code_hash, attempts: 0, consumed: false, user_id: row.user_id,
            expires: new Date(row.expires_at).getTime(),
          });
          return { error: null };
        },
      };
      return chain;
    },
    rpc: async (_fn: string, a: { p_email: string; p_code_hash: string; p_max_attempts: number }) => {
      const o = state.otps.get(a.p_email);
      const row = (status: string, remaining = 0) => ({ data: [{ status, otp_id: null, user_id: null, gym_id: null, attempts_remaining: remaining }], error: null });
      if (!o || o.consumed) return row('missing');
      if (o.expires <= Date.now()) { o.consumed = true; return row('expired'); }
      if (o.attempts >= a.p_max_attempts) { o.consumed = true; return row('locked'); }
      o.attempts += 1;
      if (o.code_hash !== a.p_code_hash) {
        if (o.attempts >= a.p_max_attempts) o.consumed = true;
        return row(o.attempts >= a.p_max_attempts ? 'locked' : 'mismatch', Math.max(a.p_max_attempts - o.attempts, 0));
      }
      throw new Error('these tests never submit the right code');
    },
  }),
}));

vi.mock('@/lib/whatsapp/flow-session', () => ({
  loadFlowSession: async (_admin: unknown, token: string) => state.sessions.get(token) ?? null,
  patchFlowSession: async (_admin: unknown, session: { flow_token: string; data: Record<string, unknown>; gym_id: string | null }, patch: { gymId?: string | null; data?: Record<string, unknown> }) => {
    const current = state.sessions.get(session.flow_token)!;
    current.data = { ...current.data, ...(patch.data ?? {}) };
    if (patch.gymId !== undefined) current.gym_id = patch.gymId;
    return current;
  },
  consumeFlowSession: async () => {},
}));

vi.mock('@/lib/whatsapp/settings', () => ({
  gymByMemberCode: async (_admin: unknown, code: string) => (code === GYM.member_code ? GYM : null),
  gymById: async () => GYM,
}));

vi.mock('@/lib/email/send', () => ({
  sendGymEmail: async (opts: { template: string; subject: string; blocks: unknown[] }) => {
    state.mail.push({ template: opts.template, subject: opts.subject, text: JSON.stringify(opts) });
    return { ok: true };
  },
}));

vi.mock('@/lib/rate-limit', () => ({
  rateLimit: async (key: string) => { state.limiterKeys.push(key); return state.limiterOk; },
  clientIp: async () => '192.0.2.1',
}));

vi.mock('@/lib/server-error', () => ({ captureServerEvent: async () => {} }));
vi.mock('@/lib/whatsapp/contacts', () => ({ contactByWaId: async () => null, linkContact: async () => {}, activeGymIds: async () => [] }));
vi.mock('@/lib/gym-signup', () => ({ createApiAuthClient: () => ({}), provisionMember: async () => ({ ok: true }) }));

const PASSPHRASE = 'test-passphrase';
let publicPem: string;

beforeAll(() => {
  const pair = generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem', cipher: 'aes-256-cbc', passphrase: PASSPHRASE },
  });
  publicPem = pair.publicKey;
  process.env.WHATSAPP_FLOW_PRIVATE_KEY = pair.privateKey;
  process.env.WHATSAPP_FLOW_PRIVATE_KEY_PASSPHRASE = PASSPHRASE;
});

let floors: { signup: number; resend: number; verify: number };

beforeEach(async () => {
  state.registered.clear();
  state.sessions.clear();
  state.otps.clear();
  state.mail.length = 0;
  state.limiterKeys.length = 0;
  state.limiterOk = true;
  state.createUserDelayMs = 0;
  // Short floors keep the suite quick; the timing test below checks they hold.
  const auth = await import('@/lib/whatsapp/auth');
  floors = auth.FLOW_RESPONSE_FLOOR_MS;
  Object.assign(floors, { signup: 120, resend: 80, verify: 40 });
});

function newSession(): string {
  const token = randomBytes(16).toString('hex');
  state.sessions.set(token, {
    flow_token: token, wa_id: WA_ID, gym_id: null, kind: 'signup', data: {},
    expires_at: new Date(Date.now() + 3600_000).toISOString(), consumed_at: null,
  });
  return token;
}

/** One Flow data exchange, encrypted and decrypted exactly as Meta's client does. */
async function exchange(token: string, screen: string, data: Record<string, unknown>) {
  const { POST } = await import('@/app/api/whatsapp/flow/route');
  const aesKey = randomBytes(16);
  const iv = randomBytes(16);
  const cipher = createCipheriv('aes-128-gcm', aesKey, iv);
  const plain = JSON.stringify({ version: '3.0', action: 'data_exchange', screen, data, flow_token: token });
  const body = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
  const envelope = {
    encrypted_aes_key: publicEncrypt({ key: publicPem, padding: constants.RSA_PKCS1_OAEP_PADDING, oaepHash: 'sha256' }, aesKey).toString('base64'),
    encrypted_flow_data: Buffer.concat([body, cipher.getAuthTag()]).toString('base64'),
    initial_vector: iv.toString('base64'),
  };
  const started = Date.now();
  const res = await POST(new NextRequest('https://gymflow.test/api/whatsapp/flow', {
    method: 'POST', body: JSON.stringify(envelope), headers: { 'content-type': 'application/json' },
  }));
  const elapsed = Date.now() - started;
  const text = await res.text();
  const flipped = Buffer.from(iv.map((b) => ~b & 0xff));
  const raw = Buffer.from(text, 'base64');
  const decipher = createDecipheriv('aes-128-gcm', aesKey, flipped);
  decipher.setAuthTag(raw.subarray(-16));
  const reply = JSON.parse(Buffer.concat([decipher.update(raw.subarray(0, -16)), decipher.final()]).toString('utf8'));
  return {
    status: res.status,
    contentType: res.headers.get('content-type'),
    reply,
    elapsed,
  };
}

const signupForm = (over: Record<string, unknown> = {}) => ({
  intent: 'signup', gym_code: GYM.member_code, full_name: 'Ada Obi', email: EMAIL,
  password: PASSWORD, confirm_password: PASSWORD, ...over,
});

/** Run the same script against a new and a registered address. */
async function bothWays<T>(script: (token: string) => Promise<T>): Promise<{ fresh: T; existing: T }> {
  state.registered.clear();
  const fresh = await script(newSession());
  state.registered.clear();
  state.registered.add(EMAIL);
  const existing = await script(newSession());
  return { fresh, existing };
}

const shape = (r: Awaited<ReturnType<typeof exchange>>) => ({ status: r.status, contentType: r.contentType, reply: r.reply });

describe('WhatsApp sign-up does not reveal registered addresses', () => {
  it('answers a sign-up identically for a new and a registered address', async () => {
    const { fresh, existing } = await bothWays((t) => exchange(t, 'SIGN_UP', signupForm()));
    expect(shape(existing)).toEqual(shape(fresh));
    expect(fresh.reply).toMatchObject({ screen: 'VERIFY_EMAIL', data: { email: EMAIL, error: '', notice: '' } });
  });

  it('tells only the mailbox: a code for a new address, a sign-in notice (no code) for a registered one', async () => {
    await bothWays((t) => exchange(t, 'SIGN_UP', signupForm()));
    expect(state.mail.map((m) => m.template)).toEqual(['whatsapp_signup_code', 'whatsapp_signup_existing']);
    expect(state.mail[0].subject).toMatch(/^\d{6} /);
    expect(state.mail[1].subject).toBe('You already have a GymFlow account');
    expect(state.mail[1].text).not.toMatch(/\b\d{6}\b/);
  });

  it('a registered address never gets a challenge row — a stranger cannot cancel a genuine pending code', async () => {
    state.registered.add(EMAIL);
    state.otps.set(EMAIL, { code_hash: 'x', attempts: 0, consumed: false, user_id: 'pending', expires: Date.now() + 60_000 });
    await exchange(newSession(), 'SIGN_UP', signupForm());
    expect(state.otps.get(EMAIL)?.consumed).toBe(false);
  });

  it('answers every wrong code the same way, through lock-out and beyond', async () => {
    const codes = ['12', '111111', '222222', '333333', '444444', '555555', '666666'];
    const { fresh, existing } = await bothWays(async (t) => {
      await exchange(t, 'SIGN_UP', signupForm());
      const out = [];
      for (const code of codes) out.push(shape(await exchange(t, 'VERIFY_EMAIL', { intent: 'verify_email', code })));
      return out;
    });
    expect(existing).toEqual(fresh);
    // The sequence itself is the real one: format error, four countdowns, lock, expired.
    expect(fresh.map((r) => r.reply.data.error)).toEqual([
      'Enter the 6-digit code from your email.',
      'That code isn’t right. 4 attempts left.',
      'That code isn’t right. 3 attempts left.',
      'That code isn’t right. 2 attempts left.',
      'That code isn’t right. 1 attempt left.',
      'Too many wrong codes. Tap “Send a new code” to start again.',
      'That code has expired. Tap “Send a new code”.',
    ]);
  });

  it('answers “send a new code” the same way, and the fresh challenge counts from the top again', async () => {
    const { fresh, existing } = await bothWays(async (t) => {
      await exchange(t, 'SIGN_UP', signupForm());
      await exchange(t, 'VERIFY_EMAIL', { intent: 'verify_email', code: '999999' });
      const resend = shape(await exchange(t, 'VERIFY_EMAIL', { intent: 'resend_code' }));
      const after = shape(await exchange(t, 'VERIFY_EMAIL', { intent: 'verify_email', code: '999999' }));
      return { resend, after };
    });
    expect(existing).toEqual(fresh);
    expect(fresh.resend.reply.data).toMatchObject({ error: '', notice: 'We’ve emailed you again.' });
    expect(fresh.after.reply.data.error).toBe('That code isn’t right. 4 attempts left.');
    expect(state.mail.map((m) => m.template)).toEqual([
      'whatsapp_signup_code', 'whatsapp_signup_code', 'whatsapp_signup_existing', 'whatsapp_signup_existing',
    ]);
  });

  it('keeps the per-number and per-address limits, and refuses identically when they trip', async () => {
    state.limiterOk = false;
    const { fresh, existing } = await bothWays((t) => exchange(t, 'SIGN_UP', signupForm()));
    expect(shape(existing)).toEqual(shape(fresh));
    expect(fresh.reply.data.error).toBe('Too many attempts. Please wait an hour and try again.');
    expect(state.limiterKeys).toEqual(expect.arrayContaining([`wa-signup:wa:${WA_ID}`, `wa-signup:email:${EMAIL}`]));
    expect(state.mail).toEqual([]);
  });

  it('limits “send a new code”, identically for a new and a registered address', async () => {
    const { fresh, existing } = await bothWays(async (t) => {
      await exchange(t, 'SIGN_UP', signupForm());
      state.limiterOk = false;
      const mailBefore = state.mail.length;
      const resend = shape(await exchange(t, 'VERIFY_EMAIL', { intent: 'resend_code' }));
      const mailed = state.mail.length - mailBefore;
      state.limiterOk = true;
      return { resend, mailed };
    });
    expect(existing).toEqual(fresh);
    expect(fresh.resend.reply.data).toMatchObject({ error: 'Too many codes requested. Please wait an hour and try again.', notice: '' });
    // No new code, so no fresh attempt allowance and no email.
    expect(fresh.mailed).toBe(0);
    expect(state.limiterKeys).toEqual(expect.arrayContaining([`wa-resend:wa:${WA_ID}`, `wa-resend:email:${EMAIL}`]));
  });

  it('holds both branches to the same response-time floor', async () => {
    floors.signup = 250;
    // Make account creation visibly slower than the registered-address path,
    // as a real password hash is — the floor must still hide the difference.
    state.createUserDelayMs = 60;
    const { fresh, existing } = await bothWays((t) => exchange(t, 'SIGN_UP', signupForm()));
    expect(fresh.elapsed).toBeGreaterThanOrEqual(245);
    expect(existing.elapsed).toBeGreaterThanOrEqual(245);
    expect(Math.abs(fresh.elapsed - existing.elapsed)).toBeLessThan(60);
  });
});

describe('WhatsApp Flow client error reports', () => {
  it('logs only the report fields, never the form values sent with them', async () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { reply } = await exchange(newSession(), 'SIGN_UP', {
      error: 'INVALID_SCREEN', error_message: 'screen failed to render', email: EMAIL, password: PASSWORD, code: '123456',
    });
    expect(reply.data).toEqual({ acknowledged: true });
    const lines = JSON.stringify(logged.mock.calls);
    expect(lines).toContain('INVALID_SCREEN');
    expect(lines).not.toContain(PASSWORD);
    expect(lines).not.toContain(EMAIL);
    expect(lines).not.toContain('123456');
    logged.mockRestore();
  });
});
