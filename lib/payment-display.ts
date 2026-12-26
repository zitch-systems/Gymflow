import { fmtDate } from '@/lib/format';

export type RefundAwarePayment = {
  amount?: number | string | null;
  refunded_amount?: number | string | null;
  payment_status?: string | null;
};

export type PaymentAmounts = {
  gross: number;
  refunded: number;
  net: number;
  refundState: 'none' | 'partial' | 'full';
};

const money = (value: number | string | null | undefined): number => {
  const parsed = Number(value ?? 0);
  return Number.isFinite(parsed) ? Math.max(parsed, 0) : 0;
};

/** Gross stays immutable; every spending/revenue surface uses this net amount. */
export function paymentAmounts(payment: RefundAwarePayment): PaymentAmounts {
  const gross = money(payment.amount);
  const refunded = Math.min(money(payment.refunded_amount), gross);
  const net = Math.max(gross - refunded, 0);
  const refundState = refunded <= 0
    ? 'none'
    : refunded >= gross
      ? 'full'
      : 'partial';
  return { gross, refunded, net, refundState };
}

export function paymentStatusLabel(payment: RefundAwarePayment): string {
  const { refundState } = paymentAmounts(payment);
  if (refundState === 'partial') return 'Partially refunded';
  if (refundState === 'full' || payment.payment_status === 'refunded') return 'Refunded';
  const labels: Record<string, string> = {
    successful: 'Successful',
    pending: 'Pending',
    failed: 'Failed',
  };
  return labels[payment.payment_status ?? ''] ?? payment.payment_status ?? '—';
}

/**
 * What a payment can be found by: the receipt number the desk typed in, or Paystack's
 * reference. A desk payment has a reference of our own too, but that long code is on
 * nobody's receipt and in nobody's bank.
 */
export function paymentReference(payment: { paystack_reference?: string | null; metadata?: unknown }): string | null {
  const receipt = (payment.metadata as { receipt?: unknown } | null | undefined)?.receipt;
  return (typeof receipt === 'string' && receipt.trim()) || payment.paystack_reference || null;
}

const dateOnly = (value: unknown): string | null =>
  typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value) ? value : null;

/**
 * What a payment bought, as saved with it (`payments.metadata`): its first and last
 * day, and whether a private trainer came with it. These are the days it was sold for,
 * so a receipt never changes, even when a freeze moves the membership later on.
 * Payments from before this was saved, and ones that bought no days, have no dates.
 */
export function paymentBought(metadata: unknown): { from: string; until: string; withTrainer: boolean } | null {
  const m = (metadata && typeof metadata === 'object' ? metadata : {}) as Record<string, unknown>;
  const from = dateOnly(m.coverage_start);
  const until = dateOnly(m.fulfilled_end_date);
  return from && until ? { from, until, withTrainer: m.with_trainer === true } : null;
}

/** "23 Dec 2026 to 22 Jan 2027", or the one date of a day pass. */
export function periodText(from: string, until: string): string {
  return from === until ? fmtDate(from) : `${fmtDate(from)} to ${fmtDate(until)}`;
}
