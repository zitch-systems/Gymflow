import Link from 'next/link';
import { getUser } from '@/lib/auth/dal';
import { createAdminClient } from '@/lib/supabase/admin';
import { signOut } from '@/lib/auth/actions';
import { acceptStatusMessage, hashInviteToken, isInviteTokenShape, maskEmail } from '@/lib/staff-invites';
import { AcceptInviteForm } from './accept-form';

export const dynamic = 'force-dynamic';
export const metadata = { title: 'Staff invite', robots: { index: false, follow: false }, referrer: 'no-referrer' as const };

const ROLE_LABEL: Record<string, string> = {
  manager: 'Manager', front_desk: 'Front desk', accountant: 'Accountant', instructor: 'Instructor',
};

type Invite = {
  email: string;
  role: string;
  expires_at: string;
  accepted_at: string | null;
  revoked_at: string | null;
  gyms: { name: string | null } | null;
};

// Read the invite the link names. Before sign-in there is no session that RLS
// could check, so this goes through the service role, by token hash only, and
// shows nothing beyond the gym, the role and a masked address. Accepting does
// not happen here: that is accept_staff_invite, under the visitor's session.
async function loadInvite(token: string): Promise<Invite | null | 'unavailable'> {
  try {
    const admin = createAdminClient();
    const { data, error } = await admin.from('staff_invites')
      .select('email, role, expires_at, accepted_at, revoked_at, gyms(name)')
      .eq('token_hash', hashInviteToken(token))
      .maybeSingle();
    if (error) return 'unavailable';
    return (data as Invite | null) ?? null;
  } catch {
    return 'unavailable';
  }
}

function Shell({ children }: { children: React.ReactNode }) {
  return (
    <main id="main-content" style={{ maxWidth: 520, margin: '64px auto', padding: 24, display: 'grid', gap: 16 }}>
      <Link href="/" style={{ fontWeight: 800 }}>GymFlow</Link>
      {children}
    </main>
  );
}

export default async function StaffInvitePage({ params }: { params: Promise<{ token: string }> }) {
  const { token } = await params;
  const invite = isInviteTokenShape(token) ? await loadInvite(token) : null;

  if (invite === 'unavailable') {
    return <Shell><h1>Staff invite</h1><p>We couldn’t load this invite just now. Try again in a minute.</p></Shell>;
  }
  if (!invite) {
    return <Shell><h1>Invite not found</h1><p>{acceptStatusMessage('not_found')}</p></Shell>;
  }

  const gymName = invite.gyms?.name ?? 'A gym';
  const role = ROLE_LABEL[invite.role] ?? invite.role;
  const closed = invite.accepted_at ? 'used' : invite.revoked_at ? 'revoked' : new Date(invite.expires_at) <= new Date() ? 'expired' : null;
  if (closed) {
    return <Shell><h1>Invite closed</h1><p>{acceptStatusMessage(closed)}</p><Link href="/launch" className="gf-btn gf-btn-secondary">Go to GymFlow</Link></Shell>;
  }

  const user = await getUser();
  const invitedAs = maskEmail(invite.email);
  const heading = <><h1 style={{ margin: 0 }}>Join {gymName}?</h1><p style={{ margin: 0 }}>{gymName} invited <strong>{invitedAs}</strong> to their team as <strong>{role}</strong>. Nothing changes on your account until you accept.</p></>;

  if (!user) {
    return (
      <Shell>
        {heading}
        <p>Sign in with <strong>{invitedAs}</strong> and you’ll come straight back here to accept.</p>
        <Link href={`/login?next=${encodeURIComponent(`/staff-invite/${token}`)}`} className="gf-btn gf-btn-primary">Sign in</Link>
      </Shell>
    );
  }

  if ((user.email ?? '').trim().toLowerCase() !== invite.email) {
    return (
      <Shell>
        {heading}
        <p>You’re signed in as <strong>{user.email}</strong>. {acceptStatusMessage('wrong_email')}</p>
        <form action={signOut}><button className="gf-btn gf-btn-secondary" type="submit">Sign out</button></form>
      </Shell>
    );
  }

  return (
    <Shell>
      {heading}
      <AcceptInviteForm token={token} gymName={gymName} />
    </Shell>
  );
}
