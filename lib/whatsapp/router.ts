import 'server-only';
import type { SupabaseClient } from '@supabase/supabase-js';
import { fmtDate, fmtNaira } from '@/lib/format';
import { offersTrainer, trainerAddonPrice } from '@/lib/plan-addon';
import { trainerLine, trainerTimeExtra } from '@/lib/trainer-time';
import {
  logInbound, logOutbound, markRead, retagInbound,
  sendWhatsAppButtons, sendWhatsAppFlow, sendWhatsAppList, sendWhatsAppText,
  type ListRow, type ListSection, type WhatsAppSendResult,
} from '@/lib/whatsapp/cloud-api';
import {
  clearState, contactByWaId, patchState, setActiveGym, setOptIn, touchContactGym, unlinkContact, upsertContact,
  activeGymIds, type WhatsAppContact,
} from '@/lib/whatsapp/contacts';
import { createFlowSession } from '@/lib/whatsapp/flow-session';
import { SCREEN } from '@/lib/whatsapp/flow-json';
import { load, loadExtra } from '@/lib/load';
import { rateLimit } from '@/lib/rate-limit';
import { captureServerEvent } from '@/lib/server-error';
import { gymById, gymByMemberCode, gymBySlug, gymHomeUrl, loadGymWhatsAppSettings, type WhatsAppGym, type WhatsAppGymSettings } from '@/lib/whatsapp/settings';
import { isPausedStatus, membershipSnapshot, planOptions, planPage, visitState, type PlanOption } from '@/lib/whatsapp/membership';
import { onHold, parseQrMessage, verifyGymQrToken, whatsappCheckToggle, whatsappCheckinCode } from '@/lib/whatsapp/checkin';
import { startWhatsAppCheckout } from '@/lib/whatsapp/payments';
import { askAssistant } from '@/lib/ai/assistant';
import { isOfflineGym } from '@/lib/gym-status';
import { membersCan } from '@/lib/entitlements';
import type { IncomingWhatsAppMessage } from '@/lib/whatsapp/inbound';
import type { Database } from '@/lib/database.types';

type Admin = SupabaseClient<Database>;

// The conversation.
//
// SHAPE OF THE DECISION. Everything a member can *do* — check in, get a code,
// start a payment, sign in — is reachable only through a fixed action id
// (`menu:checkin`, `plan:<uuid>`, …) or an exact typed keyword. The AI never
// sits between an intent and an effect; it only answers questions, and only
// when nothing deterministic matched. That is what keeps a channel that talks
// to strangers from being an instruction-following surface for them.
//
// AUTHENTICATION. A contact linked to a profile is authenticated for reads and
// for actions on their own membership. Linking happens either through the Flow
// (email + password) or by their WhatsApp number already being on their profile
// — see contacts.ts for why the latter is an acceptable trust model.

const HELP_WORDS = new Set(['hi', 'hello', 'hey', 'menu', 'start', 'help', 'options', 'good morning', 'good afternoon', 'good evening']);
// 'my membership' and 'renew now' are the quick-reply texts on the approved
// templates (templates.ts). Templates sent before button payloads were added
// come back with only that text, so it has to route like the button would.
const STATUS_WORDS = new Set(['status', 'membership', 'my membership', 'days', 'days left', 'balance', 'expiry', 'plan']);
const CHECKIN_WORDS = new Set(['checkin', 'check in', 'check-in', 'in', 'arrived', 'checkout', 'check out', 'check-out', 'out', 'leaving']);
const CODE_WORDS = new Set(['code', 'front desk', 'reception', 'desk code']);
const RENEW_WORDS = new Set(['renew', 'renew now', 'pay', 'payment', 'subscribe', 'package', 'packages', 'price', 'prices', 'plans']);
const SUPPORT_WORDS = new Set(['support', 'human', 'agent', 'contact', 'complaint', 'talk to someone']);
const APP_WORDS = new Set(['app', 'download', 'link', 'dashboard']);
const SITE_WORDS = new Set(['website', 'site', 'web', 'gym website', 'page']);
const ACCOUNT_WORDS = new Set(['account', 'my account', 'profile', 'who am i', 'signout', 'sign out', 'logout', 'log out']);
const SIGNIN_WORDS = new Set(['signin', 'sign in', 'login', 'log in']);
const SIGNUP_WORDS = new Set(['signup', 'sign up', 'register', 'join', 'create account']);
const STOP_WORDS = new Set(['stop', 'unsubscribe', 'opt out', 'optout']);
const START_WORDS = new Set(['start messages', 'resume', 'opt in', 'optin']);
// A sign-off, not a request. Answering "thanks" with the whole menu again (or
// spending an assistant call on it) is the chat equivalent of not listening.
const THANKS_WORDS = new Set([
  'thanks', 'thank you', 'thank u', 'thankyou', 'thx', 'ty', 'ok', 'okay', 'k', 'alright',
  'got it', 'noted', 'no thanks', 'bye', 'goodbye', '👍', '🙏',
]);

/** Every typed keyword. A gym code that happens to spell one of these (PLAN,
 *  CODE, HELP, …) must not hijack the word, so resolveGym skips the code
 *  lookup for them. */
const KEYWORDS = new Set([
  ...HELP_WORDS, ...STATUS_WORDS, ...CHECKIN_WORDS, ...CODE_WORDS, ...RENEW_WORDS, ...SUPPORT_WORDS,
  ...APP_WORDS, ...SITE_WORDS, ...ACCOUNT_WORDS, ...SIGNIN_WORDS, ...SIGNUP_WORDS, ...STOP_WORDS, ...START_WORDS,
  ...THANKS_WORDS,
]);

/** How long a door scan by a not-yet-signed-in member stays redeemable. */
const PENDING_QR_MS = 10 * 60_000;

const WENT_WRONG = 'Sorry — something went wrong on our side. Please try again in a moment.';

/** Reply plumbing bound to one conversation, so handlers just say what to send. */
type Ctx = {
  admin: Admin;
  msg: IncomingWhatsAppMessage;
  contact: WhatsAppContact;
  gymId: string | null;
  say: (body: string, opts?: { kind?: string; authoredBy?: string }) => Promise<void>;
  buttons: (body: string, btns: { id: string; title: string }[], opts?: { header?: string; footer?: string }) => Promise<void>;
  list: (body: string, rows: ListRow[], buttonLabel: string, opts?: { header?: string; footer?: string; sectionTitle?: string; sections?: ListSection[] }) => Promise<void>;
  flow: (screen: string, cta: string, body: string, kind: string, data?: Record<string, unknown>) => Promise<void>;
};

/**
 * Handle one inbound message end to end: recognise the sender, work out what
 * they want, send the reply, log both sides.
 *
 * Whatever goes wrong, the member gets an answer and the operators hear of it.
 * It throws in one case, when the sender can't be looked up at all, and leaves
 * reporting that to the webhook. Meta has its 200 by then, so nothing is
 * delivered again.
 */
