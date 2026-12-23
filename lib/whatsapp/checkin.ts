import 'server-only';
import { createHmac, timingSafeEqual } from 'crypto';
import type { SupabaseClient } from '@supabase/supabase-js';
import { numericCode } from '@/lib/crypto/secret-box';
import { isOfflineGym } from '@/lib/gym-status';
import { gymCanUse } from '@/lib/entitlements';
import { load, save } from '@/lib/load';
import { untilPhrase } from '@/lib/membership-entry';
import { isPausedStatus, membershipSnapshot } from '@/lib/whatsapp/membership';
import type { WhatsAppGym } from '@/lib/whatsapp/settings';
import type { Database } from '@/lib/database.types';

type Admin = SupabaseClient<Database>;

// Check-in and check-out from WhatsApp.
//
// SYNCED, NOT PARALLEL. This module deliberately owns no state of its own. It
// writes `check_ins` rows and `checkin_codes` rows — the exact same tables the
// member app and the front desk already use — so:
//
//   • a code generated in WhatsApp is redeemed at /admin/staff-checkin by the
//     same query that redeems a code generated in the app; reception cannot
//     tell them apart and does not need to;
//   • a WhatsApp check-in closes with a check-out in the app, and vice versa,
//     because both are the same open visit row;
//   • visit history, the "who is inside now" KPI, and average-session stats
//     count WhatsApp visits without any change to how they are computed.
//
// The app's own QR path (/checkin?via=qr) is not touched by any of this.
//
// The eligibility rules mirror lib/checkin-core.ts exactly: suspended members
// are refused, a membership has to be running today (one with a failed payment,
// or a freeze nobody has answered yet, still is), and a repeat check-in while
// already inside is a no-op rather than a duplicate row. Two doors into one
// building should not have two different locks.

const CODE_TTL_MS = 10 * 60 * 1000;

export type CheckinOutcome =
  | { ok: true; action: 'checked_in' | 'checked_out' | 'already_in'; daysRemaining: number | null }
  | { ok: false; error: string; paused?: true; until?: string | null };

export type CodeOutcome = { ok: true; code: string; expiresAt: string } | { ok: false; error: string; paused?: true; until?: string | null };

/** The member's open visit today, in gym-local (WAT) terms. */
async function openVisit(admin: Admin, gymId: string, memberId: string) {
  const { data } = await load(admin
    .from('check_ins')
    .select('id, checked_in_at')
    .eq('member_id', memberId).eq('gym_id', gymId)
    .eq('status', 'active').is('checked_out_at', null)
    .order('checked_in_at', { ascending: false })
    .limit(1).maybeSingle());
  return data as { id: string; checked_in_at: string | null } | null;
}

/**
 * Shared gate for every entry path here.
 *
 * `allowWhenInside` exists because a member who is already inside must always
 * be able to check OUT, even if their subscription lapsed while they were
 * training. Trapping someone in the building over a billing state would be
 * absurd.
 */
async function eligibility(
  admin: Admin,
  gym: WhatsAppGym,
  memberId: string,
  opts: { allowWhenInside?: boolean } = {},
): Promise<{ ok: true; daysRemaining: number | null } | { ok: false; error: string; paused?: true; until?: string | null }> {
  if (isOfflineGym(gym)) {
    return { ok: false, error: `${gym.name} is not open on GymFlow right now. Please see the front desk.` };
  }

  const { data: link } = await load(admin
    .from('gym_member_links').select('is_active')
    .eq('gym_id', gym.id).or(`member_id.eq.${memberId},user_id.eq.${memberId}`)
    .maybeSingle());
  if (!link || (link as { is_active: boolean | null }).is_active !== true) {
    return { ok: false, error: 'Your membership is suspended. Please see the front desk.' };
  }

  if (opts.allowWhenInside && (await openVisit(admin, gym.id, memberId))) {
    return { ok: true, daysRemaining: null };
  }

  // Past the open-visit escape, this is unambiguously an ENTRY attempt, so the
  // qr_checkin entitlement applies — exactly as it does on the mobile endpoint
  // (app/api/app/checkin/route.ts gates 'in' and 'code' but never 'out').
  // Checking out, and asking for a code in order to check out, stay ungated:
  // a plan change mid-session must not trap a member inside the building.
  //
  // Without this, a Starter gym's members could still open the door over
  // WhatsApp while the same gym's app members were correctly refused.
  // gymCanUse, so grandfathered gyms keep the feature — WhatsAppGym now
  // carries legacy_full_access precisely so this reads the real flag.
  // subscription_plan is optional on WhatsAppGym but required-nullable on
  // gymCanUse; normalise here rather than loosening the shared signature.
  if (!gymCanUse({ subscription_plan: gym.subscription_plan ?? null, legacy_full_access: gym.legacy_full_access }, 'qr_checkin')) {
    return { ok: false, error: `${gym.name} isn’t set up for WhatsApp check-in. Please see the front desk.` };
  }

  const snap = await membershipSnapshot(admin, memberId, gym.id);
  // A membership on hold is not a lapsed one: its days are still owed, so
  // "Renew" would send the member to pay for time they already have. Flag it
  // so the chat can answer the way Check in and My membership already do.
  if (!snap.active && isPausedStatus(snap.status)) {
    return {
      ok: false,
      paused: true,
      until: snap.freeze?.until ?? null,
      error: onHold(gym, snap.freeze?.until),
    };
  }
  if (!snap.active) {
    return { ok: false, error: 'Your membership isn’t active, so I can’t check you in. Renew and walk straight in.' };
  }
  return { ok: true, daysRemaining: snap.daysRemaining };
}

