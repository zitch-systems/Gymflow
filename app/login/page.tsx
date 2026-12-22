import { headers } from 'next/headers';
import { createClient } from '@/lib/supabase/server';
import { loadExtra } from '@/lib/load';
import { adminOrNull } from '@/lib/email/recipients';
import { gymSlugFromHost } from '@/lib/tenant';
import { OFFLINE_GYM_FILTER } from '@/lib/gym-status';
import { LoginClient, type LoginNotice, type LoginGym } from './login-client';
import { afterLoginPath } from '@/lib/auth/after-login';

export const metadata = {
  title: 'Sign in',
  description: 'Sign in to your GymFlow dashboard, or launch your gym in an afternoon.',
};

// The signIn server action runs in this route's function and makes Supabase
// auth + role-lookup network calls. A free-tier Supabase project that has
// auto-paused takes longer than the platform's default ~10s to resume, which
// surfaces as a 504 on the first login. Widen the budget so the resume
// completes and the login succeeds instead of timing out.
export const maxDuration = 60;

// This route is host-agnostic (middleware only rewrites `/`), so on a gym
// subdomain it must read the host itself to render the gym-branded member
// sign-in instead of the platform (owner) login.
export const dynamic = 'force-dynamic';

// Load the branding for a gym subdomain, so <slug>.gymflow.ng/login is the
// gym's own sign-in — logo, colour, and a Join link — not the platform login.
//
// Offline gyms resolve to null, which falls back to the plain platform login.
// proxy.ts only rewrites `/`, so every other path on a subdomain keeps
// serving after a suspension; without the filter this page stayed a fully
// branded shopfront for a gym the platform had taken down, complete with a live
// "Join <gym>" link. Existing members can still sign in here — the wall they
// meet is in the app shell, not at the sign-in form.
//
// So does a gym that can't be read: its colours are not worth refusing someone
// a sign-in form that works without them.
async function loadGym(slug: string): Promise<LoginGym | null> {
  const db = adminOrNull() ?? await createClient();
  const gym = await loadExtra('the gym’s sign-in branding', db.from('gyms')
    .select('name, slug, logo_url, tagline, brand_color').eq('slug', slug)
    .not('status', 'in', OFFLINE_GYM_FILTER).maybeSingle());
  return gym?.data ?? null;
}

export default async function LoginPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const sp = await searchParams;
  // Post-action notices (signup → check-email, confirm link → confirmed,
  // password reset → reset, expired/used auth link → link-expired). Previously
  // these params were silently ignored, so /auth/confirm's ?error=link_expired
  // landed on a normal login page with no explanation.
  const notice: LoginNotice = sp['check-email'] ? 'check-email'
    : sp.confirmed ? 'confirmed'
    : sp.reset ? 'reset'
    // requirePlatformAdmin sends a signed-in non-admin here rather than
    // bouncing them to the marketing page — see lib/auth/dal.ts.
    : sp.denied === 'platform' ? 'platform-denied'
    : sp.error === 'link_expired' ? 'link-expired'
    : sp.error === 'link_unchecked' ? 'link-unchecked'
    : null;

  const slug = gymSlugFromHost((await headers()).get('host'));
  const gym = slug ? await loadGym(slug) : null;

  // Only the platform login carries a return path (a staff-invite link).
  const next = gym ? null : afterLoginPath(sp.next);

  return <LoginClient initialMode="in" notice={notice} gym={gym} next={next} />;
}
