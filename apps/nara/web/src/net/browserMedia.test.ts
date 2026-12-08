// Basis: Client-aligned Agent-Net v3 encrypted media transfer and attachment wire contract for Nara web uploads.
// Coverage gap: verifies browser-side X25519/HKDF/AES-256-GCM encryption/decryption is byte-compatible with
// Desktop/Node Agent-Net v3 media, official vault slot matches Desktop/Mobile, mid-upload errors clean up remote
// objects, and serialized attachment references satisfy Desktop parseAttachmentOssRef and ImageRef schemas.
// Minimal failing input: multi-chunk (>1 MiB) upload decrypted by peer/uploader, tampered ciphertext/header,
// mid-upload chunk rejection, or .gif / image / file serialization without originalName.
// Tier: unit
import { createDecipheriv, createHash, createPrivateKey, createPublicKey, diffieHellman, hkdfSync } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { parseAgentNetMediaKey, MEDIA_ENCRYPTED_HEADER_BYTES, MEDIA_PLAINTEXT_CHUNK_BYTES } from '@cindy/agent-net-protocol';
import { parseAttachmentOssRef } from '@cindy/device-link';
import { toBase64Url } from '@cindy/agent-net/portable';
import {
  buildPersistFileRefs,
  buildPersistImageRefs,
  buildUploadedAttachment,
  categorizeAttachment,
  getAttachmentBlockType,
  resolveUploadMimeType,
  stringifyPersistedUserContent,
} from '../attachments';
import { deriveIdentityFromSeed } from './browserCrypto';
import {
  RemoteMediaCache,
  buildRemoteThumbCacheKey,
  compressBrowserImageForUpload,
  computeOfficialAgentNetSlot,
  encryptedMediaSize,
  isAnimatedPng,
  isTransientAgentNetMediaError,
  openBrowserEncryptedMedia,
  planBrowserImageCompression,
  uploadBrowserEncryptedMedia,
  type EncryptedMediaApiPort,
} from './browserMedia';

function makeInMemoryMediaApi(networkId: string, chunkBytes = 2 * 1024 * 1024) {
  const objects = new Map<string, { size: number; data: Uint8Array; written: number }>();
  const deleted: string[] = [];
  let seq = 1;

  const api: EncryptedMediaApiPort = {
    certificate: { networkId },
    async createMedia(_recipient, size) {
      const id = `00000000-0000-4000-8000-${String(seq++).padStart(12, '0')}`;
      objects.set(id, { size, data: new Uint8Array(size), written: 0 });
      return { id, chunkBytes };
    },
    async putMediaChunk(id, offset, body) {
      const entry = objects.get(id);
      if (!entry) throw new Error('NOT_FOUND');
      if (offset !== entry.written) throw new Error('MEDIA_OFFSET_MISMATCH');
      entry.data.set(body, offset);
      entry.written += body.byteLength;
      return { received: entry.written, complete: entry.written === entry.size };
    },
    async withMediaResponse(id, range, consume) {
      const entry = objects.get(id);
      if (!entry) throw Object.assign(new Error('NOT_FOUND'), { status: 404 });
      const match = /^bytes=(\d+)-(\d+)$/.exec(range);
      if (!match) throw new Error('BAD_RANGE');
      const start = Number(match[1]);
      const end = Number(match[2]);
      const slice = entry.data.slice(start, end + 1);
      const response = new Response(slice, {
        status: 206,
        headers: {
          'content-range': `bytes ${start}-${end}/${entry.size}`,
          'content-type': 'application/octet-stream',
        },
      });
      return consume(response);
    },
    async request(method, resource) {
      if (method === 'DELETE' && resource.startsWith('/media/')) {
        const id = decodeURIComponent(resource.slice('/media/'.length));
        deleted.push(id);
        objects.delete(id);
      }
      return { deleted: true } as never;
    },
  };

  return { api, objects, deleted };
}

