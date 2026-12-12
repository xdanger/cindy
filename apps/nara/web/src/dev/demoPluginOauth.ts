import { ed25519 } from '@noble/curves/ed25519';
import { sha256 } from '@noble/hashes/sha256';
import {
  INPUT_HANDOFF_ACTION_ID,
  INPUT_HANDOFF_GHOST_ID,
  PLUGIN_OAUTH_TTL_MS,
  inputHandoffPresentation,
  parsePluginConnectionPresentation,
  parsePluginSecretPresentation,
  pluginOauthTranscript,
  type InputHandoffPicture,
  type InputHandoffSnapshot,
  type PluginOauthHello,
  type PluginOauthPeerIdentity,
  type PluginOauthRequest,
} from '@cindy/device-link';
import {
  WebOauthBox,
  encodeEd25519SpkiPublicKey,
  encodeOauthBase64Url,
  randomOauthBytes,
} from '../net/pluginOauthClient';
import type { InteractionRequest } from '../types';
import type { DemoThreadRecord } from './demoSeed';

const DEMO_PICTURE_JPEG_BASE64 =
  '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m86w1Wt7P2Ub2v8AoeIUV7f/AMKD8Yf8/mn/APfyX/41R/woPxh/z+af/wB/Jf8A41Xm/Vqv8p81/ZuK/wCfbPEKK9v/AOFB+MP+fzT/APv5L/8AGqP+FB+MP+fzT/8Av5L/APGqPq1X+UP7NxX/AD7Z4hRXt/8AwoPxh/z+af8A9/Jf/jVH/Cg/GH/P5p//AH8l/wDjVH1ar/KH9m4r/n2zxCivb/8AhQfjD/n80/8A7+S//GqP+FB+MP8An80//v5L/wDGqPq1X+UP7NxX/PtniFFe3/8ACg/GH/P5p/8A38l/+NUf8KD8Yf8AP5p//fyX/wCNUfVqv8of2biv+fbPEKK9v/4UH4w/5/NP/wC/kv8A8ao/4UH4w/5/NP8A+/kv/wAao+rVf5Q/s3Ff8+2eIUV7f/woPxh/z+af/wB/Jf8A41R/woPxh/z+af8A9/Jf/jVH1ar/ACh/ZuK/59s+lPBn/In6F/2D7X/0UtdLWR4fsJtK0HTdLuCrS2drDA5QkqWjQKSCQDjI4yBWvX0UVaKR+i0k1CKfYKKKKo0CiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKAP/9H7oooorQkKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKAP//S+6KKKK0JCiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigD//2Q==';

const utf8Encoder = new TextEncoder();

interface DemoOauthSession {
  id: string;
  deviceId: string;
  clientKey: string;
  hostBox: WebOauthBox;
  expiresAtMs: number;
}

interface DemoOauthTx {
  id: string;
  deviceId: string;
  requestId: string;
  actionId: string;
  expectedRevision: number;
  kind: 'oauth' | 'secret' | 'connection' | 'input';
  clientKey: string;
  hostBox: WebOauthBox;
  state: string;
  phase: 'authorizing' | 'exchanging' | 'succeeded';
  pollsAfterCallback: number;
}