export async function handleInboundMessage(admin: Admin, msg: IncomingWhatsAppMessage): Promise<void> {
  let contact: WhatsAppContact | null;
  try {
    contact = await upsertContact(admin, { waId: msg.from, displayName: msg.contactName, inbound: true });
  } catch (e) {
    await sendWhatsAppText({ phoneNumberId: msg.phoneNumberId, to: msg.from, body: WENT_WRONG });
    throw e;
  }
  if (!contact) return;

  // Blue ticks plus "typing…" straight away: the reply can be a few seconds
  // behind (Paystack, the assistant), and a chat that shows nothing in that
  // time reads as ignored.
  if (msg.messageId) void markRead({ phoneNumberId: msg.phoneNumberId, messageId: msg.messageId, typing: true });

  const { duplicate } = await logInbound(admin, {
    contactId: contact.id,
    gymId: contact.active_gym_id,
    waMessageId: msg.messageId,
    kind: msg.kind,
    body: msg.text,
    payload: msg.actionId ? { actionId: msg.actionId } : msg.flowResponse,
  });

  // The webhook now acks before routing (it runs this in after()), but Meta
  // still redelivers on its own schedule — a slow ack, a network blip, a deploy
  // mid-batch — and the same wamid comes back. Routing it a second time does the action a second time:
  // a redelivered door QR CHECKS THE MEMBER OUT while they are still inside, a
  // redelivered package tap issues a second payment link under a second
  // reference, a redelivered "front desk code" voids the one they are reading
  // out. The inbound row's unique (wa_message_id, direction) index is what
  // settles which delivery is the first one, so the loser stops here.
  //
  // A message Meta sent no id for still routes: an unanswered member is a worse
  // failure than an occasional repeated one. The cost of this direction is that
  // a delivery which logged its row and THEN died is not retried either — at
  // most once, which for actions that move money and doors is the safe side.
  if (duplicate) return;

  // Per-sender inbound cap. Everything below runs on this request's
  // after() budget — free text can reach the assistant for up to MAX_TOOL_ROUNDS
  // model calls, plus several Graph sends — and the number is public, so an
  // unauthenticated stranger could otherwise drive unbounded LLM spend and tie
  // up the 60s route by sending a few hundred sentences. Sign-up and sign-in
  // are already rate-limited (lib/whatsapp/auth.ts); the conversation itself
  // was not.
  //
  // Deliberately placed AFTER the duplicate check so Meta's own redeliveries
  // never consume a member's budget, and generous enough (20/min) that no real
  // conversation — including rapid button taps — will reach it. Silently
  // dropping is right here: replying "slow down" to a flood is itself a send,
  // and Meta needs the 200 the caller already returns.
  if (!(await rateLimit(`wa-in:${msg.from}`, 20, 60))) return;

  // A blocked contact is one a gym has explicitly silenced. Log and stop.
  if (contact.blocked) return;

  const ctx = makeCtx(admin, msg, contact);

  try {
    await route(ctx);
  } catch (e) {
    const error = (e as Error).message;
    console.error('[whatsapp/router] failed:', error);
    await ctx.say(WENT_WRONG);
    void captureServerEvent('a WhatsApp message could not be answered', { gymId: ctx.gymId ?? undefined, source: 'whatsapp', error });
  }
}

function makeCtx(admin: Admin, msg: IncomingWhatsAppMessage, contact: WhatsAppContact): Ctx {
  const to = msg.from;
  const phoneNumberId = msg.phoneNumberId;

  const record = async (result: WhatsAppSendResult, kind: string, body: string | null, authoredBy: string) => {
    if (!result.ok && !result.skipped) console.error(`[whatsapp/router] send failed: ${result.error}`);
    await logOutbound(admin, { contactId: contact.id, gymId: contact.active_gym_id, kind, body, authoredBy, result });
  };

  return {
    admin, msg, contact, gymId: contact.active_gym_id,
    say: async (body, opts) => {
      const res = await sendWhatsAppText({ phoneNumberId, to, body });
      await record(res, opts?.kind ?? 'text', body, opts?.authoredBy ?? 'menu');
    },
    buttons: async (body, btns, opts) => {
      const res = await sendWhatsAppButtons({ phoneNumberId, to, body, buttons: btns, ...opts });
      await record(res, 'buttons', body, 'menu');
    },
    list: async (body, rows, buttonLabel, opts) => {
      const res = await sendWhatsAppList({ phoneNumberId, to, body, rows, buttonLabel, ...opts });
      await record(res, 'list', body, 'menu');
    },
    flow: async (screen, cta, body, kind, data) => {
      const flowId = process.env.WHATSAPP_FLOW_ID;
      if (!flowId) {
        // Without a published Flow there is no secure way to take a password,
        // so say what to do instead of failing silently.
        const res = await sendWhatsAppText({
          phoneNumberId, to,
          body: 'Account sign-in isn’t available on WhatsApp yet. Please use the GymFlow app or ask your gym front desk.',
        });
        await record(res, 'text', null, 'menu');
        return;
      }
      const token = await createFlowSession(admin, {
        waId: msg.from, kind, gymId: contact.active_gym_id, data,
      });
      if (!token) {
        const res = await sendWhatsAppText({ phoneNumberId, to, body: 'Sorry — couldn’t open that form. Please try again.' });
        await record(res, 'text', null, 'menu');
        return;
      }
      const res = await sendWhatsAppFlow({
        phoneNumberId, to, flowId, flowToken: token, ctaLabel: cta, body, screen, data,
      });
      await record(res, 'flow', body, 'menu');
    },
  };
}

// ── Routing ────────────────────────────────────────────────────────────────

