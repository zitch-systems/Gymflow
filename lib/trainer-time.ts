import 'server-only';
import type { SupabaseClient } from '@supabase/supabase-js';
import type { Database } from '@/lib/database.types';
import { firstName, fmtDate, watDateISO } from '@/lib/format';
import { load, loadExtra, saveExtra } from '@/lib/load';
import { redactOperationalText } from '@/lib/operational-core';
import { createAdminClient } from '@/lib/supabase/admin';
import { getContact, getContacts, getEmailGym, getGymStaffEmails } from '@/lib/email/recipients';
import { gymNameOf } from '@/lib/email/targets';
import { memberAppUrl, platformAppUrl, sendGymEmail, sendPlatformEmail } from '@/lib/email/send';
import { MEMBER_TEMPLATES, trainerMatched } from '@/lib/email/templates/member';
import { newPrivateClient, trainerNeeded } from '@/lib/email/templates/platform';

type Client = SupabaseClient<Database>;
type Row = { member_id: string; starts_on: string; ends_on: string; trainer_id: string | null; trainer_name: string | null; matched_until: string | null };

/** The private trainer a member has paid for: the days that are running now or come
 *  next. The payments decide (public.member_trainer_time), so renewing without a
 *  trainer doesn't take away one that is already paid for. */
export type TrainerTime = {
  memberId: string;
  from: string;
  until: string;
  /** Null until the gym chooses someone, and again when that coach leaves. */
  trainer: { id: string; name: string | null; until: string | null } | null;
};

const read = (r: Row): TrainerTime => ({
  memberId: r.member_id, from: r.starts_on, until: r.ends_on,
  trainer: r.trainer_id ? { id: r.trainer_id, name: r.trainer_name, until: r.matched_until } : null,
});

const ofMember = (client: Client, gymId: string, memberId: string) =>
  client.rpc('member_trainer_time', { p_gym_id: gymId, p_member_id: memberId });

/** One member's trainer time, or null if they have none left. Throws if it can't tell. */
export async function trainerTime(client: Client, gymId: string, memberId: string): Promise<TrainerTime | null> {
  const { data } = await load(ofMember(client, gymId, memberId));
  return data?.[0] ? read(data[0]) : null;
}

/** The same, for a screen that is still right without it: "can't tell" shows nothing. */
export async function trainerTimeExtra(client: Client, gymId: string, memberId: string): Promise<TrainerTime | null> {
  const found = await loadExtra('a member’s trainer time', ofMember(client, gymId, memberId));
  return found?.data?.[0] ? read(found.data[0]) : null;
}

/** Members who paid for a trainer and have none: the first few, and how many in all. */
export async function waitingForTrainer(client: Client, gymId: string, first: number): Promise<{ rows: TrainerTime[]; total: number }> {
  const { data, count } = await load(client
    .rpc('member_trainer_time', { p_gym_id: gymId }, { count: 'exact' }).is('trainer_id', null).limit(first));
  return { rows: (data ?? []).map(read), total: count ?? 0 };
}

/** What a member reads after "Private trainer": "Emeka Obi · until 22 Jan 2027". */
export function trainerLine(t: TrainerTime, today = watDateISO()): string {
  const who = t.trainer ? t.trainer.name ?? 'A trainer at your gym' : 'Your gym is choosing one';
  return `${who} · ${t.from > today ? `${fmtDate(t.from)} to ${fmtDate(t.until)}` : `until ${fmtDate(t.until)}`}`;
}

export type TrainerOption = { id: string; name: string };

/**
 * The coaches a gym can match members with, for staff who have already been checked.
 *
 * Read with the service role, and only the names leave here. The staff list also has
 * salaries and bank accounts, so the front desk can't read it: they were told the gym
 * had no instructors, and could never match anyone.
 */
export async function gymTrainers(gymId: string): Promise<TrainerOption[]> {
  const admin = createAdminClient();
  const { data: links } = await load(admin.from('gym_staff_links')
    .select('user_id').eq('gym_id', gymId).eq('role', 'instructor').eq('is_active', true));
  const coaches = await getContacts(admin, (links ?? []).map((l) => l.user_id));
  return coaches.map((c) => ({ id: c.id, name: c.fullName?.trim() || c.email || 'Instructor' }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

/** Tell a member who trains them, and that coach about their client. Never throws:
 *  the match is saved, and a missing email doesn't undo it. */
export async function announceTrainer(gymId: string, memberId: string, trainerId: string, from: string, until: string): Promise<void> {
  try {
    const admin = createAdminClient();
    const [gym, member, coach] = await Promise.all([getEmailGym(admin, gymId), getContact(admin, memberId), getContact(admin, trainerId)]);
    if (!gym) return;
    const gymName = gymNameOf(gym);
    const trainerName = coach?.fullName?.trim() || 'One of our trainers';
    const days = { startDate: fmtDate(from), endDate: fmtDate(until) };
    await saveExtra('the notice about a private trainer', admin.from('notifications').insert({
      gym_id: gymId, user_id: memberId, type: 'info', channel: 'in_app',
      title: 'Your private trainer',
      body: `${trainerName} trains you ${from > watDateISO() ? `from ${days.startDate} to` : 'until'} ${days.endDate}.`,
    }));
    await Promise.all([
      member && sendGymEmail({
        gym, to: member, ...MEMBER_TEMPLATES.trainerMatched,
        ...trainerMatched({ gymName, firstName: firstName(member.fullName), trainerName, ...days, dashboardUrl: memberAppUrl(gym) }),
      }),
      coach?.email && sendPlatformEmail({
        to: coach.email, template: 'coach_new_client',
        ...newPrivateClient({
          gymName, coachName: coach.fullName, memberName: member?.fullName?.trim() || member?.email || 'A member', ...days,
          clientUrl: platformAppUrl(`/coach/clients/${memberId}`),
        }),
      }),
    ]);
  } catch (e) {
    console.error('[trainer] could not tell the member and their trainer:', redactOperationalText((e as Error).message, 300));
  }
}

/** A member just paid for a trainer. If nobody trains them yet, ask the gym to choose:
 *  the add-on is sold without naming a person, and nothing told the gym it was sold. */
export async function askForTrainer(gymId: string, memberId: string, reference: string): Promise<void> {
  if (!process.env.RESEND_API_KEY) return;
  try {
    const admin = createAdminClient();
    const time = await trainerTime(admin, gymId, memberId);
    if (!time || time.trainer) return;
    const [gym, member, staff] = await Promise.all([getEmailGym(admin, gymId), getContact(admin, memberId), getGymStaffEmails(admin, gymId)]);
    if (!gym || staff.length === 0) return;
    await sendPlatformEmail({
      to: staff, template: 'gym_trainer_needed', idempotencyKey: `trainer-needed:${reference}`,
      ...trainerNeeded({
        gymName: gymNameOf(gym), memberName: member?.fullName?.trim() || member?.email || 'A member',
        startDate: fmtDate(time.from), endDate: fmtDate(time.until), memberUrl: platformAppUrl(`/admin/members/${memberId}`),
      }),
    });
  } catch (e) {
    console.error('[trainer] could not ask the gym to choose a trainer:', redactOperationalText((e as Error).message, 300));
  }
}
