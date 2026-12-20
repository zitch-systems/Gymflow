import { describe, expect, it, vi } from 'vitest';

// A reply over WhatsApp's 4096-character cap would be truncated at send but
// logged in full, so it is refused before anything leaves the server.
const m = vi.hoisted(() => ({ requireStaff: vi.fn(), send: vi.fn() }));
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }));
vi.mock('@/lib/auth/dal', () => ({ MANAGER_ROLES: ['owner'], requireStaff: m.requireStaff }));
vi.mock('@/lib/whatsapp/notify', () => ({ sendStaffReply: m.send }));
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => ({}) }));
vi.mock('@/lib/supabase/server', () => ({ createClient: async () => ({}) }));

import { replyToContact } from '@/lib/actions/whatsapp';

describe('replyToContact', () => {
  it('refuses a reply longer than WhatsApp delivers, before auth or send', async () => {
    const f = new FormData();
    f.set('contact_id', '33333333-3333-4333-8333-333333333333');
    f.set('body', 'x'.repeat(4097));
    const r = await replyToContact({ ok: false, error: null }, f);
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/4,096/);
    expect(m.requireStaff).not.toHaveBeenCalled();
    expect(m.send).not.toHaveBeenCalled();
  });
});
