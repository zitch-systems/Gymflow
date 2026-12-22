import { type NextRequest, NextResponse } from 'next/server';
import { createClient } from '@/lib/supabase/server';
import { afterConfirming } from '@/lib/auth/repeat-signup';
import { authUnreachable } from '@/lib/auth/unreachable';
import { confirmationHandoff } from '@/lib/auth/confirmation';

// Supabase password-reset (and email-confirmation) callback.
// The reset email links here with either:
//   ?code=<pkce_code>              (PKCE — @supabase/ssr default)
//   ?token_hash=<hash>&type=<type> (OTP / magic-link fallback)
// We exchange the credential for a server-side session, then hand off to `next`.
// `next` is validated to be a relative path so this cannot be used as an open
// redirect to external URLs.
export const dynamic = 'force-dynamic';
export const maxDuration = 30;

// The types Supabase's verifyOtp accepts.
type OtpType = 'recovery' | 'signup' | 'magiclink' | 'email' | 'email_change' | 'invite';

// Map the URL's type param to a verifyOtp type. The email hook puts the full
// AuthActionType (e.g. email_change_new) into the URL, but verifyOtp expects
// the base 'email_change' for both the current- and new-address confirmations.
function resolveOtpType(raw: string | null): OtpType | null {
  const DIRECT: readonly string[] = ['recovery', 'signup', 'magiclink', 'email', 'email_change', 'invite'];
  if (DIRECT.includes(raw ?? '')) return raw as OtpType;
  if (raw === 'email_change_current' || raw === 'email_change_new') return 'email_change';
  return null;
}

export async function GET(request: NextRequest) {
  const { searchParams, origin } = request.nextUrl;
  const code = searchParams.get('code');
  const tokenHash = searchParams.get('token_hash');
  const type = resolveOtpType(searchParams.get('type'));
  const rawNext = searchParams.get('next') ?? '/';

  // Only allow a same-origin path. Also unwrap the callback-inside-callback
  // shape from emails sent before the redirect fix, so an already-issued member
  // link can still finish at /launch after this deployment.
  const next = confirmationHandoff(rawNext, '/');

  // Set when Auth never answered. The link has not been used, so it still
  // works: "that link has expired" would send them off to request another.
  let noAnswer = false;
  try {
    const supabase = await createClient();

    if (code) {
      const { data, error } = await supabase.auth.exchangeCodeForSession(code);
      if (!error) return NextResponse.redirect(`${origin}${afterConfirming(data.user, next)}`);
      noAnswer = authUnreachable(error);
    } else if (tokenHash && type) {
      const { data, error } = await supabase.auth.verifyOtp({ token_hash: tokenHash, type });
      if (!error) return NextResponse.redirect(`${origin}${afterConfirming(data.user, next)}`);
      noAnswer = authUnreachable(error);
    }
  } catch (e) {
    console.error('[auth-confirm] link could not be checked:', (e as Error).name);
    noAnswer = true;
  }

  // Redirect to login with a hint, so the person knows what to do next instead
  // of seeing a blank error page.
  return NextResponse.redirect(`${origin}/login?error=${noAnswer ? 'link_unchecked' : 'link_expired'}`);
}
