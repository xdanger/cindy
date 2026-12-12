import { gcm } from '@noble/ciphers/aes';
import { ed25519, x25519 } from '@noble/curves/ed25519';
import { hkdf } from '@noble/hashes/hkdf';
import { sha256 } from '@noble/hashes/sha256';
import { bytesToHex } from '@noble/hashes/utils';
import {
  PLUGIN_OAUTH_SEALED_MAX_BYTES,
  PLUGIN_OAUTH_TTL_MS,
  isPluginOauthBox,
  oauthExact,
  oauthId,
  oauthPublicKey,
  parseInputHandoffOffer,
  parseInputHandoffPresentation,
  parseInputHandoffValueReply,
  parsePluginAuthorizationOffer,
  parsePluginConnectionInput,
  parsePluginConnectionOffer,
  parsePluginDeviceOffer,
  parsePluginOauthHelloReply,
  parsePluginOauthPeerIdentity,
  parsePluginSecretInput,
  parsePluginSecretOffer,
  pluginOauthTranscript,
  type InputHandoffPicture,
  type InputHandoffPresentation,
  type InputHandoffSubmission,
  type PluginConnectionPresentation,
  type PluginOauthAction,
  type PluginOauthHello,
  type PluginOauthPeerIdentity,
  type PluginOauthRequest,
  type PluginSecretPresentation,
} from '@cindy/device-link';
import {
  getDefaultLocalStorage,
  readStorageItem,
  registerAccountStoreInvalidator,
  registerAccountStorePrefix,
  removeStorageItem,
  writeStorageItem,
} from '../scopedStorage';

export const PLUGIN_OAUTH_IDENTITY_PREFIX = 'nara.pluginOauthIdentity.v1:';
export const LEGACY_PLUGIN_OAUTH_IDENTITY_PREFIX = 'nara.pluginOauthIdentity.v1.';

const X25519_SPKI_PREFIX = new Uint8Array([48, 42, 48, 5, 6, 3, 43, 101, 110, 3, 33, 0]);
const ED25519_SPKI_PREFIX = new Uint8Array([48, 42, 48, 5, 6, 3, 43, 101, 112, 3, 33, 0]);
const B64URL_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
const B64URL_INDEX = new Int16Array(128).fill(-1);
for (let i = 0; i < B64URL_ALPHABET.length; i += 1) {
  B64URL_INDEX[B64URL_ALPHABET.charCodeAt(i)] = i;
}

const utf8Encoder = new TextEncoder();
const utf8Decoder = new TextDecoder('utf-8', { fatal: true });

export interface WebPluginAuthIdentity {
  deviceId: string;
  region: 'cn' | 'global';
  userId: string;
}

export interface WebPluginOauthAuthorizationOffer {
  url: string;
  userCode?: string;
  expiresAt: number;
  verificationHost: string;
}

export interface WebPluginOauthPinStore {
  get(key: string): string | null;
  set(key: string, value: string): void;
  remove?(key: string): void;
}

export interface AsyncWebPluginOauthPinStore {
  get(key: string): Promise<string | null> | string | null;
  set(key: string, value: string): Promise<void> | void;
  remove?(key: string): Promise<void> | void;
}

export interface WebPluginOauthSession {
  request(req: PluginOauthRequest): Promise<unknown>;
  dispose(): void;
}

export function encodeOauthBase64Url(bytes: Uint8Array): string {
  const parts: string[] = [];
  let chunk = '';
  for (let i = 0; i < bytes.length; i += 3) {
    const a = bytes[i]!;
    const b = bytes[i + 1];
    const c = bytes[i + 2];
    chunk += B64URL_ALPHABET[a >> 2]! + B64URL_ALPHABET[((a & 3) << 4) | ((b ?? 0) >> 4)]!;
    if (b !== undefined) chunk += B64URL_ALPHABET[((b & 15) << 2) | ((c ?? 0) >> 6)]!;
    if (c !== undefined) chunk += B64URL_ALPHABET[c & 63]!;
    if (chunk.length >= 8192) {
      parts.push(chunk);
      chunk = '';
    }
  }
  parts.push(chunk);
  return parts.join('');
}

