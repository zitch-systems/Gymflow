import { beforeEach, describe, expect, it, vi } from 'vitest';
import { UserError } from '@/lib/action-error';
import { hashInviteToken } from '@/lib/staff-invites';

// Server-action wiring for the two 2026-12-11 follow-ups:
//   * inviteStaff: an existing account gets a pending invite, never a link;
//   * addMember: a walk-in gets a real auth user (profiles.id → auth.users),
//     created only after the caller is confirmed as staff of the gym.
// The database half (RLS, accept_staff_invite) is test/staff-invites.test.ts.

type Call = { table: string; op: string; payload?: unknown; filters: unknown[][] };
type Result = { data: unknown; error: { message: string } | null };

const GYM = { id: '11111111-1111-1111-1111-111111111111', name: 'Gym A', member_code: 'GYMA', slug: 'gym-a' };
const ACTOR = 'a1111111-1111-1111-1111-111111111111';
const EXISTING = 'e3333333-3333-3333-3333-333333333333';
const NEW_USER = 'e7777777-7777-7777-7777-777777777777';

const m = vi.hoisted(() => ({
  requireStaff: vi.fn(),
  revalidate: vi.fn(),
  redirect: vi.fn((url: string) => { throw Object.assign(new Error('NEXT_REDIRECT'), { url }); }),
  findAccount: vi.fn(),
  sendPlatform: vi.fn(),
  sendGym: vi.fn(),
  audit: vi.fn(),
  createUser: vi.fn(),
  deleteUser: vi.fn(),
  generateLink: vi.fn(),
  adminCreated: vi.fn(),
  rpc: vi.fn(),
  getUser: vi.fn(),
  calls: [] as Call[],
  results: {} as Record<string, Result>,
}));

// A chainable stand-in for the supabase-js query builder. Every call is
// recorded; awaiting it resolves to results[`${client}:${table}:${op}`].
function client(name: string) {
  return {
    from(table: string) {
      const call: Call = { table: `${name}:${table}`, op: 'select', filters: [] };
      m.calls.push(call);
      const q: Record<string, unknown> = {};
      const chain = (fn: (...a: unknown[]) => void) => (...a: unknown[]) => { fn(...a); return q; };
      q.select = chain(() => { if (call.op === 'select') call.op = 'select'; });
      q.insert = chain((p) => { call.op = 'insert'; call.payload = p; });
      q.upsert = chain((p) => { call.op = 'upsert'; call.payload = p; });
      q.update = chain((p) => { call.op = 'update'; call.payload = p; });
      for (const f of ['eq', 'is', 'in', 'or', 'order', 'limit']) q[f] = chain((...a) => { call.filters.push([f, ...a]); });
      const resolve = () => m.results[`${call.table}:${call.op}`] ?? { data: null, error: null };
      q.maybeSingle = async () => resolve();
      q.then = (ok: (v: Result) => unknown, bad: (e: unknown) => unknown) => Promise.resolve(resolve()).then(ok, bad);
      return q;
    },
  };
}

vi.mock('next/cache', () => ({ revalidatePath: m.revalidate }));
vi.mock('next/navigation', () => ({ redirect: m.redirect, unstable_rethrow: (e: object) => { if ('url' in e) throw e; } }));
vi.mock('@/lib/auth/dal', () => ({
  requireStaff: m.requireStaff,
  ADMIN_ROLES: ['gym_owner', 'owner', 'manager', 'front_desk', 'accountant'],
}));
vi.mock('@/lib/account-lookup', () => ({ findAccountByEmail: m.findAccount }));
vi.mock('@/lib/audit', () => ({ logAudit: m.audit }));
vi.mock('@/lib/email/send', () => ({
  sendPlatformEmail: m.sendPlatform,
  sendGymEmail: m.sendGym,
  platformAppUrl: (path = '/') => `https://app.test${path}`,
  memberAppUrl: () => 'https://gym-a.test/dashboard',
}));
vi.mock('@/lib/email/recipients', () => ({ getContact: vi.fn() }));
vi.mock('@/lib/notify', () => ({ deliverDoorEvent: vi.fn() }));
vi.mock('@/lib/supabase/admin', () => ({
  createAdminClient: () => {
    m.adminCreated();
    return { ...client('admin'), rpc: m.rpc, auth: { admin: { createUser: m.createUser, deleteUser: m.deleteUser, generateLink: m.generateLink } } };
  },
}));
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({ ...client('user'), rpc: m.rpc, auth: { getUser: m.getUser } }),
}));

