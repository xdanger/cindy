import { getOrCreateShellSingleton } from '../shellHost';
import { base64ToUint8Array, uint8ArrayToBase64 } from './browserCrypto';
import { MAX_SINGLE_AVATAR_BYTES } from './localCache';

export const MANAGED_BLOB_AVATAR_RE = /^cindy-media:\/\/blobs\/[0-9a-f]{64}\.(?:png|jpe?g|webp|gif)$/;

const IMAGE_MIME_RE = /^image\/[a-z0-9.+-]+$/i;
const MAX_MEMORY_AVATARS = 256;
const MEMORY_TOUCH_THROTTLE_MS = 60_000;
const CAPTURE_WARN_THROTTLE_MS = 60_000;
const MAX_WARN_KEYS = 32;
const captureWarnTimestamps = new Map<string, number>();

function isAbortLikeError(error: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted) return true;
  if (!error || typeof error !== 'object') return false;
  const name = (error as { name?: unknown }).name;
  return name === 'AbortError';
}

function classifyCaptureErrorCode(error: unknown): string {
  if (error instanceof TypeError) return 'NETWORK_OR_CORS';
  if (error instanceof DOMException && error.name) {
    return error.name.replace(/[^A-Za-z0-9_]/g, '_').toUpperCase().slice(0, 32) || 'DOM_ERROR';
  }
  if (error instanceof Error && error.name) {
    return error.name.replace(/[^A-Za-z0-9_]/g, '_').toUpperCase().slice(0, 32) || 'ERROR';
  }
  return 'UNKNOWN_ERROR';
}

function warnAvatarCaptureFallback(
  stage: 'http' | 'mime' | 'read' | 'fetch',
  code: string,
  now = Date.now(),
): void {
  const key = `${stage}:${code}`;
  const last = captureWarnTimestamps.get(key);
  if (last !== undefined && now - last < CAPTURE_WARN_THROTTLE_MS) return;
  captureWarnTimestamps.delete(key);
  captureWarnTimestamps.set(key, now);
  if (captureWarnTimestamps.size > MAX_WARN_KEYS) {
    const oldest = captureWarnTimestamps.keys().next().value;
    if (oldest !== undefined) captureWarnTimestamps.delete(oldest);
  }
  console.warn('[nara-avatar-cache] avatar_cache_capture fallback', {
    op: 'avatar_cache_capture',
    stage,
    code,
  });
}

export function resetAvatarCaptureWarningThrottleForTest(): void {
  captureWarnTimestamps.clear();
}

export interface CachedAvatarMedia {
  url: string;
  mimeType: string;
  size: number;
}

interface StoredAvatarMemoryEntry extends CachedAvatarMedia {
  deviceId: string;
  managedUrl: string;
  lastTouchedAt: number;
  pins: number;
  evicted: boolean;
  revoked: boolean;
  revoke?: () => void;
}

export interface AcquiredAvatarMedia extends CachedAvatarMedia {
  isActive: () => boolean;
  release: () => void;
}

export function isManagedBlobAvatarUrl(url: string | null | undefined): boolean {
  return typeof url === 'string' && MANAGED_BLOB_AVATAR_RE.test(url.trim());
}

export function buildAvatarMemoryKey(deviceId: string, managedUrl: string): string {
  return `${deviceId.trim()}::${managedUrl.trim()}`;
}

function normalizeImageMime(mimeType: string | null | undefined): string | null {
  if (typeof mimeType !== 'string') return null;
  const base = mimeType.split(';')[0]?.trim().toLowerCase() ?? '';
  return IMAGE_MIME_RE.test(base) ? base : null;
}

function copyToArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy.buffer;
}

