/**
 * Browser-side E2EE Agent-Net media + Device-Link OSS media transfer helpers.
 *
 * Wire format is byte-for-byte compatible with:
 * - `packages/agent-net-relay/src/media.ts` (v3 chunked AES-256-GCM envelope)
 * - `apps/desktop/src/main/device-link/agentNetOfficial.ts` (`officialAgentNetSlot`)
 * - `apps/mobile/src/session/mobileAttachmentUpload.ts` (legacy OSS presign-put/delete)
 */
import { gcm } from '@noble/ciphers/aes';
import { hkdf } from '@noble/hashes/hkdf';
import { sha256 } from '@noble/hashes/sha256';
import { bytesToHex } from '@noble/hashes/utils';
import { getOrCreateShellSingleton } from '../shellHost';
import type { AuthRegion } from '@cindy/auth-client';
import type { FilePeerVideoCompat } from '@cindy/device-link';
import {
  MAX_MEDIA_BINARY_CHUNK_BYTES,
  MAX_MEDIA_OBJECT_BYTES,
  MEDIA_ENCRYPTED_HEADER_BYTES,
  MEDIA_PLAINTEXT_CHUNK_BYTES,
  buildAgentNetMediaKey,
  parseAgentNetMediaKey,
} from '@cindy/agent-net-protocol';
import { fromBase64Url, utf8 } from '@cindy/agent-net/portable';
import type { BrowserAgentNetIdentity } from './browserCrypto';
import { randomBytes, x25519GenerateKeyPair, x25519SharedSecret } from './browserCrypto';

const HEADER = MEDIA_ENCRYPTED_HEADER_BYTES;
const BLOCK = MEDIA_PLAINTEXT_CHUNK_BYTES;
const TAG_BYTES = 16;
const MAX_PLAINTEXT_BYTES = 2 * 1024 * 1024 * 1024;
/** Browser-safe in-memory decryption cap to avoid OOM when downloading encrypted Agent-Net media. */
export const MAX_BROWSER_IN_MEMORY_MEDIA_BYTES = 128 * 1024 * 1024;
const MEDIA_INFO_PREFIX = 'cindy-agent-net/media-key/3';

export interface EncryptedMediaApiPort {
  readonly certificate: { readonly networkId: string };
  createMedia(recipient: string, size: number, signal?: AbortSignal): Promise<{ id: string; chunkBytes: number }>;
  putMediaChunk(
    id: string,
    offset: number,
    body: Uint8Array,
    signal?: AbortSignal,
  ): Promise<{ received: number; complete: boolean }>;
  withMediaResponse<T>(
    id: string,
    range: string,
    consume: (response: Response, onByteProgress?: (bytes: number) => void) => Promise<T>,
    signal?: AbortSignal,
  ): Promise<T>;
  request<T = unknown>(
    method: string,
    resource: string,
    input?: unknown,
    options?: { signal?: AbortSignal },
  ): Promise<T>;
}

/**
 * Computes the exact official Agent-Net vault slot UUID used by Desktop
 * (`apps/desktop/src/main/device-link/agentNetOfficial.ts`) and Mobile
 * (`apps/mobile/src/device-link/agentNetMedia.ts`).
 */
export function computeOfficialAgentNetSlot(
  region: AuthRegion,
  officialAgentNetApiBaseUrl: string,
): string {
  const normalizedBase = officialAgentNetApiBaseUrl.replace(/\/+$/, '');
  const bytes = sha256(
    utf8(JSON.stringify(['cindy-agent-net/official-vault/2', region, normalizedBase])),
  ).slice(0, 16);
  bytes[6] = (bytes[6]! & 15) | 0x40;
  bytes[8] = (bytes[8]! & 63) | 0x80;
  const hex = bytesToHex(bytes);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

export function encryptedMediaSize(plaintextSize: number): number {
  return HEADER + plaintextSize + Math.ceil(plaintextSize / BLOCK) * TAG_BYTES;
}

/**
 * Classifies whether an Agent-Net media/directory error is a transient transport/server
 * failure safe for a single bounded retry. Never retries caller aborts, session changes,
 * client 4xx rejections, or quota errors.
 *
 * When `callerSignal` is provided and not aborted, an `AbortError` indicates an internal
 * request deadline (e.g. `PortableAgentNetClient`'s 60 s media timeout) rather than caller
 * cancellation, so it is treated as retryable.
 */
export function isTransientAgentNetMediaError(
  error: unknown,
  opts?: { callerSignal?: AbortSignal; treatUnabortedAbortAsTimeout?: boolean; allowBusy429?: boolean },
): boolean {
  if (!error || opts?.callerSignal?.aborted) return false;
  const errObj = typeof error === 'object' ? (error as { name?: unknown; code?: unknown; status?: unknown }) : null;
  const name = typeof errObj?.name === 'string' ? errObj.name : '';
  if (name === 'TimeoutError') return true;
  if (name === 'AbortError') {
    return opts?.treatUnabortedAbortAsTimeout === true && !opts?.callerSignal?.aborted;
  }
  const code = typeof errObj?.code === 'string' ? errObj.code : '';
  if (
    code === 'SESSION_CHANGED' ||
    code === 'AGENT_NET_OWNER_CHANGED' ||
    code === 'OSS_PUT_REJECTED' ||
    code === 'INVALID_PRESIGN_URL' ||
    code === 'INVALID_UPLOAD_RESPONSE' ||
    code === 'MEDIA_TOO_LARGE' ||
    code === 'MEDIA_QUOTA'
  ) {
    return false;
  }
  if (error instanceof TypeError) return true;
  if (code === 'AGENT_NET_NETWORK_ERROR' || code === 'AGENT_NET_REQUEST_TIMEOUT') return true;
  const status = typeof errObj?.status === 'number' ? errObj.status : undefined;
  if (status !== undefined) {
    if (status === 0 || status === 408 || status >= 500) return true;
    if (status === 429 && opts?.allowBusy429 === true) return true;
    return false;
  }
  return false;
}

/**
 * Classifies whether a binary chunk `PUT /media/:id?offset=...` failure is guaranteed to
 * have occurred before the relay stored the chunk (`429 MEDIA_UPLOAD_BUSY` is checked
 * before reading the body). `503` is excluded because the relay can fail in its post-append
 * store transaction after bytes have already been appended.
 */
export function isPreWriteRetryableChunkError(error: unknown, callerSignal?: AbortSignal): boolean {
  if (!error || callerSignal?.aborted) return false;
  const errObj = typeof error === 'object' ? (error as { name?: unknown; code?: unknown; status?: unknown }) : null;
  if (errObj?.name === 'AbortError') return false;
  const code = typeof errObj?.code === 'string' ? errObj.code : '';
  if (code === 'SESSION_CHANGED' || code === 'AGENT_NET_OWNER_CHANGED') return false;
  const status = typeof errObj?.status === 'number' ? errObj.status : undefined;
  return status === 429;
}

export function formatMediaUploadError(error: unknown, fallback = 'Upload failed'): string {
  if (error instanceof Error) {
    const status = (error as { status?: unknown }).status;
    const code = (error as { code?: unknown }).code;
    const base = error.message.trim() || (typeof code === 'string' && code.trim() ? code.trim() : fallback);
    if (typeof status === 'number' && status > 0 && !base.includes(`HTTP ${status}`) && !base.includes(`(${status})`)) {
      return `${base} (HTTP ${status})`;
    }
    return base;
  }
  const text = String(error ?? '').trim();
  return text || fallback;
}

function concatBytes(parts: readonly Uint8Array[], totalLength?: number): Uint8Array {
  const len = totalLength ?? parts.reduce((sum, p) => sum + p.byteLength, 0);
  const out = new Uint8Array(len);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.byteLength;
  }
  return out;
}

