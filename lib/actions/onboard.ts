'use server';

import { randomBytes } from 'node:crypto';
import { actionError } from '@/lib/action-error';
import { friendlyAuthError } from '@/lib/auth/auth-error';
import { requirePlatformAdmin } from '@/lib/auth/dal';
import { createAdminClient } from '@/lib/supabase/admin';
import { findAccountByEmail } from '@/lib/account-lookup';
import { friendlyDbError } from '@/lib/db-error';
import { splitName } from '@/lib/format';
import { GYM_NAME_MAX, isReservedSlug } from '@/lib/tenant';
import { validatePassword } from '@/lib/auth/password';
import { logAudit } from '@/lib/audit';
import { saveExtra } from '@/lib/load';
import { redactOperationalText } from '@/lib/operational-core';
import { getPlatformSettingsOrThrow, trialEndsAt, type PlatformSettings } from '@/lib/platform-settings';
import { isPlanTier } from '@/lib/platform-plans';
import { removeHalfMadeGym } from '@/lib/provision';
import { gymUrl } from '@/lib/email/brand';
import { sendPlatformEmail, platformAppUrl } from '@/lib/email/send';
import { ownerGymProvisioned } from '@/lib/email/templates/platform';

/** tempPassword and email are set for a brand-new owner account. The operator
 *  sees them once, to pass on by hand if the email never arrives. */
export type OnboardState = { ok: boolean; error: string | null; message?: string; tempPassword?: string; email?: string };

const NOT_CREATED = 'The gym couldn’t be created. Please try again.';
const FAIL = (error: string): OnboardState => ({ ok: false, error });

// A brand-new owner account needs a password it can actually sign in with, and
// one the app's own reset form would accept: 18 random bytes is 144 bits of
// entropy, but a raw base64url draw can legitimately contain no digit or no
// symbol, which validatePassword rejects. Draw until the policy passes, then
// fall back to a suffix that pins the four character classes.
function tempPassword(): string {
  for (let i = 0; i < 8; i++) {
    const candidate = randomBytes(18).toString('base64url');
    if (!validatePassword(candidate)) return candidate;
  }
  return `${randomBytes(18).toString('base64url')}-Aa1`;
}

/** Set up a gym and the account that owns it. Platform admins only.
 *
 *  It is both or neither. Nothing else in GymFlow can give a gym its owner, so
 *  a gym left without one could never be used, and it kept its address: the
 *  operator was told "link them manually", with no way to do that. */
