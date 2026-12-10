/**
 * Pure browser synchronous + async cryptographic primitives for Nara's E2EE Agent-Net client.
 * Byte-for-byte compatible with `packages/agent-net-relay/src/identity.ts` and
 * `apps/mobile/src/device-link/agentNetProtocol.ts`.
 */
import { ed25519, x25519 } from '@noble/curves/ed25519';
import { gcm } from '@noble/ciphers/aes';
import { hkdf } from '@noble/hashes/hkdf';
import { hmac } from '@noble/hashes/hmac';
import { sha256 } from '@noble/hashes/sha256';
import { bytesToHex, hexToBytes } from '@noble/hashes/utils';
import { Deflate, Inflate, gzip } from 'pako';
import {
  ID_PATTERN,
  KEY_PATTERN,
  certificatePayload,
  certificatePolicyValid,
  delegationPayload,
  delegationPolicyValid,
  transportModePayload,
  type Delegation,
  type DeviceCertificate,
  type TransportModeProof,
} from '@cindy/agent-net-protocol';
import { fromBase64Url, toBase64Url, utf8, type AgentNetSigner } from '@cindy/agent-net/portable';
import type { DeviceLinkTransferCodec } from '@cindy/device-link';

export interface BrowserAgentNetIdentity {
  deviceId: string;
  signingPrivateKey: Uint8Array;
  transportPrivateKey: Uint8Array;
  signingKey: string;
  transportKey: string;
}

export function randomBytes(length: number): Uint8Array {
  const out = new Uint8Array(length);
  globalThis.crypto.getRandomValues(out);
  return out;
}

/**
 * Generates an RFC 4122 v4 UUID that also works in non-secure HTTP contexts
 * (e.g. Tailscale / LAN IP dev servers) where `crypto.randomUUID` is unavailable.
 */