function asObj(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

export function createDemoPluginOauthHost(deps: {
  records: Map<string, DemoThreadRecord>;
  peerDeviceId: string;
  userId: string;
  region: () => 'cn' | 'global';
  pushRemote: (deviceId: string, channel: string, payload: unknown) => void;
  keySeed?: string;
  oauthOfferTtlMs?: number;
  oauthMode?: 'device' | 'loopback';
}) {
  const signingKeys = new Map<string, { priv: Uint8Array; pubSpki: string; bootId: string }>();
  const sessions = new Map<string, DemoOauthSession>();
  const txs = new Map<string, DemoOauthTx>();

  const keyFor = (deviceId: string) => {
    let entry = signingKeys.get(deviceId);
    if (!entry) {
      const seedLabel = `nara-demo-plugin-oauth-v1:${deps.keySeed ?? 'default'}:${deviceId}`;
      const priv = sha256(utf8Encoder.encode(seedLabel));
      const pub = ed25519.getPublicKey(priv);
      entry = {
        priv,
        pubSpki: encodeEd25519SpkiPublicKey(pub),
        bootId: `demo-boot-${deviceId}`,
      };
      signingKeys.set(deviceId, entry);
    }
    return entry;
  };

  const identityFor = (deviceId: string): PluginOauthPeerIdentity => {
    const key = keyFor(deviceId);
    const now = Date.now();
    return {
      version: 1,
      deviceId,
      realm: deps.region(),
      membershipId: deps.userId,
      bootId: key.bootId,
      publicKey: key.pubSpki,
      observedAtMs: now,
      expiresAtMs: now + 60_000,
    };
  };

  const findInteraction = (
    deviceId: string,
    requestId: string,
  ): { rec: DemoThreadRecord; index: number; req: InteractionRequest } | null => {
    for (const rec of deps.records.values()) {
      if (rec.thread.executorId !== deviceId) continue;
      const index = rec.pendingInteractions.findIndex(
        (entry) => (entry.request?.requestId ?? entry.requestId) === requestId,
      );
      if (index >= 0) {
        const entry = rec.pendingInteractions[index]!;
        const req = (entry.request ?? entry) as InteractionRequest;
        return { rec, index, req };
      }
    }
    return null;
  };

  const updateInteraction = (
    rec: DemoThreadRecord,
    index: number,
    nextReq: InteractionRequest,
  ) => {
    rec.pendingInteractions[index] = { request: nextReq };
    rec.thread.updatedAt = Date.now();
    deps.pushRemote(rec.thread.executorId, 'maker:interaction-request', {
      sessionId: rec.thread.sessionId,
      request: nextReq,
    });
  };

  const buildOffer = (tx: DemoOauthTx): unknown => {
    const found = findInteraction(tx.deviceId, tx.requestId);
    if (!found) throw new Error('OAUTH_BRIDGE_UNAVAILABLE');
    const { req } = found;
    if (tx.kind === 'input') {
      const snap = req as unknown as InputHandoffSnapshot;
      const picture: InputHandoffPicture | undefined = snap.picture
        ? {
            mime: 'image/jpeg',
            data: DEMO_PICTURE_JPEG_BASE64,
            width: 320,
            height: 180,
            ...(snap.qr === 'scan'
              ? { qr: { text: 'https://github.com/login/device?code=WDJB-MJHT' } }
              : {}),
          }
        : undefined;
      return {
        kind: 'input-entry',
        state: tx.state,
        presentation: inputHandoffPresentation(snap),
        ...(picture ? { picture } : {}),
      };
    }
    if (tx.kind === 'secret') {
      const step = (req.steps ?? []).map(asObj).find((s) => asObj(s.action).id === tx.actionId);
      const form = asObj(asObj(step?.action).form);
      const field = Array.isArray(form.fields) ? asObj(form.fields[0]) : {};
      return {
        kind: 'secret-entry',
        state: tx.state,
        presentation: parsePluginSecretPresentation({
          ghostName: req.ghost?.name,
          title: step?.title,
          description: step?.description,
          intro: req.intro ?? '',
          fieldLabel: field.label,
          fieldDescription: field.description ?? '',
          maxLength: field.maxLength,
        }),
      };
    }
    if (tx.kind === 'connection') {
      const step = (req.steps ?? []).map(asObj).find((s) => asObj(s.action).id === tx.actionId);
      return {
        kind: 'connection-entry',
        state: tx.state,
        presentation: parsePluginConnectionPresentation({
          ghostName: req.ghost?.name,
          title: step?.title,
          description: step?.description,
          intro: req.intro ?? '',
          connectionKey: tx.actionId.slice('manage_connection:connection:'.length),
        }),
      };
    }
    if (deps.oauthMode === 'loopback') {
      const cb = 'http://127.0.0.1:43210/callback';
      const challenge = encodeOauthBase64Url(randomOauthBytes(32));
      const authUrl = `https://accounts.example.com/authorize?state=${encodeURIComponent(tx.state)}&redirect_uri=${encodeURIComponent(cb)}&response_type=code&client_id=cindy&code_challenge=${challenge}&code_challenge_method=S256`;
      return {
        kind: 'authorization',
        state: tx.state,
        request: {
          kind: 'loopback',
          url: authUrl,
          callbackUrl: cb,
          state: tx.state,
        },
      };
    }
    return {
      kind: 'authorization',
      state: tx.state,
      request: {
        kind: 'device',
        url: 'https://github.com/login/device',
        userCode: 'NARA-8421',
        expiresAt: Date.now() + (deps.oauthOfferTtlMs ?? 300_000),
      },
    };
  };

  const applyCallback = (tx: DemoOauthTx) => {
    const found = findInteraction(tx.deviceId, tx.requestId);
    if (!found) return;
    const { rec, index, req } = found;
    if (tx.kind === 'input') {
      const nextRevision = (req.revision ?? 0) + 1;
      const nextReq: InteractionRequest = req.picture
        ? { ...req, revision: nextRevision }
        : {
            ...req,
            revision: nextRevision,
            phase: 'finishing',
            finishingUntil: Date.now() + 8_000,
          };
      updateInteraction(rec, index, nextReq);
      tx.phase = 'succeeded';
      return;
    }
    if (req.kind === 'plugin_setup' && Array.isArray(req.steps)) {
      const nextSteps = req.steps.map((rawStep) => {
        const step = asObj(rawStep);
        return asObj(step.action).id === tx.actionId
          ? {
              ...step,
              phase: tx.kind === 'oauth' ? ('waiting_external' as const) : ('satisfied' as const),
            }
          : rawStep;
      });
      const nextRevision = (req.revision ?? 0) + 1;
      updateInteraction(rec, index, {
        ...req,
        revision: nextRevision,
        steps: nextSteps,
      });
      tx.phase = tx.kind === 'oauth' ? 'exchanging' : 'succeeded';
    }
  };

  const completeOauthStep = (tx: DemoOauthTx) => {
    const found = findInteraction(tx.deviceId, tx.requestId);
    if (!found) return;
    const { rec, index, req } = found;
    if (req.kind !== 'plugin_setup' || !Array.isArray(req.steps)) return;
    const nextSteps = req.steps.map((rawStep) => {
      const step = asObj(rawStep);
      return asObj(step.action).id === tx.actionId
        ? { ...step, phase: 'satisfied' as const }
        : rawStep;
    });
    updateInteraction(rec, index, {
      ...req,
      revision: (req.revision ?? 0) + 1,
      steps: nextSteps,
    });
  };

  const handleInnerRequest = (deviceId: string, request: PluginOauthRequest): unknown => {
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
      const found = findInteraction(deviceId, request.requestId);
      if (!found || (found.req.revision ?? -1) !== request.expectedRevision) {
        throw new Error('OAUTH_BRIDGE_UNAVAILABLE');
      }
      const hostBox = new WebOauthBox();
      const txId = encodeOauthBase64Url(randomOauthBytes(32));
      const kind: DemoOauthTx['kind'] =
        request.inputHandoff === true
          ? 'input'
          : request.secretSubmission === true
            ? 'secret'
            : request.connectionSubmission === true
              ? 'connection'
              : 'oauth';
      txs.set(txId, {
        id: txId,
        deviceId,
        requestId: request.requestId,
        actionId: request.actionId,
        expectedRevision: request.expectedRevision,
        kind,
        clientKey: request.publicKey,
        hostBox,
        state: encodeOauthBase64Url(randomOauthBytes(32)),
        phase: 'authorizing',
        pollsAfterCallback: 0,
      });
      return { id: txId, publicKey: hostBox.publicKey };
    }
    if (request.op === 'status') {
      const tx = txs.get(request.id);
      if (!tx || tx.deviceId !== deviceId) throw new Error('OAUTH_BRIDGE_UNAVAILABLE');
      if (tx.phase === 'succeeded') {
        txs.delete(tx.id);
        tx.hostBox.dispose();
        return { phase: 'succeeded' };
      }
      if (tx.phase === 'exchanging') {
        tx.pollsAfterCallback += 1;
        if (tx.pollsAfterCallback >= 2) {
          completeOauthStep(tx);
          tx.phase = 'succeeded';
          txs.delete(tx.id);
          tx.hostBox.dispose();
          return { phase: 'succeeded' };
        }
        return { phase: 'exchanging' };
      }
      const offer = tx.hostBox.seal(tx.clientKey, tx.id, 'offer', buildOffer(tx));
      return { phase: 'authorizing', offer };
    }
    if (request.op === 'callback') {
      const tx = txs.get(request.id);
      if (!tx || tx.deviceId !== deviceId) throw new Error('OAUTH_BRIDGE_UNAVAILABLE');
      const opened = asObj(tx.hostBox.open(tx.clientKey, tx.id, 'callback', request.box));
      if (opened.state !== tx.state) throw new Error('OAUTH_BRIDGE_UNAVAILABLE');
      applyCallback(tx);
      return { accepted: true };
    }
    if (request.op === 'cancel') {
      const tx = txs.get(request.id);
      if (tx && tx.deviceId === deviceId) {
        txs.delete(tx.id);
        tx.hostBox.dispose();
      }
      return { cancelled: true };
    }
    throw new Error('OAUTH_BRIDGE_UNAVAILABLE');
  };

  return {
    handle(deviceId: string, raw: unknown): unknown {
      const msg = asObj(raw);
      if (msg.op === 'identity') {
        return identityFor(deviceId);
      }
      if (msg.op === 'hello') {
        const hello = msg as unknown as PluginOauthHello;
        const found = findInteraction(deviceId, hello.action.requestId);
        if (!found) throw new Error('OAUTH_BRIDGE_UNAVAILABLE');
        const ghostId =
          found.req.kind === 'input_handoff' && hello.action.actionId === INPUT_HANDOFF_ACTION_ID
            ? INPUT_HANDOFF_GHOST_ID
            : (found.req.ghost?.id ?? '');
        const key = keyFor(deviceId);
        const target = identityFor(deviceId);
        const hostBox = new WebOauthBox();
        const id = encodeOauthBase64Url(randomOauthBytes(32));
        const expiresAtMs = Date.now() + PLUGIN_OAUTH_TTL_MS;
        const replyBody = {
          version: 3 as const,
          id,
          bootId: target.bootId,
          ghostId,
          publicKey: hostBox.publicKey,
          expiresAtMs,
        };
        const transcript = pluginOauthTranscript(hello, replyBody, target, deps.peerDeviceId);
        const signature = encodeOauthBase64Url(
          ed25519.sign(utf8Encoder.encode(transcript), key.priv),
        );
        sessions.set(id, {
          id,
          deviceId,
          clientKey: hello.publicKey,
          hostBox,
          expiresAtMs,
        });
        return { ...replyBody, signature };
      }
      if (msg.op === 'exchange') {
        const session = sessions.get(String(msg.id ?? ''));
        if (!session || session.deviceId !== deviceId || Date.now() >= session.expiresAtMs) {
          throw new Error('OAUTH_BRIDGE_UNAVAILABLE');
        }
        const channelId = `authenticated-plugin-oauth-v3:${session.id}`;
        const opened = asObj(
          session.hostBox.open(session.clientKey, channelId, 'callback', String(msg.box ?? '')),
        );
        const nonce = String(opened.nonce ?? '');
        const request = opened.request as PluginOauthRequest;
        const result = handleInnerRequest(deviceId, request);
        const box = session.hostBox.seal(session.clientKey, channelId, 'offer', {
          nonce,
          ok: true,
          result,
        });
        return { box };
      }
      throw new Error('OAUTH_BRIDGE_UNAVAILABLE');
    },
    dispose() {
      for (const s of sessions.values()) s.hostBox.dispose();
      sessions.clear();
      for (const tx of txs.values()) tx.hostBox.dispose();
      txs.clear();
    },
  };
}
