'use server';

import { redirect } from 'next/navigation';
import { createClient } from '@/lib/supabase/server';
import { actionError } from '@/lib/action-error';
import { normalizeNgPhone, firstName } from '@/lib/format';
import { provisionMember } from '@/lib/gym-signup';
import { validatePassword } from '@/lib/auth/password';
import { alreadyAnswered, CANT_CREATE_ACCOUNT, friendlyAuthError, signUpUnavailable } from '@/lib/auth/auth-error';
import { replaceEarlierSignup, type SignupDetails } from '@/lib/auth/repeat-signup';
import { accountUnavailable, authUnreachable } from '@/lib/auth/unreachable';
import { adminOrNull, GYM_EMAIL_COLUMNS, type EmailGym } from '@/lib/email/recipients';
import { memberAppUrl, sendGymEmail } from '@/lib/email/send';
import { MEMBER_TEMPLATES, welcome } from '@/lib/email/templates/member';
import { clientIp, rateLimit } from '@/lib/rate-limit';
import { load, loadExtra } from '@/lib/load';
import { redactOperationalText } from '@/lib/operational-core';
import { OFFLINE_GYM_FILTER } from '@/lib/gym-status';
import { classIntent, launchWithClass, memberLanding } from '@/lib/join-class';
import { membersCan } from '@/lib/entitlements';
import { lockedOut, reportProblem } from '@/lib/user-problem';

export type JoinState = { error: string | null };

/** The gym as the join flow needs it: enough to link a member, plus everything
 *  the welcome mail is dressed in. member_code isn't in GYM_EMAIL_COLUMNS — it's
 *  the code a member types to find their gym from a fresh app install. */
type JoinGym = EmailGym & { member_code: string | null };

// Both join paths end in a welcome email dressed in the gym's own logo, colour
// and subdomain, so this reads the branding columns in the lookup the flow was
// doing anyway — a second round-trip on the join path buys nothing.
const JOIN_GYM_COLUMNS = `${GYM_EMAIL_COLUMNS}, member_code`;

// Resolving to null for an offline gym is what stops the join: every caller
// (joinAsNew, joinAsCurrent, healJoin) already treats a missing gym as "no such
// gym". Without the filter a suspended tenant kept acquiring members — a real
// auth account, an active gym_member_links row and a gym-branded welcome email
// pointing at a subdomain the platform had taken down.
//
// Throws when it can't be read. That isn't a bad link, and "ask your gym for a
// fresh one" sent people away with a link that worked.
async function gymBySlug(slug: string): Promise<JoinGym | null> {
  // No service key in previews. Gyms are publicly readable, so the visitor's own
  // session does as well.
  const db = adminOrNull() ?? await createClient();
  const { data } = await load(db.from('gyms').select(JOIN_GYM_COLUMNS).eq('slug', slug)
    .not('status', 'in', OFFLINE_GYM_FILTER).maybeSingle());
  return data as unknown as JoinGym | null;
}

const BAD_LINK = 'This invite link isn’t valid — ask your gym for a fresh one.';
const CANT_OPEN = 'We couldn’t open this gym just now. Your link is fine: please try again in a moment.';

/**
 * The welcome both join paths send.
 *
 * Same template as a front-desk addition (lib/actions/admin-member.ts), minus
 * the set-a-password link: someone who signed themselves up chose their own
 * password on the way in. Best-effort and last in the action — the membership
 * link is already written, and joining must not fail because Resend did.
 */
async function sendJoinWelcome(gym: JoinGym, to: { email: string; fullName: string | null }): Promise<void> {
  if (!to.email) return;
  try {
    const spec = MEMBER_TEMPLATES.welcome;
    await sendGymEmail({
      gym, to, template: spec.template, category: spec.category,
      ...welcome({
        gymName: (gym.name ?? '').trim() || 'Your gym',
        firstName: firstName(to.fullName),
        dashboardUrl: memberAppUrl(gym),
        can: membersCan(gym),
        memberCode: gym.member_code,
      }),
    });
  } catch (e) {
    console.error('[join] welcome email not sent:', redactOperationalText((e as Error).message, 300));
  }
}