export function decodeOauthBase64Url(value: string): Uint8Array {
  if (!/^[A-Za-z0-9_-]+$/.test(value) || value.length % 4 === 1) {
    throw new Error('OAUTH_BRIDGE_INVALID');
  }
  const bytes = new Uint8Array(Math.floor((value.length * 3) / 4));
  let bits = 0;
  let accumulated = 0;
  let at = 0;
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    const digit = code < 128 ? B64URL_INDEX[code]! : -1;
    if (digit < 0) throw new Error('OAUTH_BRIDGE_INVALID');
    accumulated = ((accumulated << 6) | digit) & 0xffffff;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      bytes[at] = (accumulated >> bits) & 255;
      at += 1;
    }
  }
  if (encodeOauthBase64Url(bytes) !== value) {
    throw new Error('OAUTH_BRIDGE_INVALID');
  }
  return bytes;
}

export function randomOauthBytes(size: number): Uint8Array {
  const out = new Uint8Array(size);
  globalThis.crypto.getRandomValues(out);
  return out;
}

function rawSpkiPublicKey(encoded: string, prefix: Uint8Array): Uint8Array {
  const bytes = decodeOauthBase64Url(encoded);
  if (bytes.length !== 44 || prefix.some((byte, idx) => bytes[idx] !== byte)) {
    throw new Error('OAUTH_BRIDGE_INVALID');
  }
  return bytes.subarray(prefix.length);
}

export function encodeEd25519SpkiPublicKey(rawPublicKey: Uint8Array): string {
  const combined = new Uint8Array(ED25519_SPKI_PREFIX.length + rawPublicKey.length);
  combined.set(ED25519_SPKI_PREFIX, 0);
  combined.set(rawPublicKey, ED25519_SPKI_PREFIX.length);
  return encodeOauthBase64Url(combined);
}

export function verifyWebOauthSignature(
  publicKey: string,
  signature: string,
  transcript: string,
): boolean {
  try {
    return ed25519.verify(
      decodeOauthBase64Url(signature),
      utf8Encoder.encode(transcript),
      rawSpkiPublicKey(publicKey, ED25519_SPKI_PREFIX),
      { zip215: false },
    );
  } catch {
    return false;
  }
}

export class WebOauthBox {
  private readonly privateKey: Uint8Array;
  readonly publicKey: string;
  private disposed = false;

  constructor(random: (size: number) => Uint8Array = randomOauthBytes) {
    this.privateKey = random(32);
    const pub = x25519.getPublicKey(this.privateKey);
    const spki = new Uint8Array(X25519_SPKI_PREFIX.length + pub.length);
    spki.set(X25519_SPKI_PREFIX, 0);
    spki.set(pub, X25519_SPKI_PREFIX.length);
    this.publicKey = encodeOauthBase64Url(spki);
  }

  dispose(): void {
    this.disposed = true;
    this.privateKey.fill(0);
  }

  private deriveKey(peer: string, id: string, direction: 'offer' | 'callback'): Uint8Array {
    if (this.disposed) throw new Error('OAUTH_BRIDGE_INVALID');
    const shared = x25519.getSharedSecret(
      this.privateKey,
      rawSpkiPublicKey(peer, X25519_SPKI_PREFIX),
    );
    try {
      return hkdf(
        sha256,
        shared,
        utf8Encoder.encode(id),
        utf8Encoder.encode(`cindy-plugin-oauth-v1:${direction}`),
        32,
      );
    } finally {
      shared.fill(0);
    }
  }

