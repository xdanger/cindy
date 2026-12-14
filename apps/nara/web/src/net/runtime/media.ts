import type { FilePeerVideoCompat } from '@cindy/device-link';
import { resolvePeerVideoCompat } from '../../videoCompat';
import {
  REMOTE_MEDIA_FETCH_RPC_TIMEOUT_MS,
  REMOTE_MEDIA_VIDEO_COMPAT_RPC_TIMEOUT_MS,
} from './constants';
import type { BrowserRuntimeContext } from './context';
import { createRuntimeError } from './helpers';
import {
  buildRemoteThumbCacheKey,
  createMediaExceedsMaxBytesError,
  createMediaPreflightUnsupportedError,
  remoteMediaCache,
  type AcquiredRemoteMediaEntry,
} from '../browserMedia';
import type { NaraSerializedAttachment } from '../../attachments';

export function uploadAttachment(
  runtime: BrowserRuntimeContext,
  deviceId: string,
  file: File,
  opts?: {
    signal?: AbortSignal;
    onProgress?: (loadedBytes: number, totalBytes: number) => void;
    preserveOriginal?: boolean;
  },
): Promise<NaraSerializedAttachment> {
  return runtime.runOrProxy(
    'uploadAttachment',
    opts?.preserveOriginal ? [deviceId, file, { preserveOriginal: true }] : [deviceId, file],
    () => runtime.controller.uploadAttachment(deviceId, file, opts),
    { timeoutMs: 120_000, signal: opts?.signal, onProgress: opts?.onProgress },
  );
}

