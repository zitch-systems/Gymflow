import 'server-only';
import type { SupabaseClient } from '@supabase/supabase-js';
import type { Database } from '@/lib/database.types';
import { saveExtra } from '@/lib/load';
import { withScreenFlags } from '@/lib/whatsapp/flow-json';

// Thin wrapper over the WhatsApp Cloud API send endpoint.
//
// Everything the product sends a member — a menu, a Flow, a renewal reminder,
// a payment link — leaves through `send()` here, so logging, the missing-token
// fail-open and error shaping live in exactly one place.
//
// FAIL-OPEN. Without WHATSAPP_ACCESS_TOKEN every send returns
// { ok: false, skipped: true } instead of throwing. That matches how email and
// SMS already behave in this codebase: a missing integration key must not turn
// a member's action into a 500.

export type WhatsAppSendResult =
  | { ok: true; messageId: string | null }
  | {
      ok: false;
      /** Meta's text or a setting's name. For logs and operators, not for people. */
      error: string;
      /** Never attempted: WhatsApp isn't set up. */
      skipped?: boolean;
      /** No answer came back, so the message may or may not have been sent. */
      unconfirmed?: boolean;
    };

type Admin = SupabaseClient<Database>;

const GRAPH_VERSION = process.env.WHATSAPP_GRAPH_VERSION || 'v27.0';

/** The number every gym's members message. One WABA fronts the whole platform. */
export function defaultPhoneNumberId(): string | null {
  return process.env.WHATSAPP_PHONE_NUMBER_ID || process.env.META_PHONE_NUMBER_ID || null;
}

export function whatsappConfigured(): boolean {
  return Boolean(process.env.WHATSAPP_ACCESS_TOKEN && defaultPhoneNumberId());
}

/** Statuses where Meta did not take the message and a second try is safe. */
const RETRYABLE_STATUS = new Set([429, 500, 502, 503, 504]);
const RETRY_DELAY_MS = 700;

async function send(params: {
  phoneNumberId: string | null | undefined;
  to: string;
  message: Record<string, unknown>;
}): Promise<WhatsAppSendResult> {
  const token = process.env.WHATSAPP_ACCESS_TOKEN;
  if (!token) return { ok: false, skipped: true, error: 'WHATSAPP_ACCESS_TOKEN is not set' };
  const phoneNumberId = params.phoneNumberId || defaultPhoneNumberId();
  if (!phoneNumberId) return { ok: false, skipped: true, error: 'WhatsApp phone number ID is missing' };

  const url = `https://graph.facebook.com/${GRAPH_VERSION}/${phoneNumberId}/messages`;
  const body = JSON.stringify({ messaging_product: 'whatsapp', recipient_type: 'individual', to: params.to, ...params.message });

  // One retry, and only when Meta ANSWERED with a status that says the message
  // was not accepted and trying again is the right thing (rate limit, or a
  // fault on their side). A member who tapped "Renew" and got silence because
  // Graph had a bad second is the most common way this channel looks broken.
  //
  // A timeout or dropped connection is deliberately NOT retried: the request
  // may have been accepted before the connection died, and a second attempt
  // would send the member the same message twice.
  let res: Response | null = null;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      res = await fetch(url, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body,
        cache: 'no-store',
        signal: AbortSignal.timeout?.(10_000),
      });
    } catch (e) {
      // Network failure or timeout. Surfaced as a normal error so the caller logs
      // it rather than the whole webhook rejecting and Meta retrying the batch.
      return { ok: false, unconfirmed: true, error: `WhatsApp request failed: ${(e as Error).message}` };
    }
    if (attempt === 0 && RETRYABLE_STATUS.has(res.status)) {
      await res.text().catch(() => '');
      await new Promise((r) => setTimeout(r, RETRY_DELAY_MS));
      continue;
    }
    break;
  }
  if (!res) return { ok: false, error: 'WhatsApp request failed' };

  if (!res.ok) {
    const text = await res.text().catch(() => '');
    return { ok: false, error: `Meta ${res.status}: ${text.slice(0, 500)}` };
  }
  const json = (await res.json().catch(() => ({}))) as { messages?: { id?: string }[] };
  return { ok: true, messageId: json.messages?.[0]?.id ?? null };
}

// WhatsApp hard-caps a text body at 4096 characters and silently rejects the
// whole message above it, so truncate rather than lose the send.
const BODY_MAX = 4096;

