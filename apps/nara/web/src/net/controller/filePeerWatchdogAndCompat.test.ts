import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DL_MEDIA_FETCH_CHANNEL,
  FILE_PEER_WRITE_BATCH_BYTES,
  sharedTaskHostPeer,
} from '@cindy/device-link';
import { KeyedSerialQueue } from '../../asyncPrimitives';
import {
  buildRemoteThumbCacheKey,
  buildRemoteVideoCacheKey,
  remoteMediaCache,
  sentMediaPreviewCache,
} from '../browserMedia';
import { fetchMediaViaFilePeer } from './filePeerTransfer';
import { fetchControllerRemoteMedia } from './mediaTransfer';
import { fetchRemoteMedia as fetchRuntimeRemoteMedia } from '../runtime/media';
import {
  REMOTE_MEDIA_FETCH_RPC_TIMEOUT_MS,
  REMOTE_MEDIA_FETCH_TRANSFER_TIMEOUT_MS,
  REMOTE_MEDIA_VIDEO_COMPAT_RPC_TIMEOUT_MS,
} from '../runtime/constants';
import type { BrowserRuntimeContext } from '../runtime/context';
import type { ControllerContext } from './types';

function makeBase64Bytes(byteLength: number): string {
  const bytes = new Uint8Array(byteLength);
  bytes.fill(0x41);
  return Buffer.from(bytes).toString('base64');
}

function makeMockControllerContext(opts: {
  sessionInvoke: (
    deviceId: string,
    payload: { channel: string; args: unknown[] },
    timeoutMs?: number,
    options?: { preSend?: () => void },
  ) => Promise<{ ok: boolean; result?: unknown; error?: { code?: string; message?: string } }>;
  controllerInvoke?: (deviceId: string, channel: string, args?: unknown[]) => Promise<unknown>;
  officialFetch?: () => Promise<unknown>;
  explicitlyClosed?: () => boolean;
  path?: 'direct' | 'relay';
}): ControllerContext {
  const sessionLinks = {
    ownsOutbound: () => true,
    available: () => true,
    sessionStreamId: () => 'stream-1',
    invoke: opts.sessionInvoke,
  };
  return {
    startGeneration: 1,
    filePeerQueues: new KeyedSerialQueue<string>(),
    peerLinkEpochs: new Map([['dev-1', 1]]),
    filePeerCaps: new Map([['dev-1', { epoch: 1, supported: true, streamTransport: true }]]),
    filePeerCapsInFlight: new Map(),
    mediaFetchRpcInFlight: new Map(),
    carrierWrappedClients: new WeakSet(),
    carrierPreSendByPayload: new WeakMap(),
    client: null,
    routedClient: {},
    sessionLinks,
    agentNetSocket: {
      pathTo: () => opts.path ?? 'relay',
      supports: () => true,
    },
    agentNetApi: null,
    agentNetIdentity: null,
    agentNetRefused: false,
    primaryEncrypted: true,
    auth: {
      getUserId: () => 'user-1',
      getRegion: () => 'cn',
    },
    isKnownAgentNetPeer: () => false,
    isPeerAgentNetFallbackAuthenticated: () => false,
    isPeerOutboundExplicitlyClosed: () => opts.explicitlyClosed?.() ?? false,
    invoke: opts.controllerInvoke ?? (async () => ({})),
    officialFetch: opts.officialFetch ?? (async () => ({ getUrl: 'https://cdn.example/video.mp4' })),
  } as unknown as ControllerContext;
}

