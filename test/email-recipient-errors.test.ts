import { describe, expect, it } from 'vitest';
import { getContacts, getGymOwnerEmails } from '../lib/email/recipients';

function query(result: { data: unknown; error: { message: string } | null }) {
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

function adminWith(results: Array<{ data: unknown; error: { message: string } | null }>) {
  return { from: () => query(results.shift() ?? { data: [], error: null }) } as never;
}

describe('email recipient lookup errors', () => {
  it('keeps contact lookup soft by default and throws in strict mode', async () => {
    const failure = { data: null, error: { message: 'profiles unavailable' } };
    await expect(getContacts(adminWith([failure]), ['member-1'])).resolves.toEqual([]);
    await expect(getContacts(adminWith([failure]), ['member-1'], { throwOnError: true }))
      .rejects.toThrow('Contact lookup failed: profiles unavailable');
  });

  it('throws for an owner-link query failure in strict mode', async () => {
    await expect(getGymOwnerEmails(adminWith([
      { data: null, error: { message: 'links unavailable' } },
    ]), 'gym-1', { throwOnError: true })).rejects.toThrow('Gym owner lookup failed: links unavailable');
  });

  it('throws for an owner-profile query failure in strict mode', async () => {
    await expect(getGymOwnerEmails(adminWith([
      { data: [{ user_id: 'owner-1' }], error: null },
      { data: null, error: { message: 'profiles unavailable' } },
    ]), 'gym-1', { throwOnError: true }))
      .rejects.toThrow('Gym owner profile lookup failed: profiles unavailable');
  });

  it('looks contacts up in slices of 100 ids so the request URL stays short', async () => {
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
