import Link from 'next/link';
import type { ReactNode } from 'react';

export type GuideSection = {
  heading: string;
  paragraphs: ReactNode[];
  bullets?: string[];
};

export type Guide = {
  slug: string;
  title: string;
  description: string;
  intro: string;
  summary: string;
  sections: GuideSection[];
};

export const GUIDES: Guide[] = [
  {
    slug: 'gym-membership-management',
    title: 'How to Manage Gym Memberships in Nigeria',
    description: 'A practical membership management guide for Nigerian gyms: organize member records, track renewals, reconcile payments and build a simple weekly routine.',
    intro: 'A clear membership process helps a gym know who is active, who is due to renew and which payments need a follow-up. This guide lays out a routine that works for a small gym or a growing fitness business in Nigeria.',
    summary: 'Set up member records, renewal reminders and a simple weekly review for your gym.',
    sections: [
      {
        heading: 'Keep one useful record for every member',
        paragraphs: [
          <>A member record should answer the everyday questions your front desk gets: who is this person, which plan did they choose, when does it end, and is their payment up to date? Keep the information current and limit access to staff who need it.</>,
          <>Agree on a consistent way to write names and phone numbers. Record the membership plan, start date, end date and payment reference. Avoid keeping extra personal information that your team does not need to run the membership.</>,
        ],
        bullets: [
          'Member name and a reliable contact number',
          'Plan, price, start date and renewal date',
          'Payment status and receipt or transaction reference',
          'Any access note staff need to apply consistently',
        ],
      },
      {
        heading: 'Make renewals a repeatable routine',
        paragraphs: [
          <>Do not wait until a member arrives at the door with an expired plan. Review upcoming renewals each week, send a polite reminder before the due date, and make it easy for the member to confirm a payment or ask a question.</>,
          <>Use the same steps each time: check the member and plan, confirm the amount and due date, send the reminder, then update the record only after the payment is confirmed. Keep a separate follow-up list for failed or incomplete payments so they do not disappear among ordinary renewals.</>,
        ],
        bullets: [
          'Review plans due in the next 7 days',
          'Follow up on unpaid or failed renewals',
          'Confirm payment before restoring access',
          'Record the next renewal date after a plan change',
        ],
      },
      {
        heading: 'Watch a few numbers every week',
        paragraphs: [
          <>A large dashboard is not required to spot a problem early. Start with active memberships, renewals due soon, failed or overdue payments, and visits over the last week. Review these alongside what your staff hear from members.</>,
          <>If attendance falls while a plan is still active, a personal check-in may help you understand what changed. Treat the numbers as a prompt for a conversation, not a substitute for one.</>,
        ],
      },
      {
        heading: 'What gym membership software should handle',
        paragraphs: [
          <>A useful gym management system keeps member records, plan dates, payments, check-ins and staff activity connected. Look for clear access roles, Naira billing, reliable receipts, a way to find expiring plans and a member experience that works on a phone.</>,
          <>Check that the system fits the way your gym collects money and handles renewals. Ask how it records failed payments, who can change membership status, and how you can export or review your records.</>,
        ],
      },
      {
        heading: 'How GymFlow supports the routine',
        paragraphs: [
          <>GymFlow gives owners and staff a shared member list, membership status and expiry views, QR attendance, Naira payments through Paystack, receipts and role-based access. Explore the <Link href="/features">GymFlow features</Link> and current <Link href="/pricing">plans and pricing</Link> to see what is included.</>,
          <>For a practical start, create your plans, import or add current members, check a few renewal dates, and test the payment and check-in flow with your staff before you rely on it at the front desk.</>,
        ],
      },
    ],
  },
  {
    slug: 'qr-gym-check-in',
    title: 'QR Check-In for Gyms: Setup and Front-Desk Checklist',
    description: 'Learn how QR check-in can support gym attendance in Nigeria, what to prepare at the entrance, how staff can handle exceptions and what to review each week.',
    intro: 'QR check-in can shorten the line at the entrance and keep attendance in one place. The setup matters: members need a clear way to scan, and staff need a dependable fallback when a phone or connection is unavailable.',
    summary: 'Plan QR attendance around the entrance, staff workflow and member access rules.',
    sections: [
      {
        heading: 'Decide what the check-in should confirm',
        paragraphs: [
          <>Before putting a QR code at the entrance, decide what staff should see after a scan. A useful check-in tells the team whether the member is recognized, whether their membership grants access, and whether the visit was recorded.</>,
          <>Write down the cases that need staff attention, such as a new member, an expired plan, a duplicate scan or a member whose phone is unavailable. Agree on a consistent response so people receive the same answer at every shift.</>,
        ],
      },
      {
        heading: 'Prepare the entrance and staff',
        paragraphs: [
          <>Place the scan point where members can reach it without blocking the doorway. Keep the instruction short and visible, test the camera on the phone or tablet your team will use, and make sure the device can connect on the network available at the gym.</>,
          <>Walk through the process with a staff member before inviting members to use it. Test an active membership and an expired membership, confirm that attendance appears in the correct place, and explain how to record a visit if the device or connection is down.</>,
        ],
        bullets: [
          'Put the QR scan point near the front desk or entrance',
          'Test with staff phones and the actual gym connection',
          'Show members what to do after they scan',
          'Keep a staff-assisted fallback for phone or network issues',
        ],
      },
      {
        heading: 'Use attendance data with context',
        paragraphs: [
          <>A check-in list can help you see busy periods, regular attendance and members whose visits have slowed down. Compare the record with the timetable and staffing plan before changing class capacity or front-desk cover.</>,
          <>A missing scan does not always mean somebody did not visit. Staff should be able to correct an honest missed scan and leave a clear record of what changed.</>,
        ],
      },
      {
        heading: 'Protect member access',
        paragraphs: [
          <>Treat a member QR code as part of the access process. Do not post a member’s private check-in details publicly, and give staff only the access they need to resolve attendance issues. Explain where members can find their own check-in link.</>,
          <>If your gym accepts visitors or trial sessions, define that process separately from active paid memberships so the front desk does not have to guess who can enter.</>,
        ],
      },
      {
        heading: 'QR check-in in GymFlow',
        paragraphs: [
          <>GymFlow supports member QR check-in with a live attendance view and membership status at the door. Owners can review attendance alongside membership and payment information in the same platform. Read the <Link href="/features">feature overview</Link> or <Link href="/pricing">compare plans</Link> for current product details.</>,
          <>A good first rollout is small: set up one entrance, test the member and staff flows, brief each shift, and review the first week of check-ins with your team.</>,
        ],
      },
    ],
  },
  {
    slug: 'online-gym-payments-nigeria',
    title: 'How Nigerian Gyms Can Collect Membership Payments Online',
    description: 'A straightforward guide to collecting gym membership fees online in Nigeria: choose payment methods, confirm transactions, handle failed payments and keep records.',
    intro: 'Online payments can make it easier for members to renew without visiting the front desk. A reliable process also needs clear amounts, confirmed payment status and a record your team can reconcile.',
    summary: 'Set up Naira membership payments, receipts and a fair process for failed transactions.',
    sections: [
      {
        heading: 'Choose payment methods your members can use',
        paragraphs: [
          <>Nigerian gym members may prefer different ways to pay. Consider whether your checkout supports the options your customers use, such as card, bank transfer or USSD. Show the price in Naira and explain any additional charge before the member confirms.</>,
          <>Use the gym’s proper payment channel and share the official checkout link. Do not ask members to send card details, PINs or one-time passwords in a chat message.</>,
        ],
      },
      {
        heading: 'Connect a payment to the right membership',
        paragraphs: [
          <>A payment notification alone is not a complete membership record. Make sure the successful transaction is tied to the member, the plan and the period being paid for. Keep the payment reference so your team can follow it up if the member has a question.</>,
          <>Use one clear rule for when a membership becomes active or renews. If a payment is still processing, explain that status to the member and check the transaction before asking them to pay again.</>,
        ],
        bullets: [
          'Confirm the member, plan and amount before checkout',
          'Check the final payment status before changing access',
          'Keep the receipt and transaction reference',
          'Review failed, pending and refunded transactions separately',
        ],
      },
      {
        heading: 'Make failed-payment follow-up clear',
        paragraphs: [
          <>A declined card, an abandoned checkout and a pending transfer need different responses. Tell the member what status you can see, give them a safe next step and avoid repeatedly charging a payment method without their consent.</>,
          <>If the member says money left their account but the gym has no successful record, collect the date, amount and payment reference through your approved support channel. Check with your payment provider before deciding whether the member should try again.</>,
        ],
      },
      {
        heading: 'Reconcile collections on a schedule',
        paragraphs: [
          <>Review daily collections against the payment records and the memberships activated that day. At the end of each week, look for payments that are pending, failed, refunded or not yet matched to a member. This keeps small exceptions from becoming a confusing month-end list.</>,
          <>Give staff clear permissions for payments and membership changes. A front-desk user may need to check a receipt, while only an owner or manager should be able to change financial settings.</>,
        ],
      },
      {
        heading: 'Online payments with GymFlow',
        paragraphs: [
          <>GymFlow supports Naira membership payments through Paystack, with card, bank transfer and USSD options, payment records and receipts. The payment is routed to the gym’s own Paystack subaccount. See the <Link href="/features">GymFlow feature page</Link> and <Link href="/pricing">current pricing</Link> for details.</>,
          <>Before inviting every member to pay online, run a small test with your own team: complete a checkout, confirm the receipt and membership status, then check the transaction in your gym’s records.</>,
        ],
      },
    ],
  },
];

export function getGuide(slug: string): Guide | undefined {
  return GUIDES.find((guide) => guide.slug === slug);
}