async function route(ctx: Ctx): Promise<void> {
  const { admin, msg } = ctx;
  const raw = msg.text.trim();
  const word = raw.toLowerCase();

  // A completed Flow. The endpoint already did the work and linked the account;
  // this is just the moment to show them what they can now do.
  if (msg.kind === 'flow') {
    const fresh = await contactByWaId(admin, msg.from);
    if (fresh?.profile_id) {
      ctx.contact = fresh;
      ctx.gymId = fresh.active_gym_id;
      // resolveGym rather than requiring active_gym_id: an account at several
      // gyms signs in without one (auth.ts), and this is where it gets asked.
      const gym = await resolveGym(ctx, '');
      if (!gym) return;
      const settings = await loadGymWhatsAppSettings(admin, gym);
      // "Sign in and I'll check you straight in" — the door scan that sent
      // them to the Flow is honoured if it was recent and for this gym.
      if (await redeemPendingQr(ctx, gym, settings)) return;
      return mainMenu(ctx, gym, settings, fresh.profile_id);
    }
    return ctx.say('Thanks — that’s saved. Send “menu” to see what you can do.');
  }

  // Door QR. Handled before anything else and without needing a chosen gym,
  // because the QR itself names the gym — a member scanning a sign at reception
  // should not first be asked which gym they are standing in.
  const qr = parseQrMessage(raw);
  if (qr) return handleQrCheckin(ctx, qr.slug, qr.token);

  if (STOP_WORDS.has(word)) {
    await setOptIn(admin, ctx.contact.id, false);
    return ctx.say('Done — we’ve stopped reminders to this number. Send “resume” any time to turn them back on. Service replies still work.');
  }
  if (START_WORDS.has(word)) {
    await setOptIn(admin, ctx.contact.id, true);
    return ctx.say('Reminders are back on for this number.');
  }

  if (msg.kind === 'other') return mediaReply(ctx);

  // A tap on the "which gym?" picker names the gym by code.
  if (msg.actionId?.startsWith('gymcode:')) {
    const picked = await gymByMemberCode(admin, msg.actionId.slice('gymcode:'.length));
    if (picked) {
      await switchGym(ctx, picked.id);
      const settings = await loadGymWhatsAppSettings(admin, picked);
      return ctx.contact.profile_id
        ? mainMenu(ctx, picked, settings, ctx.contact.profile_id)
        : unauthenticated(ctx, picked, settings, '');
    }
  }

  // Signing in does not need a gym first. Handled ahead of resolveGym because
  // the no-gym welcome offers this button: routing it through resolveGym would
  // fail to match "Sign in" as a gym code and re-send that same welcome forever.
  // signinWithPassword resolves the gym from the account once identity is known.
  //
  // An explicit tap always opens the Flow, even for a contact that already has
  // a profile/gym via phone-number auto-link (see contacts.ts): that link
  // proves nothing by itself, so a member routed here by checkoutReply's
  // verification gate needs this to work, not be swallowed as a no-op because
  // they "already" look linked. Typed "sign in" stays restricted to a
  // genuinely unlinked contact, so it doesn't hijack an ordinary message from
  // someone already verified.
  if (msg.actionId === 'auth:signin'
      || (!ctx.contact.profile_id && !ctx.contact.active_gym_id && SIGNIN_WORDS.has(word))) {
    const activeGym = ctx.contact.active_gym_id ? await gymById(admin, ctx.contact.active_gym_id) : null;
    return ctx.flow(SCREEN.signIn, 'Sign in', `Sign in to ${activeGym?.name ?? 'GymFlow'}.`, 'signin', {
      gym_name: activeGym?.name ?? 'GymFlow', gym_code: activeGym?.member_code ?? '', error: '',
    });
  }
  // Answered before resolveGym on purpose: supportReply needs a gym to name a
  // phone number, and anything that falls through to resolveGym here would
  // reply with the same "what's your gym's code?" message that offered this
  // button — a loop the member cannot get out of.
  if (msg.actionId === 'auth:nocode') {
    return ctx.buttons(
      'No problem. Your gym code is a short word, like *IRONREP*. You’ll find it:\n\n• in the invite your gym sent you\n• on the GymFlow poster at reception\n• at the front desk — just ask\n\nSend it here when you have it.\n\nAlready have a GymFlow account? Tap *Sign in* and I’ll find your gym for you.',
      [{ id: 'auth:signin', title: 'Sign in' }],
    );
  }

  // Creating an account does need one — the new member has to be attached to a
  // gym, and only they know which.
  if (!ctx.contact.active_gym_id && (msg.actionId === 'auth:signup' || SIGNUP_WORDS.has(word))) {
    return ctx.say('Which gym are you joining? Reply with your gym’s code — it’s on your invite, or ask the front desk for it.');
  }

  // Which gym are we talking about?
  const gym = await resolveGym(ctx, raw);
  if (!gym) return; // resolveGym already replied.

  const settings = await loadGymWhatsAppSettings(admin, gym);
  if (!settings.enabled) {
    return ctx.say(`${gym.name} isn’t using WhatsApp right now. Please contact the front desk.`);
  }
  if (isOfflineGym(gym)) {
    return ctx.say(`${gym.name} isn’t active on GymFlow right now. Please contact the front desk.`);
  }

  // Remember that this number talks to this gym (the staff inbox reads it), and
  // send the gym's own welcome the first time it does.
  const firstTime = await touchContactGym(admin, ctx.contact.id, gym.id);
  if (firstTime && settings.welcomeMessage) {
    await ctx.say(settings.welcomeMessage, { kind: 'text', authoredBy: 'system' });
  }

  const memberId = ctx.contact.profile_id;

  // Not yet linked to an account: the only things on offer are signing in,
  // signing up, and the gym's own contact details.
  if (!memberId) return unauthenticated(ctx, gym, settings, word);

  const action = msg.actionId ?? '';
  // A tap routes on its id alone. Its title arrives as text too, and the
  // "Sign out" button's title is also an ACCOUNT_WORDS keyword, so matching
  // words first sent every sign-out tap to the account screen instead.
  const typed = action ? '' : word;

  if (action === 'menu:status' || STATUS_WORDS.has(typed)) return statusReply(ctx, gym, settings, memberId);
  // Typed words land on the same offer as the menu button, so "check in" can't
  // quietly take a different route from the entry of the same name.
  if (action === 'menu:checkin' || CHECKIN_WORDS.has(typed)) return checkinReply(ctx, gym, settings, memberId);
  if (action === 'menu:code' || CODE_WORDS.has(typed)) return codeReply(ctx, gym, settings, memberId);
  if (action === 'menu:renew' || RENEW_WORDS.has(typed)) return plansReply(ctx, gym, memberId);
  if (action.startsWith('plans:')) return plansReply(ctx, gym, memberId, Number(action.slice('plans:'.length)));
  if (action === 'menu:app' || APP_WORDS.has(typed)) return appReply(ctx, gym, settings);
  if (action === 'menu:site' || SITE_WORDS.has(typed)) return siteReply(ctx, gym);
  if (action === 'menu:account' || ACCOUNT_WORDS.has(typed)) return accountReply(ctx, gym, memberId);
  if (action === 'auth:signout') return signOutReply(ctx, gym);
  if (action === 'menu:support' || SUPPORT_WORDS.has(typed)) return supportReply(ctx, gym, settings);
  // plan:<uuid>            → the package was chosen; ask about the trainer if
  //                           this plan offers one
  // plan:<uuid>:trainer     → with the private-trainer add-on
  // plan:<uuid>:solo        → membership only
  if (action.startsWith('plan:')) {
    const [planId, choice] = action.slice('plan:'.length).split(':');
    if (choice === 'trainer' || choice === 'solo') {
      return checkoutReply(ctx, gym, memberId, planId, choice === 'trainer');
    }
    return trainerReply(ctx, gym, memberId, planId);
  }
  if (action === 'menu:menu' || HELP_WORDS.has(typed)) return mainMenu(ctx, gym, settings, memberId);
  if (THANKS_WORDS.has(typed)) {
    return ctx.say('You’re welcome 🙂 Send “menu” whenever you need me.');
  }

  // Nothing matched. Try the assistant, then fall back to the menu.
  return freeText(ctx, gym, settings, memberId, raw);
}

/** Make `gymId` this conversation's gym: persist it, update the in-memory
 *  contact (outbound logs read it at send time), and move the message that
 *  caused the switch into that gym's log. */
async function switchGym(ctx: Ctx, gymId: string): Promise<void> {
  if (ctx.contact.active_gym_id !== gymId) {
    await setActiveGym(ctx.admin, ctx.contact.id, gymId);
    await retagInbound(ctx.admin, { contactId: ctx.contact.id, waMessageId: ctx.msg.messageId, gymId });
  }
  ctx.contact.active_gym_id = gymId;
  ctx.gymId = gymId;
}

