import 'server-only';
import { ImageResponse } from 'next/og';
import { INTER_400, INTER_600, JAKARTA_700, JAKARTA_800 } from '@/lib/whatsapp/receipt-fonts';

// The payment receipt a member gets on WhatsApp, drawn as an image.
//
// Sent as the header of the in-window confirmation (notify.ts), above the same
// text body and buttons the member got before. The text stays: it is what a
// screen reader reads, what WhatsApp search finds, and what the member still
// gets if drawing or uploading this image fails for any reason.
//
// Satori (next/og) draws a subset of CSS: every element with more than one
// child must be display:flex, there are no pseudo-elements, and a font is used
// only if it is passed in below. Our fonts have no ₦ glyph, so the naira sign
// on the amount is drawn (an N with two bars); in smaller text it is spelled
// "NGN", which is what Paystack and the banks print.

export const RECEIPT_WIDTH = 1080;
export const RECEIPT_HEIGHT = 1350;

export type ReceiptImageData = {
  gymName: string;
  /** "Lekki, Lagos" or similar. Optional. */
  gymPlace?: string | null;
  /** The gym's own number, never the platform's. Optional. */
  gymPhone?: string | null;
  /** The gym's brand colour (#rrggbb). Anything else falls back to ours. */
  brandColor?: string | null;
  memberName?: string | null;
  amountNaira: number;
  planName?: string | null;
  /** The first and last day this payment covers, YYYY-MM-DD. */
  startDate?: string | null;
  endDate?: string | null;
  paidAt: Date;
  /** Paystack's channel: card, bank_transfer, ussd, bank, … */
  channel?: string | null;
  reference: string;
};

const GREEN = '#11d18b';
const GREEN_DARK = '#07a86c';
const INK = '#0f1a16';
const MUTED = '#66756e';
const LINE = '#e4ece8';

function safeColor(c: string | null | undefined): string | null {
  return c && /^#[0-9a-f]{6}$/i.test(c.trim()) ? c.trim() : null;
}

function initials(name: string): string {
  const words = name.replace(/[^\p{L}\p{N} ]/gu, ' ').split(/\s+/).filter(Boolean);
  const two = (words.length >= 2 ? words[0][0] + words[1][0] : (words[0] ?? 'G').slice(0, 2));
  return two.toUpperCase();
}

function day(iso: string): string {
  // `date` columns: parse as UTC midnight and print that same calendar day.
  return new Date(`${iso.slice(0, 10)}T00:00:00Z`).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' });
}

function paidAtText(d: Date): string {
  const date = d.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'Africa/Lagos' });
  const time = d.toLocaleTimeString('en-GB', { hour: 'numeric', minute: '2-digit', hour12: true, timeZone: 'Africa/Lagos' }).replace(' ', ' ');
  return `${date}, ${time.toLowerCase()}`;
}

export function channelLabel(channel: string | null | undefined): string {
  switch ((channel ?? '').toLowerCase()) {
    case 'card': return 'Card · Paystack';
    case 'bank_transfer': return 'Bank transfer · Paystack';
    case 'ussd': return 'USSD · Paystack';
    case 'bank': return 'Bank · Paystack';
    case 'mobile_money': return 'Mobile money · Paystack';
    case 'qr': return 'QR · Paystack';
    default: return 'Paystack';
  }
}

/** The text-only facts on the receipt, in order. Exported for tests. */
export function receiptRows(d: ReceiptImageData): [string, string][] {
  const rows: [string, string][] = [];
  if (d.memberName?.trim()) rows.push(['Member', d.memberName.trim()]);
  if (d.planName?.trim()) rows.push(['Plan', d.planName.trim()]);
  if (d.startDate && d.endDate) {
    rows.push(['Covers', d.startDate === d.endDate ? day(d.startDate) : `${day(d.startDate)} – ${day(d.endDate)}`]);
  }
  rows.push(['Paid on', paidAtText(d.paidAt)]);
  rows.push(['Method', channelLabel(d.channel)]);
  return rows;
}

