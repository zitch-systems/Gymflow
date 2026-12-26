import { ScanLine } from 'lucide-react';
import { requireMember } from '@/lib/auth/dal';
import { createClient } from '@/lib/supabase/server';
import { load } from '@/lib/load';
import { membersCan } from '@/lib/entitlements';
import { AtTheDesk } from '@/components/member/at-the-desk';
import { CheckinClient, type VisitRow } from './checkin-client';

export const metadata = { title: 'Check in' };
export const dynamic = 'force-dynamic';

// Check-in / check-out. The server resolves whether the member has an open
// visit (checked in, not yet out) so the client renders the right direction
// immediately — including for the door QR's ?via=qr auto-run — and loads recent
// visit history to show under the actions. Someone who came in before midnight
// is still inside, so the day of the visit doesn't matter.
export default async function CheckinPage() {
  const { user, gym } = await requireMember();
  if (!membersCan(gym).useApp) {
    return <AtTheDesk title="Check in" icon={ScanLine} heading="Check in at the front desk">Give your name at the {gym.name} front desk when you arrive.</AtTheDesk>;
  }
  const supabase = await createClient();

  const { data: recent } = await load(supabase
    .from('check_ins').select('id, checked_in_at, checked_out_at, status, check_in_method')
    .eq('member_id', user.id).eq('gym_id', gym.id)
    .order('checked_in_at', { ascending: false })
    .limit(15));

  const history = (recent ?? []) as VisitRow[];
  const open = history.find((c) => c.status === 'active' && !c.checked_out_at) ?? null;

  return (
    <CheckinClient
      initialCheckedIn={Boolean(open)}
      checkedInAt={open?.checked_in_at ?? null}
      history={history}
    />
  );
}
