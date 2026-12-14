import { FILE_PEER_PREVIEW_DEFAULT_WIDTH } from '@cindy/device-link';
import { isAgentNetMediaReference, parseAgentNetMediaKey } from '@cindy/agent-net-protocol';
import { isFetchableDesktopMediaUrl } from '../../attachments';
import { isCompatibleCachedMediaMime, resolvePeerVideoCompat } from '../../videoCompat';
import {
  MAX_BROWSER_IN_MEMORY_MEDIA_BYTES,
  buildRemoteThumbCacheKey,
  createMediaExceedsMaxBytesError,
  createMediaPreflightUnsupportedError,
  remoteMediaCache,
  sentMediaPreviewCache,
} from '../browserMedia';
import { fetchMediaViaFilePeer, getFilePeerCaps } from './filePeerTransfer';
import {
  createCoalescedMediaFetchInvoker,
  createMediaCarrierGuards,
  decodePreparedInlineMedia,
  estimateBase64DecodedSize,
  resolveRemoteOssKey,
} from './mediaFetchRpc';
import { isOutboundOnAgentNetSession } from './mediaGuard';
import type {
  ControllerContext,
  MediaFetchReply,
  RemoteMediaFetchOptions,
  RemoteMediaResult,
} from './types';

function toCachedMediaResult(acquired: {
  entry: RemoteMediaResult;
  release: () => void;
}): RemoteMediaResult {
  const expires =
    typeof acquired.entry.expiresAt === 'number' ? { expiresAt: acquired.entry.expiresAt } : {};
  if (acquired.entry.revoke) {
    return {
      url: acquired.entry.url,
      mimeType: acquired.entry.mimeType,
      size: acquired.entry.size,
      revoke: acquired.release,
      ...expires,
    };
  }
  acquired.release();
  return {
    url: acquired.entry.url,
    mimeType: acquired.entry.mimeType,
    size: acquired.entry.size,
    ...expires,
  };
}

function isFilePeerTransportStallError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const err = error as { code?: unknown; message?: unknown };
  const code = err.code;
  const msg = typeof err.message === 'string' ? err.message : '';
  return (
    code === 'INVOKE_TIMEOUT' ||
    code === 'BACKPRESSURE' ||
    code === 'FILE_PEER_SLOW' ||
    code === 'FILE_PEER_STALLED' ||
    msg.includes('FILE_PEER_SLOW') ||
    msg.includes('FILE_PEER_STALLED')
  );
}

function isFilePeerRecoverableError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const err = error as { code?: unknown; message?: unknown };
  if (err.code === 'SESSION_CHANGED' || err.code === 'MEDIA_EXCEEDS_MAX_BYTES') return false;
  if (isFilePeerTransportStallError(error)) return true;
  const msg = typeof err.message === 'string' ? err.message : '';
  return (
    err.code === 'CHANNEL_NOT_ALLOWED' ||
    msg.includes('FILE_PEER_UNAVAILABLE') ||
    msg.includes('FILE_PEER_BUSY') ||
    msg.includes('FILE_PEER_BLOCK') ||
    msg.includes('FILE_PEER_TIMEOUT')
  );
}

function isNotFoundError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const err = error as { status?: unknown; code?: unknown };
  return err.status === 404 || err.code === 'NOT_FOUND';
}


