import 'server-only';
import type { SupabaseClient } from '@supabase/supabase-js';
import { endsInPhrase, fmtDate, fmtNaira } from '@/lib/format';
import { load, loadExtra } from '@/lib/load';
import { redactOperationalText } from '@/lib/operational-core';
import { logOutbound, sendWhatsAppButtons, sendWhatsAppTemplate, sendWhatsAppText, uploadWhatsAppMedia, type WhatsAppSendResult } from '@/lib/whatsapp/cloud-api';
import { renderReceiptPng } from '@/lib/whatsapp/receipt-image';
import { contactForProfile } from '@/lib/whatsapp/contacts';
import { gymById, loadGymWhatsAppSettings } from '@/lib/whatsapp/settings';
import { intentByReference, markIntentPaid } from '@/lib/whatsapp/payments';
import { TEMPLATES } from '@/lib/whatsapp/templates';
import type { Database } from '@/lib/database.types';
import { reportProviderProblem } from '@/lib/provider-problem';

type Admin = SupabaseClient<Database>;

// Outbound messages GymFlow initiates: payment confirmations and renewal
// reminders.
//
// THE 24-HOUR WINDOW is the thing that shapes this file. Meta only allows a
// free-text message within 24 hours of the member's last inbound message;
// outside it, only an approved template may be sent. So:
//
//   • A payment confirmation almost always lands inside the window — they were
//     just talking to us — and gets a normal message with buttons.
//   • A renewal reminder almost never does, and gets a template.
//
// Both check `last_inbound_at` and pick accordingly, rather than assuming.

const WINDOW_MS = 24 * 60 * 60 * 1000;

function insideWindow(lastInboundAt: string | null): boolean {
  return Boolean(lastInboundAt) && Date.now() - new Date(lastInboundAt!).getTime() < WINDOW_MS;
}

/** What a payment bought: the plan, and the first and last day it covers. */
type ReceiptFacts = { planName: string | null; startDate: string | null; endDate: string | null };

const dateOnly = (value: unknown): string | null =>
  typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value) ? value : null;

/**
 * What a payment bought, read back from the payment.
 *
 * The receipt used to quote the membership's own dates. Its start never moves
 * when a member renews, so every renewal's receipt claimed to cover the whole
 * membership: a ₦5,000 day pass added to a long one came with a receipt for
 * sixteen months. The days a payment paid for are saved with it.
 *
 * A payment without them only says where the membership now ends. Any detail
 * that is missing or can't be read is left out, and the member is still told
 * their payment arrived.
 */
async function receiptFacts(
  admin: Admin, p: { reference?: string | null; memberId: string; gymId: string },
): Promise<ReceiptFacts> {
  const paid = p.reference ? await loadExtra('what a payment bought, for a WhatsApp receipt', admin
    .from('payments').select('plan_id, metadata')
    .eq('paystack_reference', p.reference).eq('gym_id', p.gymId).maybeSingle()) : null;
  const payment = (paid?.data ?? null) as { plan_id: string | null; metadata: { coverage_start?: unknown; fulfilled_end_date?: unknown } | null } | null;
  let planId = payment?.plan_id ?? null;
  let startDate = dateOnly(payment?.metadata?.coverage_start);
  let endDate = dateOnly(payment?.metadata?.fulfilled_end_date);

  if (!startDate || !endDate) {
    const found = await loadExtra('the end date for a WhatsApp receipt', admin
      .from('member_subscriptions').select('end_date, plan_id')
      .eq('member_id', p.memberId).eq('gym_id', p.gymId)
      .order('end_date', { ascending: false })
      .limit(1).maybeSingle());
    const sub = (found?.data ?? null) as { end_date: string | null; plan_id: string | null } | null;
    startDate = null;
    endDate = sub?.end_date ?? null;
    planId ??= sub?.plan_id ?? null;
  }

  const plan = planId ? await loadExtra('the plan name for a WhatsApp receipt', admin
    .from('membership_plans').select('name').eq('id', planId).maybeSingle()) : null;
  return { planName: (plan?.data as { name: string | null } | null | undefined)?.name ?? null, startDate, endDate };
}

