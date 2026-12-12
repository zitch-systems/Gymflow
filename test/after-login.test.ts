import { describe, expect, it } from 'vitest';
import { afterLoginPath } from '@/lib/auth/after-login';

// The only place sign-in may return to is a staff-invite link. Anything else
// must fall back to role routing (/launch), or `next=` becomes an open redirect.
describe('afterLoginPath', () => {
  const token = 'A'.repeat(43);

  it('accepts a staff-invite path', () => {
    expect(afterLoginPath(`/staff-invite/${token}`)).toBe(`/staff-invite/${token}`);
  });

  it.each([
    ['absolute URL', `https://evil.example/staff-invite/${token}`],
    ['protocol-relative', `//evil.example/staff-invite/${token}`],
    ['other page', '/admin'],
    ['launch', '/launch'],
    ['short token', '/staff-invite/abc'],
    ['nested path', `/staff-invite/${token}/x`],
    ['query string', `/staff-invite/${token}?x=1`],
    ['encoded slash', `/staff-invite/${token}%2F..`],
    ['backslash trick', `/\\evil.example/staff-invite/${token}`],
    ['empty', ''],
  ])('refuses %s', (_label, value) => {
    expect(afterLoginPath(value)).toBeNull();
  });

  it('refuses non-strings', () => {
    expect(afterLoginPath(null)).toBeNull();
    expect(afterLoginPath(undefined)).toBeNull();
    expect(afterLoginPath(new File([], 'x'))).toBeNull();
  });
});
