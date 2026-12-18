/**
 * The OAuth 2.1 endpoints, as an Express router.
 *
 *   GET  /.well-known/oauth-authorization-server    RFC 8414 AS metadata
 *   GET  /.well-known/oauth-protected-resource[/mcp] RFC 9728 PR metadata
 *   POST /oauth/register                            RFC 7591 dynamic registration
 *   GET  /oauth/authorize                           sign-in + consent page
 *   POST /oauth/authorize                           approve -> redirect with code
 *   POST /oauth/token                               code / refresh_token grants
 *
 * Deliberately absent: any endpoint that could reveal META_ACCESS_TOKEN.
 * OAuth here authenticates the CALLER to this connector; the Meta credential
 * stays server-side in metaClient.ts and is never part of any grant, token,
 * or response. An OAuth token proves "you may ask this connector to read
 * Meta config for you" — it is never itself a Meta credential.
 */
import express, { Router, type Request, type Response } from 'express';

import type { Config } from '../config.js';
import { renderConsentPage, renderErrorPage } from './consent.js';
import {
  AuthorizationCodeStore,
  startCodeSweep,
  verifyPkce,
} from './codes.js';
import {
  ClientError,
  checkClientSecret,
  lookupClient,
  registerClient,
  validateRedirectUri,
  type ClientMetadata,
} from './clients.js';
import { sign, verify, safeEqualString } from './sign.js';
import {
  ACCESS_TOKEN_TTL_SECONDS,
  issueAccessToken,
  issueRefreshToken,
  verifyRefreshToken,
} from './tokens.js';

export const OAUTH_SCOPE = 'mcp:read';
export const OAUTH_WRITE_SCOPE = 'mcp:write';

/** Scopes a token carries. `mcp:write` is the only thing that unlocks write tools. */
export function hasWriteScope(scope: string | undefined): boolean {
  return (scope ?? '').split(/\s+/).includes(OAUTH_WRITE_SCOPE);
}

/**
 * Normalise a requested scope. Unknown scopes are refused rather than copied
 * into the token, and `mcp:write` can only be granted on a write-enabled
 * instance. Read is always included.
 */
export function normalizeScope(requested: string | undefined, config: Config): string | null {
  const parts = new Set((requested ?? OAUTH_SCOPE).split(/\s+/).filter(Boolean));
  for (const p of parts) if (p !== OAUTH_SCOPE && p !== OAUTH_WRITE_SCOPE) return null;
  if (parts.has(OAUTH_WRITE_SCOPE) && config.readOnly) return null;
  return parts.has(OAUTH_WRITE_SCOPE) ? `${OAUTH_SCOPE} ${OAUTH_WRITE_SCOPE}` : OAUTH_SCOPE;
}

export function baseUrl(req: Request, config: Config): string {
  if (config.publicBaseUrl) return config.publicBaseUrl.replace(/\/+$/, '');
  const proto = (req.header('x-forwarded-proto') || req.protocol || 'https').split(',')[0]!.trim();
  const host = (req.header('x-forwarded-host') || req.header('host') || 'localhost').split(',')[0]!.trim();
  return `${proto}://${host}`;
}

export function resourceUri(req: Request, config: Config): string {
  return `${baseUrl(req, config)}/mcp`;
}

interface PendingRequest extends Record<string, unknown> {
  typ: 'authz';
  cid: string;
  ru: string;
  cc: string;
  st: string | undefined;
  sc: string;
  rs: string | undefined;
  exp: number;
}

export const LOGIN_MAX_FAILURES = 10;
export const LOGIN_LOCKOUT_MS = 15 * 60_000;

/**
 * Counts wrong consent passphrases per caller address. The general per-IP
 * limit (60/min by default) would still allow tens of thousands of guesses a
 * day against the one secret that can grant mcp:write; after
 * LOGIN_MAX_FAILURES misses inside LOGIN_LOCKOUT_MS the address is refused
 * until the window ends. A correct passphrase clears the count.
 */
export class LoginThrottle {
  private readonly failures = new Map<string, { count: number; resetAt: number }>();

  constructor(
    private readonly maxFailures = LOGIN_MAX_FAILURES,
    private readonly windowMs = LOGIN_LOCKOUT_MS,
  ) {}

  isLocked(who: string, now: number = Date.now()): boolean {
    const entry = this.failures.get(who);
    if (!entry) return false;
    if (entry.resetAt <= now) {
      this.failures.delete(who);
      return false;
    }
    return entry.count >= this.maxFailures;
  }

  recordFailure(who: string, now: number = Date.now()): void {
    const entry = this.failures.get(who);
    if (!entry || entry.resetAt <= now) {
      this.failures.set(who, { count: 1, resetAt: now + this.windowMs });
    } else {
      entry.count += 1;
    }
  }

  clear(who: string): void {
    this.failures.delete(who);
  }