/**
 * The in-window confirmation body, shared by both entry points below.
 *
 * A member reads this as the receipt for their subscription, so it carries what
 * they'd want from one: the plan, the amount, the period it covers and the
 * reference they'd quote if something looked wrong. Every detail is optional and
 * each is dropped whole when it's missing — a confirmation with fewer lines is
 * fine, one with a blank "Plan:" or an "Invalid Date" is not.
 *
 * Dates go through fmtDate like everywhere else members see one. They are plain
 * dates, so they parse as UTC midnight and format back to the same calendar day —
 * no WAT shift to undo here, unlike a timestamp.
 */
export function paymentConfirmationBody(
  params: { gymName: string; amount: string; reference?: string | null } & ReceiptFacts,
): string {
  const head = `✅ Payment received — *${params.amount}* to ${params.gymName}. Thank you!`;

  const details: string[] = [];
  if (params.planName) details.push(`Plan: ${params.planName}`);
  if (params.startDate && params.endDate) {
    details.push(params.startDate === params.endDate
      ? `Covers: ${fmtDate(params.startDate)}`
      : `Covers: ${fmtDate(params.startDate)} to ${fmtDate(params.endDate)}`);
  } else if (params.endDate) {
    // No start date to pair it with — say the one thing we do know, in the
    // sentence this message used before it carried details at all.
    details.push(`Your membership now runs to ${fmtDate(params.endDate)}.`);
  }
  if (params.reference) details.push(`Reference: ${params.reference}`);

  return details.length ? `${head}\n\n${details.join('\n')}` : head;
}

/**
 * Tell a member their payment went through, in the thread they started it in.
 *
 * Called by whichever side recorded the payment (lib/paystack-fulfill.ts), after
 * the subscription has been extended. Never throws: a missing confirmation
 * message is an annoyance, a retried charge is not.
 */
export async function confirmWhatsAppPayment(
  admin: Admin,
  params: { reference: string; amountKobo: number; memberId?: string | null; gymId?: string | null; channel?: string | null },
): Promise<void> {
  try {
    const intent = await intentByReference(admin, params.reference);

    // Paid somewhere else — the web dashboard or the Android app — but the
    // member still has a WhatsApp thread with us. This used to return here, so
    // renewing anywhere but WhatsApp confirmed nothing on the channel the
    // member actually watches. The intent path below stays exactly as it was;
    // this only adds the members it never covered.
    if (!intent) {
      if (!params.memberId || !params.gymId) return;
      return await confirmForMember(admin, {
        memberId: params.memberId, gymId: params.gymId, amountKobo: params.amountKobo,
        reference: params.reference, channel: params.channel,
      });
    }

    await markIntentPaid(admin, params.reference);

    const facts = await receiptFacts(admin, { reference: params.reference, memberId: intent.member_id, gymId: intent.gym_id });
    const endDate = facts.endDate;

    const { data } = await load(admin
      .from('whatsapp_contacts').select('id, wa_id, last_inbound_at, active_gym_id, blocked')
      .eq('id', intent.contact_id).maybeSingle());
    const contact = data as { id: string; wa_id: string; last_inbound_at: string | null; active_gym_id: string | null; blocked: boolean } | null;
    // The same two stops confirmForMember applies: a contact the gym blocked,
    // and a gym that has switched the channel off since the link was issued.
    // The payment itself is already recorded either way; only the message is
    // withheld.
    if (!contact || contact.blocked) return;

    const gym = await gymById(admin, intent.gym_id);
    const settings = gym ? await loadGymWhatsAppSettings(admin, gym) : null;
    if (settings && !settings.enabled) return;
    const gymName = gym?.name ?? 'your gym';
    const amount = fmtNaira(params.amountKobo / 100);

    if (insideWindow(contact.last_inbound_at)) {
      await sendInWindowConfirmation(admin, {
        contact, gymId: intent.gym_id, memberId: intent.member_id, gymName,
        gymPhone: settings?.supportPhone ?? null, amountKobo: params.amountKobo,
        body: paymentConfirmationBody({ gymName, amount, reference: params.reference, ...facts }),
        reference: params.reference, channel: params.channel ?? null, facts,
      });
      return;
    }

    const res = await sendWhatsAppTemplate({
      to: contact.wa_id,
      name: TEMPLATES.paymentReceipt.name,
      language: TEMPLATES.paymentReceipt.language,
      components: [{ type: 'body', parameters: [
        { type: 'text', text: gymName },
        { type: 'text', text: amount },
        { type: 'text', text: endDate ? fmtDate(endDate) : 'your current end date' },
      ] }],
    });
    await logOutbound(admin, {
      contactId: contact.id, gymId: intent.gym_id, kind: 'template',
      body: `${TEMPLATES.paymentReceipt.name}: ${amount}`, authoredBy: 'system', result: res,
    });
  } catch (e) {
    console.error('[whatsapp/notify] payment confirmation failed:', (e as Error).message);
  }
}