  seal(
    peer: string,
    id: string,
    direction: 'offer' | 'callback',
    value: unknown,
    random: (size: number) => Uint8Array = randomOauthBytes,
  ): string {
    const key = this.deriveKey(peer, id, direction);
    const body = utf8Encoder.encode(JSON.stringify(value));
    try {
      if (body.length > PLUGIN_OAUTH_SEALED_MAX_BYTES[direction]) {
        throw new Error('OAUTH_BRIDGE_INVALID');
      }
      const iv = random(12);
      const aad = utf8Encoder.encode(`cindy-plugin-oauth-v1:${id}:${direction}`);
      const sealed = gcm(key, iv, aad).encrypt(body);
      const combined = new Uint8Array(iv.length + sealed.length);
      combined.set(iv, 0);
      combined.set(sealed, iv.length);
      return encodeOauthBase64Url(combined);
    } finally {
      key.fill(0);
      body.fill(0);
    }
  }

  open(peer: string, id: string, direction: 'offer' | 'callback', box: string): unknown {
    let key: Uint8Array | undefined;
    let body: Uint8Array | undefined;
    try {
      if (!isPluginOauthBox(direction, box)) throw new Error('OAUTH_BRIDGE_INVALID');
      const data = decodeOauthBase64Url(box);
      if (data.length < 28) throw new Error('OAUTH_BRIDGE_INVALID');
      key = this.deriveKey(peer, id, direction);
      const iv = data.subarray(0, 12);
      const aad = utf8Encoder.encode(`cindy-plugin-oauth-v1:${id}:${direction}`);
      body = gcm(key, iv, aad).decrypt(data.subarray(12));
      if (body.length > PLUGIN_OAUTH_SEALED_MAX_BYTES[direction]) {
        throw new Error('OAUTH_BRIDGE_INVALID');
      }
      return JSON.parse(utf8Decoder.decode(body));
    } catch {
      throw new Error('OAUTH_BRIDGE_INVALID');
    } finally {
      key?.fill(0);
      body?.fill(0);
    }
  }
}

const memoryIdentityPins = new Map<string, string>();
const pendingAsyncPinOps = new Map<string, Promise<void>>();

registerAccountStorePrefix(PLUGIN_OAUTH_IDENTITY_PREFIX);
registerAccountStorePrefix(LEGACY_PLUGIN_OAUTH_IDENTITY_PREFIX, () => false);
registerAccountStoreInvalidator('memory:nara.pluginOauthIdentity.v1', (scope, onlyIfStale) => {
  if (onlyIfStale) return;
  if (scope === null) {
    memoryIdentityPins.clear();
    return;
  }
  const scopePrefix = `${PLUGIN_OAUTH_IDENTITY_PREFIX}${scope}:`;
  for (const key of [...memoryIdentityPins.keys()]) {
    if (key.startsWith(scopePrefix)) {
      memoryIdentityPins.delete(key);
    }
  }
});

export function clearMemoryWebPluginIdentityPins(): void {
  memoryIdentityPins.clear();
}

export const defaultWebPluginPinStore: WebPluginOauthPinStore = {
  get(key: string): string | null {
    const persisted = readStorageItem(getDefaultLocalStorage(), key);
    return persisted !== null ? persisted : (memoryIdentityPins.get(key) ?? null);
  },
  set(key: string, value: string): void {
    if (writeStorageItem(getDefaultLocalStorage(), key, value)) {
      memoryIdentityPins.delete(key);
    } else {
      memoryIdentityPins.set(key, value);
    }
  },
  remove(key: string): void {
    removeStorageItem(getDefaultLocalStorage(), key);
    memoryIdentityPins.delete(key);
  },
};

function webPluginIdentityDigest(
  identity: Pick<PluginOauthPeerIdentity, 'realm' | 'membershipId' | 'deviceId'>,
  localDeviceId: string,
): string {
  const scope = JSON.stringify([
    identity.realm,
    identity.membershipId,
    localDeviceId,
    identity.deviceId,
  ]);
  return bytesToHex(sha256(utf8Encoder.encode(scope)));
}

export function webPluginIdentityStorageKey(
  identity: Pick<PluginOauthPeerIdentity, 'realm' | 'membershipId' | 'deviceId'>,
  localDeviceId: string,
): string {
  const digest = webPluginIdentityDigest(identity, localDeviceId);
  return `${PLUGIN_OAUTH_IDENTITY_PREFIX}${identity.realm}:${identity.membershipId}:${digest}`;
}

