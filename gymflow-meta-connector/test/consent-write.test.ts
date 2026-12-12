import { createHash, randomBytes } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import express from 'express';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Config } from '../src/config.js';
import { buildOAuthRouter } from '../src/oauth/router.js';
import { sign } from '../src/oauth/sign.js';

const PASS = 'operator-passphrase-for-tests-0123456789';
const KEY = 'signing-key-for-tests-0123456789abcdef0123456789';

function makeConfig(readOnly: boolean): Config {
  return {
    metaAccessToken: 't',
    metaWabaId: '123',
    metaPhoneNumberId: '456',
    metaAppId: undefined,
    metaAppSecret: undefined,
    connectorApiKey: PASS,
    port: 0,
    graphApiVersion: 'v21.0',
    graphApiBaseUrl: 'https://graph.facebook.com',
    graphTimeoutMs: 10_000,
    rateLimitWindowMs: 60_000,
    rateLimitMaxRequests: 30,
    ipRateLimitMaxRequests: 60,
    readOnly,
    requireWriteConfirmation: true,
    publicBaseUrl: 'https://connector.example',
    oauthSigningKey: KEY,
    oauthLoginPassword: PASS,
    oauthAllowedRedirectHosts: ['localhost'],
    oauthStaticClient: undefined,
  };
}

async function serve(config: Config) {
  const app = express();
  app.use(express.json());
  app.use(buildOAuthRouter(config));
  const server = app.listen(0);
  await new Promise((r) => server.once('listening', r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return { server, base };
}

/** Register a client, approve consent (optionally ticking allow_write), redeem the code. */
async function grantedScope(base: string, allowWrite: boolean): Promise<string> {
  const reg = await fetch(`${base}/oauth/register`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      redirect_uris: ['http://localhost/cb'],
      client_name: 'Test',
      token_endpoint_auth_method: 'none',
    }),
  });
  const { client_id } = (await reg.json()) as { client_id: string };

  const verifier = randomBytes(32).toString('base64url');
  const challenge = createHash('sha256').update(verifier).digest('base64url');
  const request = sign(
    {
      typ: 'authz',
      cid: client_id,
      ru: 'http://localhost/cb',
      cc: challenge,
      st: 's',
      sc: 'mcp:read',
      rs: undefined,
      exp: Math.floor(Date.now() / 1000) + 600,
    },
    KEY,
  );
  const form = new URLSearchParams({ request, password: PASS });
  if (allowWrite) form.set('allow_write', '1');
  const approve = await fetch(`${base}/oauth/authorize`, { method: 'POST', body: form, redirect: 'manual' });
  expect(approve.status).toBe(302);
  const code = new URL(approve.headers.get('location')!).searchParams.get('code')!;

  const tok = await fetch(`${base}/oauth/token`, {
    method: 'POST',
    body: new URLSearchParams({
      grant_type: 'authorization_code',
      code,
      code_verifier: verifier,
      client_id,
      redirect_uri: 'http://localhost/cb',
    }),
  });
  expect(tok.status).toBe(200);
  return ((await tok.json()) as { scope: string }).scope;
}

describe('consent screen write opt-in', () => {
  let writable: Awaited<ReturnType<typeof serve>>;
  let readOnly: Awaited<ReturnType<typeof serve>>;
  beforeAll(async () => {
    writable = await serve(makeConfig(false));
    readOnly = await serve(makeConfig(true));
  });
  afterAll(() => {
    writable.server.close();
    readOnly.server.close();
  });

  it('grants mcp:write only when the operator ticks the box on a write-enabled instance', async () => {
    expect(await grantedScope(writable.base, false)).toBe('mcp:read');
    expect((await grantedScope(writable.base, true)).split(' ')).toEqual(['mcp:read', 'mcp:write']);
  });

  it('ignores the box on a read-only instance', async () => {
    expect(await grantedScope(readOnly.base, true)).toBe('mcp:read');
  });
});