import { inviteStaff, revokeStaffInvite, setStaffActive, setStaffRole } from '@/lib/actions/admin-staff';
import { addMember } from '@/lib/actions/admin-member';
import { acceptStaffInvite } from '@/lib/actions/staff-invite';

const INIT = { ok: false, error: null };
function form(values: Record<string, string>) { const f = new FormData(); for (const [k, v] of Object.entries(values)) f.set(k, v); return f; }
const callsTo = (table: string, op?: string) => m.calls.filter((c) => c.table === table && (!op || c.op === op));

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv('SUPABASE_SERVICE_ROLE_KEY', 'test-service-key');
  vi.stubEnv('RESEND_API_KEY', '');
  m.calls = [];
  m.results = {};
  m.requireStaff.mockResolvedValue({ user: { id: ACTOR }, gym: GYM });
  m.findAccount.mockResolvedValue({ ok: true, account: null });
  m.sendPlatform.mockResolvedValue({ ok: true });
  m.createUser.mockResolvedValue({ data: { user: { id: NEW_USER } }, error: null });
  m.deleteUser.mockResolvedValue({ data: null, error: null });
  m.generateLink.mockResolvedValue({ data: { properties: { hashed_token: 'hashed-abc' } }, error: null });
  m.getUser.mockResolvedValue({ data: { user: { id: EXISTING, email: 'invitee@example.com' } } });
});

describe('inviteStaff', () => {
  const add = (email = 'invitee@example.com') => inviteStaff(INIT, form({ full_name: 'Ada Obi', email, role: 'front_desk' }));

  it('an existing account gets a pending invite and an email — no link, no account change', async () => {
    m.findAccount.mockResolvedValue({ ok: true, account: { id: EXISTING, gym_id: null } });
    m.results['user:gym_staff_links:select'] = { data: [], error: null };
    const r = await add('Invitee@Example.com');
    expect(r.ok).toBe(true);
    expect(r.tempPassword).toBeUndefined();
    expect(r.inviteUrl).toMatch(/^https:\/\/app\.test\/staff-invite\/[A-Za-z0-9_-]{43}$/);

    // Nothing written on the service role, and no account created.
    expect(m.createUser).not.toHaveBeenCalled();
    expect(m.calls.filter((c) => c.table.startsWith('admin:') && c.op !== 'select')).toEqual([]);
    expect(callsTo('admin:gym_staff_links')).toEqual([]);

    // The invite goes in under the caller's session, hashed.
    const [ins] = callsTo('user:staff_invites', 'insert');
    const token = r.inviteUrl!.split('/').pop()!;
    expect(ins.payload).toMatchObject({
      gym_id: GYM.id, email: 'invitee@example.com', role: 'front_desk', invited_by: ACTOR, token_hash: hashInviteToken(token),
    });
    expect(JSON.stringify(ins.payload)).not.toContain(token);
    // An older open invite to the same address is closed first.
    const [rev] = callsTo('user:staff_invites', 'update');
    expect(rev.filters).toEqual(expect.arrayContaining([['eq', 'gym_id', GYM.id], ['eq', 'email', 'invitee@example.com'], ['is', 'accepted_at', null], ['is', 'revoked_at', null]]));

    expect(m.sendPlatform).toHaveBeenCalledWith(expect.objectContaining({ to: 'invitee@example.com', template: 'staff_invite_pending' }));
    const blocks = m.sendPlatform.mock.calls[0][0].blocks as ((b: unknown) => { text: string })[];
    const brand = { name: 'GymFlow', color: '#11d18b', logoUrl: null };
    expect(blocks.map((b) => b(brand).text).join('\n')).toContain(r.inviteUrl);
  });

  it('refuses someone already active on the team', async () => {
    m.findAccount.mockResolvedValue({ ok: true, account: { id: EXISTING, gym_id: GYM.id } });
    m.results['user:gym_staff_links:select'] = { data: [{ role: 'instructor', is_active: true }], error: null };
    const r = await add();
    expect(r.ok).toBe(false);
    expect(callsTo('user:staff_invites')).toEqual([]);
  });

  it('a brand-new address gets an account with no password the manager can see', async () => {
    const r = await add('fresh@example.com');
    expect(r.ok).toBe(true);
    expect(m.createUser).toHaveBeenCalledWith(expect.objectContaining({ email: 'fresh@example.com', email_confirm: true }));
    expect(m.createUser.mock.calls[0][0]).not.toHaveProperty('password');
    expect(r.tempPassword).toBeUndefined();
    expect(callsTo('admin:gym_staff_links', 'insert')[0].payload).toMatchObject({ user_id: NEW_USER, gym_id: GYM.id, role: 'front_desk' });
    expect(callsTo('user:staff_invites')).toEqual([]);
    expect(m.generateLink).toHaveBeenCalledWith({ type: 'recovery', email: 'fresh@example.com' });
  });

  it('shows the set-password link only when the email could not be sent', async () => {
    // RESEND_API_KEY is empty in beforeEach, so the send is skipped.
    m.sendPlatform.mockResolvedValue({ ok: false, skipped: true });
    const off = await add('fresh@example.com');
    expect(off.setPasswordUrl).toBe('https://app.test/auth/confirm?token_hash=hashed-abc&type=recovery&next=%2Freset-password');

    m.sendPlatform.mockResolvedValue({ ok: true });
    const on = await add('fresh2@example.com');
    expect(on.ok).toBe(true);
    expect(on.setPasswordUrl).toBeUndefined();
    expect(on.message).toMatch(/emailed fresh2@example\.com/);
    const content = m.sendPlatform.mock.calls.at(-1)![0];
    expect(content.template).toBe('staff_invite');
    const brand = { name: 'GymFlow', color: '#11d18b', logoUrl: null };
    const text = content.blocks.map((b: (x: unknown) => { text: string }) => b(brand).text).join('\n');
    expect(text).toContain('token_hash=hashed-abc');
  });

  it('falls back to "Forgot password?" when no link can be minted', async () => {
    m.generateLink.mockResolvedValue({ data: null, error: { message: 'nope' } });
    m.sendPlatform.mockResolvedValue({ ok: false, skipped: true });
    const r = await add('fresh@example.com');
    expect(r.ok).toBe(true);
    expect(r.setPasswordUrl).toBeUndefined();
    expect(r.message).toMatch(/Forgot password/);
  });

  it('non-managers stop before any lookup', async () => {
    m.requireStaff.mockRejectedValue(new Error('forbidden'));
    const r = await add();
    expect(r.ok).toBe(false);
    expect(m.adminCreated).not.toHaveBeenCalled();
    expect(m.findAccount).not.toHaveBeenCalled();
  });
});

