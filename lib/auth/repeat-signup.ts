import 'server-only';
import { randomBytes } from 'node:crypto';
import type { User } from '@supabase/supabase-js';
import { findAccountByEmail } from '@/lib/account-lookup';
import { authErrorCode } from '@/lib/auth/auth-error';
import { authUnreachable } from '@/lib/auth/unreachable';
import { adminOrNull } from '@/lib/email/recipients';
import { splitName } from '@/lib/format';
import { createApiAuthClient } from '@/lib/gym-signup';
import { load, save, saveExtra } from '@/lib/load';
import type { createAdminClient } from '@/lib/supabase/admin';

type Admin = ReturnType<typeof createAdminClient>;

// Signing up with an address whose account was never confirmed.
//
// It may be someone starting over because the email didn't come, someone the
// front desk added, or a stranger using an address that isn't theirs. Supabase
// ignores what was typed this time and emails a link that confirms the account
// as it was. So the password people had just chosen never worked. And a stranger
// could sign up with somebody else's address first, wait for them to do the same
// and open the link, and then sign in to their account.
//
// Until the link is opened nobody has shown the address is theirs. So unless the
// passwords match, which only the same person can manage, no password and no
// phone number typed before then counts: a phone number is how WhatsApp
// recognises a member. Whoever opens the link gives both (app/auth/confirm,
// app/reset-password).

/** What our sign-up forms put on an account. */
export type SignupDetails = { full_name?: string; phone?: string | null; join_gym_slug?: string; gym_name?: string };

const DETAIL_KEYS = ['full_name', 'first_name', 'last_name', 'phone', 'join_gym_slug', 'gym_name', 'signup_source'] as const;

/** The account that signs in with this address, if nobody has confirmed it yet.
 *  Throws when that can't be found out. */
export async function unconfirmedAccount(admin: Admin, email: string): Promise<User | null> {
  const found = await findAccountByEmail(admin, email);
  if (!found.ok) throw new Error('the account could not be looked up');
  if (!found.account) return null;
  const { data, error } = await admin.auth.admin.getUserById(found.account.id);
  if (error) throw new Error(`the account could not be read: ${error.message}`);
  return data.user.email_confirmed_at ? null : data.user;
}

/**
 * Call before auth.signUp, which then sends the link, and record only the details
 * this returns. Changes nothing for a new address or a confirmed account.
 *
 * Throws when it can't tell, and the sign-up must stop there: going ahead would
 * confirm whatever was on the account before.
 */
export async function replaceEarlierSignup(email: string, password: string, details: SignupDetails): Promise<SignupDetails> {
  const admin = adminOrNull(); // Null in a local set-up without the service key.
  const account = admin && await unconfirmedAccount(admin, email);
  if (!admin || !account) return details;

  // The password the account already has: the same person, trying again.
  const auth = createApiAuthClient();
  const { error: refusal } = await auth.auth.signInWithPassword({ email, password });
  if (!refusal) {
    // Confirmed in the last moment, so it isn't ours to change any more.
    await auth.auth.signOut({ scope: 'local' });
    return details;
  }
  if (authUnreachable(refusal)) throw new Error(`the password could not be checked: ${refusal.message}`);
  const samePerson = authErrorCode(refusal) === 'email_not_confirmed';
  const kept = samePerson ? details : { ...details, phone: null };

  // What the front desk wrote down about someone it added stays as it is.
  const { data: addedByGym } = await load(admin.from('gym_member_links')
    .select('id').eq('user_id', account.id).eq('onboarding_method', 'admin').limit(1));
  const replaceDetails = !addedByGym?.length;

  const { error } = await admin.auth.admin.updateUserById(account.id, {
    // Never told to anyone. The ending satisfies any rule about kinds of character.
    ...(samePerson ? {} : { password: `${randomBytes(32).toString('base64url')}aA1!` }),
    ...(replaceDetails ? { user_metadata: { ...Object.fromEntries(DETAIL_KEYS.map((key) => [key, null])), ...kept } } : {}),
    app_metadata: { whatsapp_signup: null, ...(samePerson ? {} : { choose_password: true }) },
  });
  if (error) throw new Error(`the earlier sign-up could not be replaced: ${error.message}`);

  // The profile was made with the first attempt's name and phone number.
  if (replaceDetails) {
    await save(admin.from('profiles')
      .update({ ...splitName(kept.full_name), phone: kept.phone ?? null })
      .eq('id', account.id));
  }
  return kept;
}

function mustChoosePassword(user: User | null): user is User {
  return user?.app_metadata?.choose_password === true;
}

/** Where a link from our email leads, now that it has signed this person in: to
 *  `next`, or first to choosing the password for an account that has none. Gym
 *  owners are never asked for a phone number. */
export function afterConfirming(user: User | null, next: string): string {
  if (!mustChoosePassword(user)) return next;
  const asksPhone = !user.user_metadata?.phone && !user.user_metadata?.gym_name;
  return `/reset-password?${new URLSearchParams({ new: '1', ...(asksPhone ? { phone: '1' } : {}), next })}`;
}

/** Record that they chose it, with the phone number they gave. True when this was
 *  the last step of a sign-up rather than an ordinary password reset. */
export async function passwordChosen(user: User, phone: string | null): Promise<boolean> {
  if (!mustChoosePassword(user)) return false;
  const admin = adminOrNull();
  if (!admin) return true;
  const { error } = await admin.auth.admin.updateUserById(user.id, {
    ...(phone ? { user_metadata: { phone } } : {}), app_metadata: { choose_password: null },
  });
  // At worst they are asked once more, the next time they open a link.
  if (error) console.error('[repeat-signup] could not record that a password was chosen:', error.message);
  if (phone) await saveExtra('a new member’s phone number', admin.from('profiles').update({ phone }).eq('id', user.id));
  return true;
}
