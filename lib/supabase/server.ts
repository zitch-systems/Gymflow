import { createServerClient } from '@supabase/ssr';
import { cookies } from 'next/headers';
import type { Database } from '@/lib/database.types';

// While a page renders, Next.js answers a repeat of the same read from memory.
// That is right for a good answer and wrong for a failed one: a read repeated
// because it failed was handed the same failure back. Passing a signal is how a
// request opts out of that memory, so a read that failed is asked again for real.
function askAgainAfterFailure(): typeof fetch {
  const failed = new Set<string>();
  return async (input, init) => {
    const url = input instanceof Request ? input.url : String(input);
    try {
      const res = await fetch(input, failed.has(url) && !init?.signal ? { ...init, signal: new AbortController().signal } : init);
      if (res.status >= 500 || res.status === 429) failed.add(url);
      return res;
    } catch (e) {
      failed.add(url);
      throw e;
    }
  };
}

// Server Supabase client for Server Components, Route Handlers, and Server
// Actions. Bound to the request's cookies so the user's session (and therefore
// RLS) applies. In a pure Server Component the cookie setters are no-ops
// (Next forbids writes there) — the proxy (proxy.ts) refreshes the session instead.
export async function createClient() {
  const cookieStore = await cookies();

  return createServerClient<Database>(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!,
    {
      global: { fetch: askAgainAfterFailure() },
      cookies: {
        getAll() {
          return cookieStore.getAll();
        },
        setAll(cookiesToSet) {
          try {
            cookiesToSet.forEach(({ name, value, options }) =>
              cookieStore.set(name, value, options),
            );
          } catch {
            // Called from a Server Component — safe to ignore; middleware
            // (lib/supabase/middleware.ts) keeps the session fresh.
          }
        },
      },
    },
  );
}