export function legacyWebPluginIdentityStorageKey(
  identity: Pick<PluginOauthPeerIdentity, 'realm' | 'membershipId' | 'deviceId'>,
  localDeviceId: string,
): string {
  return `${LEGACY_PLUGIN_OAUTH_IDENTITY_PREFIX}${webPluginIdentityDigest(identity, localDeviceId)}`;
}

export function pinWebPluginIdentity(
  identity: PluginOauthPeerIdentity,
  localDeviceId: string,
  assertCurrent: () => void,
  store: WebPluginOauthPinStore = defaultWebPluginPinStore,
): void {
  assertCurrent();
  const key = webPluginIdentityStorageKey(identity, localDeviceId);
  const previous = store.get(key);
  assertCurrent();
  if (previous !== null) {
    if (previous !== identity.publicKey) {
      throw new Error('PLUGIN_AUTHORIZATION_IDENTITY_CHANGED');
    }
    return;
  }
  const legacyKey = legacyWebPluginIdentityStorageKey(identity, localDeviceId);
  const legacyPrevious = store.get(legacyKey);
  assertCurrent();
  if (legacyPrevious !== null) {
    if (legacyPrevious !== identity.publicKey) {
      throw new Error('PLUGIN_AUTHORIZATION_IDENTITY_CHANGED');
    }
    store.set(key, legacyPrevious);
    store.remove?.(legacyKey);
    assertCurrent();
    return;
  }
  store.set(key, identity.publicKey);
  assertCurrent();
}

export async function pinWebPluginIdentityAsync(
  identity: PluginOauthPeerIdentity,
  localDeviceId: string,
  assertCurrent: () => void,
  store: AsyncWebPluginOauthPinStore = defaultWebPluginPinStore,
): Promise<void> {
  const key = webPluginIdentityStorageKey(identity, localDeviceId);
  const legacyKey = legacyWebPluginIdentityStorageKey(identity, localDeviceId);
  const previousOp = pendingAsyncPinOps.get(key) ?? Promise.resolve();
  const operation = previousOp
    .catch(() => undefined)
    .then(async () => {
      assertCurrent();
      const previous = await store.get(key);
      assertCurrent();
      if (previous !== null) {
        if (previous !== identity.publicKey) {
          throw new Error('PLUGIN_AUTHORIZATION_IDENTITY_CHANGED');
        }
        return;
      }
      const legacyPrevious = await store.get(legacyKey);
      assertCurrent();
      if (legacyPrevious !== null) {
        if (legacyPrevious !== identity.publicKey) {
          throw new Error('PLUGIN_AUTHORIZATION_IDENTITY_CHANGED');
        }
        await store.set(key, legacyPrevious);
        await store.remove?.(legacyKey);
        assertCurrent();
        return;
      }
      await store.set(key, identity.publicKey);
      assertCurrent();
    });
  pendingAsyncPinOps.set(key, operation);
  try {
    await operation;
  } finally {
    if (pendingAsyncPinOps.get(key) === operation) {
      pendingAsyncPinOps.delete(key);
    }
  }
}

function asObject(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('OAUTH_BRIDGE_UNAVAILABLE');
  }
  return value as Record<string, unknown>;
}

