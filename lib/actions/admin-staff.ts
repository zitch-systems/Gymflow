'use server';

import { actionError } from '@/lib/action-error';
import { friendlyDbError } from '@/lib/db-error';
import { friendlyAuthError } from '@/lib/auth/auth-error';
import { randomInt } from 'node:crypto';
import { revalidatePath } from 'next/cache';
import { requireStaff } from '@/lib/auth/dal';
import { createAdminClient } from '@/lib/supabase/admin';
import { createClient } from '@/lib/supabase/server';
import { findAccountByEmail } from '@/lib/account-lookup';
import { splitName } from '@/lib/format';
import { logAudit } from '@/lib/audit';
import { loadExtra, saveExtra } from '@/lib/load';
import { redactOperationalText } from '@/lib/operational-core';
import { supportAddress, type EmailContent } from '@/lib/email';
import { sendPlatformEmail, platformAppUrl } from '@/lib/email/send';
import { getContact, type EmailContact } from '@/lib/email/recipients';
import { staffAccessChanged, staffInvite, staffInvitePending, staffPasswordReset, staffRoleChanged } from '@/lib/email/templates/platform';
import { STAFF_INVITE_TTL_DAYS, hashInviteToken, inviteExpiry, newInviteToken, staffInvitePath } from '@/lib/staff-invites';
import { reportProblem } from '@/lib/user-problem';

export type StaffState = { ok: boolean; error: string | null; message?: string; tempPassword?: string; email?: string; inviteUrl?: string; setPasswordUrl?: string };

// Who may add staff (owner/manager), and which roles they may assign.
const MANAGER_ROLES = ['gym_owner', 'owner', 'manager'] as const;
// gym_staff_links.role values (user_role enum) — gym_owner is excluded (a gym
// already has its owner).
const STAFF_ROLES = new Set(['manager', 'front_desk', 'accountant', 'instructor']);
// gym_staff_links.role → profiles.role (which only allows owner/manager/staff/
// instructor/member/platform_admin). front_desk & accountant map to 'staff'.
const PROFILE_ROLE: Record<string, string> = { manager: 'manager', instructor: 'instructor', front_desk: 'staff', accountant: 'staff' };

// Owner links are never managed from the Staff page. Both spellings count:
// MANAGER_ROLES admits 'owner' as well as 'gym_owner'.
const OWNER_LINK_ROLES = new Set(['gym_owner', 'owner']);

type StaffLink = { id: string; role: string; is_active: boolean };

// Every link this person holds at this gym. Read as a list, not maybeSingle():
// links are unique on (gym, user, role), so one person can hold two, and
// maybeSingle() turns that into an error that read as "isn't staff".
async function staffLinksHere(
  admin: ReturnType<typeof createAdminClient>, userId: string, gymId: string,
): Promise<{ ok: true; links: StaffLink[] } | { ok: false; error: string }> {
  const { data, error } = await admin.from('gym_staff_links').select('id, role, is_active').eq('user_id', userId).eq('gym_id', gymId);
  if (error) return { ok: false, error: 'Could not load this staff member. Try again.' };
  return { ok: true, links: (data ?? []) as StaffLink[] };
}

// Shown once and mailed, so it has to be unguessable: Math.random() is not a
// CSPRNG and its output can be predicted from a few samples.
function tempPassword(): string {
  const alphabet = 'abcdefghjkmnpqrstuvwxyz23456789';
  let body = '';
  for (let i = 0; i < 12; i++) body += alphabet[randomInt(alphabet.length)];
  return `Gym-${body.slice(0, 6)}-${body.slice(6)}`;
}

// The caller, as an owner or manager of their gym. requireStaff sends anyone
// else to the right page by throwing a redirect, which actionError lets
// through; what comes back here as an error is a check that could not be made.
async function manager(): Promise<{ ok: true; actorId: string; gymId: string; gymName: string } | { ok: false; error: string }> {
  try {
    const { user, gym } = await requireStaff(MANAGER_ROLES);
    return { ok: true, actorId: user.id, gymId: gym.id, gymName: gym.name };
  } catch (e) {
    return { ok: false, error: actionError(e) };
  }
}

type Admin = ReturnType<typeof createAdminClient>;