export function decodeDataUrlToImageBytes(
  dataUrl: string,
): { bytes: ArrayBuffer; mimeType: string } | null {
  const comma = dataUrl.indexOf(',');
  if (comma < 0 || !dataUrl.slice(0, 5).toLowerCase().startsWith('data:')) return null;
  const meta = dataUrl.slice(5, comma);
  const payload = dataUrl.slice(comma + 1);
  const parts = meta.split(';').map((part) => part.trim());
  const mimeType = normalizeImageMime(parts[0]);
  if (!mimeType || !payload) return null;
  const isBase64 = parts.slice(1).some((part) => part.toLowerCase() === 'base64');
  if (isBase64) {
    const compactLen = payload.replace(/\s+/g, '').length;
    if (Math.floor((compactLen * 3) / 4) - 2 > MAX_SINGLE_AVATAR_BYTES) return null;
  } else if (payload.length > MAX_SINGLE_AVATAR_BYTES * 3) {
    return null;
  }
  try {
    let bytes: Uint8Array;
    if (isBase64) {
      bytes = base64ToUint8Array(payload);
    } else {
      const decoded = decodeURIComponent(payload);
      bytes = new TextEncoder().encode(decoded);
    }
    if (bytes.byteLength <= 0 || bytes.byteLength > MAX_SINGLE_AVATAR_BYTES) return null;
    return { bytes: copyToArrayBuffer(bytes), mimeType };
  } catch {
    return null;
  }
}

async function readBoundedResponseBytes(
  response: Response,
  maxBytes: number,
): Promise<ArrayBuffer | null> {
  const contentLengthHeader = response.headers.get('content-length');
  if (contentLengthHeader !== null) {
    const declared = Number(contentLengthHeader);
    if (Number.isFinite(declared) && declared > maxBytes) {
      await response.body?.cancel().catch(() => undefined);
      return null;
    }
  }
  if (!response.body || typeof response.body.getReader !== 'function') {
    const buffer = await response.arrayBuffer();
    return buffer.byteLength > 0 && buffer.byteLength <= maxBytes ? buffer : null;
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined);
        return null;
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  if (total <= 0) return null;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out.buffer;
}

export async function extractAvatarImageBytes(
  res: { url: string; mimeType: string; size?: number },
  opts?: { signal?: AbortSignal },
): Promise<{ bytes: ArrayBuffer; mimeType: string } | null> {
  if (!res.url) return null;
  if (typeof res.size === 'number' && Number.isFinite(res.size) && res.size > MAX_SINGLE_AVATAR_BYTES) {
    return null;
  }
  if (res.url.startsWith('data:')) {
    return decodeDataUrlToImageBytes(res.url);
  }
  if (!res.url.startsWith('blob:') && !res.url.startsWith('https://')) {
    return null;
  }
  if (typeof fetch !== 'function') return null;
  try {
    const response = await fetch(res.url, {
      signal: opts?.signal,
      credentials: 'omit',
      referrerPolicy: 'no-referrer',
    });
    if (!response.ok) {
      warnAvatarCaptureFallback('http', `HTTP_${response.status}`);
      return null;
    }
    const mimeType =
      normalizeImageMime(response.headers.get('content-type')) ??
      normalizeImageMime(res.mimeType);
    if (!mimeType) {
      await response.body?.cancel().catch(() => undefined);
      warnAvatarCaptureFallback('mime', 'UNSUPPORTED_MIME');
      return null;
    }
    const buffer = await readBoundedResponseBytes(response, MAX_SINGLE_AVATAR_BYTES);
    if (!buffer) {
      warnAvatarCaptureFallback('read', 'OVERSIZED_OR_EMPTY');
      return null;
    }
    return { bytes: buffer, mimeType };
  } catch (error) {
    if (!isAbortLikeError(error, opts?.signal)) {
      warnAvatarCaptureFallback('fetch', classifyCaptureErrorCode(error));
    }
    return null;
  }
}

function createRenderableAvatarUrl(
  bytes: ArrayBuffer,
  mimeType: string,
): { url: string; revoke?: () => void } | null {
  if (typeof URL !== 'undefined' && typeof URL.createObjectURL === 'function' && typeof Blob !== 'undefined') {
    const blob = new Blob([bytes], { type: mimeType });
    const objectUrl = URL.createObjectURL(blob);
    return {
      url: objectUrl,
      revoke: () => {
        if (typeof URL !== 'undefined' && typeof URL.revokeObjectURL === 'function') {
          URL.revokeObjectURL(objectUrl);
        }
      },
    };
  }
  try {
    const b64 = uint8ArrayToBase64(new Uint8Array(bytes));
    return { url: `data:${mimeType};base64,${b64}` };
  } catch {
    return null;
  }
}

