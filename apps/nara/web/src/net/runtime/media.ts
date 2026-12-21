import type { FilePeerVideoCompat } from '@cindy/device-link';
import { resolvePeerVideoCompat } from '../../videoCompat';
import {
  REMOTE_MEDIA_FETCH_RPC_TIMEOUT_MS,
  REMOTE_MEDIA_VIDEO_COMPAT_RPC_TIMEOUT_MS,
} from './constants';
import type { BrowserRuntimeContext } from './context';
import { createRuntimeError } from './helpers';
import {
  buddyAvatarCache,
  decodeDataUrlToImageBytes,
  extractAvatarImageBytes,
  isManagedBlobAvatarUrl,
  type CachedAvatarMedia,
} from '../avatarCache';
import { MAX_SINGLE_AVATAR_BYTES } from '../localCache';
import {
  buildRemoteThumbCacheKey,
  createMediaExceedsMaxBytesError,
  createMediaPreflightUnsupportedError,
  remoteMediaCache,
  type AcquiredRemoteMediaEntry,
} from '../browserMedia';
import type { NaraSerializedAttachment } from '../../attachments';

function resolveActiveAvatarScope(runtime: BrowserRuntimeContext): string | null {
  return runtime.activeScope ?? (typeof runtime.getCurrentScope === 'function' ? runtime.getCurrentScope() : null);
}

function isDeviceDeletedSince(
  runtime: BrowserRuntimeContext,
  deviceId: string,
  startDeleteEpoch: number,
): boolean {
  return Boolean(deviceId && (runtime.recentDeletes?.get(deviceId) ?? 0) > startDeleteEpoch);
}

function isAvatarScopeStillCurrent(
  runtime: BrowserRuntimeContext,
  scope: string,
  scopeGen: number,
  mediaGen: number,
  deviceId?: string,
  startDeleteEpoch?: number,
): boolean {
  return (
    !runtime.disposed &&
    runtime.scopeGeneration === scopeGen &&
    runtime.mediaScopeGeneration === mediaGen &&
    resolveActiveAvatarScope(runtime) === scope &&
    !(
      deviceId &&
      startDeleteEpoch !== undefined &&
      isDeviceDeletedSince(runtime, deviceId, startDeleteEpoch)
    )
  );
}

function persistAvatarBytes(
  runtime: BrowserRuntimeContext,
  scope: string,
  scopeGen: number,
  mediaGen: number,
  deleteEpoch: number,
  deviceId: string,
  url: string,
  extracted: { bytes: ArrayBuffer; mimeType: string },
): void {
  if (!isAvatarScopeStillCurrent(runtime, scope, scopeGen, mediaGen, deviceId, deleteEpoch)) return;
  buddyAvatarCache.setScope(scope);
  buddyAvatarCache.storeBytes(scope, deviceId, url, extracted.bytes, extracted.mimeType);
  if (typeof runtime.localCache?.putAvatarBlob === 'function') {
    void runtime.localCache.putAvatarBlob(scope, deviceId, url, extracted);
  }
}

function captureFetchedAvatarResult(
  runtime: BrowserRuntimeContext,
  scope: string | null,
  scopeGen: number,
  mediaGen: number,
  deleteEpoch: number,
  deviceId: string,
  url: string,
  res: { url: string; mimeType: string; size: number; revoke?: () => void; expiresAt?: number },
): { url: string; mimeType: string; size: number; revoke?: () => void; expiresAt?: number } {
  if (!scope || !isAvatarScopeStillCurrent(runtime, scope, scopeGen, mediaGen, deviceId, deleteEpoch)) {
    return res;
  }
  if (buddyAvatarCache.peek(deviceId, url)) {
    return res;
  }
  if (res.url.startsWith('data:')) {
    const decoded = decodeDataUrlToImageBytes(res.url);
    if (decoded) {
      persistAvatarBytes(runtime, scope, scopeGen, mediaGen, deleteEpoch, deviceId, url, decoded);
    }
    return res;
  }
  const persistKey = `${scope}::${deviceId}::${url}`;
  if (runtime.inFlightAvatarPersists?.has(persistKey)) {
    return res;
  }
  runtime.inFlightAvatarPersists?.add(persistKey);
  let callerReleased = false;
  let captureDone = false;
  const origRevoke = res.revoke;
  const maybeRevoke = () => {
    if (callerReleased && captureDone) {
      origRevoke?.();
    }
  };
  void extractAvatarImageBytes(res)
    .then((extracted) => {
      if (extracted) {
        persistAvatarBytes(runtime, scope, scopeGen, mediaGen, deleteEpoch, deviceId, url, extracted);
      }
    })
    .finally(() => {
      runtime.inFlightAvatarPersists?.delete(persistKey);
      captureDone = true;
      maybeRevoke();
    });
  if (!origRevoke) return res;
  return {
    ...res,
    revoke: () => {
      if (callerReleased) return;
      callerReleased = true;
      maybeRevoke();
    },
  };
}