describe('revokeStaffInvite', () => {
  const ID = 'd1111111-1111-1111-1111-111111111111';
  it('revokes only an open invite of the caller’s gym', async () => {
    m.results['user:staff_invites:update'] = { data: [{ id: ID }], error: null };
    const r = await revokeStaffInvite(INIT, form({ invite_id: ID }));
    expect(r.ok).toBe(true);
    const [call] = callsTo('user:staff_invites', 'update');
    expect(call.payload).toMatchObject({ revoked_by: ACTOR });
    expect(call.filters).toEqual(expect.arrayContaining([['eq', 'id', ID], ['eq', 'gym_id', GYM.id], ['is', 'accepted_at', null], ['is', 'revoked_at', null]]));
  });
  it('reports an invite that is no longer open', async () => {
    m.results['user:staff_invites:update'] = { data: [], error: null };
    expect((await revokeStaffInvite(INIT, form({ invite_id: ID }))).ok).toBe(false);
  });
  it('rejects a malformed id before any query', async () => {
    expect((await revokeStaffInvite(INIT, form({ invite_id: 'x' }))).ok).toBe(false);
    expect(m.requireStaff).not.toHaveBeenCalled();
  });
});

describe('acceptStaffInvite', () => {
  const TOKEN = 'A'.repeat(43);
  it('accepts through the RPC under the user session, then routes via /launch', async () => {
    m.rpc.mockResolvedValue({ data: { status: 'accepted', gym_id: GYM.id, role: 'front_desk' }, error: null });
    await expect(acceptStaffInvite(INIT, form({ token: TOKEN }))).rejects.toMatchObject({ url: '/launch' });
    expect(m.rpc).toHaveBeenCalledWith('accept_staff_invite', { p_token: TOKEN });
    expect(m.adminCreated).not.toHaveBeenCalled();
  });
  it('explains a refusal', async () => {
    m.rpc.mockResolvedValue({ data: { status: 'wrong_email' }, error: null });
    const r = await acceptStaffInvite(INIT, form({ token: TOKEN }));
    expect(r).toEqual({ ok: false, error: expect.stringMatching(/different email/) });
  });
  it('needs a session and a well-formed token', async () => {
    expect((await acceptStaffInvite(INIT, form({ token: 'bad token' }))).ok).toBe(false);
    m.getUser.mockResolvedValue({ data: { user: null } });
    expect((await acceptStaffInvite(INIT, form({ token: TOKEN }))).ok).toBe(false);
    expect(m.rpc).not.toHaveBeenCalled();
  });
});

