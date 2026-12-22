import { SuperShell, type Waiting } from '@/components/superadmin/super-shell';
import { requirePlatformAdmin, getProfile } from '@/lib/auth/dal';
import { adminOrNull } from '@/lib/email/recipients';
import { initialsOf } from '@/lib/format';
import { loadExtra } from '@/lib/load';
import { superadminBase } from '@/lib/superadmin-path';
import { createClient } from '@/lib/supabase/server';

// See app/(admin)/layout.tsx — headroom for a resuming Supabase project.
export const maxDuration = 60;

// Platform-admin console — keep out of search indexes.
export const metadata = { robots: { index: false, follow: false } };

/** Work only the operator can do, counted for the menu. Nothing else in the
 *  console says that a message, a bank change or a deletion request came in.
 *  A count that can't be read is left out; the pages themselves say so. */
async function whatIsWaiting(): Promise<Waiting> {
  const supabase = await createClient();
  const admin = adminOrNull();
  const [messages, bankChanges, deletions] = await Promise.all([
    loadExtra('the open message count', supabase.from('support_tickets')
      .select('id', { count: 'exact', head: true }).neq('status', 'resolved')),
    loadExtra('the bank change count', supabase.from('payout_change_requests')
      .select('id', { count: 'exact', head: true }).eq('status', 'pending')),
    // Readable only by the person who asked, so this one is the service role's.
    admin && loadExtra('the account deletion count', admin.from('account_deletion_requests')
      .select('id', { count: 'exact', head: true }).neq('status', 'completed')),
  ]);
  return {
    '/support': messages?.count ?? 0,
    '/payout-approvals': bankChanges?.count ?? 0,
    '/account-deletions': deletions?.count ?? 0,
  };
}

// Platform-admin console. requirePlatformAdmin() gates the group (must be an
// active row in platform_admins); everyone else is redirected to /.
export default async function SuperadminLayout({ children }: { children: React.ReactNode }) {
  const user = await requirePlatformAdmin();
  const [profile, waiting] = await Promise.all([getProfile(), whatIsWaiting()]);
  const name = profile?.full_name?.trim() || user.email?.split('@')[0] || 'Superadmin';
  return (
    // The shell builds every nav href from this base — it's a Client Component,
    // so the server env has to be handed to it. See lib/superadmin-path.ts.
    <SuperShell base={superadminBase()} userName={name} userEmail={user.email ?? ''} userInitial={initialsOf(name, 'S')} waiting={waiting}>
      {children}
    </SuperShell>
  );
}