/** What a member whose membership is frozen is told, wherever they ask. */
export const onHold = (gym: WhatsAppGym, until: string | null | undefined): string =>
  `Your *${gym.name}* membership is on hold${untilPhrase(until)}, so check-in is off for now. Your remaining days are safe.\n\nTalk to the front desk if you’re ready to come back ${until ? 'sooner' : 'now'}.`;

/**
 * Toggle: check in, or check out if already inside.
 *
 * One entry point rather than two because that is how the member thinks about
 * it — they scanned the door, and what should happen depends on whether they
 * are arriving or leaving, not on which command they remembered.
 */
export async function whatsappCheckToggle(
  admin: Admin,
  params: { gym: WhatsAppGym; memberId: string; method?: string },
): Promise<CheckinOutcome> {
  const open = await openVisit(admin, params.gym.id, params.memberId);

  if (open) {
    const { error } = await admin
      .from('check_ins')
      .update({ checked_out_at: new Date().toISOString(), status: 'completed' })
      .eq('id', open.id).is('checked_out_at', null);
    if (error) return { ok: false, error: 'Check-out didn’t go through. Please see the front desk.' };
    return { ok: true, action: 'checked_out', daysRemaining: null };
  }

  const gate = await eligibility(admin, params.gym, params.memberId);
  if (!gate.ok) return gate;

  const { error } = await admin.from('check_ins').insert({
    member_id: params.memberId,
    gym_id: params.gym.id,
    check_in_method: params.method ?? 'whatsapp',
    checked_in_at: new Date().toISOString(),
    status: 'active',
  });
  if (error) {
    if (error.code === '23505' && await openVisit(admin, params.gym.id, params.memberId)) {
      return { ok: true, action: 'already_in', daysRemaining: gate.daysRemaining };
    }
    return { ok: false, error: 'Check-in didn’t go through. Please see the front desk.' };
  }

  return { ok: true, action: 'checked_in', daysRemaining: gate.daysRemaining };
}

/**
 * A six-digit code to read out at reception.
 *
 * Identical in every respect to the one the member app produces — same table,
 * same TTL, same single-live-code rule, same partial unique index handling —
 * except that `source` records it came from WhatsApp. Reception's redeem screen
 * needs no change at all.
 */
export async function whatsappCheckinCode(
  admin: Admin,
  params: { gym: WhatsAppGym; memberId: string },
): Promise<CodeOutcome> {
  // allowWhenInside: a member already inside is asking for a code to check OUT.
  const gate = await eligibility(admin, params.gym, params.memberId, { allowWhenInside: true });
  if (!gate.ok) return gate;

  // Void any live code first, so reception can never hold two working codes for
  // the same person.
  await save(admin.from('checkin_codes')
    .update({ used_at: new Date().toISOString() })
    .eq('member_id', params.memberId).eq('gym_id', params.gym.id).is('used_at', null));

  const expiresAt = new Date(Date.now() + CODE_TTL_MS).toISOString();
  for (let attempt = 0; attempt < 5; attempt++) {
    const code = numericCode(6);
    const { error } = await admin.from('checkin_codes').insert({
      gym_id: params.gym.id, member_id: params.memberId, code, expires_at: expiresAt, source: 'whatsapp',
    });
    if (!error) return { ok: true, code, expiresAt };
    // 23505 is the partial unique index rejecting a clash with another member's
    // live code — just draw again.
    if (error.code !== '23505') return { ok: false, error: 'Couldn’t generate a code. Please try again.' };
  }
  return { ok: false, error: 'Couldn’t generate a code. Please try again.' };
}

