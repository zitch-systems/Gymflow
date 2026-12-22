import 'server-only';

import { createClient as createSupabaseClient } from '@supabase/supabase-js';
import { actionError } from '@/lib/action-error';
import { friendlyDbError } from '@/lib/db-error';
import { createAdminClient } from '@/lib/supabase/admin';
import { splitName } from '@/lib/format';
import { load, saveExtra } from '@/lib/load';
import { OFFLINE_GYM_FILTER } from '@/lib/gym-status';
import type { Database } from '@/lib/database.types';

// Shared gym sign-up helpers used by both the web /join flow and the native
// mobile app's /api/app/* endpoints. Kept server-only — every path here needs
// the service role (a joining user has no privileges on the gym yet).

export type PublicGym = {
  id: string; name: string; slug: string;
  brand_color: string | null; logo_url: string | null; member_code: string;
  // Not public in the branding sense — no caller renders these, and the /api/app
  // responses build their own object rather than spreading this one. They're
  // here because every entry point that turns a member code into a gym has to
  // answer "does this gym's plan include the member app?" before it lets anyone
  // in, and that answer needs the tier AND the grandfather flag.
  subscription_plan: string | null; legacy_full_access: boolean | null;
};

const PUBLIC_GYM_COLS = 'id, name, slug, brand_color, logo_url, member_code, subscription_plan, legacy_full_access';

// Normalise a user-typed code: uppercase, strip anything outside the code
// alphabet (spaces, dashes, ambiguous look-alikes the user might substitute).
export function normalizeMemberCode(raw: string): string {
  return raw.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 12);
}

// A Supabase client that does auth WITHOUT cookies and returns the session in
// the response body — for native apps (no browser cookie jar). Uses the anon
// key; the caller still needs valid credentials.
export function createApiAuthClient() {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const anon = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
  if (!url || !anon) throw new Error('Supabase is not configured.');
  return createSupabaseClient<Database>(url, anon, {
    auth: { autoRefreshToken: false, persistSession: false },
  });
}

// Excludes gyms the platform has switched off. This is the only way the mobile
// API turns a member code into a gym, so the filter is what stops /api/app/signup
// making a new account in a suspended tenant — a path the older "hide the
// console" style of suspension left wide open, and one that no password rotation
// can close because the attacker never needs an existing account.
//
// Throws when it can't be read. "No gym found for that code" is only for codes
// that belong to no gym.
export async function resolveGymByCode(code: string): Promise<PublicGym | null> {
  const normalized = normalizeMemberCode(code);
  if (!normalized) return null;
  const admin = createAdminClient();
  const { data } = await load(admin.from('gyms')
    .select(PUBLIC_GYM_COLS)
    .eq('member_code', normalized)
    .not('status', 'in', OFFLINE_GYM_FILTER)
    .maybeSingle());
  return (data as PublicGym | null) ?? null;
}

export type ProvisionMemberResult =
  | { ok: true; created: boolean }
  | { ok: false; error: string };

const JOIN_FAILED = 'We couldn’t add you to this gym. Please try again.';

// Link an auth user to a gym as a member (idempotent). Service-role: a joining
// user has no privileges on the gym yet. Never demotes an existing profile's
// role: staff joining another gym as a member keep theirs.
// `created` tells "linked just now" from "was already a member here", so a
// reopened join link doesn't mail the welcome again to someone who has been
// training there for a year.
export async function provisionMember(params: {
  userId: string; email: string; gymId: string; fullName?: string | null; phone?: string | null;
  onboardingMethod: 'join_link' | 'mobile_app' | 'whatsapp';
}): Promise<ProvisionMemberResult> {
  let admin: ReturnType<typeof createAdminClient>;
  try { admin = createAdminClient(); } catch (e) { return { ok: false, error: actionError(e, JOIN_FAILED) }; }

  const { data: existing, error: linkReadErr } = await admin
    .from('gym_member_links').select('id, is_active').eq('user_id', params.userId).eq('gym_id', params.gymId).limit(1).maybeSingle();
  if (linkReadErr) return { ok: false, error: friendlyDbError(linkReadErr, JOIN_FAILED) };
  // A suspended link is not a membership, and a join link must not undo what
  // the gym decided. Reporting it as joined sent the member to /launch, which
  // found no role and asked them to name a gym of their own.
  if (existing && existing.is_active === false) {
    return { ok: false, error: 'This gym has suspended your membership account. Ask the front desk to reactivate it.' };
  }
  if (existing) return { ok: true, created: false };

  const { data: profile, error: profileReadErr } = await admin.from('profiles').select('id, phone').eq('id', params.userId).maybeSingle();
  if (profileReadErr) return { ok: false, error: friendlyDbError(profileReadErr, JOIN_FAILED) };
  if (!profile) {
    // full_name is GENERATED in the live DB: write first/last, never full_name.
    const { error } = await admin.from('profiles').insert({
      id: params.userId, user_id: params.userId, email: params.email, ...splitName(params.fullName), phone: params.phone ?? null, role: 'member', gym_id: params.gymId,
    });
    if (error) return { ok: false, error: friendlyDbError(error, JOIN_FAILED) };
  } else if (params.phone && !(profile as { phone?: string | null }).phone) {
    // Existing profile with no phone on file (e.g. a prior partial signup): fill it in.
    await saveExtra('a joining member’s phone number', admin.from('profiles').update({ phone: params.phone }).eq('id', params.userId));
  }

  const { error: linkErr } = await admin.from('gym_member_links').insert({
    user_id: params.userId, member_id: params.userId, gym_id: params.gymId,
    is_active: true, status: 'active', onboarding_method: params.onboardingMethod, joined_at: new Date().toISOString(),
  });
  // A double tap: the other request linked them between our check and this write.
  if (linkErr?.code === '23505') return { ok: true, created: false };
  if (linkErr) return { ok: false, error: friendlyDbError(linkErr, JOIN_FAILED) };
  return { ok: true, created: true };
}
