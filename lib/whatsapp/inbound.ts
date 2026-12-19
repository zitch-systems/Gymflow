import { createHmac, timingSafeEqual } from 'crypto';

// Parsing what Meta posts to the webhook.
//
// Pure functions, no I/O, and deliberately free of a `server-only` import — the
// routing logic in router.ts is hard enough to reason about without the payload
// shape mixed into it, and this way every shape is unit-testable without a
// database, matching how the paystack event guards are split out.

export type InboundKind = 'text' | 'button' | 'list' | 'flow' | 'template_button' | 'other';

export type IncomingWhatsAppMessage = {
  from: string;
  phoneNumberId: string;
  messageId: string | null;
  kind: InboundKind;
  /** Human-readable text: what they typed, or the label of what they tapped. */
  text: string;
  /** Machine identifier for a tap: the button/list row id we set when sending. */
  actionId: string | null;
  /** Decoded Flow completion payload, for kind 'flow'. */
  flowResponse: Record<string, unknown> | null;
  /** Meta's message type for kind 'other' (image, audio, document, location…),
   *  so the reply can say something useful about what was actually sent. */
  mediaType?: string | null;
  contactName: string | null;
  timestamp: string | null;
};

export type DeliveryStatus = {
  messageId: string;
  status: string;
  recipientId: string | null;
  errorTitle: string | null;
};

/**
 * Verify Meta's X-Hub-Signature-256.
 *
 * Fails closed when the app secret is missing. Webhook authentication is a
 * security boundary: a deployment without META_APP_SECRET must reject every
 * POST rather than trusting an unsigned request. It is
 * documented as required in .env.example for that reason.
 */
export function verifyMetaSignature(raw: string | Buffer, header: string | null, appSecret: string | undefined): boolean {
  if (!appSecret) return false;
  if (!header || header.length !== 71 || !/^sha256=[a-f0-9]{64}$/i.test(header)) return false;
  const expected = createHmac('sha256', appSecret).update(raw).digest('hex');
  const a = Buffer.from(header.slice('sha256='.length), 'hex');
  const b = Buffer.from(expected, 'hex');
  return a.length === b.length && timingSafeEqual(a, b);
}

type Json = Record<string, unknown>;

export function extractMessages(payload: Json): IncomingWhatsAppMessage[] {
  const out: IncomingWhatsAppMessage[] = [];

  for (const entry of arr(payload.entry)) {
    for (const change of arr((entry as Json).changes)) {
      const value = ((change as Json).value as Json | undefined) ?? {};
      const phoneNumberId = str((value.metadata as Json | undefined)?.phone_number_id);
      if (!phoneNumberId) continue;

      // Meta sends the sender's WhatsApp profile name alongside the message
      // rather than inside it.
      const names = new Map<string, string>();
      for (const c of arr(value.contacts)) {
        const waId = str((c as Json).wa_id);
        const name = str(((c as Json).profile as Json | undefined)?.name);
        if (waId && name) names.set(waId, name);
      }

      for (const raw of arr(value.messages)) {
        const msg = raw as Json;
        const from = str(msg.from);
        if (!from) continue;
        const parsed = parseMessage(msg);
        if (!parsed) continue;
        out.push({
          from,
          phoneNumberId,
          messageId: str(msg.id),
          contactName: names.get(from) ?? null,
          timestamp: str(msg.timestamp),
          ...parsed,
        });
      }
    }
  }
  return out;
}

