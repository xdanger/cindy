import { ed25519, x25519 } from '@noble/curves/ed25519';
import { gcm } from '@noble/ciphers/aes';
import { hkdf } from '@noble/hashes/hkdf';
import { sha256 } from '@noble/hashes/sha256';
import { bytesToHex } from '@noble/hashes/utils';
import type { AuthRegion } from '@cindy/auth-client';
import {
  PLUGIN_OAUTH_SEALED_MAX_BYTES,
  PLUGIN_OAUTH_TTL_MS,
  isPluginOauthBox,
  oauthExact,
  oauthId,
  oauthPublicKey,
  parsePluginAuthorizationOffer,
  parsePluginAuthorizationResult,
  parsePluginDeviceOffer,
  parsePluginOauthCallback,
  parsePluginOauthHelloReply,
  parsePluginOauthPeerIdentity,
  pluginOauthTranscript,
  type PluginOauthAction,
  type PluginOauthCallback,
  type PluginOauthHello,
  type PluginOauthOffer,
  type PluginOauthPeerIdentity,
  type PluginOauthRequest,
} from '@cindy/device-link';
import {
  getDefaultLocalStorage,
  readStorageItem,
  registerAccountStorePrefix,
  writeStorageItem,
  type StorageReader,
  type StorageWriter,
} from '../scopedStorage';

const OAUTH_PIN_STORAGE_PREFIX = 'nara.pluginOauthPin.v1:';
registerAccountStorePrefix(OAUTH_PIN_STORAGE_PREFIX);

const BASE64URL_ALPHABET =
  'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
const BASE64URL_INDEX = new Int16Array(128).fill(-1);
for (let i = 0; i < BASE64URL_ALPHABET.length; i += 1) {
  BASE64URL_INDEX[BASE64URL_ALPHABET.charCodeAt(i)] = i;
}

const X25519_SPKI_PREFIX = new Uint8Array([48, 42, 48, 5, 6, 3, 43, 101, 110, 3, 33, 0]);
const ED25519_SPKI_PREFIX = new Uint8Array([48, 42, 48, 5, 6, 3, 43, 101, 112, 3, 33, 0]);

export interface PluginOauthCrypto {
  random(size: number): Uint8Array;
  encrypt(
    key: Uint8Array,
    iv: Uint8Array,
    body: Uint8Array,
    aad: Uint8Array,
  ): Promise<Uint8Array>;
  decrypt(
    key: Uint8Array,
    combined: Uint8Array,
    aad: Uint8Array,
  ): Promise<Uint8Array>;
}

export interface PluginOauthPinStorage {
  get(key: string): Promise<string | null> | string | null;
  set(key: string, value: string): Promise<void> | void;
}

export function oauthUtf8Bytes(value: string): Uint8Array {
  return new TextEncoder().encode(value);
}

export function oauthUtf8Text(bytes: Uint8Array): string {
  return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
}

export function encodeOauthBytes(bytes: Uint8Array): string {
  const parts: string[] = [];
  let chunk = '';
  for (let i = 0; i < bytes.length; i += 3) {
    const a = bytes[i]!;
    const b = bytes[i + 1];
    const c = bytes[i + 2];
    chunk +=
      BASE64URL_ALPHABET[a >> 2]! +
      BASE64URL_ALPHABET[((a & 3) << 4) | ((b ?? 0) >> 4)]!;
    if (b !== undefined) {
      chunk += BASE64URL_ALPHABET[((b & 15) << 2) | ((c ?? 0) >> 6)]!;
    }
    if (c !== undefined) {
      chunk += BASE64URL_ALPHABET[c & 63]!;
    }
    if (chunk.length >= 8192) {
      parts.push(chunk);
      chunk = '';
    }
  }
  parts.push(chunk);
  return parts.join('');
}

export function decodeOauthBytes(value: string): Uint8Array {
  if (!/^[A-Za-z0-9_-]+$/.test(value) || value.length % 4 === 1) {
    throw new Error('OAUTH_BRIDGE_INVALID');
  }
  const bytes = new Uint8Array(Math.floor((value.length * 3) / 4));
  let bits = 0;
  let acc = 0;
  let out = 0;
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    const val = code < 128 ? BASE64URL_INDEX[code]! : -1;
    if (val < 0) throw new Error('OAUTH_BRIDGE_INVALID');
    acc = ((acc << 6) | val) & 0xffffff;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      bytes[out++] = (acc >> bits) & 255;
    }
  }
  if (encodeOauthBytes(bytes) !== value) {
    throw new Error('OAUTH_BRIDGE_INVALID');
  }
  return bytes;
}