function Naira({ size }: { size: number }) {
  // An N with two bars through it, sized to the digits beside it.
  const bar = Math.max(3, Math.round(size * 0.075));
  return (
    <div style={{ display: 'flex', position: 'relative', marginRight: size * 0.04 }}>
      <span>N</span>
      <div style={{ position: 'absolute', left: -size * 0.06, right: -size * 0.06, top: size * 0.47, height: bar, borderRadius: bar, background: INK }} />
      <div style={{ position: 'absolute', left: -size * 0.06, right: -size * 0.06, top: size * 0.63, height: bar, borderRadius: bar, background: INK }} />
    </div>
  );
}

function Mark({ size }: { size: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 64 64" fill="none">
      <g fill="none" stroke={GREEN} strokeLinecap="round">
        <path d="M20 32 C 23 23.5, 29 23.5, 32 32 S 41 40.5, 44 32" strokeWidth="3.2" />
        <path d="M11 23 V41" strokeWidth="4.6" />
        <path d="M19 16 V48" strokeWidth="4.6" />
        <path d="M45 16 V48" strokeWidth="4.6" />
        <path d="M53 23 V41" strokeWidth="4.6" />
      </g>
    </svg>
  );
}

export function ReceiptCard(d: ReceiptImageData) {
  const brand = safeColor(d.brandColor) ?? INK;
  const amount = Math.round(d.amountNaira).toLocaleString('en-NG');
  const amountSize = amount.length > 9 ? 96 : 116;
  const rows = receiptRows(d);
  const sub = [d.gymPlace?.trim(), d.gymPhone?.trim()].filter(Boolean).join('  ·  ');

  return (
    <div style={{
      width: RECEIPT_WIDTH, height: RECEIPT_HEIGHT, display: 'flex', flexDirection: 'column',
      padding: '64px 64px 52px', fontFamily: 'Inter', color: INK,
      backgroundImage: 'linear-gradient(160deg, #e6faf1 0%, #f5faf7 50%, #edf3f0 100%)',
    }}>
      {/* Gym */}
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
        <div style={{ display: 'flex', alignItems: 'center' }}>
          <div style={{ display: 'flex', width: 92, height: 92, borderRadius: 26, background: brand, color: '#fff', alignItems: 'center', justifyContent: 'center', fontFamily: 'Jakarta', fontWeight: 800, fontSize: 36 }}>
            {initials(d.gymName)}
          </div>
          <div style={{ display: 'flex', flexDirection: 'column', marginLeft: 26, maxWidth: 620 }}>
            <span style={{ fontFamily: 'Jakarta', fontWeight: 800, fontSize: 42, lineHeight: 1.1 }}>{d.gymName}</span>
            {sub ? <span style={{ fontSize: 24, color: MUTED, marginTop: 8 }}>{sub}</span> : null}
          </div>
        </div>
        <div style={{ display: 'flex', fontFamily: 'Jakarta', fontWeight: 700, fontSize: 22, letterSpacing: 4, color: GREEN_DARK, background: '#fff', border: `2px solid #c4eed9`, borderRadius: 40, padding: '12px 24px' }}>
          RECEIPT
        </div>
      </div>

      {/* Card */}
      <div style={{ display: 'flex', flexDirection: 'column', marginTop: 52, background: '#fff', borderRadius: 44, boxShadow: '0 30px 70px rgba(10,60,40,0.10)', overflow: 'hidden' }}>
        <div style={{ display: 'flex', height: 12, background: brand }} />
        <div style={{ display: 'flex', flexDirection: 'column', padding: '48px 56px 40px' }}>
          <div style={{ display: 'flex', alignItems: 'center' }}>
            <div style={{ display: 'flex', width: 64, height: 64, borderRadius: 32, background: GREEN, alignItems: 'center', justifyContent: 'center' }}>
              <svg width="34" height="34" viewBox="0 0 24 24" fill="none" stroke="#fff" strokeWidth="3" strokeLinecap="round" strokeLinejoin="round"><path d="M5 12.5l4.5 4.5L19 7.5" /></svg>
            </div>
            <span style={{ fontFamily: 'Jakarta', fontWeight: 700, fontSize: 32, color: GREEN_DARK, marginLeft: 22 }}>Payment received</span>
          </div>
          <div style={{ display: 'flex', alignItems: 'flex-end', marginTop: 26, fontFamily: 'Jakarta', fontWeight: 800, fontSize: amountSize, letterSpacing: -3, lineHeight: 1 }}>
            <Naira size={amountSize} />
            <span>{amount}</span>
          </div>
          {d.endDate ? (
            <div style={{ display: 'flex', alignSelf: 'flex-start', marginTop: 26, background: '#e8faf1', color: GREEN_DARK, borderRadius: 30, padding: '12px 22px', fontSize: 26, fontWeight: 600 }}>
              {`Membership active until ${day(d.endDate)}`}
            </div>
          ) : null}
        </div>

        {/* Perforation */}
        <div style={{ display: 'flex', alignItems: 'center', position: 'relative', height: 40 }}>
          <div style={{ display: 'flex', position: 'absolute', left: -20, width: 40, height: 40, borderRadius: 20, background: '#eef7f2' }} />
          <div style={{ display: 'flex', flex: 1, justifyContent: 'space-between', margin: '0 48px' }}>
            {Array.from({ length: 34 }, (_, i) => <div key={i} style={{ display: 'flex', width: 14, height: 3, borderRadius: 2, background: LINE }} />)}
          </div>
          <div style={{ display: 'flex', position: 'absolute', right: -20, width: 40, height: 40, borderRadius: 20, background: '#eef3f0' }} />
        </div>

        <div style={{ display: 'flex', flexDirection: 'column', padding: '20px 56px 48px' }}>
          {rows.map(([k, v]) => (
            <div key={k} style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', padding: '15px 0', fontSize: 29 }}>
              <span style={{ color: MUTED }}>{k}</span>
              <span style={{ fontWeight: 600, maxWidth: 640, textAlign: 'right' }}>{v}</span>
            </div>
          ))}
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginTop: 22, background: '#f2f7f4', borderRadius: 24, padding: '24px 30px' }}>
            <span style={{ fontSize: 22, letterSpacing: 3, color: MUTED }}>REFERENCE</span>
            <span style={{ fontFamily: 'Jakarta', fontWeight: 700, fontSize: d.reference.length > 18 ? 26 : 32, letterSpacing: 2 }}>{d.reference}</span>
          </div>
        </div>
      </div>

      {/* Footer */}
      <div style={{ display: 'flex', flex: 1, alignItems: 'flex-end', justifyContent: 'space-between' }}>
        <div style={{ display: 'flex', alignItems: 'center' }}>
          <Mark size={54} />
          <span style={{ fontFamily: 'Jakarta', fontWeight: 800, fontSize: 28, marginLeft: 12 }}>GymFlow</span>
        </div>
        <span style={{ fontSize: 23, color: MUTED }}>Keep this for your records</span>
      </div>
    </div>
  );
}

const FONTS = [
  { name: 'Inter', data: INTER_400, weight: 400 as const },
  { name: 'Inter', data: INTER_600, weight: 600 as const },
  { name: 'Jakarta', data: JAKARTA_700, weight: 700 as const },
  { name: 'Jakarta', data: JAKARTA_800, weight: 800 as const },
].map((f) => ({ ...f, data: Buffer.from(f.data, 'base64'), style: 'normal' as const }));

/** The receipt as a 1080×1350 PNG. Throws on failure; callers fall back to text. */
export async function renderReceiptPng(d: ReceiptImageData): Promise<Uint8Array> {
  const res = new ImageResponse(<ReceiptCard {...d} />, { width: RECEIPT_WIDTH, height: RECEIPT_HEIGHT, fonts: FONTS });
  return new Uint8Array(await res.arrayBuffer());
}