/**
 * Confirm a payment for a member whose checkout did not start on WhatsApp.
 *
 * Same message, resolved from the profile rather than from a payment intent.
 * Silent when the member has no WhatsApp contact — most of the platform's
 * members don't, and that isn't a failure.
 */
async function confirmForMember(
  admin: Admin,
  params: { memberId: string; gymId: string; amountKobo: number; reference?: string | null; channel?: string | null },
): Promise<void> {
  const { data: profile } = await load(admin
    .from('profiles').select('phone').eq('id', params.memberId).maybeSingle());
  const contact = await contactForProfile(admin, params.memberId, (profile as { phone: string | null } | null)?.phone ?? null);
  if (!contact || contact.blocked) return;

  const gym = await gymById(admin, params.gymId);
  if (!gym) return;
  const settings = await loadGymWhatsAppSettings(admin, gym);
  if (!settings.enabled) return;

  const facts = await receiptFacts(admin, params);
  const endDate = facts.endDate;
  const amount = fmtNaira(params.amountKobo / 100);

  if (insideWindow(contact.last_inbound_at)) {
    await sendInWindowConfirmation(admin, {
      contact, gymId: params.gymId, memberId: params.memberId, gymName: gym.name,
      gymPhone: settings.supportPhone, amountKobo: params.amountKobo,
      body: paymentConfirmationBody({ gymName: gym.name, amount, reference: params.reference, ...facts }),
      reference: params.reference ?? null, channel: params.channel ?? null, facts,
    });
    return;
  }

  const res = await sendWhatsAppTemplate({
    to: contact.wa_id,
    name: TEMPLATES.paymentReceipt.name,
    language: TEMPLATES.paymentReceipt.language,
    components: [{ type: 'body', parameters: [
      { type: 'text', text: gym.name },
      { type: 'text', text: amount },
      { type: 'text', text: endDate ? fmtDate(endDate) : 'your current end date' },
    ] }],
  });
  await logOutbound(admin, {
    contactId: contact.id, gymId: params.gymId, kind: 'template',
    body: `${TEMPLATES.paymentReceipt.name}: ${amount}`, authoredBy: 'system', result: res,
  });
}

// ── The receipt image ──────────────────────────────────────────────────────

const CONFIRM_BUTTONS = [
  { id: 'menu:checkin', title: 'Check in' },
  { id: 'menu:status', title: 'My membership' },
];

/** Drawing + uploading may take this long before the member just gets text. */
const RECEIPT_IMAGE_BUDGET_MS = 8_000;

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`timed out after ${ms}ms`)), ms);
    p.then((v) => { clearTimeout(t); resolve(v); }, (e) => { clearTimeout(t); reject(e); });
  });
}

/**
 * Draw the member's receipt and upload it to Meta. Null on ANY failure: the
 * image is a courtesy on top of the text confirmation, never a reason to send
 * nothing. The details on it are the same ones the text carries, plus the
 * member's name and the gym's town and brand colour, read here.
 */