function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.byteLength !== b.byteLength) return false;
  let diff = 0;
  for (let i = 0; i < a.byteLength; i += 1) diff |= a[i]! ^ b[i]!;
  return diff === 0;
}

function nonceFor(header: Uint8Array, index: number): Uint8Array {
  const nonce = new Uint8Array(12);
  nonce.set(header.subarray(33, 41), 0);
  new DataView(nonce.buffer, nonce.byteOffset, nonce.byteLength).setUint32(8, index, false);
  return nonce;
}

function aadFor(prefix: Uint8Array, index: number): Uint8Array {
  const out = new Uint8Array(prefix.byteLength + 4);
  out.set(prefix, 0);
  new DataView(out.buffer, out.byteOffset, out.byteLength).setUint32(prefix.byteLength, index, false);
  return out;
}

function deriveWrappingKey(
  privateKey: Uint8Array,
  peerPublicBytes: Uint8Array,
  salt: Uint8Array,
  binding?: string,
): Uint8Array {
  if (binding !== undefined && !/^[\x21-\x7e]{1,256}$/.test(binding)) {
    throw new Error('INVALID_MEDIA_BINDING');
  }
  const shared = x25519SharedSecret(privateKey, peerPublicBytes);
  if (!shared) throw new Error('INVALID_MEDIA_RECIPIENT_KEY');
  try {
    const info = utf8(MEDIA_INFO_PREFIX + (binding === undefined ? '' : `\0${binding}`));
    return hkdf(sha256, shared, salt, info, 32);
  } finally {
    shared.fill(0);
  }
}

function unwrapMediaKey(
  identity: Pick<BrowserAgentNetIdentity, 'transportKey' | 'transportPrivateKey'>,
  header: Uint8Array,
  binding?: string,
): Uint8Array {
  const selfPub = fromBase64Url(identity.transportKey);
  const index = [0, 1].find((i) =>
    bytesEqual(header.subarray(61 + i * 80, 93 + i * 80), selfPub),
  );
  if (index === undefined) throw new Error('MEDIA_RECIPIENT_MISMATCH');
  const wrapping = deriveWrappingKey(
    identity.transportPrivateKey,
    header.subarray(1, 33),
    header.subarray(33, 49),
    binding,
  );
  try {
    const aad = concatBytes([aadFor(header.subarray(0, 61), index), selfPub]);
    const capsule = header.subarray(93 + index * 80, 141 + index * 80);
    return gcm(wrapping, nonceFor(header, index), aad).decrypt(capsule);
  } finally {
    wrapping.fill(0);
  }
}

export async function uploadBrowserEncryptedMedia(opts: {
  api: EncryptedMediaApiPort;
  identity: Pick<BrowserAgentNetIdentity, 'transportKey'>;
  slot: string;
  recipientDeviceId: string;
  recipientTransportKey: string;
  size: number;
  contentType: string;
  read: (offset: number, length: number) => Promise<Uint8Array>;
  signal?: AbortSignal;
  onProgress?: (loadedBytes: number) => void;
  assertCurrent?: () => void;
  binding?: string;
  chunkRetryDelayMs?: number;
  onChunkRetry?: (error: unknown) => void;
}): Promise<{ key: string; size: number; contentType: string; sha256: string }> {
  const { api, identity, slot, recipientDeviceId, recipientTransportKey, size, contentType, read } = opts;
  if (!Number.isSafeInteger(size) || size <= 0 || size > MAX_PLAINTEXT_BYTES) {
    throw new Error('INVALID_MEDIA_SIZE');
  }

  const check = () => {
    opts.signal?.throwIfAborted();
    opts.assertCurrent?.();
  };

  const ephemeral = x25519GenerateKeyPair();
  const salt = randomBytes(16);
  const header = new Uint8Array(HEADER);
  header[0] = 3;
  header.set(ephemeral.publicKey, 1);
  header.set(salt, 33);
  const headerView = new DataView(header.buffer, header.byteOffset, header.byteLength);
  headerView.setUint32(49, BLOCK, false);
  headerView.setBigUint64(53, BigInt(size), false);

  const contentKey = randomBytes(32);
  const plainHash = sha256.create();
  let mediaId: string | undefined;

  try {
    check();
    const recipientKeys = [identity.transportKey, recipientTransportKey];
    for (let index = 0; index < recipientKeys.length; index += 1) {
      const pubBytes = fromBase64Url(recipientKeys[index]!);
      if (pubBytes.byteLength !== 32) throw new Error('INVALID_MEDIA_RECIPIENT_KEY');
      const offset = 61 + index * 80;
      header.set(pubBytes, offset);
      const wrapping = deriveWrappingKey(ephemeral.privateKey, pubBytes, salt, opts.binding);
      try {
        const aad = concatBytes([aadFor(header.subarray(0, 61), index), pubBytes]);
        const sealed = gcm(wrapping, nonceFor(header, index), aad).encrypt(contentKey);
        header.set(sealed, offset + 32);
      } finally {
        wrapping.fill(0);
      }
    }

    const headerSha256 = bytesToHex(sha256(header));
    const totalEncrypted = encryptedMediaSize(size);
    const created = await api.createMedia(recipientDeviceId, totalEncrypted, opts.signal);
    mediaId = created.id;
    check();
    if (
      !Number.isSafeInteger(created.chunkBytes) ||
      created.chunkBytes < BLOCK + TAG_BYTES ||
      created.chunkBytes > MAX_MEDIA_BINARY_CHUNK_BYTES
    ) {
      throw new Error('MEDIA_STREAM_UNSUPPORTED');
    }

    let batch: Uint8Array[] = [header];
    let batchBytes = header.byteLength;
    let written = 0;

    const flush = async () => {
      check();
      const body = concatBytes(batch, batchBytes);
      let result!: { received: number; complete: boolean };
      for (let attempt = 0; attempt < 2; attempt += 1) {
        check();
        try {
          result = await api.putMediaChunk(mediaId!, written, body, opts.signal);
          break;
        } catch (err) {
          if (
            attempt === 0 &&
            !opts.signal?.aborted &&
            isPreWriteRetryableChunkError(err, opts.signal)
          ) {
            opts.onChunkRetry?.(err);
            const delayMs = opts.chunkRetryDelayMs ?? 500;
            if (delayMs > 0) {
              await new Promise<void>((resolve, reject) => {
                if (opts.signal?.aborted) {
                  reject(opts.signal.reason ?? new DOMException('Aborted', 'AbortError'));
                  return;
                }
                const timer = setTimeout(() => {
                  opts.signal?.removeEventListener('abort', onAbort);
                  resolve();
                }, delayMs);
                const onAbort = () => {
                  clearTimeout(timer);
                  reject(opts.signal!.reason ?? new DOMException('Aborted', 'AbortError'));
                };
                opts.signal?.addEventListener('abort', onAbort, { once: true });
              });
            }
            check();
            continue;
          }
          throw err;
        }
      }
      check();
      written += batchBytes;
      if (result.received !== written) throw new Error('MEDIA_OFFSET_MISMATCH');
      batch = [];
      batchBytes = 0;
    };

    for (let offset = 0, index = 0; offset < size; offset += BLOCK, index += 1) {
      check();
      const expected = Math.min(BLOCK, size - offset);
      const plain = await read(offset, expected);
      check();
      if (plain.byteLength !== expected) throw new Error('MEDIA_SOURCE_CHANGED');
      plainHash.update(plain);
      const encrypted = gcm(contentKey, nonceFor(header, index), aadFor(header, index)).encrypt(plain);
      if (batchBytes + encrypted.byteLength > created.chunkBytes) {
        await flush();
      }
      batch.push(encrypted);
      batchBytes += encrypted.byteLength;
      opts.onProgress?.(Math.min(size, offset + plain.byteLength));
    }

    if (batchBytes > 0) await flush();
    if (written !== totalEncrypted) throw new Error('MEDIA_SIZE_MISMATCH');

    const key = buildAgentNetMediaKey({
      slot,
      networkId: api.certificate.networkId,
      id: mediaId,
      headerSha256,
      contentType,
    });
    return {
      key,
      size,
      contentType,
      sha256: bytesToHex(plainHash.digest()),
    };
  } catch (error) {
    if (mediaId) {
      await api
        .request('DELETE', `/media/${encodeURIComponent(mediaId)}`, undefined, {
          signal: AbortSignal.timeout(3_000),
        })
        .catch(() => undefined);
    }
    throw error;
  } finally {
    ephemeral.privateKey.fill(0);
    contentKey.fill(0);
  }
}

