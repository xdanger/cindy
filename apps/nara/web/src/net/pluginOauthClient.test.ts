import crypto from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  INPUT_HANDOFF_ACTION_ID,
  INPUT_HANDOFF_GHOST_ID,
  inputHandoffPresentation,
  pluginOauthTranscript,
  type InputHandoffSnapshot,
  type PluginOauthHello,
  type PluginOauthPeerIdentity,
  type PluginOauthRequest,
} from '@cindy/device-link';
import {
  WebOauthBox,
  encodeEd25519SpkiPublicKey,
  encodeOauthBase64Url,
  openWebPluginOauthSession,
  pinWebPluginIdentity,
  randomOauthBytes,
  runWebPluginAuthorization,
  verifyWebOauthSignature,
  type WebPluginAuthIdentity,
  type WebPluginOauthPinStore,
} from './pluginOauthClient';

function memoryPinStore(): WebPluginOauthPinStore {
  const map = new Map<string, string>();
  return {
    get: (k) => map.get(k) ?? null,
    set: (k, v) => {
      map.set(k, v);
    },
  };
}

function makeNodeHostBox() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('x25519');
  const spki = publicKey.export({ format: 'der', type: 'spki' });
  const encodedPub = Buffer.from(spki).toString('base64url');
  const derive = (peerB64Url: string, id: string, direction: 'offer' | 'callback') => {
    const peerDer = Buffer.from(peerB64Url, 'base64url');
    const peerKey = crypto.createPublicKey({ key: peerDer, format: 'der', type: 'spki' });
    const shared = crypto.diffieHellman({ privateKey, publicKey: peerKey });
    return Buffer.from(
      crypto.hkdfSync(
        'sha256',
        shared,
        Buffer.from(id, 'utf8'),
        Buffer.from(`cindy-plugin-oauth-v1:${direction}`, 'utf8'),
        32,
      ),
    );
  };
  return {
    publicKey: encodedPub,
    seal(peer: string, id: string, direction: 'offer' | 'callback', value: unknown): string {
      const key = derive(peer, id, direction);
      const iv = crypto.randomBytes(12);
      const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
      cipher.setAAD(Buffer.from(`cindy-plugin-oauth-v1:${id}:${direction}`, 'utf8'));
      const body = Buffer.from(JSON.stringify(value), 'utf8');
      const encrypted = Buffer.concat([cipher.update(body), cipher.final()]);
      return Buffer.concat([iv, encrypted, cipher.getAuthTag()]).toString('base64url');
    },
    open(peer: string, id: string, direction: 'offer' | 'callback', box: string): unknown {
      const data = Buffer.from(box, 'base64url');
      const key = derive(peer, id, direction);
      const iv = data.subarray(0, 12);
      const tag = data.subarray(data.length - 16);
      const ciphertext = data.subarray(12, data.length - 16);
      const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
      decipher.setAAD(Buffer.from(`cindy-plugin-oauth-v1:${id}:${direction}`, 'utf8'));
      decipher.setAuthTag(tag);
      const plain = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
      return JSON.parse(plain.toString('utf8'));
    },
  };
}

