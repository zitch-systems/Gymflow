import { createHash, randomBytes } from 'node:crypto';

// Staff invites (supabase/migrations/20261211180000_staff_invites.sql).
//
// The link carries a random token; the table stores only its sha256. The
// accept step (public.accept_staff_invite) hashes the token the same way, so
// these two functions and that SQL must agree: sha256 over the UTF-8 token,
// lowercase hex.

/** How long an invite link stays usable. The table allows at most 30 days. */
export const STAFF_INVITE_TTL_DAYS = 7;

/** 32 random bytes, base64url — 43 URL-safe characters. */
export function newInviteToken(): string {
  return randomBytes(32).toString('base64url');
}

export function hashInviteToken(token: string): string {
  return createHash('sha256').update(token, 'utf8').digest('hex');
}

/** Shape check before a token reaches a query or the RPC. */
export function isInviteTokenShape(token: string): boolean {
  return /^[A-Za-z0-9_-]{16,256}$/.test(token);
}

export function inviteExpiry(now = new Date()): string {
  return new Date(now.getTime() + STAFF_INVITE_TTL_DAYS * 86_400_000).toISOString();
}

export function staffInvitePath(token: string): string {
  return `/staff-invite/${token}`;
}

/** "t•••@example.com". The accept page is open to whoever holds the link,
 *  which is the invitee and whoever they forwarded it to; the full address
 *  adds nothing for the person it belongs to. */
export function maskEmail(email: string): string {
  const [local, domain] = email.split('@');
  if (!domain) return '•••';
  return `${local.slice(0, 1)}•••@${domain}`;
}

export type AcceptStatus =
  | 'accepted' | 'already_accepted' | 'not_found' | 'used' | 'revoked' | 'expired'
  | 'wrong_email' | 'unconfirmed_email' | 'already_owner';

/** What the accept page says for each outcome of accept_staff_invite. */
export function acceptStatusMessage(status: string): string {
  switch (status as AcceptStatus) {
    case 'accepted':
    case 'already_accepted':
      return 'You’re on the team.';
    case 'used':
      return 'This invite has already been used.';
    case 'revoked':
      return 'This invite was withdrawn by the gym. Ask them to send a new one.';
    case 'expired':
      return 'This invite has expired. Ask the gym to send a new one.';
    case 'wrong_email':
      return 'This invite was sent to a different email address. Sign in with that address to accept it.';
    case 'unconfirmed_email':
      return 'Confirm your email address first, then open this link again.';
    case 'already_owner':
      return 'You already own this gym.';
    case 'not_found':
    default:
      return 'This invite link isn’t valid. Check you copied the whole link.';
  }
}