async function readExactBytes(
  response: Response,
  expectedLength: number,
  check: () => void,
  onByteProgress?: (bytes: number) => void,
): Promise<Uint8Array> {
  if (!response.body) {
    const buf = new Uint8Array(await response.arrayBuffer());
    check();
    if (buf.byteLength !== expectedLength) throw new Error('MEDIA_INCOMPLETE');
    onByteProgress?.(buf.byteLength);
    return buf;
  }
  const reader = response.body.getReader();
  const out = new Uint8Array(expectedLength);
  let offset = 0;
  try {
    while (offset < expectedLength) {
      const chunk = await reader.read();
      check();
      if (chunk.done) throw new Error('MEDIA_INCOMPLETE');
      if (chunk.value.byteLength > expectedLength - offset) {
        throw new Error('INVALID_MEDIA_HEADER');
      }
      out.set(chunk.value, offset);
      offset += chunk.value.byteLength;
      onByteProgress?.(chunk.value.byteLength);
    }
    return out;
  } finally {
    await reader.cancel().catch(() => undefined);
  }
}

export async function openBrowserEncryptedMedia(opts: {
  api: EncryptedMediaApiPort;
  identity: Pick<BrowserAgentNetIdentity, 'transportKey' | 'transportPrivateKey'>;
  key: string;
  signal?: AbortSignal;
  assertCurrent?: () => void;
  binding?: string;
}): Promise<{ bytes: Uint8Array; contentType: string; size: number }> {
  const parsed = parseAgentNetMediaKey(opts.key);
  if (!parsed) throw new Error('INVALID_MEDIA_KEY');

  const check = () => {
    opts.signal?.throwIfAborted();
    opts.assertCurrent?.();
  };

  check();
  const header = await opts.api.withMediaResponse(
    parsed.id,
    `bytes=0-${HEADER - 1}`,
    async (response, onByteProgress) => {
      if (
        response.status !== 206 ||
        !/^bytes 0-220\/\d+$/.test(response.headers.get('content-range') ?? '')
      ) {
        await response.body?.cancel().catch(() => undefined);
        throw new Error('INVALID_MEDIA_HEADER');
      }
      const rawHeader = await readExactBytes(response, HEADER, check, onByteProgress);
      const view = new DataView(rawHeader.buffer, rawHeader.byteOffset, rawHeader.byteLength);
      if (
        rawHeader[0] !== 3 ||
        view.getUint32(49, false) !== BLOCK ||
        bytesToHex(sha256(rawHeader)) !== parsed.headerSha256
      ) {
        throw new Error('INVALID_MEDIA_HEADER');
      }
      const size = Number(view.getBigUint64(53, false));
      const totalEncrypted = encryptedMediaSize(size);
      if (
        !Number.isSafeInteger(size) ||
        size < 0 ||
        size > MAX_PLAINTEXT_BYTES ||
        totalEncrypted > MAX_MEDIA_OBJECT_BYTES ||
        response.headers.get('content-range') !== `bytes 0-${HEADER - 1}/${totalEncrypted}`
      ) {
        throw new Error('INVALID_MEDIA_HEADER');
      }
      if (size > MAX_BROWSER_IN_MEMORY_MEDIA_BYTES) {
        throw new Error('MEDIA_TOO_LARGE_FOR_BROWSER');
      }
      return { rawHeader, size, totalEncrypted };
    },
    opts.signal,
  );

  const key = unwrapMediaKey(opts.identity, header.rawHeader, opts.binding);
  try {
    if (header.size === 0) {
      return { bytes: new Uint8Array(0), contentType: parsed.contentType, size: 0 };
    }
    const cipherStart = HEADER;
    const cipherEnd = header.totalEncrypted - 1;
    const cipherLength = cipherEnd - cipherStart + 1;
    const cipherBytes = await opts.api.withMediaResponse(
      parsed.id,
      `bytes=${cipherStart}-${cipherEnd}`,
      async (response, onByteProgress) => {
        if (
          response.status !== 206 ||
          response.headers.get('content-range') !==
            `bytes ${cipherStart}-${cipherEnd}/${header.totalEncrypted}`
        ) {
          await response.body?.cancel().catch(() => undefined);
          throw new Error('INVALID_MEDIA_RANGE');
        }
        return readExactBytes(response, cipherLength, check, onByteProgress);
      },
      opts.signal,
    );

    const out = new Uint8Array(header.size);
    let cipherOffset = 0;
    let plainOffset = 0;
    const blockCount = Math.ceil(header.size / BLOCK);
    for (let index = 0; index < blockCount; index += 1) {
      check();
      const plainLen = Math.min(BLOCK, header.size - plainOffset);
      const encLen = plainLen + TAG_BYTES;
      const encryptedBlock = cipherBytes.subarray(cipherOffset, cipherOffset + encLen);
      const plainBlock = gcm(key, nonceFor(header.rawHeader, index), aadFor(header.rawHeader, index)).decrypt(
        encryptedBlock,
      );
      out.set(plainBlock, plainOffset);
      cipherOffset += encLen;
      plainOffset += plainLen;
    }
    return { bytes: out, contentType: parsed.contentType, size: header.size };
  } finally {
    key.fill(0);
  }
}

