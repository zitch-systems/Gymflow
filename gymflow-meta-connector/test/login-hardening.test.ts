import { createHash, randomBytes } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import express from 'express';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import type { Config } from '../src/config.js';
import { LOGIN_MAX_FAILURES, LoginThrottle, buildOAuthRouter } from '../src/oauth/router.js';
import { trustProxyHops } from '../src/proxy.js';

const PASS = 'operator-passphrase-for-tests-0123456789';

const config: Config = {
  metaAccessToken: 't',
  metaWabaId: '123',
  metaPhoneNumberId: '456',
  metaAppId: undefined,
  metaAppSecret: undefined,
  connectorApiKey: PASS,
  port: 0,
  graphApiVersion: 'v27.0',
  graphApiBaseUrl: 'https://graph.facebook.com',
  graphTimeoutMs: 10_000,
  rateLimitWindowMs: 60_000,
  rateLimitMaxRequests: 30,
  ipRateLimitMaxRequests: 60,
  readOnly: true,
  requireWriteConfirmation: true,
  publicBaseUrl: 'https://connector.example',
  oauthSigningKey: 'signing-key-for-tests-0123456789abcdef0123456789',
  oauthLoginPassword: PASS,
  oauthAllowedRedirectHosts: ['localhost'],
  oauthStaticClient: undefined,
};

let server: Server;
let base: string;

beforeAll(async () => {
  const app = express();
  app.use(express.json());
  app.use(buildOAuthRouter(config));
  server = app.listen(0);
  await new Promise((r) => server.once('listening', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(() => {
  server.close();
});

/** Register a client and return the signed pending request from the consent page. */
async function pendingRequest(): Promise<string> {
  const reg = await fetch(`${base}/oauth/register`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ redirect_uris: ['http://localhost/cb'], token_endpoint_auth_method: 'none' }),
  });
  const { client_id } = (await reg.json()) as { client_id: string };
  const challenge = createHash('sha256').update(randomBytes(32).toString('base64url')).digest('base64url');
  const qs = new URLSearchParams({
    client_id,
    redirect_uri: 'http://localhost/cb',
    response_type: 'code',
    code_challenge: challenge,
    code_challenge_method: 'S256',
  });
  const page = await (await fetch(`${base}/oauth/authorize?${qs}`)).text();
  return /name="request" value="([^"]+)"/.exec(page)![1]!;
}

function approve(request: string, password: string) {
  return fetch(`${base}/oauth/authorize`, {
    method: 'POST',
    redirect: 'manual',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ request, password }),
  });
}

describe('consent passphrase lockout', () => {
  it('refuses the address after repeated wrong passphrases, even with the right one', async () => {
    const request = await pendingRequest();
    for (let i = 0; i < LOGIN_MAX_FAILURES; i += 1) {
      expect((await approve(request, `wrong-${i}`)).status).toBe(401);
    }
    const locked = await approve(request, PASS);
    expect(locked.status).toBe(429);
    expect(await locked.text()).toContain('Too many attempts');
  });
});

describe('LoginThrottle', () => {
  it('locks after the limit, clears on success, and expires with the window', () => {
    const t = new LoginThrottle(3, 1_000);
    t.recordFailure('a', 0);
    t.recordFailure('a', 1);
    expect(t.isLocked('a', 2)).toBe(false);
    t.recordFailure('a', 2);
    expect(t.isLocked('a', 3)).toBe(true);
    expect(t.isLocked('b', 3)).toBe(false);
    expect(t.isLocked('a', 1_001)).toBe(false);
    t.recordFailure('c', 0);
    t.clear('c');
    expect(t.isLocked('c', 1)).toBe(false);
  });
});

describe('token endpoint client authentication', () => {
  it('treats a malformed percent-escape in Basic credentials as invalid_client, not a 500', async () => {
    const res = await fetch(`${base}/oauth/token`, {
      method: 'POST',
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        authorization: `Basic ${Buffer.from('%E0%A4%A:secret').toString('base64')}`,
      },
      body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: 'x' }),
    });
    expect(res.status).toBe(401);
    expect(((await res.json()) as { error: string }).error).toBe('invalid_client');
  });
});

describe('trustProxyHops', () => {
  it('trusts one hop on Vercel and nothing elsewhere by default', () => {
    expect(trustProxyHops({ VERCEL: '1' })).toBe(1);
    expect(trustProxyHops({})).toBe(false);
  });

  it('honours an explicit TRUST_PROXY and rejects nonsense', () => {
    expect(trustProxyHops({ TRUST_PROXY: '2' })).toBe(2);
    expect(trustProxyHops({ TRUST_PROXY: 'false', VERCEL: '1' })).toBe(false);
    expect(() => trustProxyHops({ TRUST_PROXY: 'true' })).toThrow();
    expect(() => trustProxyHops({ TRUST_PROXY: '1.5' })).toThrow();
  });
});