// The timetable goes on naming an instructor who has left or changed role, and only
// a manager knows who takes over. So say where they're still named.
async function stillTeaches(admin: Admin, gymId: string, userId: string): Promise<string> {
  const found = await loadExtra('the classes of a former instructor', admin.from('class_schedules')
    .select('classes(name)').eq('gym_id', gymId).eq('instructor_id', userId));
  const rows = (found?.data ?? []) as unknown as { classes: { name: string } | null }[];
  const names = [...new Set(rows.map((r) => r.classes?.name).filter(Boolean))];
  return names.length ? ` They’re still down to teach ${names.join(', ')}. Choose someone else under Classes.` : '';
}
type StaffTo = { email: string | null; fullName: string | null } | null;

// Mail one staff member about their own account. Never throws: the change has
// already been written and shown on screen, so a Resend hiccup must not turn a
// completed action into a failed one.
async function mailStaff(to: StaffTo, content: EmailContent, template: string): Promise<boolean> {
  if (!to?.email) return false;
  try {
    const r = await sendPlatformEmail({ to: to.email, ...content, template });
    return r.ok;
  } catch (e) {
    // The screen already reports what changed.
    console.error(`[admin-staff] ${template} email not sent:`, redactOperationalText((e as Error).message, 300));
    return false;
  }
}

// A single-use link that signs the new staff member in and lands them on the
// set-password page. Nobody but the holder of the link ever knows a password.
// It lives as long as the project's email OTP (an hour by default); after that
// "Forgot password?" on the login page mints a fresh one for the same address.
async function setPasswordLink(admin: Admin, email: string): Promise<string | null> {
  try {
    const { data, error } = await admin.auth.admin.generateLink({ type: 'recovery', email });
    const hashed = (data as { properties?: { hashed_token?: string } } | null)?.properties?.hashed_token;
    if (error || !hashed) {
      console.error('[admin-staff] no set-password link:', redactOperationalText(error?.message ?? 'nothing came back', 300));
      return null;
    }
    const q = new URLSearchParams({ token_hash: hashed, type: 'recovery', next: '/reset-password' });
    return platformAppUrl(`/auth/confirm?${q.toString()}`);
  } catch (e) {
    console.error('[admin-staff] no set-password link:', redactOperationalText((e as Error).message, 300));
    return null;
  }
}

// The activate/deactivate and role actions hold no address of their own, and
// the profile read exists ONLY to find one — so it is skipped entirely when
// email is off (the lib/payout-alerts.ts:51 pattern) and its failure degrades
// to "no email sent" rather than to a failed action.
async function staffContact(admin: Admin, userId: string): Promise<StaffTo> {
  if (!process.env.RESEND_API_KEY) return null;
  try {
    return await getContact(admin, userId);
  } catch (e) {
    console.error('[admin-staff] no email address to write to:', redactOperationalText((e as Error).message, 300));
    return null;
  }
}