export async function sha256BlobHex(
  blob: Blob,
  opts?: { signal?: AbortSignal; onProgress?: (bytes: number) => void },
): Promise<string> {
  const hash = sha256.create();
  for (let offset = 0; offset < blob.size; offset += BLOCK) {
    opts?.signal?.throwIfAborted();
    const end = Math.min(blob.size, offset + BLOCK);
    const chunk = new Uint8Array(await blob.slice(offset, end).arrayBuffer());
    opts?.signal?.throwIfAborted();
    hash.update(chunk);
    opts?.onProgress?.(end);
  }
  return bytesToHex(hash.digest());
}

/** Matches Desktop `outboundImageCompress.ts` and Mobile `mobileImageAttachment.ts` limits. */
export const OUTBOUND_IMAGE_MAX_EDGE = 2048;
export const OUTBOUND_IMAGE_JPEG_QUALITY = 0.8;
export const OUTBOUND_IMAGE_RECOMPRESS_MIN_BYTES = 1024 * 1024;
export const OUTBOUND_IMAGE_INPUT_MAX_BYTES = 48 * 1024 * 1024;
const OUTBOUND_IMAGE_COMPRESS_TIMEOUT_MS = 5_000;

export interface BrowserImageCompressionPlan {
  mimeType: 'image/jpeg' | 'image/png';
  skipWithoutResize: boolean;
}

export function planBrowserImageCompression(
  mimeType: string | undefined,
  size: number,
): BrowserImageCompressionPlan | null {
  if (!Number.isSafeInteger(size) || size <= 0 || size > OUTBOUND_IMAGE_INPUT_MAX_BYTES) {
    return null;
  }
  const normalized = mimeType?.trim().toLowerCase() ?? '';
  if (normalized === 'image/png') {
    return { mimeType: 'image/png', skipWithoutResize: true };
  }
  if (normalized === 'image/jpeg' || normalized === 'image/jpg') {
    return {
      mimeType: 'image/jpeg',
      skipWithoutResize: size <= OUTBOUND_IMAGE_RECOMPRESS_MIN_BYTES,
    };
  }
  return null;
}

async function defaultBrowserImageTransform(input: {
  blob: Blob;
  maxEdge: number;
  mimeType: 'image/jpeg' | 'image/png';
  quality: number;
  skipWithoutResize: boolean;
}): Promise<Blob | null> {
  if (typeof createImageBitmap !== 'function') return null;
  const bitmap = await createImageBitmap(input.blob);
  try {
    const { width, height } = bitmap;
    if (!width || !height) return null;
    const longest = Math.max(width, height);
    const needsResize = longest > input.maxEdge;
    if (!needsResize && input.skipWithoutResize) return null;
    const scale = needsResize ? input.maxEdge / longest : 1;
    const targetWidth = Math.max(1, Math.round(width * scale));
    const targetHeight = Math.max(1, Math.round(height * scale));
    if (typeof OffscreenCanvas !== 'undefined') {
      const canvas = new OffscreenCanvas(targetWidth, targetHeight);
      const ctx = canvas.getContext('2d');
      if (!ctx) return null;
      ctx.drawImage(bitmap, 0, 0, targetWidth, targetHeight);
      return await canvas.convertToBlob({
        type: input.mimeType,
        ...(input.mimeType === 'image/jpeg' ? { quality: input.quality } : {}),
      });
    }
    if (typeof document !== 'undefined') {
      const canvas = document.createElement('canvas');
      canvas.width = targetWidth;
      canvas.height = targetHeight;
      const ctx = canvas.getContext('2d');
      if (!ctx) return null;
      ctx.drawImage(bitmap, 0, 0, targetWidth, targetHeight);
      return await new Promise<Blob | null>((resolve) => {
        canvas.toBlob(
          (result) => resolve(result),
          input.mimeType,
          input.mimeType === 'image/jpeg' ? input.quality : undefined,
        );
      });
    }
    return null;
  } finally {
    bitmap.close();
  }
}

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a] as const;
const MAX_PNG_HEADER_CHUNKS = 64;

/**
 * Returns true if `blob` is an animated PNG (APNG), detected by the presence of
 * an `acTL` chunk before the first `IDAT` chunk. Reads only 8-byte chunk headers.
 */
export async function isAnimatedPng(blob: Blob, signal?: AbortSignal): Promise<boolean> {
  if (blob.size < 20) return false;
  signal?.throwIfAborted();
  const sig = new Uint8Array(await blob.slice(0, 8).arrayBuffer());
  signal?.throwIfAborted();
  for (let i = 0; i < PNG_SIGNATURE.length; i += 1) {
    if (sig[i] !== PNG_SIGNATURE[i]) return false;
  }
  let offset = 8;
  let scanned = 0;
  for (; scanned < MAX_PNG_HEADER_CHUNKS && offset + 8 <= blob.size; scanned += 1) {
    signal?.throwIfAborted();
    const headerBuf = await blob.slice(offset, offset + 8).arrayBuffer();
    signal?.throwIfAborted();
    if (headerBuf.byteLength < 8) return false;
    const view = new DataView(headerBuf);
    const length = view.getUint32(0, false);
    const b4 = view.getUint8(4);
    const b5 = view.getUint8(5);
    const b6 = view.getUint8(6);
    const b7 = view.getUint8(7);
    // 'acTL' (0x61 0x63 0x54 0x4C) must precede the first 'IDAT' (0x49 0x44 0x41 0x54)
    if (b4 === 0x61 && b5 === 0x63 && b6 === 0x54 && b7 === 0x4c) return true;
    if (b4 === 0x49 && b5 === 0x44 && b6 === 0x41 && b7 === 0x54) return false;
    if (b4 === 0x49 && b5 === 0x45 && b6 === 0x4e && b7 === 0x44) return false;
    const nextOffset = offset + 12 + length;
    if (!Number.isSafeInteger(nextOffset) || nextOffset <= offset) return false;
    offset = nextOffset;
  }
  // If we hit the chunk scan cap without seeing IDAT/IEND while unread chunks remain,
  // conservatively skip compression so an APNG with >63 metadata chunks before acTL is preserved.
  if (scanned >= MAX_PNG_HEADER_CHUNKS && offset + 8 <= blob.size) {
    return true;
  }
  return false;
}

