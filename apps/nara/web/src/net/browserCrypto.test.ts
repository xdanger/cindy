import { describe, expect, it, vi } from 'vitest';
import { ed25519 } from '@noble/curves/ed25519';
import { certificatePayload, delegationPayload, type DeviceCertificate } from '@cindy/agent-net-protocol';
import { toBase64Url, utf8 } from '@cindy/agent-net/portable';
import {
  aes256GcmOpen,
  aes256GcmSeal,
  base64ToUint8Array,
  browserTransferCodec,
  bytesToHex,
  createBrowserSigner,
  createBrowserTransportModeProof,
  decodeBase64Into,
  deriveIdentityFromSeed,
  hexToBytes,
  hmacSha256Bytes,
  randomBytes,
  randomUuid,
  sha256Base64Url,
  sha256Bytes,
  signText,
  uint8ArrayToBase64,
  verifyAgentNetCertificate,
  verifyAgentNetDelegation,
  verifyBrowserTransportModeProof,
  verifyEd25519Signature,
  x25519GenerateKeyPair,
  x25519PublicKey,
  x25519SharedSecret,
} from './browserCrypto';

const UUID_V4_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const NETWORK_ID = '00000000-0000-4000-8000-000000000001';

function makeSignedCertificate(
  rootPrivateKey: Uint8Array,
  deviceId: string,
  seedByte: number,
  now: number,
): { identity: ReturnType<typeof deriveIdentityFromSeed>; certificate: DeviceCertificate } {
  const identity = deriveIdentityFromSeed('nara-test-ctx', toBase64Url(new Uint8Array(32).fill(seedByte)), deviceId);
  const plain: Omit<DeviceCertificate, 'signature'> = {
    v: 2,
    serial: `00000000-0000-4000-8000-0000000000${seedByte.toString(16).padStart(2, '0')}`,
    networkId: NETWORK_ID,
    subject: 'user-a',
    deviceId,
    role: 'member',
    signingKey: identity.signingKey,
    transportKey: identity.transportKey,
    issuedAt: now - 10_000,
    expiresAt: now + 60 * 60_000,
  };
  return {
    identity,
    certificate: {
      ...plain,
      signature: signText(rootPrivateKey, certificatePayload(plain)),
    },
  };
}