export class BuddyAvatarMemoryCache {
  private activeScope: string | null = null;
  private hydratedScope: string | null = null;
  private readonly entries = new Map<string, StoredAvatarMemoryEntry>();
  private readonly pinnedEvicted = new Set<StoredAvatarMemoryEntry>();
  private readonly listeners = new Set<() => void>();
  private readonly keyListeners = new Map<string, Set<() => void>>();
  private version = 0;

  getActiveScope(): string | null {
    return this.activeScope;
  }

  isScopeHydrated(scope: string | null): boolean {
    return scope !== null && this.activeScope === scope && this.hydratedScope === scope;
  }

  getSnapshot = (): number => this.version;

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  subscribeKey(deviceId: string, managedUrl: string, listener: () => void): () => void {
    const key = buildAvatarMemoryKey(deviceId, managedUrl);
    let bucket = this.keyListeners.get(key);
    if (!bucket) {
      bucket = new Set();
      this.keyListeners.set(key, bucket);
    }
    bucket.add(listener);
    return () => {
      const current = this.keyListeners.get(key);
      if (!current) return;
      current.delete(listener);
      if (current.size === 0) {
        this.keyListeners.delete(key);
      }
    };
  }

  setScope(scope: string | null): void {
    const normalized = scope?.trim() || null;
    if (normalized === this.activeScope) return;
    this.revokeAll();
    this.activeScope = normalized;
    this.hydratedScope = null;
    this.notifyAll();
  }

  markScopeHydrated(scope: string): void {
    if (this.activeScope !== scope || this.hydratedScope === scope) return;
    this.hydratedScope = scope;
    this.notifyAll();
  }

  peek(deviceId: string, managedUrl: string): CachedAvatarMedia | null {
    const key = buildAvatarMemoryKey(deviceId, managedUrl);
    const entry = this.entries.get(key);
    return entry ? { url: entry.url, mimeType: entry.mimeType, size: entry.size } : null;
  }

  acquire(deviceId: string, managedUrl: string): AcquiredAvatarMedia | null {
    const key = buildAvatarMemoryKey(deviceId, managedUrl);
    const entry = this.entries.get(key);
    if (!entry) return null;
    entry.pins += 1;
    let released = false;
    return {
      url: entry.url,
      mimeType: entry.mimeType,
      size: entry.size,
      isActive: () => !entry.revoked,
      release: () => {
        if (released) return;
        released = true;
        entry.pins = Math.max(0, entry.pins - 1);
        this.revokeIfUnpinned(entry);
      },
    };
  }

  storeBytes(
    scope: string,
    deviceId: string,
    managedUrl: string,
    bytes: ArrayBuffer,
    mimeType: string,
    lastAccessedAt = Date.now(),
  ): CachedAvatarMedia | null {
    const trimmedDeviceId = deviceId.trim();
    const trimmedUrl = managedUrl.trim();
    const normalizedMime = normalizeImageMime(mimeType);
    if (
      !scope ||
      scope !== this.activeScope ||
      !trimmedDeviceId ||
      !trimmedUrl ||
      !normalizedMime ||
      bytes.byteLength <= 0 ||
      bytes.byteLength > MAX_SINGLE_AVATAR_BYTES
    ) {
      return null;
    }
    const key = buildAvatarMemoryKey(trimmedDeviceId, trimmedUrl);
    const existing = this.entries.get(key);
    if (existing) {
      this.entries.delete(key);
      this.entries.set(key, existing);
      return { url: existing.url, mimeType: existing.mimeType, size: existing.size };
    }
    const created = createRenderableAvatarUrl(bytes, normalizedMime);
    if (!created) return null;
    const entry: StoredAvatarMemoryEntry = {
      deviceId: trimmedDeviceId,
      managedUrl: trimmedUrl,
      url: created.url,
      mimeType: normalizedMime,
      size: bytes.byteLength,
      lastTouchedAt: Number.isFinite(lastAccessedAt) ? lastAccessedAt : 0,
      pins: 0,
      evicted: false,
      revoked: false,
      revoke: created.revoke,
    };
    this.entries.set(key, entry);
    const evictedKeys: string[] = [];
    while (this.entries.size > MAX_MEMORY_AVATARS) {
      const oldestKey = this.entries.keys().next().value;
      if (!oldestKey) break;
      const oldest = this.entries.get(oldestKey);
      this.entries.delete(oldestKey);
      if (oldest) {
        oldest.evicted = true;
        if (oldest.pins > 0) {
          this.pinnedEvicted.add(oldest);
        } else {
          this.revokeEntry(oldest);
        }
        evictedKeys.push(oldestKey);
      }
    }
    this.notifyKeys([key, ...evictedKeys]);
    return { url: entry.url, mimeType: entry.mimeType, size: entry.size };
  }