// New member: create the account and have Supabase email a link to confirm it.
// Opening that signs them in, and /launch links them to the gym (healJoin).
export async function joinAsNew(_prev: JoinState, formData: FormData): Promise<JoinState> {
  const slug = String(formData.get('slug') ?? '').trim();
  const fullName = String(formData.get('full_name') ?? '').trim();
  const email = String(formData.get('email') ?? '').trim();
  const password = String(formData.get('password') ?? '');
  const phone = normalizeNgPhone(String(formData.get('phone') ?? ''));
  // A class booked from the landing page: carried through confirmation and
  // /launch so the member lands on it, not on a generic dashboard.
  const classId = classIntent(formData.get('class_id'));
  if (!slug) return { error: 'Missing gym link — ask your gym for a fresh invite.' };
  if (!fullName) return { error: 'Enter your name.' };
  // Public form: an unbounded name would ride into Auth metadata, the profile
  // and every gym-branded email. Same 120 the staff-side forms keep.
  if (fullName.length > 120) return { error: 'That name is too long — 120 characters at most.' };
  if (email.length > 254) return { error: 'Enter a valid email address.' };
  if (!phone) return { error: 'Enter a valid phone number (e.g. 080 1234 5678).' };
  if (!email || !password) return { error: 'Enter your email and password.' };
  const pwErr = validatePassword(password);
  if (pwErr) return { error: pwErr };

  // Public account creation must not bypass the anti-abuse controls on the
  // owner signup flow. Run these before touching Auth so a blocked request
  // creates neither a user nor a confirmation email.
  const ip = await clientIp();
  const [ipOk, emailOk] = await Promise.all([
    rateLimit(`member-join:ip:${ip}`, 5, 3600),
    rateLimit(`member-join:email:${email.toLowerCase()}`, 3, 3600),
  ]);
  if (!ipOk || !emailOk) {
    return { error: lockedOut('signing up', 'Too many sign-ups with this email or from this internet connection. It clears within an hour.',
      'Too many join attempts. Please wait an hour and try again.') };
  }

  let gym: JoinGym | null;
  try {
    gym = await gymBySlug(slug);
  } catch (e) {
    return { error: actionError(e, CANT_OPEN) };
  }
  if (!gym) return { error: BAD_LINK };

  let details: SignupDetails;
  try {
    details = await replaceEarlierSignup(email, password, { full_name: fullName, phone, join_gym_slug: slug });
  } catch (e) {
    return { error: signUpUnavailable('join', e) };
  }

  const supabase = await createClient();
  const { data, error } = await supabase.auth.signUp({
    email,
    password,
    options: {
      emailRedirectTo: `${process.env.NEXT_PUBLIC_SITE_URL ?? ''}/auth/confirm?next=${encodeURIComponent(launchWithClass(classId))}`,
      data: details,
    },
  });
  if (error) {
    if (await alreadyAnswered(error, 'join')) redirect('/login?check-email=1');
    return { error: friendlyAuthError(error, CANT_CREATE_ACCOUNT) };
  }
  // An existing address comes back as a user with no identities. Answer it
  // exactly like a new signup so the form can't be used to test which emails
  // have accounts; the join page already says "Already have an account? Sign
  // in, then open this link again."
  if (data.user && (data.user.identities?.length ?? 0) === 0) redirect('/login?check-email=1');
  if (!data.user) return { error: 'Could not create the account. Please try again.' };

  // Never service-role-confirm a public signup. Without this boundary, anyone
  // can create and immediately control an account for an email address they do
  // not own. The confirmation callback establishes the session, and /launch
  // provisions the member from the signed user_metadata breadcrumb above.
  if (!data.session) redirect('/login?check-email=1');

  // Confirmations can be disabled in local/preview environments. If Auth
  // legitimately returned a session, preserve that supported path and link the
  // member immediately.
  const prov = await provisionMember({ userId: data.user.id, email, gymId: gym.id, fullName, phone: details.phone, onboardingMethod: 'join_link' });
  if (!prov.ok) {
    console.error(`[join] provisioning failed for ${data.user.id}: ${prov.error}`);
    reportProblem('a new member could not be added to their gym', prov.error, { gymId: gym.id });
    redirect(launchWithClass(classId)); // self-heals via join_gym_slug
  }

  // Name and address both came off the form, so there's nothing to look up.
  // Must run before the redirect below — redirect() throws to unwind.
  if (prov.created) await sendJoinWelcome(gym, { email, fullName });
  redirect(memberLanding(classId));
}

