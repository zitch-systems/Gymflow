// Shared server-side password validator. The first four rules must match the
// checklist shown on the reset-password and signup pages.

// Auth hashes with bcrypt, which reads 72 bytes and refuses anything longer.
export const PASSWORD_MAX_BYTES = 72;
export const passwordTooLong = (password: string) => new TextEncoder().encode(password).length > PASSWORD_MAX_BYTES;

export function validatePassword(password: string): string | null {
  if (password.length < 8) return 'Password must be at least 8 characters.';
  if (!/[a-z]/.test(password) || !/[A-Z]/.test(password)) return 'Password must include an uppercase and lowercase letter.';
  if (!/\d/.test(password)) return 'Password must include a number.';
  if (/^[A-Za-z0-9]*$/.test(password)) return 'Password must include a symbol.';
  if (passwordTooLong(password)) return `Password must be ${PASSWORD_MAX_BYTES} characters or fewer.`;
  return null;
}
