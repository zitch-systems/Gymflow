import { verifyTransaction } from '@/lib/paystack';
import { fulfillVerifiedMemberCharge } from '@/lib/member-payment-callback';
import { unpaidOutcome } from '@/lib/payment-return';
import { clientIp, rateLimit } from '@/lib/rate-limit';
import { createNonce, standalonePagePolicy } from '@/lib/csp';
import { PHONE_APP } from '@/lib/request-person';
import { reportNotApplied, reportProblem, reportUnverified } from '@/lib/user-problem';

export const dynamic = 'force-dynamic';
export const maxDuration = 60;

// Where Paystack sends a member back after a checkout started by the Android
// app (/api/app/renew). The web callback page can't take this traffic: it is a
// cookie-authenticated Server Component, and the browser tab Paystack redirects
// into carries none of the app's session.
//
// So this route is public, and deliberately so. It can't be used to invent a
// payment: the only thing an unauthenticated caller can do is name a reference,
// which is then verified against Paystack with our secret key, and fulfilled
// from the metadata Paystack echoes back — metadata we set at initialization.
// Fulfilment is idempotent and credits the member named in that metadata, never
// the caller. In other words the worst a stranger can do here is finish a real
// payment that the webhook was going to finish anyway.

// The app's deep-link scheme (mobile/app.json → expo.scheme). Kept in sync by
// hand; a mismatch strands the member on the page below with a working "Return
// to the app" button, rather than losing the payment.
const APP_SCHEME = 'gymflow';

function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c] as string));
}

// A tiny page that hands control back to the app. A 302 straight to a custom
// scheme is dropped by some Android browsers, so the redirect is scripted, with
// a visible button behind it for the cases where even that is blocked.
//
// /api/* is outside proxy.ts, so the site-wide CSP never reaches this page; it
// carries its own, as strict as the page allows: nothing loads, and the one
// <style> and one <script> run only by this response's nonce. The message is
// escaped anyway — the policy is the second line, not the first.
//
// 'pending' is "not confirmed either way" (lib/payment-return.ts): the money
// may still move, so the page may not say the payment failed. The app treats
// any status but 'success' as unconfirmed and re-reads the membership.
function handOff(status: 'success' | 'pending' | 'failed', reference: string, message: string): Response {
  const deepLink = `${APP_SCHEME}://pay/callback?status=${status}&reference=${encodeURIComponent(reference)}`;
  const ok = status === 'success';
  const waiting = status === 'pending';
  const title = ok ? 'Payment successful' : waiting ? 'Payment not confirmed yet' : 'Payment not completed';
  const nonce = createNonce();
  const html = `<!doctype html>
<html lang="en"><head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title}</title>
<style nonce="${nonce}">
  :root { color-scheme: dark; }
  body { margin:0; min-height:100vh; display:flex; align-items:center; justify-content:center;
         background:#0a0a12; color:#f3f3fa; font:400 16px/1.6 system-ui, -apple-system, sans-serif; padding:24px; }
  .card { max-width:360px; text-align:center; }
  .ring { width:72px; height:72px; margin:0 auto 20px; border-radius:50%; display:flex; align-items:center;
          justify-content:center; font-size:34px; background:${ok ? 'rgba(17,209,139,0.12)' : waiting ? 'rgba(255,176,32,0.12)' : 'rgba(255,69,96,0.12)'};
          color:${ok ? '#11d18b' : waiting ? '#ffb020' : '#ff4560'}; }
  h1 { font-size:1.25rem; margin:0 0 8px; }
  p { color:#9b9bb8; margin:0 0 24px; font-size:0.94rem; }
  a.btn { display:block; padding:14px; border-radius:12px; background:#11d18b; color:#04150e;
          font-weight:700; text-decoration:none; }
</style></head>
<body><div class="card">
  <div class="ring">${ok ? '&#10003;' : waiting ? '&#8230;' : '&#10005;'}</div>
  <h1>${title}</h1>
  <p>${escapeHtml(message)}</p>
  <a class="btn" href="${escapeHtml(deepLink)}">Return to the app</a>
</div>
<script nonce="${nonce}">location.replace(${JSON.stringify(deepLink)});</script>
</body></html>`;

  return new Response(html, {
    status: 200,
    headers: {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store',
      'Content-Security-Policy': standalonePagePolicy(nonce),
    },
  });
}

export async function GET(req: Request) {
  const url = new URL(req.url);
  const reference = (url.searchParams.get('reference') ?? url.searchParams.get('trxref') ?? '').trim();
  if (!reference) return handOff('failed', '', 'No payment reference was returned. If you were charged, it’ll reflect shortly.');
  // Paystack references are letters, digits and - . = only (ours are
  // GYM-<uuid>). Anything else can't be a real one, so it is answered without
  // spending a verify call, writing it to the logs or echoing it back.
  if (reference.length > 100 || !/^[A-Za-z0-9.=-]+$/.test(reference)) {
    return handOff('failed', '', 'That payment reference isn’t valid. If you were charged, it’ll reflect shortly.');
  }

  // Each call costs a Paystack verify round-trip, so cap how fast one caller can
  // spend them. Fails open (lib/rate-limit.ts) — a limiter outage must never
  // strand a member who has just paid.
  const ip = await clientIp();
  if (!(await rateLimit(`app-pay-callback:ip:${ip}`, 60, 300))) {
    return handOff('pending', reference, 'Too many attempts. Open the app in a moment — your payment will reflect once it settles.');
  }

  try {
    const v = await verifyTransaction(reference);
    if (!v.ok || v.status !== 'success') {
      if (!v.ok) console.error(`[app/pay/callback] verify failed for ${reference}: ${v.error}`);
      reportUnverified(v, reference, { who: 'a member', page: PHONE_APP });
      const outcome = unpaidOutcome(v, 'membership');
      return handOff(outcome.kind === 'unconfirmed' ? 'pending' : 'failed', reference, outcome.message);
    }

    // Confirmed at Paystack — fulfil it from the Paystack-verified metadata, the
    // same authoritative, idempotent path the webhook uses. The webhook remains
    // the backup if this ever fails.
    const f = await fulfillVerifiedMemberCharge(v);
    if (!f.ok) {
      console.error(`[app/pay/callback] fulfill failed for ${v.reference}: ${f.error}`);
      reportNotApplied('a member paid and it wasn’t added to their membership', v, f.error, { who: 'a member', page: PHONE_APP });
      return handOff('success', v.reference, 'Your payment went through. Your membership will update shortly.');
    }
    return handOff('success', v.reference, 'Your membership has been extended. Back to training.');
  } catch (e) {
    console.error(`[app/pay/callback] ${reference}: ${(e as Error).message}`);
    reportProblem('a payment could not be confirmed', e, { who: 'a member', page: PHONE_APP, reference });
    return handOff('pending', reference, 'We couldn’t confirm this payment. If you were charged, it’ll reflect shortly.');
  }
}