export function randomUuid(): string {
  if (typeof globalThis.crypto?.randomUUID === 'function') {
    return globalThis.crypto.randomUUID();
  }
  const bytes = randomBytes(16);
  bytes[6] = (bytes[6]! & 0x0f) | 0x40;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = bytesToHex(bytes);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

export function sha256Bytes(input: string | Uint8Array): Uint8Array {
  return sha256(typeof input === 'string' ? utf8(input) : input);
}

export function sha256Base64Url(input: string | Uint8Array): string {
  return toBase64Url(sha256Bytes(input));
}

export function hmacSha256Bytes(key: Uint8Array, data: Uint8Array): Uint8Array {
  return hmac(sha256, key, data);
}

export function aes256GcmSeal(
  key: Uint8Array,
  nonce: Uint8Array,
  aad: Uint8Array,
  plaintext: Uint8Array,
): { ciphertext: Uint8Array; tag: Uint8Array } {
  const sealed = gcm(key, nonce, aad).encrypt(plaintext);
  const len = plaintext.length;
  return {
    ciphertext: sealed.subarray(0, len),
    tag: sealed.subarray(len, len + 16),
  };
}

export function aes256GcmOpen(
  key: Uint8Array,
  nonce: Uint8Array,
  aad: Uint8Array,
  ciphertext: Uint8Array,
  tag: Uint8Array,
): Uint8Array | null {
  const combined = new Uint8Array(ciphertext.length + tag.length);
  combined.set(ciphertext, 0);
  combined.set(tag, ciphertext.length);
  try {
    return gcm(key, nonce, aad).decrypt(combined);
  } catch {
    return null;
  }
}

export function x25519GenerateKeyPair(): { privateKey: Uint8Array; publicKey: Uint8Array } {
  const privateKey = x25519.utils.randomPrivateKey();
  const publicKey = x25519.getPublicKey(privateKey);
  return { privateKey, publicKey };
}

export function x25519PublicKey(privateKey: Uint8Array): Uint8Array {
  return x25519.getPublicKey(privateKey);
}

export function x25519SharedSecret(privateKey: Uint8Array, peerPublicKey: Uint8Array): Uint8Array | null {
  try {
    const shared = x25519.getSharedSecret(privateKey, peerPublicKey);
    // Reject all-zero low-order shared secret per RFC 7748.
    let nonZero = 0;
    for (let i = 0; i < shared.length; i += 1) nonZero |= shared[i]!;
    return nonZero === 0 ? null : shared;
  } catch {
    return null;
  }
}

/**
 * Derives deterministic Ed25519 signing + X25519 transport keys from a 32-byte base64url seed,
 * matching `packages/agent-net-relay/src/identity.ts#identityFromSeed`.
 */
export function deriveIdentityFromSeed(
  context: string,
  seed: string,
  deviceId: string,
): BrowserAgentNetIdentity {
  const seedBytes = fromBase64Url(seed);
  if (seedBytes.length !== 32 || toBase64Url(seedBytes) !== seed || !ID_PATTERN.test(deviceId)) {
    throw new Error('INVALID_IDENTITY_SEED');
  }
  const salt = utf8(context);
  const signingPrivateKey = hkdf(sha256, seedBytes, salt, utf8('cindy-agent-net/device-signing/2'), 32);
  const transportPrivateKey = hkdf(sha256, seedBytes, salt, utf8('cindy-agent-net/device-transport/2'), 32);
  const signingKey = toBase64Url(ed25519.getPublicKey(signingPrivateKey));
  const transportKey = toBase64Url(x25519.getPublicKey(transportPrivateKey));
  return { deviceId, signingPrivateKey, transportPrivateKey, signingKey, transportKey };
}

export function signText(signingPrivateKey: Uint8Array, text: string): string {
  return toBase64Url(ed25519.sign(utf8(text), signingPrivateKey));
}

const verifiedSignatures = new Map<string, true>();
const VERIFIED_CACHE_LIMIT = 512;

export function verifyEd25519Signature(publicKeyB64Url: string, text: string, signatureB64Url: string): boolean {
  if (!KEY_PATTERN.test(publicKeyB64Url) || !/^[A-Za-z0-9_-]{86}$/.test(signatureB64Url)) return false;
  try {
    const pub = fromBase64Url(publicKeyB64Url);
    const sig = fromBase64Url(signatureB64Url);
    const msg = utf8(text);
    const all = new Uint8Array(pub.length + sig.length + msg.length);
    all.set(pub);
    all.set(sig, pub.length);
    all.set(msg, pub.length + sig.length);
    const cacheKey = bytesToHex(sha256(all));
    if (verifiedSignatures.has(cacheKey)) return true;
    const ok = ed25519.verify(sig, msg, pub, { zip215: false });
    if (ok) {
      if (verifiedSignatures.size >= VERIFIED_CACHE_LIMIT) {
        verifiedSignatures.delete(verifiedSignatures.keys().next().value!);
      }
      verifiedSignatures.set(cacheKey, true);
    }
    return ok;
  } catch {
    return false;
  }
}

export function verifyAgentNetCertificate(
  rootPublicKey: string,
  value: unknown,
  now = Date.now(),
): value is DeviceCertificate {
  if (!certificatePolicyValid(value, now)) return false;
  return verifyEd25519Signature(rootPublicKey, certificatePayload(value), value.signature);
}

export function verifyAgentNetDelegation(
  rootPublicKey: string,
  value: unknown,
  now = Date.now(),
): value is Delegation {
  if (!delegationPolicyValid(value, now)) return false;
  if (!verifyAgentNetCertificate(rootPublicKey, value.issuerCertificate, now)) return false;
  if (value.executors?.some((e) => !verifyAgentNetCertificate(rootPublicKey, e.certificate, value.issuedAt))) {
    return false;
  }
  return verifyEd25519Signature(value.issuerCertificate.signingKey, delegationPayload(value), value.signature);
}

export function createBrowserSigner(identity: BrowserAgentNetIdentity): AgentNetSigner {
  return {
    identity: {
      deviceId: identity.deviceId,
      signingKey: identity.signingKey,
      transportKey: identity.transportKey,
    },
    async sign(text: string): Promise<string> {
      return signText(identity.signingPrivateKey, text);
    },
    async random(): Promise<string> {
      return toBase64Url(randomBytes(24));
    },
  };
}

export function createBrowserTransportModeProof(
  identity: BrowserAgentNetIdentity,
  peer: string,
  requestId: string,
  enabled: boolean,
  now = Date.now(),
): TransportModeProof {
  const plain: Omit<TransportModeProof, 'signature'> = {
    v: 2,
    deviceId: identity.deviceId,
    to: peer,
    requestId,
    enabled,
    at: now,
  };
  return {
    ...plain,
    signature: signText(identity.signingPrivateKey, transportModePayload(plain)),
  };
}

export function verifyBrowserTransportModeProof(
  certificate: DeviceCertificate,
  localDeviceId: string,
  requestId: string,
  value: unknown,
  now = Date.now(),
): value is TransportModeProof {
  if (!value || typeof value !== 'object') return false;
  const proof = value as TransportModeProof;
  if (
    Object.keys(proof).length !== 7 ||
    proof.v !== 2 ||
    proof.deviceId !== certificate.deviceId ||
    proof.to !== localDeviceId ||
    proof.requestId !== requestId ||
    typeof proof.enabled !== 'boolean' ||
    !Number.isSafeInteger(proof.at) ||
    Math.abs(now - proof.at) > 90_000 ||
    typeof proof.signature !== 'string'
  ) {
    return false;
  }
  return verifyEd25519Signature(certificate.signingKey, transportModePayload(proof), proof.signature);
}

export function uint8ArrayToBase64(bytes: Uint8Array): string {
  let binary = '';
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
}

function writeBinaryStringToBytes(binary: string, target: Uint8Array, offset: number): void {
  for (let i = 0; i < binary.length; i += 1) {
    target[offset + i] = binary.charCodeAt(i);
  }
}

export function base64ToUint8Array(base64: string): Uint8Array {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  writeBinaryStringToBytes(binary, bytes, 0);
  return bytes;
}

export function decodeBase64Into(
  base64: string,
  target: Uint8Array,
  offset: number,
  expectedBytes: number,
): boolean {
  try {
    const binary = atob(base64);
    if (
      !Number.isInteger(offset) ||
      offset < 0 ||
      binary.length !== expectedBytes ||
      offset + expectedBytes > target.byteLength
    ) {
      return false;
    }
    writeBinaryStringToBytes(binary, target, offset);
    return true;
  } catch {
    return false;
  }
}

function inflateBase64TextBounded(
  contentBase64: string,
  maxChars: number,
  inflator: Inflate,
  format: string,
): string {
  const chunks: string[] = [];
  let length = 0;
  inflator.onData = (chunk: unknown) => {
    if (typeof chunk !== 'string') throw new TypeError('unexpected binary chunk');
    length += chunk.length;
    if (length > maxChars) throw new RangeError('decompressed text exceeds limit');
    chunks.push(chunk);
  };
  inflator.push(base64ToUint8Array(contentBase64), true);
  if (inflator.err) throw new Error(inflator.msg || `${format} decode failed`);
  return chunks.join('');
}

export const browserTransferCodec: DeviceLinkTransferCodec = {
  gzipBase64: (text: string) => uint8ArrayToBase64(gzip(utf8(text), { level: 4 })),
  gunzipBase64: (base64: string, maxChars: number) =>
    inflateBase64TextBounded(base64, maxChars, new Inflate({ to: 'string' }), 'gzip'),
  contentTag: (text: string) => sha256Base64Url(text),
  deflateRawBase64: (text: string, dictionary: string) => {
    const deflator = new Deflate({ level: 4, raw: true, dictionary });
    deflator.push(utf8(text), true);
    if (deflator.err || !(deflator.result instanceof Uint8Array)) {
      throw new Error(deflator.msg || 'deflate failed');
    }
    return uint8ArrayToBase64(deflator.result);
  },
  inflateRawBase64: (base64: string, maxChars: number, dictionary: string) =>
    inflateBase64TextBounded(base64, maxChars, new Inflate({ to: 'string', raw: true, dictionary }), 'deflate'),
};

export { bytesToHex, hexToBytes };
