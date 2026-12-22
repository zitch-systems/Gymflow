import { afterEach, describe, expect, it, vi } from 'vitest';
import { getContact, getContacts, getEmailGym, getGymOwnerEmails, getGymStaffEmails, isSuppressed } from '../lib/email/recipients';

type Result = { data: unknown; error: { message: string } | null };

function query(result: Result) {
  const chain = new Proxy<Record<string, unknown>>({}, {
    get(_target, property) {
      if (property === 'then') {
        return (resolve: (value: unknown) => void) => resolve(result);
      }
      return () => chain;
    },
  });
  return chain;
}

function adminWith(...results: Result[]) {
  return { from: () => query(results.shift() ?? { data: [], error: null }) } as never;
}

const failure: Result = { data: null, error: { message: 'database unavailable' } };

afterEach(() => { vi.restoreAllMocks(); });

// An empty list means there is nobody to write to. A failed look-up used to give
// the same answer, so an owner could go untold that their payout bank changed.
describe('a failed look-up of who to write to', () => {
  it.each([
    ['the gym', () => getEmailGym(adminWith(failure), 'gym-1')],
    ['one contact', () => getContact(adminWith(failure), 'member-1')],
    ['several contacts', () => getContacts(adminWith(failure), ['member-1'])],
    ['who the owners are', () => getGymOwnerEmails(adminWith(failure), 'gym-1')],
    ['the owners’ addresses', () => getGymOwnerEmails(adminWith({ data: [{ user_id: 'owner-1' }], error: null }, failure), 'gym-1')],
    ['the staff', () => getGymStaffEmails(adminWith(failure), 'gym-1', ['manager'])],
  ])('is not mistaken for an answer: %s', async (_what, read) => {
    await expect(read()).rejects.toThrow('database unavailable');
  });

  it('gives an empty answer when there really is nobody', async () => {
    await expect(getGymOwnerEmails(adminWith({ data: [], error: null }), 'gym-1')).resolves.toEqual([]);
    await expect(getContact(adminWith({ data: null, error: null }), 'member-1')).resolves.toBeNull();
  });
});

describe('the list of addresses not to write to', () => {
  it('lets the email out when it can’t be read, and says so in the log', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    expect(await isSuppressed(adminWith(failure), 'ada@example.com')).toBe(false);
    expect(log).toHaveBeenCalledWith(expect.stringContaining('addresses not to write to'), expect.stringContaining('database unavailable'));
  });

  it('holds back an address that is on it', async () => {
    expect(await isSuppressed(adminWith({ data: { address: 'ada@example.com' }, error: null }), 'ada@example.com')).toBe(true);
  });
});

describe('contacts', () => {
  it('are looked up in slices of 100 ids so the request URL stays short', async () => {
    const slices: string[][] = [];
    const admin = {
      from: () => {
        let ids: string[] = [];
        const chain: Record<string, unknown> = {
          select: () => chain,
          in: (_col: string, values: string[]) => { ids = values; slices.push(values); return chain; },
          then: (resolve: (v: unknown) => void) => resolve({
            data: ids.map((id) => ({ id, email: `${id}@test.invalid`, full_name: null, phone: null, notification_email: null })),
            error: null,
          }),
        };
        return chain;
      },
    } as never;
    const ids = Array.from({ length: 250 }, (_, i) => `member-${i}`);
    const contacts = await getContacts(admin, [...ids, 'member-0']);
    expect(slices.map((s) => s.length)).toEqual([100, 100, 50]);
    expect(contacts).toHaveLength(250);
    expect(new Set(contacts.map((c) => c.id))).toEqual(new Set(ids));
  });
});
