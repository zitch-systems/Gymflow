'use server';

import { revalidatePath } from 'next/cache';
import { requirePlatformAdmin } from '@/lib/auth/dal';
import { friendlyDbError } from '@/lib/db-error';
import { createClient } from '@/lib/supabase/server';

type Refused = { ok: false; error: string };
const refused = (error: string): Refused => ({ ok: false, error });

/** Queue a payment event that ran out of attempts once more. Answers only when it
 *  can't; otherwise the page shows the event waiting again. */
export async function requeuePaymentWebhook(formData: FormData): Promise<Refused | undefined> {
  await requirePlatformAdmin();
  const bodyHash = String(formData.get('body_hash') ?? '');
  if (!/^[a-f0-9]{64}$/i.test(bodyHash)) return refused('Reload the page, then try again.');

  const supabase = await createClient();
  const { data: proven, error: proofError } = await supabase.rpc('privileged_session_verified');
  if (proofError) return refused(friendlyDbError(proofError, 'We couldn’t check your sign-in just now. Please try again.'));
  if (proven !== true) return refused('Please sign in again to do this.');

  const { data: changed, error } = await supabase.rpc('requeue_payment_webhook_job' as never, {
    p_body_hash: bodyHash,
  } as never);
  if (error) return refused(friendlyDbError(error, 'This payment event could not be queued again. Please try again.'));
  revalidatePath('/superadmin/operations');
  if (changed !== true) return refused('This payment event is already being retried.');
}
