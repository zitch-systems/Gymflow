import { beforeEach, describe, expect, it, vi } from 'vitest';

// updateMemberProfile: the member's own phone feeds WhatsApp/SMS reminders and
// front-desk lookup, so it must be a valid Nigerian number (stored normalized)
// or blank; the emergency contact may be abroad and is only shape-checked.

const m = vi.hoisted(() => ({
  update: vi.fn(),
  eq: vi.fn(),
  redirect: vi.fn((url: string) => { throw Object.assign(new Error('NEXT_REDIRECT'), { url }); }),
  revalidate: vi.fn(),
}));

vi.mock('next/cache', () => ({ revalidatePath: m.revalidate }));
vi.mock('next/navigation', () => ({ redirect: m.redirect }));
vi.mock('@/lib/auth/dal', () => ({ requireAuth: vi.fn(async () => ({ id: 'u1' })) }));
vi.mock('@/lib/supabase/server', () => ({
  createClient: vi.fn(async () => ({
    from: () => ({
      update: (patch: unknown) => {
        m.update(patch);
        return { eq: async (...a: unknown[]) => { m.eq(...a); return { error: null }; } };
      },
    }),
  })),
}));

import { updateMemberProfile } from '@/lib/actions/profile';

const INIT = { ok: false, error: null };
function form(fields: Record<string, string>) {
  const fd = new FormData();
  for (const [k, v] of Object.entries({ full_name: 'Ada Obi', ...fields })) fd.set(k, v);
  return fd;
}
async function save(fields: Record<string, string>) {
  try {
    return await updateMemberProfile(INIT, form(fields));
  } catch (e) {
    if ((e as Error).message === 'NEXT_REDIRECT') return 'redirected';
    throw e;
  }
}

beforeEach(() => { m.update.mockClear(); m.eq.mockClear(); });

describe('updateMemberProfile phone validation', () => {
  it('stores a valid phone in the normalized local form', async () => {
    expect(await save({ phone: '+234 803 555 1212' })).toBe('redirected');
    expect(m.update).toHaveBeenCalledWith(expect.objectContaining({ phone: '08035551212' }));
    expect(m.eq).toHaveBeenCalledWith('id', 'u1');
  });

  it('clears the phone when left blank', async () => {
    expect(await save({ phone: '  ' })).toBe('redirected');
    expect(m.update).toHaveBeenCalledWith(expect.objectContaining({ phone: null }));
  });

  it('refuses an invalid phone without writing', async () => {
    const r = await save({ phone: '12' });
    expect(r).toEqual({ ok: false, error: expect.stringMatching(/valid phone number/) });
    expect(m.update).not.toHaveBeenCalled();
  });

  it('accepts an international emergency contact but refuses junk', async () => {
    expect(await save({ emergency_contact_phone: '+44 20 7946 0958' })).toBe('redirected');
    expect(m.update).toHaveBeenCalledWith(expect.objectContaining({ emergency_contact_phone: '+44 20 7946 0958' }));
    m.update.mockClear();
    const r = await save({ emergency_contact_phone: 'call my mum' });
    expect(r).toEqual({ ok: false, error: expect.stringMatching(/emergency contact/) });
    expect(m.update).not.toHaveBeenCalled();
  });

  it('stores gender as the value the database accepts and refuses anything else', async () => {
    expect(await save({ gender: 'prefer_not_to_say' })).toBe('redirected');
    expect(m.update).toHaveBeenCalledWith(expect.objectContaining({ gender: 'prefer_not_to_say' }));
    m.update.mockClear();
    const r = await save({ gender: 'Man' });
    expect(r).toEqual({ ok: false, error: expect.stringMatching(/gender/) });
    expect(m.update).not.toHaveBeenCalled();
  });
});
