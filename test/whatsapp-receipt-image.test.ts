import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { channelLabel, receiptRows, renderReceiptPng, RECEIPT_HEIGHT, RECEIPT_WIDTH } from '@/lib/whatsapp/receipt-image';
import { sendWhatsAppButtons, uploadWhatsAppMedia } from '@/lib/whatsapp/cloud-api';

const read = (p: string) => readFileSync(join(__dirname, '..', p), 'utf8');

const FULL = {
  gymName: 'Iron Republic', gymPlace: 'Lekki', gymPhone: '+234 803 000 0000', brandColor: '#1d4ed8',
  memberName: 'Ada Obi', amountNaira: 25000, planName: 'Monthly',
  startDate: '2026-12-25', endDate: '2027-01-24',
  paidAt: new Date('2026-12-15T08:46:00Z'), channel: 'card', reference: 'GF-8H2K4Q',
};

describe('WhatsApp receipt image', () => {
  it('draws a 1080×1350 PNG', async () => {
    const png = await renderReceiptPng(FULL);
    // PNG signature, then the IHDR chunk's width and height (big-endian).
    expect([...png.slice(0, 8)]).toEqual([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const view = new DataView(png.buffer, png.byteOffset, png.byteLength);
    expect(view.getUint32(16)).toBe(RECEIPT_WIDTH);
    expect(view.getUint32(20)).toBe(RECEIPT_HEIGHT);
  }, 30_000);

  it('still draws with only the facts every payment has', async () => {
    const png = await renderReceiptPng({ gymName: 'G', amountNaira: 100, paidAt: new Date(), reference: 'x' });
    expect(png.length).toBeGreaterThan(1000);
  }, 30_000);

  it('prints the details in order, in Lagos time, and drops a missing one whole', () => {
    expect(receiptRows(FULL)).toEqual([
      ['Member', 'Ada Obi'],
      ['Plan', 'Monthly'],
      ['Covers', '25 Dec 2026 – 24 Jan 2027'],
      ['Paid on', '15 Dec 2026, 9:46 am'],
      ['Method', 'Card · Paystack'],
    ]);
    const bare = receiptRows({ ...FULL, memberName: '  ', planName: null, startDate: null });
    expect(bare.map(([k]) => k)).toEqual(['Paid on', 'Method']);
    expect(JSON.stringify(bare)).not.toContain('undefined');
  });

  it('names the payment channel the way a member would', () => {
    expect(channelLabel('bank_transfer')).toBe('Bank transfer · Paystack');
    expect(channelLabel('ussd')).toBe('USSD · Paystack');
    expect(channelLabel(null)).toBe('Paystack');
    expect(channelLabel('something_new')).toBe('Paystack');
  });
});

describe('sending the receipt', () => {
  const env = { ...process.env };
  afterEach(() => { process.env = { ...env }; vi.unstubAllGlobals(); });

  it('uploads the image to Meta rather than putting it at a public link', async () => {
    process.env.WHATSAPP_ACCESS_TOKEN = 't';
    process.env.WHATSAPP_PHONE_NUMBER_ID = '123';
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ id: 'media-1' }), { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    const res = await uploadWhatsAppMedia({ bytes: new Uint8Array([1, 2, 3]), mimeType: 'image/png', filename: 'r.png' });
    expect(res).toEqual({ ok: true, id: 'media-1' });
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toMatch(/\/123\/media$/);
    const form = init.body as FormData;
    expect(form.get('messaging_product')).toBe('whatsapp');
    expect(form.get('type')).toBe('image/png');
    expect(form.get('file')).toBeInstanceOf(Blob);
  });

  it('fails open without a token', async () => {
    delete process.env.WHATSAPP_ACCESS_TOKEN;
    const res = await uploadWhatsAppMedia({ bytes: new Uint8Array([1]), mimeType: 'image/png', filename: 'r.png' });
    expect(res.ok).toBe(false);
    expect(res.ok === false && res.skipped).toBe(true);
  });

  it('puts an uploaded image in the button message header', async () => {
    process.env.WHATSAPP_ACCESS_TOKEN = 't';
    process.env.WHATSAPP_PHONE_NUMBER_ID = '123';
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ messages: [{ id: 'm' }] }), { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    await sendWhatsAppButtons({ to: '234', body: 'b', buttons: [{ id: 'a', title: 'A' }], headerImageId: 'media-1' });
    const sent = JSON.parse((fetchMock.mock.calls[0] as unknown as [string, RequestInit])[1].body as string);
    expect(sent.interactive.header).toEqual({ type: 'image', image: { id: 'media-1' } });
  });

  it('is used by both confirmation paths, inside the window only, and degrades to text', () => {
    const src = read('lib/whatsapp/notify.ts');
    // Both entry points go through the one sender…
    expect((src.match(/await sendInWindowConfirmation\(admin,/g) ?? []).length).toBe(2);
    // …which never lets the image block or replace the text confirmation.
    expect(src).toMatch(/async function receiptImageId[\s\S]*?catch \(e\)[\s\S]*?return null;/);
    expect(src).toMatch(/withTimeout\([\s\S]*?RECEIPT_IMAGE_BUDGET_MS\)/);
    // A rejected image message is re-sent as text; a timeout is not retried.
    expect(src).toMatch(/!res\.ok && withImage && res\.error\.startsWith\('Meta '\)/);
    // The out-of-window template is untouched: no image there.
    expect(src).not.toMatch(/sendWhatsAppTemplate\(\{[\s\S]{0,300}headerImageId/);
  });

  it('gets the payment channel from the webhook', () => {
    const hook = read('lib/paystack-webhook.ts');
    expect(hook).toMatch(/confirmWhatsAppPayment\([\s\S]{0,500}channel:/);
  });
});
