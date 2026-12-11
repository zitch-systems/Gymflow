import 'server-only';
import { createAdminClient } from '@/lib/supabase/admin';
import { GYM_SETTLEMENT_COLUMNS, type GymSettlement } from '@/lib/gym-columns';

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
    const admin = createAdminClient();
    const { data, error } = await admin.from('gyms').select(GYM_SETTLEMENT_COLUMNS).eq('id', gymId).maybeSingle();
    if (error || !data) return null;
    return data as unknown as GymSettlement;
  } catch {
    return null;
  }
}