/**
 * Work out which gym this conversation is about.
 *
 * Order: an explicit member code they just typed, then the gym already on the
 * contact, then — if they belong to exactly one — that one. More than one and
 * we ask, because guessing would show them the wrong membership.
 */
async function resolveGym(ctx: Ctx, raw: string): Promise<WhatsAppGym | null> {
  const { admin, contact } = ctx;

  if (/^[a-z0-9]{3,12}$/i.test(raw) && !KEYWORDS.has(raw.toLowerCase())) {
    const byCode = await gymByMemberCode(admin, raw);
    if (byCode) {
      await switchGym(ctx, byCode.id);
      return byCode;
    }
  }

  if (contact.active_gym_id) {
    const current = await gymById(admin, contact.active_gym_id);
    if (current) return current;
  }

  if (contact.profile_id) {
    const ids = await activeGymIds(admin, contact.profile_id);
    if (ids.length === 1) {
      await switchGym(ctx, ids[0]);
      return gymById(admin, ids[0]);
    }
    if (ids.length > 1) {
      const gyms = (await Promise.all(ids.map((id) => gymById(admin, id)))).filter((g): g is WhatsAppGym => Boolean(g));
      await ctx.list(
        'You’re a member at more than one gym. Which one is this about?',
        gyms.map((g) => ({ id: `gymcode:${g.member_code}`, title: g.name.slice(0, 24), description: `Code ${g.member_code}` })),
        'Choose gym',
      );
      return null;
    }
  }

  // Already linked to an account but belonging to no gym: a gym code is the only
  // thing that helps, and offering "Sign in" to someone already signed in would
  // bounce them straight back here.
  if (contact.profile_id) {
    await ctx.say('You’re signed in, but you’re not a member of any gym yet. Reply with your gym’s code — it’s on your invite, or ask the front desk for it.');
    return null;
  }

  // Nobody we recognise, and no gym named yet. Signing in is offered here and
  // not only after a gym is known: signinWithPassword falls back to the member's
  // own gym when no code is given, so an existing member messaging from a number
  // the gym doesn't have on file can identify themselves without first hunting
  // for their gym code.
  // FIRST CONTACT ASKS FOR THE GYM CODE, and asks for it first.
  //
  // One business number fronts every gym on the platform, so until this number
  // knows which gym it is talking about it cannot show a membership, price a
  // package, or open a door — and "sign in" as the opening move asks a brand-new
  // member for an account they don't have yet. The code is the one thing they
  // are certain to have: it's on their invite and printed at reception.
  //
  // Sign in stays available as a button rather than the headline, because an
  // existing member may well not know their gym's code — signinWithPassword
  // resolves the gym from the account, so they never need it.
  await ctx.buttons(
    'Welcome to GymFlow 👋\n\nCheck in, see your membership and renew — all from this chat.\n\n*Reply with your gym code to start.* It’s on your invite and on the poster at reception.\n\nAlready have an account? Tap *Sign in*.',
    [
      { id: 'auth:signin', title: 'Sign in' },
      { id: 'auth:nocode', title: 'I don’t have a code' },
    ],
    { header: 'GymFlow' },
  );
  return null;
}

// ── Handlers ───────────────────────────────────────────────────────────────

async function unauthenticated(ctx: Ctx, gym: WhatsAppGym, settings: WhatsAppGymSettings, word: string): Promise<void> {
  const action = ctx.msg.actionId ?? '';

  if (action === 'auth:signin' || SIGNIN_WORDS.has(word)) {
    return ctx.flow(SCREEN.signIn, 'Sign in', `Sign in to ${gym.name}.`, 'signin', {
      gym_name: gym.name, gym_code: gym.member_code, error: '',
    });
  }
  if (action === 'auth:signup' || SIGNUP_WORDS.has(word)) {
    return ctx.flow(SCREEN.signUp, 'Create account', `Join ${gym.name} on GymFlow.`, 'signup', {
      gym_code: gym.member_code, error: '',
    });
  }
  if (action === 'menu:support' || SUPPORT_WORDS.has(word)) return supportReply(ctx, gym, settings);

  // Prices before an account. Someone deciding whether to join asks "how much?"
  // first, and making them register to find out loses most of them. Looking is
  // open; paying is what needs the account.
  if (action === 'menu:renew' || (!action && RENEW_WORDS.has(word))) return prospectPlansReply(ctx, gym);
  if (action.startsWith('plans:')) return prospectPlansReply(ctx, gym, Number(action.slice('plans:'.length)));
  if (action.startsWith('plan:')) {
    const planId = action.slice('plan:'.length).split(':')[0];
    const plan = (await planOptions(ctx.admin, gym.id)).find((p) => p.id === planId);
    return ctx.buttons(
      plan
        ? `*${plan.name}* · ${plan.priceLabel} ${plan.periodLabel}\n\nGood choice. Create your ${gym.name} account to pay for it here — it takes about a minute.\n\nAlready have an account? Tap *Sign in*.`
        : `Create your ${gym.name} account to pick a package and pay here. Already have one? Sign in.`,
      [{ id: 'auth:signup', title: 'Create account' }, { id: 'auth:signin', title: 'Sign in' }, { id: 'menu:support', title: 'Contact gym' }],
    );
  }
  if (!action && THANKS_WORDS.has(word)) {
    return ctx.say('You’re welcome 🙂 Send “menu” whenever you need me.');
  }

  await ctx.buttons(
    `Welcome to *${gym.name}* on WhatsApp.\n\nCheck in, see your membership and renew — all from this chat.\n\n*Already a member?* Sign in with your GymFlow app email and password.\n*New here?* See our packages, then create your account.`,
    [
      { id: 'auth:signin', title: 'Sign in' },
      { id: 'menu:renew', title: 'See packages' },
      { id: 'auth:signup', title: 'Create account' },
    ],
    { header: gym.name.slice(0, 60) },
  );
}

