import { raceWithAbort } from '../../browserUtils';
import { DL_MEDIA_FETCH_CHANNEL } from '@cindy/device-link';
import { isAgentNetMediaReference } from '@cindy/agent-net-protocol';
import {
  MAX_BROWSER_IN_MEMORY_MEDIA_BYTES,
  createMediaExceedsMaxBytesError,
  openBrowserEncryptedMedia,
} from '../browserMedia';
import { base64ToUint8Array } from '../browserCrypto';
import { classifyOutboundCarrier } from './mediaGuard';
import type {
  ControllerContext,
  MediaFetchReply,
  OutboundCarrierKind,
  RemoteMediaResult,
} from './types';

function decodeBase64Bytes(base64: string): Uint8Array | null {
  if (!base64) return new Uint8Array(0);
  try {
    return base64ToUint8Array(base64);
  } catch {
    return null;
  }
}


export function estimateBase64DecodedSize(inlineBase64: string): number {
  const compact = inlineBase64.replace(/\s+/g, '');
  if (compact.length === 0) return 0;
  const padding = compact.endsWith('==') ? 2 : compact.endsWith('=') ? 1 : 0;
  return Math.max(0, Math.floor((compact.length * 3) / 4) - padding);
}


export function createMediaCarrierGuards(ctx: ControllerContext, deviceId: string, startGen: number) {
  const requiresEncryptedMediaNow = (): boolean =>
    ctx.isKnownAgentNetPeer(deviceId) && !ctx.isPeerAgentNetFallbackAuthenticated(deviceId);

  const isCarrierEncryptedAgentNetNow = (carrier: OutboundCarrierKind): boolean => {
    if (carrier === 'session') return true;
    if (carrier === 'primary') {
      return Boolean(
        ctx.startGeneration === startGen &&
          ctx.primaryEncrypted &&
          !ctx.agentNetRefused &&
          ctx.agentNetSocket?.supports(deviceId),
      );
    }
    return false;
  };

  const isOutboundOnEncryptedAgentNetNow = (): boolean =>
    isCarrierEncryptedAgentNetNow(classifyOutboundCarrier(ctx, deviceId));

  const canUseEncryptedUploadFallbackNow = (): boolean =>
    Boolean(ctx.agentNetApi && ctx.agentNetIdentity && isOutboundOnEncryptedAgentNetNow());

  return {
    requiresEncryptedMediaNow,
    isOutboundOnEncryptedAgentNetNow,
    canUseEncryptedUploadFallbackNow,
    assertMediaCarrierSafe: (carrier: OutboundCarrierKind) => {
      if (requiresEncryptedMediaNow() && !isCarrierEncryptedAgentNetNow(carrier)) {
        throw new Error('AGENT_NET_ENCRYPTED_MEDIA_REQUIRED');
      }
    },
    assertEncryptedUploadCarrierSafe: (carrier: OutboundCarrierKind) => {
      if (
        requiresEncryptedMediaNow() &&
        !(ctx.agentNetApi && ctx.agentNetIdentity && isCarrierEncryptedAgentNetNow(carrier))
      ) {
        throw new Error('AGENT_NET_ENCRYPTED_MEDIA_REQUIRED');
      }
    },
    assertEncryptedUploadRoute: () => {
      if (requiresEncryptedMediaNow() && !canUseEncryptedUploadFallbackNow()) {
        throw new Error('AGENT_NET_ENCRYPTED_MEDIA_REQUIRED');
      }
    },
  };
}

export function decodePreparedInlineMedia(
  prepared: MediaFetchReply,
  inlineBase64: string,
  includeThumbnail: boolean,
  explicitMaxBytes: number | null,
): RemoteMediaResult {
  const estimatedDecodedSize = estimateBase64DecodedSize(inlineBase64);
  const declaredSize = typeof prepared.size === 'number' ? prepared.size : estimatedDecodedSize;
  const preCheckSize = Math.max(declaredSize, estimatedDecodedSize);
  if (explicitMaxBytes !== null && preCheckSize > explicitMaxBytes) {
    throw createMediaExceedsMaxBytesError(preCheckSize, explicitMaxBytes);
  }
  if (preCheckSize > MAX_BROWSER_IN_MEMORY_MEDIA_BYTES) {
    throw new Error('MEDIA_TOO_LARGE_FOR_BROWSER');
  }
  if (includeThumbnail && inlineBase64.length > 0) {
    const mimeType = prepared.mimeType || 'image/webp';
    return {
      url: `data:${mimeType};base64,${inlineBase64}`,
      mimeType,
      size: preCheckSize,
    };
  }
  const bytes = decodeBase64Bytes(inlineBase64);
  if (!bytes) {
    throw new Error('Invalid inline media payload');
  }
  const effectiveSize = Math.max(declaredSize, bytes.byteLength);
  if (explicitMaxBytes !== null && effectiveSize > explicitMaxBytes) {
    throw createMediaExceedsMaxBytesError(effectiveSize, explicitMaxBytes);
  }
  if (effectiveSize > MAX_BROWSER_IN_MEMORY_MEDIA_BYTES) {
    throw new Error('MEDIA_TOO_LARGE_FOR_BROWSER');
  }
  const mimeType = prepared.mimeType || 'application/octet-stream';
  const blob = new Blob([bytes as BlobPart], { type: mimeType });
  const objectUrl = URL.createObjectURL(blob);
  return {
    url: objectUrl,
    mimeType: blob.type || mimeType,
    size: bytes.byteLength,
    revoke: () => URL.revokeObjectURL(objectUrl),
  };
}