async function receiptImageId(
  admin: Admin,
  p: {
    memberId: string; gymId: string; gymName: string; gymPhone: string | null;
    amountKobo: number; reference: string; channel: string | null; facts: ReceiptFacts;
  },
): Promise<string | null> {
  try {
    return await withTimeout((async () => {
      const [prof, gymRow] = await Promise.all([
        loadExtra('the member’s name for a receipt picture', admin.from('profiles').select('full_name').eq('id', p.memberId).maybeSingle()),
        loadExtra('the gym’s town and colour for a receipt picture', admin.from('gyms').select('city, brand_color').eq('id', p.gymId).maybeSingle()),
      ]);
      const g = (gymRow?.data ?? null) as { city: string | null; brand_color: string | null } | null;
      const png = await renderReceiptPng({
        gymName: p.gymName,
        gymPlace: g?.city ?? null,
        gymPhone: p.gymPhone,
        brandColor: g?.brand_color ?? null,
        memberName: (prof?.data as { full_name: string | null } | null | undefined)?.full_name ?? null,
        amountNaira: p.amountKobo / 100,
        planName: p.facts.planName,
        startDate: p.facts.startDate,
        endDate: p.facts.endDate,
        paidAt: new Date(),
        channel: p.channel,
        reference: p.reference,
      });
      const up = await uploadWhatsAppMedia({
        bytes: png, mimeType: 'image/png', filename: `receipt-${p.reference.replace(/[^\w-]/g, '')}.png`,
      });
      if (!up.ok) {
        if (!up.skipped) console.error('[whatsapp/notify] receipt upload failed:', up.error);
        return null;
      }
      return up.id;
    })(), RECEIPT_IMAGE_BUDGET_MS);
  } catch (e) {
    console.error('[whatsapp/notify] receipt image failed:', (e as Error).message);
    return null;
  }
}

/**
 * The in-window payment confirmation, shared by both entry points: the receipt
 * image on top (when it could be made), the text confirmation as the body, and
 * the Check in / My membership buttons.
 *
 * If Meta REJECTS the message with the image (an answered 4xx/5xx, so nothing
 * was delivered), it is sent again as text alone. A timeout is not retried:
 * the first one may have landed, and a member must not get two receipts.
 */
async function sendInWindowConfirmation(
  admin: Admin,
  p: {
    contact: { id: string; wa_id: string };
    gymId: string; memberId: string; gymName: string; gymPhone: string | null;
    amountKobo: number; body: string; reference: string | null; channel: string | null;
    facts: ReceiptFacts;
  },
): Promise<void> {
  const imageId = p.reference
    ? await receiptImageId(admin, { ...p, reference: p.reference })
    : null;

  let res = await sendWhatsAppButtons({
    to: p.contact.wa_id, body: p.body, buttons: CONFIRM_BUTTONS,
    ...(imageId ? { headerImageId: imageId } : {}),
  });
  let withImage = Boolean(imageId);
  if (!res.ok && withImage && res.error.startsWith('Meta ')) {
    console.error('[whatsapp/notify] receipt with image rejected, sending text only:', res.error);
    res = await sendWhatsAppButtons({ to: p.contact.wa_id, body: p.body, buttons: CONFIRM_BUTTONS });
    withImage = false;
  }
  await logOutbound(admin, {
    contactId: p.contact.id, gymId: p.gymId, kind: 'buttons',
    body: p.body, authoredBy: 'system', result: res,
    payload: { receipt_image: withImage ? imageId : null },
  });
}

// ── The door ───────────────────────────────────────────────────────────────

export type DoorAction = 'checked_in' | 'checked_out';

/**
 * Tell a member they were checked in or out, when someone else did it for them.
 *
 * A member who checks themselves in over WhatsApp already sees the result in
 * the thread — the router replies to their own tap. This is for the other way
 * round: they read a 6-digit code out at reception, or the front desk checks
 * them in by hand, and until now the confirmation existed only on the staff
 * member's screen. The person whose membership it is got nothing.
 *
 * OPT-OUT. Skipped for a contact the gym has blocked. NOT skipped for one who
 * sent "stop" — that turns off reminders, and the reply to it says so in as
 * many words ("service replies still work"). This is a receipt for a thing that
 * just happened to their account at their request, which is the service half.
 *
 * Never throws. The member is already through the door; a failed message must
 * not turn the staffer's successful check-in into an error on their screen.
 */
