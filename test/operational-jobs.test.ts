import { beforeEach, describe, expect, it, vi } from 'vitest';
import { markJobFailed } from '@/lib/operational-jobs';
import { fakeDb } from './fake-supabase';

// Imported for its types only here; the client is always passed in.
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => { throw new Error('not used'); } }));

const db = fakeDb();
type Admin = Parameters<typeof markJobFailed>[0];
const fail = () => markJobFailed(db.client as unknown as Admin, 'notifications', new Error('mail for ada@example.com refused'));

beforeEach(() => {
  db.reset();
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

describe('recording that a scheduled job failed', () => {
  it('counts failures in a row', async () => {
    await fail();
    await fail();
    expect(db.tables.operational_job_state).toEqual([expect.objectContaining({
      job_name: 'notifications', consecutive_failures: 2, last_error: 'mail for [redacted-email] refused',
    })]);
  });

  // Starting again at one would make a job that keeps failing look like one that
  // has just had its first bad run.
  it('leaves the count alone when it can’t be read', async () => {
    db.tables.operational_job_state = [{ job_name: 'notifications', consecutive_failures: 7 }];
    db.fail('operational_job_state', 'select');
    await fail();
    expect(db.tables.operational_job_state[0]).toMatchObject({ consecutive_failures: 7, last_error: expect.stringContaining('refused') });
  });
});
