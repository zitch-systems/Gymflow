import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { paymentConfirmationBody } from '@/lib/whatsapp/notify';

// What a member is told, and by which channel.
//
// The WhatsApp thread is the surface most GymFlow members actually watch, and
// the gaps this pins were all the same shape: something happened to a member's
// account and the confirmation existed only somewhere they weren't looking —
// on the staff member's screen, in the web dashboard, in an email.
//
// Source-scanning rather than behavioural, in the style of the other call-site
// locks here (test/mobile-api.test.ts, test/gym-status.test.ts): these are
// wiring facts — "this call site calls that function" — and a wiring fact is
// exactly what goes missing when someone adds a fifth check-in path later.

const root = (...p: string[]) => resolve(__dirname, '..', ...p);
const read = (path: string) => readFileSync(root(path), 'utf8');

describe('the door tells the member', () => {
  const src = read('lib/actions/admin-member.ts');

  it('every staff-driven check-in and check-out notifies', () => {
    // Four paths: manual in, manual out, and the front-desk code redeeming as
    // either. A member who reads a code out at reception got nothing at all
    // before this — the confirmation lived only on the staffer's screen.
    const calls = src.match(/deliverDoorEvent\(/g) ?? [];
    expect(calls.length).toBe(4);
    expect(src).toMatch(/action: 'checked_in'/);
    expect(src).toMatch(/action: 'checked_out'/);
  });

  it('the check-in confirmation can quote days left, the check-out one session length', () => {
    expect(src).toContain('daysLeftFor(');
    expect(src).toContain('minutesSince(open.checked_in_at)');
  });

  it('notification failure cannot fail the check-in', () => {
    // The member is already through the door. deliverDoorEvent returns void and
    // swallows its own errors, so no call site can accidentally await it into
    // the staffer's error path.
    const notify = read('lib/notify.ts');
    expect(notify).toMatch(/export function deliverDoorEvent\([\s\S]{0,400}\): void/);
    expect(notify).toContain('catch');
    // And it is never awaited at a call site.
    expect(src).not.toMatch(/await deliverDoorEvent/);
  });

  it('is skipped for a blocked contact but not for one who only muted reminders', () => {
    // "stop" turns off reminders, and the router's reply to it says service
    // replies still work. A receipt for something that just happened at the
    // member's own request is the service half.
    const wa = read('lib/whatsapp/notify.ts');
    const fn = wa.slice(wa.indexOf('export async function notifyDoorEvent'));
    expect(fn).toContain("skipped: 'blocked'");
    expect(fn.slice(0, fn.indexOf('insideWindow'))).not.toContain('opted_in');
  });
});

describe('checking in from WhatsApp', () => {
  const src = read('lib/whatsapp/router.ts');

  it('offers only the door QR and the front-desk code — never an in-chat button', () => {
    // A WhatsApp message proves someone has a phone, not that they are standing
    // in the building. An in-chat "check in here" button existed briefly and it
    // made the other two routes pointless: anyone could log a visit from bed.
    const fn = src.slice(src.indexOf('async function checkinReply'), src.indexOf('async function codeReply'));
    expect(fn).toContain('/checkin`');
    expect(fn).toContain("id: 'menu:code'");
    expect(fn).not.toContain('whatsappCheckToggle');
  });

  it('has no route that checks a member in from the chat', () => {
    expect(src).not.toContain('menu:checkin:now');
    expect(src).not.toMatch(/async function checkinNow\b/);
  });

  it('reserves the toggle for the door QR, whose token comes off the wall', () => {
    // handleQrCheckin is the ONLY caller: it verifies an HMAC token printed on
    // the gym's own poster, so scanning it is a physical act in the same way
    // reading a code out to reception is.
    const calls = [...src.matchAll(/whatsappCheckToggle\(/g)];
    expect(calls.length).toBe(1);
    const qrFn = src.slice(src.indexOf('async function handleQrCheckin'));
    expect(qrFn.slice(0, qrFn.indexOf('async function freeText'))).toContain('whatsappCheckToggle');
  });

  it('sends members to the gym subdomain, not the overridable app link', () => {
    // settings.appHomeUrl can be pointed at a store listing; the scan link has
    // to reach the page that opens the camera.
    const fn = src.slice(src.indexOf('async function checkinReply'), src.indexOf('async function codeReply'));
    expect(fn).toContain('gymHomeUrl(gym)');
    // Comments stripped first: the code above this function explains why
    // appHomeUrl is the wrong choice here, and that explanation is not a use.
    const code = fn.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
    expect(code).not.toContain('appHomeUrl');
  });

  it('falls back to the front desk when a gym turned QR check-in off', () => {
    // Not to an in-chat toggle — to the other physical route.
    const fn = src.slice(src.indexOf('async function checkinReply'), src.indexOf('async function codeReply'));
    const guard = fn.slice(fn.indexOf('if (!settings.qrCheckinEnabled)'));
    expect(guard.slice(0, 400)).toContain("id: 'menu:code'");
  });
});

describe('the menu', () => {
  const src = read('lib/whatsapp/router.ts');

  it('links the gym’s own website, distinct from the app link', () => {
    expect(src).toContain("id: 'menu:site'");
    const fn = src.slice(src.indexOf('async function siteReply'), src.indexOf('async function accountReply'));
    expect(fn).toContain('gymHomeUrl(gym)');
  });

  it('puts sign-in / the account row first', () => {
    // A contact only "recognised" by phone number can read a membership but
    // cannot pay — checkoutReply gates on verified_at — so the way to prove who
    // they are belongs above the actions it unlocks, not beneath them.
    const rows = src.slice(src.indexOf('async function mainMenu'), src.indexOf('async function statusReply'));
    const order = [...rows.matchAll(/id: '(menu:[a-z]+)'/g)].map((m) => m[1]);
    expect(order[0]).toBe('menu:account');
    expect(rows).toContain("title: 'Sign in or sign up'");
  });

  it('shows who the number is signed in as, and offers a way out', () => {
    // WhatsApp has no session to close, so "signed in" means the contact row is
    // bound to a profile. A resold or shared number would otherwise keep reading
    // somebody else's membership with nothing on screen to say whose.
    expect(src).toContain("id: 'menu:account'");
    expect(src).toContain("id: 'auth:signout'");
    expect(src).toMatch(/async function signOutReply/);
  });

  it('signing out clears the proof of identity, not just the link', () => {
    // verified_at is what checkoutReply gates payment on. Leaving it set on a
    // contact whose profile link is gone would be a hole.
    const contacts = read('lib/whatsapp/contacts.ts');
    const fn = contacts.slice(contacts.indexOf('export async function unlinkContact'));
    expect(fn.slice(0, 500)).toContain('verified_at: null');
    expect(fn.slice(0, 500)).toContain('profile_id: null');
  });
});

describe('a first-time contact', () => {
  const src = read('lib/whatsapp/router.ts');

  it('is asked for the gym code before anything else', () => {
    // One number fronts every gym, so until it knows which gym it cannot show a
    // membership, price a package or open a door.
    const welcome = src.slice(src.indexOf('FIRST CONTACT ASKS FOR THE GYM CODE'));
    const body = welcome.slice(0, welcome.indexOf('return null'));
    expect(body).toContain('Reply with your gym code to start.');
    // Sign in stays reachable — an existing member may not know the code.
    expect(body).toContain("id: 'auth:signin'");
  });

  it('has a way out when they do not have a code, and it does not loop', () => {
    // 'auth:nocode' must be answered BEFORE resolveGym: anything falling
    // through to resolveGym replies with the message that offered the button.
    const nocodeAt = src.indexOf("msg.actionId === 'auth:nocode'");
    const resolveAt = src.indexOf('const gym = await resolveGym(ctx, raw)');
    expect(nocodeAt).toBeGreaterThan(0);
    expect(nocodeAt).toBeLessThan(resolveAt);
  });

  it('can create an account without leaving WhatsApp', () => {
    expect(src).toContain('SCREEN.signUp');
    expect(src).toContain("'Create account'");
  });
});

describe('subscribing from WhatsApp', () => {
  const src = read('lib/whatsapp/router.ts');

  it('offers the private-trainer add-on when the plan has one', () => {
    expect(src).toMatch(/async function trainerReply\(/);
    expect(src).toContain('plan:${planId}:trainer');
    expect(src).toContain('plan:${planId}:solo');
    // The plan row decides whether the add-on exists — not the member's tap.
    expect(src).toContain('offersTrainer(addon)');
  });

  it('passes the member’s choice through to the checkout', () => {
    expect(src).toMatch(/startWhatsAppCheckout\([\s\S]{0,200}withTrainer/);
  });

  it('says a payment made while still covered is a renewal that stacks', () => {
    const fn = src.slice(src.indexOf('async function checkoutReply'));
    expect(fn).toContain('This is a renewal');
    // And it says so BEFORE the payment link, not after.
    expect(fn.indexOf('This is a renewal')).toBeLessThan(fn.indexOf('Pay securely with Paystack'));
  });
});

describe('payment confirmations', () => {
  it('reach members who paid on the web or in the app, not only in WhatsApp', () => {
    // This used to return early whenever there was no whatsapp_payment_intent,
    // so renewing anywhere else confirmed nothing on the channel the member
    // actually watches.
    const src = read('lib/whatsapp/notify.ts');
    expect(src).toMatch(/if \(!intent\) \{[\s\S]{0,400}confirmForMember/);
    expect(src).toMatch(/async function confirmForMember/);
  });

  it('come from the one place that records a charge, whoever got there first', () => {
    // The webhook used to send it, so a payment the return page had recorded a
    // moment earlier was never confirmed. test/charge-receipt.test.ts proves it
    // goes out once.
    expect(read('lib/paystack-fulfill.ts')).toMatch(/confirmWhatsAppPayment\(admin, \{[^}]*memberId[^}]*gymId/);
    for (const file of ['lib/paystack-webhook.ts', 'lib/member-payment-callback.ts']) {
      expect(read(file), file).not.toContain('confirmWhatsAppPayment');
    }
  });

  it('read as a subscription confirmation, with the details a member would want', () => {
    const body = paymentConfirmationBody({
      gymName: 'Iron Republic', amount: '₦25,000', reference: 'ref_abc123',
      planName: 'Monthly', startDate: '2026-09-01', endDate: '2026-09-30',
    });
    expect(body).toContain('✅ Payment received — *₦25,000* to Iron Republic. Thank you!');
    expect(body).toContain('Plan: Monthly');
    expect(body).toContain('Covers: 1 Sept 2026 to 30 Sept 2026');
    expect(body).toContain('Reference: ref_abc123');
  });

  it('drop a detail whole when it is missing rather than printing a broken line', () => {
    // A subscription whose plan row was deleted, paid on a path with no
    // reference to hand: still a clean confirmation, just a shorter one.
    const body = paymentConfirmationBody({
      gymName: 'Iron Republic', amount: '₦25,000', reference: null,
      planName: null, startDate: null, endDate: '2026-09-30',
    });
    expect(body).toContain('Your membership now runs to 30 Sept 2026.');
    expect(body).not.toContain('Plan:');
    expect(body).not.toContain('Reference:');
    expect(body).not.toContain('undefined');
    // One paragraph break, no gap left behind by a dropped line.
    expect(body).not.toMatch(/\n\n\n/);
    expect(body).not.toMatch(/: *$/m);

    // Nothing known at all degrades to the one sentence, with no trailing gap.
    const bare = paymentConfirmationBody({
      gymName: 'Iron Republic', amount: '₦25,000', planName: null, startDate: null, endDate: null,
    });
    expect(bare).toBe('✅ Payment received — *₦25,000* to Iron Republic. Thank you!');
  });

  it('are built once and used by both entry points', () => {
    // The WhatsApp-initiated path and the paid-on-the-web path are the same
    // event to a member; they used to duplicate the sentence and drift.
    const src = read('lib/whatsapp/notify.ts');
    const calls = src.match(/paymentConfirmationBody\(\{/g) ?? [];
    expect(calls.length).toBe(2);
    expect(src).toMatch(/confirmForMember\([\s\S]{0,200}reference: params\.reference/);
  });

  it('still send the approved template unchanged when the member is out of window', () => {
    // Meta templates are pre-approved and positional: gymflow_payment_receipt
    // has exactly three body variables, so enriching the free-text message must
    // not add a fourth here.
    const src = read('lib/whatsapp/notify.ts');
    const sends = [...src.matchAll(/TEMPLATES\.paymentReceipt\.language,\s*components: \[\{ type: 'body', parameters: \[([\s\S]*?)\] \}\]/g)];
    expect(sends.length).toBe(2);
    for (const send of sends) {
      expect((send[1].match(/type: 'text'/g) ?? []).length).toBe(3);
    }
    const tpl = read('lib/whatsapp/templates.ts');
    const def = tpl.slice(tpl.indexOf('paymentReceipt:'), tpl.indexOf('checkedIn:'));
    expect((def.match(/\{\{\d\}\}/g) ?? []).length).toBe(3);
  });

  it('have a template for the out-of-window case', () => {
    // Meta only allows free text within 24 hours of the member's last message.
    // A staff-driven check-in usually falls outside that.
    const tpl = read('lib/whatsapp/templates.ts');
    expect(tpl).toContain('gymflow_checked_in');
    expect(tpl).toContain('gymflow_checked_out');
  });
});

describe('one account across WhatsApp, the app and the web', () => {
  it('every sign-in path authenticates against Supabase auth with a password', () => {
    for (const file of ['lib/whatsapp/auth.ts', 'app/api/app/signin/route.ts', 'lib/auth/actions.ts']) {
      expect(read(file), `${file} must use signInWithPassword`).toContain('signInWithPassword');
    }
  });

  it('a WhatsApp signup creates an ordinary auth user, not a parallel credential', () => {
    // The whole reason the same email and password work in all three places.
    // A local password column here would be a second source of truth and would
    // drift the first time one side reset a password.
    const src = read('lib/whatsapp/auth.ts');
    expect(src).toContain('admin.auth.admin.createUser');
    expect(src).toMatch(/password: params\.password/);
    expect(src).not.toMatch(/password_hash|bcrypt|scrypt|argon/i);
  });

  it('WhatsApp sign-in cannot enrol an account into a gym named by a public code', () => {
    // Member codes are printed at reception. Sign-in must prove an active link
    // already exists; only the explicit signup path may provision a new one.
    const src = read('lib/whatsapp/auth.ts');
    const signin = src.slice(src.indexOf('export async function signinWithPassword'));
    expect(signin).toContain('activeGymIds(admin, userId)');
    expect(signin).toContain('gymIds.includes(byCode.id)');
    expect(signin).not.toContain('provisionMember(');
  });
});

describe('a membership on hold is never told to renew', () => {
  // A paused member still owns their remaining days. Check in and My membership
  // already said so; the front-desk code and the door QR went through the
  // shared check-in gate and came back with "isn’t active … Renew", sending the
  // member to pay for time they have. Every refusal path now answers alike.
  const router = read('lib/whatsapp/router.ts');
  const checkin = read('lib/whatsapp/checkin.ts');

  it('the shared gate flags a paused membership before the lapsed one', () => {
    const gate = checkin.slice(checkin.indexOf('async function eligibility'), checkin.indexOf('export async function whatsappCheckToggle'));
    const paused = gate.indexOf('isPausedStatus(snap.status)');
    const lapsed = gate.indexOf('Renew and walk straight in');
    expect(paused).toBeGreaterThan(-1);
    expect(lapsed).toBeGreaterThan(paused);
    expect(gate).toContain('paused: true');
  });

  it('the front-desk code and the door QR answer a paused member with the on-hold reply', () => {
    const code = router.slice(router.indexOf('async function codeReply'), router.indexOf('async function plansReply'));
    expect(code).toMatch(/if \(res\.paused\) return pausedReply\(ctx, gym, res\.until\);[\s\S]*Renew/);
    const qr = router.slice(router.indexOf('async function doQrCheckin'));
    expect(qr.slice(0, qr.indexOf('\n}\n'))).toContain('if (res.paused) return pausedReply(ctx, gym, res.until);');
  });

  it('there is one definition of “paused”', () => {
    expect(router).toContain('const isPaused = isPausedStatus;');
    expect(router).not.toMatch(/status === 'paused'/);
  });
});