export async function openWebPluginOauthSession(input: {
  deviceId: string;
  authIdentity: WebPluginAuthIdentity;
  ghostId: string;
  action: PluginOauthAction;
  invoke: (raw: unknown, cleanup?: boolean) => Promise<unknown>;
  assertCurrent: () => void;
  pinStore?: WebPluginOauthPinStore;
  now?: () => number;
  random?: (size: number) => Uint8Array;
}): Promise<WebPluginOauthSession> {
  const now = input.now ?? Date.now;
  const random = input.random ?? randomOauthBytes;
  input.assertCurrent();
  if (!input.authIdentity.deviceId || !input.authIdentity.userId || !input.deviceId) {
    throw new Error('OAUTH_BRIDGE_UNAVAILABLE');
  }
  const target = parsePluginOauthPeerIdentity(await input.invoke({ op: 'identity', version: 3 }));
  input.assertCurrent();
  const observedNow = now();
  if (
    target.deviceId !== input.deviceId ||
    target.realm !== input.authIdentity.region ||
    target.membershipId !== input.authIdentity.userId ||
    target.observedAtMs > observedNow + 1000 ||
    observedNow - target.observedAtMs > 60_000 ||
    target.expiresAtMs <= observedNow ||
    target.expiresAtMs > target.observedAtMs + 60_000
  ) {
    throw new Error('OAUTH_BRIDGE_UNAVAILABLE');
  }

  const key = new WebOauthBox(random);
  try {
    const hello: PluginOauthHello = {
      op: 'hello',
      version: 3,
      nonce: encodeOauthBase64Url(random(32)),
      publicKey: key.publicKey,
      action: input.action,
    };
    const reply = parsePluginOauthHelloReply(await input.invoke(hello));
    input.assertCurrent();
    const replyNow = now();
    if (
      target.expiresAtMs <= replyNow ||
      reply.bootId !== target.bootId ||
      reply.ghostId !== input.ghostId ||
      reply.expiresAtMs <= replyNow ||
      reply.expiresAtMs > replyNow + PLUGIN_OAUTH_TTL_MS + 1000 ||
      !verifyWebOauthSignature(
        target.publicKey,
        reply.signature,
        pluginOauthTranscript(hello, reply, target, input.authIdentity.deviceId),
      )
    ) {
      throw new Error('OAUTH_BRIDGE_UNAVAILABLE');
    }
    pinWebPluginIdentity(target, input.authIdentity.deviceId, input.assertCurrent, input.pinStore);
    input.assertCurrent();

    return {
      dispose: () => key.dispose(),
      request: async (request: PluginOauthRequest) => {
        if (request.op !== 'cancel') input.assertCurrent();
        if (now() >= reply.expiresAtMs) throw new Error('OAUTH_BRIDGE_UNAVAILABLE');
        const nonce = encodeOauthBase64Url(random(32));
        const response = oauthExact(
          await input.invoke(
            {
              op: 'exchange',
              id: reply.id,
              box: key.seal(
                reply.publicKey,
                `authenticated-plugin-oauth-v3:${reply.id}`,
                'callback',
                { nonce, request },
                random,
              ),
            },
            request.op === 'cancel',
          ),
          ['box'],
        );
        if (request.op !== 'cancel' && request.op !== 'start') input.assertCurrent();
        if (typeof response.box !== 'string') throw new Error('OAUTH_BRIDGE_UNAVAILABLE');
        const opened = key.open(
          reply.publicKey,
          `authenticated-plugin-oauth-v3:${reply.id}`,
          'offer',
          response.box,
        ) as { ok?: unknown };
        const value = oauthExact(
          opened,
          opened?.ok === true ? ['nonce', 'ok', 'result'] : ['nonce', 'ok'],
        );
        if (value.nonce !== nonce || value.ok !== true) {
          throw new Error('OAUTH_BRIDGE_UNAVAILABLE');
        }
        return value.result;
      },
    };
  } catch (err) {
    key.dispose();
    throw err;
  }
}

