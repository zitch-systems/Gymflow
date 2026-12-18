import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Config } from '../src/config.js';

const mocks = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn(), del: vi.fn(), multipart: vi.fn() }));
// The media download goes through node:https (with a public-only DNS lookup)
// rather than fetch; this fake answers with whatever `https.next` holds.
const https = vi.hoisted(() => ({
  request: vi.fn(),
  next: { status: 200, headers: {} as Record<string, string>, body: [] as Uint8Array[] },
}));
vi.mock('node:https', async () => {
  const { EventEmitter } = await import('node:events');
  const { Readable } = await import('node:stream');
  https.request.mockImplementation((_url: URL, _opts: unknown, cb: (res: unknown) => void) => {
    const req = Object.assign(new EventEmitter(), {
      destroy: vi.fn(),
      end: () => {
        const res = Object.assign(Readable.from(https.next.body.map((b) => Buffer.from(b))), {
          statusCode: https.next.status,
          headers: https.next.headers,
        });
        queueMicrotask(() => cb(res));
      },
    });
    return req;
  });
  return { request: https.request, default: { request: https.request } };
});
vi.mock('../src/metaClient.js', () => ({
  graphGet: mocks.get,
  graphPost: mocks.post,
  graphDelete: mocks.del,
  graphPostMultipart: mocks.multipart,
}));

import {
  ConfirmationError,
  NotGymflowFlowError,
  ToolInputError,
  createMessageTemplate,
  deleteMessageTemplate,
  updateBusinessProfile,
  updateMessageTemplate,
  updatePhoneNumberName,
} from '../src/tools/writes.js';
import { sendTemplateMessage, sendTextMessage } from '../src/tools/messaging.js';
import { setBusinessEncryption } from '../src/tools/businessEncryption.js';
import { deleteMedia, isNonPublicAddress, publicOnlyLookup, uploadMedia } from '../src/tools/media.js';

const config = {
  metaWabaId: 'gymflow-waba',
  metaPhoneNumberId: '111',
  readOnly: false,
  requireWriteConfirmation: true,
  graphTimeoutMs: 1000,
} as Config;

beforeEach(() => {
  for (const m of Object.values(mocks)) m.mockReset();
  mocks.post.mockResolvedValue({ success: true, messages: [{ id: 'wamid.1' }] });
  mocks.del.mockResolvedValue({ success: true, deleted: true });
  mocks.multipart.mockResolvedValue({ id: 'media-1' });
  // Default listing: GymFlow's WABA holds number 222 and template 900.
  mocks.get.mockImplementation(async (_c: Config, path: string) => {
    if (path === 'gymflow-waba/phone_numbers') return { data: [{ id: '111' }, { id: '222' }] };
    if (path === 'gymflow-waba/message_templates') return { data: [{ id: '900' }] };
    return {};
  });
});

describe('template writes are pinned to the GymFlow WhatsApp account', () => {
  it('refuses to create or delete a template on another WABA', async () => {
    await expect(
      createMessageTemplate(config, {
        wabaId: '999',
        name: 'promo',
        language: 'en',
        category: 'MARKETING',
        components: [],
        confirm: 'promo',
      } as never),
    ).rejects.toBeInstanceOf(NotGymflowFlowError);
    await expect(
      deleteMessageTemplate(config, { wabaId: '999', name: 'promo', confirm: 'promo' } as never),
    ).rejects.toBeInstanceOf(NotGymflowFlowError);
    expect(mocks.post).not.toHaveBeenCalled();
    expect(mocks.del).not.toHaveBeenCalled();
  });

  it('edits only a template listed under the GymFlow WABA', async () => {
    await expect(
      updateMessageTemplate(config, { templateId: '901', category: 'UTILITY', confirm: '901' } as never),
    ).rejects.toBeInstanceOf(NotGymflowFlowError);
    expect(mocks.post).not.toHaveBeenCalled();

    await updateMessageTemplate(config, { templateId: '900', category: 'UTILITY', confirm: '900' } as never);
    expect(mocks.post).toHaveBeenCalledWith(config, '900', { category: 'UTILITY' });
  });
});

