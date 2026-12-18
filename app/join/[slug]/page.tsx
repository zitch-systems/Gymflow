import { cache } from 'react';
import { notFound } from 'next/navigation';
import { createClient } from '@/lib/supabase/server';
import { createAdminClient } from '@/lib/supabase/admin';
import { isOfflineGym } from '@/lib/gym-status';
import { fmt12Hr } from '@/lib/format';
import { classIntent } from '@/lib/join-class';
import { JoinClient, type JoinClass } from './join-client';

// Plan ids arrive from a query string — validate the shape before it reaches a
// query, the same guard the admin member actions use.
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const DAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

export const dynamic = 'force-dynamic';
export const maxDuration = 60;

// status comes back so a gym GymFlow has switched off 404s here rather than
// rendering a working signup form under its own name and logo. The action
// behind the form (lib/actions/join.ts) refuses independently — this is the
// half that stops the page being reachable at all.
// cache(): generateMetadata and the page share one lookup per request.
const loadGym = cache(async (slug: string) => {
  const cols = 'id, name, logo_url, status';
  // gyms are publicly readable, but prefer the admin client so the page also
  // works if that RLS ever tightens.
  try {
    const admin = createAdminClient();
    const { data } = await admin.from('gyms').select(cols).eq('slug', slug).maybeSingle();
    return (data ?? null) as { id: string; name: string; logo_url: string | null; status: string | null } | null;
  } catch {
    const supabase = await createClient();
    const { data } = await supabase.from('gyms').select(cols).eq('slug', slug).maybeSingle();
    return (data ?? null) as { id: string; name: string; logo_url: string | null; status: string | null } | null;
  }
});

export async function generateMetadata({ params }: { params: Promise<{ slug: string }> }) {
  const { slug } = await params;
  // The tab used to read "Join powerhouse" — the raw slug, not the gym's name.
  const gym = await loadGym(slug);
  const name = gym && !isOfflineGym(gym) ? gym.name : null;
  return {
    title: name ? `Join ${name}` : 'Join your gym',
    description: name ? `Create your ${name} member account and start training.` : 'Create your member account and start training.',
  };
}

// Public gym invite link — the way real members get accounts. Staff share
// /join/<slug> (admin members toolbar, member referral share); a new member
// signs up here and lands on /dashboard linked to this gym.
export default async function JoinPage({ params, searchParams }: { params: Promise<{ slug: string }>; searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const { slug } = await params;
  const sp = await searchParams;
  const planId = typeof sp.plan === 'string' ? sp.plan : null;

  const gym = await loadGym(slug);
  if (!gym || isOfflineGym(gym)) notFound();

  const supabase = await createClient();
  const { data: { user } } = await supabase.auth.getUser();

  // A plan chosen on the landing page ("Choose Gold") used to be dropped on the
  // way here, so every plan button led to an identical screen. Look it up and
  // show it back — scoped to THIS gym and to active plans, so a hand-edited id
  // can't surface another gym's pricing.
  let plan: { name: string; price: number | null; duration_months: number | null; duration_days: number | null; trainer_addon_enabled: boolean | null; trainer_addon_price: number | null } | null = null;
  if (planId && UUID_RE.test(planId)) {
    try {
      const admin = createAdminClient();
      const { data } = await admin
        .from('membership_plans')
        .select('name, price, duration_months, duration_days, trainer_addon_enabled, trainer_addon_price')
        .eq('id', planId).eq('gym_id', gym.id).eq('is_active', true)
        .maybeSingle();
      plan = (data as typeof plan) ?? null;
    } catch { /* no service key — the join still works, just without the label */ }
  }

  // "Book" on the landing page's timetable sends the class along. Same rules as
  // the plan: this gym's active slots only, so a hand-edited id can't surface
  // another gym's timetable. An unknown id is simply dropped — the visitor
  // still joins, they just land on the dashboard.
  let joinClass: JoinClass | null = null;
  const classId = classIntent(sp.class);
  if (classId) {
    try {
      const admin = createAdminClient();
      const { data } = await admin
        .from('class_schedules')
        .select('id, day_of_week, start_time, classes(name)')
        .eq('id', classId).eq('gym_id', gym.id).eq('is_active', true)
        .maybeSingle();
      const row = data as { id: string; day_of_week: number | null; start_time: string | null; classes: { name: string | null } | null } | null;
      if (row?.classes?.name) {
        const day = row.day_of_week != null ? DAYS[row.day_of_week] ?? null : null;
        joinClass = { id: row.id, name: row.classes.name, when: [day, row.start_time ? fmt12Hr(row.start_time.slice(0, 5)) : null].filter(Boolean).join(' · ') };
      }
    } catch { /* no service key — the join still works, just without the class */ }
  }

  return <JoinClient slug={slug} gymName={gym.name} logoUrl={gym.logo_url} currentEmail={user?.email ?? null} plan={plan} joinClass={joinClass} />;
}
