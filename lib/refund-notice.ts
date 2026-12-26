import 'server-only';
import { daysLeft, firstName, fmtDate, fmtNaira } from '@/lib/format';
import { load, loadExtra, saveExtra } from '@/lib/load';
import { redactOperationalText } from '@/lib/operational-core';
import { paymentAmounts } from '@/lib/payment-display';
import { soldAs } from '@/lib/plan-addon';
import { createAdminClient } from '@/lib/supabase/admin';
import { trainerTime } from '@/lib/trainer-time';
import { getContact, getEmailGym, getGymStaffEmails } from '@/lib/email/recipients';
import { gymNameOf } from '@/lib/email/targets';
import { memberAppUrl, platformAppUrl, sendGymEmail, sendPlatformEmail } from '@/lib/email/send';
import { MEMBER_TEMPLATES, refunded } from '@/lib/email/templates/member';
import { paymentRefunded } from '@/lib/email/templates/platform';

/**
 * Tell a member and their gym that a payment went back, and what it did to the
 * membership. Refunds are made at Paystack, and a lost bank dispute isn't even the
 * gym's decision, so neither of them would know until the door refused someone.
 *
 * Never throws: the refund stands, and a missing message doesn't undo it.
 */
export async function tellAboutRefund(paymentId: string, refund: {
  /** The same for every report of this refund, so that nobody is written to twice. */
  key: string;
  /** What went back this time; left out when it was the whole payment. */
  amountKobo?: number | null;
  /** Decided by the member's bank. */
  dispute?: boolean;
}): Promise<void> {
  try {
    const admin = createAdminClient();
    const { data: payment } = await load(admin.from('payments')
      .select('gym_id, member_id, plan_id, amount, refunded_amount, payment_status, payment_date, paystack_reference')
      .eq('id', paymentId).maybeSingle());
    if (!payment?.gym_id || !payment.member_id) return;
    const { gym_id: gymId, member_id: memberId } = payment;

    // Which days it bought, and where the membership ends without them. Older payments
    // have no such record: their membership wasn't touched, and an operator looks at it.
    const { data: bought } = await load(admin.from('payment_coverage_allocations')
      .select('subscription_id, revoked_days, with_trainer').eq('payment_id', paymentId).maybeSingle());
    const { data: membership } = bought
      ? await load(admin.from('member_subscriptions').select('end_date').eq('id', bought.subscription_id).maybeSingle())
      : { data: null };
    const plan = payment.plan_id
      ? await loadExtra('a refunded payment’s plan', admin.from('membership_plans').select('name').eq('id', payment.plan_id).maybeSingle())
      : null;

    const paid = Number(payment.amount);
    const amount = refund.amountKobo ? refund.amountKobo / 100 : paid;
    const all = paymentAmounts(payment).refundState === 'full';
    const planName = plan?.data?.name ? soldAs(plan.data.name, bought?.with_trainer === true) : 'a membership';
    /** What it did to the membership; `nobodyKnows` is for a payment without a record. */
    const dates = (whose: 'Your' | 'Their', nobodyKnows: string): string => {
      if (all && !bought) return nobodyKnows;
      if (!all || !bought?.revoked_days || !membership?.end_date) return `${whose} membership dates stay the same.`;
      return daysLeft(membership.end_date) > 0
        ? `${whose} membership now runs to ${fmtDate(membership.end_date)}.`
        : `${whose} membership has ended.`;
    };
    const yours = dates('Your', 'Ask your gym if you have a question about your membership.');

    await saveExtra('the notice about a refund', admin.from('notifications').insert({
      gym_id: gymId, user_id: memberId, type: 'payment', channel: 'in_app',
      title: 'Payment refunded',
      body: `${fmtNaira(amount)} ${amount < paid ? `of the ${fmtNaira(paid)} you paid ` : ''}for ${planName} has been refunded. ${yours}`,
      metadata: { payment_id: paymentId },
    }));

    if (!process.env.RESEND_API_KEY) return;
    const [gym, member, staff, trainer] = await Promise.all([
      getEmailGym(admin, gymId), getContact(admin, memberId),
      getGymStaffEmails(admin, gymId, ['gym_owner', 'manager', 'accountant']),
      // Other payments may have bought trainer time too, so ask what is left of it.
      all && bought?.with_trainer
        ? trainerTime(admin, gymId, memberId).then((t) => (t ? `Until ${fmtDate(t.until)}` : 'Ended'), () => null)
        : null,
    ]);
    if (!gym) return;
    const facts = {
      gymName: gymNameOf(gym), planName, amountNaira: amount, paidNaira: paid, trainer,
      paidOn: payment.payment_date ? fmtDate(payment.payment_date) : null, reference: payment.paystack_reference,
    };
    await Promise.all([
      member && sendGymEmail({
        gym, to: member, ...MEMBER_TEMPLATES.refunded, idempotencyKey: `refunded:${refund.key}`,
        ...refunded({ ...facts, firstName: firstName(member.fullName), membership: yours, dashboardUrl: memberAppUrl(gym) }),
      }),
      staff.length > 0 && sendPlatformEmail({
        to: staff, template: 'gym_payment_refunded', idempotencyKey: `gym-refunded:${refund.key}`,
        ...paymentRefunded({
          ...facts, dispute: refund.dispute === true,
          memberName: member?.fullName?.trim() || member?.email || 'A member',
          membership: dates('Their', 'This payment has no record of the days it bought, so their membership wasn’t changed. Please check the dates.'),
          memberUrl: platformAppUrl(`/admin/members/${memberId}`),
        }),
      }),
    ]);
  } catch (e) {
    console.error('[refund] could not tell the member and their gym:', redactOperationalText((e as Error).message, 300));
  }
}
