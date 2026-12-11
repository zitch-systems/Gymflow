import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { contentSecurityPolicy, createNonce, isGymLandingPage, sentryReportUri, standalonePagePolicy } from '../lib/csp';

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

  it("locks <style> elements to the nonce and allows inline only in style attributes", () => {
    const styles = directive(prod, 'style-src');
    expect(styles).toContain("'nonce-abc123=='");
    expect(styles).not.toContain("'unsafe-inline'");
    expect(directive(prod, 'style-src-elem')).toBe(''); // falls back to style-src
    expect(directive(prod, 'style-src-attr')).toBe("style-src-attr 'unsafe-inline'");
  });

  it("gives only a gym landing page inline <style> (its chat widgets inject them), never inline script", () => {
    const landing = contentSecurityPolicy({ nonce: 'abc123==', inlineStyleElements: true });
    const styles = directive(landing, 'style-src');
    expect(styles).toContain("'unsafe-inline'");
    // A nonce here would make browsers ignore 'unsafe-inline'.
    expect(styles).not.toContain("'nonce-");
    expect(directive(landing, 'script-src')).toBe(directive(contentSecurityPolicy({ nonce: 'abc123==' }), 'script-src'));
    expect(directive(landing, 'script-src')).not.toContain("'unsafe-inline'");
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

describe('isGymLandingPage', () => {
  it('matches /g/<slug> on any host and the root of a gym subdomain only', () => {
    expect(isGymLandingPage('/g/iron', 'localhost:3000')).toBe(true);
    expect(isGymLandingPage('/', 'iron.gymflow.ng')).toBe(true);
    expect(isGymLandingPage('/', 'gymflow.ng')).toBe(false);
    expect(isGymLandingPage('/', 'www.gymflow.ng')).toBe(false);
    expect(isGymLandingPage('/login', 'iron.gymflow.ng')).toBe(false);
    expect(isGymLandingPage('/dashboard', 'gymflow.ng')).toBe(false);
    expect(isGymLandingPage('/gyms', 'gymflow.ng')).toBe(false);
  });
});

describe('standalonePagePolicy', () => {
  it('allows nothing but the nonce-carrying inline script and style', () => {
    const p = standalonePagePolicy('n0nce==');
    expect(directive(p, 'default-src')).toBe("default-src 'none'");
    expect(directive(p, 'script-src')).toBe("script-src 'nonce-n0nce=='");
    expect(directive(p, 'style-src')).toBe("style-src 'nonce-n0nce=='");
    expect(directive(p, 'frame-ancestors')).toBe("frame-ancestors 'none'");
    expect(directive(p, 'base-uri')).toBe("base-uri 'none'");
    expect(directive(p, 'form-action')).toBe("form-action 'none'");
    expect(p).not.toContain('unsafe');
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

  it('relaxes style elements only for the gym landing page', () => {
    expect(read('proxy.ts')).toMatch(/inlineStyleElements: isGymLandingPage\(request\.nextUrl\.pathname, request\.headers\.get\('host'\)\)/);
  });

  it('stamps the nonce on the inline theme script in the root layout', () => {
    expect(read('app/layout.tsx')).toMatch(/<script nonce=\{nonce\} dangerouslySetInnerHTML=\{\{ __html: THEME_INIT \}\} \/>/);
  });
});

describe('/api/app/pay/callback page', () => {
  it('ships a strict policy whose nonce is the one on its inline script and style', async () => {
    // No reference: answers straight away without touching Paystack.
    const { GET } = await import('../app/api/app/pay/callback/route');
    const res = await GET(new Request('https://gymflow.test/api/app/pay/callback'));
    const policy = res.headers.get('content-security-policy') ?? '';
    const nonce = /script-src 'nonce-([^']+)'/.exec(policy)?.[1];
    expect(nonce).toMatch(/^[A-Za-z0-9+/]{22}==$/);
    expect(policy).toBe(standalonePagePolicy(nonce!));
    const html = await res.text();
    expect(html).toContain(`<script nonce="${nonce}">`);
    expect(html).toContain(`<style nonce="${nonce}">`);
    // Every inline <script>/<style> carries it — nothing slips through un-nonced.
    expect(html.match(/<script\b/g)?.length).toBe(1);
    expect(html.match(/<style\b/g)?.length).toBe(1);
    // A fresh nonce per response.
    const again = await GET(new Request('https://gymflow.test/api/app/pay/callback'));
    expect(again.headers.get('content-security-policy')).not.toBe(policy);
  });
});
