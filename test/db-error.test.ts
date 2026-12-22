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

  it('passes through messages our own functions raise for people', () => {
    expect(friendlyDbError({ code: 'P0001', message: 'Only the gym owner or a platform admin may change this field.' }))
      .toBe('Only the gym owner or a platform admin may change this field.');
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