export async function sendWhatsAppText(params: {
  phoneNumberId?: string | null;
  to: string;
  body: string;
  previewUrl?: boolean;
}): Promise<WhatsAppSendResult> {
  return send({
    phoneNumberId: params.phoneNumberId,
    to: params.to,
    message: {
      type: 'text',
      // Link previews on by default: most of what we send with a URL is a
      // payment or app link, and a preview makes it obviously ours.
      text: { preview_url: params.previewUrl ?? true, body: params.body.slice(0, BODY_MAX) },
    },
  });
}

export type ReplyButton = { id: string; title: string };

/**
 * Up to three quick-reply buttons. Titles are capped at 20 characters by Meta
 * and a longer one rejects the message, so they are truncated here rather than
 * trusted to every call site.
 */
export async function sendWhatsAppButtons(params: {
  phoneNumberId?: string | null;
  to: string;
  body: string;
  buttons: ReplyButton[];
  header?: string;
  /** A media id from uploadWhatsAppMedia, shown as an image above the body. Wins over `header`. */
  headerImageId?: string;
  footer?: string;
}): Promise<WhatsAppSendResult> {
  const header = params.headerImageId
    ? { header: { type: 'image', image: { id: params.headerImageId } } }
    : params.header ? { header: { type: 'text', text: params.header.slice(0, 60) } } : {};
  return send({
    phoneNumberId: params.phoneNumberId,
    to: params.to,
    message: {
      type: 'interactive',
      interactive: {
        type: 'button',
        ...header,
        body: { text: params.body.slice(0, 1024) },
        ...(params.footer ? { footer: { text: params.footer.slice(0, 60) } } : {}),
        action: {
          buttons: params.buttons.slice(0, 3).map((b) => ({
            type: 'reply',
            reply: { id: b.id.slice(0, 256), title: b.title.slice(0, 20) },
          })),
        },
      },
    },
  });
}

export type WhatsAppUploadResult =
  | { ok: true; id: string }
  | { ok: false; error: string; skipped?: boolean };

/**
 * Upload a file to Meta and get back a media id to send it by.
 *
 * Uploading, rather than sending a link, means the file never has to sit at a
 * public URL: a receipt carries a member's name and payment, and Meta would
 * otherwise fetch it from anywhere it was told to. Meta keeps uploaded media
 * for 30 days, which is longer than any send that uses it.
 *
 * Same fail-open as send(): no token is a skipped result, not a throw.
 */
export async function uploadWhatsAppMedia(params: {
  phoneNumberId?: string | null;
  bytes: Uint8Array;
  mimeType: 'image/png' | 'image/jpeg';
  filename: string;
}): Promise<WhatsAppUploadResult> {
  const token = process.env.WHATSAPP_ACCESS_TOKEN;
  if (!token) return { ok: false, skipped: true, error: 'WHATSAPP_ACCESS_TOKEN is not set' };
  const phoneNumberId = params.phoneNumberId || defaultPhoneNumberId();
  if (!phoneNumberId) return { ok: false, skipped: true, error: 'WhatsApp phone number ID is missing' };

  const form = new FormData();
  form.append('messaging_product', 'whatsapp');
  form.append('type', params.mimeType);
  form.append('file', new Blob([params.bytes as BlobPart], { type: params.mimeType }), params.filename);
  try {
    const res = await fetch(`https://graph.facebook.com/${GRAPH_VERSION}/${phoneNumberId}/media`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
      body: form,
      cache: 'no-store',
      signal: AbortSignal.timeout?.(10_000),
    });
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      return { ok: false, error: `Meta ${res.status}: ${text.slice(0, 500)}` };
    }
    const json = (await res.json().catch(() => ({}))) as { id?: string };
    return json.id ? { ok: true, id: json.id } : { ok: false, error: 'Meta returned no media id' };
  } catch (e) {
    return { ok: false, error: `WhatsApp upload failed: ${(e as Error).message}` };
  }
}

export type ListRow = { id: string; title: string; description?: string };
export type ListSection = { title: string; rows: ListRow[] };