/**
 * Downsamples oversized PNG/JPEG images (and re-encodes >1 MiB JPEGs) before upload,
 * matching Desktop `outboundImageCompress.ts`. Never inflates, preserves animated PNGs,
 * and silently falls back to the original bytes on error or soft timeout.
 */
export async function compressBrowserImageForUpload(
  blob: Blob,
  mimeType: string | undefined,
  opts?: {
    signal?: AbortSignal;
    timeoutMs?: number;
    transform?: (input: {
      blob: Blob;
      maxEdge: number;
      mimeType: 'image/jpeg' | 'image/png';
      quality: number;
      skipWithoutResize: boolean;
    }) => Promise<Blob | null>;
  },
): Promise<{ blob: Blob; mimeType: 'image/jpeg' | 'image/png' } | null> {
  opts?.signal?.throwIfAborted();
  const plan = planBrowserImageCompression(mimeType, blob.size);
  if (!plan) return null;
  if (plan.mimeType === 'image/png' && (await isAnimatedPng(blob, opts?.signal))) {
    return null;
  }
  const transform = opts?.transform ?? defaultBrowserImageTransform;
  const timeoutMs = opts?.timeoutMs ?? OUTBOUND_IMAGE_COMPRESS_TIMEOUT_MS;

  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;
  try {
    const out = await Promise.race<Blob | null>([
      transform({
        blob,
        maxEdge: OUTBOUND_IMAGE_MAX_EDGE,
        mimeType: plan.mimeType,
        quality: OUTBOUND_IMAGE_JPEG_QUALITY,
        skipWithoutResize: plan.skipWithoutResize,
      }),
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error('IMAGE_COMPRESS_TIMEOUT')), timeoutMs);
      }),
      ...(opts?.signal
        ? [
            new Promise<never>((_resolve, reject) => {
              onAbort = () => reject(opts.signal!.reason ?? new DOMException('Aborted', 'AbortError'));
              if (opts.signal!.aborted) onAbort();
              else opts.signal!.addEventListener('abort', onAbort, { once: true });
            }),
          ]
        : []),
    ]);
    opts?.signal?.throwIfAborted();
    if (!out || out.size <= 0 || out.size >= blob.size) return null;
    return { blob: out, mimeType: plan.mimeType };
  } catch (err) {
    if (opts?.signal?.aborted) throw err;
    return null;
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    if (onAbort && opts?.signal) opts.signal.removeEventListener('abort', onAbort);
  }
}

/**
 * Bounded in-memory preview registry for locally uploaded images.
 *
 * Lets sent image bubbles render instantaneously even while Desktop is still
 * materializing `xdt-oss-attach://` into `cindy-media://`, or when a user reopens
 * a thread in the same browser session.
 */
interface LocalImagePreviewEntry {
  url: string;
  mimeType: string;
  size: number;
}

const MAX_LOCAL_PREVIEW_ENTRIES = 64;

export class SentMediaPreviewCache {
  private readonly byKey = new Map<string, LocalImagePreviewEntry>();
  private readonly refCounts = new Map<string, number>();

  register(keys: readonly string[], blob: Blob, mimeType: string): string | null {
    if (typeof URL === 'undefined' || typeof URL.createObjectURL !== 'function') return null;
    const validKeys = keys.map((k) => k.trim()).filter(Boolean);
    if (validKeys.length === 0) return null;
    const blobUrl = URL.createObjectURL(blob);
    const entry: LocalImagePreviewEntry = { url: blobUrl, mimeType, size: blob.size };
    for (const key of validKeys) {
      this.deleteKey(key);
      this.byKey.set(key, entry);
      this.refCounts.set(blobUrl, (this.refCounts.get(blobUrl) ?? 0) + 1);
    }
    while (this.byKey.size > MAX_LOCAL_PREVIEW_ENTRIES) {
      const oldest = this.byKey.keys().next().value as string | undefined;
      if (!oldest) break;
      this.deleteKey(oldest);
    }
    return blobUrl;
  }

  lookup(urlOrRef: string, sha256Hex?: string): LocalImagePreviewEntry | null {
    const direct = this.byKey.get(urlOrRef);
    if (direct) return direct;
    if (sha256Hex) {
      const byHash = this.byKey.get(`sha256:${sha256Hex}`);
      if (byHash) return byHash;
    }
    return null;
  }

  clear(): void {
    for (const key of [...this.byKey.keys()]) {
      this.deleteKey(key);
    }
  }

  private deleteKey(key: string): void {
    const prev = this.byKey.get(key);
    if (!prev) return;
    this.byKey.delete(key);
    const nextCount = (this.refCounts.get(prev.url) ?? 1) - 1;
    if (nextCount <= 0) {
      this.refCounts.delete(prev.url);
      if (typeof URL !== 'undefined' && typeof URL.revokeObjectURL === 'function') {
        URL.revokeObjectURL(prev.url);
      }
    } else {
      this.refCounts.set(prev.url, nextCount);
    }
  }
}

export const sentMediaPreviewCache = getOrCreateShellSingleton(
  'sentMediaPreviewCache',
  () => new SentMediaPreviewCache(),
);

export interface CachedRemoteMediaEntry {
  url: string;
  mimeType: string;
  size: number;
  /** Optional override for bytes retained in browser memory (defaults to 0 for http(s) URLs). */
  retainedBytes?: number;
  revoke?: () => void;
  expiresAt?: number;
}

const MAX_REMOTE_THUMB_CACHE_ENTRIES = 128;
const MAX_REMOTE_THUMB_CACHE_BYTES = 48 * 1024 * 1024;
const MAX_REMOTE_VIDEO_CACHE_ENTRIES = 16;
const MAX_REMOTE_VIDEO_CACHE_BYTES = 96 * 1024 * 1024;

export const MEDIA_EXCEEDS_MAX_BYTES_CODE = 'MEDIA_EXCEEDS_MAX_BYTES';