async function mainMenu(ctx: Ctx, gym: WhatsAppGym, settings: WhatsAppGymSettings, memberId: string): Promise<void> {
  const [snap, state, name] = await Promise.all([
    membershipSnapshot(ctx.admin, memberId, gym.id),
    visitState(ctx.admin, memberId, gym.id),
    memberName(ctx, memberId),
  ]);
  const first = firstName(name);

  // One line that answers the question most people opened the chat with.
  const summary = state.insideNow
    ? 'You’re checked in right now.'
    : snap.active && snap.daysRemaining !== null
      ? `Your *${snap.planName ?? 'membership'}* has *${snap.daysRemaining} day${snap.daysRemaining === 1 ? '' : 's'}* left.`
      : isPaused(snap.status)
        ? 'Your membership is on hold.'
        : snap.endDate
          ? `Your membership ended on ${fmtDate(snap.endDate)}.`
          : 'You don’t have a membership yet.';

  // Grouped the way people think about a gym visit: what to do at the door,
  // what to do about the membership, and everything else.
  //
  // A contact only recognised by phone number can read a membership but cannot
  // pay or get a door code (both gate on verified_at), so for them the way to
  // prove who they are comes first, above the actions it unlocks.
  const signInFirst: ListSection[] = ctx.contact.verified_at ? [] : [{
    title: 'Your account',
    rows: [{ id: 'menu:account', title: 'Sign in or sign up', description: 'Unlock payments and door codes' }],
  }];
  const can = membersCan(gym);
  const sections: ListSection[] = [
    ...signInFirst,
    {
      title: 'At the gym',
      rows: [
        { id: 'menu:checkin', title: state.insideNow ? 'Check out' : 'Check in', description: state.insideNow ? 'You’re checked in now' : can.useApp && settings.qrCheckinEnabled ? 'Scan the QR at the door' : 'At the front desk' },
        ...(can.useApp ? [{ id: 'menu:code', title: 'Front desk code', description: 'A 6-digit code for reception' }] : []),
      ],
    },
    {
      title: 'Membership',
      rows: [
        { id: 'menu:status', title: 'My membership', description: 'Days left and end date' },
        { id: 'menu:renew', title: snap.active ? 'Renew' : 'Join or renew', description: 'Packages and secure payment' },
      ],
    },
    {
      title: 'More',
      rows: [
        ...(ctx.contact.verified_at ? [{ id: 'menu:account', title: 'My account', description: 'See who’s signed in, or sign out' }] : []),
        can.useApp
          ? { id: 'menu:app', title: 'GymFlow app', description: can.book ? 'Classes, wallet and more' : 'Wallet, check-in and more' }
          : { id: 'menu:app', title: 'Payments and receipts', description: 'See them online' },
        { id: 'menu:site', title: 'Gym website', description: can.book ? 'Hours, classes and directions' : 'Hours, prices and directions' },
        { id: 'menu:support', title: 'Contact the gym', description: settings.supportPhone ?? 'Talk to the front desk' },
      ],
    },
  ];

  await ctx.list(
    `Hi${first ? ` ${first}` : ''} 👋\n\n${summary}\n\nWhat would you like to do?`,
    [],
    'Menu',
    { header: gym.name.slice(0, 60), footer: 'Send “menu” any time', sections },
  );
}

/** What to call them: the name on their account, else the one WhatsApp shows. */
async function memberName(ctx: Ctx, memberId: string): Promise<string | null> {
  const profile = await loadExtra('a member’s name for a WhatsApp reply',
    ctx.admin.from('profiles').select('full_name').eq('id', memberId).maybeSingle());
  return (profile?.data as { full_name: string | null } | null | undefined)?.full_name ?? ctx.contact.display_name;
}