export async function fetchRemoteMedia(
  runtime: BrowserRuntimeContext,
  deviceId: string,
  url: string,
  opts?: {
        thumbnail?: boolean;
        sha256?: string;
        cacheVersion?: string;
        maxBytes?: number;
        requireBoundedPreflight?: boolean;
        videoCompat?: FilePeerVideoCompat;
        signal?: AbortSignal;
      },
): Promise<{ url: string; mimeType: string; size: number; revoke?: () => void; expiresAt?: number }> {
  opts?.signal?.throwIfAborted();
  if (!runtime.isFollowerProxy()) {
    return runtime.runTrackedLeaderOp(() => runtime.controller.fetchRemoteMedia(deviceId, url, opts));
  }
  const useThumbnail = opts?.thumbnail !== false;
  const explicitMaxBytes =
    typeof opts?.maxBytes === 'number' && Number.isFinite(opts.maxBytes) && opts.maxBytes > 0
      ? opts.maxBytes
      : null;
  const effectiveVideoCompat = resolvePeerVideoCompat(deviceId, opts?.videoCompat);
  const baseThumbCacheKey = useThumbnail
    ? buildRemoteThumbCacheKey(deviceId, url, opts?.cacheVersion, opts?.sha256, effectiveVideoCompat)
    : null;
  if (baseThumbCacheKey) {
    const cached = remoteMediaCache.acquire(baseThumbCacheKey);
    if (cached) {
      if (explicitMaxBytes !== null && cached.entry.size > explicitMaxBytes) {
        cached.release();
        throw createMediaExceedsMaxBytesError(cached.entry.size, explicitMaxBytes);
      }
      if (cached.entry.revoke) {
        return {
          url: cached.entry.url,
          mimeType: cached.entry.mimeType,
          size: cached.entry.size,
          revoke: cached.release,
        };
      }
      cached.release();
      return {
        url: cached.entry.url,
        mimeType: cached.entry.mimeType,
        size: cached.entry.size,
      };
    }
  }
  const cacheKey =
    baseThumbCacheKey && explicitMaxBytes === null && !opts?.requireBoundedPreflight
      ? baseThumbCacheKey
      : null;
  const mediaScopeGen = runtime.mediaScopeGeneration;

  const rpcMethod = opts?.requireBoundedPreflight
    ? 'fetchRemoteMediaBlobBounded'
    : 'fetchRemoteMediaBlob';
  const proxyBlobFetch = async (signal?: AbortSignal) => {
    let transferred: { blob: Blob; mimeType: string; size: number };
    try {
      transferred = await runtime.runOrProxy(
        rpcMethod,
        [
          deviceId,
          url,
          {
            thumbnail: opts?.thumbnail,
            sha256: opts?.sha256,
            cacheVersion: opts?.cacheVersion,
            ...(opts?.maxBytes !== undefined ? { maxBytes: opts.maxBytes } : {}),
            ...(opts?.requireBoundedPreflight !== undefined
              ? { requireBoundedPreflight: opts.requireBoundedPreflight }
              : {}),
            ...(effectiveVideoCompat !== undefined ? { videoCompat: effectiveVideoCompat } : {}),
          },
        ],
        async () => {
          const res = await runtime.controller.fetchRemoteMedia(deviceId, url, {
            ...opts,
            videoCompat: effectiveVideoCompat,
            signal,
          });
          try {
            const fetched = await fetch(res.url, { signal });
            if (!fetched.ok) {
              throw new Error(`Failed to fetch remote media (${fetched.status})`);
            }
            const blob = await fetched.blob();
            return { blob, mimeType: res.mimeType, size: res.size };
          } finally {
            res.revoke?.();
          }
        },
        {
          timeoutMs:
            effectiveVideoCompat === 'mp4'
              ? REMOTE_MEDIA_VIDEO_COMPAT_RPC_TIMEOUT_MS
              : REMOTE_MEDIA_FETCH_RPC_TIMEOUT_MS,
          signal,
          retryOnFailover: true,
        },
      );
    } catch (error) {
      const code =
        error && typeof error === 'object' ? (error as { code?: unknown }).code : undefined;
      const msg = error instanceof Error ? error.message : String(error ?? '');
      if (
        opts?.requireBoundedPreflight &&
        (code === 'UNKNOWN_RPC' || /Unknown cross-tab RPC method/i.test(msg))
      ) {
        throw createMediaPreflightUnsupportedError();
      }
      throw error;
    }
    signal?.throwIfAborted();
    if (runtime.mediaScopeGeneration !== mediaScopeGen) {
      throw createRuntimeError('Session changed', { code: 'SESSION_CHANGED' });
    }
    const effectiveSize = Math.max(transferred.size, transferred.blob.size);
    if (explicitMaxBytes !== null && effectiveSize > explicitMaxBytes) {
      throw createMediaExceedsMaxBytesError(effectiveSize, explicitMaxBytes);
    }
    const objectUrl = URL.createObjectURL(transferred.blob);
    return {
      url: objectUrl,
      mimeType: transferred.mimeType,
      size: effectiveSize,
      revoke: () => URL.revokeObjectURL(objectUrl),
    };
  };

  if (cacheKey) {
    let flight = runtime.followerThumbInFlight.get(cacheKey);
    if (flight && flight.scopeGen !== mediaScopeGen) {
      flight = undefined;
    }
    if (!flight) {
      const controller = new AbortController();
      const created = {
        scopeGen: mediaScopeGen,
        controller,
        consumers: 0,
        settledHandle: null as { cloneLease: () => AcquiredRemoteMediaEntry; releaseBase: () => void } | null,
        promise: Promise.resolve(null as { cloneLease: () => AcquiredRemoteMediaEntry; releaseBase: () => void } | null),
      };
      created.promise = proxyBlobFetch(controller.signal)
        .then((entry) => {
          if (
            runtime.mediaScopeGeneration !== mediaScopeGen ||
            controller.signal.aborted ||
            created.consumers === 0
          ) {
            entry.revoke?.();
            return null;
          }
          const handle = remoteMediaCache.storeWithLeases(cacheKey, entry);
          created.settledHandle = handle;
          return handle;
        })
        .finally(() => {
          if (runtime.followerThumbInFlight.get(cacheKey) === created) {
            runtime.followerThumbInFlight.delete(cacheKey);
          }
        });
      created.promise.catch(() => undefined);
      runtime.followerThumbInFlight.set(cacheKey, created);
      flight = created;
    }

    const activeFlight = flight;
    activeFlight.consumers += 1;
    let left = false;
    const leave = () => {
      if (left) return;
      left = true;
      activeFlight.consumers = Math.max(0, activeFlight.consumers - 1);
      if (activeFlight.consumers === 0) {
        if (runtime.followerThumbInFlight.get(cacheKey) === activeFlight) {
          runtime.followerThumbInFlight.delete(cacheKey);
        }
        if (activeFlight.settledHandle) {
          const handle = activeFlight.settledHandle;
          activeFlight.settledHandle = null;
          handle.releaseBase();
        } else {
          activeFlight.controller.abort(
            opts?.signal?.reason ?? new DOMException('Aborted', 'AbortError'),
          );
        }
      }
    };

    const acquired = await new Promise<AcquiredRemoteMediaEntry>((resolve, reject) => {
      const signal = opts?.signal;
      if (signal?.aborted) {
        leave();
        reject(signal.reason ?? new DOMException('Aborted', 'AbortError'));
        return;
      }
      const onAbort = () => {
        leave();
        reject(signal?.reason ?? new DOMException('Aborted', 'AbortError'));
      };
      signal?.addEventListener('abort', onAbort, { once: true });
      activeFlight.promise.then(
        (handle) => {
          signal?.removeEventListener('abort', onAbort);
          if (signal?.aborted) {
            leave();
            reject(signal.reason ?? new DOMException('Aborted', 'AbortError'));
            return;
          }
          if (!handle || runtime.mediaScopeGeneration !== mediaScopeGen) {
            leave();
            reject(
              runtime.mediaScopeGeneration !== mediaScopeGen
                ? createRuntimeError('Session changed', { code: 'SESSION_CHANGED' })
                : new DOMException('Aborted', 'AbortError'),
            );
            return;
          }
          const lease = handle.cloneLease();
          leave();
          resolve(lease);
        },
        (error) => {
          signal?.removeEventListener('abort', onAbort);
          leave();
          reject(error);
        },
      );
    });

    if (opts?.signal?.aborted || runtime.mediaScopeGeneration !== mediaScopeGen) {
      acquired.release();
      opts?.signal?.throwIfAborted();
      throw createRuntimeError('Session changed', { code: 'SESSION_CHANGED' });
    }

    if (acquired.entry.revoke) {
      return {
        url: acquired.entry.url,
        mimeType: acquired.entry.mimeType,
        size: acquired.entry.size,
        revoke: acquired.release,
      };
    }
    acquired.release();
    return {
      url: acquired.entry.url,
      mimeType: acquired.entry.mimeType,
      size: acquired.entry.size,
    };
  }

  return proxyBlobFetch(opts?.signal);
}
