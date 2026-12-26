import { createApiAuthClient, resolveGymByCode } from '@/lib/gym-signup';
import { clientIp, rateLimit } from '@/lib/rate-limit';
import { readJson, dataUnavailable, json, corsPreflight, sessionPayload, planLocked } from '@/lib/api-app';
import { gymCanUse } from '@/lib/entitlements';
import { authErrorCode, friendlyAuthError } from '@/lib/auth/auth-error';
import { authUnreachable } from '@/lib/auth/unreachable';
import { twoFactorRequiredForUser } from '@/lib/auth/two-factor';
import { PHONE_APP } from '@/lib/request-person';
import { lockedOut } from '@/lib/user-problem';

export const dynamic = 'force-dynamic';
export const maxDuration = 60;

export function OPTIONS() {
  return corsPreflight();
}

const EMAIL_RE = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;

// POST /api/app/signin — native app member sign-in, scoped to a gym code.
// Body: { code, email, password }. Signs in via Supabase, ensures the member is
// linked to the gym for that code (idempotent — joins them if not already, the
// same trust model as the web /join link), and returns the Supabase session.
export async function POST(req: Request) {
  const body = await readJson(req);

  const code = String(body.code ?? '').trim();
  const email = String(body.email ?? '').trim().toLowerCase();
  const password = String(body.password ?? '');
  if (!code) return json({ error: 'Enter your gym code.' }, 400);
  // Bounded like signup and account deletion: an unbounded email would also
  // become an unbounded rate-limit key.
  if (!EMAIL_RE.test(email) || email.length > 254 || !password || password.length > 1024) {
    return json({ error: 'Enter your email and password.' }, 400);
  }

  const ip = await clientIp();
  const [ipOk, emailOk] = await Promise.all([
    rateLimit(`app-signin:ip:${ip}`, 30, 900),
    rateLimit(`app-signin:email:${email}`, 10, 900),
  ]);
  if (!ipOk || !emailOk) {
    return json({ error: lockedOut('signing in', 'They tried to sign in too many times. It clears within 15 minutes.',
      'Too many sign-in attempts. Please wait a few minutes and try again.', { who: 'a member', page: PHONE_APP }) }, 429);
  }

  try {
    const gym = await resolveGymByCode(code);
    if (!gym) return json({ error: 'No gym found for that code. Check it with your gym.' }, 404);

    // The member app is a Growth surface — see requireApiMember, which refuses
    // every authenticated endpoint the same way. Refused here too, and refused
    // BEFORE provisionMember: this endpoint idempotently links the account into
    // the gym, and enrolling someone into an app they can't open is worse than
    // turning them away at the code.
    if (!gymCanUse(gym, 'member_app')) return planLocked(gym.name, 'the member app');

    const auth = createApiAuthClient();
    const { data, error } = await auth.auth.signInWithPassword({ email, password });
    if (error) {
      const refusal = authErrorCode(error);
      if (refusal === 'invalid_credentials') return json({ error: 'Wrong email or password.' }, 401);
      // Right password, so this tells a stranger nothing. "Wrong email or
      // password" sent new members off to reset a password that was correct.
      if (refusal === 'email_not_confirmed') {
        return json({ error: 'Your email isn’t confirmed yet. Open the link we emailed you (check spam too), then sign in.', code: 'unconfirmed' }, 403);
      }
      return json(
        { error: friendlyAuthError(error, 'We couldn’t sign you in. Please try again.'), code: 'retryable' },
        authUnreachable(error) ? 503 : 401,
      );
    }
    if (!data.session || !data.user) return dataUnavailable('sign-in returned no session');

    // An account that owes a second factor does not get a session here.
    //
    // This endpoint returns a Supabase session straight from a password, and it
    // is reachable by ANY account, not just members — so without this it was a
    // blanket 2FA bypass: a staffer challenged on the web could skip the challenge entirely by
    // signing in through the mobile door instead. Platform admins are covered by
    // the same call (see lib/auth/two-factor.ts).
    //
    // The session we just minted is revoked with scope 'local', which kills this
    // refresh token only — a legitimate staffer's web session survives.
    //
    // Known cost, taken deliberately: a gym owner or coach who also trains at
    // their own gym can no longer sign in on the member app. The proper fix is a
    // challenge/verify pair on this API so mobile can do 2FA like the web does,
    // and that needs a matching app release — until then the choice is between
    // this and leaving 2FA optional for anyone who knows a password.
    if (await twoFactorRequiredForUser(data.user.id)) {
      await auth.auth.signOut({ scope: 'local' });
      return json({
        error: 'This account uses two-step sign-in, which the app doesn’t support yet. Please sign in on the web.',
      }, 403);
    }

    // Signin does NOT enrol the caller into arbitrary gyms. Gym codes are
    // printed on flyers/QRs and embedded in /g/[slug]/join-qr, so any signed-in
    // user could otherwise call this route with someone else's public code and
    // attach themselves as an active member of that gym (skewing member count,
    // MRR, and granting member-app surface access at a gym they never joined).
    // Only refresh the existing link — new joins must go through the signup
    // flow (which requires opting in to that gym) or an admin-side invite.
    const { data: existingLink, error: linkError } = await auth
      .from('gym_member_links')
      .select('id')
      .eq('user_id', data.user.id)
      .eq('gym_id', gym.id)
      .eq('is_active', true)
      .maybeSingle();
    if (linkError) {
      await auth.auth.signOut({ scope: 'local' });
      return dataUnavailable(linkError);
    }
    if (!existingLink) {
      await auth.auth.signOut({ scope: 'local' });
      return json({ error: 'This account isn’t a member of that gym. Sign up first, or ask your gym for a fresh invite.' }, 403);
    }

    return json({
      gym: { id: gym.id, name: gym.name, slug: gym.slug, brand_color: gym.brand_color, logo_url: gym.logo_url },
      user: { id: data.user.id, email: data.user.email ?? email },
      session: sessionPayload(data.session),
    });
  } catch (e) {
    return dataUnavailable(e);
  }
}