describe('pluginOauthClient', () => {
  const authIdentity: WebPluginAuthIdentity = {
    deviceId: 'web-client-1',
    region: 'global',
    userId: 'user-42',
  };

  it('interoperates WebOauthBox AES-256-GCM + X25519 + HKDF-SHA256 with node:crypto', () => {
    const webBox = new WebOauthBox();
    const nodeBox = makeNodeHostBox();
    const channelId = 'authenticated-plugin-oauth-v3:session-1';

    const sealedByWeb = webBox.seal(nodeBox.publicKey, channelId, 'callback', {
      nonce: 'abc',
      secret: 'top-secret-value',
    });
    const openedByNode = nodeBox.open(webBox.publicKey, channelId, 'callback', sealedByWeb);
    expect(openedByNode).toEqual({ nonce: 'abc', secret: 'top-secret-value' });

    const sealedByNode = nodeBox.seal(webBox.publicKey, channelId, 'offer', {
      nonce: 'abc',
      ok: true,
      result: { accepted: true },
    });
    const openedByWeb = webBox.open(nodeBox.publicKey, channelId, 'offer', sealedByNode);
    expect(openedByWeb).toEqual({ nonce: 'abc', ok: true, result: { accepted: true } });

    webBox.dispose();
    expect(() => webBox.seal(nodeBox.publicKey, channelId, 'callback', { x: 1 })).toThrow(
      'OAUTH_BRIDGE_INVALID',
    );
  });

  it('verifies node:crypto Ed25519 signatures and enforces TOFU pinning', () => {
    const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
    const pubDer = Buffer.from(publicKey.export({ format: 'der', type: 'spki' }));
    const pubB64Url = pubDer.toString('base64url');
    const rawPub = pubDer.subarray(pubDer.length - 32);
    expect(encodeEd25519SpkiPublicKey(rawPub)).toBe(pubB64Url);

    const transcript = 'cindy-oauth-v3-transcript';
    const sig = crypto.sign(null, Buffer.from(transcript, 'utf8'), privateKey).toString('base64url');
    expect(verifyWebOauthSignature(pubB64Url, sig, transcript)).toBe(true);
    expect(verifyWebOauthSignature(pubB64Url, sig, `${transcript}-tampered`)).toBe(false);

    const pinStore = memoryPinStore();
    const target: PluginOauthPeerIdentity = {
      version: 1,
      deviceId: 'host-1',
      realm: 'global',
      membershipId: 'user-42',
      bootId: 'boot-1',
      publicKey: pubB64Url,
      observedAtMs: Date.now(),
      expiresAtMs: Date.now() + 30_000,
    };
    pinWebPluginIdentity(target, authIdentity.deviceId, () => undefined, pinStore);
    pinWebPluginIdentity(target, authIdentity.deviceId, () => undefined, pinStore);

    const rotated = crypto.generateKeyPairSync('ed25519');
    const rotatedPub = Buffer.from(
      rotated.publicKey.export({ format: 'der', type: 'spki' }),
    ).toString('base64url');
    expect(() =>
      pinWebPluginIdentity(
        { ...target, publicKey: rotatedPub },
        authIdentity.deviceId,
        () => undefined,
        pinStore,
      ),
    ).toThrow('PLUGIN_AUTHORIZATION_IDENTITY_CHANGED');
  });

  it('authenticates an E2EE v3 session and rejects mismatched identity or bad signature', async () => {
    const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
    const pubB64Url = Buffer.from(publicKey.export({ format: 'der', type: 'spki' })).toString(
      'base64url',
    );
    const hostBox = makeNodeHostBox();
    const sessionId = encodeOauthBase64Url(randomOauthBytes(32));
    const pinStore = memoryPinStore();
    let now = 1_700_000_000_000;
    let corruptSig = false;

    const invoke = async (raw: unknown): Promise<unknown> => {
      const msg = raw as Record<string, unknown>;
      const target: PluginOauthPeerIdentity = {
        version: 1,
        deviceId: 'host-1',
        realm: 'global',
        membershipId: 'user-42',
        bootId: 'boot-1',
        publicKey: pubB64Url,
        observedAtMs: now,
        expiresAtMs: now + 30_000,
      };
      if (msg.op === 'identity') return target;
      if (msg.op === 'hello') {
        const hello = msg as unknown as PluginOauthHello;
        const body = {
          version: 3 as const,
          id: sessionId,
          bootId: 'boot-1',
          ghostId: 'github',
          publicKey: hostBox.publicKey,
          expiresAtMs: now + 60_000,
        };
        const transcript = pluginOauthTranscript(hello, body, target, authIdentity.deviceId);
        const signature = crypto
          .sign(null, Buffer.from(corruptSig ? `${transcript}!` : transcript, 'utf8'), privateKey)
          .toString('base64url');
        return { ...body, signature };
      }
      if (msg.op === 'exchange') {
        const channelId = `authenticated-plugin-oauth-v3:${sessionId}`;
        const opened = hostBox.open(
          lastClientKey,
          channelId,
          'callback',
          String(msg.box),
        ) as { nonce: string; request: PluginOauthRequest };
        const box = hostBox.seal(lastClientKey, channelId, 'offer', {
          nonce: opened.nonce,
          ok: true,
          result: { echoed: opened.request.op },
        });
        return { box };
      }
      throw new Error('unexpected');
    };

    let lastClientKey = '';
    const wrappedInvoke = async (raw: unknown) => {
      const msg = raw as Record<string, unknown>;
      if (msg.op === 'hello') lastClientKey = String(msg.publicKey);
      return invoke(raw);
    };

    const action = { requestId: 'req-1', actionId: 'oauth_connect:github', expectedRevision: 1 };
    const session = await openWebPluginOauthSession({
      deviceId: 'host-1',
      authIdentity,
      ghostId: 'github',
      action,
      invoke: wrappedInvoke,
      assertCurrent: () => undefined,
      pinStore,
      now: () => now,
    });
    expect(await session.request({ op: 'capabilities' })).toEqual({ echoed: 'capabilities' });
    session.dispose();

    corruptSig = true;
    await expect(
      openWebPluginOauthSession({
        deviceId: 'host-1',
        authIdentity,
        ghostId: 'github',
        action,
        invoke: wrappedInvoke,
        assertCurrent: () => undefined,
        pinStore,
        now: () => now,
      }),
    ).rejects.toThrow('OAUTH_BRIDGE_UNAVAILABLE');
  });

  it('runs secret, connection, oauth (device + loopback fallback), and input-handoff flows with cancellation cleanup', async () => {
    const createMockHost = (
      mode: 'secret' | 'connection' | 'device' | 'loopback' | 'input-form' | 'input-stale',
    ) => {
      const hostBox = makeNodeHostBox();
      const txId = encodeOauthBase64Url(randomOauthBytes(32));
      const state = encodeOauthBase64Url(randomOauthBytes(32));
      let clientPub = '';
      let accepted = false;
      let cancelled = false;
      let deliveredPayload: unknown = null;

      const snap: InputHandoffSnapshot = {
        kind: 'input_handoff',
        requestId: 'req-h1',
        revision: 1,
        phase: 'ready',
        purpose: 'Sign in',
        source: { app: 'Chrome', origin: 'https://example.com' },
        controls: [{ id: 'email', kind: 'text', label: 'Email', contentType: 'email' }],
        remoteInput: true,
      };

      const invoke = async (request: PluginOauthRequest): Promise<unknown> => {
        if (request.op === 'capabilities') {
          return {
            version: 1,
            encrypted: true,
            callback: 'desktop-loopback',
            deviceAuthorization: true,
            deviceUserCode: true,
            authorizationV1: true,
            secretSubmission: true,
            connectionSubmission: true,
            inputHandoff: true,
          };
        }
        if (request.op === 'start') {
          clientPub = request.publicKey;
          return { id: txId, publicKey: hostBox.publicKey };
        }
        if (request.op === 'status') {
          if (accepted) return { phase: 'succeeded' };
          let offer: unknown;
          if (mode === 'secret') {
            offer = {
              kind: 'secret-entry',
              state,
              presentation: {
                ghostName: 'GitHub',
                title: 'API Key',
                description: 'Paste token',
                intro: '',
                fieldLabel: 'Token',
                fieldDescription: '',
                maxLength: 256,
              },
            };
          } else if (mode === 'connection') {
            offer = {
              kind: 'connection-entry',
              state,
              presentation: {
                ghostName: 'GitHub',
                title: 'Enterprise',
                description: 'Connect host',
                intro: '',
                connectionKey: 'ghe',
              },
            };
          } else if (mode === 'device') {
            offer = {
              kind: 'authorization',
              state,
              request: {
                kind: 'device',
                url: 'https://github.com/login/device',
                userCode: 'ABCD-1234',
                expiresAt: Date.now() + 60_000,
              },
            };
          } else if (mode === 'loopback') {
            const cb = 'http://127.0.0.1:43210/callback';
            const challenge = encodeOauthBase64Url(randomOauthBytes(32));
            const authUrl = `https://accounts.example.com/authorize?state=${encodeURIComponent(state)}&redirect_uri=${encodeURIComponent(cb)}&response_type=code&client_id=cindy&code_challenge=${challenge}&code_challenge_method=S256`;
            offer = {
              kind: 'authorization',
              state,
              request: { kind: 'loopback', url: authUrl, callbackUrl: cb, state },
            };
          } else {
            offer = {
              kind: 'input-entry',
              state,
              presentation: inputHandoffPresentation(
                mode === 'input-stale' ? { ...snap, purpose: 'Different step' } : snap,
              ),
            };
          }
          return {
            phase: 'authorizing',
            offer: hostBox.seal(clientPub, txId, 'offer', offer),
          };
        }
        if (request.op === 'callback') {
          deliveredPayload = hostBox.open(clientPub, txId, 'callback', request.box);
          accepted = true;
          return { accepted: true };
        }
        if (request.op === 'cancel') {
          cancelled = true;
          return { cancelled: true };
        }
        throw new Error('unexpected');
      };

      return {
        snap,
        invoke,
        getDelivered: () => deliveredPayload,
        wasCancelled: () => cancelled,
      };
    };

    const secretHost = createMockHost('secret');
    let clearedSecret = false;
    await runWebPluginAuthorization({
      invoke: secretHost.invoke,
      action: { requestId: 'req-p1', actionId: 'inline_form:key', expectedRevision: 1 },
      kind: 'secret',
      secretPresentation: {
        ghostName: 'GitHub',
        title: 'API Key',
        description: 'Paste token',
        intro: '',
        fieldLabel: 'Token',
        fieldDescription: '',
        maxLength: 256,
      },
      inputSecret: 'ghp_secret_token',
      clearInput: () => {
        clearedSecret = true;
      },
      assertCurrent: () => undefined,
      pause: async () => undefined,
    });
    expect(clearedSecret).toBe(true);
    expect(secretHost.getDelivered()).toMatchObject({
      kind: 'secret-value',
      value: 'ghp_secret_token',
    });

    const connHost = createMockHost('connection');
    await runWebPluginAuthorization({
      invoke: connHost.invoke,
      action: { requestId: 'req-p1', actionId: 'manage_connection:connection:ghe', expectedRevision: 1 },
      kind: 'connection',
      connectionPresentation: {
        ghostName: 'GitHub',
        title: 'Enterprise',
        description: 'Connect host',
        intro: '',
        connectionKey: 'ghe',
      },
      inputConnection: { host: 'https://Git.Example.com', token: 'tok-999' },
      clearInput: () => undefined,
      assertCurrent: () => undefined,
      pause: async () => undefined,
    });
    expect(connHost.getDelivered()).toMatchObject({
      kind: 'connection-value',
      value: { host: 'git.example.com', token: 'tok-999' },
    });

    const deviceHost = createMockHost('device');
    let seenCode = '';
    await runWebPluginAuthorization({
      invoke: deviceHost.invoke,
      action: { requestId: 'req-p1', actionId: 'oauth_connect:github', expectedRevision: 1 },
      kind: 'oauth',
      onAuthorizationOffer: async (offer) => {
        seenCode = offer.userCode ?? '';
      },
      clearInput: () => undefined,
      assertCurrent: () => undefined,
      pause: async () => undefined,
    });
    expect(seenCode).toBe('ABCD-1234');
    expect(deviceHost.getDelivered()).toMatchObject({ kind: 'device-opened' });

    const loopbackHost = createMockHost('loopback');
    await expect(
      runWebPluginAuthorization({
        invoke: loopbackHost.invoke,
        action: { requestId: 'req-p1', actionId: 'oauth_connect:google', expectedRevision: 1 },
        kind: 'oauth',
        onAuthorizationOffer: async () => undefined,
        clearInput: () => undefined,
        assertCurrent: () => undefined,
        pause: async () => undefined,
      }),
    ).rejects.toThrow('PLUGIN_OAUTH_COMPUTER_CALLBACK');
    expect(loopbackHost.wasCancelled()).toBe(true);

    const inputHost = createMockHost('input-form');
    await runWebPluginAuthorization({
      invoke: inputHost.invoke,
      action: {
        requestId: inputHost.snap.requestId,
        actionId: INPUT_HANDOFF_ACTION_ID,
        expectedRevision: inputHost.snap.revision,
      },
      kind: 'input',
      inputPresentation: inputHandoffPresentation(inputHost.snap),
      inputSubmission: {
        expectedRevision: 1,
        values: { email: 'alex@example.com' },
        action: { kind: 'submit' },
      },
      clearInput: () => undefined,
      assertCurrent: () => undefined,
      pause: async () => undefined,
    });
    expect(inputHost.getDelivered()).toMatchObject({
      kind: 'input-value',
      submission: {
        expectedRevision: 1,
        values: { email: 'alex@example.com' },
        action: { kind: 'submit' },
      },
    });

    const staleHost = createMockHost('input-stale');
    await expect(
      runWebPluginAuthorization({
        invoke: staleHost.invoke,
        action: {
          requestId: staleHost.snap.requestId,
          actionId: INPUT_HANDOFF_ACTION_ID,
          expectedRevision: staleHost.snap.revision,
        },
        kind: 'input',
        inputPresentation: inputHandoffPresentation(staleHost.snap),
        inputSubmission: {
          expectedRevision: 1,
          values: { email: 'alex@example.com' },
          action: { kind: 'submit' },
        },
        clearInput: () => undefined,
        assertCurrent: () => undefined,
        pause: async () => undefined,
      }),
    ).rejects.toThrow('INPUT_HANDOFF_STALE');
    expect(staleHost.wasCancelled()).toBe(true);
    expect(INPUT_HANDOFF_GHOST_ID).toBe('cindy-input-handoff');
  });

  it('cancels a remote transaction when invalidated while start is in flight', async () => {
    const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
    const pubB64Url = Buffer.from(publicKey.export({ format: 'der', type: 'spki' })).toString(
      'base64url',
    );
    const sessionHostBox = makeNodeHostBox();
    const txHostBox = makeNodeHostBox();
    const sessionId = encodeOauthBase64Url(randomOauthBytes(32));
    const txId = encodeOauthBase64Url(randomOauthBytes(32));
    const pinStore = memoryPinStore();
    const now = 1_700_000_000_000;
    let lastClientKey = '';
    let current = true;
    const seenOps: Array<{ op: string; id?: string }> = [];

    const assertCurrent = () => {
      if (!current) throw new Error('OAUTH_BRIDGE_UNAVAILABLE');
    };

    const invoke = async (raw: unknown, cleanup = false): Promise<unknown> => {
      if (!cleanup) assertCurrent();
      const msg = raw as Record<string, unknown>;
      const target: PluginOauthPeerIdentity = {
        version: 1,
        deviceId: 'host-2',
        realm: 'global',
        membershipId: 'user-42',
        bootId: 'boot-2',
        publicKey: pubB64Url,
        observedAtMs: now,
        expiresAtMs: now + 30_000,
      };
      if (msg.op === 'identity') return target;
      if (msg.op === 'hello') {
        lastClientKey = String(msg.publicKey);
        const hello = msg as unknown as PluginOauthHello;
        const body = {
          version: 3 as const,
          id: sessionId,
          bootId: 'boot-2',
          ghostId: 'github',
          publicKey: sessionHostBox.publicKey,
          expiresAtMs: now + 60_000,
        };
        const transcript = pluginOauthTranscript(hello, body, target, authIdentity.deviceId);
        const signature = crypto
          .sign(null, Buffer.from(transcript, 'utf8'), privateKey)
          .toString('base64url');
        return { ...body, signature };
      }
      if (msg.op === 'exchange') {
        const channelId = `authenticated-plugin-oauth-v3:${sessionId}`;
        const opened = sessionHostBox.open(
          lastClientKey,
          channelId,
          'callback',
          String(msg.box),
        ) as { nonce: string; request: PluginOauthRequest };
        seenOps.push({
          op: opened.request.op,
          ...('id' in opened.request ? { id: opened.request.id } : {}),
        });
        let result: unknown;
        if (opened.request.op === 'capabilities') {
          result = {
            version: 1,
            encrypted: true,
            callback: 'desktop-loopback',
            deviceAuthorization: true,
            deviceUserCode: true,
            authorizationV1: true,
          };
        } else if (opened.request.op === 'start') {
          current = false;
          result = { id: txId, publicKey: txHostBox.publicKey };
        } else if (opened.request.op === 'cancel') {
          result = { cancelled: true };
        } else {
          throw new Error('unexpected');
        }
        return {
          box: sessionHostBox.seal(lastClientKey, channelId, 'offer', {
            nonce: opened.nonce,
            ok: true,
            result,
          }),
        };
      }
      throw new Error('unexpected');
    };

    const action = { requestId: 'req-inflight', actionId: 'oauth_connect:github', expectedRevision: 1 };
    const session = await openWebPluginOauthSession({
      deviceId: 'host-2',
      authIdentity,
      ghostId: 'github',
      action,
      invoke,
      assertCurrent,
      pinStore,
      now: () => now,
    });
    try {
      await expect(
        runWebPluginAuthorization({
          invoke: session.request,
          action,
          kind: 'oauth',
          onAuthorizationOffer: async () => undefined,
          clearInput: () => undefined,
          assertCurrent,
          pause: async () => undefined,
          now: () => now,
        }),
      ).rejects.toThrow('OAUTH_BRIDGE_UNAVAILABLE');
    } finally {
      session.dispose();
    }

    expect(seenOps).toEqual([
      { op: 'capabilities' },
      { op: 'start' },
      { op: 'cancel', id: txId },
    ]);
  });

  it('expires an unanswered inputPicture prompt when the authorization session deadline elapses', async () => {
    const hostBox = makeNodeHostBox();
    const txId = encodeOauthBase64Url(randomOauthBytes(32));
    const state = encodeOauthBase64Url(randomOauthBytes(32));
    let clientPub = '';
    let cancelled = false;
    let clock = 1_700_000_000_000;
    const snap: InputHandoffSnapshot = {
      kind: 'input_handoff',
      requestId: 'req-pic-exp',
      revision: 1,
      phase: 'ready',
      purpose: 'Tap button',
      source: { app: 'Chrome', origin: 'https://example.com' },
      controls: [],
      remoteInput: true,
      picture: true,
    };

    const invoke = async (request: PluginOauthRequest): Promise<unknown> => {
      if (request.op === 'capabilities') {
        return {
          version: 1,
          encrypted: true,
          callback: 'desktop-loopback',
          inputHandoff: true,
        };
      }
      if (request.op === 'start') {
        clientPub = request.publicKey;
        return { id: txId, publicKey: hostBox.publicKey };
      }
      if (request.op === 'status') {
        clock += 299_940;
        const offer = {
          kind: 'input-entry',
          state,
          presentation: inputHandoffPresentation(snap),
          picture: { mime: 'image/jpeg', width: 200, height: 100, data: 'AAAA' },
        };
        return {
          phase: 'authorizing',
          offer: hostBox.seal(clientPub, txId, 'offer', offer),
        };
      }
      if (request.op === 'cancel') {
        cancelled = true;
        return { cancelled: true };
      }
      throw new Error('unexpected');
    };

    await expect(
      runWebPluginAuthorization({
        invoke,
        action: {
          requestId: snap.requestId,
          actionId: INPUT_HANDOFF_ACTION_ID,
          expectedRevision: snap.revision,
        },
        kind: 'input',
        inputPresentation: inputHandoffPresentation(snap),
        inputPicture: () => new Promise(() => undefined),
        clearInput: () => undefined,
        assertCurrent: () => undefined,
        pause: async () => undefined,
        now: () => clock,
      }),
    ).rejects.toThrow('OAUTH_EXPIRED');
    expect(cancelled).toBe(true);
  });
});