export async function loadCachedAvatar(
  runtime: BrowserRuntimeContext,
  deviceId: string,
  url: string,
): Promise<CachedAvatarMedia | null> {
  if (!deviceId || !isManagedBlobAvatarUrl(url)) return null;
  const memHit = buddyAvatarCache.peek(deviceId, url);
  if (memHit) return memHit;
  const scope = resolveActiveAvatarScope(runtime);
  if (!scope || typeof runtime.localCache?.getAvatarBlob !== 'function') return null;
  const flightKey = `${scope}::${deviceId}::${url}`;
  const existing = runtime.inFlightAvatarCacheLoads?.get(flightKey);
  if (existing) return existing;
  const startScopeGen = runtime.scopeGeneration;
  const startMediaGen = runtime.mediaScopeGeneration;
  const startDeleteEpoch = runtime.deleteEpoch ?? 0;
  const promise = runtime.localCache
    .getAvatarBlob(scope, deviceId, url)
    .then((entry) => {
      if (
        !entry ||
        !isAvatarScopeStillCurrent(runtime, scope, startScopeGen, startMediaGen, deviceId, startDeleteEpoch)
      ) {
        return null;
      }
      buddyAvatarCache.setScope(scope);
      return buddyAvatarCache.storeBytes(
        scope,
        entry.deviceId,
        entry.url,
        entry.bytes,
        entry.mimeType,
        entry.lastAccessedAt,
      );
    })
    .catch(() => null)
    .finally(() => {
      if (runtime.inFlightAvatarCacheLoads?.get(flightKey) === promise) {
        runtime.inFlightAvatarCacheLoads.delete(flightKey);
      }
    });
  runtime.inFlightAvatarCacheLoads?.set(flightKey, promise);
  return promise;
}

export async function invalidateCachedAvatar(
  runtime: BrowserRuntimeContext,
  deviceId: string,
  url: string,
): Promise<void> {
  if (!deviceId || !url) return;
  buddyAvatarCache.delete(deviceId, url);
  remoteMediaCache.delete(buildRemoteThumbCacheKey(deviceId, url));
  const scope = resolveActiveAvatarScope(runtime);
  if (scope && typeof runtime.localCache?.deleteAvatarBlob === 'function') {
    await runtime.localCache.deleteAvatarBlob(scope, deviceId, url).catch(() => false);
  }
}

