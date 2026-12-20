import { beforeEach, describe, expect, it, vi } from 'vitest';

// removeGymPhoto takes a URL from the client. It must only remove a photo that
// is in this gym's gallery, and only delete storage under the gallery folder —
// never the logo or an instructor avatar named by a crafted URL.
const GYM_ID = '11111111-1111-1111-1111-111111111111';
const BASE = 'https://x.supabase.co/storage/v1/object/public/gym-assets';
const PHOTO = `${BASE}/${GYM_ID}/gallery/1-abc.jpg`;

const m = vi.hoisted(() => ({
  gallery: [] as string[],
  updates: [] as unknown[],
  removed: [] as string[][],
}));
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }));
vi.mock('@/lib/auth/dal', () => ({
  MANAGER_ROLES: ['owner'],
  getGymPrivateSettings: vi.fn(),
  requireStaff: async () => ({ user: { id: 'staff' }, gym: { id: GYM_ID, slug: 'g', gallery_urls: m.gallery } }),
}));
vi.mock('@/lib/audit', () => ({ logAudit: vi.fn() }));
vi.mock('@/lib/paystack', () => ({ createSubaccount: vi.fn(), resolveAccount: vi.fn(), DEFAULT_PLATFORM_COMMISSION_PCT: 5 }));
vi.mock('@/lib/rate-limit', () => ({ rateLimit: vi.fn() }));
vi.mock('@/lib/email/send', () => ({ sendPlatformEmail: vi.fn(), platformAppUrl: () => 'https://x' }));
vi.mock('@/lib/email/recipients', () => ({ getGymOwnerEmails: vi.fn() }));
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => ({}) }));
vi.mock('@/lib/supabase/server', () => ({ createClient: async () => ({
  from: () => ({ update: (v: unknown) => { m.updates.push(v); return { eq: async () => ({ error: null }) }; } }),
  storage: { from: () => ({ remove: async (p: string[]) => { m.removed.push(p); return { error: null }; } }) },
}) }));

import { removeGymPhoto } from '@/lib/actions/gym';

const post = (url: string) => { const f = new FormData(); f.set('url', url); return removeGymPhoto({ ok: false, error: null }, f); };

beforeEach(() => { m.gallery = [PHOTO]; m.updates.length = 0; m.removed.length = 0; });

describe('removeGymPhoto', () => {
  it('removes a gallery photo and its object', async () => {
    expect((await post(PHOTO)).ok).toBe(true);
    expect(m.updates).toEqual([{ gallery_urls: [] }]);
    expect(m.removed).toEqual([[`${GYM_ID}/gallery/1-abc.jpg`]]);
  });

  it.each([
    `${BASE}/${GYM_ID}/logo-1.png`,
    `${BASE}/${GYM_ID}/avatars/someone-1.jpg`,
  ])('refuses a URL that is not in the gallery: %s', async (url) => {
    expect((await post(url)).ok).toBe(false);
    expect(m.updates).toEqual([]);
    expect(m.removed).toEqual([]);
  });

  it('keeps the object when a gallery entry points outside the gallery folder', async () => {
    const odd = `${BASE}/${GYM_ID}/gallery/../logo-1.png`;
    m.gallery = [odd];
    expect((await post(odd)).ok).toBe(true);
    expect(m.removed).toEqual([]);
  });
});