  markAccessIfDue(deviceId: string, managedUrl: string, now = Date.now()): boolean {
    const key = buildAvatarMemoryKey(deviceId, managedUrl);
    const entry = this.entries.get(key);
    if (!entry) return false;
    if (now - entry.lastTouchedAt < MEMORY_TOUCH_THROTTLE_MS) return false;
    entry.lastTouchedAt = now;
    this.entries.delete(key);
    this.entries.set(key, entry);
    return true;
  }

  delete(deviceId: string, managedUrl: string): boolean {
    const key = buildAvatarMemoryKey(deviceId, managedUrl);
    const prev = this.entries.get(key);
    if (!prev) return false;
    this.entries.delete(key);
    prev.evicted = true;
    this.revokeEntry(prev);
    this.notifyKeys([key]);
    return true;
  }

  deleteForDevice(deviceId: string): boolean {
    const trimmed = deviceId.trim();
    if (!trimmed) return false;
    const removedKeys: string[] = [];
    for (const [key, entry] of [...this.entries.entries()]) {
      if (entry.deviceId !== trimmed) continue;
      this.entries.delete(key);
      entry.evicted = true;
      this.revokeEntry(entry);
      removedKeys.push(key);
    }
    for (const entry of [...this.pinnedEvicted]) {
      if (entry.deviceId !== trimmed) continue;
      this.pinnedEvicted.delete(entry);
      this.revokeEntry(entry);
    }
    if (removedKeys.length > 0) this.notifyKeys(removedKeys);
    return removedKeys.length > 0;
  }

  clear(): void {
    const hadState =
      this.entries.size > 0 ||
      this.pinnedEvicted.size > 0 ||
      this.activeScope !== null ||
      this.hydratedScope !== null;
    this.revokeAll();
    this.activeScope = null;
    this.hydratedScope = null;
    if (hadState) this.notifyAll();
  }

  private revokeEntry(entry: StoredAvatarMemoryEntry): void {
    this.pinnedEvicted.delete(entry);
    if (!entry.revoked) {
      entry.revoked = true;
      entry.revoke?.();
    }
  }

  private revokeIfUnpinned(entry: StoredAvatarMemoryEntry): void {
    if (entry.pins <= 0 && entry.evicted) {
      this.revokeEntry(entry);
    }
  }

  private revokeAll(): void {
    for (const entry of this.entries.values()) {
      entry.evicted = true;
      this.revokeEntry(entry);
    }
    this.entries.clear();
    for (const entry of [...this.pinnedEvicted]) {
      this.revokeEntry(entry);
    }
    this.pinnedEvicted.clear();
  }

  private notifyKeys(keys: readonly string[]): void {
    this.version += 1;
    const notified = new Set<() => void>();
    for (const key of keys) {
      for (const listener of [...(this.keyListeners.get(key) ?? [])]) {
        if (notified.has(listener)) continue;
        notified.add(listener);
        try {
          listener();
        } catch {}
      }
    }
    for (const listener of [...this.listeners]) {
      if (notified.has(listener)) continue;
      try {
        listener();
      } catch {}
    }
  }

  private notifyAll(): void {
    this.version += 1;
    const notified = new Set<() => void>();
    for (const bucket of [...this.keyListeners.values()]) {
      for (const listener of [...bucket]) {
        if (notified.has(listener)) continue;
        notified.add(listener);
        try {
          listener();
        } catch {}
      }
    }
    for (const listener of [...this.listeners]) {
      if (notified.has(listener)) continue;
      try {
        listener();
      } catch {}
    }
  }
}

export const buddyAvatarCache = getOrCreateShellSingleton(
  'buddyAvatarCache',
  () => new BuddyAvatarMemoryCache(),
) as BuddyAvatarMemoryCache;