export function encodeSpkiPublicKey(kind: 'x25519' | 'ed25519', rawPublicKey: Uint8Array): string {
  if (rawPublicKey.length !== 32) throw new Error('OAUTH_BRIDGE_INVALID');
  const prefix = kind === 'x25519' ? X25519_SPKI_PREFIX : ED25519_SPKI_PREFIX;
  const combined = new Uint8Array(prefix.length + rawPublicKey.length);
  combined.set(prefix, 0);
  combined.set(rawPublicKey, prefix.length);
  return encodeOauthBytes(combined);
}

function decodeSpkiPublicKey(value: string, prefix: Uint8Array): Uint8Array {
  const bytes = decodeOauthBytes(value);
  if (bytes.length !== 44 || prefix.some((byte, idx) => bytes[idx] !== byte)) {
    throw new Error('OAUTH_BRIDGE_INVALID');
  }
  return bytes.subarray(prefix.length);
}

export function verifyOauthSignature(
  publicKey: string,
  signature: string,
  transcript: string,
): boolean {
  try {
    return ed25519.verify(
      decodeOauthBytes(signature),
      oauthUtf8Bytes(transcript),
      decodeSpkiPublicKey(publicKey, ED25519_SPKI_PREFIX),
      { zip215: false },
    );
  } catch {
    return false;
  }
}

export function createBrowserPluginOauthCrypto(): PluginOauthCrypto {
  return {
    random(size: number): Uint8Array {
      const out = new Uint8Array(size);
      globalThis.crypto.getRandomValues(out);
      return out;
    },
    async encrypt(
      key: Uint8Array,
      iv: Uint8Array,
      body: Uint8Array,
      aad: Uint8Array,
    ): Promise<Uint8Array> {
      const sealed = gcm(key, iv, aad).encrypt(body);
      const combined = new Uint8Array(iv.length + sealed.length);
      combined.set(iv, 0);
      combined.set(sealed, iv.length);
      return combined;
    },
    async decrypt(
      key: Uint8Array,
      combined: Uint8Array,
      aad: Uint8Array,
    ): Promise<Uint8Array> {
      if (combined.length < 28) throw new Error('OAUTH_BRIDGE_INVALID');
      const iv = combined.subarray(0, 12);
      const cipherAndTag = combined.subarray(12);
      return gcm(key, iv, aad).decrypt(cipherAndTag);
    },
  };
}

export const browserPluginOauthCrypto: PluginOauthCrypto = createBrowserPluginOauthCrypto();

export class NaraOauthBox {
  private privateKey: Uint8Array;
  readonly publicKey: string;
  private disposed = false;

  constructor(private readonly crypto: PluginOauthCrypto = browserPluginOauthCrypto) {
    this.privateKey = crypto.random(32);
    this.publicKey = encodeSpkiPublicKey('x25519', x25519.getPublicKey(this.privateKey));
  }

  dispose(): void {
    this.disposed = true;
    this.privateKey.fill(0);
  }

  private deriveKey(peer: string, id: string, direction: 'offer' | 'callback'): Uint8Array {
    if (this.disposed) throw new Error('OAUTH_BRIDGE_INVALID');
    const shared = x25519.getSharedSecret(
      this.privateKey,
      decodeSpkiPublicKey(peer, X25519_SPKI_PREFIX),
    );
    try {
      let nonZero = 0;
      for (let i = 0; i < shared.length; i += 1) nonZero |= shared[i]!;
      if (nonZero === 0) throw new Error('OAUTH_BRIDGE_INVALID');
      return hkdf(
        sha256,
        shared,
        oauthUtf8Bytes(id),
        oauthUtf8Bytes(`cindy-plugin-oauth-v1:${direction}`),
        32,
      );
    } finally {
      shared.fill(0);
    }
  }