export async function notifyDoorEvent(
  admin: Admin,
  params: {
    memberId: string;
    gymId: string;
    action: DoorAction;
    /** Shown on check-in when known. */
    daysLeft?: number | null;
    /** Shown on check-out when the visit's start is known. */
    sessionMinutes?: number | null;
  },
): Promise<{ sent: boolean; skipped: string | null }> {
  try {
    const { data: profile } = await load(admin
      .from('profiles').select('phone').eq('id', params.memberId).maybeSingle());
    const phone = (profile as { phone: string | null } | null)?.phone ?? null;

    const contact = await contactForProfile(admin, params.memberId, phone);
    if (!contact) return { sent: false, skipped: 'no whatsapp contact' };
    if (contact.blocked) return { sent: false, skipped: 'blocked' };

    const gym = await gymById(admin, params.gymId);
    if (!gym) return { sent: false, skipped: 'gym missing' };
    const settings = await loadGymWhatsAppSettings(admin, gym);
    if (!settings.enabled) return { sent: false, skipped: 'channel disabled' };

    const checkedIn = params.action === 'checked_in';
    // The gym's local clock. A member checking in at 00:20 in Lagos should not
    // be told a UTC time from the day before.
    const at = new Date().toLocaleTimeString('en-NG', {
      hour: 'numeric', minute: '2-digit', hour12: true, timeZone: 'Africa/Lagos',
    });

    const detail = checkedIn
      ? (typeof params.daysLeft === 'number'
        ? `${params.daysLeft} day${params.daysLeft === 1 ? '' : 's'} left on your membership.`
        : 'Your membership is active.')
      : (typeof params.sessionMinutes === 'number' && params.sessionMinutes > 0
        ? `You trained for ${formatSession(params.sessionMinutes)}.`
        : 'Thanks for training with us.');

    if (insideWindow(contact.last_inbound_at)) {
      const body = checkedIn
        ? `✅ Checked in at *${gym.name}* at ${at}.\n\n${detail}`
        : `✅ Checked out of *${gym.name}* at ${at}.\n\n${detail}`;
      const res = await sendWhatsAppButtons({
        to: contact.wa_id,
        body,
        buttons: checkedIn
          ? [{ id: 'menu:checkin', title: 'Check out' }, { id: 'menu:menu', title: 'Menu' }]
          : [{ id: 'menu:status', title: 'My membership' }, { id: 'menu:menu', title: 'Menu' }],
      });
      await logOutbound(admin, {
        contactId: contact.id, gymId: params.gymId, kind: 'buttons',
        body, authoredBy: 'system', result: res,
      });
      return { sent: res.ok, skipped: res.ok ? null : res.error };
    }

    const tpl = checkedIn ? TEMPLATES.checkedIn : TEMPLATES.checkedOut;
    const res = await sendWhatsAppTemplate({
      to: contact.wa_id,
      name: tpl.name,
      language: tpl.language,
      components: [{ type: 'body', parameters: [
        { type: 'text', text: gym.name },
        { type: 'text', text: at },
        { type: 'text', text: detail },
      ] }],
    });
    await logOutbound(admin, {
      contactId: contact.id, gymId: params.gymId, kind: 'template',
      body: `${tpl.name}: ${gym.name} ${at}`, authoredBy: 'system', result: res,
    });
    return { sent: res.ok, skipped: res.ok ? null : res.error };
  } catch (e) {
    console.error('[whatsapp/notify] door event not sent:', redactOperationalText((e as Error).message, 300));
    return { sent: false, skipped: (e as Error).message };
  }
}

function formatSession(minutes: number): string {
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  if (h === 0) return `${m} minute${m === 1 ? '' : 's'}`;
  return m === 0 ? `${h} hour${h === 1 ? '' : 's'}` : `${h}h ${m}m`;
}

export type ReminderOutcome = {
  sent: boolean;
  skipped: string | null;
  /** Nothing else may be sent in its place: they said "stop", we couldn't find out
   *  whether they did, or this may have reached them. */
  final?: true;
};

function reminderOutcome(res: WhatsAppSendResult): ReminderOutcome {
  if (res.ok) return { sent: true, skipped: null };
  return { sent: false, skipped: res.error, ...(res.unconfirmed ? { final: true as const } : {}) };
}

