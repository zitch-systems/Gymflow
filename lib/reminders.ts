// What reminder_logs and the Reminders page say about renewal reminders.

/** The memberships whose end date is worth a reminder, for .or(). One with a
 *  freeze request still runs out unless the gym agrees to it. One with a freeze
 *  already booked doesn't: its end date moves on by the days it is frozen. */
export const REMINDABLE = 'status.eq.pause_requested,and(status.eq.active,pause_start.is.null)';

export const REMINDER_PREVIEW = 'Your membership ends soon. Renew to keep training.';

/** What reminder_logs.channel stores: the app always, then what else was sent. */
export function reminderChannels(outcomes: { email: boolean; whatsapp: boolean }[]): string {
  const parts = ['in_app'];
  if (outcomes.some((o) => o.email)) parts.push('email');
  if (outcomes.some((o) => o.whatsapp)) parts.push('whatsapp');
  return parts.join('+');
}

const CHANNEL_NAMES: Record<string, string> = { in_app: 'app', email: 'email', whatsapp: 'WhatsApp' };

/** "App, email and WhatsApp" for the "in_app+email+whatsapp" stored above. */
export function reminderChannelNames(stored: string | null): string {
  const names = (stored || 'in_app').split('+').map((code) => CHANNEL_NAMES[code] ?? code);
  const text = names.length > 1 ? `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}` : names[0];
  return text.charAt(0).toUpperCase() + text.slice(1);
}

/** How many of the reminded members paid after they were reminded. */
export function paidAfterReminder(
  reminders: { user_id: string | null; created_at: string | null }[],
  payments: { member_id: string | null; created_at: string | null }[],
): number {
  const remindedAt = new Map<string, number>();
  for (const r of reminders) {
    if (!r.user_id || !r.created_at) continue;
    remindedAt.set(r.user_id, Math.min(Date.parse(r.created_at), remindedAt.get(r.user_id) ?? Infinity));
  }
  return new Set(payments
    .filter((p) => p.member_id && p.created_at && Date.parse(p.created_at) > (remindedAt.get(p.member_id) ?? Infinity))
    .map((p) => p.member_id)).size;
}
