import { describe, expect, it } from 'vitest';
import { normalizeWebsite } from '@/lib/website-url';

describe('normalizeWebsite', () => {
  it('adds https to bare domains', () => {
    expect(normalizeWebsite('powerhouse.ng')).toBe('https://powerhouse.ng');
    expect(normalizeWebsite('www.powerhouse.com.ng/about')).toBe('https://www.powerhouse.com.ng/about');
  });
  it('keeps http(s) URLs', () => {
    expect(normalizeWebsite('https://powerhouse.ng/')).toBe('https://powerhouse.ng');
    expect(normalizeWebsite('http://powerhouse.ng/classes?x=1')).toBe('http://powerhouse.ng/classes?x=1');
  });
  it('rejects other schemes, embedded user info and non-domains', () => {
    expect(normalizeWebsite('javascript:alert(1)')).toBeNull();
    expect(normalizeWebsite('mailto:hi@gym.ng')).toBeNull();
    expect(normalizeWebsite('ftp://gym.ng')).toBeNull();
    expect(normalizeWebsite('https://someone@gym.ng')).toBeNull();
    expect(normalizeWebsite('my gym')).toBeNull();
    expect(normalizeWebsite('localhost')).toBeNull();
    expect(normalizeWebsite('')).toBeNull();
  });
});