/** Independent Node.js crypto verifier implementing `packages/agent-net-relay/src/media.ts` decryption. */
function nodeDecryptV3Media(
  ciphertext: Uint8Array,
  recipientPrivateRaw: Uint8Array,
  recipientPublicB64Url: string,
): Buffer {
  const header = Buffer.from(ciphertext.subarray(0, MEDIA_ENCRYPTED_HEADER_BYTES));
  expect(header[0]).toBe(3);
  expect(header.readUInt32BE(49)).toBe(MEDIA_PLAINTEXT_CHUNK_BYTES);
  const plainSize = Number(header.readBigUInt64BE(53));

  const pubBuf = Buffer.from(recipientPublicB64Url, 'base64url');
  const slotIdx = [0, 1].find((i) => header.subarray(61 + i * 80, 93 + i * 80).equals(pubBuf));
  expect(slotIdx).toBeDefined();

  // Build PKCS#8 X25519 private key from raw 32-byte seed for Node crypto verification.
  const pkcs8Prefix = Buffer.from('302e020100300506032b656e04220420', 'hex');
  const privKeyObj = createPrivateKey({
    key: Buffer.concat([pkcs8Prefix, Buffer.from(recipientPrivateRaw)]),
    format: 'der',
    type: 'pkcs8',
  });
  const ephemeralPubObj = createPublicKey({
    key: { kty: 'OKP', crv: 'X25519', x: header.subarray(1, 33).toString('base64url') },
    format: 'jwk',
  });
  const shared = diffieHellman({ privateKey: privKeyObj, publicKey: ephemeralPubObj });
  const wrapping = Buffer.from(
    hkdfSync('sha256', shared, header.subarray(33, 49), 'cindy-agent-net/media-key/3', 32),
  );

  const nonceFor = (index: number) => {
    const n = Buffer.alloc(12);
    header.copy(n, 0, 33, 41);
    n.writeUInt32BE(index, 8);
    return n;
  };
  const aadFor = (prefix: Buffer, index: number) => {
    const suffix = Buffer.alloc(4);
    suffix.writeUInt32BE(index);
    return Buffer.concat([prefix, suffix]);
  };

  const capsule = header.subarray(93 + slotIdx! * 80, 141 + slotIdx! * 80);
  const unwrap = createDecipheriv('aes-256-gcm', wrapping, nonceFor(slotIdx!));
  unwrap.setAAD(Buffer.concat([aadFor(header.subarray(0, 61), slotIdx!), pubBuf]));
  unwrap.setAuthTag(capsule.subarray(32));
  const contentKey = Buffer.concat([unwrap.update(capsule.subarray(0, 32)), unwrap.final()]);

  const blocks: Buffer[] = [];
  let cipherOff = MEDIA_ENCRYPTED_HEADER_BYTES;
  let remaining = plainSize;
  let index = 0;
  while (remaining > 0) {
    const plainLen = Math.min(MEDIA_PLAINTEXT_CHUNK_BYTES, remaining);
    const encBlock = Buffer.from(ciphertext.subarray(cipherOff, cipherOff + plainLen + 16));
    const dec = createDecipheriv('aes-256-gcm', contentKey, nonceFor(index));
    dec.setAAD(aadFor(header, index));
    dec.setAuthTag(encBlock.subarray(plainLen));
    blocks.push(Buffer.concat([dec.update(encBlock.subarray(0, plainLen)), dec.final()]));
    cipherOff += plainLen + 16;
    remaining -= plainLen;
    index += 1;
  }
  return Buffer.concat(blocks);
}