/** A tappable list — used for the main menu and the membership-package picker. */
export async function sendWhatsAppList(params: {
  phoneNumberId?: string | null;
  to: string;
  body: string;
  buttonLabel: string;
  rows: ListRow[];
  header?: string;
  footer?: string;
  sectionTitle?: string;
  /** Grouped rows. When given, `rows` and `sectionTitle` are ignored. */
  sections?: ListSection[];
}): Promise<WhatsAppSendResult> {
  // Meta allows 10 rows in the whole list, across every section, and rejects
  // the message above that — so the cap is applied across sections, in order.
  let budget = 10;
  const groups = (params.sections ?? [{ title: params.sectionTitle ?? 'Options', rows: params.rows }])
    .map((sec) => {
      const rows = sec.rows.slice(0, Math.max(0, budget));
      budget -= rows.length;
      return { title: sec.title, rows };
    })
    .filter((sec) => sec.rows.length > 0);
  return send({
    phoneNumberId: params.phoneNumberId,
    to: params.to,
    message: {
      type: 'interactive',
      interactive: {
        type: 'list',
        ...(params.header ? { header: { type: 'text', text: params.header.slice(0, 60) } } : {}),
        body: { text: params.body.slice(0, 1024) },
        ...(params.footer ? { footer: { text: params.footer.slice(0, 60) } } : {}),
        action: {
          button: params.buttonLabel.slice(0, 20),
          sections: groups.map((sec) => ({
            title: sec.title.slice(0, 24),
            rows: sec.rows.map((r) => ({
              id: r.id.slice(0, 200),
              title: r.title.slice(0, 24),
              ...(r.description ? { description: r.description.slice(0, 72) } : {}),
            })),
          })),
        },
      },
    },
  });
}

/**
 * Open a Meta Flow. `flowToken` is our own handle for the run — the Flow
 * endpoint receives it back on every screen exchange, which is how a submission
 * is tied to the WhatsApp number that started it.
 */
export async function sendWhatsAppFlow(params: {
  phoneNumberId?: string | null;
  to: string;
  flowId: string;
  flowToken: string;
  ctaLabel: string;
  body: string;
  header?: string;
  footer?: string;
  screen: string;
  data?: Record<string, unknown>;
}): Promise<WhatsAppSendResult> {
  return send({
    phoneNumberId: params.phoneNumberId,
    to: params.to,
    message: {
      type: 'interactive',
      interactive: {
        type: 'flow',
        ...(params.header ? { header: { type: 'text', text: params.header.slice(0, 60) } } : {}),
        body: { text: params.body.slice(0, 1024) },
        ...(params.footer ? { footer: { text: params.footer.slice(0, 60) } } : {}),
        action: {
          name: 'flow',
          parameters: {
            flow_message_version: '3',
            flow_token: params.flowToken,
            flow_id: params.flowId,
            flow_cta: params.ctaLabel.slice(0, 20),
            // 'navigate' hands the client an entry screen and its initial data;
            // every subsequent screen comes from our data-exchange endpoint.
            flow_action: 'navigate',
            flow_action_payload: { screen: params.screen, ...(params.data ? { data: withScreenFlags(params.data) } : {}) },
          },
        },
      },
    },
  });
}

export type TemplateComponent = {
  type: 'header' | 'body' | 'button';
  sub_type?: string;
  index?: string;
  parameters: Array<Record<string, unknown>>;
};

/**
 * Approved template — the only thing that may be sent outside Meta's 24-hour
 * customer-service window, which is where every renewal reminder lands.
 */
export async function sendWhatsAppTemplate(params: {
  phoneNumberId?: string | null;
  to: string;
  name: string;
  language?: string;
  components?: TemplateComponent[];
}): Promise<WhatsAppSendResult> {
  return send({
    phoneNumberId: params.phoneNumberId,
    to: params.to,
    message: {
      type: 'template',
      template: {
        name: params.name,
        language: { code: params.language ?? 'en' },
        ...(params.components?.length ? { components: params.components } : {}),
      },
    },
  });
}

/**
 * Mark an inbound message read, so the member sees the blue ticks.
 *
 * With `typing`, WhatsApp also shows "typing…" in the chat until our reply
 * lands (or 25 seconds pass). A payment link or an assistant answer can take a
 * few seconds, and without it the member is looking at a chat that appears to
 * have ignored them.
 */