function parseMessage(msg: Json): Pick<IncomingWhatsAppMessage, 'kind' | 'text' | 'actionId' | 'flowResponse' | 'mediaType'> | null {
  const type = str(msg.type);

  if (type === 'text') {
    const body = str((msg.text as Json | undefined)?.body);
    return body ? { kind: 'text', text: body, actionId: null, flowResponse: null } : null;
  }

  if (type === 'interactive') {
    const interactive = (msg.interactive as Json | undefined) ?? {};
    const itype = str(interactive.type);

    if (itype === 'button_reply') {
      const reply = (interactive.button_reply as Json | undefined) ?? {};
      const id = str(reply.id);
      return id ? { kind: 'button', text: str(reply.title) ?? id, actionId: id, flowResponse: null } : null;
    }

    if (itype === 'list_reply') {
      const reply = (interactive.list_reply as Json | undefined) ?? {};
      const id = str(reply.id);
      return id ? { kind: 'list', text: str(reply.title) ?? id, actionId: id, flowResponse: null } : null;
    }

    // A completed Flow arrives as nfm_reply with the terminal screen's payload
    // JSON-encoded in a string field.
    if (itype === 'nfm_reply') {
      const reply = (interactive.nfm_reply as Json | undefined) ?? {};
      const rawJson = str(reply.response_json);
      let decoded: Record<string, unknown> | null = null;
      if (rawJson) {
        try {
          const parsed = JSON.parse(rawJson) as unknown;
          if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) decoded = parsed as Record<string, unknown>;
        } catch {
          // A Flow reply we cannot parse is still a signal that the member
          // finished; treat it as a bare completion rather than dropping it.
          decoded = null;
        }
      }
      return { kind: 'flow', text: str(reply.body) ?? 'Form submitted', actionId: null, flowResponse: decoded };
    }

    return null;
  }

  // Quick-reply button on a template message (used by renewal reminders).
  if (type === 'button') {
    const button = (msg.button as Json | undefined) ?? {};
    const payloadId = str(button.payload);
    const text = str(button.text) ?? payloadId;
    if (!text) return null;
    // Our payloads are action ids ("menu:renew"). A template sent before
    // payloads were attached comes back with Meta's default: the button's own
    // text ("Renew now") as the payload. Treating that as an action id matched
    // nothing and also stopped the router reading it as typed words, so the
    // tap fell through. Only an id-shaped payload is an action.
    const actionId = payloadId && ACTION_ID_RE.test(payloadId) ? payloadId : null;
    return { kind: 'template_button', text, actionId, flowResponse: null };
  }

  // Images, audio, location, stickers, contacts. We do not act on these, but
  // returning them lets the router send a friendly "I can't read that" rather
  // than an unnerving silence.
  //
  // Not everything Meta delivers is the member saying something, though. A
  // reaction (a thumbs-up on our last message), a "this number changed" system
  // notice, or a type the Cloud API itself calls unsupported is not a question,
  // and answering each with "I can only read text here" made a friendly 👍 look
  // like an error.
  if (type && SILENT_TYPES.has(type)) return null;
  if (type) return { kind: 'other', text: '', actionId: null, flowResponse: null, mediaType: type };
  return null;
}

/** The shape of the ids we put on buttons and list rows: `menu:renew`, `plan:<uuid>`. */
const ACTION_ID_RE = /^[a-z_]+:[A-Za-z0-9_:-]+$/;

/** Inbound types that are not a message to answer. */
const SILENT_TYPES = new Set(['reaction', 'system', 'unsupported', 'ephemeral', 'request_welcome']);

/** Delivery receipts, so the admin tab can show sent → delivered → read. */
export function extractStatuses(payload: Json): DeliveryStatus[] {
  const out: DeliveryStatus[] = [];
  for (const entry of arr(payload.entry)) {
    for (const change of arr((entry as Json).changes)) {
      const value = ((change as Json).value as Json | undefined) ?? {};
      for (const raw of arr(value.statuses)) {
        const s = raw as Json;
        const id = str(s.id);
        const status = str(s.status);
        if (!id || !status) continue;
        const errors = arr(s.errors);
        out.push({
          messageId: id,
          status,
          recipientId: str(s.recipient_id),
          errorTitle: errors.length ? str((errors[0] as Json).title) : null,
        });
      }
    }
  }
  return out;
}

function arr(v: unknown): unknown[] {
  return Array.isArray(v) ? v.filter((entry) => entry !== null && typeof entry === 'object' && !Array.isArray(entry)) : [];
}

function str(v: unknown): string | null {
  if (typeof v !== 'string') return null;
  const s = v.trim();
  return s ? s : null;
}
