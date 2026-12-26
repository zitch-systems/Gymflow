// GymFlow-branded mail for the people who RUN gyms: owners, staff, instructors,
// and GymFlow’s own platform admins.
//
// The difference from member mail is who is speaking. Here it is GymFlow —
// billing, credentials, payouts, security — so nothing is dressed in the gym’s
// colours even when the message is about one specific gym. The gym’s NAME still
// appears in nearly every line: an owner may run more than one, and "your payout
// account changed" is useless without saying where.
//
// Every function is a pure function of its arguments: no I/O, no env reads, no
// 'server-only'. Absolute URLs arrive from the caller (platformAppUrl() and
// gymUrl() live on the server side of that fence), which is what lets the test
// suite render these directly.
//
// Escaping is structural, not vigilance-based: gym names, staff names, bank
// names, decline reasons and contact-form bodies all reach these blocks, and all
// of them go through `t` / strong() / link(). `subject` and `preheader` are the
// two plain-text fields — renderEmail escapes them — so they only need the
// one-line guard below.

import {
  bullets, button, callout, code, divider, h1, h2, link, linkLine, naira, p, panel, small, strong, t,
  type EmailContent, type Safe,
} from '../layout';

// ── Shared helpers ───────────────────────────────────────────────────────────

/**
 * Flatten a value to a single line.
 *
 * Subject and preheader are header-shaped fields built from gym- and
 * member-supplied names. A newline pasted into a gym name folds the header at
 * the mail server and truncates the inbox preview — the recipient then never
 * sees the fact the line exists to carry.
 */
function line(s: string): string {
  return s.replace(/\s+/g, ' ').trim();
}

/** First name for a greeting. profiles.full_name is nullable and holds CSV
 *  import junk, so "Hi ," is a real outcome without the fallback. */
function firstName(name: string | null | undefined): string {
  return (name ?? '').trim().split(/\s+/)[0] || 'there';
}

/** Human form of a gym_staff_links.role enum value. 'front_desk' in the middle
 *  of a sentence reads like a leaked database column, and this text is the whole
 *  point of a role-change email. Unknown values pass through rather than
 *  vanishing — a new enum member should degrade to ugly, not to blank. */
const ROLE_LABELS: Record<string, string> = {
  gym_owner: 'Owner',
  owner: 'Owner',
  manager: 'Manager',
  front_desk: 'Front desk',
  accountant: 'Accountant',
  instructor: 'Instructor',
  member: 'Member',
  platform_admin: 'Platform admin',
};

function roleLabel(role: string): string {
  const key = (role ?? '').trim();
  return ROLE_LABELS[key] ?? (key || 'Staff');
}

/** Bank as it appears on a statement. Only ever the last four digits: the full
 *  account number lives in the database and email is not the place to
 *  re-broadcast it. */
function bankLine(bankName: string, last4: string): Safe {
  return t`${bankName} ••••${last4}`;
}

/** Display form of a URL — host and path, no scheme. A subdomain is the thing an
 *  owner reads out to people; "https://" in the middle of a sentence is noise.
 *  The href stays absolute. */