  async seal(
    peer: string,
    id: string,
    direction: 'offer' | 'callback',
    value: unknown,
  ): Promise<string> {
    const key = this.deriveKey(peer, id, direction);
    const body = oauthUtf8Bytes(JSON.stringify(value));
    try {
      if (body.length > PLUGIN_OAUTH_SEALED_MAX_BYTES[direction]) {
        throw new Error('OAUTH_BRIDGE_INVALID');
      }
      return encodeOauthBytes(
        await this.crypto.encrypt(
          key,
          this.crypto.random(12),
          body,
          oauthUtf8Bytes(`cindy-plugin-oauth-v1:${id}:${direction}`),
        ),
      );
    } finally {
      key.fill(0);
      body.fill(0);
    }
  }

  async open(
    peer: string,
    id: string,
    direction: 'offer' | 'callback',
    box: string,
  ): Promise<unknown> {
    let key: Uint8Array | undefined;
    let body: Uint8Array | undefined;
    try {
      if (!isPluginOauthBox(direction, box)) throw new Error('OAUTH_BRIDGE_INVALID');
      key = this.deriveKey(peer, id, direction);
      body = await this.crypto.decrypt(
        key,
        decodeOauthBytes(box),
        oauthUtf8Bytes(`cindy-plugin-oauth-v1:${id}:${direction}`),
      );
      if (body.length > PLUGIN_OAUTH_SEALED_MAX_BYTES[direction]) {
        throw new Error('OAUTH_BRIDGE_INVALID');
      }
      return JSON.parse(oauthUtf8Text(body));
    } catch {
      throw new Error('OAUTH_BRIDGE_INVALID');
    } finally {
      key?.fill(0);
      body?.fill(0);
    }
  }
}

const memoryPins = new Map<string, string>();
const pendingPinOps = new Map<string, Promise<void>>();

function defaultPinStorage(
  storage: (StorageReader & StorageWriter) | null = getDefaultLocalStorage(),
): PluginOauthPinStorage {
  return {
    get(key: string): string | null {
      const persisted = readStorageItem(storage, key);
      return persisted !== null ? persisted : (memoryPins.get(key) ?? null);
    },
    set(key: string, value: string): void {
      if (!writeStorageItem(storage, key, value)) {
        memoryPins.set(key, value);
      } else {
        memoryPins.delete(key);
      }
    },
  };
}

export function pluginOauthPinStorageKey(
  identity: Pick<PluginOauthPeerIdentity, 'realm' | 'membershipId' | 'deviceId'>,
  localDeviceId: string,
): string {
  const scope = JSON.stringify([
    identity.realm,
    identity.membershipId,
    localDeviceId,
    identity.deviceId,
  ]);
  const digest = bytesToHex(sha256(oauthUtf8Bytes(scope)));
  return `${OAUTH_PIN_STORAGE_PREFIX}${identity.realm}:${identity.membershipId}:${digest}`;
}

export async function pinNaraPluginIdentity(
  identity: PluginOauthPeerIdentity,
  localDeviceId: string,
  assertCurrent: () => void,
  store: PluginOauthPinStorage = defaultPinStorage(),
): Promise<void> {
  const key = pluginOauthPinStorageKey(identity, localDeviceId);
  const previousOp = pendingPinOps.get(key) ?? Promise.resolve();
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
      await store.set(key, identity.publicKey);
      assertCurrent();
    });
  pendingPinOps.set(key, operation);
  try {
    await operation;
  } finally {
    if (pendingPinOps.get(key) === operation) {
      pendingPinOps.delete(key);
    }
  }
}

export function clearMemoryPluginOauthPins(): void {
  memoryPins.clear();
}

export interface AuthenticatedPluginOauthSession {
  request(request: PluginOauthRequest): Promise<unknown>;
  dispose(): void;
}

const unavailable = () => new Error('OAUTH_BRIDGE_UNAVAILABLE');

function isOauthCleanupRequest(request: PluginOauthRequest): boolean {
  return (
    request.op === 'cancel' ||
    (request.op === 'settings' && request.command.kind === 'close')
  );
}

