// @vitest-environment jsdom
import { ed25519 } from '@noble/curves/ed25519';
import { sha256 } from '@noble/hashes/sha256';
import { describe, expect, it, vi } from 'vitest';
import {
  PLUGIN_OAUTH_TTL_MS,
  pluginOauthTranscript,
  type PluginOauthHello,
  type PluginOauthPeerIdentity,
} from '@cindy/device-link';
import {
  legacyWebPluginIdentityStorageKey,
  pinWebPluginIdentity,
} from '../net/pluginOauthClient';
import { invalidateAccountStores, invalidateAllAccountStores } from '../scopedStorage';
import {
  NaraOauthBox,
  authenticateNaraPluginOauth,
  clearMemoryPluginOauthPins,
  encodeOauthBytes,
  encodeSpkiPublicKey,
  extractOauthCallbackFromUrl,
  oauthUtf8Bytes,
  openNaraPluginOauthSession,
  parseLegacyPluginOauthOffer,
  pinNaraPluginIdentity,
  pluginOauthPinStorageKey,
  runNaraPluginAuthorization,
  verifyOauthSignature,
  type PluginOauthPinStorage,
} from './pluginOauthCrypto';

function createMemoryPinStorage(): PluginOauthPinStorage & { map: Map<string, string> } {
  const map = new Map<string, string>();
  return {
    map,
    get: (key) => map.get(key) ?? null,
    set: (key, value) => {
      map.set(key, value);
    },
  };
}