// ── Door QR ────────────────────────────────────────────────────────────────
//
// The gym prints a QR that encodes a wa.me link with prefilled text. A member
// points their phone camera at it, WhatsApp opens with the message ready, they
// send it, and they are in. No app, no login, no typing.
//
// The token is an HMAC over the gym id. That stops someone checking into an
// arbitrary gym by typing a guessed command, but it is a STATIC secret printed
// on a wall, so it does not stop a member sending the same text again from
// home. That is the same trust model the app's door QR already has — the URL
// behind it is equally re-visitable — and it is why the printed sign is a
// convenience for members rather than an access-control mechanism. Gyms that
// want entry actually enforced use the front-desk code path, where a human is
// looking at the person, or the rotating mode below. A per-gym
// `qr_checkin_enabled` switch turns the QR path off for gyms that prefer that.
// Either way, only a contact verified through the Flow can use it (router.ts).

//
// ROTATING MODE. A gym that wants the WhatsApp QR to mean "standing at the
// door" turns on gym_whatsapp_settings.qr_rotating. The staff check-in screen
// then shows a live QR whose token is bound to a QR_WINDOW_SECONDS time bucket,
// and only that (current or previous bucket) is accepted: a photo of the screen
// stops working within minutes, and the static printed token is refused. Off by
// default so posters already on walls keep working.
//
// Rotating tokens are signed with a key DERIVED from the configured secret, so
// the encryption key is never used directly as the HMAC key for a value shown
// in public. The static token keeps its original derivation on purpose:
// changing it would silently void every poster already printed.

const QR_PREFIX = 'CHECKIN';
export const QR_WINDOW_SECONDS = 300;

function qrSecret(): string | null {
  return process.env.WHATSAPP_QR_SECRET || process.env.SECRETS_ENCRYPTION_KEY || null;
}

function rotatingKey(): Buffer | null {
  const secret = qrSecret();
  return secret ? createHmac('sha256', secret).update('gymflow/whatsapp-qr/rotating/v1').digest() : null;
}

function qrBucket(nowMs: number): number {
  return Math.floor(nowMs / 1000 / QR_WINDOW_SECONDS);
}

/** The static token printed on the poster. */
export function signGymQrToken(gymId: string): string | null {
  const secret = qrSecret();
  if (!secret) return null;
  return createHmac('sha256', secret).update(`whatsapp-checkin:${gymId}`).digest('base64url').slice(0, 22);
}

/** The live token for one time bucket. Prefixed so it can never equal a static one. */
export function signRotatingGymQrToken(gymId: string, nowMs: number = Date.now()): string | null {
  const key = rotatingKey();
  if (!key) return null;
  const mac = createHmac('sha256', key).update(`${gymId}:${qrBucket(nowMs)}`).digest('base64url').slice(0, 22);
  return `r${mac}`;
}

function safeEqual(expected: string | null, token: string): boolean {
  if (!expected) return false;
  const a = Buffer.from(expected);
  const b = Buffer.from(token);
  return a.length === b.length && timingSafeEqual(a, b);
}

/**
 * Accepts a live token from the current or the previous window (so a member who
 * scanned just before the screen ticked over is not refused), and the static
 * poster token only while the gym still allows it.
 */
export function verifyGymQrToken(
  gymId: string,
  token: string,
  opts: { allowStatic?: boolean; nowMs?: number } = {},
): boolean {
  const now = opts.nowMs ?? Date.now();
  if (safeEqual(signRotatingGymQrToken(gymId, now), token)) return true;
  if (safeEqual(signRotatingGymQrToken(gymId, now - QR_WINDOW_SECONDS * 1000), token)) return true;
  return (opts.allowStatic ?? true) && safeEqual(signGymQrToken(gymId), token);
}

/** The message body the door QR puts in the member's compose box. */
export function qrMessageBody(
  gym: Pick<WhatsAppGym, 'slug' | 'id'>,
  opts: { rotating?: boolean; nowMs?: number } = {},
): string | null {
  const token = opts.rotating ? signRotatingGymQrToken(gym.id, opts.nowMs) : signGymQrToken(gym.id);
  return token ? `${QR_PREFIX} ${gym.slug} ${token}` : null;
}

/** The full wa.me URL a door QR encodes. */
export function qrDeepLink(
  gym: Pick<WhatsAppGym, 'slug' | 'id'>,
  businessNumber: string,
  opts: { rotating?: boolean; nowMs?: number } = {},
): string | null {
  const body = qrMessageBody(gym, opts);
  if (!body) return null;
  return `https://wa.me/${businessNumber.replace(/\D/g, '')}?text=${encodeURIComponent(body)}`;
}

export type ParsedQr = { slug: string; token: string };

/** Recognise an inbound door-QR message. Case-insensitive; tolerates extra spaces. */
export function parseQrMessage(text: string): ParsedQr | null {
  const m = /^\s*CHECKIN\s+([a-z0-9-]{2,64})\s+([A-Za-z0-9_-]{10,64})\s*$/i.exec(text);
  return m ? { slug: m[1].toLowerCase(), token: m[2] } : null;
}