function displayUrl(url: string): string {
  return url.replace(/^https?:\/\//i, '').replace(/\/+$/, '');
}

/** "today" / "tomorrow" / "in 5 days" — a countdown reads as urgency, a raw
 *  integer reads as a merge field that didn’t fire. */
function inDays(days: number): string {
  const n = Math.round(days);
  if (n <= 0) return 'today';
  if (n === 1) return 'tomorrow';
  return `in ${n} days`;
}

// ── Owner / account ──────────────────────────────────────────────────────────

/** Self-serve signup completed: the gym exists, the trial clock is running, and
 *  three things stand between the owner and a working gym. */
export function ownerWelcome(o: {
  ownerName?: string | null;
  gymName: string;
  /** Public tenant URL — https://iron-republic.gymflow.ng */
  gymUrl: string;
  /** Admin console to land in. */
  adminUrl: string;
  /** Already formatted for a Nigerian reader, e.g. '9 August 2026'. */
  trialEndDate: string;
}): EmailContent {
  return {
    subject: line(`${o.gymName} is live on GymFlow`),
    preheader: line(`Your free trial runs to ${o.trialEndDate}. Three things to set up first.`),
    blocks: [
      h1(t`${o.gymName} is live`),
      p(t`Hi ${firstName(o.ownerName)}, your gym is set up. Members can sign up, renew and check in from their phones as soon as you’re ready for them.`),
      panel([
        ['Your gym', t`${o.gymName}`],
        ['Members sign up at', link(displayUrl(o.gymUrl), o.gymUrl)],
        ['Free trial runs to', t`${o.trialEndDate}`],
      ]),
      h2('Do these three first'),
      bullets([
        t`${strong('Add your members')} — bring over the list you already keep. Everyone gets a QR code for check-in.`,
        t`${strong('Set your plans and prices')} — monthly, quarterly, annual, day pass. Whatever you already sell.`,
        t`${strong('Connect Paystack')} — until you do, members can’t renew from their phones and you’re back to chasing transfers.`,
      ]),
      button('Set up your gym', o.adminUrl),
      small('Every feature is on during the trial. Nothing is charged until you pick a plan.'),
    ],
  };
}

/** A superadmin created the gym on the owner’s behalf, so this mail carries the
 *  credentials — which is why it leads with the account and ends on the warning
 *  rather than a feature tour. */
export function ownerGymProvisioned(o: {
  ownerName?: string | null;
  gymName: string;
  /** The address the account signs in with. */
  email: string;
  tempPassword: string;
  signInUrl: string;
  gymUrl?: string | null;
}): EmailContent {
  return {
    subject: line(`Your GymFlow account for ${o.gymName} is ready`),
    preheader: 'Sign in with the temporary password below, then set your own.',
    blocks: [
      h1(t`${o.gymName} is set up`),
      p(t`Hi ${firstName(o.ownerName)}, GymFlow created your gym and an owner account to run it. Sign in with the details below.`),
      panel([
        ['Gym', t`${o.gymName}`],
        ['Sign-in email', t`${o.email}`],
      ], 'Your account'),
      small('Temporary password'),
      code(o.tempPassword),
      callout('warning', t`Change this password the first time you sign in — it has travelled by email, and email is not a safe place for it to stay.`),
      button('Sign in and set your password', o.signInUrl),
      ...(o.gymUrl ? [linkLine('Your member sign-up page', o.gymUrl)] : []),
    ],
  };
}

/** A gym added this person to its team. They may never have heard of GymFlow, so
 *  the mail says who added them, as what, and how to get in. */
export function staffInvite(o: {
  staffName?: string | null;
  gymName: string;
  /** gym_staff_links.role — 'manager' | 'front_desk' | 'accountant' | 'instructor'. */
  role: string;
  email: string;
  /** Single-use set-password link; null when one could not be minted. */
  setPasswordUrl: string | null;
  signInUrl: string;
}): EmailContent {
  const label = roleLabel(o.role);
  return {
    subject: line(`You’ve been added to ${o.gymName} on GymFlow`),
    preheader: line(`Set your password to sign in as ${label.toLowerCase()}.`),
    blocks: [
      h1(t`You’re on the team at ${o.gymName}`),
      p(t`Hi ${firstName(o.staffName)}, ${strong(o.gymName)} added you to their gym on GymFlow as ${strong(label)}. GymFlow is where the gym runs its members, check-ins, classes and payments.`),
      panel([
        ['Gym', t`${o.gymName}`],
        ['Your role', t`${label}`],
        ['Sign-in email', t`${o.email}`],
      ], 'Your account'),
      ...(o.setPasswordUrl
        ? [
          button('Set your password', o.setPasswordUrl),
          callout('info', t`The link works once and expires after about an hour. If it has expired, use “Forgot password?” on the sign-in page with this email address.`),
        ]
        : [
          callout('info', t`To get in, open the sign-in page, choose “Forgot password?” and enter this email address. We’ll send you a link to set your password.`),
          button('Go to sign-in', o.signInUrl),
        ]),
    ],
  };
}

/** A gym asked this person — who already has a GymFlow account — to join its
 *  team. Nothing has changed on their account yet: the link is the yes. */
export function staffInvitePending(o: {
  staffName?: string | null;
  gymName: string;
  /** gym_staff_links.role — 'manager' | 'front_desk' | 'accountant' | 'instructor'. */
  role: string;
  email: string;
  acceptUrl: string;
  expiresInDays: number;
}): EmailContent {
  const label = roleLabel(o.role);
  return {
    subject: line(`${o.gymName} invited you to join their team on GymFlow`),
    preheader: line(`Accept to get ${label.toLowerCase()} access. Nothing changes until you do.`),
    blocks: [
      h1(t`Join the team at ${o.gymName}?`),
      p(t`Hi ${firstName(o.staffName)}, ${strong(o.gymName)} invited your GymFlow account to their team as ${strong(label)}.`),
      panel([
        ['Gym', t`${o.gymName}`],
        ['Role', t`${label}`],
        ['Invited address', t`${o.email}`],
      ], 'Invite'),
      p(t`Sign in with this address and accept to get access. Nothing changes on your account until you do. The link expires ${inDays(o.expiresInDays)}.`),
      button('Review the invite', o.acceptUrl),
      callout('info', t`Not expecting this? Ignore this email and nothing will happen.`),
    ],
  };
}

/** An admin reset this account’s password. The credential handoff and the "was
 *  this you?" question belong in the same message — a reset nobody asked for is
 *  how an account takeover looks from the inside. */
export function staffPasswordReset(o: {
  staffName?: string | null;
  gymName: string;
  email: string;
  tempPassword: string;
  signInUrl: string;
  /** https or mailto: link to support, built by the caller. */
  supportUrl: string;
}): EmailContent {
  return {
    subject: 'Your GymFlow password was reset',
    preheader: 'Sign in with the temporary password below, then choose your own.',
    blocks: [
      h1('Your password was reset'),
      p(t`Hi ${firstName(o.staffName)}, an admin at ${strong(o.gymName)} reset the password on your GymFlow account. Your old one no longer works.`),
      panel([
        ['Gym', t`${o.gymName}`],
        ['Sign-in email', t`${o.email}`],
      ]),
      small('Temporary password'),
      code(o.tempPassword),
      button('Sign in and set a new password', o.signInUrl),
      callout('danger', t`Change this password as soon as you’re in. If you didn’t ask for the reset, ${link('contact support', o.supportUrl)} now — someone else may be trying to get into your account.`),
    ],
  };
}

/** Access at one gym switched on or off. Deactivation is the one people query,
 *  so it says plainly what survives: the account, and the data. */
export function staffAccessChanged(o: {
  staffName?: string | null;
  gymName: string;
  active: boolean;
  signInUrl?: string | null;
}): EmailContent {
  if (o.active) {
    return {
      subject: line(`Your access to ${o.gymName} is back on`),
      preheader: 'Sign in with the password you already use — nothing has changed there.',
      blocks: [
        h1('Your access is back on'),
        p(t`Hi ${firstName(o.staffName)}, ${strong(o.gymName)} switched your access back on. Everything you could see and do before is there again.`),
        ...(o.signInUrl ? [button('Sign in to GymFlow', o.signInUrl)] : []),
      ],
    };
  }
  return {
    subject: line(`Your access to ${o.gymName} has been turned off`),
    preheader: 'Your account still exists — it just no longer opens that gym.',
    blocks: [
      h1('Your access has been turned off'),
      p(t`Hi ${firstName(o.staffName)}, ${strong(o.gymName)} turned off your access to their gym on GymFlow. You can still sign in, but the gym’s members, classes and payments are no longer yours to open.`),
      p('Your account and anything you recorded stay exactly as they are. If this looks like a mistake, speak to the gym owner — access is theirs to switch back on.'),
    ],
  };
}

/** Role changed at a gym. The old → new pair is the message: a demotion someone
 *  discovers by finding a page missing is a support ticket. */
export function staffRoleChanged(o: {
  staffName?: string | null;
  gymName: string;
  previousRole: string;
  newRole: string;
  signInUrl?: string | null;
}): EmailContent {
  const now = roleLabel(o.newRole);
  return {
    subject: line(`Your role at ${o.gymName} is now ${now.toLowerCase()}`),
    preheader: 'What you can open in the admin console changes with it.',
    blocks: [
      h1('Your role changed'),
      p(t`Hi ${firstName(o.staffName)}, ${strong(o.gymName)} changed your role on GymFlow. What you can see and do in the admin console follows the new one.`),
      panel([
        ['Gym', t`${o.gymName}`],
        ['Was', t`${roleLabel(o.previousRole)}`],
        ['Now', t`${now}`],
      ]),
      ...(o.signInUrl ? [button('Open your dashboard', o.signInUrl)] : []),
      small('If that role looks wrong, the gym owner can change it back.'),
    ],
  };
}

// ── Platform billing (the gym pays GymFlow) ──────────────────────────────────

/** Receipt for a platform subscription charge. This email IS the paper trail —
 *  the reference is what reconciles it against Paystack. */
export function subscriptionReceipt(o: {
  gymName: string;
  amountNaira: number;
  /** Plan display name — 'Starter' | 'Growth' | 'Scale'. */
  tier: string;
  /** Formatted date the charge went through. */
  paidDate: string;
  /** Formatted date the paid period runs to. */
  periodEnd: string;
  /** Paystack transaction reference. */
  reference: string;
  billingUrl: string;
}): EmailContent {
  return {
    subject: line(`${naira(o.amountNaira).text} received for ${o.gymName}`),
    preheader: line(`${o.tier} plan · paid through ${o.periodEnd}. This email is your receipt.`),
    blocks: [
      h1('Payment received'),
      p(t`Your ${strong(o.tier)} plan for ${strong(o.gymName)} is paid. Nothing to do — this is just the receipt.`),
      panel([
        ['Gym', t`${o.gymName}`],
        ['Plan', t`${o.tier}`],
        ['Amount', naira(o.amountNaira)],
        ['Paid on', t`${o.paidDate}`],
        ['Paid through', t`${o.periodEnd}`],
        ['Reference', t`${o.reference}`],
      ], 'Receipt'),
      button('See your billing history', o.billingUrl),
      small('Keep this email for your records. Every charge on the gym is listed in billing.'),
    ],
  };
}

/** The card was declined. Says what happens, and by when — a past-due gym that
 *  doesn’t know its deadline finds out when the console locks. */
export function subscriptionPastDue(o: {
  gymName: string;
  amountNaira: number;
  tier: string;
  /** Formatted date of the failed attempt. */
  attemptedDate: string;
  /** Formatted date access is kept until — the end of the paid period. */
  graceEndDate: string;
  billingUrl: string;
}): EmailContent {
  return {
    subject: line(`Your GymFlow payment for ${o.gymName} didn’t go through`),
    preheader: line(`Pay by ${o.graceEndDate} and nothing changes.`),
    blocks: [
      h1('Your payment failed'),
      p(t`The ${naira(o.amountNaira)} charge for ${strong(o.gymName)} was declined on ${o.attemptedDate}. Usually it’s an expired card or a daily limit, not the money.`),
      panel([
        ['Gym', t`${o.gymName}`],
        ['Plan', t`${o.tier}`],
        ['Amount due', naira(o.amountNaira)],
        ['Last tried', t`${o.attemptedDate}`],
      ]),
      callout('warning', t`Your admin console stays open until ${strong(o.graceEndDate)}. After that it locks until a payment goes through. Nothing is deleted, and your members keep their access either way.`),
      p('The card isn’t tried again before your next billing date. Open Billing, choose your plan and pay, with the same card or another one.'),
      button('Pay now', o.billingUrl),
      small('Already paid? Ignore this — a charge can take a few minutes to land.'),
    ],
  };
}

/** Subscription cancelled. Leads with what they keep, because the fear is that
 *  cancelling deleted the gym. */
export function subscriptionCancelled(o: {
  gymName: string;
  /** Formatted date paid access runs to. */
  accessEndDate: string;
  billingUrl: string;
}): EmailContent {
  return {
    subject: line(`Your GymFlow subscription for ${o.gymName} is cancelled`),
    preheader: line(`You keep everything until ${o.accessEndDate}. Nothing is deleted.`),
    blocks: [
      h1('Your subscription is cancelled'),
      p(t`${strong(o.gymName)} won’t be charged again. You’ve already paid through ${strong(o.accessEndDate)}, so the admin console, check-in and reminders all keep running until then.`),
      panel([
        ['Gym', t`${o.gymName}`],
        ['Access runs until', t`${o.accessEndDate}`],
        ['Next charge', 'None'],
      ]),
      p('After that date the console locks, but your members, check-in history, plans and payments stay where they are. Start the subscription again and everything is exactly as you left it.'),
      button('Restart your subscription', o.billingUrl),
      small('Cancelled by mistake, or something went wrong? Reply to this email — a person reads it.'),
    ],
  };
}

/** Trial running out. What each plan keeps is the whole message: the trial has
 *  everything in Growth, so an owner who picks Starter has to know what goes. */
export function trialEnding(o: {
  gymName: string;
  daysLeft: number;
  /** Formatted date the trial ends. */
  trialEndDate: string;
  /** Its members can still use their app if no plan is picked. */
  keepsMemberApp: boolean;
  /** It joined early enough for its Starter plan to include the member app
   *  (gyms.legacy_full_access). */
  earlyGym: boolean;
  billingUrl: string;
}): EmailContent {
  const when = inDays(o.daysLeft);
  return {
    subject: line(`Your GymFlow trial for ${o.gymName} ends ${when}`),
    preheader: 'Pick a plan to keep your gym running on GymFlow.',
    blocks: [
      h1(t`Your trial ends ${when}`),
      p(t`The free trial on ${strong(o.gymName)} runs to ${strong(o.trialEndDate)}. Until then you have everything in Growth.`),
      h2('What each plan keeps'),
      bullets([
        t`${strong('Growth')} keeps everything you have now.`,
        t`${strong('Starter')} keeps the admin console, unlimited members, Paystack subscriptions${o.earlyGym
          ? ', email reminders, the member app, check-in, the instructor portal, WhatsApp and the AI assistant'
          : ' and email reminders'}.`,
      ]),
      h2(t`If you haven’t picked one by ${o.trialEndDate}`),
      bullets([
        t`The admin console locks${o.keepsMemberApp ? '' : ', and your members can’t use their app'}.`,
        t`Every member, check-in, class booking and payment record stays. Nothing is deleted, ever.`,
      ]),
      button('Choose your plan', o.billingUrl),
      small('Every plan is month to month. Change tier or stop whenever your gym does.'),
    ],
  };
}

/** The trial is over and the console is locked. Short by design: the only useful
 *  action is choosing a plan. */
export function trialEnded(o: {
  gymName: string;
  /** Formatted date the trial ended. Optional — recency is what matters. */
  trialEndDate?: string | null;
  /** As in trialEnding. */
  keepsMemberApp: boolean;
  billingUrl: string;
}): EmailContent {
  const locked = `The admin console is locked until you’re on a plan${o.keepsMemberApp ? '' : ', and your members can’t use their app'}.`;
  return {
    subject: line(`Your GymFlow trial for ${o.gymName} has ended`),
    preheader: 'Your data is untouched. Pick a plan to open the console again.',
    blocks: [
      h1('Your trial has ended'),
      p(o.trialEndDate
        ? t`The free trial on ${strong(o.gymName)} finished on ${strong(o.trialEndDate)}. ${locked}`
        : t`The free trial on ${strong(o.gymName)} has finished. ${locked}`),
      p('Nothing has been deleted. Your members, check-in history, plans and payments are exactly where you left them, and they come straight back the moment you pick a plan.'),
      button('Choose your plan', o.billingUrl),
      small('Not sure which tier fits? Reply to this email with your member count and get a straight recommendation.'),
    ],
  };
}

// ── Payouts (money movement) ─────────────────────────────────────────────────

/** An instructor asked to be paid. Goes to owners and managers, because money
 *  only moves after one of them approves it. */
export function payoutRequested(o: {
  gymName: string;
  instructorName: string;
  amountNaira: number;
  bankName: string;
  last4: string;
  /** Formatted date of the request. */
  requestedDate?: string | null;
  payoutsUrl: string;
}): EmailContent {
  return {
    subject: line(`${o.instructorName} requested a ${naira(o.amountNaira).text} payout at ${o.gymName}`),
    preheader: 'Approve it and the transfer goes out through Paystack.',
    blocks: [
      h1('A payout is waiting for you'),
      p(t`${strong(o.instructorName)} requested a payout of ${naira(o.amountNaira)} from ${strong(o.gymName)}. It sits in your payouts page until an owner or manager approves it.`),
      panel([
        ['Instructor', t`${o.instructorName}`],
        ['Amount', naira(o.amountNaira)],
        ['Their bank', bankLine(o.bankName, o.last4)],
        ['Requested', t`${o.requestedDate ?? ''}`],
        ['Gym', t`${o.gymName}`],
      ], 'Payout request'),
      button('Review the payout', o.payoutsUrl),
      small('Nothing is sent until someone approves it.'),
    ],
  };
}

/** Transfer initiated at Paystack — money in flight, not yet landed. Setting the
 *  expectation here is what stops "you said you paid me" an hour later. */
export function payoutSent(o: {
  instructorName?: string | null;
  gymName: string;
  amountNaira: number;
  bankName: string;
  last4: string;
  /** Paystack transfer reference. */
  reference: string;
  earningsUrl: string;
}): EmailContent {
  return {
    subject: line(`${naira(o.amountNaira).text} is on its way to your bank`),
    preheader: line(`Sent by ${o.gymName}. Most banks land it within minutes.`),
    blocks: [
      h1(t`${naira(o.amountNaira)} is on the way`),
      p(t`Hi ${firstName(o.instructorName)}, ${strong(o.gymName)} sent your payout. It’s with Paystack now, heading to your account.`),
      panel([
        ['Amount', naira(o.amountNaira)],
        ['To', bankLine(o.bankName, o.last4)],
        ['From', t`${o.gymName}`],
        ['Reference', t`${o.reference}`],
      ], 'Payout'),
      p('Most transfers land within minutes. A slow bank can take a few hours — you’ll get another email the moment it clears.'),
      button('See your earnings', o.earningsUrl),
    ],
  };
}

/** Paystack confirmed the transfer settled. The one email an instructor actually
 *  wants, so it says the amount and gets out of the way. */
export function payoutCompleted(o: {
  instructorName?: string | null;
  gymName: string;
  amountNaira: number;
  bankName?: string | null;
  last4?: string | null;
  /** Formatted date it settled. */
  paidDate?: string | null;
  reference?: string | null;
  earningsUrl: string;
}): EmailContent {
  const bank = o.bankName && o.last4 ? bankLine(o.bankName, o.last4) : '';
  return {
    subject: line(`${naira(o.amountNaira).text} has landed in your account`),
    preheader: line(`Paid by ${o.gymName}. Nothing to do.`),
    blocks: [
      h1('Your payout has landed'),
      p(t`Hi ${firstName(o.instructorName)}, your ${naira(o.amountNaira)} payout from ${strong(o.gymName)} is in your bank account.`),
      panel([
        ['Amount', naira(o.amountNaira)],
        ['To', bank],
        ['Paid on', t`${o.paidDate ?? ''}`],
        ['Reference', t`${o.reference ?? ''}`],
      ], 'Payout'),
      button('See your earnings', o.earningsUrl),
      small('Keep this email as your record of the payment.'),
    ],
  };
}

/** The transfer bounced. The reason and the retry path both matter — an
 *  instructor who thinks the money vanished calls the gym, not the bank. */
export function payoutFailed(o: {
  instructorName?: string | null;
  gymName: string;
  amountNaira: number;
  /** Our own sentence about what happened (lib/transfer-fulfill.ts). */
  reason: string;
  bankName?: string | null;
  last4?: string | null;
  payoutSettingsUrl: string;
}): EmailContent {
  const bank = o.bankName && o.last4 ? bankLine(o.bankName, o.last4) : '';
  return {
    subject: line(`Your ${naira(o.amountNaira).text} payout didn’t go through`),
    preheader: line(`You’re still owed the full amount. ${o.gymName} can send it again.`),
    blocks: [
      h1('Your payout didn’t go through'),
      p(t`Hi ${firstName(o.instructorName)}, the ${naira(o.amountNaira)} from ${strong(o.gymName)} didn’t reach your bank account. Nothing is lost: you’re still owed the full amount.`),
      panel([
        ['Amount', naira(o.amountNaira)],
        ['To', bank],
        ['What happened', t`${o.reason}`],
      ]),
      callout('warning', t`Check the account above. If it’s wrong, correct your bank details, then ask ${o.gymName} to decline this request so you can make a new one. Sending this one again would use the same account.`),
      p(t`If the account is right, ${strong(o.gymName)} can send it again from their payouts page.`),
      button('Check your payout details', o.payoutSettingsUrl),
    ],
  };
}

/** A payout request the gym declined. The staff note is the whole content — an
 *  unexplained rejection is a conversation the gym has to have anyway. */
export function payoutRejected(o: {
  instructorName?: string | null;
  gymName: string;
  amountNaira: number;
  /** Staff’s note on the rejection. Free text — rendered escaped. */
  note?: string | null;
  earningsUrl: string;
}): EmailContent {
  const note = (o.note ?? '').trim();
  return {
    subject: line(`Your ${naira(o.amountNaira).text} payout request was declined`),
    preheader: 'Your earnings stay in your balance — you can ask again.',
    blocks: [
      h1('Your payout request was declined'),
      p(t`Hi ${firstName(o.instructorName)}, ${strong(o.gymName)} declined your request for ${naira(o.amountNaira)}.`),
      ...(note ? [callout('info', t`Note from ${o.gymName}: ${note}`)] : []),
      p('Nothing has been taken from your balance. The earnings are still there, and you can request the payout again once you and the gym agree on it.'),
      button('See your earnings', o.earningsUrl),
    ],
  };
}

/** Which change happened to a gym’s payout destination. Same vocabulary as
 *  lib/payout-alerts.ts so the audit trail and the email agree. */
export type PayoutAccountAction = 'added' | 'activated' | 'removed' | 'recreated';

const PAYOUT_ACTION: Record<PayoutAccountAction, { subject: string; heading: string; sentence: string }> = {
  added: {
    subject: 'A new payout account was added at',
    heading: 'A payout account was added',
    sentence: 'added a payout account to',
  },
  activated: {
    subject: 'Your payouts now go to a different account at',
    heading: 'Your payout account changed',
    sentence: 'made this the active payout account for',
  },
  removed: {
    subject: 'A payout account was removed at',
    heading: 'A payout account was removed',
    sentence: 'removed a payout account from',
  },
  // Automated: the reconciliation sweep found the stored subaccount code no
  // longer resolving at Paystack and minted a replacement. No human acted, so
  // actorName renders as GymFlow's own system rather than "a staff member" —
  // see alertGymPayoutChanged's null-actorId branch.
  recreated: {
    subject: 'Your payout account was automatically reconnected at',
    heading: 'Your payout account was reconnected',
    sentence: 'reconnected the Paystack payout account for',
  },
};

/**
 * Owners: the gym’s payout destination changed.
 *
 * This is a security mail, not a notification. The payout account is where every
 * naira a member pays eventually settles, so a hijacked staff session that got
 * past re-auth has to surface somewhere the owner reads — which is why it ends
 * on the danger callout rather than a dashboard link.
 */
export function payoutAccountChanged(o: {
  gymName: string;
  action: PayoutAccountAction;
  bankName: string;
  last4: string;
  /** Display name of whoever made the change. */
  actorName: string;
  /** Formatted date/time of the change. */
  changedAt?: string | null;
  /** https or mailto: link to support, built by the caller. */
  supportUrl: string;
  payoutSettingsUrl?: string | null;
}): EmailContent {
  const copy = PAYOUT_ACTION[o.action];
  return {
    subject: line(`${copy.subject} ${o.gymName}`),
    preheader: line(`${o.bankName} ••••${o.last4} · changed by ${o.actorName}.`),
    blocks: [
      h1(copy.heading),
      p(t`${strong(o.actorName)} ${copy.sentence} ${strong(o.gymName)}. Money from your members settles into whichever account is active, so every owner is told when this changes.`),
      panel([
        ['Gym', t`${o.gymName}`],
        ['Bank', bankLine(o.bankName, o.last4)],
        ['Changed by', t`${o.actorName}`],
        ['When', t`${o.changedAt ?? ''}`],
      ], 'The change'),
      ...(o.payoutSettingsUrl ? [linkLine('Review your payout settings', o.payoutSettingsUrl)] : []),
      callout('danger', t`If this wasn’t you, ${link('contact support', o.supportUrl)} now — someone may have access to a staff account at your gym.`),
    ],
  };
}

/**
 * Instructors: their own payout bank changed.
 *
 * Same posture as payoutAccountChanged and for the same reason — this is the
 * account their earnings land in, and the person best placed to spot a change
 * they didn’t make is the one being paid.
 */
export function instructorBankChanged(o: {
  instructorName?: string | null;
  gymName: string;
  bankName: string;
  last4: string;
  /** https or mailto: link to support, built by the caller. */
  supportUrl: string;
  payoutSettingsUrl?: string | null;
}): EmailContent {
  return {
    subject: 'Your payout account was changed',
    preheader: line(`Future payouts from ${o.gymName} go to ${o.bankName} ••••${o.last4}.`),
    blocks: [
      h1('Your payout account was changed'),
      p(t`Hi ${firstName(o.instructorName)}, the bank details your earnings from ${strong(o.gymName)} are paid into have been updated. Every payout from here goes to the account below.`),
      panel([
        ['Bank', bankLine(o.bankName, o.last4)],
        ['Gym', t`${o.gymName}`],
      ], 'Where your money goes'),
      ...(o.payoutSettingsUrl ? [linkLine('Check your payout details', o.payoutSettingsUrl)] : []),
      callout('danger', t`If this wasn’t you, ${link('contact support', o.supportUrl)} now — someone with access to your account could be redirecting your earnings.`),
    ],
  };
}

/** Platform review of a gym’s payout account. A rejection without the reason
 *  just produces a resubmission of the same thing. */
export function payoutAccountReviewed(o: {
  gymName: string;
  approved: boolean;
  bankName?: string | null;
  last4?: string | null;
  /** Why it was rejected — or a note on the approval. Free text, escaped. */
  reason?: string | null;
  payoutSettingsUrl: string;
}): EmailContent {
  const bank = o.bankName && o.last4 ? bankLine(o.bankName, o.last4) : '';
  const reason = (o.reason ?? '').trim();

  if (o.approved) {
    return {
      subject: line(`Your payout account for ${o.gymName} is approved`),
      preheader: 'Member payments now settle straight into it.',
      blocks: [
        h1('Your payout account is approved'),
        p(t`The payout account for ${strong(o.gymName)} passed review. Member payments now settle into it on Paystack’s normal schedule, minus the platform commission.`),
        panel([
          ['Gym', t`${o.gymName}`],
          ['Bank', bank],
          ['Status', 'Approved'],
        ]),
        ...(reason ? [callout('info', t`Note: ${reason}`)] : []),
        button('See your payout settings', o.payoutSettingsUrl),
      ],
    };
  }

  return {
    subject: line(`Your payout account for ${o.gymName} wasn’t approved`),
    preheader: 'Fix the detail below and send it again — payouts are paused until then.',
    blocks: [
      h1('Your payout account wasn’t approved'),
      p(t`The payout account submitted for ${strong(o.gymName)} didn’t pass review, so payouts stay paused until a valid one is in place.`),
      panel([
        ['Gym', t`${o.gymName}`],
        ['Bank', bank],
        ['Status', 'Not approved'],
      ]),
      callout('warning', reason
        ? t`Why: ${reason}`
        : t`The most common cause is a mismatch between the account name and the registered business name.`),
      button('Submit new payout details', o.payoutSettingsUrl),
    ],
  };
}

// ── Gym ops ──────────────────────────────────────────────────────────────────

/** A member asked to freeze their membership. Goes to staff because the request
 *  sits in 'pause_requested' until a human decides. */
export function freezeRequested(o: {
  gymName: string;
  memberName: string;
  /** Formatted dates of the requested window. */
  startDate: string;
  endDate: string;
  /** The member’s own words. Free text, escaped. */
  reason?: string | null;
  /** Where staff approve or decline it. */
  reviewUrl: string;
}): EmailContent {
  const reason = (o.reason ?? '').trim();
  return {
    subject: line(`${o.memberName} asked to freeze their membership`),
    preheader: line(`${o.startDate} to ${o.endDate}. It waits on your decision.`),
    blocks: [
      h1('A freeze request needs a decision'),
      p(t`${strong(o.memberName)} asked to pause their membership at ${strong(o.gymName)}. Nothing changes on their account until you approve or decline it.`),
      panel([
        ['Member', t`${o.memberName}`],
        ['Freeze from', t`${o.startDate}`],
        ['Resume on', t`${o.endDate}`],
        ['Gym', t`${o.gymName}`],
      ], 'Freeze request'),
      ...(reason ? [callout('info', t`Their reason: ${reason}`)] : []),
      p('Approving credits the paused days back onto their membership when it resumes — a freeze delays the end date, it doesn’t cost them time.'),
      button('Review the request', o.reviewUrl),
    ],
  };
}

/** A member's payment went back to them. Refunds aren't made in GymFlow, so without this
 *  the gym would only see money leave its account. */
export function paymentRefunded(o: {
  gymName: string;
  memberName: string;
  /** What went back this time, and what the payment was. */
  amountNaira: number;
  paidNaira: number;
  planName: string;
  paidOn: string | null;
  reference: string | null;
  /** The member's bank took the money back after a dispute. */
  dispute: boolean;
  /** What it did to the membership, in one sentence. */
  membership: string;
  trainer: string | null;
  memberUrl: string;
}): EmailContent {
  const amount = naira(o.amountNaira);
  return {
    subject: line(`Refunded · ${amount.text} to ${o.memberName}`),
    preheader: line(o.membership),
    blocks: [
      h1('A payment was refunded'),
      o.dispute
        ? p(t`${strong(o.memberName)} disputed a payment to ${strong(o.gymName)}, and their bank took back ${amount}.`)
        : p(t`${amount} that ${strong(o.memberName)} paid ${strong(o.gymName)} was refunded to them.`),
      p(t`${strong(o.membership)}`),
      panel([
        ['Member', t`${o.memberName}`],
        ['Refunded', o.amountNaira < o.paidNaira ? t`${amount} of ${naira(o.paidNaira)}` : amount],
        ['Plan', t`${o.planName}`],
        ['Private trainer', t`${o.trainer}`],
        ['Paid on', t`${o.paidOn}`],
        ['Reference', t`${o.reference}`],
      ], 'Refund'),
      button('See their membership', o.memberUrl),
    ],
  };
}

/** A member paid for a private trainer and nobody trains them yet. The add-on is sold
 *  without naming a person, so this is how the gym learns there is someone to choose. */
export function trainerNeeded(o: {
  gymName: string;
  memberName: string;
  /** Formatted first and last day of the time they paid for. */
  startDate: string;
  endDate: string;
  /** The member’s page, where staff choose the trainer. */
  memberUrl: string;
}): EmailContent {
  return {
    subject: line(`Choose a trainer for ${o.memberName}`),
    preheader: line(`They paid for a private trainer at ${o.gymName}, until ${o.endDate}.`),
    blocks: [
      h1('A member needs a trainer'),
      p(t`${strong(o.memberName)} paid for a private trainer at ${strong(o.gymName)}, and nobody trains them yet.`),
      panel([
        ['Member', t`${o.memberName}`],
        ['Trainer from', t`${o.startDate}`],
        ['Until', t`${o.endDate}`],
        ['Gym', t`${o.gymName}`],
      ], 'Private trainer'),
      p('Choose one on their page, and we’ll tell them both.'),
      button('Choose a trainer', o.memberUrl),
    ],
  };
}

/** A coach was matched with a member who paid for a private trainer. */
export function newPrivateClient(o: {
  gymName: string;
  coachName: string | null;
  memberName: string;
  /** Formatted first and last day with this client. */
  startDate: string;
  endDate: string;
  /** The client’s page in the coach’s own area. */
  clientUrl: string;
}): EmailContent {
  return {
    subject: line(`New client: ${o.memberName}`),
    preheader: line(`You train them at ${o.gymName} until ${o.endDate}.`),
    blocks: [
      h1('You have a new client'),
      p(t`Hi ${firstName(o.coachName)},`),
      p(t`${strong(o.gymName)} chose you as the private trainer for ${strong(o.memberName)}.`),
      panel([
        ['Client', t`${o.memberName}`],
        ['From', t`${o.startDate}`],
        ['Until', t`${o.endDate}`],
        ['Gym', t`${o.gymName}`],
      ], 'Private trainer'),
      p('Their phone number and email are on their page, so you can agree when to train.'),
      button('See your client', o.clientUrl),
    ],
  };
}

/** Platform commission on member payments changed. Contractual, so it states the
 *  old rate, the new rate and the date the switch happens. */
export function commissionChanged(o: {
  gymName: string;
  /** Previous percentage, when there was one. */
  previousPct?: number | null;
  newPct: number;
  /** Formatted date the new rate applies from. */
  effectiveDate: string;
  billingUrl?: string | null;
}): EmailContent {
  return {
    subject: line(`Your GymFlow commission is now ${o.newPct}%`),
    preheader: line(`Effective ${o.effectiveDate} on ${o.gymName}. Payments settled before then keep the old rate.`),
    blocks: [
      h1('Your commission rate is changing'),
      p(t`From ${strong(o.effectiveDate)}, GymFlow keeps ${strong(`${o.newPct}%`)} of each member payment at ${strong(o.gymName)}. The rest settles into your bank as it does today.`),
      panel([
        ['Gym', t`${o.gymName}`],
        ['Was', o.previousPct == null ? '' : t`${o.previousPct}%`],
        ['Now', t`${o.newPct}%`],
        ['Effective', t`${o.effectiveDate}`],
      ], 'Commission'),
      p('Anything that settled before that date keeps the old rate. Your subscription price is separate and hasn’t changed.'),
      ...(o.billingUrl ? [button('See your billing', o.billingUrl)] : []),
      small('Think this is wrong? Reply to this email — a person reads it.'),
    ],
  };
}

// ── Platform admin + support ─────────────────────────────────────────────────

/** Contact-form submission, to GymFlow’s own alert inbox. Built for triage:
 *  who, from where, how urgent, then the message itself. */
export function contactReceived(o: {
  name: string;
  email: string;
  gymName?: string | null;
  topic: string;
  message: string;
  /** support_tickets.priority — 'high' | 'normal' | … */
  priority: string;
  /** Superadmin support page for the ticket. */
  ticketUrl?: string | null;
}): EmailContent {
  // One paragraph per line the sender typed. HTML collapses newlines, so a
  // pasted message would otherwise arrive as one unreadable block — which is
  // exactly the mail someone has to read carefully.
  const lines = o.message.split(/\r?\n+/).map((l) => l.trim()).filter(Boolean);
  const body = lines.length ? lines.map((l) => p(t`${l}`)) : [small('(no message)')];

  return {
    subject: line(`${o.topic} · ${o.name}${o.gymName ? ` · ${o.gymName}` : ''}`),
    preheader: line(`${o.priority} priority · reply to ${o.email}`),
    blocks: [
      h1('New message from the contact form'),
      panel([
        ['From', t`${o.name}`],
        ['Email', link(o.email, `mailto:${o.email}`)],
        ['Gym', t`${o.gymName ?? ''}`],
        ['Topic', t`${o.topic}`],
        ['Priority', t`${o.priority}`],
      ]),
      h2('Message'),
      ...body,
      divider(),
      linkLine(`Reply to ${o.name}`, `mailto:${o.email}`),
      ...(o.ticketUrl ? [button('Open the ticket', o.ticketUrl)] : []),
    ],
  };
}

/** Acknowledgement to whoever filled the form. Its only job is to stop them
 *  wondering whether the form worked. */
export function contactAck(o: {
  name?: string | null;
  topic: string;
  /** How long a reply takes, in words — 'one working day'. */
  responseTime: string;
  pricingUrl?: string | null;
}): EmailContent {
  return {
    subject: 'Your message reached GymFlow',
    preheader: line(`A person reads every one of these. Expect a reply within ${o.responseTime}.`),
    blocks: [
      h1('Your message came through'),
      p(t`Hi ${firstName(o.name)}, thanks for writing in about ${strong(o.topic)}. A person reads every message that comes through that form — no bots, no ticket maze.`),
      p(t`Expect a reply within ${strong(o.responseTime)}. If something changes in the meantime, reply to this email and it lands in the same inbox.`),
      ...(o.pricingUrl ? [linkLine('See what GymFlow costs', o.pricingUrl)] : []),
    ],
  };
}

/** A Paystack charge settled for less than the plan costs, to GymFlow’s alert
 *  inbox. Fulfilment already decided what to do with it (see lib/paystack-fulfill)
 *  — this is the human-readable half of that audit trail. */
export function underpaymentAlert(o: {
  /** Paystack transaction reference. */
  reference: string;
  gymName?: string | null;
  /** Who paid, when it’s a member charge. */
  payerName?: string | null;
  expectedNaira: number;
  receivedNaira: number;
  /** One sentence on what the fulfilment code did with it. */
  handled: string;
  /** Deep link to the transaction on Paystack. */
  paystackUrl?: string | null;
}): EmailContent {
  const shortfall = Math.max(0, o.expectedNaira - o.receivedNaira);
  return {
    subject: line(`Underpayment on ${o.reference} · short by ${naira(shortfall).text}`),
    preheader: line(`Expected ${naira(o.expectedNaira).text}, received ${naira(o.receivedNaira).text}.`),
    blocks: [
      h1('A charge came in short'),
      p(t`Paystack settled ${naira(o.receivedNaira)} against a charge that should have been ${naira(o.expectedNaira)} — short by ${naira(shortfall)}.`),
      panel([
        ['Reference', t`${o.reference}`],
        ['Gym', t`${o.gymName ?? ''}`],
        ['Payer', t`${o.payerName ?? ''}`],
        ['Expected', naira(o.expectedNaira)],
        ['Received', naira(o.receivedNaira)],
        ['Short by', naira(shortfall)],
      ], 'Transaction'),
      h2('What was done'),
      p(t`${o.handled}`),
      ...(o.paystackUrl ? [linkLine('Open the transaction on Paystack', o.paystackUrl)] : []),
      small('Refund-window arbitrage looks exactly like this, so check the payer’s recent charges before writing it off.'),
    ],
  };
}

/**
 * A gym's scheduled data backup is ready.
 *
 * Leads with what is in the file and where it lives. The archive carries PII
 * and signatures, so the email is deliberately only a pointer to
 * the authenticated console rather than another stored copy of the data.
 *
 * Says plainly that card and bank details are absent. Someone receiving a file
 * called "backup" containing their members will reasonably wonder whether it
 * also carries payment credentials, and the answer being "no" is worth a line.
 */
export function gymBackupReady(o: {
  ownerName?: string | null;
  gymName: string;
  /** Already formatted for a Nigerian reader, e.g. '8 August 2026'. */
  runOn: string;
  /** 'Daily' | 'Weekly' | 'Monthly' — how this one came to be made. */
  cadence: string;
  /** Row count per file, biggest first. */
  counts: Array<[string, number]>;
  /** Human size of the stored archive, e.g. '1.2 MB'. */
  size: string;
  /** Settings → Backups, where every stored copy can be downloaded. */
  backupsUrl: string;
  /** Tables that could not be read, or were cut short by the row cap, on this
   *  run, if any. */
  problems?: string[];
}): EmailContent {
  const total = o.counts.reduce((n, [, c]) => n + c, 0);
  return {
    subject: line(`${o.gymName} backup · ${o.runOn}`),
    preheader: line(`${total.toLocaleString('en-NG')} records ready in your backup console.`),
    blocks: [
      h1('Your backup is ready'),
      p(t`Hi ${firstName(o.ownerName)}, ${o.gymName}'s ${o.cadence.toLowerCase()} backup ran and is waiting in your secure console. Sign in there to download it.`),
      panel([
        ['Taken', t`${o.runOn}`],
        ['Schedule', t`${o.cadence}`],
        ['Records', t`${total.toLocaleString('en-NG')}`],
        ['Size', t`${o.size}`],
      ], 'This backup'),
      h2('What is inside'),
      bullets(o.counts.slice(0, 8).map(([label, n]) =>
        t`${strong(label)} — ${n.toLocaleString('en-NG')}`)),
      ...(o.problems?.length
        ? [callout('warning', `Some tables are incomplete in this backup: ${o.problems.join('; ')}. The rest of it is complete.`)]
        : []),
      button('Open your backups', o.backupsUrl),
      small('One spreadsheet per table, openable in Excel, Google Sheets or Numbers. Card details and bank account numbers are deliberately excluded.'),
    ],
  };
}

// ── GymFlow's own operators ──────────────────────────────────────────────────

export type ProblemLine = { title: string; detail?: string | null; when: string };

/** What went wrong on GymFlow since the last look (lib/problem-alerts.ts). */
export function problemsFound(o: { problems: ProblemLine[]; /** Found but not listed. */ more: number; url: string }): EmailContent {
  const total = o.problems.length + o.more;
  const title = (x: ProblemLine) => x.title.charAt(0).toUpperCase() + x.title.slice(1);
  return {
    subject: line(total === 1 ? `GymFlow problem: ${title(o.problems[0])}` : `GymFlow: ${total} problems to look at`).slice(0, 150),
    preheader: line(title(o.problems[0])),
    blocks: [
      h1(total === 1 ? 'Something went wrong on GymFlow' : `${total} things went wrong on GymFlow`),
      ...o.problems.flatMap((x) => [
        p(t`${strong(title(x))}`),
        ...(x.detail ? [p(t`${line(x.detail).slice(0, 400)}`)] : []),
        small(t`${x.when}`),
      ]),
      ...(o.more ? [p(`And ${o.more} more.`)] : []),
      button('Open Job health', o.url),
      small('You hear about the same problem again only if it is still happening six hours later.'),
    ],
  };
}

export function databaseUnreachable(o: { reason: string }): EmailContent {
  return {
    subject: 'GymFlow can’t reach its database',
    preheader: 'Sign-in, check-in and payments are probably not working.',
    blocks: [
      h1('GymFlow can’t reach its database'),
      p('Sign-in, check-in and payments are probably not working. Look at the Supabase project first: is it paused, restarting or out of space?'),
      small(t`${line(o.reason).slice(0, 400)}`),
    ],
  };
}

export function alertsStopped(o: { since: string | null; reason: string | null; url: string }): EmailContent {
  return {
    subject: 'GymFlow’s problem alerts have stopped',
    preheader: 'Until they run again, nobody is told when something breaks.',
    blocks: [
      h1('Problem alerts have stopped'),
      p(o.since ? t`They last worked on ${strong(o.since)}. Until they run again, nobody is told when something breaks.`
        : 'They have never worked. Until they do, nobody is told when something breaks.'),
      ...(o.reason ? [small(t`${line(o.reason).slice(0, 400)}`)] : []),
      button('Open Job health', o.url),
    ],
  };
}