describe('browserMedia & client-aligned attachment protocol', () => {
  it('computes official Agent-Net vault slot byte-identically to Desktop and Mobile', () => {
    const expected = (region: string, base: string) => {
      const bytes = createHash('sha256')
        .update(JSON.stringify(['cindy-agent-net/official-vault/2', region, base]))
        .digest()
        .subarray(0, 16);
      bytes[6] = (bytes[6]! & 15) | 0x40;
      bytes[8] = (bytes[8]! & 63) | 0x80;
      const hex = bytes.toString('hex');
      return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
    };

    expect(computeOfficialAgentNetSlot('cn', 'https://agent-net.cindy.com.cn/')).toBe(
      expected('cn', 'https://agent-net.cindy.com.cn'),
    );
    expect(computeOfficialAgentNetSlot('global', 'https://agent-net.cindy.app')).toBe(
      expected('global', 'https://agent-net.cindy.app'),
    );
  });

  it('encrypts multi-chunk media compatible with Node/Desktop decryption and round-trips through openBrowserEncryptedMedia', async () => {
    const uploader = deriveIdentityFromSeed('ctx-u', toBase64Url(new Uint8Array(32).fill(11)), 'dev-web');
    const peer = deriveIdentityFromSeed('ctx-p', toBase64Url(new Uint8Array(32).fill(22)), 'dev-mac');
    const { api, objects } = makeInMemoryMediaApi('account:u1', 1_200_000);
    const slot = computeOfficialAgentNetSlot('global', 'https://agent-net.cindy.app');

    // >1 MiB plaintext to exercise 2 independent AEAD blocks and multiple HTTP chunk PUTs
    const plaintext = new Uint8Array(MEDIA_PLAINTEXT_CHUNK_BYTES + 12_345);
    for (let i = 0; i < plaintext.length; i += 1) plaintext[i] = (i * 31 + 7) & 0xff;
    const progressCalls: number[] = [];

    const uploaded = await uploadBrowserEncryptedMedia({
      api,
      identity: uploader,
      slot,
      recipientDeviceId: peer.deviceId,
      recipientTransportKey: peer.transportKey,
      size: plaintext.byteLength,
      contentType: 'image/png',
      read: async (offset, length) => plaintext.subarray(offset, offset + length),
      onProgress: (loaded) => progressCalls.push(loaded),
    });

    expect(progressCalls.at(-1)).toBe(plaintext.byteLength);
    expect(uploaded.sha256).toBe(createHash('sha256').update(plaintext).digest('hex'));

    const parsedKey = parseAgentNetMediaKey(uploaded.key);
    expect(parsedKey).toMatchObject({
      slot,
      networkId: 'account:u1',
      contentType: 'image/png',
    });

    const stored = objects.get(parsedKey!.id)!;
    expect(stored.written).toBe(encryptedMediaSize(plaintext.byteLength));

    // Verify independent Node/Desktop decryption for BOTH recipient (Desktop) and uploader (Web)
    const decryptedByPeer = nodeDecryptV3Media(stored.data, peer.transportPrivateKey, peer.transportKey);
    expect(decryptedByPeer.equals(Buffer.from(plaintext))).toBe(true);

    const decryptedByUploader = nodeDecryptV3Media(
      stored.data,
      uploader.transportPrivateKey,
      uploader.transportKey,
    );
    expect(decryptedByUploader.equals(Buffer.from(plaintext))).toBe(true);

    // Verify browser openBrowserEncryptedMedia decrypts for peer as well
    const reopened = await openBrowserEncryptedMedia({
      api,
      identity: peer,
      key: uploaded.key,
    });
    expect(reopened.contentType).toBe('image/png');
    expect(reopened.size).toBe(plaintext.byteLength);
    expect(Buffer.from(reopened.bytes).equals(Buffer.from(plaintext))).toBe(true);

    // Reject tampered ciphertext authentication tag
    stored.data[stored.data.byteLength - 1] ^= 0xff;
    await expect(
      openBrowserEncryptedMedia({ api, identity: peer, key: uploaded.key }),
    ).rejects.toThrow();
  });

  it('cleans up partial remote media object when a chunk upload fails mid-flight', async () => {
    const uploader = deriveIdentityFromSeed('ctx-u', toBase64Url(new Uint8Array(32).fill(33)), 'dev-web');
    const peer = deriveIdentityFromSeed('ctx-p', toBase64Url(new Uint8Array(32).fill(44)), 'dev-mac');
    const { api, deleted } = makeInMemoryMediaApi('account:u1', 1_100_000);
    const slot = computeOfficialAgentNetSlot('cn', 'https://agent-net.cindy.com.cn');

    const origPut = api.putMediaChunk.bind(api);
    let calls = 0;
    api.putMediaChunk = vi.fn(async (id, offset, body, signal) => {
      calls += 1;
      if (calls === 2) throw new Error('NETWORK_RESET');
      return origPut(id, offset, body, signal);
    });

    const payload = new Uint8Array(MEDIA_PLAINTEXT_CHUNK_BYTES + 100_000);
    await expect(
      uploadBrowserEncryptedMedia({
        api,
        identity: uploader,
        slot,
        recipientDeviceId: peer.deviceId,
        recipientTransportKey: peer.transportKey,
        size: payload.byteLength,
        contentType: 'application/pdf',
        read: async (offset, length) => payload.subarray(offset, offset + length),
      }),
    ).rejects.toThrow('NETWORK_RESET');

    expect(deleted).toHaveLength(1);
  });

  it('serializes attachments into Desktop-compatible xdt-oss-attach refs and persisted content JSON', () => {
    const sha = 'a'.repeat(64);
    const png = buildUploadedAttachment({
      ossKey: 'agent-net-v3/slot/key',
      name: 'screenshot.png',
      size: 4096,
      sha256: sha,
      mimeType: 'image/png',
    });
    const gif = buildUploadedAttachment({
      ossKey: 'agent-net-v3/slot/gif',
      name: 'anim.gif',
      size: 8192,
      sha256: sha,
      mimeType: 'image/gif',
    });
    const pdf = buildUploadedAttachment({
      ossKey: 'agent-net-v3/slot/doc',
      name: 'spec.pdf',
      size: 16384,
      sha256: sha,
      mimeType: 'application/pdf',
    });

    expect(png.path.startsWith('xdt-oss-attach://m/')).toBe(true);
    expect(png.url).toBe(png.path);
    expect(png.pathOrigin).toBe('desktop-host');
    expect(parseAttachmentOssRef(png.path)).toEqual({
      ossKey: 'agent-net-v3/slot/key',
      mimeType: 'image/png',
      originalName: 'screenshot.png',
      size: 4096,
      sha256: sha,
    });

    // GIF stays category:'image' for UI/persistence, but SDK block type is 'file' (matches Desktop)
    expect(categorizeAttachment('anim.gif', 'image/gif')).toBe('image');
    expect(getAttachmentBlockType(gif.category, gif.ext)).toBe('file');
    expect(gif.pathOrigin).toBeUndefined();
    expect(pdf.category).toBe('pdf');
    expect(pdf.url).toBeUndefined();

    // Persisted images MUST carry `originalName` so Desktop coerceImageRef never drops them
    expect(buildPersistImageRefs([png, gif, pdf])).toEqual([
      { url: png.path, originalName: 'screenshot.png', mimeType: 'image/png', size: 4096, sha256: sha },
      { url: gif.path, originalName: 'anim.gif', mimeType: 'image/gif', size: 8192, sha256: sha },
    ]);
    expect(buildPersistFileRefs([png, gif, pdf])).toEqual([
      { name: 'spec.pdf', path: pdf.path, size: 16384, sha256: sha },
    ]);

    const persisted = JSON.parse(stringifyPersistedUserContent('review these', [png, pdf]));
    expect(persisted).toEqual({
      text: 'review these',
      images: [
        { url: png.path, originalName: 'screenshot.png', mimeType: 'image/png', size: 4096, sha256: sha },
      ],
      files: [{ name: 'spec.pdf', path: pdf.path, size: 16384, sha256: sha }],
    });
    expect(stringifyPersistedUserContent('plain text', [])).toBe('plain text');
  });

  it('infers upload MIME types from filename when browser file.type is empty or generic', () => {
    expect(resolveUploadMimeType('Invoice.pdf', '')).toBe('application/pdf');
    expect(resolveUploadMimeType('shot.PNG', 'application/octet-stream')).toBe('image/png');
    expect(resolveUploadMimeType('photo.jpg', 'image/jpg')).toBe('image/jpeg');
    expect(resolveUploadMimeType('notes.md', undefined)).toBe('text/plain');
    expect(resolveUploadMimeType('archive.bin', '')).toBe('application/octet-stream');
  });

  it('compresses oversized PNG/JPEG without bloating, skips GIF/PDF, and falls back on errors', async () => {
    expect(planBrowserImageCompression('image/gif', 2_000_000)).toBeNull();
    expect(planBrowserImageCompression('application/pdf', 2_000_000)).toBeNull();
    expect(planBrowserImageCompression('image/png', 100_000)).toEqual({
      mimeType: 'image/png',
      skipWithoutResize: true,
    });
    expect(planBrowserImageCompression('image/jpeg', 2_000_000)).toEqual({
      mimeType: 'image/jpeg',
      skipWithoutResize: false,
    });

    const original = new Blob([new Uint8Array(2048)], { type: 'image/png' });
    const smaller = new Blob([new Uint8Array(512)], { type: 'image/png' });
    const larger = new Blob([new Uint8Array(4096)], { type: 'image/png' });

    const reduced = await compressBrowserImageForUpload(original, 'image/png', {
      transform: async () => smaller,
    });
    expect(reduced?.blob.size).toBe(512);
    expect(reduced?.mimeType).toBe('image/png');

    // Never inflate: reject larger output and return null
    const bloated = await compressBrowserImageForUpload(original, 'image/png', {
      transform: async () => larger,
    });
    expect(bloated).toBeNull();

    // Decode failure falls back silently to original bytes
    const failed = await compressBrowserImageForUpload(original, 'image/png', {
      transform: async () => {
        throw new Error('decode failed');
      },
    });
    expect(failed).toBeNull();

    // Caller abort propagates instead of silently swallowing cancellation
    const controller = new AbortController();
    controller.abort(new Error('cancelled'));
    await expect(
      compressBrowserImageForUpload(original, 'image/png', {
        signal: controller.signal,
        transform: async () => smaller,
      }),
    ).rejects.toThrow('cancelled');
  });

  it('skips compression for animated PNGs (APNG) while still compressing static PNGs', async () => {
    const pngChunk = (type: string, dataLen: number): Uint8Array => {
      const out = new Uint8Array(12 + dataLen);
      const view = new DataView(out.buffer);
      view.setUint32(0, dataLen, false);
      for (let i = 0; i < 4; i += 1) out[4 + i] = type.charCodeAt(i);
      return out;
    };
    const sig = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const apng = new Blob(
      [sig, pngChunk('IHDR', 13), pngChunk('tEXt', 200), pngChunk('acTL', 8), pngChunk('IDAT', 2048)],
      { type: 'image/png' },
    );
    const staticPng = new Blob([sig, pngChunk('IHDR', 13), pngChunk('IDAT', 2048)], {
      type: 'image/png',
    });
    const deepMetadataApng = new Blob(
      [
        sig,
        pngChunk('IHDR', 13),
        ...Array.from({ length: 64 }, () => pngChunk('tEXt', 8)),
        pngChunk('acTL', 8),
        pngChunk('IDAT', 2048),
      ],
      { type: 'image/png' },
    );

    expect(await isAnimatedPng(apng)).toBe(true);
    expect(await isAnimatedPng(deepMetadataApng)).toBe(true);
    expect(await isAnimatedPng(staticPng)).toBe(false);

    const transform = vi.fn(async () => new Blob([new Uint8Array(128)], { type: 'image/png' }));
    expect(await compressBrowserImageForUpload(apng, 'image/png', { transform })).toBeNull();
    expect(await compressBrowserImageForUpload(deepMetadataApng, 'image/png', { transform })).toBeNull();
    expect(transform).not.toHaveBeenCalled();

    const compressedStatic = await compressBrowserImageForUpload(staticPng, 'image/png', { transform });
    expect(transform).toHaveBeenCalledTimes(1);
    expect(compressedStatic?.blob.size).toBe(128);
  });

  // Basis: Mounted video players must keep their object URL valid even after LRU eviction until they
  // unmount/release, and shared in-flight loads must cancel only when the last active consumer aborts.
  // Coverage gap: RemoteMediaCache had no tests for lease pinning or refcounted consumer cancellation.
  // Minimal failing input: 2-entry cache evicts a pinned entry; two consumers join one load and abort sequentially.
  // Tier: unit
  it('defers revoking pinned RemoteMediaCache entries until release and aborts in-flight loads when last consumer leaves', async () => {
    const cache = new RemoteMediaCache({ maxEntries: 1, maxTotalBytes: 100 });
    const revokeA = vi.fn();
    const revokeB = vi.fn();

    const leaseA = await cache.acquireOrLoad('k-a', async () => ({
      url: 'blob:a',
      mimeType: 'video/mp4',
      size: 60,
      revoke: revokeA,
    }));
    const leaseB = await cache.acquireOrLoad('k-b', async () => ({
      url: 'blob:b',
      mimeType: 'video/mp4',
      size: 60,
      revoke: revokeB,
    }));

    // k-a was evicted from the cache map, but its URL must stay alive while leaseA is held.
    expect(cache.get('k-a')).toBeNull();
    expect(revokeA).not.toHaveBeenCalled();
    leaseA.release();
    expect(revokeA).toHaveBeenCalledTimes(1);
    leaseB.release();

    // Consumer-refcounted cancellation: first consumer leaving does NOT abort shared load; last consumer does.
    let sharedSignal: AbortSignal | null = null;
    const c1 = new AbortController();
    const c2 = new AbortController();
    const loadSpy = vi.fn(
      (sig: AbortSignal) =>
        new Promise<{ url: string; mimeType: string; size: number }>((_resolve, reject) => {
          sharedSignal = sig;
          sig.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), { once: true });
        }),
    );

    const p1 = cache.acquireOrLoad('k-c', loadSpy, c1.signal);
    const p2 = cache.acquireOrLoad('k-c', loadSpy, c2.signal);
    expect(loadSpy).toHaveBeenCalledTimes(1);

    c1.abort();
    await expect(p1).rejects.toThrow();
    expect(sharedSignal!.aborted).toBe(false);

    c2.abort();
    await expect(p2).rejects.toThrow();
    expect(sharedSignal!.aborted).toBe(true);

    // Entries exceeding maxTotalBytes stay alive while leased, do not evict smaller cached entries,
    // and revoke immediately once their last lease is released.
    const cache2 = new RemoteMediaCache({ maxEntries: 4, maxTotalBytes: 100 });
    const revokeSmall = vi.fn();
    const revokeHuge = vi.fn();
    const smallLease = await cache2.acquireOrLoad('k-small', async () => ({
      url: 'blob:small',
      mimeType: 'image/webp',
      size: 40,
      revoke: revokeSmall,
    }));
    smallLease.release();
    const hugeLease = await cache2.acquireOrLoad('k-huge', async () => ({
      url: 'blob:huge',
      mimeType: 'image/gif',
      size: 150,
      revoke: revokeHuge,
    }));
    expect(cache2.get('k-small')?.url).toBe('blob:small');
    // Oversized entry is discoverable while actively leased so a second viewer shares the same
    // allocation without reloading, then disappears and revokes on the final lease release.
    const secondHugeLoad = vi.fn(async () => ({
      url: 'blob:huge-duplicate',
      mimeType: 'image/gif',
      size: 150,
    }));
    const hugeLease2 = await cache2.acquireOrLoad('k-huge', secondHugeLoad);
    expect(secondHugeLoad).not.toHaveBeenCalled();
    expect(hugeLease2.entry.url).toBe('blob:huge');
    expect(revokeSmall).not.toHaveBeenCalled();
    expect(revokeHuge).not.toHaveBeenCalled();
    hugeLease.release();
    expect(revokeHuge).not.toHaveBeenCalled();
    expect(cache2.get('k-huge')?.url).toBe('blob:huge');
    hugeLease2.release();
    expect(revokeHuge).toHaveBeenCalledTimes(1);
    expect(cache2.get('k-huge')).toBeNull();

    // Concurrent settlement race: two 60-byte loads on a 100-byte budget settling in the same turn
    // must keep the first blob unrevoked until its waiting consumer receives and releases its lease.
    const raceCache = new RemoteMediaCache({ maxEntries: 4, maxTotalBytes: 100 });
    const revokeR1 = vi.fn();
    const revokeR2 = vi.fn();
    let resolveR1!: (v: { url: string; mimeType: string; size: number; revoke: () => void }) => void;
    let resolveR2!: (v: { url: string; mimeType: string; size: number; revoke: () => void }) => void;
    const pR1 = raceCache.acquireOrLoad(
      'k-r1',
      () => new Promise((r) => { resolveR1 = r; }),
    );
    const pR2 = raceCache.acquireOrLoad(
      'k-r2',
      () => new Promise((r) => { resolveR2 = r; }),
    );
    resolveR1({ url: 'blob:r1', mimeType: 'image/gif', size: 60, revoke: revokeR1 });
    resolveR2({ url: 'blob:r2', mimeType: 'image/gif', size: 60, revoke: revokeR2 });
    const [leaseR1, leaseR2] = await Promise.all([pR1, pR2]);
    expect(leaseR1.entry.url).toBe('blob:r1');
    expect(revokeR1).not.toHaveBeenCalled();
    leaseR1.release();
    expect(revokeR1).toHaveBeenCalledTimes(1);
    leaseR2.release();
    expect(revokeR2).not.toHaveBeenCalled();

    // Presigned http(s) URLs retain only the URL string, so a large remote file's reported `size`
    // must stay cached without evicting smaller blobs while still preserving `entry.size`.
    const signedLease = await cache2.acquireOrLoad('k-signed-huge', async () => ({
      url: 'https://oss.example/signed/60mb.gif',
      mimeType: 'image/gif',
      size: 60 * 1024 * 1024,
      expiresAt: Date.now() + 60_000,
    }));
    signedLease.release();
    expect(cache2.get('k-small')?.url).toBe('blob:small');
    expect(cache2.get('k-signed-huge')).toMatchObject({
      url: 'https://oss.example/signed/60mb.gif',
      size: 60 * 1024 * 1024,
    });

    // Inline `data:` URLs retain their base64-encoded text in memory, so they must be charged by
    // encoded URL length (evicting older entries when encoded bytes exceed maxTotalBytes) while
    // preserving decoded `entry.size` for caller limit checks.
    const dataCache = new RemoteMediaCache({ maxEntries: 4, maxTotalBytes: 100 });
    const revokeBase = vi.fn();
    const baseLease = await dataCache.acquireOrLoad('k-base', async () => ({
      url: 'blob:base',
      mimeType: 'image/webp',
      size: 50,
      revoke: revokeBase,
    }));
    baseLease.release();
    const encodedDataUrl = `data:image/webp;base64,${'A'.repeat(40)}`; // length 63 > 50 remaining
    const dataLease = await dataCache.acquireOrLoad('k-data', async () => ({
      url: encodedDataUrl,
      mimeType: 'image/webp',
      size: 30, // decoded bytes would have fit in 50+30=80 <= 100, but 50+63=113 > 100
    }));
    dataLease.release();
    expect(dataCache.get('k-base')).toBeNull();
    expect(revokeBase).toHaveBeenCalledTimes(1);
    expect(dataCache.get('k-data')).toMatchObject({ url: encodedDataUrl, size: 30 });

    // Oversized settlement + abort race: revokes immediately when the last waiter aborts at settlement.
    const revokeOversizeAbort = vi.fn();
    let resolveOversize!: (v: { url: string; mimeType: string; size: number; revoke: () => void }) => void;
    const abortOversize = new AbortController();
    const pOversize = raceCache.acquireOrLoad(
      'k-oversize-abort',
      () => new Promise((r) => { resolveOversize = r; }),
      abortOversize.signal,
    );
    resolveOversize({ url: 'blob:oversize-abort', mimeType: 'image/gif', size: 150, revoke: revokeOversizeAbort });
    abortOversize.abort();
    await expect(pOversize).rejects.toMatchObject({ name: 'AbortError' });
    await Promise.resolve();
    expect(revokeOversizeAbort).toHaveBeenCalledTimes(1);

    // Unambiguous tuple encoding keeps a URL with a digest distinct from a URL ending in `::sha256=...`
    expect(
      buildRemoteThumbCacheKey('dev-1', 'xdt-file:///tmp/photo.png', 'v1', 'abc123'),
    ).not.toBe(
      buildRemoteThumbCacheKey('dev-1', 'xdt-file:///tmp/photo.png::sha256=abc123', 'v1'),
    );
  });

  it('classifies permanent proxy upload rejections as non-transient even when status is 502', () => {
    expect(
      isTransientAgentNetMediaError(
        Object.assign(new Error('rejected'), { code: 'OSS_PUT_REJECTED', status: 502 }),
      ),
    ).toBe(false);
    expect(
      isTransientAgentNetMediaError(
        Object.assign(new Error('bad url'), { code: 'INVALID_PRESIGN_URL', status: 502 }),
      ),
    ).toBe(false);
    expect(
      isTransientAgentNetMediaError(
        Object.assign(new Error('bad resp'), { code: 'INVALID_UPLOAD_RESPONSE', status: 502 }),
      ),
    ).toBe(false);
    expect(
      isTransientAgentNetMediaError(
        Object.assign(new Error('quota'), { code: 'MEDIA_QUOTA', status: 429 }),
        { allowBusy429: true },
      ),
    ).toBe(false);
    expect(
      isTransientAgentNetMediaError(
        Object.assign(new Error('too large'), { code: 'MEDIA_TOO_LARGE', status: 413 }),
      ),
    ).toBe(false);
    expect(
      isTransientAgentNetMediaError(
        Object.assign(new Error('upstream 503'), { code: 'OSS_PUT_UPSTREAM_ERROR', status: 502 }),
      ),
    ).toBe(true);
  });
});
