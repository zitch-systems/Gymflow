import { watDateISO } from '@/lib/format';

export function dateOfBirthError(value: string, today = watDateISO()): string | null {
  if (!value) return null;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return 'Enter a valid date of birth.';
  const date = new Date(`${value}T12:00:00Z`);
  if (!Number.isFinite(date.getTime()) || date.toISOString().slice(0, 10) !== value || value < '1900-01-01') {
    return 'Enter a valid date of birth.';
  }
  return value > today ? 'Date of birth cannot be in the future.' : null;
}

// The values profiles_gender_check accepts. Anything else would reach Postgres
// and come back as a constraint error, so it is turned into a sentence here.
export const GENDERS = ['male', 'female', 'other', 'prefer_not_to_say'] as const;
export type Gender = (typeof GENDERS)[number];

// Accepts the stored value in any case, with spaces or hyphens for the
// underscores ("Prefer not to say"), so an older app build that still sends
// typed text keeps working.
export function parseGender(raw: unknown): { ok: true; value: Gender | null } | { ok: false; error: string } {
  const text = String(raw ?? '').trim().toLowerCase().replace(/[\s-]+/g, '_');
  if (!text) return { ok: true, value: null };
  if ((GENDERS as readonly string[]).includes(text)) return { ok: true, value: text as Gender };
  return { ok: false, error: 'Choose male, female, other or prefer not to say for gender, or leave it blank.' };
}

// An emergency contact may be abroad or a landline, so only the shape is
// checked: 7–15 digits, with the usual separators.
export function emergencyPhoneError(value: string | null): string | null {
  if (!value) return null;
  const digits = value.replace(/\D/g, '').length;
  if (digits < 7 || digits > 15 || /[^\d\s()+-]/.test(value)) return 'Enter a valid emergency contact number, or leave it blank.';
  return null;
}