describe('browserCrypto', () => {
  it('generates random bytes and RFC 4122 v4 UUIDs with and without crypto.randomUUID', () => {
    expect(randomBytes(24)).toHaveLength(24);
    expect(randomUuid()).toMatch(UUID_V4_RE);

    const originalCrypto = globalThis.crypto;
    vi.stubGlobal('crypto', {
      getRandomValues: (arr: Uint8Array) => originalCrypto.getRandomValues(arr),
    });
    try {
      const fallbackA = randomUuid();
      const fallbackB = randomUuid();
      expect(fallbackA).toMatch(UUID_V4_RE);
      expect(fallbackB).toMatch(UUID_V4_RE);
      expect(fallbackA).not.toBe(fallbackB);
    } finally {
      vi.stubGlobal('crypto', originalCrypto);
    }
  });

  it('computes SHA-256, base64url digest, HMAC-SHA256, and hex conversions consistently', () => {
    const digest = sha256Bytes('abc');
    expect(bytesToHex(digest)).toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
    expect(sha256Bytes(utf8('abc'))).toEqual(digest);
    expect(sha256Base64Url('abc')).toBe(toBase64Url(digest));
    expect(hexToBytes(bytesToHex(digest))).toEqual(digest);

    const mac = hmacSha256Bytes(utf8('key'), utf8('The quick brown fox jumps over the lazy dog'));
    expect(bytesToHex(mac)).toBe('f7bc83f430538424b13298e6aa6fb143ef4d59a14946175997479dbc2d1a3cd8');
  });

  it('seals and opens AES-256-GCM payloads while rejecting tampered ciphertext, aad, or tag', () => {
    const key = new Uint8Array(32).fill(0x11);
    const nonce = new Uint8Array(12).fill(0x22);
    const aad = utf8('frame-header');
    const plaintext = utf8('secret payload');

    const { ciphertext, tag } = aes256GcmSeal(key, nonce, aad, plaintext);
    expect(ciphertext).toHaveLength(plaintext.length);
    expect(tag).toHaveLength(16);
    expect(aes256GcmOpen(key, nonce, aad, ciphertext, tag)).toEqual(plaintext);

    const badCipher = new Uint8Array(ciphertext);
    badCipher[0] ^= 0xff;
    expect(aes256GcmOpen(key, nonce, aad, badCipher, tag)).toBeNull();

    const badTag = new Uint8Array(tag);
    badTag[0] ^= 0x01;
    expect(aes256GcmOpen(key, nonce, aad, ciphertext, badTag)).toBeNull();

    expect(aes256GcmOpen(key, nonce, utf8('wrong-header'), ciphertext, tag)).toBeNull();
  });

  it('computes symmetric X25519 shared secrets and rejects low-order all-zero keys', () => {
    const alice = x25519GenerateKeyPair();
    const bob = x25519GenerateKeyPair();
    expect(x25519PublicKey(alice.privateKey)).toEqual(alice.publicKey);
    expect(x25519SharedSecret(alice.privateKey, bob.publicKey)).toEqual(
      x25519SharedSecret(bob.privateKey, alice.publicKey),
    );
    expect(x25519SharedSecret(alice.privateKey, new Uint8Array(32))).toBeNull();
    expect(x25519SharedSecret(alice.privateKey, new Uint8Array(16))).toBeNull();
  });

  it('derives deterministic identities scoped by context and rejects invalid seeds or ids', () => {
    const seed = toBase64Url(new Uint8Array(32).fill(0x42));
    const first = deriveIdentityFromSeed('ctx-a', seed, 'web-device-1');
    const second = deriveIdentityFromSeed('ctx-a', seed, 'web-device-1');
    const otherContext = deriveIdentityFromSeed('ctx-b', seed, 'web-device-1');

    expect(first).toEqual(second);
    expect(otherContext.signingKey).not.toBe(first.signingKey);
    expect(otherContext.transportKey).not.toBe(first.transportKey);
    expect(x25519PublicKey(first.transportPrivateKey)).toBeInstanceOf(Uint8Array);

    expect(() => deriveIdentityFromSeed('ctx-a', toBase64Url(new Uint8Array(16)), 'web-device-1')).toThrow(
      'INVALID_IDENTITY_SEED',
    );
    const lastChar = seed.at(-1)!;
    const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
    const nonCanonicalSeed = `${seed.slice(0, -1)}${alphabet[(alphabet.indexOf(lastChar) + 1) % alphabet.length]}`;
    expect(() => deriveIdentityFromSeed('ctx-a', nonCanonicalSeed, 'web-device-1')).toThrow('INVALID_BASE64URL');
    expect(() => deriveIdentityFromSeed('ctx-a', `${seed}=`, 'web-device-1')).toThrow('INVALID_BASE64URL');
    expect(() => deriveIdentityFromSeed('ctx-a', seed, 'invalid device id!')).toThrow('INVALID_IDENTITY_SEED');
  });

  it('signs and verifies Ed25519 signatures, certificates, delegations, and signer wrapper', async () => {
    const now = 1_700_000_000_000;
    const rootPriv = new Uint8Array(32).fill(0x07);
    const rootPub = toBase64Url(ed25519.getPublicKey(rootPriv));
    const { identity: host, certificate: hostCert } = makeSignedCertificate(rootPriv, 'host-device', 1, now);
    const { identity: guest } = makeSignedCertificate(rootPriv, 'guest-device', 2, now);

    const sig = signText(host.signingPrivateKey, 'hello-nara');
    expect(verifyEd25519Signature(host.signingKey, 'hello-nara', sig)).toBe(true);
    expect(verifyEd25519Signature(host.signingKey, 'hello-nara', sig)).toBe(true);
    expect(verifyEd25519Signature(host.signingKey, 'tampered', sig)).toBe(false);
    expect(verifyEd25519Signature('bad-key', 'hello-nara', sig)).toBe(false);
    expect(verifyEd25519Signature(host.signingKey, 'hello-nara', 'short')).toBe(false);

    const signer = createBrowserSigner(host);
    expect(signer.identity.deviceId).toBe('host-device');
    expect(verifyEd25519Signature(host.signingKey, 'payload', await signer.sign('payload'))).toBe(true);
    expect(await signer.random()).not.toBe(await signer.random());

    expect(verifyAgentNetCertificate(rootPub, hostCert, now)).toBe(true);
    expect(verifyAgentNetCertificate(rootPub, hostCert, hostCert.expiresAt + 1)).toBe(false);
    expect(verifyAgentNetCertificate(rootPub, { ...hostCert, subject: 'user-b' }, now)).toBe(false);

    const delegationPlain = {
      v: 2 as const,
      id: '00000000-0000-4000-8000-000000000099',
      kind: 'shared-task' as const,
      networkId: NETWORK_ID,
      hostDeviceId: host.deviceId,
      resourceId: 'session-1',
      guestDeviceId: guest.deviceId,
      guestSigningKey: guest.signingKey,
      guestTransportKey: guest.transportKey,
      issuedAt: now - 1_000,
      expiresAt: now + 20 * 60_000,
      issuerCertificate: hostCert,
    };
    const delegation = {
      ...delegationPlain,
      signature: signText(host.signingPrivateKey, delegationPayload(delegationPlain)),
    };
    expect(verifyAgentNetDelegation(rootPub, delegation, now)).toBe(true);
    expect(verifyAgentNetDelegation(rootPub, delegation, delegation.expiresAt + 1)).toBe(false);
    expect(
      verifyAgentNetDelegation(
        rootPub,
        { ...delegation, signature: signText(guest.signingPrivateKey, delegationPayload(delegationPlain)) },
        now,
      ),
    ).toBe(false);
  });

  it('creates and verifies transport-mode proofs within the skew window', () => {
    const now = 1_700_000_000_000;
    const rootPriv = new Uint8Array(32).fill(0x09);
    const { identity, certificate } = makeSignedCertificate(rootPriv, 'peer-1', 3, now);
    const proof = createBrowserTransportModeProof(identity, 'browser-1', 'req-42', true, now);

    expect(verifyBrowserTransportModeProof(certificate, 'browser-1', 'req-42', proof, now + 90_000)).toBe(true);
    expect(verifyBrowserTransportModeProof(certificate, 'browser-1', 'req-42', proof, now + 90_001)).toBe(false);
    expect(verifyBrowserTransportModeProof(certificate, 'other-browser', 'req-42', proof, now)).toBe(false);
    expect(verifyBrowserTransportModeProof(certificate, 'browser-1', 'other-req', proof, now)).toBe(false);
    expect(verifyBrowserTransportModeProof(certificate, 'browser-1', 'req-42', { ...proof, extra: 1 }, now)).toBe(
      false,
    );
  });

  it('round-trips base64 across chunk boundaries and compresses text with bounds checks', () => {
    expect(base64ToUint8Array(uint8ArrayToBase64(new Uint8Array(0)))).toEqual(new Uint8Array(0));
    const large = new Uint8Array(40_000);
    for (let i = 0; i < large.length; i += 1) large[i] = i & 0xff;
    expect(base64ToUint8Array(uint8ArrayToBase64(large))).toEqual(large);

    const dest = new Uint8Array(6);
    const chunk = new Uint8Array([10, 20, 30]);
    expect(decodeBase64Into(uint8ArrayToBase64(chunk), dest, 2, 3)).toBe(true);
    expect(dest).toEqual(new Uint8Array([0, 0, 10, 20, 30, 0]));
    expect(decodeBase64Into(uint8ArrayToBase64(chunk), dest, 4, 3)).toBe(false);
    expect(decodeBase64Into(uint8ArrayToBase64(chunk), dest, -1, 3)).toBe(false);
    expect(decodeBase64Into(uint8ArrayToBase64(chunk), dest, 0, 2)).toBe(false);
    expect(decodeBase64Into('not-valid-base64!', dest, 0, 3)).toBe(false);

    const sample = 'Nara transfer codec sample line. '.repeat(40);
    const gz = browserTransferCodec.gzipBase64(sample);
    expect(browserTransferCodec.gunzipBase64(gz, sample.length)).toBe(sample);
    expect(() => browserTransferCodec.gunzipBase64(gz, 16)).toThrow(RangeError);
    expect(browserTransferCodec.contentTag(sample)).toBe(sha256Base64Url(sample));

    const dict = 'Nara transfer codec sample ';
    const deflated = browserTransferCodec.deflateRawBase64(sample, dict);
    expect(browserTransferCodec.inflateRawBase64(deflated, sample.length, dict)).toBe(sample);
    expect(() => browserTransferCodec.inflateRawBase64(deflated, 16, dict)).toThrow(RangeError);
  });
});
