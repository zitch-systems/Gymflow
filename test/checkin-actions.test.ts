import { beforeEach, describe, expect, it, vi } from 'vitest';
import { UserError } from '@/lib/action-error';

// The web app's check-in buttons (lib/actions/checkin.ts): what a member reads
// when their account, or the database, can't be reached.

const m = vi.hoisted(() => ({
  requireMember: vi.fn(), checkIn: vi.fn(), checkOut: vi.fn(), code: vi.fn(), openVisit: vi.fn(),
  redirect: (url: string) => { throw Object.assign(new Error('NEXT_REDIRECT'), { url }); },
}));
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }));
vi.mock('next/navigation', () => ({ redirect: m.redirect, unstable_rethrow: (e: object) => { if ('url' in e) throw e; } }));
vi.mock('@/lib/auth/dal', () => ({ requireMember: m.requireMember }));
vi.mock('@/lib/supabase/server', () => ({ createClient: async () => ({}) }));
vi.mock('@/lib/checkin-core', () => ({ checkInCore: m.checkIn, checkOutCore: m.checkOut, generateCodeCore: m.code, openVisit: m.openVisit }));

import { checkinState, generateCheckinCode, selfCheckIn, selfCheckOut } from '@/lib/actions/checkin';

const buttons = [['check in', selfCheckIn, m.checkIn], ['check out', selfCheckOut, m.checkOut], ['get a code', generateCheckinCode, m.code]] as const;

beforeEach(() => {
  vi.resetAllMocks();
  vi.spyOn(console, 'error').mockImplementation(() => {});
  m.requireMember.mockResolvedValue({ user: { id: 'member-1' }, gym: { id: 'gym-1', name: 'Iron Temple', legacy_full_access: true } });
});

describe.each(buttons)('%s', (_name, press, core) => {
  it('says the account could not be loaded, not "please sign in"', async () => {
    m.requireMember.mockRejectedValue(new UserError('We couldn’t load your account. Please try again.'));
    expect(await press()).toEqual({ ok: false, error: 'We couldn’t load your account. Please try again.' });
    expect(core).not.toHaveBeenCalled();
  });

  it('sends someone who is signed out, or no longer a member here, where every other button does', async () => {
    m.requireMember.mockImplementation(async () => m.redirect('/launch'));
    await expect(press()).rejects.toMatchObject({ url: '/launch' });
  });

  it('shows a reason written for the member, and hides any other', async () => {
    core.mockRejectedValueOnce(new UserError('Your membership could not be loaded. Please try again.'));
    expect(await press()).toEqual({ ok: false, error: 'Your membership could not be loaded. Please try again.' });
    core.mockRejectedValueOnce(new Error('TypeError: fetch failed'));
    expect(await press()).toEqual({ ok: false, error: expect.stringMatching(/Please try again\.$/) });
  });
});

describe('waiting for the front desk to enter the code', () => {
  it('reports whether the member is inside', async () => {
    m.openVisit.mockResolvedValueOnce({ id: 'visit' }).mockResolvedValueOnce(null);
    expect(await checkinState()).toEqual({ checkedIn: true });
    expect(await checkinState()).toEqual({ checkedIn: false });
  });

  // "Not inside" would turn the page to "See you next time!" for a member who is
  // still waiting to be checked out.
  it('says it can’t tell when the visit can’t be read', async () => {
    m.openVisit.mockRejectedValue(new UserError('Your check-in status could not be loaded. Please try again.'));
    expect(await checkinState()).toBeNull();
  });
});
