import { describe, expect, it } from 'vitest';
import { checkInMethodLabel, paymentMethodLabel } from '@/lib/method-labels';

describe('checkInMethodLabel', () => {
  it('maps stored codes to readable labels', () => {
    expect(checkInMethodLabel('qr')).toBe('QR scan');
    expect(checkInMethodLabel('self')).toBe('Self check-in');
    expect(checkInMethodLabel('front_desk')).toBe('Front desk');
  });
  it('humanizes unknown codes and uses the fallback for empty ones', () => {
    expect(checkInMethodLabel('nfc_tap')).toBe('Nfc tap');
    expect(checkInMethodLabel(null)).toBe('Check-in');
    expect(checkInMethodLabel(undefined, 'QR scan')).toBe('QR scan');
  });
});

describe('paymentMethodLabel', () => {
  it('maps stored codes to readable labels', () => {
    expect(paymentMethodLabel('card')).toBe('Card');
    expect(paymentMethodLabel('bank_transfer')).toBe('Bank transfer');
    expect(paymentMethodLabel('ussd')).toBe('USSD');
  });
  it('humanizes unknown codes and uses the fallback for empty ones', () => {
    expect(paymentMethodLabel('mobile_money')).toBe('Mobile money');
    expect(paymentMethodLabel('')).toBe('Paystack');
  });
});
