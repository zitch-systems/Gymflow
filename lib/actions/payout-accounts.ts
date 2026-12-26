'use server';

import { actionError } from '@/lib/action-error';
import { friendlyDbError } from '@/lib/db-error';
import { revalidatePath } from 'next/cache';
import { requireStaff } from '@/lib/auth/dal';
import { verifyPassword } from '@/lib/auth/actions';
import { createClient } from '@/lib/supabase/server';
import { logAudit } from '@/lib/audit';
import { alertGymPayoutChanged } from '@/lib/payout-alerts';
import { resolveAccount, DEFAULT_PLATFORM_COMMISSION_PCT } from '@/lib/paystack';
import {
  connectAccount, switchPayoutAccount, PAYOUT_ACCOUNT_COLUMNS,
  type PayoutAccount as Account, type SwitchFailure,
} from '@/lib/payout-sync';
import { loadGymSettlement } from '@/lib/gym-settlement';
import { reportProviderProblem } from '@/lib/provider-problem';
import { isUuid } from '@/lib/uuid';
import { reportProblem } from '@/lib/user-problem';

// Payout-account changes redirect every future member payment for the whole gym
// — a hijacked or compromised manager account could reroute a full billing
// cycle into their own bank. Restrict to the owner role only, matching the
// posture of platform-billing.ts's OWNER_ROLES. Password step-up still applies
// on top of this so a stolen owner session isn't enough on its own.
const OWNER_ROLES = ['gym_owner', 'owner'] as const;

/** `note` goes with a success that isn't the whole story. */
export type PayoutState = { ok: boolean; error: string | null; note?: string };

const MAX_ACCOUNTS = 4;
const GONE = 'That account is no longer saved. Reload the page to see the current list.';

type Client = Awaited<ReturnType<typeof createClient>>;

const last4 = (account: { account_number: string }) => account.account_number.slice(-4);

/** Get Paystack ready to send this account its share, before anything points at
 *  it. An account used to be made active first and connected after. Whenever
 *  Paystack was having trouble that left the gym with an active account it could
 *  not send money to: members' payments stayed with GymFlow, the owner was told
 *  the switch had worked, and nothing ever tried again. */
async function connect(supabase: Client, account: Account, gym: { id: string; name: string }): Promise<boolean> {
  // Without Paystack no member pays online, so there is nothing to connect.
  if (!process.env.PAYSTACK_SECRET_KEY) return true;
  const settlement = await loadGymSettlement(gym.id);
  // Guessing the commission would open the subaccount at the wrong rate.
  const connected = settlement
    ? await connectAccount(supabase, account, gym.name, Number(settlement.platform_commission_pct ?? DEFAULT_PLATFORM_COMMISSION_PCT))
    : { ok: false as const, error: 'the gym’s commission could not be read' };
  if (connected.ok) return true;
  await reportProviderProblem('a gym’s bank account could not be connected', connected.error, { gymId: gym.id, source: 'payout-settings' });
  return false;
}

function switchError(failure: SwitchFailure, what: string): string {
  if (failure.refused) return friendlyDbError(failure.error, `${what}. Nothing was changed. Please try again.`);
  console.error('[payout] no answer to a payout account change:', failure.error.message);
  reportProblem('a change of payout account gave no answer', failure.error);
  return `${what}, or we didn’t hear back. Reload the page to see which account is active before you try again.`;
}

