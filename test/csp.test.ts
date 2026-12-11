import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { contentSecurityPolicy, createNonce, sentryReportUri } from '../lib/csp';

// The CSP is enforced (not report-only) and nonce-based. These pin the parts
// that would silently reopen script injection if someone "fixed" a violation
// by loosening the policy.

function directive(policy: string, name: string): string {
  return policy.split('; ').find((d) => d.startsWith(`${name} `)) ?? '';
}

describe('contentSecurityPolicy', () => {
  const prod = contentSecurityPolicy({ nonce: 'abc123==', supabaseUrl: 'https://ref.supabase.co' });

  it('allows scripts only by nonce + strict-dynamic in production', () => {
    const scripts = directive(prod, 'script-src');
    expect(scripts).toContain("'nonce-abc123=='");
    expect(scripts).toContain("'strict-dynamic'");
    expect(scripts).not.toContain("'unsafe-inline'");
    expect(scripts).not.toContain("'unsafe-eval'");
  });

  it("adds 'unsafe-eval' only for next dev", () => {
    const dev = contentSecurityPolicy({ nonce: 'n', dev: true });
    expect(directive(dev, 'script-src')).toContain("'unsafe-eval'");
  });

  it('keeps framing, plugins and base/form targets locked down', () => {
    expect(directive(prod, 'frame-ancestors')).toBe("frame-ancestors 'none'");
    expect(directive(prod, 'object-src')).toBe("object-src 'none'");
    expect(directive(prod, 'base-uri')).toBe("base-uri 'self'");
    expect(directive(prod, 'form-action')).toBe("form-action 'self'");
    // 'strict-dynamic' would otherwise block the PWA service worker.
    expect(directive(prod, 'worker-src')).toBe("worker-src 'self'");
  });

  it("pins connect-src to this deployment's Supabase project", () => {
    const connect = directive(prod, 'connect-src');
    expect(connect).toContain('https://ref.supabase.co wss://ref.supabase.co');
    expect(connect).not.toContain('*.supabase.co');
    expect(directive(contentSecurityPolicy({ nonce: 'n' }), 'connect-src')).toContain('https://*.supabase.co');
  });

  it('reports to Sentry when a DSN is configured', () => {
    const uri = sentryReportUri('https://key123@o1.ingest.sentry.io/42');
    expect(uri).toBe('https://o1.ingest.sentry.io/api/42/security/?sentry_key=key123');
    expect(contentSecurityPolicy({ nonce: 'n', reportUri: uri })).toMatch(/; report-uri https:\/\/o1\.ingest/);
    expect(sentryReportUri('not a url')).toBeNull();
    expect(sentryReportUri(undefined)).toBeNull();
  });
});

describe('createNonce', () => {
  it('is 128 random bits, base64, different every time', () => {
    const a = createNonce();
    expect(a).toMatch(/^[A-Za-z0-9+/]{22}==$/);
    expect(createNonce()).not.toBe(a);
  });
});

describe('wiring', () => {
  const read = (p: string) => readFileSync(resolve(__dirname, '..', p), 'utf8');

  it('ships the policy as an enforced header, not report-only', () => {
    expect(read('next.config.ts')).not.toContain('Content-Security-Policy-Report-Only');
    expect(read('proxy.ts')).toMatch(/response\.headers\.set\('Content-Security-Policy', csp\)/);
  });

  it('stamps the nonce on the inline theme script in the root layout', () => {
    expect(read('app/layout.tsx')).toMatch(/<script nonce=\{nonce\} dangerouslySetInnerHTML=\{\{ __html: THEME_INIT \}\} \/>/);
  });
});