function reminderFailed(what: string, e: unknown): ReminderOutcome {
  const reason = redactOperationalText((e as Error).message, 300);
  console.error(`[whatsapp/notify] ${what} not sent:`, reason);
  return { sent: false, skipped: reason, final: true };
}

/**
 * A renewal reminder over WhatsApp.
 *
 * Skips a contact who opted out of reminders — a service reply is always
 * allowed, but this is a nudge, and "stop" has to mean stop.
 */
export async function sendRenewalReminder(
  admin: Admin,
  params: {
    memberId: string;
    memberPhone: string | null;
    memberFirstName: string | null;
    gymId: string;
    endDate: string;
    daysLeft: number;
  },
): Promise<ReminderOutcome> {
  try {
    const contact = await contactForProfile(admin, params.memberId, params.memberPhone);
    if (!contact) return { sent: false, skipped: 'no whatsapp contact' };
    if (!contact.opted_in) return { sent: false, skipped: 'opted out', final: true };
    if (contact.blocked) return { sent: false, skipped: 'blocked', final: true };

    const gym = await gymById(admin, params.gymId);
    if (!gym) return { sent: false, skipped: 'gym missing' };
    const settings = await loadGymWhatsAppSettings(admin, gym);
    if (!settings.enabled) return { sent: false, skipped: 'channel disabled' };

    const name = params.memberFirstName ?? 'there';
    // The cron hands us an ISO date; members read "12 Dec 2026", not "2026-12-12".
    const endDate = fmtDate(params.endDate) || params.endDate;

    if (insideWindow(contact.last_inbound_at)) {
      const res = await sendWhatsAppButtons({
        to: contact.wa_id,
        body: `Hi ${name} 👋\n\nYour *${gym.name}* membership ends ${endsInPhrase(params.daysLeft)} (${endDate}).\n\nRenew now to keep training without a break.`,
        buttons: [
          { id: 'menu:renew', title: 'Renew now' },
          { id: 'menu:status', title: 'My membership' },
        ],
      });
      await logOutbound(admin, {
        contactId: contact.id, gymId: params.gymId, kind: 'buttons',
        body: `Renewal reminder — ${params.daysLeft}d`, authoredBy: 'system', result: res,
      });
      return reminderOutcome(res);
    }

    const res = await sendWhatsAppTemplate({
      to: contact.wa_id,
      name: TEMPLATES.renewalReminder.name,
      language: TEMPLATES.renewalReminder.language,
      components: [{ type: 'body', parameters: [
        { type: 'text', text: name },
        { type: 'text', text: gym.name },
        { type: 'text', text: String(params.daysLeft) },
        { type: 'text', text: endDate },
      ] },
      // The approved template has two QUICK_REPLY buttons. Without a payload per
      // button, Meta echoes back only the button text, which the router never
      // matched, so "Renew now" on the reminder did nothing. These payloads are
      // the same action ids the in-window buttons above use.
      { type: 'button', sub_type: 'quick_reply', index: '0', parameters: [{ type: 'payload', payload: 'menu:renew' }] },
      { type: 'button', sub_type: 'quick_reply', index: '1', parameters: [{ type: 'payload', payload: 'menu:status' }] },
      ],
    });
    await logOutbound(admin, {
      contactId: contact.id, gymId: params.gymId, kind: 'template',
      body: `Renewal reminder — ${params.daysLeft}d`, authoredBy: 'system', result: res,
    });
    return reminderOutcome(res);
  } catch (e) {
    return reminderFailed('renewal reminder', e);
  }
}

/**
 * Tell a member their membership has ended, once, the day after it lapses.
 *
 * The template for this was approved on Meta long before anything sent it, so
 * a lapsed member heard nothing on the channel they renew from. Same stops as
 * the renewal reminder — it is a nudge, so "stop" silences it.
 */