export function createMediaExceedsMaxBytesError(size: number, maxBytes: number): Error & {
  code: typeof MEDIA_EXCEEDS_MAX_BYTES_CODE;
  size: number;
  maxBytes: number;
} {
  return Object.assign(
    new Error(`${MEDIA_EXCEEDS_MAX_BYTES_CODE}:${size}:${maxBytes}`),
    { code: MEDIA_EXCEEDS_MAX_BYTES_CODE as typeof MEDIA_EXCEEDS_MAX_BYTES_CODE, size, maxBytes },
  );
}

export function parseMediaExceedsMaxBytesError(error: unknown): { size: number; maxBytes: number } | null {
  if (!error || typeof error !== 'object') return null;
  const err = error as { code?: unknown; size?: unknown; maxBytes?: unknown; message?: unknown };
  if (
    err.code === MEDIA_EXCEEDS_MAX_BYTES_CODE &&
    typeof err.size === 'number' &&
    typeof err.maxBytes === 'number'
  ) {
    return { size: err.size, maxBytes: err.maxBytes };
  }
  if (typeof err.message === 'string') {
    const match = /MEDIA_EXCEEDS_MAX_BYTES:(\d+):(\d+)/.exec(err.message);
    if (match) {
      return { size: Number(match[1]), maxBytes: Number(match[2]) };
    }
  }
  return null;
}

export const MEDIA_PREFLIGHT_UNSUPPORTED_CODE = 'MEDIA_PREFLIGHT_UNSUPPORTED';

export function createMediaPreflightUnsupportedError(): Error & {
  code: typeof MEDIA_PREFLIGHT_UNSUPPORTED_CODE;
} {
  return Object.assign(new Error(MEDIA_PREFLIGHT_UNSUPPORTED_CODE), {
    code: MEDIA_PREFLIGHT_UNSUPPORTED_CODE as typeof MEDIA_PREFLIGHT_UNSUPPORTED_CODE,
  });
}

export function isMediaPreflightUnsupportedError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const err = error as { code?: unknown; message?: unknown };
  return (
    err.code === MEDIA_PREFLIGHT_UNSUPPORTED_CODE ||
    (typeof err.message === 'string' && err.message.includes(MEDIA_PREFLIGHT_UNSUPPORTED_CODE))
  );
}

interface RemoteMediaSlot {
  entry: CachedRemoteMediaEntry;
  bytes: number;
  pins: number;
  evicted: boolean;
  revoked: boolean;
  /** Present when an oversized (> maxTotalBytes) entry is tracked only while actively leased. */
  oversizedKey?: string;
}

interface RemoteMediaInFlight {
  promise: Promise<RemoteMediaSlot | null>;
  controller: AbortController;
  consumers: number;
  settledSlot: RemoteMediaSlot | null;
}

export interface AcquiredRemoteMediaEntry {
  entry: CachedRemoteMediaEntry;
  release: () => void;
}

/**
 * Bounded LRU cache + single-flight coalescer for remote media thumbnails and video previews.
 * Prevents repeated remote media fetches when switching tabs or opening the lightbox, keeps
 * object URLs alive while mounted consumers hold a lease, and cancels in-flight loads once
 * the last waiting consumer leaves.
 */
export class RemoteMediaCache {
  private readonly entries = new Map<string, RemoteMediaSlot>();
  private readonly oversizedLeased = new Map<string, RemoteMediaSlot>();
  private readonly inFlight = new Map<string, RemoteMediaInFlight>();
  private readonly maxEntries: number;
  private readonly maxTotalBytes: number;
  private totalBytes = 0;
  private generation = 0;

  constructor(opts?: { maxEntries?: number; maxTotalBytes?: number }) {
    this.maxEntries = opts?.maxEntries ?? MAX_REMOTE_THUMB_CACHE_ENTRIES;
    this.maxTotalBytes = opts?.maxTotalBytes ?? Number.POSITIVE_INFINITY;
  }

  private revokeSlotIfUnpinned(slot: RemoteMediaSlot): void {
    if (slot.pins <= 0 && slot.evicted) {
      if (slot.oversizedKey && this.oversizedLeased.get(slot.oversizedKey) === slot) {
        this.oversizedLeased.delete(slot.oversizedKey);
      }
      if (!slot.revoked) {
        slot.revoked = true;
        slot.entry.revoke?.();
      }
    }
  }

  private adoptPin(slot: RemoteMediaSlot): AcquiredRemoteMediaEntry {
    let released = false;
    return {
      entry: slot.entry,
      release: () => {
        if (released) return;
        released = true;
        slot.pins = Math.max(0, slot.pins - 1);
        this.revokeSlotIfUnpinned(slot);
      },
    };
  }

  private pinSlot(slot: RemoteMediaSlot): AcquiredRemoteMediaEntry {
    slot.pins += 1;
    return this.adoptPin(slot);
  }

  private entryBytes(entry: CachedRemoteMediaEntry): number {
    // Only charge the byte budget for payloads actually retained in browser memory:
    // - presigned http(s) URLs keep only the URL string (bounded by `maxEntries` & `expiresAt`);
    // - `data:` URLs retain the base64-encoded string in JS memory, so charge their encoded length
    //   while keeping `entry.size` in decoded bytes for caller size checks;
    // - `blob:` / revocable entries retain the Blob payload (`entry.size`).
    if (typeof entry.retainedBytes === 'number' && Number.isFinite(entry.retainedBytes)) {
      return Math.max(0, entry.retainedBytes);
    }
    if (!entry.revoke && /^https?:\/\//i.test(entry.url)) {
      return 0;
    }
    if (!entry.revoke && /^data:/i.test(entry.url)) {
      return Math.max(0, entry.url.length);
    }
    return Math.max(0, entry.size);
  }

  private getSlot(key: string): RemoteMediaSlot | null {
    const slot = this.entries.get(key);
    if (slot) {
      if (slot.entry.expiresAt !== undefined && Date.now() >= slot.entry.expiresAt) {
        this.entries.delete(key);
        this.totalBytes = Math.max(0, this.totalBytes - slot.bytes);
        slot.evicted = true;
        this.revokeSlotIfUnpinned(slot);
        return null;
      }
      // Touch LRU order
      this.entries.delete(key);
      this.entries.set(key, slot);
      return slot;
    }
    const oversized = this.oversizedLeased.get(key);
    if (!oversized) return null;
    if (
      oversized.revoked ||
      oversized.pins <= 0 ||
      (oversized.entry.expiresAt !== undefined && Date.now() >= oversized.entry.expiresAt)
    ) {
      this.oversizedLeased.delete(key);
      this.revokeSlotIfUnpinned(oversized);
      return null;
    }
    return oversized;
  }