// Add a payout account (up to MAX_ACCOUNTS). Requires the caller's password
// (step-up authorization — this is a money-redirection surface, so a hijacked
// session alone isn't enough) and, whenever Paystack is configured, a
// successful bank-name resolution (verification — the account must be real,
// not just typed in). Without Paystack keys there's no way to verify
// automatically, so that check is skipped and the account is saved
// unverified, same as before. When the gym has no active account, the new one
// becomes active automatically.
export async function addPayoutAccount(_prev: PayoutState, formData: FormData): Promise<PayoutState> {
  const bank_name = String(formData.get('bank_name') ?? '').trim();
  const bank_code = String(formData.get('bank_code') ?? '').trim();
  const account_number = String(formData.get('account_number') ?? '').trim();
  const account_name = String(formData.get('account_name') ?? '').trim();
  const password = String(formData.get('password') ?? '');
  if (!bank_name || !/^\d{3,6}$/.test(bank_code) || !/^\d{10}$/.test(account_number) || !account_name) {
    return { ok: false, error: 'Pick a bank and enter a 10-digit account number and the account name.' };
  }
  try {
    const { user, gym } = await requireStaff(OWNER_ROLES);
    const reauth = await verifyPassword(password);
    if (reauth.error) return { ok: false, error: reauth.error };
    const supabase = await createClient();

    const { data: existing, error: readError } = await supabase.from('gym_payout_accounts')
      .select('id, is_active, account_number, bank_code').eq('gym_id', gym.id);
    if (readError) return { ok: false, error: friendlyDbError(readError, 'We couldn’t check your saved accounts. Nothing was saved. Please try again.') };
    const rows = (existing as unknown as { id: string; is_active: boolean; account_number: string; bank_code: string }[]) ?? [];
    if (rows.length >= MAX_ACCOUNTS) return { ok: false, error: `You can save up to ${MAX_ACCOUNTS} payout accounts.` };
    if (rows.some((r) => r.account_number === account_number && r.bank_code === bank_code)) {
      return { ok: false, error: 'That account is already saved.' };
    }

    let resolvedName = account_name;
    let verified = false;
    if (process.env.PAYSTACK_SECRET_KEY) {
      const r = await resolveAccount(account_number, bank_code);
      if (!r.ok) return { ok: false, error: r.error || 'Could not verify this account with the bank. Check the details and try again.' };
      resolvedName = r.accountName || account_name;
      verified = true;
    }

    const { data: inserted, error } = await supabase.from('gym_payout_accounts').insert({
      gym_id: gym.id, bank_name, bank_code, account_number, account_name: resolvedName,
      verified, is_active: false,
    } as never).select(PAYOUT_ACCOUNT_COLUMNS).single();
    if (error) return { ok: false, error: friendlyDbError(error) };
    const account = inserted as unknown as Account;

    logAudit({ action: 'payout_account_added', table: 'gym_payout_accounts', actorId: user.id, gymId: gym.id, recordId: account.id, values: { bank_name, last4: last4(account), verified } });
    await alertGymPayoutChanged({ gymId: gym.id, gymName: gym.name, action: 'added', bankName: bank_name, last4: last4(account), actorId: user.id });

    // The account is saved either way. It only takes payments once it's active.
    let note: string | undefined;
    if (!rows.some((r) => r.is_active)) {
      const inUse = await connect(supabase, account, gym)
        && !(await switchPayoutAccount(supabase, gym.id, { to: account.id }));
      if (!inUse) {
        note = 'Your account is saved, but it isn’t receiving payments yet: we couldn’t connect it just now. '
          + 'Choose “Make active” on it in a few minutes. Until then, GymFlow holds what your members pay online.';
      }
    }
    revalidatePath('/admin/settings');
    return note ? { ok: true, error: null, note } : { ok: true, error: null };
  } catch (e) {
    return { ok: false, error: actionError(e) };
  }
}

// Switch which saved account is active — the actual money-redirection step,
// so it needs the caller's password (step-up authorization) and, whenever
// Paystack is configured, a verified account (an unverified account can't
// become the one receiving real payouts). Self-service among the gym's own
// accounts otherwise — no platform approval.
export async function setActivePayoutAccount(_prev: PayoutState, formData: FormData): Promise<PayoutState> {
  const accountId = String(formData.get('account_id') ?? '');
  const password = String(formData.get('password') ?? '');
  if (!isUuid(accountId)) return { ok: false, error: 'Invalid account.' };
  try {
    const { user, gym } = await requireStaff(OWNER_ROLES);
    const reauth = await verifyPassword(password);
    if (reauth.error) return { ok: false, error: reauth.error };
    const supabase = await createClient();
    const { data, error } = await supabase.from('gym_payout_accounts')
      .select(PAYOUT_ACCOUNT_COLUMNS)
      .eq('id', accountId).eq('gym_id', gym.id).maybeSingle();
    if (error) return { ok: false, error: friendlyDbError(error, 'We couldn’t load that account. Nothing was changed. Please try again.') };
    const account = data as unknown as Account | null;
    if (!account) return { ok: false, error: GONE };
    if (process.env.PAYSTACK_SECRET_KEY && !account.verified) {
      return { ok: false, error: 'This account still needs bank verification before it can receive payouts.' };
    }

    // Already the active account: nothing changes, so no write and no
    // "payout changed" alert to the owner.
    if (account.is_active) return { ok: true, error: null };

    if (!(await connect(supabase, account, gym))) {
      return { ok: false, error: 'We couldn’t connect this account for online payments just now. Nothing was changed. Please try again in a few minutes.' };
    }
    const failed = await switchPayoutAccount(supabase, gym.id, { to: account.id });
    if (failed) return { ok: false, error: switchError(failed, 'We couldn’t switch your payout account') };

    logAudit({ action: 'payout_account_activated', table: 'gym_payout_accounts', actorId: user.id, gymId: gym.id, recordId: account.id, values: { last4: last4(account) } });
    await alertGymPayoutChanged({ gymId: gym.id, gymName: gym.name, action: 'activated', bankName: account.bank_name, last4: last4(account), actorId: user.id });
    revalidatePath('/admin/settings');
    return { ok: true, error: null };
  } catch (e) {
    return { ok: false, error: actionError(e) };
  }
}

