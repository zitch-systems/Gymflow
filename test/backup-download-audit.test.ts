import { describe, expect, it, vi } from 'vitest';

// A backup download hands over every member's data, so it is audit-logged.
const m = vi.hoisted(() => ({ audit: vi.fn() }));
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }));
vi.mock('@/lib/auth/dal', () => ({
  MANAGER_ROLES: ['owner'],
  requireStaff: async () => ({ user: { id: 'staff' }, gym: { id: 'gym' } }),
}));
vi.mock('@/lib/audit', () => ({ logAudit: m.audit }));
vi.mock('@/lib/supabase/server', () => ({ createClient: async () => ({}) }));
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => ({
  from: () => {
    const q: Record<string, unknown> = { select: () => q, eq: () => q, maybeSingle: async () => ({ data: { storage_path: 'gym/b.zip' }, error: null }) };
    return q;
  },
  storage: { from: () => ({ createSignedUrl: async () => ({ data: { signedUrl: 'https://signed' }, error: null }) }) },
}) }));

import { backupDownloadUrl } from '@/lib/actions/backup';

describe('backupDownloadUrl', () => {
  it('records who downloaded which backup', async () => {
    const id = '55555555-5555-4555-8555-555555555555';
    expect(await backupDownloadUrl(id)).toEqual({ ok: true, url: 'https://signed' });
    expect(m.audit).toHaveBeenCalledWith(expect.objectContaining({ action: 'backup_downloaded', actorId: 'staff', gymId: 'gym', recordId: id }));
  });
});