export async function markRead(params: { phoneNumberId?: string | null; messageId: string; typing?: boolean }): Promise<void> {
  const token = process.env.WHATSAPP_ACCESS_TOKEN;
  const phoneNumberId = params.phoneNumberId || defaultPhoneNumberId();
  if (!token || !phoneNumberId) return;
  try {
    await fetch(`https://graph.facebook.com/${GRAPH_VERSION}/${phoneNumberId}/messages`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        messaging_product: 'whatsapp', status: 'read', message_id: params.messageId,
        ...(params.typing ? { typing_indicator: { type: 'text' } } : {}),
      }),
      cache: 'no-store',
      signal: AbortSignal.timeout?.(5_000),
    });
  } catch {
    // Cosmetic. Never worth failing a reply over.
  }
}

// ── Logging ────────────────────────────────────────────────────────────────
// The gym's WhatsApp tab is only as useful as this log, so both directions are
// recorded — including failures, which are the ones an owner most needs to see.
// Logging never throws: an insert problem must not swallow a delivered message.

/** `duplicate` is true when this exact inbound message was already logged —
 *  i.e. Meta is redelivering a message we have seen before. See the call site
 *  in lib/whatsapp/router.ts for what that means for routing. */
export type InboundLogResult = { duplicate: boolean };

export async function logInbound(
  admin: Admin,
  params: { contactId: string; gymId: string | null; waMessageId: string | null; kind: string; body: string | null; payload?: unknown },
): Promise<InboundLogResult> {
  try {
    const { error } = await admin.from('whatsapp_messages').insert({
      contact_id: params.contactId,
      gym_id: params.gymId,
      wa_message_id: params.waMessageId,
      direction: 'inbound',
      kind: params.kind,
      body: params.body,
      payload: (params.payload ?? null) as never,
      status: 'received',
    });
    // 23505 on idx_whatsapp_messages_wa_id — the partial unique index over
    // (wa_message_id, direction) that exists precisely so a redelivery cannot
    // duplicate an inbound row. supabase-js does not throw on it, so it has to
    // be read off the result: discarding it silently is what made the guard
    // decorative. The index is partial, so a message with no id never collides
    // and is never reported as a duplicate.
    if (error) {
      if (error.code === '23505') return { duplicate: true };
      console.error('[whatsapp] inbound log failed:', error.message);
    }
  } catch (e) {
    console.error('[whatsapp] inbound log failed:', (e as Error).message);
  }
  return { duplicate: false };
}

/** Move this message's inbound row to the gym the message itself switched to.
 *  The row is logged before routing, under the gym the contact was on; a gym
 *  code or a door QR for another gym changes that mid-route, and the message
 *  that opened the new conversation belongs in the new gym's inbox — not in
 *  the previous gym's, where it would show one gym's member another's code. */
export async function retagInbound(
  admin: Admin,
  params: { contactId: string; waMessageId: string | null; gymId: string },
): Promise<void> {
  if (!params.waMessageId) return;
  try {
    const { error } = await admin.from('whatsapp_messages')
      .update({ gym_id: params.gymId })
      .eq('wa_message_id', params.waMessageId)
      .eq('direction', 'inbound')
      .eq('contact_id', params.contactId);
    if (error) console.error('[whatsapp] inbound retag failed:', error.message);
  } catch (e) {
    console.error('[whatsapp] inbound retag failed:', (e as Error).message);
  }
}

export async function logOutbound(
  admin: Admin,
  params: {
    contactId: string; gymId: string | null; kind: string; body: string | null;
    authoredBy?: string; result: WhatsAppSendResult; payload?: unknown;
  },
): Promise<void> {
  try {
    await saveExtra('an outbound WhatsApp message', admin.from('whatsapp_messages').insert({
      contact_id: params.contactId,
      gym_id: params.gymId,
      wa_message_id: params.result.ok ? params.result.messageId : null,
      direction: 'outbound',
      kind: params.kind,
      body: params.body,
      payload: (params.payload ?? null) as never,
      authored_by: params.authoredBy ?? 'menu',
      status: params.result.ok ? 'sent' : params.result.skipped ? 'skipped' : 'failed',
      error: params.result.ok ? null : params.result.error,
    }));
    if (params.result.ok) {
      await saveExtra('when we last wrote to a contact', admin
        .from('whatsapp_contacts')
        .update({ last_outbound_at: new Date().toISOString() })
        .eq('id', params.contactId));
    }
  } catch (e) {
    console.error('[whatsapp] outbound log failed:', (e as Error).message);
  }
}