// Add a staff member to the caller's gym. Owner/manager only. The sign-in
// lookup and account creation use the service role.
//
//   * No GymFlow account with this sign-in email: create one with NO password,
//     point its profile at this gym, link it, and mail that address a
//     single-use set-password link. The manager never sees a password; the
//     link is shown on screen only when the email could not be sent.
//   * An account already exists: do NOT link it. Write a pending invite
//     (staff_invites, under the caller's own RLS) and mail the account holder
//     an accept link. They join only by accepting while signed in as that
//     address (public.accept_staff_invite). The link is also returned so the
//     manager can pass it on when email is off.
export async function inviteStaff(_prev: StaffState, formData: FormData): Promise<StaffState> {
  const by = await manager();
  if (!by.ok) return by;
  const { actorId, gymId, gymName } = by;

  const fullName = String(formData.get('full_name') ?? '').trim().slice(0, 120);
  const email = String(formData.get('email') ?? '').trim().toLowerCase().slice(0, 254);
  const role = String(formData.get('role') ?? '');
  if (!fullName || !email) return { ok: false, error: 'Name and email are required.' };
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return { ok: false, error: 'Enter a valid email address.' };
  if (!STAFF_ROLES.has(role)) return { ok: false, error: 'Choose a valid role.' };

  let admin: ReturnType<typeof createAdminClient>;
  try { admin = createAdminClient(); } catch (e) { return { ok: false, error: actionError(e) }; }

  // Resolve the account by its SIGN-IN identity (auth.users), never by
  // profiles.email: that column is a display copy, and matching on it let
  // anyone who planted a future hire's address on their own profile be linked
  // into this gym in their place.
  const found = await findAccountByEmail(admin, email);
  if (!found.ok) return { ok: false, error: 'Could not check for an existing account. Try again.' };
  if (found.account) {
    return inviteExistingAccount({ accountId: found.account.id, actorId, gymId, gymName, fullName, email, role });
  }

  const { data: created, error: authErr } = await admin.auth.admin.createUser({
    email, email_confirm: true, user_metadata: { full_name: fullName, gym_id: gymId },
  });
  if (authErr || !created?.user) return { ok: false, error: friendlyAuthError(authErr, 'We couldn’t create the staff account. Please try again.') };
  const uid = created.user.id;
  // Profile (role + gym) — only for the brand-new account we just minted.
  // full_name is GENERATED in the DB — write split parts.
  const { error: pErr } = await admin.from('profiles').upsert({ id: uid, user_id: uid, email, ...splitName(fullName), role: PROFILE_ROLE[role], gym_id: gymId });
  const { error: lErr } = pErr ? { error: null } : await admin.from('gym_staff_links').insert({ user_id: uid, gym_id: gymId, role: role as never, is_active: true });
  if (pErr || lErr) {
    // Don't leave the half-made account behind: a second try would find it and
    // send an "existing account" invite to someone who has never signed in.
    await saveExtra('the removal of a half-made staff account', admin.auth.admin.deleteUser(uid));
    return { ok: false, error: friendlyDbError((pErr ?? lErr)!, 'We couldn’t add this person. Please try again.') };
  }

  logAudit({ action: 'staff_added', table: 'gym_staff_links', actorId, gymId, recordId: uid, values: { email, role } });

  const setUrl = await setPasswordLink(admin, email);
  const mailed = await mailStaff({ email, fullName }, staffInvite({
    staffName: fullName,
    gymName,
    role,
    email,
    setPasswordUrl: setUrl,
    signInUrl: platformAppUrl('/login'),
  }), 'staff_invite');

  revalidatePath('/admin/instructors');
  if (mailed) {
    return { ok: true, error: null, message: `${fullName} added to ${gymName}. We emailed ${email} a link to set their password.`, email };
  }
  return {
    ok: true,
    error: null,
    message: setUrl
      ? `${fullName} added to ${gymName}. We couldn’t email them, so pass on the set-password link below.`
      : `${fullName} added to ${gymName}. We couldn’t email them: ask them to use “Forgot password?” on the login page with ${email}.`,
    email,
    ...(setUrl ? { setPasswordUrl: setUrl } : {}),
  };
}

