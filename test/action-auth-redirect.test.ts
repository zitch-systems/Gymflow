import { describe, it, expect, vi } from 'vitest';
import { redirect } from 'next/navigation';

// An action wrapped in try/catch used to swallow requireMember's redirect to
// /login and show the member "NEXT_REDIRECT" as the error. The redirect must
// reach Next so an expired session lands on the sign-in page.
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }));
vi.mock('@/lib/auth/dal', () => ({ requireMember: async () => redirect('/login') }));
vi.mock('@/lib/supabase/server', () => ({ createClient: async () => ({}) }));
vi.mock('@/lib/rate-limit', () => ({ rateLimit: async () => true }));

import { bookClass, cancelBooking } from '@/lib/actions/booking';

function form(entries: Record<string, string>) {
  const f = new FormData();
  for (const [k, v] of Object.entries(entries)) f.set(k, v);
  return f;
}

describe('server actions and an expired session', () => {
  it('booking lets the sign-in redirect through instead of showing it as an error', async () => {
    await expect(bookClass({ ok: false } as never, form({ scheduleId: 's1' }))).rejects.toThrow('NEXT_REDIRECT');
  });

  it('cancelling does the same', async () => {
    await expect(cancelBooking({ ok: false } as never, form({ bookingId: 'b1' }))).rejects.toThrow('NEXT_REDIRECT');
  });
});
