'use server';

import { revalidatePath } from 'next/cache';
import { actionError, UserError } from '@/lib/action-error';
import { friendlyDbError } from '@/lib/db-error';
import { requireStaff, ADMIN_ROLES } from '@/lib/auth/dal';
import { createClient } from '@/lib/supabase/server';
import { deliverRenewalReminder, inSlices, type NotifyGym } from '@/lib/notify';
import { load, saveExtra } from '@/lib/load';
import { watDateISO, daysUntilDate, endsInPhrase } from '@/lib/format';
import { chunksOf } from '@/lib/paged-query';
import { REMINDABLE, REMINDER_PREVIEW, reminderChannels } from '@/lib/reminders';

export type RemindResult = { ok: boolean; sent: number; error: string | null };

type Sb = Awaited<ReturnType<typeof createClient>>;
type Contact = { id: string; email: string | null; phone: string | null; full_name: string | null; notification_email: boolean | null };

// The full Gym row carries the notif_* toggles and plan tier, but they
// postdate the generated types — same cast pattern as the settings page.
function asNotifyGym(gym: { id: string; name?: string | null }): NotifyGym {
  const g = gym as NotifyGym & { subscription_plan?: string | null };
  // Spread, don't hand-list. requireStaff already loaded `gyms.*`, and the
  // previous five-field copy silently dropped slug, logo_url, brand_color and
  // email — so every staff-triggered reminder went out with GymFlow branding
  // and a Renew button pointing at the apex host instead of the gym's own
  // subdomain. Only the toggles need defaulting.
  return {
    ...g,
    id: gym.id,
    name: gym.name ?? null,
    subscription_plan: g.subscription_plan ?? null,
    notif_renewal_nudges: g.notif_renewal_nudges ?? true,
    notif_payment_receipts: g.notif_payment_receipts ?? true,
  };
}

const daysUntil = (endDate: string): number => daysUntilDate(endDate);

// One bulk run reminds at most this many members; the rest go on the next click.
const BULK_BATCH = 100;
// How many expiring subscriptions one run looks at (the PostgREST page cap).
const BULK_SCAN = 1000;

// Send one renewal reminder for a subscription. Dedup mirrors the cron:
// skip if a reminder for this subscription was created in the last 3 days.
// Staff INSERT on notifications is covered by the existing staff policy.
async function remind(supabase: Sb, gym: NotifyGym, sub: { id: string; member_id: string | null; end_date: string | null }): Promise<{ sent: boolean; outcome: { email: boolean; whatsapp: boolean } }> {
  const none = { email: false, whatsapp: false };
  if (!sub.member_id || !sub.end_date) return { sent: false, outcome: none };
  const cutoff = new Date(Date.now() - 3 * 86_400_000).toISOString();
  const { data: existing, error: dupError } = await supabase
    .from('notifications').select('id')
    .eq('user_id', sub.member_id).eq('type', 'warning')
    .filter('metadata->>subscription_id', 'eq', sub.id)
    .gte('created_at', cutoff).limit(1).maybeSingle();
  // An unreadable dedup check is not "never reminded" — same rule as the bulk
  // run, or a flaky read sends the member a second reminder.
  if (dupError) throw new UserError('Could not check whether this member was already reminded. Please try again.');
  if (existing) return { sent: false, outcome: none };

  // Before the in-app reminder is saved, which counts as "reminded" for three
  // days: failing after it would keep the email and WhatsApp from ever going out.
  // Staff can read their members' profiles under the existing RLS policy.
  const { data: contact } = await load(supabase.from('profiles')
    .select('email, phone, full_name, notification_email').eq('id', sub.member_id).maybeSingle());

  const days = daysUntil(sub.end_date);
  const { error } = await supabase.from('notifications').insert({
    gym_id: gym.id, user_id: sub.member_id, type: 'warning', channel: 'in_app',
    title: 'Membership expiring soon',
    body: `Your membership ends ${endsInPhrase(days)}. Renew to keep training.`,
    metadata: { kind: 'renewal_reminder', subscription_id: sub.id },
  });
  // Not "already reminded", which is what the button said.
  if (error) throw new UserError(friendlyDbError(error, 'We couldn’t send this reminder. Please try again.'));

  // In-app row written (the system of record) — now the external channels.
  const outcome = contact
    ? await deliverRenewalReminder(
        gym,
        // memberId routes the WhatsApp copy through the Cloud API thread, which
        // is where the member's opt-out and the gym's block are honoured.
        // Without it this went straight to the Termii fallback, past both.
        { email: contact.email, phone: contact.phone, fullName: contact.full_name, memberId: sub.member_id, wantsEmail: contact.notification_email },
        { days, endDate: sub.end_date },
      )
    : none;
  return { sent: true, outcome };
}

// Best-effort delivery log (feeds the "Recent reminders" panel). Tolerates a
// missing INSERT policy so reminding still works before the migration lands.
async function log(supabase: Sb, gymId: string, sent: number, recipients: number, channel: string) {
  if (sent === 0) return;
  await saveExtra('a line in the recent reminders', supabase.from('reminder_logs').insert({
    gym_id: gymId, action: 'Renewal reminder', channel,
    sent_count: sent, recipient_count: recipients,
    message_preview: REMINDER_PREVIEW,
  }));
}

