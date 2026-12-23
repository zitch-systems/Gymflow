import 'server-only';
import type { createAdminClient } from '@/lib/supabase/admin';
import { OFFLINE_GYM_FILTER } from '@/lib/gym-status';
import { getContacts, GYM_EMAIL_COLUMNS, type EmailGym } from '@/lib/email/recipients';

type Admin = ReturnType<typeof createAdminClient>;

/**
 * Gym branding + member contact details for a scheduled fan-out, in two round
 * trips. Doing it per row is an N+1. GYM_EMAIL_COLUMNS rather than the notif_*
 * toggles alone: these messages carry the gym's logo, colour and subdomain, and
 * a narrow select quietly posts them dressed as GymFlow with links pointing at
 * the wrong host.
 */
export async function emailTargets(admin: Admin, gymIds: string[], memberIds: string[]) {
  const [{ data: gyms, error: gymsError }, contacts] = await Promise.all([
    // Offline gyms drop out of the map here, and every fan-out skips a member
    // whose gym is missing (`if (!gym ...) return`): a gym GymFlow has switched
    // off stops sending mail dressed in its own logo, colour and subdomain, a
    // subdomain whose landing page now 404s.
    admin.from('gyms').select(GYM_EMAIL_COLUMNS).in('id', [...new Set(gymIds)])
      .not('status', 'in', OFFLINE_GYM_FILTER),
    getContacts(admin, memberIds),
  ]);
  if (gymsError) throw new Error(`Email gym lookup failed: ${gymsError.message}`);
  return {
    gymById: new Map(((gyms ?? []) as unknown as EmailGym[]).map((g) => [g.id, g])),
    contactById: new Map(contacts.map((c) => [c.id, c])),
  };
}

/** gyms.name is nullable and holds blanks from early imports; "your membership
 *  at  ends today" is worse than a generic noun. */
export const gymNameOf = (gym: { name?: string | null }): string => (gym.name ?? '').trim() || 'Your gym';
