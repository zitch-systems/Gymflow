import { createApiAuthClient, resolveGymByCode, provisionMember } from '@/lib/gym-signup';
import { randomUUID } from 'node:crypto';
import { validatePassword } from '@/lib/auth/password';
import { alreadyAnswered, CANT_CREATE_ACCOUNT, friendlyAuthError, signUpUnavailable } from '@/lib/auth/auth-error';
import { replaceEarlierSignup, type SignupDetails } from '@/lib/auth/repeat-signup';
import { authUnreachable } from '@/lib/auth/unreachable';
import { normalizeNgPhone } from '@/lib/format';
import { clientIp, rateLimit } from '@/lib/rate-limit';
import { readJson, dataUnavailable, json, corsPreflight, sessionPayload, planLocked } from '@/lib/api-app';
import { gymCanUse } from '@/lib/entitlements';
import { PHONE_APP } from '@/lib/request-person';
import { lockedOut } from '@/lib/user-problem';

export const dynamic = 'force-dynamic';
export const maxDuration = 60;

export function OPTIONS() {
  return corsPreflight();
}

const EMAIL_RE = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;

// POST /api/app/signup — native app member sign-up, scoped to a gym code.
// Body: { code, email, password, full_name, phone? }. Creates the auth account,
// links the member to the gym and has Supabase email a link to confirm it. The
// app can sign in once that has been opened.
export async function POST(req: Request) {
  const body = await readJson(req);

  const code = String(body.code ?? '').trim();
  const email = String(body.email ?? '').trim().toLowerCase();
  const password = String(body.password ?? '');
  const fullName = String(body.full_name ?? '').trim();
  // Phone is optional in the app, but one that was typed and doesn't parse is
  // refused rather than silently dropped: the member would otherwise believe
  // the gym can reach them on WhatsApp. Same rule as PATCH /api/app/profile.
  const rawPhone = String(body.phone ?? '').trim();
  const phone = rawPhone ? normalizeNgPhone(rawPhone) : null;

  if (!code) return json({ error: 'Enter your gym code.' }, 400);
  if (!fullName) return json({ error: 'Enter your name.' }, 400);
  // Refused, not truncated — the same limits the web join form enforces
  // (lib/actions/join.ts), checked before any rate-limit hit or account.
  if (fullName.length > 120) return json({ error: 'That name is too long — 120 characters at most.' }, 400);
  if (email.length > 254 || !EMAIL_RE.test(email)) return json({ error: 'Enter a valid email address.' }, 400);
  if (rawPhone && !phone) return json({ error: 'Enter a valid Nigerian phone number, e.g. 0803 123 4567, or leave it blank.' }, 400);
  const pwErr = validatePassword(password);
  if (pwErr) return json({ error: pwErr }, 400);

  // Throttle: anyone can create accounts and send email with this, so cap it per
  // IP and per target email, like the web signup.
  const ip = await clientIp();
  const [ipOk, emailOk] = await Promise.all([
    rateLimit(`app-signup:ip:${ip}`, 8, 3600),
    rateLimit(`app-signup:email:${email}`, 4, 3600),
  ]);
  if (!ipOk || !emailOk) {
    return json({ error: lockedOut('signing up', 'Too many sign-ups with this email or from this internet connection. It clears within an hour.',
      'Too many sign-up attempts. Please wait an hour and try again.', { who: 'a visitor', page: PHONE_APP }) }, 429);
  }

  try {
    const gym = await resolveGymByCode(code);
    if (!gym) return json({ error: 'No gym found for that code. Check it with your gym.' }, 404);

    // Same gate as sign-in, and for the same reason it sits above the account
    // creation rather than below it: a gym whose plan doesn't include the member
    // app shouldn't gain an auth account and a membership row out of a door its
    // members can't walk through.
    if (!gymCanUse(gym, 'member_app')) return planLocked(gym.name, 'the member app');

    let details: SignupDetails;
    try {
      details = await replaceEarlierSignup(email, password, { full_name: fullName, phone });
    } catch (e) {
      return json({ error: signUpUnavailable('app-sign-up', e), code: 'retryable' }, 503);
    }

    const auth = createApiAuthClient();
    const { data, error } = await auth.auth.signUp({ email, password, options: { data: details } });
    const gymPayload = { id: gym.id, name: gym.name, slug: gym.slug, brand_color: gym.brand_color, logo_url: gym.logo_url };

    // An existing address comes back as an obfuscated user with no identities
    // (and no session), or as one of the refusals alreadyAnswered knows. Answer
    // with the same 200 "confirm your email" body a new signup gets, so this
    // endpoint can't be used to test which emails have accounts. Nothing is
    // provisioned: that user id isn't real.
    const registered = error
      ? await alreadyAnswered(error, 'app-sign-up')
      : Boolean(data.user) && (data.user?.identities?.length ?? 0) === 0;
    if (registered) {
      return json({
        gym: gymPayload,
        user: { id: data.user?.id ?? randomUUID(), email, full_name: fullName },
        session: null,
        needs_email_confirmation: true,
      });
    }
    if (error) {
      return json({ error: friendlyAuthError(error, CANT_CREATE_ACCOUNT) }, authUnreachable(error) ? 503 : 400);
    }
    if (!data.user) return json({ error: 'Could not create the account. Please try again.' }, 400);

    // Never service-role-confirm a public signup. The web /join flow observes
    // this boundary (lib/actions/join.ts:150) — without it, anyone could mint
    // and immediately control an account for an email they don't own. Same
    // rule here: return whatever session the Auth server chose to issue (none,
    // in the confirmations-required default), and let the confirmation link
    // wake the account.
    const session = data.session;

    // Provisioning is safe to run before confirmation: it links the auth user
    // (which now exists) to the gym so the confirmation → /launch handoff
    // finds the member row already in place. The account still can't reach
    // the app until the email is confirmed.
    const prov = await provisionMember({ userId: data.user.id, email, gymId: gym.id, fullName, phone: details.phone, onboardingMethod: 'mobile_app' });
    if (!prov.ok) return json({ error: prov.error ?? 'Could not join the gym. Please try again.' }, 500);

    return json({
      gym: gymPayload,
      user: { id: data.user.id, email, full_name: fullName },
      session: sessionPayload(session),
      needs_email_confirmation: !session,
    });
  } catch (e) {
    return dataUnavailable(e);
  }
}