export async function authenticateNaraPluginOauth(deps: {
  crypto?: PluginOauthCrypto;
  target: PluginOauthPeerIdentity;
  trustIdentity(target: PluginOauthPeerIdentity, assertCurrent: () => void): Promise<void>;
  peer: string;
  action: PluginOauthAction;
  ghostId: string;
  invoke(raw: unknown, cleanup?: boolean): Promise<unknown>;
  assertCurrent(): void;
  onStaleSession?(session: AuthenticatedPluginOauthSession): void;
  now?(): number;
}): Promise<AuthenticatedPluginOauthSession> {
  const crypto = deps.crypto ?? browserPluginOauthCrypto;
  const now = deps.now ?? Date.now;
  deps.assertCurrent();
  const currentTime = now();
  if (
    deps.target.observedAtMs > currentTime + 1_000 ||
    currentTime - deps.target.observedAtMs > 60_000 ||
    deps.target.expiresAtMs <= currentTime ||
    deps.target.expiresAtMs > deps.target.observedAtMs + 60_000
  ) {
    throw unavailable();
  }
  const box = new NaraOauthBox(crypto);
  let handoffToStaleCleanup = false;
  try {
    const hello: PluginOauthHello = {
      op: 'hello',
      version: 3,
      nonce: encodeOauthBytes(crypto.random(32)),
      publicKey: box.publicKey,
      action: deps.action,
    };
    const reply = parsePluginOauthHelloReply(await deps.invoke(hello));
    const afterHello = now();
    if (
      deps.target.expiresAtMs <= afterHello ||
      reply.bootId !== deps.target.bootId ||
      reply.ghostId !== deps.ghostId ||
      reply.expiresAtMs <= afterHello ||
      reply.expiresAtMs > afterHello + PLUGIN_OAUTH_TTL_MS + 1_000 ||
      !verifyOauthSignature(
        deps.target.publicKey,
        reply.signature,
        pluginOauthTranscript(hello, reply, deps.target, deps.peer),
      )
    ) {
      throw unavailable();
    }
    await deps.trustIdentity(deps.target, () => undefined);
    const session: AuthenticatedPluginOauthSession = {
      dispose: () => box.dispose(),
      request: async (request: PluginOauthRequest) => {
        const cleanup = isOauthCleanupRequest(request);
        if (!cleanup) deps.assertCurrent();
        if (now() >= reply.expiresAtMs) throw unavailable();
        const nonce = encodeOauthBytes(crypto.random(32));
        const response = oauthExact(
          await deps.invoke(
            {
              op: 'exchange',
              id: reply.id,
              box: await box.seal(
                reply.publicKey,
                `authenticated-plugin-oauth-v3:${reply.id}`,
                'callback',
                { nonce, request },
              ),
            },
            cleanup,
          ),
          ['box'],
        );
        if (!cleanup) deps.assertCurrent();
        if (typeof response.box !== 'string') throw unavailable();
        const opened = (await box.open(
          reply.publicKey,
          `authenticated-plugin-oauth-v3:${reply.id}`,
          'offer',
          response.box,
        )) as { ok?: unknown };
        const value = oauthExact(
          opened,
          opened?.ok === true ? ['nonce', 'ok', 'result'] : ['nonce', 'ok'],
        );
        if (value.nonce !== nonce || value.ok !== true) throw unavailable();
        return value.result;
      },
    };
    try {
      deps.assertCurrent();
    } catch (staleErr) {
      if (deps.onStaleSession) {
        handoffToStaleCleanup = true;
        deps.onStaleSession(session);
      }
      throw staleErr;
    }
    return session;
  } catch (err) {
    if (!handoffToStaleCleanup) {
      box.dispose();
    }
    throw err;
  }
}