export async function sendMembershipExpired(
  admin: Admin,
  params: {
    memberId: string;
    memberPhone: string | null;
    memberFirstName: string | null;
    gymId: string;
    endDate: string;
  },
): Promise<ReminderOutcome> {
  try {
    const contact = await contactForProfile(admin, params.memberId, params.memberPhone);
    if (!contact) return { sent: false, skipped: 'no whatsapp contact' };
    if (!contact.opted_in) return { sent: false, skipped: 'opted out' };
    if (contact.blocked) return { sent: false, skipped: 'blocked' };

    const gym = await gymById(admin, params.gymId);
    if (!gym) return { sent: false, skipped: 'gym missing' };
    const settings = await loadGymWhatsAppSettings(admin, gym);
    if (!settings.enabled) return { sent: false, skipped: 'channel disabled' };

    const name = params.memberFirstName ?? 'there';
    const endDate = fmtDate(params.endDate) || params.endDate;

    if (insideWindow(contact.last_inbound_at)) {
      const res = await sendWhatsAppButtons({
        to: contact.wa_id,
        body: `Hi ${name} 👋\n\nYour *${gym.name}* membership ended on ${endDate}.\n\nRenew any time to pick up where you left off.`,
        buttons: [
          { id: 'menu:renew', title: 'Renew now' },
          { id: 'menu:support', title: 'Contact gym' },
        ],
      });
      await logOutbound(admin, {
        contactId: contact.id, gymId: params.gymId, kind: 'buttons',
        body: 'Membership expired notice', authoredBy: 'system', result: res,
      });
      return reminderOutcome(res);
    }

    const res = await sendWhatsAppTemplate({
      to: contact.wa_id,
      name: TEMPLATES.membershipExpired.name,
      language: TEMPLATES.membershipExpired.language,
      components: [
        { type: 'body', parameters: [
          { type: 'text', text: name },
          { type: 'text', text: gym.name },
          { type: 'text', text: endDate },
        ] },
        // One QUICK_REPLY button on the approved template; the payload is what
        // makes the tap route like the in-window "Renew now".
        { type: 'button', sub_type: 'quick_reply', index: '0', parameters: [{ type: 'payload', payload: 'menu:renew' }] },
      ],
    });
    await logOutbound(admin, {
      contactId: contact.id, gymId: params.gymId, kind: 'template',
      body: 'Membership expired notice', authoredBy: 'system', result: res,
    });
    return reminderOutcome(res);
  } catch (e) {
    return reminderFailed('membership expired notice', e);
  }
}

/** A plain service message to a member, used by staff replies from the admin tab. */
export async function sendStaffReply(
  admin: Admin,
  params: { contactId: string; gymId: string; body: string },
): Promise<{ ok: boolean; error?: string }> {
  const { data, error } = await admin
    .from('whatsapp_contacts').select('id, wa_id, last_inbound_at').eq('id', params.contactId).maybeSingle();
  if (error) {
    console.error('[whatsapp/notify] contact for a staff reply could not be read:', error.message);
    return { ok: false, error: 'We couldn’t load this contact just now, so nothing was sent. Please try again.' };
  }
  const contact = data as { id: string; wa_id: string; last_inbound_at: string | null } | null;
  if (!contact) return { ok: false, error: 'That contact no longer exists.' };

  // Outside the window a free-text reply is silently dropped by Meta, so refuse
  // it here with an explanation rather than showing the staffer a sent message
  // the member will never receive.
  if (!insideWindow(contact.last_inbound_at)) {
    return {
      ok: false,
      error: 'WhatsApp only allows a free reply within 24 hours of the member’s last message. They’ll need to message first.',
    };
  }

  const res = await sendWhatsAppText({ to: contact.wa_id, body: params.body });
  await logOutbound(admin, {
    contactId: contact.id, gymId: params.gymId, kind: 'text', body: params.body, authoredBy: 'staff', result: res,
  });
  if (res.ok) return { ok: true };
  await reportProviderProblem('a staff WhatsApp reply was not sent', res.error, { gymId: params.gymId, source: 'staff-reply' });
  if (res.skipped) return { ok: false, error: 'WhatsApp replies aren’t available right now. Please contact GymFlow support.' };
  // Asking them to "try again" here could send the member the same thing twice.
  if (res.unconfirmed) return { ok: false, error: 'We couldn’t confirm that WhatsApp sent this. Ask the member before you send it again.' };
  return { ok: false, error: 'WhatsApp didn’t accept this message, so the member hasn’t received it. Please try again.' };
}