// The existing-account half of inviteStaff. Every write here goes through the
// caller's own session, so staff_invites RLS (owner/manager of THIS gym, with
// a verified session) is what authorises it, not this function.
async function inviteExistingAccount(o: {
  accountId: string; actorId: string; gymId: string; gymName: string; fullName: string; email: string; role: string;
}): Promise<StaffState> {
  const supabase = await createClient();

  const { data: links, error: linkErr } = await supabase
    .from('gym_staff_links').select('role, is_active').eq('gym_id', o.gymId).eq('user_id', o.accountId);
  if (linkErr) return { ok: false, error: 'Could not check your team. Try again.' };
  if ((links ?? []).some((l) => l.is_active !== false)) {
    return { ok: false, error: 'That person is already on your team. Change their role from the Staff page.' };
  }

  // One open invite per address: a second "Add staff" replaces the first, so
  // the newest link is the only one that works.
  const now = new Date().toISOString();
  const { error: revokeErr } = await supabase.from('staff_invites')
    .update({ revoked_at: now, revoked_by: o.actorId } as never)
    .eq('gym_id', o.gymId).eq('email', o.email).is('accepted_at', null).is('revoked_at', null);
  if (revokeErr) return { ok: false, error: 'Could not create the invite. Try again.' };

  const token = newInviteToken();
  const { error: insErr } = await supabase.from('staff_invites').insert({
    gym_id: o.gymId,
    email: o.email,
    full_name: o.fullName,
    role: o.role,
    invited_by: o.actorId,
    token_hash: hashInviteToken(token),
    expires_at: inviteExpiry(),
  } as never);
  if (insErr) return { ok: false, error: friendlyDbError(insErr, 'Could not create the invite. Try again.') };

  logAudit({ action: 'staff_invited', table: 'staff_invites', actorId: o.actorId, gymId: o.gymId, recordId: o.accountId, values: { email: o.email, role: o.role } });

  const inviteUrl = platformAppUrl(staffInvitePath(token));
  let mailed = false;
  try {
    const res = await sendPlatformEmail({
      to: o.email,
      ...staffInvitePending({
        staffName: o.fullName,
        gymName: o.gymName,
        role: o.role,
        email: o.email,
        acceptUrl: inviteUrl,
        expiresInDays: STAFF_INVITE_TTL_DAYS,
      }),
      template: 'staff_invite_pending',
    });
    mailed = res.ok;
  } catch (e) {
    console.error('[admin-staff] invite email not sent, but its link is on screen:', redactOperationalText((e as Error).message, 300));
  }

  revalidatePath('/admin/instructors');
  return {
    ok: true,
    error: null,
    message: mailed
      ? `${o.email} already has a GymFlow account, so we emailed them an invite. They join ${o.gymName} once they accept it.`
      : `${o.email} already has a GymFlow account. Send them the invite link below — they join ${o.gymName} once they accept it.`,
    inviteUrl,
    email: o.email,
  };
}

// Withdraw a pending invite. The update runs under the caller's session, so
// RLS limits it to open invites of a gym where they are owner/manager.
export async function revokeStaffInvite(_prev: StaffState, formData: FormData): Promise<StaffState> {
  const inviteId = String(formData.get('invite_id') ?? '');
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(inviteId)) {
    return { ok: false, error: 'Missing invite.' };
  }
  const by = await manager();
  if (!by.ok) return by;
  const { actorId, gymId } = by;
  const supabase = await createClient();
  const { data, error } = await supabase.from('staff_invites')
    .update({ revoked_at: new Date().toISOString(), revoked_by: actorId } as never)
    .eq('id', inviteId).eq('gym_id', gymId).is('accepted_at', null).is('revoked_at', null)
    .select('id');
  if (error) return { ok: false, error: 'Could not withdraw the invite. Try again.' };
  if (!data || (data as unknown[]).length === 0) return { ok: false, error: 'That invite is no longer open.' };

  logAudit({ action: 'staff_invite_revoked', table: 'staff_invites', actorId, gymId, recordId: inviteId });
  revalidatePath('/admin/instructors');
  return { ok: true, error: null, message: 'Invite withdrawn.' };
}

// Activate or deactivate a staff member's access to the caller's gym. Flips
// gym_staff_links.is_active — a deactivated staffer keeps their account but
// loses admin/coach access (requireStaff filters on is_active). Owner/manager
// only; the gym owner's own link can't be deactivated, and you can't deactivate
// yourself (avoids locking the last manager out).
export async function setStaffActive(_prev: StaffState, formData: FormData): Promise<StaffState> {
  const targetUserId = String(formData.get('user_id') ?? '');
  const active = formData.get('active') === 'on' || String(formData.get('active')) === 'true';
  if (!targetUserId) return { ok: false, error: 'Missing staff member.' };
  const by = await manager();
  if (!by.ok) return by;
  const { actorId, gymId, gymName } = by;
  if (targetUserId === actorId) return { ok: false, error: 'You can’t change your own access.' };
  let admin: ReturnType<typeof createAdminClient>;
  try { admin = createAdminClient(); } catch (e) { return { ok: false, error: actionError(e) }; }

  const read = await staffLinksHere(admin, targetUserId, gymId);
  if (!read.ok) return { ok: false, error: read.error };
  if (read.links.length === 0) return { ok: false, error: 'That person isn’t staff at this gym.' };
  if (read.links.some((l) => OWNER_LINK_ROLES.has(l.role))) return { ok: false, error: 'The gym owner’s access can’t be changed here.' };

  // Every link: suspending one role while another stays active would leave
  // the person signed in to this gym's admin anyway.
  const { error } = await admin.from('gym_staff_links').update({ is_active: active }).in('id', read.links.map((l) => l.id));
  if (error) return { ok: false, error: friendlyDbError(error) };
  if (!active) {
    // End every currently elevated session for the suspended account. The
    // inactive link already denies immediately; this also prevents a proof
    // from becoming usable again if another role link is changed later.
    const { error: revokeError } = await admin.rpc('revoke_user_privileged_sessions' as never, {
      p_user_id: targetUserId,
    } as never);
    if (revokeError) console.error('[staff] privileged-session revocation failed', revokeError);
  }
  logAudit({ action: active ? 'staff_activated' : 'staff_deactivated', table: 'gym_staff_links', actorId, gymId, recordId: targetUserId });

  // Losing access is the change people query, and they query it by walking into
  // a page that no longer opens — so say it in the one channel that reaches
  // someone who can no longer sign in to this gym.
  const contact = await staffContact(admin, targetUserId);
  await mailStaff(contact, staffAccessChanged({
    staffName: contact?.fullName,
    gymName,
    active,
    signInUrl: platformAppUrl('/launch'),
  }), 'staff_access_changed');

  revalidatePath('/admin/instructors');
  return { ok: true, error: null, message: active ? 'Staff access restored.' : `Staff access revoked.${await stillTeaches(admin, gymId, targetUserId)}` };
}