  peek(key: string): CachedRemoteMediaEntry | null {
    const slot = this.entries.get(key);
    if (slot) {
      if (slot.entry.expiresAt !== undefined && Date.now() >= slot.entry.expiresAt) {
        return null;
      }
      return slot.entry;
    }
    const oversized = this.oversizedLeased.get(key);
    if (!oversized) return null;
    if (
      oversized.revoked ||
      oversized.pins <= 0 ||
      (oversized.entry.expiresAt !== undefined && Date.now() >= oversized.entry.expiresAt)
    ) {
      return null;
    }
    return oversized.entry;
  }

  get(key: string): CachedRemoteMediaEntry | null {
    return this.getSlot(key)?.entry ?? null;
  }

  acquire(key: string): AcquiredRemoteMediaEntry | null {
    const slot = this.getSlot(key);
    return slot ? this.pinSlot(slot) : null;
  }

  /**
   * Stores `entry` under `key` (subject to entry/byte budgets) with an initial pin held until
   * `releaseBase()` is called, plus a `cloneLease()` factory so multi-waiter callers (such as
   * follower-tab RPC coalescing) can hand each waiter an independent lease even for oversized
   * unstored entries.
   */
  storeWithLeases(
    key: string,
    entry: CachedRemoteMediaEntry,
  ): { cloneLease: () => AcquiredRemoteMediaEntry; releaseBase: () => void } {
    const slot = this.set(key, entry);
    const base = this.pinSlot(slot);
    return {
      cloneLease: () => this.pinSlot(slot),
      releaseBase: base.release,
    };
  }

  /**
   * Joins an already-cached or currently in-flight load for `key` without starting a new load.
   * Increments the shared consumer count while awaiting so another viewer leaving will not abort
   * the transfer while this consumer is still waiting.
   */
  async joinInFlight(
    key: string,
    consumerSignal?: AbortSignal,
  ): Promise<AcquiredRemoteMediaEntry | null> {
    consumerSignal?.throwIfAborted();
    const cached = this.getSlot(key);
    if (cached) return this.pinSlot(cached);
    const activeFlight = this.inFlight.get(key);
    if (!activeFlight) return null;

    activeFlight.consumers += 1;
    if (activeFlight.settledSlot) {
      activeFlight.settledSlot.pins += 1;
    }
    let decremented = false;
    const leave = (claimed: boolean) => {
      if (decremented) return;
      decremented = true;
      activeFlight.consumers = Math.max(0, activeFlight.consumers - 1);
      if (!claimed && activeFlight.settledSlot) {
        activeFlight.settledSlot.pins = Math.max(0, activeFlight.settledSlot.pins - 1);
        this.revokeSlotIfUnpinned(activeFlight.settledSlot);
      }
      if (activeFlight.consumers === 0 && this.inFlight.get(key) === activeFlight) {
        this.inFlight.delete(key);
        activeFlight.controller.abort(
          consumerSignal?.reason ?? new DOMException('Aborted', 'AbortError'),
        );
      }
    };

    if (!consumerSignal) {
      let claimed = false;
      try {
        const slot = await activeFlight.promise;
        if (!slot) return null;
        claimed = true;
        leave(true);
        return this.adoptPin(slot);
      } finally {
        if (!claimed) leave(false);
      }
    }

    return new Promise<AcquiredRemoteMediaEntry | null>((resolve, reject) => {
      if (consumerSignal.aborted) {
        leave(false);
        reject(consumerSignal.reason ?? new DOMException('Aborted', 'AbortError'));
        return;
      }
      const onAbort = () => {
        leave(false);
        reject(consumerSignal.reason ?? new DOMException('Aborted', 'AbortError'));
      };
      consumerSignal.addEventListener('abort', onAbort, { once: true });
      activeFlight.promise.then(
        (slot) => {
          consumerSignal.removeEventListener('abort', onAbort);
          if (consumerSignal.aborted) {
            leave(false);
            reject(consumerSignal.reason ?? new DOMException('Aborted', 'AbortError'));
            return;
          }
          if (!slot) {
            leave(false);
            resolve(null);
            return;
          }
          leave(true);
          resolve(this.adoptPin(slot));
        },
        (error) => {
          consumerSignal.removeEventListener('abort', onAbort);
          leave(false);
          reject(error);
        },
      );
    });
  }

  /**
   * Acquires a pinned lease on a cached entry, or starts/joins a shared load that aborts
   * automatically if every waiting consumer cancels before completion.
   */
  async acquireOrLoad(
    key: string,
    load: (signal: AbortSignal) => Promise<CachedRemoteMediaEntry>,
    consumerSignal?: AbortSignal,
  ): Promise<AcquiredRemoteMediaEntry> {
    consumerSignal?.throwIfAborted();
    const cached = this.getSlot(key);
    if (cached) return this.pinSlot(cached);

    let flight = this.inFlight.get(key);
    if (!flight) {
      const gen = this.generation;
      const controller = new AbortController();
      const created: RemoteMediaInFlight = {
        controller,
        consumers: 0,
        settledSlot: null,
        promise: Promise.resolve(null),
      };
      created.promise = load(controller.signal)
        .then((entry) => {
          if (this.generation !== gen || controller.signal.aborted || created.consumers === 0) {
            entry.revoke?.();
            return null;
          }
          const slot = this.set(key, entry);
          // Pre-pin once per active waiter at insertion so a concurrently settling load cannot
          // evict and revoke the blob before waiters receive their leases, and an oversized
          // unstored entry revokes cleanly if the last waiter cancels before claiming it.
          slot.pins += created.consumers;
          created.settledSlot = slot;
          return slot;
        })
        .finally(() => {
          if (this.inFlight.get(key) === created) {
            this.inFlight.delete(key);
          }
        });
      // Prevent unhandled rejection if every consumer aborts before `load` rejects.
      created.promise.catch(() => undefined);
      this.inFlight.set(key, created);
      flight = created;
    }

    const activeFlight = flight;
    activeFlight.consumers += 1;
    if (activeFlight.settledSlot) {
      activeFlight.settledSlot.pins += 1;
    }
    let decremented = false;
    const leave = (claimed: boolean) => {
      if (decremented) return;
      decremented = true;
      activeFlight.consumers = Math.max(0, activeFlight.consumers - 1);
      if (!claimed && activeFlight.settledSlot) {
        activeFlight.settledSlot.pins = Math.max(0, activeFlight.settledSlot.pins - 1);
        this.revokeSlotIfUnpinned(activeFlight.settledSlot);
      }
      if (activeFlight.consumers === 0 && this.inFlight.get(key) === activeFlight) {
        this.inFlight.delete(key);
        activeFlight.controller.abort(
          consumerSignal?.reason ?? new DOMException('Aborted', 'AbortError'),
        );
      }
    };

    if (!consumerSignal) {
      let claimed = false;
      try {
        const slot = await activeFlight.promise;
        if (!slot) throw new DOMException('Aborted', 'AbortError');
        claimed = true;
        leave(true);
        return this.adoptPin(slot);
      } finally {
        if (!claimed) leave(false);
      }
    }

    return new Promise<AcquiredRemoteMediaEntry>((resolve, reject) => {
      if (consumerSignal.aborted) {
        leave(false);
        reject(consumerSignal.reason ?? new DOMException('Aborted', 'AbortError'));
        return;
      }
      const onAbort = () => {
        leave(false);
        reject(consumerSignal.reason ?? new DOMException('Aborted', 'AbortError'));
      };
      consumerSignal.addEventListener('abort', onAbort, { once: true });
      activeFlight.promise.then(
        (slot) => {
          consumerSignal.removeEventListener('abort', onAbort);
          if (consumerSignal.aborted) {
            leave(false);
            reject(consumerSignal.reason ?? new DOMException('Aborted', 'AbortError'));
            return;
          }
          if (!slot) {
            leave(false);
            reject(new DOMException('Aborted', 'AbortError'));
            return;
          }
          leave(true);
          resolve(this.adoptPin(slot));
        },
        (error) => {
          consumerSignal.removeEventListener('abort', onAbort);
          leave(false);
          reject(error);
        },
      );
    });
  }