export async function provisionGym(_prev: OnboardState, formData: FormData): Promise<OnboardState> {
  const actor = await requirePlatformAdmin();

  const field = (name: string) => String(formData.get(name) ?? '').trim();
  const name = field('name');
  const slug = field('slug').toLowerCase().replace(/[^a-z0-9-]/g, '');
  const city = field('city').slice(0, 120) || null;
  // Checked here rather than left to the gyms_subscription_plan_valid check
  // constraint, which can't tell the operator which field was wrong.
  const plan = field('plan') || 'starter';
  const ownerName = field('owner_name').slice(0, 120);
  const ownerEmail = field('owner_email').toLowerCase();
  if (!name || !slug) return FAIL('Gym name and subdomain are required.');
  if (!isPlanTier(plan)) return FAIL('Unknown plan.');
  if (name.length > GYM_NAME_MAX) return FAIL(`Gym name must be ${GYM_NAME_MAX} characters or fewer.`);
  // A reserved label (admin, app, api, www …) is the platform's own host: the
  // gym would be created at an address that never resolves to it.
  if (isReservedSlug(slug)) return FAIL(`Subdomain "${slug}" is reserved for GymFlow. Pick another.`);
  if (!/^[a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9])?$/.test(slug)) return FAIL('Subdomain must be 1–40 letters, numbers or hyphens, and can’t start or end with a hyphen.');
  if (!ownerName || !ownerEmail) return FAIL('Enter the owner’s name and email. A gym can’t be used without an owner.');
  if (ownerEmail.length > 254 || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(ownerEmail)) return FAIL('Enter a valid email address for the owner.');

  // Everything that can fail before the gym exists is asked first.
  let admin: ReturnType<typeof createAdminClient>;
  // Commission and trial length come from the platform's own settings row, so
  // the number the console shows is the number a new gym gets. If they can't be
  // read the operator tries again: a gym on the wrong rate is harder to spot.
  let defaults: PlatformSettings;
  try {
    admin = createAdminClient();
    defaults = await getPlatformSettingsOrThrow(admin);
  } catch (e) {
    return FAIL(actionError(e, NOT_CREATED));
  }
  // By sign-in identity, not profiles.email: see findAccountByEmail.
  const found = await findAccountByEmail(admin, ownerEmail);
  if (!found.ok) return FAIL('We couldn’t check whether the owner already has an account. Nothing was created. Please try again.');

  const { data: gym, error: gymErr } = await admin
    .from('gyms')
    // status 'active' (the value gyms_status_check accepts); the trial window
    // is tracked in trial_ends_at, not status.
    .insert({ name, slug, city, subscription_plan: plan, status: 'active', platform_commission_pct: defaults.defaultCommissionPct, trial_ends_at: trialEndsAt(defaults.defaultTrialDays) })
    .select('id')
    .single();
  if (gymErr?.code === '23505') return FAIL(`Subdomain "${slug}" is taken.`);
  if (gymErr || !gym) return FAIL(friendlyDbError(gymErr, NOT_CREATED));

  // Set only for a brand-new account. An existing one keeps the password its
  // owner already knows, and must never be handed a new one from here.
  let pwd: string | undefined;
  let ownerId = found.account?.id;
  const undo = async (error: string): Promise<OnboardState> => {
    if (pwd && ownerId) await saveExtra('the removal of a half-made owner account', admin.auth.admin.deleteUser(ownerId));
    await removeHalfMadeGym(admin, gym.id);
    return FAIL(error);
  };

  if (!ownerId) {
    // A password is not optional here. createUser without one mints an account
    // with no credential at all: the owner could never sign in.
    pwd = tempPassword();
    const { data: created, error: authErr } = await admin.auth.admin.createUser({
      email: ownerEmail,
      password: pwd,
      email_confirm: true,
      user_metadata: { full_name: ownerName, gym_id: gym.id },
    });
    if (authErr || !created?.user) return undo(friendlyAuthError(authErr, 'We couldn’t create the owner’s account, so the gym wasn’t created either. Please try again.'));
    ownerId = created.user.id;
    // Only for the account just made. An existing account's profile is left as
    // it is: rewriting its role and gym would move that person into this gym.
    // full_name is GENERATED in the live DB — write the split parts instead.
    const { error: profileErr } = await admin.from('profiles')
      .upsert({ id: ownerId, user_id: ownerId, email: ownerEmail, ...splitName(ownerName), role: 'owner', gym_id: gym.id });
    if (profileErr) return undo(friendlyDbError(profileErr, NOT_CREATED));
  }
  const { error: linkErr } = await admin.from('gym_staff_links')
    .insert({ user_id: ownerId, gym_id: gym.id, role: 'gym_owner', is_active: true });
  if (linkErr) return undo(friendlyDbError(linkErr, NOT_CREATED));

  logAudit({ action: 'gym_provisioned', table: 'gyms', actorId: actor.id, gymId: gym.id, recordId: gym.id, values: { name, slug, plan, ownerEmail } });

  const live = `${name} is live at ${gymUrl(slug).replace(/^https?:\/\//, '')}.`;
  if (!pwd) {
    return { ok: true, error: null, message: `${live} ${ownerEmail} already has a GymFlow account, so they sign in as usual. We haven’t emailed them: let them know.` };
  }

  // Best-effort: the gym and the account exist either way, and the password is
  // on the operator's screen.
  let mailed = false;
  try {
    mailed = (await sendPlatformEmail({
      to: ownerEmail,
      ...ownerGymProvisioned({
        ownerName,
        gymName: name,
        email: ownerEmail,
        tempPassword: pwd,
        signInUrl: platformAppUrl('/login'),
        gymUrl: gymUrl(slug),
      }),
      template: 'owner_gym_provisioned',
    })).ok;
  } catch (e) {
    console.error('[onboard] sign-in details not emailed:', redactOperationalText((e as Error).message, 300));
  }

  return {
    ok: true,
    error: null,
    message: `${live} ${mailed ? `We emailed ${ownerEmail} their sign-in details.` : `The email to ${ownerEmail} didn’t go out. Share the details below with them.`}`,
    tempPassword: pwd,
    email: ownerEmail,
  };
}