export async function openNaraPluginOauthSession(input: {
  deviceId: string;
  localDeviceId: string;
  accountId: string;
  region: AuthRegion;
  ghostId: string;
  action: PluginOauthAction;
  invoke(raw: unknown, cleanup?: boolean): Promise<unknown>;
  assertCurrent(): void;
  onStaleSession?(session: AuthenticatedPluginOauthSession): void;
  pinStorage?: PluginOauthPinStorage;
  crypto?: PluginOauthCrypto;
  now?(): number;
}): Promise<AuthenticatedPluginOauthSession> {
  const target = parsePluginOauthPeerIdentity(
    await input.invoke({ op: 'identity', version: 3 }),
  );
  input.assertCurrent();
  if (
    target.deviceId !== input.deviceId ||
    target.membershipId !== input.accountId ||
    target.realm !== input.region
  ) {
    throw unavailable();
  }
  return authenticateNaraPluginOauth({
    crypto: input.crypto ?? browserPluginOauthCrypto,
    target,
    peer: input.localDeviceId,
    ghostId: input.ghostId,
    action: input.action,
    assertCurrent: input.assertCurrent,
    onStaleSession: input.onStaleSession,
    invoke: input.invoke,
    now: input.now,
    trustIdentity: (identity, assertCurrent) =>
      pinNaraPluginIdentity(identity, input.localDeviceId, assertCurrent, input.pinStorage),
  });
}

function asObject(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw unavailable();
  }
  return value as Record<string, unknown>;
}

export function parseLegacyPluginOauthOffer(raw: unknown): PluginOauthOffer {
  const v = asObject(raw);
  oauthExact(v, ['authorizeUrl', 'callbackUrl', 'corsHosts', 'corsOrigins', 'state']);
  if (
    typeof v.authorizeUrl !== 'string' ||
    v.authorizeUrl.length > 16_384 ||
    typeof v.callbackUrl !== 'string' ||
    v.callbackUrl.length > 2048 ||
    typeof v.state !== 'string' ||
    !/^[A-Za-z0-9_-]{43}$/.test(v.state) ||
    !Array.isArray(v.corsOrigins) ||
    v.corsOrigins.length > 64 ||
    !Array.isArray(v.corsHosts) ||
    v.corsHosts.length > 128 ||
    v.corsHosts.some(
      (host) => typeof host !== 'string' || !/^(?:\*\.)?[A-Za-z0-9.-]{1,253}$/.test(host),
    )
  ) {
    throw unavailable();
  }
  let authorize: URL;
  let callback: URL;
  try {
    authorize = new URL(v.authorizeUrl);
    callback = new URL(v.callbackUrl);
  } catch {
    throw unavailable();
  }
  if (
    authorize.protocol !== 'https:' ||
    authorize.username ||
    authorize.password ||
    authorize.hash ||
    authorize.searchParams.getAll('state').length !== 1 ||
    authorize.searchParams.get('state') !== v.state ||
    authorize.searchParams.get('response_type') !== 'code' ||
    callback.protocol !== 'http:' ||
    !['127.0.0.1', '[::1]', 'localhost'].includes(callback.hostname) ||
    !callback.port ||
    Number(callback.port) < 1 ||
    callback.username ||
    callback.password ||
    callback.hash ||
    callback.search ||
    /[\x00-\x20\\]/.test(v.callbackUrl)
  ) {
    throw unavailable();
  }
  const corsOrigins = v.corsOrigins.map((origin) => {
    if (typeof origin !== 'string' || origin.length > 1024) throw unavailable();
    let parsed: URL;
    try {
      parsed = new URL(origin);
    } catch {
      throw unavailable();
    }
    if (
      parsed.protocol !== 'https:' ||
      parsed.origin !== origin ||
      parsed.username ||
      parsed.password
    ) {
      throw unavailable();
    }
    return origin;
  });
  return {
    authorizeUrl: authorize.toString(),
    callbackUrl: callback.toString(),
    state: v.state,
    corsOrigins,
    corsHosts: v.corsHosts as string[],
  };
}

export function extractOauthCallbackFromUrl(
  rawUrl: string,
  expectedState: string,
  mode: 'authorization' | 'legacy' = 'authorization',
): PluginOauthCallback | null {
  try {
    const parsed = new URL(rawUrl.trim());
    const state = parsed.searchParams.get('state') ?? '';
    if (state !== expectedState) return null;
    const code = parsed.searchParams.get('code');
    if (code !== null && code.length > 0) {
      if (mode === 'legacy') {
        return parsePluginOauthCallback({ state, code });
      }
      const result = parsePluginAuthorizationResult({ kind: 'callback', state, code });
      if (result.kind === 'callback' && 'code' in result) {
        return { state: result.state, code: result.code };
      }
      return null;
    }
    const error = parsed.searchParams.get('error');
    if (error !== null && error.length > 0) {
      if (mode === 'legacy') {
        return parsePluginOauthCallback({ state, error });
      }
      const result = parsePluginAuthorizationResult({ kind: 'callback', state, error });
      if (result.kind === 'callback' && 'error' in result) {
        return { state: result.state, error: result.error };
      }
      return null;
    }
    return null;
  } catch {
    return null;
  }
}