describe('addMember', () => {
  const add = (values: Record<string, string>) => addMember(INIT, form({ full_name: 'Ada Obi', phone: '0803 123 4567', ...values }));

  it('checks the caller is staff before creating the service-role client', async () => {
    m.requireStaff.mockRejectedValue(new UserError('Not staff at this gym.'));
    const r = await add({});
    expect(r).toEqual({ ok: false, error: 'Not staff at this gym.' });
    expect(m.adminCreated).not.toHaveBeenCalled();
    expect(m.createUser).not.toHaveBeenCalled();
  });

  it('without an email: auth user by phone, no credential, then profile + link in the caller’s gym', async () => {
    await expect(add({})).rejects.toMatchObject({ url: `/admin/members/${NEW_USER}` });
    const arg = m.createUser.mock.calls[0][0];
    expect(arg).toMatchObject({ phone: '2348031234567', phone_confirm: false });
    expect(arg).not.toHaveProperty('password');
    expect(arg).not.toHaveProperty('email');
    expect(callsTo('admin:profiles', 'upsert')[0].payload).toMatchObject({
      id: NEW_USER, gym_id: GYM.id, first_name: 'Ada', last_name: 'Obi', phone: '08031234567', role: 'member', email: null,
    });
    expect(callsTo('admin:gym_member_links', 'insert')[0].payload).toMatchObject({
      gym_id: GYM.id, user_id: NEW_USER, member_id: NEW_USER, onboarding_method: 'admin', is_active: true,
    });
    expect(m.deleteUser).not.toHaveBeenCalled();
  });

  it('with an email: unconfirmed email identity, no credential', async () => {
    await expect(add({ email: 'Ada@Example.com' })).rejects.toMatchObject({ url: `/admin/members/${NEW_USER}` });
    const arg = m.createUser.mock.calls[0][0];
    expect(arg).toMatchObject({ email: 'ada@example.com', email_confirm: false });
    expect(arg).not.toHaveProperty('password');
    expect(callsTo('admin:profiles', 'upsert')[0].payload).toMatchObject({ email: 'ada@example.com' });
  });

  it('sends someone whose sign-in ran out to the sign-in page, not an error', async () => {
    m.requireStaff.mockImplementation(async () => m.redirect('/login'));
    await expect(add({})).rejects.toMatchObject({ url: '/login' });
    await expect(inviteStaff(INIT, form({ full_name: 'Ada Obi', email: 'a@example.com', role: 'front_desk' }))).rejects.toMatchObject({ url: '/login' });
  });

  it('refuses an email that already has an account — it is not linked', async () => {
    m.findAccount.mockResolvedValue({ ok: true, account: { id: EXISTING, gym_id: null } });
    const r = await add({ email: 'invitee@example.com' });
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/already has a GymFlow account/);
    expect(m.createUser).not.toHaveBeenCalled();
    expect(callsTo('admin:gym_member_links')).toEqual([]);
  });

  it('explains a phone number another walk-in already uses', async () => {
    m.createUser.mockResolvedValue({ data: { user: null }, error: { message: 'Phone number already registered by another user' } });
    const r = await add({});
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/phone number/);
  });

  it('removes the new account if the link cannot be written', async () => {
    m.results['admin:gym_member_links:insert'] = { data: null, error: { message: 'boom' } };
    const r = await add({});
    expect(r.ok).toBe(false);
    expect(m.deleteUser).toHaveBeenCalledWith(NEW_USER);
  });

  it('validates before touching anything', async () => {
    expect((await add({ phone: '123' })).ok).toBe(false);
    expect((await add({ email: 'not-an-email' })).ok).toBe(false);
    expect(m.requireStaff).not.toHaveBeenCalled();
  });
});

