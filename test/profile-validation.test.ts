import { describe, expect, it } from 'vitest';
import { dateOfBirthError, emergencyPhoneError, parseGender } from '@/lib/profile-validation';

describe('profile birth date validation', () => {
  it.each(['', '2000-02-29', '2026-10-17'])('accepts an optional valid date %s', (value) => {
    expect(dateOfBirthError(value, '2026-10-17')).toBeNull();
  });
  it.each(['2001-02-29', '2026-02-30', 'not-a-date', '2026-10-170', '1899-12-31'])('rejects impossible or malformed date %s', (value) => {
    expect(dateOfBirthError(value, '2026-10-17')).toBeTruthy();
  });
  it('rejects dates after today', () => {
    expect(dateOfBirthError('2026-10-18', '2026-10-17')).toContain('future');
  });
});

describe('profile gender parsing', () => {
  it.each([
    ['', null], ['  ', null], ['male', 'male'], ['Female', 'female'], ['OTHER', 'other'],
    ['Prefer not to say', 'prefer_not_to_say'], ['prefer-not-to-say', 'prefer_not_to_say'],
  ])('maps %j to the stored value %j', (raw, value) => {
    expect(parseGender(raw)).toEqual({ ok: true, value });
  });
  it.each(['Man', 'f', 'non-binary', 'x'.repeat(30)])('refuses %j, which the database would reject', (raw) => {
    expect(parseGender(raw)).toEqual({ ok: false, error: expect.stringMatching(/gender/) });
  });
});

describe('emergency phone shape', () => {
  it.each([null, '', '+44 20 7946 0958', '0803 123 4567', '(01) 234-5678'])('accepts %j', (value) => {
    expect(emergencyPhoneError(value)).toBeNull();
  });
  it.each(['call my mum', '12345', '1'.repeat(16), '0803#1234567'])('refuses %j', (value) => {
    expect(emergencyPhoneError(value)).toMatch(/emergency contact/);
  });
});