describe('filePeerTransfer watchdog and videoCompat routing', () => {
  const origCreateObjectURL = URL.createObjectURL;
  const origRevokeObjectURL = URL.revokeObjectURL;

  beforeEach(() => {
    sentMediaPreviewCache.clear();
    URL.createObjectURL = vi.fn(() => 'blob:mock-media');
    URL.revokeObjectURL = vi.fn();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    sentMediaPreviewCache.clear();
    URL.createObjectURL = origCreateObjectURL;
    URL.revokeObjectURL = origRevokeObjectURL;
  });

  it('aborts slow < 32 KiB/s file-peer transfer, closes peer once, and falls back to OSS', async () => {
    vi.useFakeTimers();
    const closeCalls: string[] = [];
    const mediaFetchCalls: Record<string, unknown>[] = [];
    let readCount = 0;

    const ctx = makeMockControllerContext({
      sessionInvoke: async (_deviceId, payload) => {
        const req = payload.args[0] as Record<string, unknown>;
        if (req.action === 'stream-open') {
          return { ok: true, result: { connection: 'conn-slow' } };
        }
        if (req.action === 'open') {
          return {
            ok: true,
            result: {
              ticket: 'ticket-slow',
              size: FILE_PEER_WRITE_BATCH_BYTES * 4,
              mimeType: 'video/mp4',
            },
          };
        }
        if (req.action === 'close') {
          closeCalls.push(String(req.connection));
          return { ok: true, result: null };
        }
        if (req.action === 'stream-read') {
          readCount += 1;
          if (readCount === 1) {
            return new Promise((resolve) => {
              setTimeout(
                () => resolve({ ok: true, result: makeBase64Bytes(FILE_PEER_WRITE_BATCH_BYTES) }),
                10_000,
              );
            });
          }
          return new Promise(() => undefined);
        }
        return { ok: false, error: { code: 'UNKNOWN', message: 'unexpected' } };
      },
      controllerInvoke: async (_deviceId, channel, args) => {
        if (channel === DL_MEDIA_FETCH_CHANNEL) {
          const req = (args?.[0] ?? {}) as Record<string, unknown>;
          mediaFetchCalls.push(req);
          if (req.prepareOnly === true) {
            return { transferRequired: true, size: FILE_PEER_WRITE_BATCH_BYTES * 4, mimeType: 'video/mp4' };
          }
          return { ossKey: 'oss/fallback-slow.mp4', size: FILE_PEER_WRITE_BATCH_BYTES * 4, mimeType: 'video/mp4' };
        }
        return {};
      },
      officialFetch: async () => ({ getUrl: 'https://cdn.example/fallback-slow.mp4' }),
    });

    const promise = fetchControllerRemoteMedia(ctx, 'dev-1', 'cindy-media://blobs/slow.mp4', {
      thumbnail: false,
    });

    await vi.advanceTimersByTimeAsync(16_000);
    const result = await promise;

    expect(result.url).toBe('https://cdn.example/fallback-slow.mp4');
    expect(closeCalls).toEqual(['conn-slow']);
    expect(mediaFetchCalls).toHaveLength(2);
    expect(mediaFetchCalls[0]).toMatchObject({ prepareOnly: true });
    expect(mediaFetchCalls[1]).toMatchObject({ prepareOnly: false });
  });

  it('aborts stalled file-peer transfer after 15s and does not reopen an explicitly closed peer on close', async () => {
    vi.useFakeTimers();
    let explicitlyClosed = false;
    const closeCalls: string[] = [];

    const ctx = makeMockControllerContext({
      explicitlyClosed: () => explicitlyClosed,
      sessionInvoke: async (_deviceId, payload) => {
        const req = payload.args[0] as Record<string, unknown>;
        if (req.action === 'stream-open') {
          return { ok: true, result: { connection: 'conn-stall' } };
        }
        if (req.action === 'open') {
          return {
            ok: true,
            result: {
              ticket: 'ticket-stall',
              size: FILE_PEER_WRITE_BATCH_BYTES * 3,
              mimeType: 'video/mp4',
            },
          };
        }
        if (req.action === 'close') {
          closeCalls.push(String(req.connection));
          return { ok: true, result: null };
        }
        if (req.action === 'stream-read') {
          explicitlyClosed = true;
          return new Promise(() => undefined);
        }
        return { ok: false, error: { code: 'UNKNOWN', message: 'unexpected' } };
      },
    });

    const transferPromise = fetchMediaViaFilePeer(
      ctx,
      'dev-1',
      'cindy-media://blobs/stall.mp4',
      'video/mp4',
      FILE_PEER_WRITE_BATCH_BYTES * 10,
      1,
    );
    const settled = transferPromise.catch((err: unknown) => err);

    await vi.advanceTimersByTimeAsync(16_000);
    const error = (await settled) as Error & { code?: string };

    expect(error).toBeInstanceOf(Error);
    expect(error.code).toBe('FILE_PEER_STALLED');
    expect(closeCalls).toEqual([]);
  });

  it('completes healthy peer transfer without triggering fallback and honors caller abort without fallback', async () => {
    vi.useFakeTimers();
    const mediaFetchCalls: Record<string, unknown>[] = [];

    const healthyCtx = makeMockControllerContext({
      sessionInvoke: async (_deviceId, payload) => {
        const req = payload.args[0] as Record<string, unknown>;
        if (req.action === 'stream-open') return { ok: true, result: { connection: 'conn-ok' } };
        if (req.action === 'open') {
          return {
            ok: true,
            result: { ticket: 'ticket-ok', size: 16, mimeType: 'video/mp4' },
          };
        }
        if (req.action === 'stream-read') {
          const offset = Number(req.offset ?? 0);
          if (offset >= 16) return { ok: true, result: '' };
          return { ok: true, result: makeBase64Bytes(16) };
        }
        return { ok: true, result: null };
      },
      controllerInvoke: async (_deviceId, channel, args) => {
        if (channel === DL_MEDIA_FETCH_CHANNEL) {
          mediaFetchCalls.push((args?.[0] ?? {}) as Record<string, unknown>);
          return { transferRequired: true, size: 16, mimeType: 'video/mp4' };
        }
        return {};
      },
    });

    const okResult = await fetchControllerRemoteMedia(healthyCtx, 'dev-1', 'cindy-media://blobs/ok.mp4', {
      thumbnail: false,
    });
    expect(okResult.url).toBe('blob:mock-media');
    expect(mediaFetchCalls).toHaveLength(1);

    const abortController = new AbortController();
    const abortCalls: Record<string, unknown>[] = [];
    const abortCtx = makeMockControllerContext({
      sessionInvoke: async (_deviceId, payload) => {
        const req = payload.args[0] as Record<string, unknown>;
        if (req.action === 'stream-open') return { ok: true, result: { connection: 'conn-abort' } };
        if (req.action === 'open') {
          return { ok: true, result: { ticket: 't-abort', size: FILE_PEER_WRITE_BATCH_BYTES * 2, mimeType: 'video/mp4' } };
        }
        if (req.action === 'stream-read') {
          return new Promise(() => undefined);
        }
        return { ok: true, result: null };
      },
      controllerInvoke: async (_deviceId, channel, args) => {
        if (channel === DL_MEDIA_FETCH_CHANNEL) {
          abortCalls.push((args?.[0] ?? {}) as Record<string, unknown>);
          return { transferRequired: true, size: FILE_PEER_WRITE_BATCH_BYTES * 2, mimeType: 'video/mp4' };
        }
        return {};
      },
    });

    const abortPromise = fetchControllerRemoteMedia(abortCtx, 'dev-1', 'cindy-media://blobs/cancel.mp4', {
      thumbnail: false,
      signal: abortController.signal,
    }).catch((err: unknown) => err);

    await vi.advanceTimersByTimeAsync(1_000);
    abortController.abort();
    const abortError = (await abortPromise) as { name?: string };
    expect(abortError?.name).toBe('AbortError');
    expect(abortCalls).toHaveLength(1);
  });

  it('drops reads still queued after a cancelled transfer but still closes the connection', async () => {
    const queued: Record<string, () => void> = {};
    const ctx = makeMockControllerContext({
      sessionInvoke: async (_deviceId, payload, _timeoutMs, options) => {
        const { action } = payload.args[0] as { action: string };
        queued[action] = options!.preSend!;
        if (action === 'stream-open') return { ok: true, result: { connection: 'conn-1' } };
        if (action === 'open') {
          return { ok: true, result: { ticket: 't-1', size: FILE_PEER_WRITE_BATCH_BYTES * 4, mimeType: 'video/mp4' } };
        }
        if (action === 'stream-read') return new Promise(() => undefined);
        return { ok: true, result: null };
      },
      controllerInvoke: async () => ({
        transferRequired: true,
        size: FILE_PEER_WRITE_BATCH_BYTES * 4,
        mimeType: 'video/mp4',
      }),
    });
    const caller = new AbortController();
    const transfer = fetchControllerRemoteMedia(ctx, 'dev-1', 'cindy-media://blobs/queued.mp4', {
      thumbnail: false,
      signal: caller.signal,
    }).catch((err: unknown) => err);

    await vi.waitFor(() => expect(queued['stream-read']).toBeDefined());
    expect(queued['stream-read']).not.toThrow();
    caller.abort();
    await transfer;
    expect(queued['stream-read']).toThrow();
    expect(queued.close).not.toThrow();
  });

  it('forwards videoCompat mp4 through prepareOnly, file-peer open, OSS fallback, and follower proxy while skipping incompatible sent cache', async () => {
    const webmUrl = 'cindy-media://blobs/clip.webm';
    sentMediaPreviewCache.register([webmUrl], new Blob(['webm'], { type: 'video/webm' }), 'video/webm');

    expect(buildRemoteVideoCacheKey('dev-1', webmUrl)).not.toBe(
      buildRemoteVideoCacheKey('dev-1', webmUrl, undefined, 'mp4'),
    );

    const openRequests: Record<string, unknown>[] = [];
    const mediaFetchRequests: Record<string, unknown>[] = [];
    const ctx = makeMockControllerContext({
      sessionInvoke: async (_deviceId, payload) => {
        const req = payload.args[0] as Record<string, unknown>;
        if (req.action === 'stream-open') return { ok: true, result: { connection: 'conn-compat' } };
        if (req.action === 'open') {
          openRequests.push(req);
          return { ok: false, error: { code: 'FILE_PEER_UNAVAILABLE', message: 'FILE_PEER_UNAVAILABLE' } };
        }
        return { ok: true, result: null };
      },
      controllerInvoke: async (_deviceId, channel, args) => {
        if (channel === DL_MEDIA_FETCH_CHANNEL) {
          const req = (args?.[0] ?? {}) as Record<string, unknown>;
          mediaFetchRequests.push(req);
          if (req.prepareOnly === true) {
            return { transferRequired: true, size: 1024, mimeType: 'video/mp4' };
          }
          return { ossKey: 'oss/compat.mp4', size: 1024, mimeType: 'video/mp4' };
        }
        return {};
      },
      officialFetch: async () => ({ getUrl: 'https://cdn.example/compat.mp4' }),
    });

    const compatRes = await fetchControllerRemoteMedia(ctx, 'dev-1', webmUrl, {
      thumbnail: false,
      videoCompat: 'mp4',
    });
    expect(compatRes.url).toBe('https://cdn.example/compat.mp4');
    expect(compatRes.mimeType).toBe('video/mp4');
    expect(openRequests).toEqual([
      expect.objectContaining({ action: 'open', url: webmUrl, videoCompat: 'mp4' }),
    ]);
    expect(mediaFetchRequests).toEqual([
      expect.objectContaining({ url: webmUrl, prepareOnly: true, videoCompat: 'mp4' }),
      expect.objectContaining({ url: webmUrl, videoCompat: 'mp4' }),
    ]);

    const origRes = await fetchControllerRemoteMedia(ctx, 'dev-1', webmUrl, {
      thumbnail: false,
    });
    expect(origRes.mimeType).toBe('video/webm');

    const runOrProxy = vi.fn().mockResolvedValue({
      blob: new Blob(['mp4'], { type: 'video/mp4' }),
      mimeType: 'video/mp4',
      size: 3,
    });
    const fakeRuntime = {
      isFollowerProxy: () => true,
      mediaScopeGeneration: 1,
      followerThumbInFlight: new Map(),
      runOrProxy,
    } as unknown as BrowserRuntimeContext;

    const proxied = await fetchRuntimeRemoteMedia(fakeRuntime, 'dev-1', webmUrl, {
      thumbnail: false,
      videoCompat: 'mp4',
    });
    expect(proxied.mimeType).toBe('video/mp4');
    expect(runOrProxy).toHaveBeenCalledWith(
      'fetchRemoteMediaBlob',
      ['dev-1', webmUrl, expect.objectContaining({ thumbnail: false, videoCompat: 'mp4' })],
      expect.any(Function),
      expect.objectContaining({ timeoutMs: REMOTE_MEDIA_VIDEO_COMPAT_RPC_TIMEOUT_MS }),
    );
    expect(REMOTE_MEDIA_VIDEO_COMPAT_RPC_TIMEOUT_MS).toBeGreaterThan(
      REMOTE_MEDIA_FETCH_RPC_TIMEOUT_MS,
    );
  });

  it('omits videoCompat for shared-task peers across media:fetch, file-peer open, follower proxy, and cache keys', async () => {
    remoteMediaCache.clear();
    const sharedPeer = sharedTaskHostPeer('task-1', 'dev-shared');
    const webmUrl = 'cindy-media://blobs/shared-clip.webm';
    const openRequests: Record<string, unknown>[] = [];
    const mediaFetchRequests: Record<string, unknown>[] = [];

    const ctx = makeMockControllerContext({
      sessionInvoke: async (_deviceId, payload) => {
        const req = payload.args[0] as Record<string, unknown>;
        if (req.action === 'stream-open') return { ok: true, result: { connection: 'conn-shared' } };
        if (req.action === 'open') {
          openRequests.push(req);
          return { ok: false, error: { code: 'FILE_PEER_UNAVAILABLE', message: 'FILE_PEER_UNAVAILABLE' } };
        }
        return { ok: true, result: null };
      },
      controllerInvoke: async (_deviceId, channel, args) => {
        if (channel === DL_MEDIA_FETCH_CHANNEL) {
          const req = (args?.[0] ?? {}) as Record<string, unknown>;
          mediaFetchRequests.push(req);
          if (req.prepareOnly === true) {
            return { transferRequired: true, size: 1024, mimeType: 'video/webm' };
          }
          return { ossKey: 'oss/shared.webm', size: 1024, mimeType: 'video/webm' };
        }
        return {};
      },
      officialFetch: async () => ({ getUrl: 'https://cdn.example/shared.webm' }),
    });
    ctx.peerLinkEpochs.set(sharedPeer, 1);
    ctx.filePeerCaps.set(sharedPeer, { epoch: 1, supported: true, streamTransport: true });

    const first = await fetchControllerRemoteMedia(ctx, sharedPeer, webmUrl, {
      thumbnail: true,
      videoCompat: 'mp4',
    });
    expect(first.url).toBe('https://cdn.example/shared.webm');
    expect(openRequests).toHaveLength(1);
    expect('videoCompat' in openRequests[0]!).toBe(false);
    expect(mediaFetchRequests).toHaveLength(2);
    expect('videoCompat' in mediaFetchRequests[0]!).toBe(false);
    expect('videoCompat' in mediaFetchRequests[1]!).toBe(false);

    const uncompatKey = buildRemoteThumbCacheKey(sharedPeer, webmUrl);
    const compatKey = buildRemoteThumbCacheKey(sharedPeer, webmUrl, undefined, undefined, 'mp4');
    expect(remoteMediaCache.get(uncompatKey)?.url).toBe('https://cdn.example/shared.webm');
    expect(remoteMediaCache.get(compatKey)).toBeNull();

    const cachedSecond = await fetchControllerRemoteMedia(ctx, sharedPeer, webmUrl, {
      thumbnail: true,
    });
    expect(cachedSecond.url).toBe('https://cdn.example/shared.webm');
    expect(mediaFetchRequests).toHaveLength(2);

    const runOrProxy = vi.fn().mockResolvedValue({
      blob: new Blob(['webm'], { type: 'video/webm' }),
      mimeType: 'video/webm',
      size: 4,
    });
    const fakeRuntime = {
      isFollowerProxy: () => true,
      mediaScopeGeneration: 1,
      followerThumbInFlight: new Map(),
      runOrProxy,
    } as unknown as BrowserRuntimeContext;

    await fetchRuntimeRemoteMedia(fakeRuntime, sharedPeer, webmUrl, {
      thumbnail: false,
      videoCompat: 'mp4',
    });
    const proxyArgs = runOrProxy.mock.calls[0]?.[1] as [string, string, Record<string, unknown>];
    const proxyOpts = runOrProxy.mock.calls[0]?.[3] as { timeoutMs?: number };
    expect('videoCompat' in proxyArgs[2]).toBe(false);
    expect(proxyOpts.timeoutMs).toBe(REMOTE_MEDIA_FETCH_RPC_TIMEOUT_MS);
    expect(REMOTE_MEDIA_FETCH_RPC_TIMEOUT_MS).toBeGreaterThan(
      REMOTE_MEDIA_FETCH_TRANSFER_TIMEOUT_MS,
    );
    remoteMediaCache.clear();
  });
});
