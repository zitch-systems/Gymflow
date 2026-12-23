import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fakeDb } from './fake-supabase';

const db = fakeDb();
const key = vi.hoisted(() => ({ missing: false }));
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => { if (key.missing) throw new Error('SUPABASE_SERVICE_ROLE_KEY is not set'); return db.client; } }));

import { loadGymSettlement } from '@/lib/gym-settlement';

const logged = () => vi.mocked(console.error).mock.calls.join('\n');

beforeEach(() => {
  db.reset();
  key.missing = false;
  vi.restoreAllMocks();
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

// A checkout is refused when this answers null, so the reason has to be findable.
describe('where a gym’s money goes', () => {
  it('is read from the gym', async () => {
    db.tables.gyms = [{ id: 'gym', paystack_subaccount_code: 'ACCT_1' }];
    expect(await loadGymSettlement('gym')).toMatchObject({ paystack_subaccount_code: 'ACCT_1' });
    expect(logged()).toBe('');
  });

  it('is unknown when the gym can’t be read, and the log says why', async () => {
    db.fail('gyms');
    expect(await loadGymSettlement('gym')).toBeNull();
    expect(logged()).toContain('payout account of gym gym not known');
    expect(logged()).toContain('gyms is unavailable');
  });

  it('is unknown without the service key, and the log says why', async () => {
    key.missing = true;
    expect(await loadGymSettlement('gym')).toBeNull();
    expect(logged()).toContain('SUPABASE_SERVICE_ROLE_KEY is not set');
  });
});
