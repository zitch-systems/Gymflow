import { after, NextResponse, type NextRequest } from 'next/server';
import { createAdminClient } from '@/lib/supabase/admin';
import { extractMessages, extractStatuses, verifyMetaSignature } from '@/lib/whatsapp/inbound';
import { handleInboundMessage } from '@/lib/whatsapp/router';
import { captureServerEvent } from '@/lib/server-error';
import { applyDeliveryStatus } from '@/lib/whatsapp/delivery-status';

// Meta's inbound webhook for the WhatsApp Cloud API.
// Rebuild this route after changing webhook or Supabase environment variables.
//
// Two jobs: prove the request came from Meta, then hand each message to the
// router. Everything about what to SAY lives in lib/whatsapp/router.ts.
//
// ALWAYS 200, and immediately: the batch is processed in after(). Meta retries any non-2xx by redelivering the entire batch, which
// would replay messages that were already answered — a member could be checked
// in twice, or receive the same payment link three times. So a failure on one
// message is logged and the batch is acknowledged. The one exception is a bad
// signature, which must be rejected.

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';
export const maxDuration = 60;

export async function GET(req: NextRequest) {
  const verifyToken = process.env.WHATSAPP_WEBHOOK_VERIFY_TOKEN;
  if (!verifyToken) return new NextResponse('WhatsApp webhook is not configured.', { status: 501 });

  const params = req.nextUrl.searchParams;
  const mode = params.get('hub.mode');
  const token = params.get('hub.verify_token');
  const challenge = params.get('hub.challenge');

  if (mode === 'subscribe' && token === verifyToken && challenge) {
    return new NextResponse(challenge, { status: 200, headers: { 'Content-Type': 'text/plain' } });
  }
  return new NextResponse('Forbidden', { status: 403 });
}

export async function POST(req: NextRequest) {
  // Meta signs the exact bytes it sent. Verifying over a decoded string would
  // fail (or, worse, pass for a different body) whenever the payload is not
  // clean UTF-8, so the HMAC runs over the raw buffer and decoding comes after.
  const raw = Buffer.from(await req.arrayBuffer());
  const signature = req.headers.get('x-hub-signature-256');
  if (!verifyMetaSignature(raw, signature, process.env.META_APP_SECRET)) {
    // Never log the supplied signature, secret, payload, or sender details.
    const reason = !process.env.META_APP_SECRET ? 'missing_secret' : !signature ? 'missing_signature' : 'invalid_signature';
    console.error(`[whatsapp/webhook] rejected POST: ${reason}`);
    return NextResponse.json({ error: 'Invalid signature.' }, { status: 401 });
  }

  let payload: Record<string, unknown>;
  try {
    payload = JSON.parse(raw.toString('utf8')) as Record<string, unknown>;
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) throw new Error('Invalid envelope');
  } catch {
    return NextResponse.json({ error: 'Malformed payload.' }, { status: 400 });
  }

  const messages = extractMessages(payload);
  const statuses = extractStatuses(payload);
  console.info(`[whatsapp/webhook] authenticated POST: messages=${messages.length} statuses=${statuses.length}`);
  if (messages.length === 0 && statuses.length === 0) {
    console.info('[whatsapp/webhook] authenticated POST contained no parsed messages or statuses');
    return NextResponse.json({ received: true });
  }

  let admin: ReturnType<typeof createAdminClient>;
  try {
    admin = createAdminClient();
  } catch {
    return NextResponse.json({ error: 'WhatsApp webhook database client is not configured.' }, { status: 501 });
  }

  // Acknowledge first, work after. Meta expects a fast 200 and redelivers
  // anything it did not see acknowledged in time; doing the work inline (AI
  // rounds, Paystack, several Graph sends) regularly ran long enough to earn a
  // redelivery, which the inbound dedupe then had to absorb. after() keeps the
  // function alive to finish the batch once the 200 is on its way.
  after(async () => {
    // Sequential, not parallel: two messages from the same person mutate the same
    // contact row, and the conversation only makes sense in the order it was sent.
    for (const message of messages) {
      try {
        await handleInboundMessage(admin, message);
      } catch (e) {
        const error = e instanceof Error ? e.message : 'unknown error';
        console.error(`[whatsapp/webhook] message handling failed: ${error}`);
        void captureServerEvent('whatsapp webhook message handling failed', { error });
      }
    }

    // Delivery receipts. Best-effort — the admin tab showing "sent" instead of
    // "delivered" is not worth a retry storm.
    for (const status of statuses) {
      try {
        await applyDeliveryStatus(admin, status);
      } catch (e) {
        // Still best-effort — a delivery receipt is not worth failing the
        // webhook over — but no longer invisible. A tenant-wide auth or schema
        // failure here freezes every outbound message on "sent" forever, and
        // an empty catch made that indistinguishable from "nothing to update".
        const error = e instanceof Error ? e.message : 'unknown error';
        console.error(`[whatsapp/webhook] status update failed: ${error}`);
        void captureServerEvent('whatsapp status update failed', { error });
      }
    }
  });

  return NextResponse.json({ received: true });
}