export async function fetchControllerRemoteMedia(
  ctx: ControllerContext,
  deviceId: string,
  url: string,
  opts?: RemoteMediaFetchOptions,
): Promise<RemoteMediaResult> {
  const videoCompat = resolvePeerVideoCompat(deviceId, opts?.videoCompat);
  const localHit = sentMediaPreviewCache.lookup(url, opts?.sha256);
  if (localHit && isCompatibleCachedMediaMime(localHit.mimeType, videoCompat)) {
    return { url: localHit.url, mimeType: localHit.mimeType, size: localHit.size };
  }
  if (!isFetchableDesktopMediaUrl(url)) {
    throw new Error('Media URL cannot be fetched remotely');
  }

  opts?.signal?.throwIfAborted();
  const useThumbnail = opts?.thumbnail !== false;
  const explicitMaxBytes =
    typeof opts?.maxBytes === 'number' && Number.isFinite(opts.maxBytes) && opts.maxBytes > 0
      ? opts.maxBytes
      : null;
  const inMemoryMaxBytes =
    explicitMaxBytes !== null
      ? Math.min(explicitMaxBytes, MAX_BROWSER_IN_MEMORY_MEDIA_BYTES)
      : MAX_BROWSER_IN_MEMORY_MEDIA_BYTES;
  const baseThumbCacheKey = useThumbnail
    ? buildRemoteThumbCacheKey(deviceId, url, opts?.cacheVersion, opts?.sha256, videoCompat)
    : null;
  if (baseThumbCacheKey) {
    const cachedThumb = remoteMediaCache.acquire(baseThumbCacheKey);
    if (cachedThumb) {
      if (explicitMaxBytes !== null && cachedThumb.entry.size > explicitMaxBytes) {
        cachedThumb.release();
        throw createMediaExceedsMaxBytesError(cachedThumb.entry.size, explicitMaxBytes);
      }
      return toCachedMediaResult(cachedThumb);
    }
  }
  const cacheKey =
    baseThumbCacheKey && explicitMaxBytes === null && !opts?.requireBoundedPreflight
      ? baseThumbCacheKey
      : null;

  const startGen = ctx.startGeneration;
  const assertCurrent = (signal?: AbortSignal) => {
    signal?.throwIfAborted();
    if (ctx.startGeneration !== startGen) {
      throw Object.assign(new Error('Session changed'), { code: 'SESSION_CHANGED' });
    }
  };

  const isCacheableMediaUrl = url.startsWith('cindy-media://') || url.startsWith('xdt-image://');
  const cleanupOneOffAgentNetMedia = (key: string) => {
    if (isCacheableMediaUrl || !key || !isAgentNetMediaReference(key) || !ctx.agentNetApi) {
      return;
    }
    const parsedKey = parseAgentNetMediaKey(key);
    if (!parsedKey) return;
    void ctx.agentNetApi
      .request('DELETE', `/media/${encodeURIComponent(parsedKey.id)}`, undefined, {
        signal: AbortSignal.timeout(3_000),
      })
      .catch(() => undefined);
  };

  const carrierGuards = createMediaCarrierGuards(ctx, deviceId, startGen);
  const invokeMediaFetchWithLateCleanup = createCoalescedMediaFetchInvoker(ctx, {
    deviceId,
    startGen,
    cacheKey,
    assertCurrent,
    cleanupOneOffAgentNetMedia,
  });

  const resolveOss = (fetched: MediaFetchReply, signal?: AbortSignal) =>
    resolveRemoteOssKey(ctx, {
      deviceId,
      startGen,
      explicitMaxBytes,
      fetched,
      signal,
      assertCurrent,
      cleanupOneOffAgentNetMedia,
    });

  const fetchViaUploadOnce = async (
    skipCache: boolean,
    signal?: AbortSignal,
    includeThumbnail = useThumbnail,
  ) => {
    assertCurrent(signal);
    carrierGuards.assertEncryptedUploadRoute();
    const fetched = await invokeMediaFetchWithLateCleanup(
      {
        url,
        prepareOnly: false,
        ...(includeThumbnail ? { thumbnail: true } : {}),
        ...(skipCache ? { skipCache: true } : {}),
        ...(videoCompat ? { videoCompat } : {}),
      },
      signal,
      carrierGuards.assertEncryptedUploadCarrierSafe,
    );

    if (typeof fetched?.inlineBase64 === 'string' && fetched.inlineBase64.length > 0) {
      const decodedSize = estimateBase64DecodedSize(fetched.inlineBase64);
      const size = typeof fetched.size === 'number' ? fetched.size : decodedSize;
      const effectiveSize = Math.max(size, decodedSize);
      if (explicitMaxBytes !== null && effectiveSize > explicitMaxBytes) {
        throw createMediaExceedsMaxBytesError(effectiveSize, explicitMaxBytes);
      }
      if (effectiveSize > MAX_BROWSER_IN_MEMORY_MEDIA_BYTES) {
        throw new Error('MEDIA_TOO_LARGE_FOR_BROWSER');
      }
      const mimeType = fetched.mimeType || 'image/webp';
      return {
        url: `data:${mimeType};base64,${fetched.inlineBase64}`,
        mimeType,
        size: effectiveSize,
      };
    }

    return resolveOss(fetched, signal);
  };

  const runUploadWithRetry = async (signal?: AbortSignal, includeThumbnail = useThumbnail) => {
    try {
      return await fetchViaUploadOnce(false, signal, includeThumbnail);
    } catch (error) {
      if (isNotFoundError(error)) {
        return fetchViaUploadOnce(true, signal, includeThumbnail);
      }
      throw error;
    }
  };

  const fetchViaPrepareOrFilePeer = async (
    signal?: AbortSignal,
    prepareOpts?: {
      includeThumbnail?: boolean;
      previewFilePeer?: boolean;
      retryThumbnailOnUpload?: boolean;
      onTransferRequired?: () => void;
    },
  ) => {
    assertCurrent(signal);
    const includeThumbnail = prepareOpts?.includeThumbnail === true;
    const previewFilePeer = prepareOpts?.previewFilePeer ?? includeThumbnail;
    let preflightCaps = null;
    if (opts?.requireBoundedPreflight) {
      preflightCaps = await getFilePeerCaps(ctx, deviceId, startGen, signal);
      assertCurrent(signal);
      if (preflightCaps.transientError) {
        throw preflightCaps.transientError;
      }
      if (!preflightCaps.supported) {
        throw createMediaPreflightUnsupportedError();
      }
    }

    const prepared = await invokeMediaFetchWithLateCleanup(
      {
        url,
        prepareOnly: true,
        ...(includeThumbnail ? { thumbnail: true } : {}),
        ...(videoCompat ? { videoCompat } : {}),
      },
      signal,
      carrierGuards.assertMediaCarrierSafe,
    );

    if (
      typeof prepared?.inlineBase64 === 'string' &&
      (prepared.inlineBase64.length > 0 || prepared.size === 0)
    ) {
      return decodePreparedInlineMedia(
        prepared,
        prepared.inlineBase64,
        includeThumbnail,
        explicitMaxBytes,
      );
    }

    if (prepared?.transferRequired === true) {
      prepareOpts?.onTransferRequired?.();
      const declaredSize = typeof prepared.size === 'number' ? prepared.size : 0;
      if (!previewFilePeer && explicitMaxBytes !== null && declaredSize > explicitMaxBytes) {
        throw createMediaExceedsMaxBytesError(declaredSize, explicitMaxBytes);
      }

      if (isOutboundOnAgentNetSession(ctx, deviceId)) {
        const caps = preflightCaps ?? (await getFilePeerCaps(ctx, deviceId, startGen, signal));
        if (caps.streamTransport) {
          if (!previewFilePeer && declaredSize > MAX_BROWSER_IN_MEMORY_MEDIA_BYTES) {
            throw new Error('MEDIA_TOO_LARGE_FOR_BROWSER');
          }
          try {
            return await fetchMediaViaFilePeer(
              ctx,
              deviceId,
              url,
              prepared.mimeType,
              inMemoryMaxBytes,
              startGen,
              signal,
              previewFilePeer
                ? { maxWidth: FILE_PEER_PREVIEW_DEFAULT_WIDTH, format: 'webp' }
                : undefined,
              videoCompat,
            );
          } catch (error) {
            const uploadBlockedByOriginalSize =
              (explicitMaxBytes !== null && declaredSize > explicitMaxBytes) ||
              (carrierGuards.requiresEncryptedMediaNow() &&
                declaredSize > MAX_BROWSER_IN_MEMORY_MEDIA_BYTES);
            if (
              signal?.aborted ||
              ctx.startGeneration !== startGen ||
              !isFilePeerRecoverableError(error) ||
              (isFilePeerTransportStallError(error) && uploadBlockedByOriginalSize) ||
              (carrierGuards.requiresEncryptedMediaNow() &&
                !carrierGuards.canUseEncryptedUploadFallbackNow())
            ) {
              throw error;
            }
          }
        }
      }
      if (explicitMaxBytes !== null && declaredSize > explicitMaxBytes) {
        throw createMediaExceedsMaxBytesError(declaredSize, explicitMaxBytes);
      }
      carrierGuards.assertEncryptedUploadRoute();
      if (
        carrierGuards.requiresEncryptedMediaNow() &&
        declaredSize > MAX_BROWSER_IN_MEMORY_MEDIA_BYTES
      ) {
        throw new Error('MEDIA_TOO_LARGE_FOR_BROWSER');
      }
      return runUploadWithRetry(signal, prepareOpts?.retryThumbnailOnUpload === true);
    }

    try {
      return await resolveOss(prepared, signal);
    } catch (error) {
      if (isNotFoundError(error)) {
        return fetchViaUploadOnce(true, signal);
      }
      throw error;
    }
  };

  const runFetch = async (signal?: AbortSignal) => {
    if (!useThumbnail || opts?.requireBoundedPreflight) {
      return fetchViaPrepareOrFilePeer(signal, {
        includeThumbnail: false,
        previewFilePeer: useThumbnail,
        retryThumbnailOnUpload: useThumbnail,
      });
    }
    let sawTransferRequired = false;
    try {
      return await fetchViaPrepareOrFilePeer(signal, {
        includeThumbnail: true,
        onTransferRequired: () => {
          sawTransferRequired = true;
        },
      });
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      const shouldRescueEncryptedPeer =
        !sawTransferRequired &&
        ctx.isKnownAgentNetPeer(deviceId) &&
        !ctx.isPeerAgentNetFallbackAuthenticated(deviceId) &&
        carrierGuards.isOutboundOnEncryptedAgentNetNow() &&
        (msg.includes('AGENT_NET_ENCRYPTED_MEDIA_REQUIRED') ||
          msg.includes('AGENT_NET_ENCRYPTED_MEDIA_TARGET_REQUIRED'));
      if (!shouldRescueEncryptedPeer || signal?.aborted || ctx.startGeneration !== startGen) {
        throw error;
      }
      try {
        return await fetchViaPrepareOrFilePeer(signal);
      } catch {
        throw error;
      }
    }
  };

  if (cacheKey) {
    const acquired = await remoteMediaCache.acquireOrLoad(
      cacheKey,
      (loadSignal) => runFetch(loadSignal),
      opts?.signal,
    );
    try {
      assertCurrent(opts?.signal);
    } catch (error) {
      acquired.release();
      throw error;
    }
    return toCachedMediaResult(acquired);
  }

  return runFetch(opts?.signal);
}
