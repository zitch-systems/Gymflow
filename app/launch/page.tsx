import { redirect } from 'next/navigation';
import type { Route } from 'next';
import { headers } from 'next/headers';
import { createClient } from '@/lib/supabase/server';
import { loadExtra } from '@/lib/load';
import { provisionOwner } from '@/lib/provision';
import { healJoin } from '@/lib/actions/join';
import { sa } from '@/lib/superadmin-path';
import { gymLaunchUrl, memberBelongsOnGymSite } from '@/lib/web-signin';
import { FinishSetup, type LaunchNotice } from './finish-setup';
import { requirePrivilegedSession } from '@/lib/auth/dal';
import { accountUnavailable, authUnreachable, tryTwice } from '@/lib/auth/unreachable';
import { adminOrNull } from '@/lib/email/recipients';
import { classIntent, classQuery, memberLanding } from '@/lib/join-class';

// Post-login role router. signIn redirects here after a successful sign-in.
// Uses ONE Supabase client for both auth and the role lookups so the queries
// run in the same authenticated context as getUser — a second client instance
// came back empty, which is why role routing failed when done inside signIn.
export const dynamic = 'force-dynamic';
export const maxDuration = 60;

export default async function Launch({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  // A class booked from a gym's landing page before the visitor had an account
  // (see app/join). Only members act on it; staff routing ignores it.
  const classId = classIntent((await searchParams).class);
  const supabase = await createClient();
  const { data: { user }, error: userError } = await tryTwice(() => supabase.auth.getUser());
  if (!user) {
    if (authUnreachable(userError)) throw accountUnavailable('reading the session', userError);
    redirect('/login');
  }

  const [paRes, staffRes, memberRes] = await Promise.all([
    tryTwice(() => supabase.from('platform_admins').select('id').eq('user_id', user.id).eq('is_active', true).maybeSingle()),
    // ALL staff links, not .maybeSingle(): a multi-gym owner/manager has
    // several rows, which made .maybeSingle() error (→ null) and drop them out of
    // the staff branch entirely — landing them on the member portal, or all the
    // way through to the "name your gym" onboarding form. Route to the admin
    // console if ANY link is a non-instructor role; a pure instructor gets /coach.
    // Suspended links come back too, so the end of this page can tell someone
    // whose access was switched off apart from someone who never had any.
    tryTwice(() => supabase.from('gym_staff_links').select('role, gym_id, is_active').eq('user_id', user.id)),
    // gyms(slug) rides along: a member on the platform's website is sent to
    // their own gym's page, and this is the query that already knows which gym.
    tryTwice(() => supabase.from('gym_member_links').select('gym_id, is_active, gyms(slug)').eq('user_id', user.id)
      .order('joined_at', { ascending: false })),
  ]);
  // A failed read is not "no role". Carrying on from one asked gym members to
  // name a gym of their own, and doing so created it.
  const readError = paRes.error ?? staffRes.error ?? memberRes.error;
  if (readError) throw accountUnavailable('reading the roles', readError);
  const pa = paRes.data;
  const staffLinks = staffRes.data ?? [];
  const memberLinks = (memberRes.data ?? []) as unknown as { gym_id: string | null; is_active: boolean | null; gyms: { slug: string | null } | null }[];
  const member = memberLinks.find((l) => l.is_active === true);

  // The console's URL is configured per deployment, so this is the one place a
  // platform admin learns it — and only after they've proved they are one.
  if (pa) {
    await requirePrivilegedSession(user);
    redirect(sa());
  }
  const staffRoles = staffLinks.filter((l) => l.is_active === true).map((l) => l.role as string | null);
  if (staffRoles.length > 0) {
    await requirePrivilegedSession(user);
    redirect(staffRoles.some((r) => r && r !== 'instructor') ? '/admin' : '/coach');
  }

  if (member) {
    // Members belong on their gym's page, not on GymFlow's website. This covers
    // the sessions signIn never sees — a /join invite completed on the apex, a
    // confirmation link, a password reset. Target is the gym's own /launch, so
    // a browser that already holds a session there lands on the dashboard
    // rather than being asked to sign in twice.
    const memberSlug = member.gyms?.slug ?? null;
    const host = (await headers()).get('x-forwarded-host') ?? (await headers()).get('host');
    if (memberBelongsOnGymSite(host, { isPlatformAdmin: false, isStaff: false, memberGymSlug: memberSlug })) {
      redirect(`${gymLaunchUrl(memberSlug)}${classQuery(classId)}` as Route);
    }
    redirect(memberLanding(classId));
  }

  // No active role, but there used to be one: the gym suspended this member or
  // this member of staff. They were told "your account is ready, name your gym".
  const suspended = [...staffLinks.map((l) => ({ ...l, staff: true })), ...memberLinks.map((l) => ({ ...l, staff: false }))]
    .find((l) => l.gym_id && l.is_active !== true);
  if (suspended?.gym_id) {
    const gym = (await gymName(suspended.gym_id)) ?? 'Your gym';
    return <FinishSetup email={user.email ?? null} notice={suspended.staff
      ? { title: 'Your staff access is suspended', body: `${gym} has suspended your staff access. Ask the owner or a manager to reactivate it, then check again.`, href: '/launch', action: 'Check again' }
      : { title: 'Your membership account is suspended', body: `${gym} has suspended your membership account. Ask the front desk to reactivate it, then check again.`, href: '/launch', action: 'Check again' }} />;
  }

  // No role anywhere: an account whose provisioning failed (or predates it).
  // Previously this fell through to /dashboard, whose gate bounced back to
  // /login — an infinite loop with no explanation. Heal from the signup
  // breadcrumbs: a member who joined via an invite link gets re-linked to that
  // gym; an owner signup gets their gym provisioned from the name they typed;
  // anyone else gets the one-field setup form.
  const meta = (user.user_metadata as Record<string, unknown> | null) ?? {};
  const joinSlug = String(meta.join_gym_slug ?? '').trim();
  // healJoin re-resolves the user and slug from the session/metadata itself
  // (it is a callable server action, so it must not take a caller-supplied
  // identity) — the joinSlug read above is only a cheap pre-check to skip the
  // call when there's nothing to heal.
  if (joinSlug && (await healJoin())) redirect(memberLanding(classId));

  const wantedGym = String(meta.gym_name ?? '').trim();
  if (wantedGym) {
    const prov = await provisionOwner({ userId: user.id, email: user.email ?? '', gymName: wantedGym });
    if (prov.ok) redirect('/admin');
  }

  // Signed up to join a gym, and linking them to it didn't work (the gym's link
  // is a retry: one tap joins it from this session). They came to join a gym,
  // so asking them to name one of their own made no sense.
  const notice: LaunchNotice | undefined = joinSlug && !wantedGym
    ? { title: 'We couldn’t add you to your gym', body: 'Your account is ready, but we couldn’t link it to your gym just now. Open the gym’s join page and tap Join to finish.', href: `/join/${encodeURIComponent(joinSlug)}${classQuery(classId)}`, action: 'Open the join page' }
    : undefined;
  return <FinishSetup email={user.email ?? null} defaultGymName={wantedGym} notice={notice} />;
}

// A suspended member can't read the gym's row (RLS admits active links only),
// so its name comes from the service role, by an id taken from their own link.
// Without it the message says "Your gym".
async function gymName(id: string): Promise<string | null> {
  const admin = adminOrNull();
  const gym = admin && await loadExtra('the suspended gym’s name', admin.from('gyms').select('name').eq('id', id).maybeSingle());
  return gym?.data?.name?.trim() || null;
}
