import { describe, it, expect, vi } from 'vitest';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { friendlyDbError } from '@/lib/db-error';

describe('friendlyDbError', () => {
  it('never shows schema text from an RLS refusal', () => {
    const msg = friendlyDbError({ code: '42501', message: 'new row violates row-level security policy for table "gyms"' });
    expect(msg).not.toMatch(/row-level|gyms/);
  });

  it('turns a unique violation into a plain sentence', () => {
    const msg = friendlyDbError({ code: '23505', message: 'duplicate key value violates unique constraint "equipment_gym_name_key"' });
    expect(msg).not.toMatch(/constraint|equipment_/);
  });

  // Our SQL raises with the same codes Postgres uses for its own refusals, so
  // these must be recognised by their text. Matching on P0001 alone hid them.
  it.each([
    ['42501', 'Only the gym owner or a platform admin may change this field.', 'Only the gym owner can change this.'],
    ['42501', 'Current paid membership is required for check-in', 'An active membership is needed to check in.'],
    ['42501', 'A freeze starts now; paused_at cannot be backdated', 'A freeze starts now. It can’t be backdated.'],
    ['22023', 'This receipt was already used for a different payment', 'This receipt was already used for a different payment.'],
    ['23503', 'Booking references an unknown class schedule', 'That class is no longer on the timetable. Reload the page.'],
  ])('keeps our own %s message "%s"', (code, message, shown) => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    expect(friendlyDbError({ code, message })).toBe(shown);
    expect(spy).not.toHaveBeenCalled(); // an expected refusal is not a fault
    spy.mockRestore();
  });

  it('logs a refusal it did not recognise, without the personal details in it', () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    friendlyDbError({ code: '42501', message: 'new row violates row-level security policy for table "gyms"' });
    friendlyDbError({ code: '22P02', message: 'invalid input syntax for type uuid: "ada@example.com"' });
    expect(String(spy.mock.calls[0]?.[1])).toContain('row-level security');
    expect(String(spy.mock.calls[1]?.[1])).not.toContain('ada@example.com');
    spy.mockRestore();
  });

  it('logs and hides anything unrecognised', () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const msg = friendlyDbError({ code: 'XX000', message: 'relation "secret_table" does not exist' });
    expect(msg).toBe('That could not be saved. Please try again.');
    expect(spy).toHaveBeenCalled();
    spy.mockRestore();
  });
});

describe('server actions', () => {
  it('do not return raw database error text', () => {
    const dir = join(process.cwd(), 'lib/actions');
    const offenders = readdirSync(dir).filter((f) => f.endsWith('.ts')).filter((f) =>
      /return \{ ok: false, error: \w+\.message[ ,}]/.test(readFileSync(join(dir, f), 'utf8')));
    expect(offenders).toEqual([]);
  });
});