// Change a staff member's role (elevate/demote) at the caller's gym. Owner/
// manager only; can't assign gym_owner and can't change the existing owner.
// Also keeps profiles.role roughly aligned so downstream role reads agree.
export async function setStaffRole(_prev: StaffState, formData: FormData): Promise<StaffState> {
  const targetUserId = String(formData.get('user_id') ?? '');
  const role = String(formData.get('role') ?? '');
  if (!targetUserId) return { ok: false, error: 'Missing staff member.' };
  if (!STAFF_ROLES.has(role)) return { ok: false, error: 'Choose a valid role.' };
  const by = await manager();
  if (!by.ok) return by;
  const { actorId, gymId, gymName } = by;
  if (targetUserId === actorId) return { ok: false, error: 'You can’t change your own role.' };
  let admin: ReturnType<typeof createAdminClient>;
  try { admin = createAdminClient(); } catch (e) { return { ok: false, error: actionError(e) }; }

  const read = await staffLinksHere(admin, targetUserId, gymId);
  if (!read.ok) return { ok: false, error: read.error };
  if (read.links.length === 0) return { ok: false, error: 'That person isn’t staff at this gym.' };
  if (read.links.some((l) => OWNER_LINK_ROLES.has(l.role))) return { ok: false, error: 'The gym owner’s role can’t be changed here.' };
  // Two roles here means "change the role" has no single answer; rewriting
  // one could also collide with the other on the (gym, user, role) key.
  if (read.links.length > 1) return { ok: false, error: 'This person holds more than one role here. Deactivate them and re-invite with the role they should have.' };
  const link = read.links[0];

  const { error } = await admin.from('gym_staff_links').update({ role: role as never }).eq('id', link.id);
  if (error) return { ok: false, error: friendlyDbError(error) };
  // Keep the account's profile role aligned for this gym (only if the profile
  // points at this gym — never touch a profile that belongs elsewhere).
  await saveExtra('a staff member’s new role on their profile', admin.from('profiles').update({ role: PROFILE_ROLE[role] as never }).eq('id', targetUserId).eq('gym_id', gymId));
  logAudit({ action: 'staff_role_changed', table: 'gym_staff_links', actorId, gymId, recordId: targetUserId, values: { role } });

  // The old → new pair only exists here: the link row has already been
  // overwritten, so a demotion nobody announced is discovered as a missing page.
  const contact = await staffContact(admin, targetUserId);
  await mailStaff(contact, staffRoleChanged({
    staffName: contact?.fullName,
    gymName,
    previousRole: link.role,
    newRole: role,
    signInUrl: platformAppUrl('/launch'),
  }), 'staff_role_changed');

  revalidatePath('/admin/instructors');
  return { ok: true, error: null, message: `Role updated.${role === 'instructor' ? '' : await stillTeaches(admin, gymId, targetUserId)}` };
}

