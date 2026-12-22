import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fakeDb } from './fake-supabase';

// "Verify & retry" on the operations page. In production Next.js hides the text
// of an error thrown by an action, so a refusal has to be an answer.

const db = fakeDb();
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }));
vi.mock('@/lib/auth/dal', () => ({ requirePlatformAdmin: async () => ({ id: 'admin' }) }));
vi.mock('@/lib/supabase/server', () => ({ createClient: async () => db.client }));

import { requeuePaymentWebhook } from '@/lib/actions/operations';

const retry = (hash = 'a'.repeat(64)) => {
  const form = new FormData();
  form.set('body_hash', hash);
  return requeuePaymentWebhook(form);
};

beforeEach(() => {
  db.reset();
  db.functions.privileged_session_verified = () => true;
  db.functions.requeue_payment_webhook_job = () => true;
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

describe('retrying a stopped payment event', () => {
  it('answers nothing when it worked', async () => {
    expect(await retry()).toBeUndefined();
    expect(db.ran('requeue_payment_webhook_job')[0].values).toEqual({ p_body_hash: 'a'.repeat(64) });
  });

  it('says why it could not', async () => {
    expect(await retry('x')).toEqual({ ok: false, error: 'Reload the page, then try again.' });

    db.functions.requeue_payment_webhook_job = () => false;
    expect(await retry()).toEqual({ ok: false, error: 'This payment event is already being retried.' });

    db.functions.privileged_session_verified = () => false;
    expect(await retry()).toEqual({ ok: false, error: 'Please sign in again to do this.' });

    db.fail('privileged_session_verified');
    expect(await retry()).toEqual({ ok: false, error: 'We couldn’t check your sign-in just now. Please try again.' });

    db.heal();
    db.functions.privileged_session_verified = () => true;
    db.fail('requeue_payment_webhook_job');
    expect(await retry()).toEqual({ ok: false, error: 'This payment event could not be queued again. Please try again.' });
  });
});