// Remove a saved account — requires the caller's password (step-up
// authorization), same as switching the active account. If the removed
// account was active, the newest remaining account (if any) takes over.
export async function removePayoutAccount(_prev: PayoutState, formData: FormData): Promise<PayoutState> {
  const accountId = String(formData.get('account_id') ?? '');
  const password = String(formData.get('password') ?? '');
  if (!isUuid(accountId)) return { ok: false, error: 'Invalid account.' };
  try {
    const { user, gym } = await requireStaff(OWNER_ROLES);
    const reauth = await verifyPassword(password);
    if (reauth.error) return { ok: false, error: reauth.error };
    const supabase = await createClient();
    const { data, error: readError } = await supabase.from('gym_payout_accounts')
      .select('id, is_active, account_number, bank_name').eq('id', accountId).eq('gym_id', gym.id).maybeSingle();
    if (readError) return { ok: false, error: friendlyDbError(readError, 'We couldn’t load that account. Nothing was removed. Please try again.') };
    const account = data as unknown as { id: string; is_active: boolean; account_number: string; bank_name: string } | null;
    if (!account) return { ok: false, error: GONE };

    let successor: Account | null = null;
    if (account.is_active) {
      // Only one that's actually verified (when verification is possible at
      // all), so removing the active account can't silently hand payouts to an
      // unverified one without ever going through setActivePayoutAccount's checks.
      let others = supabase.from('gym_payout_accounts')
        .select(PAYOUT_ACCOUNT_COLUMNS)
        .eq('gym_id', gym.id).neq('id', account.id)
        .order('created_at', { ascending: false }).limit(1);
      if (process.env.PAYSTACK_SECRET_KEY) others = others.eq('verified', true);
      const { data: next, error: nextError } = await others.maybeSingle();
      if (nextError) return { ok: false, error: friendlyDbError(nextError, 'We couldn’t check your other accounts. Nothing was removed. Please try again.') };
      successor = next as unknown as Account | null;
      if (successor && !(await connect(supabase, successor, gym))) {
        return {
          ok: false,
          error: `Your payments would go to ${successor.bank_name} ••••${last4(successor)} next, but we couldn’t connect it just now. Nothing was removed. Please try again in a few minutes.`,
        };
      }
      const failed = await switchPayoutAccount(supabase, gym.id, { to: successor?.id ?? null, remove: account.id });
      if (failed) return { ok: false, error: switchError(failed, 'We couldn’t remove that account') };
    } else {
      // Only while it's still inactive: made active in another tab since, it
      // needs the step above.
      const { data: removed, error } = await supabase.from('gym_payout_accounts')
        .delete().eq('id', account.id).eq('gym_id', gym.id).eq('is_active', false).select('id');
      if (error) return { ok: false, error: friendlyDbError(error) };
      if (!removed?.length) return { ok: false, error: 'That account has changed since you opened this page. Reload it and try again.' };
    }

    logAudit({
      action: 'payout_account_removed', table: 'gym_payout_accounts', actorId: user.id, gymId: gym.id, recordId: account.id,
      values: { last4: last4(account), ...(successor ? { now_active_last4: last4(successor) } : {}) },
    });
    // The account that took over is where the money goes from now on, and the
    // first email only names the one that's gone.
    await Promise.all([
      alertGymPayoutChanged({ gymId: gym.id, gymName: gym.name, action: 'removed', bankName: account.bank_name, last4: last4(account), actorId: user.id }),
      successor && alertGymPayoutChanged({ gymId: gym.id, gymName: gym.name, action: 'activated', bankName: successor.bank_name, last4: last4(successor), actorId: user.id }),
    ]);
    revalidatePath('/admin/settings');
    return { ok: true, error: null };
  } catch (e) {
    return { ok: false, error: actionError(e) };
  }
}