/** First word of a name, for a greeting. Null for anything that isn't a name. */
function firstName(full: string | null | undefined): string | null {
  const word = (full ?? '').trim().split(/\s+/)[0] ?? '';
  return /^\p{L}[\p{L}'’-]{0,23}$/u.test(word) ? word : null;
}

async function statusReply(ctx: Ctx, gym: WhatsAppGym, settings: WhatsAppGymSettings, memberId: string): Promise<void> {
  const [snap, trainer] = await Promise.all([
    membershipSnapshot(ctx.admin, memberId, gym.id), trainerTimeExtra(ctx.admin, gym.id, memberId),
  ]);

  if (!snap.endDate) {
    return ctx.buttons(
      `You don’t have a membership at *${gym.name}* yet.\n\nPick a package to get started.`,
      [{ id: 'menu:renew', title: 'See packages' }, { id: 'menu:support', title: 'Contact gym' }],
    );
  }

  // A frozen membership is not an expired one, and telling a member who asked
  // for a pause that they have "expired" sends them to pay for time they own.
  // That goes for one whose end date passes during the freeze, too: the frozen
  // days are added when it ends.
  if (isPaused(snap.status)) return pausedReply(ctx, gym, snap.freeze?.until);

  if (!snap.active) {
    return ctx.buttons(
      `Your *${gym.name}* membership expired on ${fmtDate(snap.endDate)}.\n\nRenew to start training again.`,
      [{ id: 'menu:renew', title: 'Renew now' }, { id: 'menu:support', title: 'Contact gym' }],
    );
  }

  const days = snap.daysRemaining ?? 0;
  const lines = [
    `*${gym.name}* · Active ✅`,
    '',
    snap.planName ? `Package: ${snap.planName}` : null,
    `${snap.autoRenews ? 'Renews automatically' : 'Ends'}: ${fmtDate(snap.endDate)}`,
    `Days left: *${days}*`,
    trainer ? `Private trainer: ${trainerLine(trainer)}` : null,
    snap.inGracePeriod ? '\nYour last payment didn’t go through, but you can still train until the date above.' : null,
    snap.freeze?.state === 'requested' ? '\nYou asked for a freeze. You can train as usual while the gym decides.' : null,
    snap.freeze?.state === 'booked' ? `\nYour freeze runs from ${fmtDate(snap.freeze.from)} until ${fmtDate(snap.freeze.until)}. You can train as usual until it starts.` : null,
    days <= 7 && !snap.autoRenews ? '\nRenew early and the new days are added after your end date — you don’t lose any.' : null,
  ].filter((line) => line !== null);

  await ctx.buttons(lines.join('\n'), [
    { id: 'menu:checkin', title: 'Check in' },
    { id: 'menu:renew', title: 'Renew' },
    { id: 'menu:menu', title: 'Menu' },
  ]);
}

/**
 * The door. Two ways through it, and neither is "send a message".
 *
 * A WhatsApp message proves someone has a phone, not that they are standing in
 * the building — so this offers the QR at the entrance (a link to /checkin,
 * which opens the camera on arrival; no WhatsApp message can open one itself)
 * or a 6-digit code read out to a human at reception, for a phone without a
 * camera or permission to use it. Both put a physical act between the member
 * and the door.
 *
 * There is deliberately no in-chat "check in here" button. One existed briefly
 * and it made the other two pointless: anyone could log a visit from bed.
 *
 * The other QR route — scanning the door poster with the phone's own camera,
 * which sends `CHECKIN <slug> <token>` back here — is handled by
 * handleQrCheckin and is equally physical: the token comes off the wall.
 */
async function checkinReply(ctx: Ctx, gym: WhatsAppGym, settings: WhatsAppGymSettings, memberId: string): Promise<void> {
  const state = await visitState(ctx.admin, memberId, gym.id);
  const verb = state.insideNow ? 'Check out' : 'Check in';

  // Say it here, not at the door. Without this a member whose membership had
  // lapsed was sent to scan the QR (or fetch a code) and only then refused —
  // standing at reception. Someone already inside is never stopped: they must
  // always be able to check out (checkin.ts#eligibility).
  if (!state.insideNow) {
    const snap = await membershipSnapshot(ctx.admin, memberId, gym.id);
    if (isPaused(snap.status)) return pausedReply(ctx, gym, snap.freeze?.until);
    if (!snap.active) {
      return ctx.buttons(
        snap.endDate
          ? `Your *${gym.name}* membership expired on ${fmtDate(snap.endDate)}, so I can’t check you in yet.\n\nRenew now — it takes a minute — and walk straight in.`
          : `You don’t have a membership at *${gym.name}* yet, so I can’t check you in.\n\nPick a package and walk straight in.`,
        [{ id: 'menu:renew', title: snap.endDate ? 'Renew now' : 'See packages' }, { id: 'menu:support', title: 'Contact gym' }],
      );
    }
  }

  // This gym's plan has no door QR and no codes: the front desk looks them up.
  if (!membersCan(gym).useApp) {
    return ctx.buttons(`${verb} at the ${gym.name} front desk. Give them your name.`, [{ id: 'menu:menu', title: 'Menu' }]);
  }

  // A gym that turned QR check-in off has only the front desk. Sending its
  // members to scan a QR it doesn't use would be a dead end.
  if (!settings.qrCheckinEnabled) {
    return ctx.buttons(
      `${verb} at the ${gym.name} front desk.\n\nTap *Front desk code* and read the code out at reception.`,
      [{ id: 'menu:code', title: 'Front desk code' }, { id: 'menu:menu', title: 'Menu' }],
    );
  }

  // The gym's own subdomain, not settings.appHomeUrl — that one is overridable
  // to a store listing or a branded link, and this has to reach the page that
  // opens the camera.
  const scanUrl = `${gymHomeUrl(gym)}/checkin`;

  await ctx.buttons(
    `*${verb}* by scanning the QR at the door.\n\nOpen your camera:\n${scanUrl}\n\nNo camera? Tap *Front desk code* and read it out at reception.`,
    [
      { id: 'menu:code', title: 'Front desk code' },
      { id: 'menu:menu', title: 'Menu' },
    ],
  );
}

async function codeReply(ctx: Ctx, gym: WhatsAppGym, settings: WhatsAppGymSettings, memberId: string): Promise<void> {
  if (!membersCan(gym).useApp) return checkinReply(ctx, gym, settings, memberId);
  // A code opens the door, so it needs the same proof as paying does. A number
  // that only matched a profile's phone (a recycled SIM, a shared phone, a typo
  // on the member record) could otherwise walk in on someone else's membership.
  if (!ctx.contact.verified_at) return signInToContinue(ctx, 'getting a check-in code');
  const res = await whatsappCheckinCode(ctx.admin, { gym, memberId });
  if (!res.ok) {
    if (res.paused) return pausedReply(ctx, gym, res.until);
    return ctx.buttons(res.error, [{ id: 'menu:renew', title: 'Renew' }, { id: 'menu:support', title: 'Contact gym' }]);
  }
  const minutes = Math.max(1, Math.round((new Date(res.expiresAt).getTime() - Date.now()) / 60_000));
  await ctx.say(
    `Your front desk code:\n\n*${res.code}*\n\nRead it out at reception. It works once and expires in ${minutes} minutes. If you’re already inside, it checks you out.`,
  );
}

/** List rows for one page of packages, with a "More packages" row when more remain. */
function planListRows(plans: PlanOption[], offset: number): ListRow[] {
  const page = planPage(plans, offset);
  const rows: ListRow[] = page.rows.map((p) => ({ id: `plan:${p.id}`, title: p.name, description: `${p.priceLabel} · ${p.periodLabel}` }));
  if (page.nextOffset != null) {
    rows.push({ id: `plans:${page.nextOffset}`, title: 'More packages', description: `${plans.length - page.nextOffset} more to choose from` });
  }
  return rows;
}

async function plansReply(ctx: Ctx, gym: WhatsAppGym, memberId: string, offset = 0): Promise<void> {
  const plans = await planOptions(ctx.admin, gym.id);
  if (plans.length === 0) {
    return ctx.buttons(
      `${gym.name} hasn’t published any packages yet. Please ask the front desk.`,
      [{ id: 'menu:support', title: 'Contact gym' }],
    );
  }

  const snap = await membershipSnapshot(ctx.admin, memberId, gym.id);
  const intro = snap.active && snap.endDate
    ? `Your membership runs to ${fmtDate(snap.endDate)}. A renewal starts the day after.\n\nPick a package:`
    : isPaused(snap.status)
      ? 'Your membership is on hold, and your remaining days are safe. A new package is added after them.\n\nPick a package:'
      : 'Pick a package to get started:';

  await ctx.list(
    offset > 0 ? 'More packages:' : intro,
    planListRows(plans, offset),
    'Packages',
    { header: `${gym.name} packages`, footer: 'Secure payment by Paystack' },
  );
}

const isPaused = isPausedStatus;

async function pausedReply(ctx: Ctx, gym: WhatsAppGym, until: string | null | undefined): Promise<void> {
  await ctx.buttons(
    onHold(gym, until),
    [{ id: 'menu:support', title: 'Contact gym' }, { id: 'menu:menu', title: 'Menu' }],
  );
}

/** The same package list for someone who has not signed in: look, then join. */
async function prospectPlansReply(ctx: Ctx, gym: WhatsAppGym, offset = 0): Promise<void> {
  const plans = await planOptions(ctx.admin, gym.id);
  if (plans.length === 0) {
    return ctx.buttons(
      `${gym.name} hasn’t published its packages here yet. The front desk can tell you the prices.`,
      [{ id: 'menu:support', title: 'Contact gym' }, { id: 'auth:signup', title: 'Create account' }],
    );
  }
  await ctx.list(
    offset > 0 ? 'More packages:' : `Here’s what ${gym.name} offers.\n\nTap a package to join. You’ll create your account first, then pay securely here.`,
    planListRows(plans, offset),
    'Packages',
    { header: `${gym.name} packages`, footer: 'Secure payment by Paystack' },
  );
}

/**
 * A message that isn't text. Each gets the answer that fits what people
 * actually send a gym: a screenshot is nearly always proof of a bank transfer,
 * a voice note is a question we can't hear, a location is "where are you?".
 */
async function mediaReply(ctx: Ctx): Promise<void> {
  const type = ctx.msg.mediaType ?? '';
  const gym = ctx.contact.active_gym_id ? await gymById(ctx.admin, ctx.contact.active_gym_id) : null;
  const settings = gym ? await loadGymWhatsAppSettings(ctx.admin, gym) : null;
  const desk = gym
    ? settings?.supportPhone ? `${gym.name} on ${settings.supportPhone}` : `the ${gym.name} front desk`
    : 'your gym’s front desk';

  if (type === 'image' || type === 'document') {
    return ctx.buttons(
      `I can’t open pictures or files here.\n\nIf that’s proof of a payment or transfer, please show it to ${desk} — they confirm those. Paying with *Renew* in the menu updates your membership automatically, with no proof needed.`,
      [{ id: 'menu:renew', title: 'Renew' }, { id: 'menu:support', title: 'Contact gym' }, { id: 'menu:menu', title: 'Menu' }],
    );
  }
  if (type === 'audio' || type === 'video') {
    return ctx.buttons(
      'I can’t listen to voice notes or watch videos yet. Please type your question, or open the menu.',
      [{ id: 'menu:menu', title: 'Menu' }, { id: 'menu:support', title: 'Contact gym' }],
    );
  }
  if (type === 'location') {
    return ctx.buttons(
      gym
        ? `Thanks. For directions and opening hours, see ${gym.name} online:\n${gymHomeUrl(gym)}`
        : 'Thanks. Send your gym’s code and I’ll point you to its page with directions and opening hours.',
      [{ id: 'menu:menu', title: 'Menu' }],
    );
  }
  return ctx.buttons(
    'I can only read text here. Type what you need, or open the menu.',
    [{ id: 'menu:menu', title: 'Menu' }, { id: 'menu:support', title: 'Contact gym' }],
  );
}

/**
 * The private-trainer add-on, offered as its own step.
 *
 * The plan row is what decides whether the add-on exists and what it costs
 * (lib/plan-addon.ts), so a member can only be offered what their gym actually
 * sells. Plans without one skip straight to checkout rather than asking a
 * question with one real answer.
 */
async function trainerReply(ctx: Ctx, gym: WhatsAppGym, memberId: string, planId: string): Promise<void> {
  const plans = await planOptions(ctx.admin, gym.id);
  const plan = plans.find((p) => p.id === planId);
  if (!plan) {
    return ctx.buttons('That package isn’t available any more.', [{ id: 'menu:renew', title: 'See packages' }]);
  }

  const addon = { trainer_addon_enabled: plan.trainerAddonEnabled, trainer_addon_price: plan.trainerAddonPrice };
  if (!offersTrainer(addon)) return checkoutReply(ctx, gym, memberId, planId, false);

  const extra = trainerAddonPrice(addon);
  // A bundled-free trainer is a perk, not a surcharge — say so rather than
  // printing "+₦0" at someone.
  const priceLine = extra > 0
    ? `A private trainer adds ${fmtNaira(extra)}, so the total is *${fmtNaira(plan.price + extra)}*.`
    : `${gym.name} includes a private trainer with this package at no extra cost.`;

  await ctx.buttons(
    `*${plan.name}* · ${plan.priceLabel} ${plan.periodLabel}\n\n${priceLine}\n\nWould you like a private trainer?`,
    [
      { id: `plan:${planId}:trainer`, title: extra > 0 ? 'Add trainer' : 'Yes, include it' },
      { id: `plan:${planId}:solo`, title: 'Membership only' },
    ],
  );
}

async function checkoutReply(ctx: Ctx, gym: WhatsAppGym, memberId: string, planId: string, withTrainer = false): Promise<void> {
  // memberId alone only proves this number is on file for a profile — that's
  // enough to read membership status, not enough to spend on it (see
  // contacts.ts). A contact only clears this once it's come through the Flow
  // sign-in/sign-up (linkContact sets verified_at); a phone-number auto-match
  // has to prove itself here before Paystack gets involved.
  if (!ctx.contact.verified_at) {
    return ctx.buttons(
      'For your security, please sign in before paying. Use your GymFlow app email and password — you only need to do this once.',
      [{ id: 'auth:signin', title: 'Sign in' }, { id: 'menu:support', title: 'Contact gym' }],
    );
  }

  const { data: profile } = await load(ctx.admin.from('profiles').select('email').eq('id', memberId).maybeSingle());
  const email = (profile as { email: string | null } | null)?.email;
  if (!email) {
    return ctx.say('We need an email address on your account before you can pay. Please ask the front desk to add one.');
  }

  // Read before the checkout is opened, so that a failure here can't leave a
  // payment link behind that nobody was given.
  const snap = await membershipSnapshot(ctx.admin, memberId, gym.id);

  const res = await startWhatsAppCheckout(ctx.admin, {
    gym, contactId: ctx.contact.id, memberId, memberEmail: email, planId, withTrainer,
  });
  if (!res.ok) {
    return ctx.buttons(res.error, [{ id: 'menu:renew', title: 'Try again' }, { id: 'menu:support', title: 'Contact gym' }]);
  }

  // Paying while still inside a paid period is a RENEWAL, and the days stack on
  // the end date instead of starting today (lib/plan-duration.ts#renewalBase).
  // Said before paying, not after: a member who thinks they are buying time that
  // starts now, and finds it starts in three weeks, has been misled by silence.
  const stacking = snap.active && snap.endDate
    ? `\n\nThis is a renewal. The new days start after ${fmtDate(snap.endDate)}, so you don’t lose any.`
    : '';
  const trainerLine = withTrainer ? ' · with private trainer' : '';

  await ctx.say(
    `*${res.planName}*${trainerLine}\nTotal: *${fmtNaira(res.amountKobo / 100)}*${stacking}\n\nPay securely with Paystack:\n${res.url}\n\nI’ll send your receipt here as soon as the payment clears.`,
  );
}

async function appReply(ctx: Ctx, gym: WhatsAppGym, settings: WhatsAppGymSettings): Promise<void> {
  await ctx.say(
    `Open ${gym.name} on GymFlow:\n${settings.appHomeUrl}\n\n${membersCan(gym).book ? 'Book classes, see' : 'See'} your payments and manage your membership. Sign in with the same email and password.`,
  );
}

/**
 * The gym's own website — its branded page, not the member dashboard.
 *
 * Distinct from appReply on purpose: that one sends settings.appHomeUrl, which a
 * gym may point at a store listing or a deep link, and members kept asking for
 * the gym itself. This is always the tenant's own address.
 */
async function siteReply(ctx: Ctx, gym: WhatsAppGym): Promise<void> {
  await ctx.buttons(
    `${gym.name} online:\n${gymHomeUrl(gym)}\n\nOpening hours, ${membersCan(gym).book ? 'classes, ' : ''}packages and directions.`,
    [{ id: 'menu:menu', title: 'Menu' }],
  );
}

/**
 * Who this number is signed in as, and the way back out.
 *
 * WhatsApp has no session to close, so "signed in" here means the contact row
 * is bound to a profile — and until now there was no way to see that or undo
 * it. A shared or resold phone number would have kept reading somebody else's
 * membership with no visible sign of whose.
 */
async function accountReply(ctx: Ctx, gym: WhatsAppGym, memberId: string): Promise<void> {
  const { data } = await load(ctx.admin.from('profiles').select('full_name, email').eq('id', memberId).maybeSingle());
  const profile = data as { full_name: string | null; email: string | null } | null;
  const who = profile?.full_name?.trim() || profile?.email || 'your account';
  // Phone-matched contacts are recognised, not proven — checkoutReply already
  // refuses to spend money on them, so say plainly which footing they are on.
  const proven = Boolean(ctx.contact.verified_at);

  await ctx.buttons(
    [
      `Signed in as *${who}*`,
      profile?.email && profile.email !== who ? profile.email : null,
      '',
      proven
        ? `You can pay and get door codes for ${gym.name} from this chat.`
        : 'We recognised this number from your account. Sign in once with your password to pay and get door codes here.',
    ].filter((line) => line !== null).join('\n'),
    proven
      ? [{ id: 'auth:signout', title: 'Sign out' }, { id: 'menu:menu', title: 'Menu' }]
      : [{ id: 'auth:signin', title: 'Sign in' }, { id: 'auth:signout', title: 'Not me' }, { id: 'menu:menu', title: 'Menu' }],
  );
}

/** Detach this number from the account it was bound to. */
async function signOutReply(ctx: Ctx, gym: WhatsAppGym): Promise<void> {
  await unlinkContact(ctx.admin, ctx.contact);
  ctx.contact.profile_id = null;
  ctx.contact.verified_at = null;
  await ctx.buttons(
    `Signed out. This number is no longer linked to your ${gym.name} account.\n\nYour membership is unchanged — sign back in any time.`,
    [{ id: 'auth:signin', title: 'Sign in' }, { id: 'auth:signup', title: 'Create account' }],
  );
}

async function supportReply(ctx: Ctx, gym: WhatsAppGym, settings: WhatsAppGymSettings): Promise<void> {
  // The GYM's number, not the platform's — a member asking for help wants the
  // people who can actually open the door for them.
  const phone = settings.supportPhone;
  await ctx.say(
    phone
      ? `Talk to *${gym.name}*:\n\n📞 ${phone}\n\nThey can help with freezes, refunds and anything else about your membership.`
      : `Please talk to the *${gym.name}* front desk. They can help with freezes, refunds and anything else about your membership.`,
  );
}

async function handleQrCheckin(ctx: Ctx, slug: string, token: string): Promise<void> {
  const gym = await gymBySlug(ctx.admin, slug);
  const settings = gym ? await loadGymWhatsAppSettings(ctx.admin, gym) : null;
  // The static poster token stops counting once the gym has switched to the
  // live, rotating QR (checkin.ts).
  if (!gym || !settings || !verifyGymQrToken(gym.id, token, { allowStatic: !settings.qrRotating })) {
    return ctx.say(
      settings?.qrRotating
        ? 'That check-in QR has expired. Please scan the live QR on the screen at reception, or send “menu”.'
        : 'That check-in code isn’t valid. Please use the QR at your gym, or send “menu”.',
    );
  }

  // A gym that has switched the WhatsApp channel off has switched this off
  // too. The door QR is handled before the channel check in the main router,
  // so without this a disabled gym kept checking people in over WhatsApp.
  if (!settings.enabled) {
    return ctx.say(`${gym.name} isn’t using WhatsApp for check-in right now. Please check in at the front desk.`);
  }

  if (!settings.qrCheckinEnabled) {
    return ctx.buttons(
      `${gym.name} doesn’t use WhatsApp QR check-in. Get a code for the front desk instead.`,
      [{ id: 'menu:code', title: 'Front desk code' }],
    );
  }

  await switchGym(ctx, gym.id);
  await touchContactGym(ctx.admin, ctx.contact.id, gym.id);

  // Not signed in, or only recognised by phone number: a door scan moves a
  // membership, so it needs the Flow sign-in like a payment does. The scan is
  // remembered for a few minutes so signing in finishes the check-in.
  if (!ctx.contact.profile_id || !ctx.contact.verified_at) {
    ctx.contact.state = await patchState(ctx.admin, ctx.contact, {
      pending: 'qr_checkin', pending_gym_id: gym.id, pending_at: new Date().toISOString(),
    });
    return ctx.buttons(
      ctx.contact.profile_id
        ? `Welcome to *${gym.name}*. Sign in once with your password and I’ll check you straight in.`
        : `Welcome to *${gym.name}*. Sign in and I’ll check you straight in.`,
      ctx.contact.profile_id
        ? [{ id: 'auth:signin', title: 'Sign in' }, { id: 'menu:support', title: 'Contact gym' }]
        : [{ id: 'auth:signin', title: 'Sign in' }, { id: 'auth:signup', title: 'Create account' }],
    );
  }

  return doQrCheckin(ctx, gym, ctx.contact.profile_id);
}

async function doQrCheckin(ctx: Ctx, gym: WhatsAppGym, memberId: string): Promise<void> {
  const res = await whatsappCheckToggle(ctx.admin, { gym, memberId, method: 'whatsapp_qr' });
  if (!res.ok) {
    if (res.paused) return pausedReply(ctx, gym, res.until);
    return ctx.buttons(res.error, [{ id: 'menu:renew', title: 'Renew' }, { id: 'menu:support', title: 'Contact gym' }]);
  }
  if (res.action === 'checked_out') {
    return ctx.say(`✅ Checked out of *${gym.name}*. See you next time.`);
  }
  const tail = res.daysRemaining !== null ? `\n\n${res.daysRemaining} day${res.daysRemaining === 1 ? '' : 's'} left on your membership.` : '';
  await ctx.say(`✅ Checked in at *${gym.name}*. Enjoy your session.${tail}`);
}

/**
 * Finish a door scan that was waiting on sign-in. Returns true when it handled
 * the reply. A stale or other-gym scan is dropped: the member is no longer
 * demonstrably at that door.
 */
async function redeemPendingQr(ctx: Ctx, gym: WhatsAppGym, settings: WhatsAppGymSettings): Promise<boolean> {
  const state = ctx.contact.state ?? {};
  if (state.pending !== 'qr_checkin') return false;
  await clearState(ctx.admin, ctx.contact.id);
  ctx.contact.state = {};
  const at = typeof state.pending_at === 'string' ? Date.parse(state.pending_at) : NaN;
  const fresh = Number.isFinite(at) && Date.now() - at < PENDING_QR_MS;
  if (!fresh || state.pending_gym_id !== gym.id || !settings.qrCheckinEnabled) return false;
  if (!ctx.contact.profile_id || !ctx.contact.verified_at) return false;
  await doQrCheckin(ctx, gym, ctx.contact.profile_id);
  return true;
}

/** The one reply for any action that needs a password-proven contact. */
async function signInToContinue(ctx: Ctx, what: string): Promise<void> {
  await ctx.buttons(
    `For your security, please sign in before ${what}. Use your GymFlow app email and password — you only need to do this once.`,
    [{ id: 'auth:signin', title: 'Sign in' }, { id: 'menu:support', title: 'Contact gym' }],
  );
}

/**
 * Anything the scripted routes didn't recognise.
 *
 * The assistant gets first refusal; when it is off, unconfigured, over budget
 * or simply fails, the member gets the menu. They never see an error about the
 * AI — from their side the channel just works, with or without it.
 */
async function freeText(
  ctx: Ctx,
  gym: WhatsAppGym,
  settings: WhatsAppGymSettings,
  memberId: string,
  text: string,
): Promise<void> {
  if (settings.aiEnabled) {
    const res = await askAssistant(ctx.admin, {
      gym,
      settings,
      memberId,
      memberName: await memberName(ctx, memberId),
      message: text,
    }).catch((e: Error) => {
      console.error('[whatsapp/router] assistant failed:', e.message);
      return null;
    });
    if (res?.ok) {
      await ctx.say(res.text, { kind: 'text', authoredBy: 'ai' });
      return;
    }
  }
  await mainMenu(ctx, gym, settings, memberId);
}