describe('invite plumbing', () => {
  it('the accept route refreshes the session (proxy.ts)', async () => {
    const { needsSession } = await import('@/lib/session-paths');
    expect(needsSession('/staff-invite/abc')).toBe(true);
  });

  it('the invite email escapes the gym name and carries the link', async () => {
    const { staffInvitePending } = await import('@/lib/email/templates/platform');
    const mail = staffInvitePending({
      staffName: 'Ada', gymName: '<b>Iron</b>\nGym', role: 'front_desk', email: 'ada@example.com',
      acceptUrl: 'https://app.test/staff-invite/tok', expiresInDays: 7,
    });
    expect(mail.subject).toBe('<b>Iron</b> Gym invited you to join their team on GymFlow');
    const brand = { kind: 'platform', name: 'GymFlow', color: '#11d18b', onColor: '#000000', logoUrl: null };
    const html = mail.blocks.map((b) => b(brand as never).html).join('');
    expect(html).not.toContain('<b>Iron</b>');
    expect(html).toContain('https://app.test/staff-invite/tok');
  });
});

describe('setStaffActive / setStaffRole read every link the person holds', () => {
  const TARGET = 'f4444444-4444-4444-4444-444444444444';
  const links = (rows: { id: string; role: string; is_active: boolean }[]) => {
    m.results['admin:gym_staff_links:select'] = { data: rows, error: null };
  };

  it('suspends every link of a person who holds two roles', async () => {
    links([{ id: 'l1', role: 'instructor', is_active: true }, { id: 'l2', role: 'front_desk', is_active: true }]);
    m.results['admin:gym_staff_links:update'] = { data: null, error: null };
    m.rpc.mockResolvedValue({ data: null, error: null });
    const r = await setStaffActive(INIT, form({ user_id: TARGET, active: 'false' }));
    expect(r.ok).toBe(true);
    const [upd] = callsTo('admin:gym_staff_links', 'update');
    expect(upd.payload).toEqual({ is_active: false });
    expect(upd.filters).toContainEqual(['in', 'id', ['l1', 'l2']]);
  });

  it('says which classes still name an instructor who can no longer teach', async () => {
    links([{ id: 'l1', role: 'instructor', is_active: true }]);
    m.rpc.mockResolvedValue({ data: null, error: null });
    m.results['admin:class_schedules:select'] = { data: [{ classes: { name: 'Spin' } }, { classes: { name: 'Yoga' } }, { classes: { name: 'Spin' } }], error: null };
    const note = ' They’re still down to teach Spin, Yoga. Choose someone else under Classes.';
    expect((await setStaffActive(INIT, form({ user_id: TARGET, active: 'false' }))).message).toBe(`Staff access revoked.${note}`);
    expect((await setStaffRole(INIT, form({ user_id: TARGET, role: 'front_desk' }))).message).toBe(`Role updated.${note}`);
    expect((await setStaffActive(INIT, form({ user_id: TARGET, active: 'true' }))).message).toBe('Staff access restored.');
    expect((await setStaffRole(INIT, form({ user_id: TARGET, role: 'instructor' }))).message).toBe('Role updated.');
  });

  it("never touches a person who holds either owner role", async () => {
    for (const role of ['gym_owner', 'owner']) {
      m.calls = [];
      links([{ id: 'l1', role, is_active: true }]);
      expect((await setStaffActive(INIT, form({ user_id: TARGET, active: 'false' }))).ok).toBe(false);
      expect((await setStaffRole(INIT, form({ user_id: TARGET, role: 'front_desk' }))).ok).toBe(false);
      expect(callsTo('admin:gym_staff_links', 'update')).toEqual([]);
    }
  });

  it('refuses an ambiguous role change instead of reporting "not staff"', async () => {
    links([{ id: 'l1', role: 'instructor', is_active: true }, { id: 'l2', role: 'front_desk', is_active: true }]);
    const r = await setStaffRole(INIT, form({ user_id: TARGET, role: 'manager' }));
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/more than one role/);
    expect(callsTo('admin:gym_staff_links', 'update')).toEqual([]);
  });

  it('reports a failed read rather than "not staff"', async () => {
    m.results['admin:gym_staff_links:select'] = { data: null, error: { message: 'boom' } };
    const r = await setStaffActive(INIT, form({ user_id: TARGET, active: 'false' }));
    expect(r.error).toMatch(/Could not load/);
  });
});
