import { redirect } from 'next/navigation';
import { requireAuth } from '@/lib/auth/dal';
import { accountUnavailable, tryTwice } from '@/lib/auth/unreachable';
import { readPendingChallenge, twoFactorRequiredForUser } from '@/lib/auth/two-factor';
import { createClient } from '@/lib/supabase/server';
import { VerifyClient } from './verify-client';

// Second step of a staff sign-in. Reachable with the httpOnly challenge cookie
// signIn set after verifying the password, or from a session that still owes a
// code (a new owner arriving from the confirmation email). Anyone else is sent on,
// so this URL is not a way to probe whether an address has two-factor enabled.
export const dynamic = 'force-dynamic';

export const metadata = {
  title: 'Verify it’s you · GymFlow',
  // Never index a page that only exists mid-authentication.
  robots: { index: false, follow: false },
};

export default async function VerifyPage() {
  const pending = await readPendingChallenge();
  if (!pending) {
    const user = await requireAuth();
    const supabase = await createClient();
    const { data: verified, error } = await tryTwice(() => supabase.rpc('privileged_session_verified'));
    if (error) throw accountUnavailable('checking the second factor', error);
    if (verified === true || !(await twoFactorRequiredForUser(user.id))) redirect('/launch');
    return <VerifyClient maskedEmail={maskEmail(user.email ?? '')} codeSent={false} />;
  }

  // The address is masked rather than shown: someone at a borrowed screen
  // should be able to tell WHICH inbox to open without the page handing a
  // shoulder-surfer a full address to phish.
  return <VerifyClient maskedEmail={maskEmail(pending.email)} codeSent />;
}

/** t***@example.com — enough to recognise, not enough to reuse. */
function maskEmail(email: string): string {
  const [local, domain] = email.split('@');
  if (!domain) return 'your email';
  const head = local.slice(0, 1);
  return `${head}${'*'.repeat(Math.max(local.length - 1, 1))}@${domain}`;
}