describe('phone-number writes are pinned to GymFlow numbers', () => {
  it('sends from the configured number without a lookup', async () => {
    await sendTextMessage(config, { to: '2348000000000', body: 'hi', confirm: '2348000000000' } as never);
    expect(mocks.get).not.toHaveBeenCalled();
    expect(mocks.post).toHaveBeenCalledWith(config, '111/messages', expect.anything());
  });

  it('allows another number only when it is listed under the GymFlow WABA', async () => {
    await sendTextMessage(config, {
      phoneNumberId: '222',
      to: '2348000000000',
      body: 'hi',
      confirm: '2348000000000',
    } as never);
    expect(mocks.post).toHaveBeenCalledWith(config, '222/messages', expect.anything());
  });

  it('refuses every write that names a foreign phone number', async () => {
    const foreign = '333';
    const attempts = [
      sendTextMessage(config, { phoneNumberId: foreign, to: '1', body: 'x', confirm: '1' } as never),
      sendTemplateMessage(config, {
        phoneNumberId: foreign,
        to: '1',
        templateName: 't',
        languageCode: 'en',
        confirm: '1',
      } as never),
      updateBusinessProfile(config, { phoneNumberId: foreign, about: 'x', confirm: foreign } as never),
      updatePhoneNumberName(config, { phoneNumberId: foreign, verifiedName: 'X', confirm: 'X' } as never),
      setBusinessEncryption(config, {
        phoneNumberId: foreign,
        businessPublicKey: 'key',
        confirm: foreign,
      } as never),
      uploadMedia(config, {
        phoneNumberId: foreign,
        mediaUrl: 'https://example.com/a.png',
        mimeType: 'image/png',
        confirm: 'https://example.com/a.png',
      } as never),
    ];
    for (const attempt of attempts) {
      await expect(attempt).rejects.toBeInstanceOf(NotGymflowFlowError);
    }
    expect(mocks.post).not.toHaveBeenCalled();
    expect(mocks.multipart).not.toHaveBeenCalled();
  });

  it('scopes a media delete to the GymFlow number', async () => {
    await deleteMedia(config, { mediaId: '555', confirm: '555' });
    expect(mocks.del).toHaveBeenCalledWith(config, '555', { phone_number_id: '111' });
  });
});

describe('media upload cannot be pointed at internal addresses', () => {
  it('classifies private, loopback and link-local addresses as non-public', () => {
    for (const a of [
      '127.0.0.1',
      '10.1.2.3',
      '172.16.0.1',
      '192.168.1.1',
      '169.254.169.254',
      '100.64.0.1',
      '0.0.0.0',
      '::1',
      '::ffff:10.0.0.1',
      'fd00::1',
      'fe80::1',
    ]) {
      expect(isNonPublicAddress(a), a).toBe(true);
    }
    for (const a of ['8.8.8.8', '157.240.1.1', '2606:4700:4700::1111']) {
      expect(isNonPublicAddress(a), a).toBe(false);
    }
  });

  it('requires confirm to restate the URL, not the MIME type', async () => {
    await expect(
      uploadMedia(config, {
        mediaUrl: 'https://example.com/a.png',
        mimeType: 'image/png',
        confirm: 'image/png',
      } as never),
    ).rejects.toBeInstanceOf(ConfirmationError);
  });

  it('refuses non-https and internal-address URLs without fetching them', async () => {
    https.request.mockClear();
    for (const mediaUrl of [
      'http://example.com/a.png',
      'https://169.254.169.254/latest/meta-data/',
      'https://127.0.0.1/a.png',
      'https://[::1]/a.png',
      'https://user:pw@8.8.8.8/a.png',
    ]) {
      await expect(
        uploadMedia(config, { mediaUrl, mimeType: 'image/png', confirm: mediaUrl } as never),
      ).rejects.toBeInstanceOf(ToolInputError);
    }
    expect(https.request).not.toHaveBeenCalled();
    expect(mocks.multipart).not.toHaveBeenCalled();
  });

  it('refuses a redirect instead of following it', async () => {
    https.next = { status: 302, headers: { location: 'http://10.0.0.1/' }, body: [] };
    const mediaUrl = 'https://8.8.8.8/a.png';
    await expect(
      uploadMedia(config, { mediaUrl, mimeType: 'image/png', confirm: mediaUrl } as never),
    ).rejects.toBeInstanceOf(ToolInputError);
    expect(mocks.multipart).not.toHaveBeenCalled();
  });

  it('connects through the public-only lookup, so a rebinding answer is still refused', async () => {
    https.next = { status: 200, headers: {}, body: [new Uint8Array([1, 2, 3])] };
    const mediaUrl = 'https://8.8.8.8/a.png';
    const res = await uploadMedia(config, { mediaUrl, mimeType: 'image/png', confirm: mediaUrl } as never);
    expect(res.mediaId).toBe('media-1');
    expect(mocks.multipart).toHaveBeenCalledOnce();
    expect(https.request).toHaveBeenLastCalledWith(
      expect.anything(),
      expect.objectContaining({ lookup: publicOnlyLookup }),
      expect.any(Function),
    );
  });

  it('the connect-time lookup rejects a name that resolves to loopback', async () => {
    const err = await new Promise<(Error & { code?: string }) | null>((resolve) =>
      publicOnlyLookup('localhost', {}, (e) => resolve(e)),
    );
    expect(err?.code).toBe('ENONPUBLIC');
  });

  it('refuses a declared body larger than the cap', async () => {
    https.next = { status: 200, headers: { 'content-length': String(200 * 1024 * 1024) }, body: [] };
    const mediaUrl = 'https://8.8.8.8/a.png';
    await expect(
      uploadMedia(config, { mediaUrl, mimeType: 'image/png', confirm: mediaUrl } as never),
    ).rejects.toThrow(/too large/);
    expect(mocks.multipart).not.toHaveBeenCalled();
  });
});
