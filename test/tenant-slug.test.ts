import { describe, expect, it } from 'vitest';
import { gymSlugFromHost, isReservedSlug, slugifyGymName, ROOT_DOMAIN } from '@/lib/tenant';

// A gym is reached at <slug>.<root>. Labels the platform keeps for itself never
// resolve to a gym, so a gym must never be created under one.
describe('gym subdomain labels', () => {
  const reserved = ['www', 'app', 'api', 'admin', 'dashboard', 'mail', 'static', 'assets', 'cdn', 'staging'];

  it('never slugifies a gym name onto a reserved label', () => {
    for (const label of reserved) {
      const slug = slugifyGymName(label.toUpperCase());
      expect(slug).toBe(`${label}-gym`);
      expect(isReservedSlug(slug)).toBe(false);
      expect(gymSlugFromHost(`${slug}.${ROOT_DOMAIN}`)).toBe(slug);
    }
  });

  it('recognises reserved labels regardless of case or padding', () => {
    expect(isReservedSlug(' Admin ')).toBe(true);
    expect(isReservedSlug('iron-republic')).toBe(false);
  });

  it('keeps ordinary names readable and bounded', () => {
    expect(slugifyGymName('Iron Republic — Lekki!')).toBe('iron-republic-lekki');
    expect(slugifyGymName('   ')).toBe('gym');
    expect(slugifyGymName('!!!')).toBe('gym');
    const long = slugifyGymName('a'.repeat(39) + ' b c d');
    expect(long.length).toBeLessThanOrEqual(40);
    expect(long.endsWith('-')).toBe(false);
  });

  it('an administrative-sounding name still gets a working address', () => {
    expect(slugifyGymName('Admin Fitness')).toBe('admin-fitness');
    expect(slugifyGymName('App')).toBe('app-gym');
  });
});
