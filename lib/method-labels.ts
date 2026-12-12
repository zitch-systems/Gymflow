// Human labels for the method codes stored on check_ins.check_in_method and
// payments.payment_method. Screens used to print the raw codes ("qr",
// "card", "bank_transfer"), so every surface reads them through here.

const CHECK_IN: Record<string, string> = {
  self: 'Self check-in',
  qr: 'QR scan',
  front_desk: 'Front desk',
  code: 'Front-desk code',
  manual: 'Manual',
};

const PAYMENT: Record<string, string> = {
  card: 'Card',
  bank_transfer: 'Bank transfer',
  cash: 'Cash',
  crypto: 'Crypto',
  auto_debit: 'Auto-debit',
  ussd: 'USSD',
  paystack: 'Paystack',
};

// Unknown codes still read as words: 'mobile_money' → 'Mobile money'.
function humanize(code: string): string {
  const s = code.replace(/[_-]+/g, ' ').trim();
  return s ? s.charAt(0).toUpperCase() + s.slice(1) : s;
}

export function checkInMethodLabel(code: string | null | undefined, fallback = 'Check-in'): string {
  if (!code) return fallback;
  return CHECK_IN[code] ?? humanize(code);
}

export function paymentMethodLabel(code: string | null | undefined, fallback = 'Paystack'): string {
  if (!code) return fallback;
  return PAYMENT[code] ?? humanize(code);
}
