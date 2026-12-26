import { describe, expect, it } from 'vitest';
import { paymentAmounts, paymentReference, paymentStatusLabel } from '@/lib/payment-display';

// A desk payment also has a reference of our own, a long code that is on nobody's
// receipt. Staff type a receipt number so that they can find the payment by it.
describe('paymentReference', () => {
  it.each([
    ['the receipt number typed at the desk', { paystack_reference: 'MANUAL-0f55c0ac', metadata: { receipt: 'R-101' } }, 'R-101'],
    ['Paystack’s reference', { paystack_reference: 'GYM-e9488830', metadata: { fulfillment_version: 1 } }, 'GYM-e9488830'],
    ['nothing', { paystack_reference: null, metadata: null }, null],
    ['what is there, for a desk payment without a number', { paystack_reference: 'MANUAL-0f55c0ac', metadata: { receipt: ' ' } }, 'MANUAL-0f55c0ac'],
  ])('is %s', (_what, payment, reference) => {
    expect(paymentReference(payment)).toBe(reference);
  });
});

describe('paymentAmounts', () => {
  it('keeps gross immutable and subtracts a partial refund from net spend', () => {
    const payment = { amount: 10_000, refunded_amount: 2_500, payment_status: 'successful' };
    expect(paymentAmounts(payment)).toEqual({ gross: 10_000, refunded: 2_500, net: 7_500, refundState: 'partial' });
    expect(paymentStatusLabel(payment)).toBe('Partially refunded');
  });

  it('shows a full refund as zero net spend', () => {
    const payment = { amount: '10000', refunded_amount: '10000', payment_status: 'refunded' };
    expect(paymentAmounts(payment)).toEqual({ gross: 10_000, refunded: 10_000, net: 0, refundState: 'full' });
    expect(paymentStatusLabel(payment)).toBe('Refunded');
  });

  it('does not allow malformed refund data to produce negative revenue', () => {
    expect(paymentAmounts({ amount: 100, refunded_amount: 150, payment_status: 'successful' }))
      .toEqual({ gross: 100, refunded: 100, net: 0, refundState: 'full' });
  });
});