  sweep(now: number = Date.now()): void {
    for (const [who, entry] of this.failures) if (entry.resetAt <= now) this.failures.delete(who);
  }
}

function startLoginThrottleSweep(throttle: LoginThrottle, intervalMs = 60_000): void {
  const timer = setInterval(() => throttle.sweep(), intervalMs);
  timer.unref();
}

function noStore(res: Response): void {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Pragma', 'no-cache');
}

function oauthError(res: Response, status: number, code: string, description: string): void {
  noStore(res);
  res.status(status).json({ error: code, error_description: description });
}

function param(req: Request, name: string): string | undefined {
  const fromQuery = req.query[name];
  if (typeof fromQuery === 'string' && fromQuery) return fromQuery;
  const body = req.body as Record<string, unknown> | undefined;
  const fromBody = body?.[name];
  if (typeof fromBody === 'string' && fromBody) return fromBody;
  return undefined;
}

function redirectError(
  res: Response,
  redirectUri: string,
  code: string,
  description: string,
  state: string | undefined,
): void {
  const url = new URL(redirectUri);
  url.searchParams.set('error', code);
  url.searchParams.set('error_description', description);
  if (state) url.searchParams.set('state', state);
  noStore(res);
  res.redirect(302, url.toString());
}

export function buildOAuthRouter(config: Config): Router {
  const router = Router();
  const codes = new AuthorizationCodeStore();
  startCodeSweep(codes);
  const loginThrottle = new LoginThrottle();
  startLoginThrottleSweep(loginThrottle);

  const key = config.oauthSigningKey;
  const staticClient = config.oauthStaticClient;
  const allowedHosts = config.oauthAllowedRedirectHosts;

  router.use(express.urlencoded({ extended: false, limit: '64kb' }));

  // ---------------------------------------------------------------- metadata
  const asMetadata = (req: Request) => {
    const base = baseUrl(req, config);
    return {
      issuer: base,
      authorization_endpoint: `${base}/oauth/authorize`,
      token_endpoint: `${base}/oauth/token`,
      registration_endpoint: `${base}/oauth/register`,
      scopes_supported: config.readOnly ? [OAUTH_SCOPE] : [OAUTH_SCOPE, OAUTH_WRITE_SCOPE],
      response_types_supported: ['code'],
      response_modes_supported: ['query'],
      grant_types_supported: ['authorization_code', 'refresh_token'],
      token_endpoint_auth_methods_supported: [
        'none',
        'client_secret_post',
        'client_secret_basic',
      ],
      code_challenge_methods_supported: ['S256'],
      service_documentation: 'https://github.com/zitch-systems/gymflow/tree/main/gymflow-meta-connector',
    };
  };

  const prMetadata = (req: Request) => {
    const base = baseUrl(req, config);
    return {
      resource: resourceUri(req, config),
      authorization_servers: [base],
      scopes_supported: config.readOnly ? [OAUTH_SCOPE] : [OAUTH_SCOPE, OAUTH_WRITE_SCOPE],
      bearer_methods_supported: ['header'],
      resource_documentation: 'https://github.com/zitch-systems/gymflow/tree/main/gymflow-meta-connector',
    };
  };

  router.get('/.well-known/oauth-authorization-server', (req, res) => {
    noStore(res);
    res.status(200).json(asMetadata(req));
  });

  for (const path of ['/.well-known/oauth-protected-resource', '/.well-known/oauth-protected-resource/mcp']) {
    router.get(path, (req, res) => {
      noStore(res);
      res.status(200).json(prMetadata(req));
    });
  }

  // ------------------------------------------------------------ registration
  router.post('/oauth/register', (req, res) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    try {
      const client = registerClient(
        {
          redirectUris: body.redirect_uris,
          clientName: body.client_name,
          tokenEndpointAuthMethod: body.token_endpoint_auth_method,
        },
        { key, allowedHosts },
      );
      noStore(res);
      res.status(201).json({
        client_id: client.clientId,
        ...(client.clientSecret ? { client_secret: client.clientSecret } : {}),
        client_id_issued_at: client.metadata.iat,
        ...(client.clientSecret ? { client_secret_expires_at: 0 } : {}),
        redirect_uris: client.metadata.redirectUris,
        client_name: client.metadata.clientName,
        token_endpoint_auth_method: client.metadata.tokenEndpointAuthMethod,
        grant_types: ['authorization_code', 'refresh_token'],
        response_types: ['code'],
        scope: OAUTH_SCOPE,
      });
    } catch (err) {
      if (err instanceof ClientError) {
        oauthError(res, 400, err.code, err.message);
        return;
      }
      oauthError(res, 400, 'invalid_client_metadata', 'Could not register this client.');
    }
  });

  // ------------------------------------------------------------- authorize
  function validateAuthorizeRequest(
    req: Request,
    res: Response,
  ): { client: ClientMetadata; redirectUri: string; state: string | undefined } | undefined {
    const clientId = param(req, 'client_id');
    if (!clientId) {
      res.status(400).type('html').send(renderErrorPage('Invalid request', 'Missing client_id.'));
      return undefined;
    }
    const client = lookupClient(clientId, { key, staticClient });
    if (!client) {
      res
        .status(400)
        .type('html')
        .send(renderErrorPage('Unknown client', 'This client_id is not registered with this server.'));
      return undefined;
    }

    const requested = param(req, 'redirect_uri');
    const redirectUri = requested ?? (client.redirectUris.length === 1 ? client.redirectUris[0]! : undefined);
    if (!redirectUri) {
      res
        .status(400)
        .type('html')
        .send(renderErrorPage('Invalid request', 'Missing redirect_uri.'));
      return undefined;
    }
    if (!client.redirectUris.some((uri) => safeEqualString(uri, redirectUri))) {
      res
        .status(400)
        .type('html')
        .send(
          renderErrorPage(
            'Invalid redirect URI',
            'This redirect_uri is not registered for this client, so the request cannot be completed.',
          ),
        );
      return undefined;
    }
    try {
      validateRedirectUri(redirectUri, allowedHosts);
    } catch {
      res
        .status(400)
        .type('html')
        .send(renderErrorPage('Invalid redirect URI', 'This redirect_uri is not permitted by this server.'));
      return undefined;
    }

    return { client, redirectUri, state: param(req, 'state') };
  }

  router.get('/oauth/authorize', (req, res) => {
    const validated = validateAuthorizeRequest(req, res);
    if (!validated) return;
    const { client, redirectUri, state } = validated;

    if (param(req, 'response_type') !== 'code') {
      redirectError(res, redirectUri, 'unsupported_response_type', 'Only response_type=code is supported.', state);
      return;
    }
    const challenge = param(req, 'code_challenge');
    if (!challenge) {
      redirectError(res, redirectUri, 'invalid_request', 'PKCE is required: code_challenge is missing.', state);
      return;
    }
    if ((param(req, 'code_challenge_method') ?? 'plain') !== 'S256') {
      redirectError(
        res,
        redirectUri,
        'invalid_request',
        'code_challenge_method must be S256; plain is not accepted.',
        state,
      );
      return;
    }

    const scope = normalizeScope(param(req, 'scope'), config);
    if (!scope) {
      redirectError(res, redirectUri, 'invalid_scope', 'Requested scope is not available on this connector.', state);
      return;
    }
    const pending: PendingRequest = {
      typ: 'authz',
      cid: param(req, 'client_id')!,
      ru: redirectUri,
      cc: challenge,
      st: state,
      sc: scope,
      rs: param(req, 'resource'),
      exp: Math.floor(Date.now() / 1000) + 600,
    };

    noStore(res);
    res.status(200).type('html').send(
      renderConsentPage({
        clientName: client.clientName,
        redirectUri,
        scope,
        request: sign(pending, key),
        offerWrite: !config.readOnly,
      }),
    );
  });

  router.post('/oauth/authorize', (req, res) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const blob = typeof body.request === 'string' ? body.request : '';
    const pending = verify<PendingRequest>(blob, key);
    if (!pending || pending.typ !== 'authz') {
      res
        .status(400)
        .type('html')
        .send(
          renderErrorPage(
            'Request expired',
            'This authorization request is no longer valid. Start again from the application.',
          ),
        );
      return;
    }

    const who = req.ip || 'unknown';
    if (loginThrottle.isLocked(who)) {
      noStore(res);
      res
        .status(429)
        .type('html')
        .send(
          renderErrorPage(
            'Too many attempts',
            'Too many incorrect passphrases from this address. Wait 15 minutes, then start again from the application.',
          ),
        );
      return;
    }

    const password = typeof body.password === 'string' ? body.password : '';
    if (!safeEqualString(password, config.oauthLoginPassword)) {
      loginThrottle.recordFailure(who);
      noStore(res);
      const client = lookupClient(pending.cid, { key, staticClient });
      res.status(401).type('html').send(
        renderConsentPage({
          clientName: client?.clientName ?? 'Unknown client',
          redirectUri: pending.ru,
          scope: pending.sc,
          request: blob,
          error: 'That passphrase was not correct.',
          offerWrite: !config.readOnly,
        }),
      );
      return;
    }

    loginThrottle.clear(who);

    // Write is granted only by the operator, on the consent screen, on a
    // write-enabled instance. Clients such as claude.ai ask for read alone;
    // the box lets the operator lift that without a client-side change. The
    // checkbox is unsigned on purpose: ticking it is the operator's decision,
    // and the passphrase above is what authorizes it.
    const scope = body.allow_write === '1' && !config.readOnly && !hasWriteScope(pending.sc)
      ? `${OAUTH_SCOPE} ${OAUTH_WRITE_SCOPE}`
      : pending.sc;
    const code = codes.issue({
      clientId: pending.cid,
      redirectUri: pending.ru,
      codeChallenge: pending.cc,
      scope,
      resource: pending.rs,
    });

    const url = new URL(pending.ru);
    url.searchParams.set('code', code);
    if (pending.st) url.searchParams.set('state', pending.st);
    noStore(res);
    res.redirect(302, url.toString());
  });

  // ----------------------------------------------------------------- token
  function clientCredentials(req: Request): { clientId?: string; clientSecret?: string } {
    const header = req.header('authorization');
    if (header?.toLowerCase().startsWith('basic ')) {
      const decoded = Buffer.from(header.slice(6).trim(), 'base64').toString('utf8');
      const sep = decoded.indexOf(':');
      if (sep > 0) {
        // A malformed percent-escape makes decodeURIComponent throw; that must
        // read as failed client authentication, not an unhandled 500.
        try {
          return {
            clientId: decodeURIComponent(decoded.slice(0, sep)),
            clientSecret: decodeURIComponent(decoded.slice(sep + 1)),
          };
        } catch {
          return {};
        }
      }
    }
    return { clientId: param(req, 'client_id'), clientSecret: param(req, 'client_secret') };
  }

  function authenticateClient(req: Request): { ok: boolean; clientId?: string; client?: ClientMetadata } {
    const { clientId, clientSecret } = clientCredentials(req);
    if (!clientId) return { ok: false };
    const client = lookupClient(clientId, { key, staticClient });
    if (!client) return { ok: false };
    if (client.tokenEndpointAuthMethod === 'none') return { ok: true, clientId, client };
    if (!clientSecret) return { ok: false };
    if (!checkClientSecret(clientId, clientSecret, { key, staticClient })) return { ok: false };
    return { ok: true, clientId, client };
  }

  router.post('/oauth/token', (req, res) => {
    const grantType = param(req, 'grant_type');
    const auth = authenticateClient(req);
    if (!auth.ok || !auth.clientId) {
      noStore(res);
      res
        .status(401)
        .set('WWW-Authenticate', 'Basic realm="gymflow-meta-connector"')
        .json({ error: 'invalid_client', error_description: 'Client authentication failed.' });
      return;
    }
    const clientId = auth.clientId;

    if (grantType === 'authorization_code') {
      const code = param(req, 'code');
      const verifier = param(req, 'code_verifier');
      if (!code || !verifier) {
        oauthError(res, 400, 'invalid_request', 'code and code_verifier are both required.');
        return;
      }
      const entry = codes.redeem(code);
      if (!entry) {
        oauthError(res, 400, 'invalid_grant', 'This authorization code is invalid, expired, or already used.');
        return;
      }
      if (!safeEqualString(entry.clientId, clientId)) {
        oauthError(res, 400, 'invalid_grant', 'This authorization code was issued to a different client.');
        return;
      }
      const presentedRedirect = param(req, 'redirect_uri');
      if (presentedRedirect && !safeEqualString(presentedRedirect, entry.redirectUri)) {
        oauthError(res, 400, 'invalid_grant', 'redirect_uri does not match the authorization request.');
        return;
      }
      if (!verifyPkce(verifier, entry.codeChallenge)) {
        oauthError(res, 400, 'invalid_grant', 'PKCE verification failed.');
        return;
      }

      const claims = { clientId, scope: entry.scope, audience: entry.resource };
      noStore(res);
      res.status(200).json({
        access_token: issueAccessToken(claims, key),
        token_type: 'Bearer',
        expires_in: ACCESS_TOKEN_TTL_SECONDS,
        refresh_token: issueRefreshToken(claims, key),
        scope: entry.scope,
      });
      return;
    }

    if (grantType === 'refresh_token') {
      const presented = param(req, 'refresh_token');
      if (!presented) {
        oauthError(res, 400, 'invalid_request', 'refresh_token is required.');
        return;
      }
      const claims = verifyRefreshToken(presented, key);
      if (!claims) {
        oauthError(res, 400, 'invalid_grant', 'This refresh token is invalid or expired.');
        return;
      }
      if (!safeEqualString(claims.clientId, clientId)) {
        oauthError(res, 400, 'invalid_grant', 'This refresh token was issued to a different client.');
        return;
      }
      noStore(res);
      res.status(200).json({
        access_token: issueAccessToken(claims, key),
        token_type: 'Bearer',
        expires_in: ACCESS_TOKEN_TTL_SECONDS,
        refresh_token: issueRefreshToken(claims, key),
        scope: claims.scope,
      });
      return;
    }

    oauthError(res, 400, 'unsupported_grant_type', 'Supported grants: authorization_code, refresh_token.');
  });

  return router;
}
