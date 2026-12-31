import type { MetadataRoute } from 'next';
import { readBoundedPages } from '@/lib/paged-query';
import { ROOT_DOMAIN } from '@/lib/tenant';
import { OFFLINE_GYM_FILTER } from '@/lib/gym-status';

import { SITE_URL as SITE } from '@/lib/site-url';

// Public marketing routes only — the authenticated app surfaces are excluded
// from the index (see robots.ts).
const PUBLIC_PATHS = ['', '/features', '/about', '/pricing', '/contact', '/careers', '/legal', '/gallery', '/guides', '/guides/gym-membership-management', '/guides/qr-gym-check-in', '/guides/online-gym-payments-nigeria'];

// Re-query hourly so newly-launched gym landings enter the index without a
// redeploy (the gym set changes far more often than the marketing routes).
export const revalidate = 3600;

// Room for the marketing pages under the 50,000 addresses one sitemap may hold.
const MOST_GYMS = 45_000;

// Prefer the service-role client so this works regardless of gyms RLS, but the
// gyms_select policy is `using (true)` (public), so the anon client is a fine
// fallback. Import lazily so a missing service-role key can't break the module.
async function getClient() {
  try {
    const { createAdminClient } = await import('@/lib/supabase/admin');
    return createAdminClient();
  } catch {
    const { createClient } = await import('@/lib/supabase/server');
    return await createClient();
  }
}

// Each gym with a public landing is reachable at its own subdomain — the same
// canonical the landing page emits. Enumerate them so search engines discover
// every tenant, not just the marketing pages.
//
// A build may have no database to ask, so it lists the marketing pages alone.
// Afterwards a failed read has to fail: Next.js then goes on serving the last
// good sitemap, where a short one would have told search engines for an hour
// that every gym's page was gone.
async function gymEntries(): Promise<MetadataRoute.Sitemap> {
  try {
    const db = await getClient();
    const { rows } = await readBoundedPages<{ slug: string; updated_at: string | null }>((from, to) => db
      .from('gyms')
      .select('slug, updated_at')
      .eq('landing_enabled', true)
      // Suspending a gym does not clear landing_enabled, so without this the
      // sitemap kept handing crawlers the URL of a tenant whose landing page
      // now 404s — a soft 404 we generate for ourselves.
      .not('status', 'in', OFFLINE_GYM_FILTER)
      .not('slug', 'is', null)
      .order('slug').range(from, to), MOST_GYMS);
    return rows
      .filter((g) => Boolean(g.slug))
      .map((g) => ({
        url: `https://${g.slug}.${ROOT_DOMAIN}/`,
        lastModified: g.updated_at ? new Date(g.updated_at) : undefined,
        changeFrequency: 'weekly' as const,
        priority: 0.6,
      }));
  } catch (e) {
    if (process.env.NEXT_PHASE === 'phase-production-build') return [];
    throw e;
  }
}

export default async function sitemap(): Promise<MetadataRoute.Sitemap> {
  const marketing: MetadataRoute.Sitemap = PUBLIC_PATHS.map((path) => ({
    url: `${SITE}${path}`,
    // Omit lastModified here: a sitemap refresh is not a page content update.
    // Tenant pages below use their real updated_at timestamps.
    changeFrequency: 'weekly',
    priority: path === '' ? 1 : 0.7,
  }));
  return [...marketing, ...(await gymEntries())];
}
