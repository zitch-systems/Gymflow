import 'server-only';
import { loadExtra } from '@/lib/load';
import type { createAdminClient } from '@/lib/supabase/admin';

type Admin = ReturnType<typeof createAdminClient>;

export type AccountLookup =
  | { ok: true; account: { id: string; gym_id: string | null } | null }
  | { ok: false };

/**
 * Finds the existing account that signs in with `email`.
 *
 * The match is made against auth.users, the address GoTrue verified, via a
 * service-role-only function. profiles.email must never be used for this: it
 * is a display copy, and a lookup keyed on it let a user plant someone else's
 * address on their own profile and be linked as staff/owner in their place.
 */
export async function findAccountByEmail(admin: Admin, email: string): Promise<AccountLookup> {
  const found = await loadExtra<{ data: string | null }>('the account behind an email address', admin.rpc('auth_user_id_for_email' as never, { p_email: email } as never));
  if (!found) return { ok: false };
  const id = found.data;
  if (!id) return { ok: true, account: null };
  const profile = await loadExtra('the gym of an account', admin.from('profiles').select('gym_id').eq('id', id).maybeSingle());
  if (!profile) return { ok: false };
  return { ok: true, account: { id, gym_id: profile.data?.gym_id ?? null } };
}
