import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';

import type { Config } from '../config.js';
import { graphDelete, graphGet, graphPostMultipart } from '../metaClient.js';
import type { DeleteMediaInput, GetMediaUrlInput, UploadMediaInput } from '../schemas.js';
import { ToolInputError, assertConfirmed, assertGymflowPhoneNumber } from './writes.js';

const MAX_UPLOAD_BYTES = 100 * 1024 * 1024; // 100 MB — covers all Meta-supported media types

// ---------------------------------------------------------- get media URL
export interface GetMediaUrlResult {
  mediaId: string;
  url: string | undefined;
  mimeType: string | undefined;
  sha256: string | undefined;
  fileSize: string | undefined;
  note: string;
}

export async function getMediaUrl(
  config: Config,
  input: GetMediaUrlInput,
): Promise<GetMediaUrlResult> {
  const raw = (await graphGet(config, input.mediaId)) as Record<string, string | undefined>;
  return {
    mediaId: input.mediaId,
    url: raw.url,
    mimeType: raw.mime_type,
    sha256: raw.sha256,
    fileSize: raw.file_size,
    note: 'The url field is a temporary pre-signed download link valid for approximately 5 minutes.',
  };
}

// ------------------------------------------------------- download guard
// The connector fetches a caller-supplied URL from inside its own network, so
// the URL must not be able to reach anything but the public internet: no
// loopback, private ranges, link-local (cloud metadata), or redirects to them.

/** True for an address that is not a public, routable internet address. */
export function isNonPublicAddress(address: string): boolean {
  const family = isIP(address);
  if (family === 4) {
    const [a, b] = address.split('.').map(Number) as [number, number];
    return (
      a === 0 ||
      a === 10 ||
      a === 127 ||
      (a === 100 && b >= 64 && b <= 127) || // carrier-grade NAT
      (a === 169 && b === 254) || // link-local, cloud metadata
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      (a === 192 && b === 0) ||
      (a === 198 && (b === 18 || b === 19)) ||
      a >= 224 // multicast, reserved, broadcast
    );
  }
  if (family === 6) {
    const lower = address.toLowerCase();
    const mapped = lower.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
    if (mapped) return isNonPublicAddress(mapped[1]!);
    return (
      lower === '::' ||
      lower === '::1' ||
      lower.startsWith('::ffff:') || // hex-form IPv4-mapped: refuse rather than decode
      lower.startsWith('64:ff9b:') || // NAT64
      /^f[cd]/.test(lower) || // unique local fc00::/7
      /^fe[89ab]/.test(lower) || // link-local fe80::/10
      lower.startsWith('ff') // multicast
    );
  }
  return true; // not an IP literal at all
}

/** Throws unless `rawUrl` is https and every address it resolves to is public. */
export async function assertPublicHttpsUrl(rawUrl: string): Promise<URL> {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new ToolInputError('mediaUrl is not a valid URL.');
  }
  if (url.protocol !== 'https:') {
    throw new ToolInputError('mediaUrl must be an https:// URL.');
  }
  if (url.username || url.password) {
    throw new ToolInputError('mediaUrl must not contain credentials.');
  }
  const host = url.hostname.replace(/^\[|\]$/g, '');
  let addresses: string[];
  if (isIP(host)) {
    addresses = [host];
  } else {
    try {
      addresses = (await lookup(host, { all: true })).map((a) => a.address);
    } catch {
      throw new ToolInputError(`mediaUrl host ${host} could not be resolved.`);
    }
  }
  if (addresses.length === 0 || addresses.some(isNonPublicAddress)) {
    throw new ToolInputError(
      'mediaUrl must point to a public internet host; private, loopback and link-local ' +
        'addresses are refused.',
    );
  }
  return url;
}

async function readCapped(res: Response, maxBytes: number): Promise<Uint8Array[]> {
  const chunks: Uint8Array[] = [];
  if (!res.body) return chunks;
  let total = 0;
  const reader = res.body.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel();
      throw new ToolInputError(`File too large: exceeds the ${maxBytes}-byte limit.`);
    }
    chunks.push(value);
  }
  return chunks;
}

// ---------------------------------------------------------- upload media
export interface UploadMediaResult {
  action: 'upload_media';
  phoneNumberId: string;
  mediaId: string | undefined;
  note: string;
}

export async function uploadMedia(
  config: Config,
  input: UploadMediaInput,
): Promise<UploadMediaResult> {
  assertConfirmed(config, input.mediaUrl, input.confirm);
  const phoneNumberId = await assertGymflowPhoneNumber(config, input.phoneNumberId);
  const url = await assertPublicHttpsUrl(input.mediaUrl);

  const dlController = new AbortController();
  const dlTimer = setTimeout(() => dlController.abort(), config.graphTimeoutMs);
  let fileBlob: Blob;
  try {
    // Redirects are refused, not followed: a public host could otherwise bounce
    // the request to an internal address after the check above.
    const dlRes = await fetch(url, { signal: dlController.signal, redirect: 'manual' });
    if (dlRes.status >= 300 && dlRes.status < 400) {
      throw new ToolInputError(
        'mediaUrl redirects elsewhere; supply the final, direct URL of the file.',
      );
    }
    if (!dlRes.ok) {
      throw new ToolInputError(
        `Could not download media from the provided URL (HTTP ${dlRes.status}).`,
      );
    }
    const contentLength = dlRes.headers.get('content-length');
    if (contentLength && parseInt(contentLength, 10) > MAX_UPLOAD_BYTES) {
      throw new ToolInputError(
        `File too large: ${contentLength} bytes exceeds the ${MAX_UPLOAD_BYTES}-byte limit.`,
      );
    }
    const chunks = await readCapped(dlRes, MAX_UPLOAD_BYTES);
    fileBlob = new Blob(chunks as Uint8Array<ArrayBuffer>[], { type: input.mimeType });
  } finally {
    clearTimeout(dlTimer);
  }

  const ext = input.mimeType.split('/')[1]?.split(';')[0] ?? 'bin';
  const res = (await graphPostMultipart(
    config,
    `${phoneNumberId}/media`,
    { messaging_product: 'whatsapp', type: input.mimeType },
    'file',
    fileBlob,
    `upload.${ext}`,
  )) as { id?: string };

  return {
    action: 'upload_media',
    phoneNumberId,
    mediaId: res.id,
    note: 'Use the returned mediaId to send media messages or reference it in template components.',
  };
}

// ---------------------------------------------------------- delete media
export interface DeleteMediaResult {
  action: 'delete_media';
  mediaId: string;
  deleted: boolean;
}

export async function deleteMedia(
  config: Config,
  input: DeleteMediaInput,
): Promise<DeleteMediaResult> {
  assertConfirmed(config, input.mediaId, input.confirm);
  // phone_number_id makes Meta refuse the delete unless the media was uploaded
  // under GymFlow's own number, so a media ID from another business is inert.
  const res = (await graphDelete(config, input.mediaId, {
    phone_number_id: config.metaPhoneNumberId,
  })) as { deleted?: boolean };
  return {
    action: 'delete_media',
    mediaId: input.mediaId,
    deleted: res.deleted !== false,
  };
}
