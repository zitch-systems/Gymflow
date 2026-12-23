import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AppSupabase } from '@/lib/api-app';
const mocks = vi.hoisted(() => ({ sub: null as Record<string, unknown> | null, readError: null as object | null, writeError: null as object | null, saved: true, filters: [] as unknown[][], audit: vi.fn(), writes: 0 }));
function query(write = false) {
  const q = {
    select: () => q, in: () => q, order: () => q, limit: () => q,
    eq: (key: string, value: unknown) => { mocks.filters.push([key, value]); return q; },
    is: (key: string, value: unknown) => { mocks.filters.push([key, value]); return q; },
    update: () => { mocks.writes += 1; return q; },
    maybeSingle: async () => write ? { data: mocks.saved ? { id: 'sub' } : null, error: mocks.writeError } : { data: mocks.sub, error: mocks.readError },
  };
  return q;
}
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => ({ from: () => query(true) }) }));
vi.mock('@/lib/audit', () => ({ logAudit: mocks.audit }));
vi.mock('@/lib/email/recipients', () => ({ getContact: vi.fn(), getGymStaffEmails: vi.fn() }));
vi.mock('@/lib/email/send', () => ({ platformAppUrl: vi.fn(), sendPlatformEmail: vi.fn() }));
import { freezeUnavailable, memberFreezeWindow, memberMembershipState, requestMemberFreeze } from '@/lib/member-freeze-core';
const client = { from: () => query() } as unknown as AppSupabase;
const gym = { id: 'gym', name: 'Test Gym' };
beforeEach(() => {
  vi.useFakeTimers(); vi.setSystemTime(new Date('2026-10-28T12:00:00Z'));
  mocks.sub = { id: 'sub', status: 'active', start_date: '2026-10-01', end_date: '2026-11-30', paystack_subscription_code: 'private-provider-code', auto_debit_enabled: true };
  mocks.readError = null; mocks.writeError = null; mocks.saved = true; mocks.filters = []; mocks.writes = 0; mocks.audit.mockClear();
  delete process.env.RESEND_API_KEY;
});
afterEach(() => vi.useRealTimers());
describe('member freeze parity and integrity', () => {
  it.each([
    ['2026-02-30', '2026-11-01'], ['2026-10-27', '2026-11-01'], ['2026-10-28', '2026-10-28'],
    ['2026-10-28', '2026-02-30'], ['2026-10-28', '2028-01-01'],
  ])('rejects invalid window %s to %s', (start, end) => expect(memberFreezeWindow(start, end)).toHaveProperty('error'));
  it('uses the WAT day at midnight', () => {
    vi.setSystemTime(new Date('2026-10-28T23:30:00Z'));
    expect(memberFreezeWindow('', '2026-11-01')).toEqual({ start: '2026-10-29', end: '2026-11-01' });
  });
  it('returns public membership controls without provider secrets', async () => {
    const state = await memberMembershipState(client, 'member', gym);
    expect(state.subscription?.auto_renew).toBe(true);
    expect(JSON.stringify(state)).not.toContain('private-provider-code');
    expect(mocks.filters).toContainEqual(['member_id', 'member']);
    expect(mocks.filters).toContainEqual(['gym_id', 'gym']);
  });
  it.each(['paused', 'pause_requested', 'past_due'])('refuses state %s', async (status) => {
    mocks.sub!.status = status;
    expect((await requestMemberFreeze(client, 'member', gym, { start: '', end: '2026-11-02', reason: '' })).ok).toBe(false);
    expect(mocks.writes).toBe(0);
  });
  it('refuses disabled, future and nearly expired memberships', async () => {
    expect((await memberMembershipState(client, 'member', { ...gym, member_freeze_enabled: false })).freeze.can_request).toBe(false);
    mocks.sub!.start_date = '2026-11-01';
    expect((await memberMembershipState(client, 'member', gym)).freeze.can_request).toBe(false);
    mocks.sub!.start_date = '2026-10-01'; mocks.sub!.end_date = '2026-10-30';
    expect((await memberMembershipState(client, 'member', gym)).freeze.can_request).toBe(false);
  });
  // The profile page shows these, and hides the form for the same reasons.
  it.each<[string, Record<string, unknown> | null, RegExp]>([
    ['there is no membership', null, /No active membership/],
    ['it is frozen', { status: 'paused' }, /is frozen\. Contact the gym to resume/],
    ['they already asked', { status: 'pause_requested' }, /requested\. You can train as usual while staff decide/],
    ['one is booked', { pause_start: '2026-11-05', pause_end: '2026-11-12' }, /booked\. You can train as usual until it starts/],
    ['it has ended', { end_date: '2026-10-27' }, /has ended\. Renew it first/],
    ['they asked and it ended', { status: 'pause_requested', end_date: '2026-10-27' }, /has ended\. Renew it first/],
    ['a payment is due', { status: 'past_due' }, /Resolve your membership payment/],
    ['it hasn’t started', { start_date: '2026-10-29' }, /once your membership starts/],
    ['it is nearly over', { end_date: '2026-11-03' }, /too little time left/],
  ])('says why when %s', (_why, change, reason) => {
    const sub = change && { status: 'active', start_date: '2026-10-01', end_date: '2026-11-30', pause_start: null, pause_end: null, ...change };
    expect(freezeUnavailable(sub as Parameters<typeof freezeUnavailable>[0], {})).toMatch(reason);
  });
  it('allows it for any other running membership at a gym that offers freezes', () => {
    const sub = { status: 'active', start_date: '2026-10-01', end_date: '2026-11-30', pause_start: null, pause_end: null };
    expect(freezeUnavailable(sub, {})).toBeNull();
    expect(freezeUnavailable(sub, { member_freeze_enabled: false })).toMatch(/doesn’t offer self-service freezes/);
    // A freeze that is under way is shown even where members can't ask for one.
    expect(freezeUnavailable({ ...sub, status: 'paused' }, { member_freeze_enabled: false })).toMatch(/is frozen/);
  });
  it('does not report success or emit an audit when a concurrent change prevents the write', async () => {
    mocks.saved = false;
    const result = await requestMemberFreeze(client, 'member', gym, { start: '', end: '2026-11-02', reason: 'Travel' });
    expect(result.ok).toBe(false); expect(result.error).toMatch(/changed/);
    expect(mocks.audit).not.toHaveBeenCalled();
  });
  it('requires the same owner, gym, status and coverage on the write', async () => {
    const result = await requestMemberFreeze(client, 'member', gym, { start: '', end: '2026-11-02', reason: 'Travel' });
    expect(result).toMatchObject({ ok: true, message: expect.stringContaining('you can train as usual until then') }); expect(mocks.writes).toBe(1);
    for (const filter of [['id', 'sub'], ['member_id', 'member'], ['gym_id', 'gym'], ['status', 'active'], ['pause_start', null], ['end_date', '2026-11-30'], ['start_date', '2026-10-01']]) expect(mocks.filters).toContainEqual(filter);
    expect(mocks.audit).toHaveBeenCalledOnce();
  });
  it('surfaces read failures and refuses to write', async () => {
    mocks.readError = { message: 'database details' };
    await expect(requestMemberFreeze(client, 'member', gym, { start: '', end: '2026-11-02', reason: '' })).rejects.toThrow(/could not be loaded/);
    expect(mocks.writes).toBe(0);
  });
});