export async function touchCachedAvatar(
  runtime: BrowserRuntimeContext,
  deviceId: string,
  url: string,
): Promise<void> {
  if (!deviceId || !isManagedBlobAvatarUrl(url)) return;
  const scope = resolveActiveAvatarScope(runtime);
  if (!scope || typeof runtime.localCache?.touchAvatarAccess !== 'function') return;
  const startDeleteEpoch = runtime.deleteEpoch ?? 0;
  if (isDeviceDeletedSince(runtime, deviceId, startDeleteEpoch)) return;
  await runtime.localCache.touchAvatarAccess(scope, deviceId, url).catch(() => false);
}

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
        persistAvatar?: boolean;
        signal?: AbortSignal;
      },
): Promise<{ url: string; mimeType: string; size: number; revoke?: () => void; expiresAt?: number }> {
  opts?.signal?.throwIfAborted();
  const useThumbnail = opts?.thumbnail !== false;
  const explicitMaxBytes =
    typeof opts?.maxBytes === 'number' && Number.isFinite(opts.maxBytes) && opts.maxBytes > 0
      ? opts.maxBytes
      : null;
  const shouldPersistAvatar =
    opts?.persistAvatar === true &&
    useThumbnail &&
    explicitMaxBytes === null &&
    !opts?.requireBoundedPreflight &&
    isManagedBlobAvatarUrl(url);
  const avatarScope = shouldPersistAvatar ? resolveActiveAvatarScope(runtime) : null;
  const avatarScopeGen = runtime.scopeGeneration;
  const avatarMediaGen = runtime.mediaScopeGeneration;
  const avatarDeleteEpoch = runtime.deleteEpoch ?? 0;

  if (shouldPersistAvatar) {
    let leasedAvatar =
      typeof buddyAvatarCache.acquire === 'function'
        ? buddyAvatarCache.acquire(deviceId, url)
        : null;
    if (!leasedAvatar) {
      const loaded = await loadCachedAvatar(runtime, deviceId, url);
      opts?.signal?.throwIfAborted();
      if (
        avatarScope !== null &&
        !isAvatarScopeStillCurrent(
          runtime,
          avatarScope,
          avatarScopeGen,
          avatarMediaGen,
          deviceId,
          avatarDeleteEpoch,
        )
      ) {
        throw createRuntimeError('Session changed', { code: 'SESSION_CHANGED' });
      }
      if (loaded) {
        leasedAvatar =
          typeof buddyAvatarCache.acquire === 'function'
            ? buddyAvatarCache.acquire(deviceId, url)
            : null;
        if (!leasedAvatar) {
          return loaded;
        }
      }
    }
    if (leasedAvatar) {
      return {
        url: leasedAvatar.url,
        mimeType: leasedAvatar.mimeType,
        size: leasedAvatar.size,
        revoke: leasedAvatar.release,
      };
    }
  }

  if (!runtime.isFollowerProxy()) {
    const res = await runtime.runTrackedLeaderOp(() =>
      runtime.controller.fetchRemoteMedia(deviceId, url, opts),
    );
    if (shouldPersistAvatar) {
      return captureFetchedAvatarResult(
        runtime,
        avatarScope,
        avatarScopeGen,
        avatarMediaGen,
        avatarDeleteEpoch,
        deviceId,
        url,
        res,
      );
    }
    return res;
  }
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
        const leasedResult = {
          url: cached.entry.url,
          mimeType: cached.entry.mimeType,
          size: cached.entry.size,
          revoke: cached.release,
        };
        return shouldPersistAvatar
          ? captureFetchedAvatarResult(
              runtime,
              avatarScope,
              avatarScopeGen,
              avatarMediaGen,
              avatarDeleteEpoch,
              deviceId,
              url,
              leasedResult,
            )
          : leasedResult;
      }
      cached.release();
      const staticResult = {
        url: cached.entry.url,
        mimeType: cached.entry.mimeType,
        size: cached.entry.size,
      };
      return shouldPersistAvatar
        ? captureFetchedAvatarResult(
            runtime,
            avatarScope,
            avatarScopeGen,
            avatarMediaGen,
            avatarDeleteEpoch,
            deviceId,
            url,
            staticResult,
          )
        : staticResult;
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
    if (
      shouldPersistAvatar &&
      avatarScope &&
      transferred.blob.size > 0 &&
      transferred.blob.size <= MAX_SINGLE_AVATAR_BYTES
    ) {
      const persistKey = `${avatarScope}::${deviceId}::${url}`;
      if (!runtime.inFlightAvatarPersists?.has(persistKey)) {
        runtime.inFlightAvatarPersists?.add(persistKey);
        void transferred.blob
          .arrayBuffer()
          .then((bytes) => {
            if (bytes.byteLength > 0) {
              persistAvatarBytes(
                runtime,
                avatarScope,
                avatarScopeGen,
                mediaScopeGen,
                avatarDeleteEpoch,
                deviceId,
                url,
                { bytes, mimeType: transferred.mimeType || transferred.blob.type || 'image/webp' },
              );
            }
          })
          .catch(() => undefined)
          .finally(() => {
            runtime.inFlightAvatarPersists?.delete(persistKey);
          });
      }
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
      const leasedResult = {
        url: acquired.entry.url,
        mimeType: acquired.entry.mimeType,
        size: acquired.entry.size,
        revoke: acquired.release,
      };
      return shouldPersistAvatar
        ? captureFetchedAvatarResult(
            runtime,
            avatarScope,
            avatarScopeGen,
            avatarMediaGen,
            avatarDeleteEpoch,
            deviceId,
            url,
            leasedResult,
          )
        : leasedResult;
    }
    acquired.release();
    const staticResult = {
      url: acquired.entry.url,
      mimeType: acquired.entry.mimeType,
      size: acquired.entry.size,
    };
    return shouldPersistAvatar
      ? captureFetchedAvatarResult(
          runtime,
          avatarScope,
          avatarScopeGen,
          avatarMediaGen,
          avatarDeleteEpoch,
          deviceId,
          url,
          staticResult,
        )
      : staticResult;
  }

  return proxyBlobFetch(opts?.signal);
}