// Already signed in: link the current account to this gym as a member.
export async function joinAsCurrent(_prev: JoinState, formData: FormData): Promise<JoinState> {
  const slug = String(formData.get('slug') ?? '').trim();
  const classId = classIntent(formData.get('class_id'));
  if (!slug) return { error: 'Missing gym link — ask your gym for a fresh invite.' };

  const supabase = await createClient();
  const { data: { user }, error } = await supabase.auth.getUser();
  if (!user && authUnreachable(error)) return { error: accountUnavailable('join', error).message };
  if (!user) redirect(`/join/${encodeURIComponent(slug)}`);

  let gym: JoinGym | null;
  try {
    gym = await gymBySlug(slug);
  } catch (e) {
    return { error: actionError(e, CANT_OPEN) };
  }
  if (!gym) return { error: BAD_LINK };

  const prov = await provisionMember({ userId: user.id, email: user.email ?? '', gymId: gym.id, onboardingMethod: 'join_link' });
  if (!prov.ok) return { error: prov.error };

  // Reading the profile just to greet them by name isn't worth a round-trip when
  // email is switched off — or when they were already a member here.
  if (prov.created && process.env.RESEND_API_KEY) {
    const profile = await loadExtra('a joining member’s name', supabase.from('profiles').select('email, full_name').eq('id', user.id).maybeSingle());
    await sendJoinWelcome(gym, {
      email: (profile?.data?.email ?? user.email ?? '').trim(),
      fullName: profile?.data?.full_name ?? null,
    });
  }
  redirect(launchWithClass(classId));
}

// /launch's self-heal for an authenticated account whose join provisioning
// failed: re-link the CURRENT user to the gym recorded in their own signup
// metadata. Every export of a 'use server' module is a callable POST endpoint,
// so this trusts only the session — never a caller-supplied identity. An
// earlier version took (userId, email, slug, phone) as arguments and did
// service-role writes with them, which let an unauthenticated request enrol an
// arbitrary user id into any (public) gym slug. All identity now comes from
// getUser(); slug/phone come from that user's own metadata.
//
// Throws when it can't find out who this is or what they belong to, which shows
// the "Try again" page. False means there is nothing to join.
export async function healJoin(): Promise<boolean> {
  const supabase = await createClient();
  const { data: { user }, error } = await supabase.auth.getUser();
  if (!user && authUnreachable(error)) throw accountUnavailable('joining a gym', error);
  if (!user) return false;

  // user_metadata is writable by the user themselves (auth.updateUser can set
  // arbitrary keys). A long-lived account could stamp `join_gym_slug` on their
  // own metadata and call this to self-enrol into any gym slug. Guard by only
  // treating this as a bootstrap heal for accounts that are BOTH in the middle
  // of signing up AND have never joined a gym yet. That keeps the legitimate
  // signup → confirmation → /launch handoff working while neutralising the
  // metadata-poisoning attack.
  //
  // "In the middle" is a day from the last confirmation email, which only an
  // unconfirmed account is ever sent, and not from when the account was made:
  // someone who signed up again the next day was told we couldn't add them.
  const startedAt = Date.parse(user.confirmation_sent_at ?? user.created_at ?? '');
  const HEAL_WINDOW_MS = 24 * 60 * 60 * 1000;
  if (!Number.isFinite(startedAt) || Date.now() - startedAt > HEAL_WINDOW_MS) return false;
  const { data: existing } = await load(supabase
    .from('gym_member_links').select('id').eq('user_id', user.id).limit(1).maybeSingle());
  if (existing) return false;

  const meta = (user.user_metadata as Record<string, unknown> | null) ?? {};
  const slug = String(meta.join_gym_slug ?? '').trim();
  if (!slug) return false;

  const gym = await gymBySlug(slug);
  if (!gym) return false;

  const phone = meta.phone != null ? String(meta.phone) : null;
  const fullName = String(meta.full_name ?? '').trim().slice(0, 120) || null;
  const prov = await provisionMember({
    userId: user.id, email: user.email ?? '', gymId: gym.id, fullName, phone: normalizeNgPhone(phone), onboardingMethod: 'join_link',
  });
  // Email confirmation is on in production, so this is where nearly every web
  // join is completed. Only the path that skips confirmation used to send the
  // welcome, so people who joined through a gym's link never got one.
  if (prov.ok && prov.created) await sendJoinWelcome(gym, { email: user.email ?? '', fullName });
  return prov.ok;
}