// Reset a staff member's password (for someone who forgot their login). Mints a
// fresh temporary password via the service role and returns it once so the
// owner/manager can hand it over — the staff member changes it after signing
// in. Owner/manager only; you can't reset your own password here (use "Forgot
// password?" on the login page), and the gym owner's password can't be reset
// from here (a manager must not be able to take over the owner's account).
export async function resetStaffPassword(_prev: StaffState, formData: FormData): Promise<StaffState> {
  const targetUserId = String(formData.get('user_id') ?? '');
  if (!targetUserId) return { ok: false, error: 'Missing staff member.' };
  const by = await manager();
  if (!by.ok) return by;
  const { actorId, gymId, gymName } = by;
  if (targetUserId === actorId) return { ok: false, error: 'Use “Forgot password?” on the login page to reset your own password.' };
  let admin: ReturnType<typeof createAdminClient>;
  try { admin = createAdminClient(); } catch (e) { return { ok: false, error: actionError(e) }; }

  // Target must be ACTIVE staff at THIS gym and never the owner. A person can
  // hold more than one link here (unique on gym, user, role), so read them all.
  const read = await staffLinksHere(admin, targetUserId, gymId);
  if (!read.ok) return { ok: false, error: read.error };
  const here = read.links;
  if (!here.some((l) => l.is_active)) return { ok: false, error: 'That person isn’t active staff at this gym.' };
  if (here.some((l) => OWNER_LINK_ROLES.has(l.role))) return { ok: false, error: 'The gym owner’s password can’t be reset here.' };

  // One login is shared across every gym a person belongs to. Resetting it
  // hands this manager the whole account, so it is only allowed when the
  // account has no footing anywhere else: no staff or member link at another
  // gym and no platform-admin seat. Anyone else resets their own password.
  const [otherStaff, otherMember, platformSeat] = await Promise.all([
    admin.from('gym_staff_links').select('id', { count: 'exact', head: true }).eq('user_id', targetUserId).neq('gym_id', gymId),
    admin.from('gym_member_links').select('id', { count: 'exact', head: true }).eq('user_id', targetUserId).neq('gym_id', gymId),
    admin.from('platform_admins').select('user_id', { count: 'exact', head: true }).eq('user_id', targetUserId),
  ]);
  if (otherStaff.error || otherMember.error || platformSeat.error) {
    return { ok: false, error: 'Could not check this account. Try again.' };
  }
  if ((otherStaff.count ?? 0) > 0 || (otherMember.count ?? 0) > 0 || (platformSeat.count ?? 0) > 0) {
    return { ok: false, error: 'This person’s login is also used outside this gym, so it can’t be reset here. Ask them to use “Forgot password?” on the login page.' };
  }

  // Unconditional (not staffContact): the address is returned in the state so
  // the manager can hand the password over in person, which is the flow whether
  // or not email is configured. Before the change, so that the person whose
  // password it is can always be told.
  let contact: EmailContact | null;
  try {
    contact = await getContact(admin, targetUserId);
  } catch (e) {
    return { ok: false, error: actionError(e, 'Could not check this account. Try again.') };
  }
  const pwd = tempPassword();
  const { error } = await admin.auth.admin.updateUserById(targetUserId, { password: pwd });
  if (error) {
    console.error('[admin-staff] password reset failed', JSON.stringify({ status: (error as { status?: number }).status ?? null }));
    reportProblem('a staff password could not be reset', error, { gymId });
    return { ok: false, error: 'We couldn’t reset that password. Please try again.' };
  }

  logAudit({ action: 'staff_password_reset', table: 'gym_staff_links', actorId, gymId, recordId: targetUserId });

  // A reset nobody asked for is what an account takeover looks like from the
  // inside, so the person whose password changed hears it from us directly and
  // not only from whoever is standing at the front desk.
  await mailStaff(contact, staffPasswordReset({
    staffName: contact?.fullName,
    gymName,
    email: contact?.email ?? '',
    tempPassword: pwd,
    signInUrl: platformAppUrl('/login'),
    supportUrl: `mailto:${supportAddress()}`,
  }), 'staff_password_reset');

  return {
    ok: true,
    error: null,
    message: 'New temporary password generated.',
    tempPassword: pwd,
    email: contact?.email ?? undefined,
  };
}