export async function runWebPluginAuthorization(deps: {
  invoke: (request: PluginOauthRequest) => Promise<unknown>;
  action: PluginOauthAction;
  kind: 'oauth' | 'secret' | 'connection' | 'input';
  secretPresentation?: PluginSecretPresentation;
  connectionPresentation?: PluginConnectionPresentation;
  inputPresentation?: InputHandoffPresentation;
  inputSecret?: string;
  inputConnection?: { host: string; token: string };
  inputSubmission?: InputHandoffSubmission;
  inputPicture?: (picture: InputHandoffPicture, expiresAt: number) => Promise<InputHandoffSubmission>;
  onAuthorizationOffer?: (offer: WebPluginOauthAuthorizationOffer) => Promise<void>;
  clearInput: () => void;
  assertCurrent: () => void;
  pause?: () => Promise<void>;
  now?: () => number;
  random?: (size: number) => Uint8Array;
}): Promise<void> {
  const now = deps.now ?? Date.now;
  const random = deps.random ?? randomOauthBytes;
  const pause =
    deps.pause ??
    (() =>
      new Promise<void>((resolve) => {
        setTimeout(resolve, deps.kind === 'input' ? 250 : 500);
      }));
  const deadline = now() + PLUGIN_OAUTH_TTL_MS;
  const key = new WebOauthBox(random);
  let id: string | undefined;
  let finished = false;
  let secretValue = deps.inputSecret;
  let connectionValue = deps.inputConnection;
  let submissionValue = deps.inputSubmission;

  try {
    deps.assertCurrent();
    const caps = asObject(await deps.invoke({ op: 'capabilities' }));
    if (
      caps.version !== 1 ||
      caps.encrypted !== true ||
      caps.callback !== 'desktop-loopback' ||
      (deps.kind === 'secret' && caps.secretSubmission !== true) ||
      (deps.kind === 'connection' && caps.connectionSubmission !== true) ||
      (deps.kind === 'input' && caps.inputHandoff !== true)
    ) {
      throw new Error('OAUTH_BRIDGE_UNAVAILABLE');
    }
    deps.assertCurrent();
    const start = asObject(
      await deps.invoke({
        op: 'start',
        ...deps.action,
        publicKey: key.publicKey,
        ...(caps.deviceUserCode === true ? { deviceUserCode: true as const } : {}),
        ...(caps.authorizationV1 === true ? { authorizationV1: true as const } : {}),
        ...(deps.kind === 'secret' ? { secretSubmission: true as const } : {}),
        ...(deps.kind === 'connection' ? { connectionSubmission: true as const } : {}),
        ...(deps.kind === 'input' ? { inputHandoff: true as const } : {}),
      }),
    );
    if (!oauthId(start.id) || !oauthPublicKey(start.publicKey)) {
      throw new Error('OAUTH_BRIDGE_UNAVAILABLE');
    }
    id = start.id;
    deps.assertCurrent();
    const peerKey = start.publicKey;
    let opened = false;

    const deliver = async (value: unknown) => {
      deps.assertCurrent();
      const box = key.seal(peerKey, id!, 'callback', value, random);
      deps.clearInput();
      secretValue = undefined;
      connectionValue = undefined;
      submissionValue = undefined;
      deps.assertCurrent();
      const result = asObject(await deps.invoke({ op: 'callback', id: id!, box }));
      if (result.accepted !== true) {
        throw new Error('OAUTH_BRIDGE_UNAVAILABLE');
      }
    };

    while (now() < deadline) {
      await pause();
      deps.assertCurrent();
      const status = asObject(await deps.invoke({ op: 'status', id }));
      deps.assertCurrent();
      if (status.phase === 'succeeded') {
        finished = true;
        return;
      }
      if (!['starting', 'authorizing', 'exchanging'].includes(String(status.phase))) {
        throw new Error('OAUTH_BRIDGE_UNAVAILABLE');
      }
      if (status.phase !== 'authorizing' || opened) continue;
      if (typeof status.offer !== 'string') {
        throw new Error('OAUTH_BRIDGE_UNAVAILABLE');
      }
      const raw = asObject(key.open(peerKey, id, 'offer', status.offer));

      if (deps.kind === 'input') {
        if (
          raw.kind !== 'input-entry' ||
          !deps.inputPresentation ||
          (!submissionValue && !deps.inputPicture)
        ) {
          throw new Error('OAUTH_BRIDGE_UNAVAILABLE');
        }
        const offer = parseInputHandoffOffer(raw);
        if (
          JSON.stringify(offer.presentation) !==
          JSON.stringify(parseInputHandoffPresentation(deps.inputPresentation))
        ) {
          throw new Error('INPUT_HANDOFF_STALE');
        }
        if (offer.picture) {
          if (!deps.inputPicture || submissionValue) {
            throw new Error('OAUTH_BRIDGE_UNAVAILABLE');
          }
          const remainingMs = deadline - now();
          if (remainingMs <= 0) {
            throw new Error('OAUTH_EXPIRED');
          }
          let expiryTimer: ReturnType<typeof setTimeout> | null = null;
          try {
            submissionValue = await Promise.race([
              deps.inputPicture(offer.picture, deadline),
              new Promise<never>((_resolve, reject) => {
                expiryTimer = setTimeout(() => {
                  expiryTimer = null;
                  reject(new Error('OAUTH_EXPIRED'));
                }, remainingMs);
              }),
            ]);
          } finally {
            if (expiryTimer !== null) clearTimeout(expiryTimer);
          }
          deps.assertCurrent();
        }
        if (!submissionValue) {
          throw new Error('OAUTH_BRIDGE_UNAVAILABLE');
        }
        await deliver(
          parseInputHandoffValueReply({
            kind: 'input-value',
            state: offer.state,
            submission: submissionValue,
          }),
        );
      } else if (deps.kind === 'secret') {
        const offer = parsePluginSecretOffer(raw);
        if (
          JSON.stringify(offer.presentation) !== JSON.stringify(deps.secretPresentation)
        ) {
          throw new Error('OAUTH_BRIDGE_UNAVAILABLE');
        }
        const value = parsePluginSecretInput(secretValue);
        if (value.length > offer.presentation.maxLength) {
          throw new Error('PLUGIN_SECRET_UNAVAILABLE');
        }
        await deliver({ kind: 'secret-value', state: offer.state, value });
      } else if (deps.kind === 'connection') {
        const offer = parsePluginConnectionOffer(raw);
        if (
          JSON.stringify(offer.presentation) !== JSON.stringify(deps.connectionPresentation)
        ) {
          throw new Error('OAUTH_BRIDGE_UNAVAILABLE');
        }
        await deliver({
          kind: 'connection-value',
          state: offer.state,
          value: parsePluginConnectionInput(connectionValue),
        });
      } else if (raw.kind === 'authorization') {
        if (caps.authorizationV1 !== true) {
          throw new Error('OAUTH_BRIDGE_UNAVAILABLE');
        }
        const offer = parsePluginAuthorizationOffer(raw);
        if (offer.request.kind === 'loopback') {
          throw new Error('PLUGIN_OAUTH_COMPUTER_CALLBACK');
        }
        if (!deps.onAuthorizationOffer) {
          throw new Error('OAUTH_BRIDGE_UNAVAILABLE');
        }
        const verificationHost = new URL(offer.request.url).hostname;
        await deps.onAuthorizationOffer({
          url: offer.request.url,
          ...(offer.request.kind === 'device' && offer.request.userCode
            ? { userCode: offer.request.userCode }
            : {}),
          expiresAt: Math.min(deadline, offer.request.expiresAt ?? deadline),
          verificationHost,
        });
        await deliver({ kind: 'device-opened', state: offer.state });
      } else if (raw.kind === 'device') {
        if (caps.deviceAuthorization !== true || !deps.onAuthorizationOffer) {
          throw new Error('OAUTH_BRIDGE_UNAVAILABLE');
        }
        const offer = parsePluginDeviceOffer(raw);
        await deps.onAuthorizationOffer({
          url: offer.authorizeUrl,
          ...(offer.userCode ? { userCode: offer.userCode } : {}),
          expiresAt: deadline,
          verificationHost: new URL(offer.authorizeUrl).hostname,
        });
        await deliver({ kind: 'device-opened', state: offer.state });
      } else {
        throw new Error('PLUGIN_OAUTH_COMPUTER_CALLBACK');
      }
      opened = true;
    }
    throw new Error('OAUTH_BRIDGE_UNAVAILABLE');
  } finally {
    deps.clearInput();
    secretValue = undefined;
    connectionValue = undefined;
    submissionValue = undefined;
    if (!finished && id) {
      await deps.invoke({ op: 'cancel', id }).catch(() => undefined);
    }
    key.dispose();
  }
}