export interface NaraPluginAuthorizationPrompt {
  kind: 'external' | 'loopback';
  url: string;
  userCode?: string;
  callbackUrl?: string;
  state?: string;
  stateMode?: 'authorization' | 'legacy';
  expiresAt: number;
}

function abortablePause(
  basePause: () => Promise<void>,
  signal?: AbortSignal,
): Promise<void> {
  if (!signal) return basePause();
  if (signal.aborted) return Promise.reject(new Error('PLUGIN_OAUTH_CANCELLED'));
  return new Promise<void>((resolve, reject) => {
    const onAbort = () => reject(new Error('PLUGIN_OAUTH_CANCELLED'));
    signal.addEventListener('abort', onAbort, { once: true });
    basePause().then(
      () => {
        signal.removeEventListener('abort', onAbort);
        resolve();
      },
      (err) => {
        signal.removeEventListener('abort', onAbort);
        reject(err);
      },
    );
  });
}

export async function runNaraPluginAuthorization(deps: {
  crypto?: PluginOauthCrypto;
  invoke(request: PluginOauthRequest): Promise<unknown>;
  action: PluginOauthAction;
  showExternalAuthorization(
    prompt: NaraPluginAuthorizationPrompt,
    signal: AbortSignal,
  ): Promise<void>;
  receiveLoopbackCallback(
    prompt: NaraPluginAuthorizationPrompt,
    signal: AbortSignal,
  ): Promise<PluginOauthCallback | null>;
  assertCurrent(): void;
  signal?: AbortSignal;
  pause?(): Promise<void>;
  now?(): number;
}): Promise<void> {
  const crypto = deps.crypto ?? browserPluginOauthCrypto;
  const now = deps.now ?? Date.now;
  const basePause = deps.pause ?? (() => new Promise<void>((resolve) => setTimeout(resolve, 600)));
  const deadline = now() + PLUGIN_OAUTH_TTL_MS;
  const box = new NaraOauthBox(crypto);
  const runAbort = new AbortController();
  const forwardExternalAbort = () => runAbort.abort();
  if (deps.signal) {
    if (deps.signal.aborted) {
      runAbort.abort();
    } else {
      deps.signal.addEventListener('abort', forwardExternalAbort, { once: true });
    }
  }
  const assertActive = () => {
    if (runAbort.signal.aborted) {
      throw new Error('PLUGIN_OAUTH_CANCELLED');
    }
    deps.assertCurrent();
  };
  let id: string | undefined;
  let finished = false;
  try {
    assertActive();
    const caps = asObject(await deps.invoke({ op: 'capabilities' }));
    if (caps.version !== 1 || caps.encrypted !== true || caps.callback !== 'desktop-loopback') {
      throw unavailable();
    }
    assertActive();
    const start = asObject(
      await deps.invoke({
        op: 'start',
        ...deps.action,
        publicKey: box.publicKey,
        ...(caps.deviceUserCode === true ? { deviceUserCode: true as const } : {}),
        ...(caps.authorizationV1 === true ? { authorizationV1: true as const } : {}),
      }),
    );
    if (!oauthId(start.id) || !oauthPublicKey(start.publicKey)) {
      throw unavailable();
    }
    id = start.id;
    const peerKey = start.publicKey;
    let opened = false;

    const deliver = async (value: unknown) => {
      assertActive();
      const sealed = await box.seal(peerKey, id!, 'callback', value);
      assertActive();
      const result = asObject(await deps.invoke({ op: 'callback', id: id!, box: sealed }));
      if (result.accepted !== true) throw unavailable();
    };

    const handleLoopback = async (
      request: { url: string; callbackUrl: string; state: string },
      offerState: string,
      stateMode: 'authorization' | 'legacy',
    ) => {
      const abort = new AbortController();
      const onRunAbort = () => abort.abort();
      if (runAbort.signal.aborted) {
        abort.abort();
      } else {
        runAbort.signal.addEventListener('abort', onRunAbort, { once: true });
      }
      let resolvedFromHost = false;
      let checking = false;
      const monitor = setInterval(() => {
        if (checking || abort.signal.aborted) return;
        checking = true;
        void (async () => {
          try {
            assertActive();
            const status = asObject(await deps.invoke({ op: 'status', id: id! }));
            assertActive();
            if (status.phase === 'succeeded') {
              resolvedFromHost = true;
              abort.abort();
            } else if (!['authorizing', 'starting'].includes(String(status.phase))) {
              abort.abort();
            }
          } catch {
            abort.abort();
          } finally {
            checking = false;
          }
        })();
      }, 800);
      try {
        const callback = await deps.receiveLoopbackCallback(
          {
            kind: 'loopback',
            url: request.url,
            callbackUrl: request.callbackUrl,
            state: request.state,
            stateMode,
            expiresAt: deadline,
          },
          abort.signal,
        );
        if (resolvedFromHost) {
          finished = true;
          return true;
        }
        if (!callback) {
          throw new Error('PLUGIN_OAUTH_CANCELLED');
        }
        assertActive();
        if (callback.state !== request.state) {
          throw unavailable();
        }
        if (stateMode === 'authorization') {
          parsePluginAuthorizationResult({ kind: 'callback', ...callback });
          await deliver({ ...callback, state: offerState });
        } else {
          const validLegacy = parsePluginOauthCallback({ ...callback, state: offerState });
          if (!validLegacy) throw unavailable();
          await deliver(validLegacy);
        }
        return false;
      } finally {
        clearInterval(monitor);
        runAbort.signal.removeEventListener('abort', onRunAbort);
        abort.abort();
      }
    };

    while (now() < deadline) {
      await abortablePause(basePause, runAbort.signal);
      assertActive();
      const status = asObject(await deps.invoke({ op: 'status', id }));
      assertActive();
      if (status.phase === 'succeeded') {
        finished = true;
        return;
      }
      if (!['starting', 'authorizing', 'exchanging'].includes(String(status.phase))) {
        throw unavailable();
      }
      if (status.phase !== 'authorizing' || opened) continue;
      if (typeof status.offer !== 'string') throw unavailable();
      const raw = asObject(await box.open(peerKey, id, 'offer', status.offer));
      if (raw.kind === 'authorization') {
        if (caps.authorizationV1 !== true) throw unavailable();
        const offer = parsePluginAuthorizationOffer(raw);
        if (offer.request.kind === 'loopback') {
          const alreadyDone = await handleLoopback(offer.request, offer.state, 'authorization');
          if (alreadyDone) return;
          opened = true;
          continue;
        }
        await deps.showExternalAuthorization(
          {
            kind: 'external',
            url: offer.request.url,
            userCode: offer.request.kind === 'device' ? offer.request.userCode : undefined,
            expiresAt: Math.min(deadline, offer.request.expiresAt ?? deadline),
          },
          runAbort.signal,
        );
        assertActive();
        await deliver({ kind: 'device-opened', state: offer.state });
      } else if (raw.kind === 'device') {
        if (caps.deviceAuthorization !== true) throw unavailable();
        const offer = parsePluginDeviceOffer(raw);
        await deps.showExternalAuthorization(
          {
            kind: 'external',
            url: offer.authorizeUrl,
            userCode: offer.userCode,
            expiresAt: deadline,
          },
          runAbort.signal,
        );
        assertActive();
        await deliver({ kind: 'device-opened', state: offer.state });
      } else {
        const legacyOffer = parseLegacyPluginOauthOffer(raw);
        const alreadyDone = await handleLoopback(
          {
            url: legacyOffer.authorizeUrl,
            callbackUrl: legacyOffer.callbackUrl,
            state: legacyOffer.state,
          },
          legacyOffer.state,
          'legacy',
        );
        if (alreadyDone) return;
      }
      opened = true;
    }
    throw unavailable();
  } finally {
    if (deps.signal) {
      deps.signal.removeEventListener('abort', forwardExternalAbort);
    }
    runAbort.abort();
    if (!finished && id) {
      await deps.invoke({ op: 'cancel', id }).catch(() => undefined);
    }
    box.dispose();
  }
}
