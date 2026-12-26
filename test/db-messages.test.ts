import { describe, it, expect } from 'vitest';
import { pool } from './db';
import { OUR_MESSAGES, ourDbMessage } from '@/lib/db-error';

// Raised only by code no person drives directly: service-role RPCs called from
// webhooks and cron, reporting RPCs whose pages throw to the error screen, and
// invariants a tenant cannot reach. Their text is logged, never shown.
const INTERNAL = new Set([
  // Service-role guards
  'service role required',
  'Service role required',
  // Sign-in proof and WhatsApp codes (lib/auth/two-factor.ts, lib/whatsapp/auth.ts)
  'invalid verification method',
  'active Auth session not found for user',
  'active trusted device not found for user',
  'invalid attempt limit',
  'invalid code hash',
  // Settlement, refunds and platform charges (webhooks and reconciliation)
  'Invalid membership duration',
  'Checkout price snapshot is immutable',
  'Platform payment coverage is immutable',
  'Invalid verified refund evidence',
  'Refund identity conflicts with previous evidence',
  'Refund does not match original payment',
  'Refund does not match original platform payment',
  'Invalid provider checkout URL',
  'Invalid settled charge',
  'Payment reference belongs to another charge',
  'Payment is not a successful settled charge',
  'Legacy payment requires entitlement reconciliation',
  'Member is not active in this gym',
  'Plan does not belong to gym',
  'Charge does not match reserved checkout',
  'Legacy checkout amount requires reconciliation',
  'Trainer add-on is not covered by the settled amount',
  'Invalid paid period',
  'Subscription does not belong to member',
  'Invalid platform charge',
  'Platform charge amount does not match plan',
  'Existing platform payment has no coverage allocation',
  'Platform charge reference was reused for different details',
  'Unknown platform charge gym',
  'platform commission is recorded from Paystack at settlement and cannot be set by a tenant',
  // Reporting RPCs
  'gym roster reporting is restricted to verified gym staff',
  'gym reporting is restricted to verified gym staff',
  'platform commission reporting is restricted to platform admins',
  'platform reporting is restricted to verified platform admins',
  'Trainer time is for the member and verified gym staff',
  // resume_member_freeze is only ever called with both ids
  'Gym and subscription are required',
]);

async function raisedMessages(): Promise<Array<{ fn: string; message: string }>> {
  const { rows } = await pool.query<{ fn: string; src: string }>(`
    select n.nspname || '.' || p.proname as fn, p.prosrc as src
    from pg_proc p join pg_namespace n on n.oid = p.pronamespace
    where n.nspname in ('public', 'private') and p.prosrc ~* 'raise\\s+exception'
    order by 1`);
  return rows.flatMap(({ fn, src }) =>
    [...src.matchAll(/raise\s+exception\s+'((?:[^']|'')*)'/gi)].map((m) => ({ fn, message: m[1].replace(/''/g, '\'') })));
}

describe('messages our database raises', () => {
  it('are each either worded for people or listed as internal', async () => {
    const raised = await raisedMessages();
    expect(raised.length).toBeGreaterThan(50); // the scan found the functions
    const unlisted = raised.filter(({ message }) => !ourDbMessage({ message }) && !INTERNAL.has(message));
    expect(unlisted).toEqual([]);
  });

  it('are all still raised, so the list cannot drift from the database', async () => {
    const raised = new Set((await raisedMessages()).map(({ message }) => message));
    expect(Object.keys(OUR_MESSAGES).filter((m) => !raised.has(m))).toEqual([]);
    expect([...INTERNAL].filter((m) => !raised.has(m))).toEqual([]);
  });

  it('never put schema words in front of a person', () => {
    const technical = Object.values(OUR_MESSAGES).filter((text) => /[a-z]_[a-z]|immutable|transition|service role|entitlement/i.test(text));
    expect(technical).toEqual([]);
  });
});