export function createCoalescedMediaFetchInvoker(
  ctx: ControllerContext,
  params: {
    deviceId: string;
    startGen: number;
    cacheKey: string | null;
    assertCurrent: (signal?: AbortSignal) => void;
    cleanupOneOffAgentNetMedia: (key: string) => void;
  },
) {
  return async (
    reqPayload: Record<string, unknown>,
    signal?: AbortSignal,
    checkCarrier?: (carrier: OutboundCarrierKind) => void,
  ): Promise<MediaFetchReply> => {
    params.assertCurrent(signal);
    const coalesceKey =
      params.cacheKey !== null
        ? `${params.cacheKey}\0p=${reqPayload.prepareOnly ? 1 : 0}\0t=${reqPayload.thumbnail ? 1 : 0}\0s=${reqPayload.skipCache ? 1 : 0}\0vc=${typeof reqPayload.videoCompat === 'string' ? reqPayload.videoCompat : ''}`
        : null;
    const maybeCleanupAbandoned = (entry: {
      waiters: number;
      settledReply: MediaFetchReply | null;
      handedOff: boolean;
      cleanedUp: boolean;
    }) => {
      if (entry.cleanedUp || entry.handedOff || entry.waiters !== 0) return;
      const reply = entry.settledReply;
      if (
        ctx.startGeneration === params.startGen &&
        typeof reply?.ossKey === 'string' &&
        reply.ossKey
      ) {
        entry.cleanedUp = true;
        if (coalesceKey && ctx.mediaFetchRpcInFlight.get(coalesceKey) === entry) {
          ctx.mediaFetchRpcInFlight.delete(coalesceKey);
        }
        params.cleanupOneOffAgentNetMedia(reply.ossKey);
      }
    };

    let flight = coalesceKey ? ctx.mediaFetchRpcInFlight.get(coalesceKey) : undefined;
    if (flight && (flight.gen !== params.startGen || flight.cleanedUp)) {
      flight = undefined;
    }
    if (!flight) {
      const created = {
        gen: params.startGen,
        waiters: 1,
        written: false,
        settledReply: null as MediaFetchReply | null,
        handedOff: false,
        cleanedUp: false,
        promise: Promise.resolve({} as MediaFetchReply),
      };
      const checkBeforeWrite = () => {
        if (!created.written && created.waiters === 0) {
          if (coalesceKey && ctx.mediaFetchRpcInFlight.get(coalesceKey) === created) {
            ctx.mediaFetchRpcInFlight.delete(coalesceKey);
          }
          throw new DOMException('Aborted', 'AbortError');
        }
        if (checkCarrier && (!ctx.client || !ctx.carrierWrappedClients.has(ctx.client))) {
          checkCarrier(classifyOutboundCarrier(ctx, params.deviceId));
        }
      };
      created.promise = ctx.invoke<MediaFetchReply>(
        params.deviceId,
        DL_MEDIA_FETCH_CHANNEL,
        [reqPayload],
        {
          beforeDispatch: checkBeforeWrite,
          preSend: checkBeforeWrite,
          onRequestWritten: () => {
            created.written = true;
          },
          ...(checkCarrier ? { checkCarrier } : {}),
        },
      );
      void created.promise.then(
        (late) => {
          if (coalesceKey && ctx.mediaFetchRpcInFlight.get(coalesceKey) === created) {
            ctx.mediaFetchRpcInFlight.delete(coalesceKey);
          }
          created.settledReply = late;
          maybeCleanupAbandoned(created);
        },
        () => {
          if (coalesceKey && ctx.mediaFetchRpcInFlight.get(coalesceKey) === created) {
            ctx.mediaFetchRpcInFlight.delete(coalesceKey);
          }
        },
      );
      if (coalesceKey) {
        ctx.mediaFetchRpcInFlight.set(coalesceKey, created);
      }
      flight = created;
    } else {
      flight.waiters += 1;
    }

    const activeFlight = flight;
    let releasedWaiter = false;
    const releaseWaiter = () => {
      if (releasedWaiter) return;
      releasedWaiter = true;
      activeFlight.waiters = Math.max(0, activeFlight.waiters - 1);
    };
    const onSignalAbort = () => {
      releaseWaiter();
      maybeCleanupAbandoned(activeFlight);
    };
    if (signal?.aborted) {
      onSignalAbort();
      params.assertCurrent(signal);
    }
    signal?.addEventListener('abort', onSignalAbort, { once: true });

    let reply: MediaFetchReply;
    try {
      reply = (await raceWithAbort(activeFlight.promise, signal)) as MediaFetchReply;
    } catch (error) {
      releaseWaiter();
      maybeCleanupAbandoned(activeFlight);
      throw error;
    } finally {
      signal?.removeEventListener('abort', onSignalAbort);
    }
    releaseWaiter();
    if (signal?.aborted || ctx.startGeneration !== params.startGen) {
      if (!activeFlight.settledReply) {
        activeFlight.settledReply = reply;
      }
      maybeCleanupAbandoned(activeFlight);
      params.assertCurrent(signal);
    }
    activeFlight.handedOff = true;
    return reply;
  };
}

