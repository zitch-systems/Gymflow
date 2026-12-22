import Link from 'next/link';
import { LogoMark } from '@/components/ui/logo';
import { actionError } from '@/lib/action-error';
import { getUser } from '@/lib/auth/dal';
import { ACCOUNT_DELETION_MESSAGE, getAccountDeletionRequest } from '@/lib/account-deletion';
import { AccountDeletionForm } from './deletion-form';
import type { DeletionState } from '@/lib/actions/account-deletion';

export const dynamic = 'force-dynamic';
export const metadata = { title: 'Delete your GymFlow account', robots: { index: false, follow: false } };

export default async function AccountDeletionPage() {
  const user = await getUser();
  let initial: DeletionState = { ok: false, error: null };
  if (user) {
    try { initial = { ok: false, error: null, request: await getAccountDeletionRequest(user.id) }; }
    catch (e) { initial = { ok: false, error: actionError(e, 'We could not load request status. You can retry below.') }; }
  }
  return (
    <main id="main-content" className="formside" style={{ minHeight: '100vh' }}>
      <div className="formcard" style={{ maxWidth: 480 }}>
        <Link className="brand" href="/" style={{ display: 'inline-flex', alignItems: 'center', gap: 8, textDecoration: 'none' }}>
          <LogoMark size={30} className="mark-sm" />
          <span className="brand-tx">Gym<em>Flow</em></span>
        </Link>
        <h1>Delete your account</h1>
        <p className="lede">{ACCOUNT_DELETION_MESSAGE}</p>
        <p className="lede">You do not need to contact support to submit this request. Deletion does not automatically refund previous payments.</p>
        <AccountDeletionForm authenticated={Boolean(user)} email={user?.email ?? null} initial={initial} />
      </div>
    </main>
  );
}