// Remind a single member from the expiring list.
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export async function remindMember(subscriptionId: string): Promise<RemindResult> {
  if (!UUID_RE.test(String(subscriptionId ?? ''))) return { ok: false, sent: 0, error: 'Subscription not found.' };
  try {
    const { gym } = await requireStaff(ADMIN_ROLES);
    const supabase = await createClient();
    const { data: sub } = await load(supabase
      .from('member_subscriptions').select('id, member_id, end_date, auto_debit_enabled')
      .eq('id', subscriptionId).eq('gym_id', gym.id).maybeSingle());
    if (!sub) return { ok: false, sent: 0, error: 'Subscription not found.' };
    // "Renew to keep training" would have them pay by hand and be charged again.
    if (sub.auto_debit_enabled) return { ok: false, sent: 0, error: 'This membership renews automatically, so there’s nothing to remind them about.' };

    const notifyGym = asNotifyGym(gym);
    const { sent, outcome } = await remind(supabase, notifyGym, sub);
    await log(supabase, gym.id, sent ? 1 : 0, 1, reminderChannels([outcome]));
    revalidatePath('/admin/reminders');
    return { ok: true, sent: sent ? 1 : 0, error: null };
  } catch (e) {
    return { ok: false, sent: 0, error: actionError(e) };
  }
}

// Remind everyone whose active membership lapses within the next 7 days.
export async function remindAllDue(): Promise<RemindResult> {
  try {
    const { gym } = await requireStaff(ADMIN_ROLES);
    const supabase = await createClient();
    // WAT day boundaries — end_date is a WAT date-only column, so a UTC
    // "today" drops memberships expiring today once it is past 23:00 WAT.
    const today = watDateISO();
    const weekAhead = watDateISO(new Date(Date.now() + 7 * 86_400_000));
    const { data: subs, error: subsError } = await supabase
      .from('member_subscriptions').select('id, member_id, end_date')
      .eq('gym_id', gym.id).or(REMINDABLE).gte('end_date', today).lt('end_date', weekAhead)
      // Not the ones that renew automatically: see remindMember().
      .not('auto_debit_enabled', 'is', true)
      // Soonest first, and a stable order: an unordered LIMIT 100 could hand
      // back the same already-reminded 100 on every click and never reach the
      // rest of a large gym's expiring members.
      .order('end_date', { ascending: true }).order('id', { ascending: true })
      .limit(BULK_SCAN);
    if (subsError) throw new UserError('Could not load expiring memberships. Please try again.');

    // Batch instead of a dedup SELECT + INSERT per subscription (the old loop was
    // an N+1): one windowed dedup query keyed by (user_id, subscription_id) + one
    // bulk insert, mirroring app/api/cron/route.ts. Same 3-day dedup window,
    // notification payload and dedup semantics as remind().
    const cutoff = new Date(Date.now() - 3 * 86_400_000).toISOString();
    const due = (subs ?? []).filter((s) => s.member_id && s.end_date);
    let sent = 0;
    const outcomes: { email: boolean; whatsapp: boolean }[] = [];
    if (due.length) {
      // Dedup lookup in chunks: several hundred UUIDs in one .in() overflow the
      // request URL, and a failed lookup must not read as "nobody was reminded".
      const seen = new Set<string>();
      for (const ids of chunksOf([...new Set(due.map((s) => s.member_id as string))], 150)) {
        const { data: dupes, error: dupesError } = await supabase
          .from('notifications').select('user_id, metadata->>subscription_id')
          .eq('gym_id', gym.id).eq('type', 'warning').eq('metadata->>kind', 'renewal_reminder')
          .gte('created_at', cutoff).in('user_id', ids);
        if (dupesError) throw new UserError('Could not check which members were already reminded. Please try again.');
        for (const d of (dupes ?? []) as { user_id: string | null; subscription_id?: string | null }[]) seen.add(`${d.user_id}:${d.subscription_id}`);
      }
      const fresh = due.filter((s) => !seen.has(`${s.member_id}:${s.id}`)).slice(0, BULK_BATCH);
      const rows = fresh.map((s) => {
        const days = daysUntil(s.end_date as string);
        return {
          gym_id: gym.id, user_id: s.member_id, type: 'warning' as const, channel: 'in_app' as const,
          title: 'Membership expiring soon',
          body: `Your membership ends ${endsInPhrase(days)}. Renew to keep training.`,
          metadata: { kind: 'renewal_reminder', subscription_id: s.id },
        };
      });
      if (rows.length) {
        // One contact fetch for the whole batch, and before the reminders are
        // saved: see remind().
        const { data: contacts, error: contactsError } = await supabase.from('profiles')
          .select('id, email, phone, full_name, notification_email')
          .in('id', fresh.map((s) => s.member_id as string));
        if (contactsError) throw new UserError(friendlyDbError(contactsError, 'We couldn’t load your members’ contact details, so no reminders were sent. Please try again.'));
        const { error } = await supabase.from('notifications').insert(rows);
        if (error) throw new UserError(friendlyDbError(error, 'We couldn’t send these reminders. Please try again.'));
        sent = rows.length;
        // External fan-out, in bounded-parallel slices (awaited — serverless
        // won't keep fire-and-forget work alive after the response).
        const notifyGym = asNotifyGym(gym);
        const byId = new Map(((contacts ?? []) as Contact[]).map((c) => [c.id, c]));
        await inSlices(fresh, 10, async (s) => {
          const c = byId.get(s.member_id as string);
          if (!c) return;
          const outcome = await deliverRenewalReminder(
            notifyGym,
            { email: c.email, phone: c.phone, fullName: c.full_name, memberId: c.id, wantsEmail: c.notification_email },
            { days: daysUntil(s.end_date as string), endDate: s.end_date },
          );
          outcomes.push(outcome);
        });
      }
    }
    await log(supabase, gym.id, sent, (subs ?? []).length, reminderChannels(outcomes));
    revalidatePath('/admin/reminders');
    return { ok: true, sent, error: null };
  } catch (e) {
    return { ok: false, sent: 0, error: actionError(e) };
  }
}
