import 'server-only';
import type { SupabaseClient } from '@supabase/supabase-js';
import { createSubaccount, getSubaccount, updateSubaccountCommission } from '@/lib/paystack';
import { planGymSplitFix } from '@/lib/reconcile-core';

// Where a gym's member payments go: the payout account marked active, the
// Paystack subaccount behind it, and the copy of both on the gym's own row,
// which is what every checkout reads.
//
// Used by the owner's payout settings (lib/actions/payout-accounts.ts) and by
// the reconciliation sweep (lib/reconcile.ts reconcileGymSplits). One
// implementation, so the sweep's repair can't drift from the original setup.

/* eslint-disable @typescript-eslint/no-explicit-any */
// See lib/checkin-core.ts for why the client type is loose here: this runs
// against both the cookie-scoped SSR client (payout-accounts.ts) and the
// service-role admin client (the reconciliation sweep).
type Sb = SupabaseClient<any, any, any>;

export type PayoutAccount = {
  id: string; gym_id: string; bank_name: string; bank_code: string;
  account_number: string; account_name: string; verified: boolean; is_active: boolean;
  paystack_subaccount_code: string | null;
};

export const PAYOUT_ACCOUNT_COLUMNS =
  'id, gym_id, bank_name, bank_code, account_number, account_name, verified, is_active, paystack_subaccount_code';

/** `error` can hold Paystack's own words. It is for GymFlow's operators. */
export type Connected = { ok: true; subaccountCode: string } | { ok: false; error: string };

/** Open a Paystack subaccount for this bank account and save its code. */
export async function createAccountSubaccount(
  supabase: Sb, account: PayoutAccount, businessName: string, commissionPct: number,
): Promise<Connected> {
  if (!process.env.PAYSTACK_SECRET_KEY) return { ok: false, error: 'PAYSTACK_SECRET_KEY is not set' };
  const sub = await createSubaccount({
    businessName,
    bankCode: account.bank_code,
    accountNumber: account.account_number,
    percentageCharge: commissionPct,
  });
  if (!sub.ok) return sub;
  // A code we didn't manage to keep is a subaccount no checkout will ever use.
  const { data: saved, error } = await supabase.from('gym_payout_accounts')
    .update({ paystack_subaccount_code: sub.subaccountCode } as never)
    .eq('id', account.id).select('id').maybeSingle();
  if (error || !saved) {
    return { ok: false, error: `Paystack connected the account, but its code could not be saved: ${error?.message ?? 'the account is no longer there'}` };
  }
  return { ok: true, subaccountCode: sub.subaccountCode };
}

/** Make sure Paystack can send this account its share of a payment, on the
 *  gym's current terms, before anything is pointed at it.
 *
 *  An account the gym used before keeps the subaccount it had then. Since that
 *  time the gym's commission may have changed, which is only ever pushed to the
 *  subaccount in use, and Paystack may no longer know the code at all. */
export async function connectAccount(
  supabase: Sb, account: PayoutAccount, businessName: string, commissionPct: number,
): Promise<Connected> {
  const code = account.paystack_subaccount_code;
  if (!code) return createAccountSubaccount(supabase, account, businessName, commissionPct);

  const lookup = await getSubaccount(code);
  const plan = planGymSplitFix({
    subaccountStatus: lookup.ok ? 'found' : lookup.status === 404 ? 'not_found' : 'lookup_failed',
    livePct: lookup.ok ? lookup.data.percentageCharge : null,
    dbPct: commissionPct,
  });
  if (plan === 'recreate') return createAccountSubaccount(supabase, account, businessName, commissionPct);
  if (plan === 'retry_later') return { ok: false, error: lookup.ok ? 'the subaccount could not be checked' : lookup.error };
  if (plan === 'push_commission') {
    const push = await updateSubaccountCommission(code, commissionPct);
    if (!push.ok) return push;
  }
  return { ok: true, subaccountCode: code };
}

/** What the database said when it didn't make the change. `refused` means it
 *  answered, so nothing changed. Without an answer the change may have gone
 *  through. */
export type SwitchFailure = { refused: boolean; error: { message: string; code?: string | null } };

/** Make one of the gym's saved accounts the one member payments go to, or none,
 *  and copy it to the gym's row. `remove` deletes another account in the same
 *  step. Either all of it happens or none of it does (public.use_payout_account). */
export async function switchPayoutAccount(
  supabase: Sb, gymId: string, change: { to: string | null; remove?: string },
): Promise<SwitchFailure | null> {
  const { error, status } = await supabase.rpc('use_payout_account', {
    p_gym_id: gymId,
    p_account_id: change.to ?? undefined,
    p_remove_id: change.remove,
  });
  return error && { refused: status > 0 && Boolean(error.code), error };
}