export async function resolveRemoteOssKey(
  ctx: ControllerContext,
  params: {
    deviceId: string;
    startGen: number;
    explicitMaxBytes: number | null;
    fetched: MediaFetchReply;
    signal?: AbortSignal;
    assertCurrent: (signal?: AbortSignal) => void;
    cleanupOneOffAgentNetMedia: (key: string) => void;
  },
): Promise<RemoteMediaResult> {
  const ossKey = typeof params.fetched?.ossKey === 'string' ? params.fetched.ossKey : '';
  try {
    params.assertCurrent(params.signal);
    if (!ossKey) {
      throw new Error('Remote media fetch returned empty key');
    }
    if (
      typeof params.fetched.size === 'number' &&
      params.explicitMaxBytes !== null &&
      params.fetched.size > params.explicitMaxBytes
    ) {
      throw createMediaExceedsMaxBytesError(params.fetched.size, params.explicitMaxBytes);
    }

    if (isAgentNetMediaReference(ossKey)) {
      if (
        typeof params.fetched.size === 'number' &&
        params.fetched.size > MAX_BROWSER_IN_MEMORY_MEDIA_BYTES
      ) {
        throw new Error('MEDIA_TOO_LARGE_FOR_BROWSER');
      }
      if (
        (!ctx.agentNetApi || !ctx.agentNetIdentity) &&
        !ctx.agentNetRefused &&
        (ctx.agentNetMemberInFlight !== null || ctx.client !== null)
      ) {
        const userId = ctx.auth.getUserId();
        if (userId) {
          await raceWithAbort(
            ctx.ensureAgentNetMemberSingleFlight(ctx.auth.getRegion(), userId, params.startGen),
            params.signal,
          ).catch(() => undefined);
          params.assertCurrent(params.signal);
        }
      }
      if (!ctx.agentNetApi || !ctx.agentNetIdentity) {
        throw new Error('Agent-Net is unavailable for encrypted media');
      }
      const opened = await openBrowserEncryptedMedia({
        api: ctx.agentNetApi,
        identity: ctx.agentNetIdentity,
        key: ossKey,
        signal: params.signal,
        assertCurrent: () => params.assertCurrent(params.signal),
      });
      params.assertCurrent(params.signal);
      const blob = new Blob([opened.bytes as BlobPart], {
        type: opened.contentType || params.fetched.mimeType || 'application/octet-stream',
      });
      const objectUrl = URL.createObjectURL(blob);
      return {
        url: objectUrl,
        mimeType: blob.type,
        size: opened.size,
        revoke: () => URL.revokeObjectURL(objectUrl),
      };
    }

    if (
      ctx.isKnownAgentNetPeer(params.deviceId) &&
      !ctx.isPeerAgentNetFallbackAuthenticated(params.deviceId)
    ) {
      throw new Error('AGENT_NET_ENCRYPTED_MEDIA_REQUIRED');
    }

    const signed = await ctx.officialFetch<{ getUrl?: string }>(
      'device-link',
      '/api/device-link/media/presign-get',
      {
        method: 'POST',
        body: { key: ossKey },
        timeoutMs: 12_000,
        assertCurrent: () => params.assertCurrent(params.signal),
      },
    );
    if (!signed?.getUrl) {
      throw new Error('Invalid remote media URL');
    }
    return {
      url: signed.getUrl,
      mimeType: params.fetched.mimeType || 'application/octet-stream',
      size: typeof params.fetched.size === 'number' ? params.fetched.size : 0,
      expiresAt: Date.now() + 5 * 60_000,
    };
  } finally {
    params.cleanupOneOffAgentNetMedia(ossKey);
  }
}