  private set(key: string, entry: CachedRemoteMediaEntry): RemoteMediaSlot {
    const prev = this.entries.get(key);
    if (prev) {
      this.entries.delete(key);
      this.totalBytes = Math.max(0, this.totalBytes - prev.bytes);
      if (prev.entry.url !== entry.url) {
        prev.evicted = true;
        this.revokeSlotIfUnpinned(prev);
      }
    }
    const prevOversized = this.oversizedLeased.get(key);
    if (prevOversized) {
      this.oversizedLeased.delete(key);
      if (prevOversized.entry.url !== entry.url) {
        this.revokeSlotIfUnpinned(prevOversized);
      }
    }
    const bytes = this.entryBytes(entry);
    if (bytes > this.maxTotalBytes) {
      // Do not evict existing thumbnails or retain an oversized single entry (e.g. a 60 MiB
      // un-transcodable GIF) after its viewers unmount; keep it discoverable only while leased
      // so concurrent/returning viewers share one allocation until the last lease releases.
      const slot: RemoteMediaSlot = {
        entry,
        bytes,
        pins: 0,
        evicted: true,
        revoked: false,
        oversizedKey: key,
      };
      this.oversizedLeased.set(key, slot);
      return slot;
    }
    const slot: RemoteMediaSlot = { entry, bytes, pins: 0, evicted: false, revoked: false };
    this.entries.set(key, slot);
    this.totalBytes += bytes;
    while (
      this.entries.size > this.maxEntries ||
      (this.entries.size > 1 && this.totalBytes > this.maxTotalBytes)
    ) {
      const oldestKey = this.entries.keys().next().value as string | undefined;
      if (!oldestKey) break;
      const oldest = this.entries.get(oldestKey);
      this.entries.delete(oldestKey);
      if (oldest) {
        this.totalBytes = Math.max(0, this.totalBytes - oldest.bytes);
        oldest.evicted = true;
        this.revokeSlotIfUnpinned(oldest);
      }
    }
    return slot;
  }

  delete(key: string): void {
    const existing = this.entries.get(key);
    if (existing) {
      this.entries.delete(key);
      this.totalBytes = Math.max(0, this.totalBytes - existing.bytes);
      existing.evicted = true;
      this.revokeSlotIfUnpinned(existing);
    }
    const oversized = this.oversizedLeased.get(key);
    if (oversized) {
      this.oversizedLeased.delete(key);
      this.revokeSlotIfUnpinned(oversized);
    }
  }

  clear(): void {
    this.generation += 1;
    for (const flight of this.inFlight.values()) {
      flight.controller.abort(new DOMException('Cache cleared', 'AbortError'));
    }
    this.inFlight.clear();
    for (const slot of this.entries.values()) {
      slot.evicted = true;
      this.revokeSlotIfUnpinned(slot);
    }
    this.entries.clear();
    for (const slot of this.oversizedLeased.values()) {
      slot.evicted = true;
      this.revokeSlotIfUnpinned(slot);
    }
    this.oversizedLeased.clear();
    this.totalBytes = 0;
  }
}

export const remoteMediaCache = getOrCreateShellSingleton(
  'remoteMediaCache',
  () =>
    new RemoteMediaCache({
      maxEntries: MAX_REMOTE_THUMB_CACHE_ENTRIES,
      maxTotalBytes: MAX_REMOTE_THUMB_CACHE_BYTES,
    }),
);

export const remoteVideoCache = getOrCreateShellSingleton(
  'remoteVideoCache',
  () =>
    new RemoteMediaCache({
      maxEntries: MAX_REMOTE_VIDEO_CACHE_ENTRIES,
      maxTotalBytes: MAX_REMOTE_VIDEO_CACHE_BYTES,
    }),
);

/**
 * Builds the `remoteMediaCache` key for a thumbnail fetch.
 * Content-addressed / cached Desktop schemes (`cindy-media://`, `xdt-image://`) share one entry
 * across messages, while mutable filesystem paths (`xdt-file://`, `xdt-audio://`) include an
 * optional `cacheVersion` (e.g. transcript item key) so overwritten files refresh per message.
 */
export function buildRemoteThumbCacheKey(
  deviceId: string,
  url: string,
  cacheVersion?: string,
  sha256?: string,
  videoCompat?: FilePeerVideoCompat,
): string {
  const isMutablePath = url.startsWith('xdt-file://') || url.startsWith('xdt-audio://');
  const trimmedSha = typeof sha256 === 'string' ? sha256.trim() : '';
  const parts = [
    deviceId,
    'thumb',
    isMutablePath && cacheVersion ? cacheVersion : '',
    trimmedSha,
    url,
  ];
  if (videoCompat) {
    parts.push(`compat=${videoCompat}`);
  }
  return JSON.stringify(parts);
}

export function buildRemoteVideoCacheKey(
  deviceId: string,
  url: string,
  cacheVersion?: string,
  videoCompat?: FilePeerVideoCompat,
): string {
  const isMutablePath = url.startsWith('xdt-file://') || url.startsWith('xdt-audio://');
  const compatPart = videoCompat ? `::compat=${videoCompat}` : '';
  if (isMutablePath && cacheVersion) {
    return `${deviceId}::video::v=${cacheVersion}${compatPart}::${url}`;
  }
  return `${deviceId}::video${compatPart}::${url}`;
}
