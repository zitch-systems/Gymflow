import 'server-only';
import { createAdminClient } from '@/lib/supabase/admin';
import { GYM_SETTLEMENT_COLUMNS, type GymSettlement } from '@/lib/gym-columns';
import { load } from '@/lib/load';
import { redactOperationalText } from '@/lib/operational-core';

// A gym's settlement routing (Paystack subaccount) and commission terms are
// not readable by end-user sessions (20261211140100_gym_private_columns), so a
// checkout opened on a member's behalf reads them here, on the service role.
// The caller has already established which gym the member belongs to.
//
// Returns null when the row can't be read. Callers opening a checkout must
// treat that as "payments unavailable" rather than proceeding without a
// subaccount, which would settle the gym's money to the platform account.
export async function loadGymSettlement(gymId: string): Promise<GymSettlement | null> {
  try {
    const { data } = await load(createAdminClient().from('gyms').select(GYM_SETTLEMENT_COLUMNS).eq('id', gymId).maybeSingle());
    return data as unknown as GymSettlement | null;
  } catch (e) {
    console.error(`[gym-settlement] payout account of gym ${gymId} not known:`, redactOperationalText((e as Error).message));
    return null;
  }
}