describe('pluginOauthCrypto', () => {
  it('seals and opens authenticated boxes and rejects tampered or cross-direction ciphertexts', async () => {
    const client = new NaraOauthBox();
    const host = new NaraOauthBox();
    try {
      const id = 'authenticated-plugin-oauth-v3:sess-1';
      const payload = { nonce: 'n-1', request: { op: 'capabilities' } };
      const sealed = await client.seal(host.publicKey, id, 'callback', payload);
      const opened = await host.open(client.publicKey, id, 'callback', sealed);
      expect(opened).toEqual(payload);

      await expect(host.open(client.publicKey, id, 'offer', sealed)).rejects.toThrow(
        'OAUTH_BRIDGE_INVALID',
      );
      await expect(host.open(client.publicKey, 'other-id', 'callback', sealed)).rejects.toThrow(
        'OAUTH_BRIDGE_INVALID',
      );
      const tampered = `${sealed.slice(0, -2)}${sealed.endsWith('AA') ? 'BB' : 'AA'}`;
      await expect(host.open(client.publicKey, id, 'callback', tampered)).rejects.toThrow(
        'OAUTH_BRIDGE_INVALID',
      );
    } finally {
      client.dispose();
      host.dispose();
    }

    await expect(client.seal(host.publicKey, 'id', 'callback', {})).rejects.toThrow(
      'OAUTH_BRIDGE_INVALID',
    );
  });

  it('authenticates device identity, pins TOFU key, exchanges encrypted commands, and rejects forgery or pin drift', async () => {
    const now = 1_700_000_000_000;
    const edPriv = sha256(oauthUtf8Bytes('test-ed25519-key-1'));
    const edPub = encodeSpkiPublicKey('ed25519', ed25519.getPublicKey(edPriv));
    const hostBox = new NaraOauthBox();
    const store = createMemoryPinStorage();
    let clientPubKey = '';
    const sessionId = 'sess-abc-123';

    const makeIdentity = (pub = edPub): PluginOauthPeerIdentity => ({
      version: 1,
      publicKey: pub,
      bootId: 'boot-1',
      realm: 'global',
      deviceId: 'runner-studio',
      membershipId: 'user-1',
      observedAtMs: now,
      expiresAtMs: now + 30_000,
    });

    const invoke = vi.fn(async (raw: unknown) => {
      const req = raw as Record<string, unknown>;
      if (req.op === 'identity') return makeIdentity();
      if (req.op === 'hello') {
        const hello = req as unknown as PluginOauthHello;
        clientPubKey = hello.publicKey;
        const unsigned = {
          version: 3 as const,
          id: sessionId,
          publicKey: hostBox.publicKey,
          bootId: 'boot-1',
          ghostId: 'cindy-github',
          expiresAtMs: now + PLUGIN_OAUTH_TTL_MS,
        };
        const transcript = pluginOauthTranscript(
          hello,
          unsigned,
          { realm: 'global', membershipId: 'user-1', deviceId: 'runner-studio', publicKey: edPub },
          'web-peer-1',
        );
        const signature = encodeOauthBytes(ed25519.sign(oauthUtf8Bytes(transcript), edPriv));
        expect(verifyOauthSignature(edPub, signature, transcript)).toBe(true);
        return { ...unsigned, signature };
      }
      if (req.op === 'exchange') {
        const keyId = `authenticated-plugin-oauth-v3:${sessionId}`;
        const opened = (await hostBox.open(clientPubKey, keyId, 'callback', String(req.box))) as {
          nonce: string;
          request: { op: string };
        };
        const box = await hostBox.seal(clientPubKey, keyId, 'offer', {
          nonce: opened.nonce,
          ok: true,
          result: { echoedOp: opened.request.op },
        });
        return { box };
      }
      throw new Error('unexpected');
    });

    const session = await openNaraPluginOauthSession({
      deviceId: 'runner-studio',
      localDeviceId: 'web-peer-1',
      accountId: 'user-1',
      region: 'global',
      ghostId: 'cindy-github',
      action: { requestId: 'page-1', actionId: 'settings-page', expectedRevision: 0 },
      invoke,
      assertCurrent: () => undefined,
      pinStorage: store,
      now: () => now,
    });

    try {
      const res = await session.request({ op: 'capabilities' });
      expect(res).toEqual({ echoedOp: 'capabilities' });
      expect(store.map.size).toBe(1);
    } finally {
      session.dispose();
    }

    const rotatedPriv = sha256(oauthUtf8Bytes('test-ed25519-key-2'));
    const rotatedPub = encodeSpkiPublicKey('ed25519', ed25519.getPublicKey(rotatedPriv));
    await expect(
      pinNaraPluginIdentity(makeIdentity(rotatedPub), 'web-peer-1', () => undefined, store),
    ).rejects.toThrow('PLUGIN_AUTHORIZATION_IDENTITY_CHANGED');

    await expect(
      authenticateNaraPluginOauth({
        target: { ...makeIdentity(), expiresAtMs: now - 1 },
        trustIdentity: async () => undefined,
        peer: 'web-peer-1',
        action: { requestId: 'page-1', actionId: 'settings-page', expectedRevision: 0 },
        ghostId: 'cindy-github',
        invoke,
        assertCurrent: () => undefined,
        now: () => now,
      }),
    ).rejects.toThrow('OAUTH_BRIDGE_UNAVAILABLE');

    hostBox.dispose();
  });

  it('extracts valid OAuth callbacks including modern dot/tilde states and rejects mismatched states', () => {
    const state = 'a'.repeat(43);
    expect(
      extractOauthCallbackFromUrl(`http://127.0.0.1:4321/cb?code=xyz&state=${state}`, state),
    ).toEqual({ state, code: 'xyz' });
    expect(
      extractOauthCallbackFromUrl(`http://127.0.0.1:4321/cb?error=access_denied&state=${state}`, state),
    ).toEqual({ state, error: 'access_denied' });
    expect(
      extractOauthCallbackFromUrl(`http://127.0.0.1:4321/cb?code=xyz&state=${'b'.repeat(43)}`, state),
    ).toBeNull();
    expect(extractOauthCallbackFromUrl('not-a-url', state)).toBeNull();

    const modernState = 'provider.state~with.dots-and_chars_1234567890';
    expect(
      extractOauthCallbackFromUrl(
        `http://127.0.0.1:4321/cb?code=abc123&state=${modernState}`,
        modernState,
        'authorization',
      ),
    ).toEqual({ state: modernState, code: 'abc123' });
    expect(
      extractOauthCallbackFromUrl(
        `http://127.0.0.1:4321/cb?code=abc123&state=${modernState}`,
        modernState,
        'legacy',
      ),
    ).toBeNull();
  });

  it('parses legacy OAuth offers without PKCE and with broker-bounce redirect URIs', () => {
    const state = 's'.repeat(43);
    const parsed = parseLegacyPluginOauthOffer({
      authorizeUrl: `https://provider.example/oauth?response_type=code&client_id=cid&redirect_uri=https%3A%2F%2Fbroker.example%2Fbounce&state=${state}`,
      callbackUrl: 'http://127.0.0.1:49200/callback',
      state,
      corsOrigins: ['https://broker.example'],
      corsHosts: ['provider.example'],
    });
    expect(parsed.state).toBe(state);
    expect(parsed.callbackUrl).toBe('http://127.0.0.1:49200/callback');
  });

  it('cancels external authorization even after the browser has opened when signal aborts', async () => {
    const hostBox = new NaraOauthBox();
    const state = 'z'.repeat(43);
    let peerKey = '';
    const ops: string[] = [];
    let statusCalls = 0;
    const abort = new AbortController();

    const invoke = vi.fn(async (req: { op: string; publicKey?: string }) => {
      ops.push(req.op);
      if (req.op === 'capabilities') {
        return {
          version: 1,
          encrypted: true,
          callback: 'desktop-loopback',
          deviceUserCode: true,
          authorizationV1: true,
          deviceAuthorization: true,
        };
      }
      if (req.op === 'start') {
        peerKey = req.publicKey ?? '';
        return { id: 'tx-cancel-1', publicKey: hostBox.publicKey };
      }
      if (req.op === 'status') {
        statusCalls += 1;
        if (statusCalls === 1) {
          const offer = await hostBox.seal(peerKey, 'tx-cancel-1', 'offer', {
            kind: 'device',
            authorizeUrl: 'https://github.com/login/device',
            userCode: 'ABCD-1234',
            state,
          });
          return { phase: 'authorizing', offer };
        }
        return { phase: 'authorizing' };
      }
      if (req.op === 'callback') return { accepted: true };
      if (req.op === 'cancel') return { ok: true };
      throw new Error('unexpected');
    });

    await expect(
      runNaraPluginAuthorization({
        action: { requestId: 'req-1', actionId: 'settings-oauth', expectedRevision: 0 },
        invoke,
        assertCurrent: () => undefined,
        signal: abort.signal,
        pause: async () => {
          if (statusCalls >= 1) {
            abort.abort();
          }
        },
        showExternalAuthorization: async () => undefined,
        receiveLoopbackCallback: async () => null,
      }),
    ).rejects.toThrow('PLUGIN_OAUTH_CANCELLED');

    expect(ops).toContain('callback');
    expect(ops).toContain('cancel');
    hostBox.dispose();
  });

  it('shares one unified TOFU store across pluginOauthClient and pluginOauthCrypto and migrates legacy pins', async () => {
    const keyA = encodeSpkiPublicKey(
      'ed25519',
      ed25519.getPublicKey(sha256(oauthUtf8Bytes('unified-key-a'))),
    );
    const keyB = encodeSpkiPublicKey(
      'ed25519',
      ed25519.getPublicKey(sha256(oauthUtf8Bytes('unified-key-b'))),
    );
    const now = Date.now();
    const baseIdentity = (publicKey: string, deviceId = 'runner-shared'): PluginOauthPeerIdentity => ({
      version: 1,
      publicKey,
      bootId: 'boot-shared',
      realm: 'global',
      deviceId,
      membershipId: 'user-shared',
      observedAtMs: now - 1000,
      expiresAtMs: now + 50_000,
    });

    const sharedMap = new Map<string, string>();
    const sharedStore = {
      get: (k: string) => sharedMap.get(k) ?? null,
      set: (k: string, v: string) => {
        sharedMap.set(k, v);
      },
      remove: (k: string) => {
        sharedMap.delete(k);
      },
    };

    pinWebPluginIdentity(baseIdentity(keyA), 'web-1', () => undefined, sharedStore);
    await expect(
      pinNaraPluginIdentity(baseIdentity(keyB), 'web-1', () => undefined, sharedStore),
    ).rejects.toThrow('PLUGIN_AUTHORIZATION_IDENTITY_CHANGED');
    await expect(
      pinNaraPluginIdentity(baseIdentity(keyA), 'web-1', () => undefined, sharedStore),
    ).resolves.toBeUndefined();

    await pinNaraPluginIdentity(baseIdentity(keyA, 'runner-2'), 'web-1', () => undefined, sharedStore);
    expect(() =>
      pinWebPluginIdentity(baseIdentity(keyB, 'runner-2'), 'web-1', () => undefined, sharedStore),
    ).toThrow('PLUGIN_AUTHORIZATION_IDENTITY_CHANGED');

    const legacyTarget = baseIdentity(keyA, 'runner-legacy');
    const legacyKey = legacyWebPluginIdentityStorageKey(legacyTarget, 'web-1');
    const canonicalKey = pluginOauthPinStorageKey(legacyTarget, 'web-1');
    sharedMap.set(legacyKey, keyA);
    await expect(
      pinNaraPluginIdentity(baseIdentity(keyB, 'runner-legacy'), 'web-1', () => undefined, sharedStore),
    ).rejects.toThrow('PLUGIN_AUTHORIZATION_IDENTITY_CHANGED');
    await pinNaraPluginIdentity(legacyTarget, 'web-1', () => undefined, sharedStore);
    expect(sharedMap.get(canonicalKey)).toBe(keyA);
    expect(sharedMap.has(legacyKey)).toBe(false);
  });

  it('clears in-memory fallback TOFU pins on scoped logout and global invalidation', async () => {
    clearMemoryPluginOauthPins();
    const keyA = encodeSpkiPublicKey(
      'ed25519',
      ed25519.getPublicKey(sha256(oauthUtf8Bytes('mem-fallback-a'))),
    );
    const keyB = encodeSpkiPublicKey(
      'ed25519',
      ed25519.getPublicKey(sha256(oauthUtf8Bytes('mem-fallback-b'))),
    );
    const now = Date.now();
    const makeId = (membershipId: string, publicKey: string): PluginOauthPeerIdentity => ({
      version: 1,
      publicKey,
      bootId: 'boot-mem',
      realm: 'global',
      deviceId: 'runner-mem',
      membershipId,
      observedAtMs: now - 1000,
      expiresAtMs: now + 50_000,
    });

    const originalStorageDesc = Object.getOwnPropertyDescriptor(window, 'localStorage');
    Object.defineProperty(window, 'localStorage', {
      configurable: true,
      get() {
        throw new Error('storage blocked');
      },
    });
    try {
      await pinNaraPluginIdentity(makeId('user-1', keyA), 'web-mem', () => undefined);
      await pinNaraPluginIdentity(makeId('user-2', keyA), 'web-mem', () => undefined);

      await expect(
        pinNaraPluginIdentity(makeId('user-1', keyB), 'web-mem', () => undefined),
      ).rejects.toThrow('PLUGIN_AUTHORIZATION_IDENTITY_CHANGED');

      invalidateAccountStores('global:user-1');

      await expect(
        pinNaraPluginIdentity(makeId('user-1', keyB), 'web-mem', () => undefined),
      ).resolves.toBeUndefined();
      await expect(
        pinNaraPluginIdentity(makeId('user-2', keyB), 'web-mem', () => undefined),
      ).rejects.toThrow('PLUGIN_AUTHORIZATION_IDENTITY_CHANGED');

      invalidateAllAccountStores();

      await expect(
        pinNaraPluginIdentity(makeId('user-2', keyB), 'web-mem', () => undefined),
      ).resolves.toBeUndefined();
    } finally {
      clearMemoryPluginOauthPins();
      if (originalStorageDesc) {
        Object.defineProperty(window, 'localStorage', originalStorageDesc);
      } else {
        delete (window as { localStorage?: unknown }).localStorage;
      }
    }
  });
});
