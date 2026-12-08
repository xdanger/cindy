/**
 * Thin Cloudflare Worker edge proxy for Nara (`runcindy.com`).
 *
 * Security & privacy invariants:
 * - Never holds user private keys, refresh tokens, or decrypted session transcripts.
 * - Strictly proxies ONLY to the allowlisted official Cindy endpoints (`cn` / `global`).
 * - WebSocket connections use a 30s `HttpOnly; SameSite=Strict` cookie ticket to attach
 *   the upstream `Authorization` header, then pass the upgraded WebSocket straight through
 *   so encrypted Agent-Net frames flow untouched with zero Worker duration cost.
 * - Dedicated `nara-drafts` R2 bucket stores only temporary unsent attachment binaries,
 *   while per-membership `DraftSyncHub` SQLite Durable Objects coordinate real-time
 *   cross-browser text/metadata draft sync over hibernated WebSockets (deleted on send/clear,
 *   auto-expired after 7 days).
 */
export {
  DraftSyncHub,
  type DraftSyncDurableObjectState,
  type DraftSyncHubEnv,
  type DraftSyncNewThreadRecord,
  type DraftSyncSnapshot,
  type DraftSyncThreadRecord,
  type DraftSyncWebSocket,
} from './draftSyncHub';

export type ProxyRegion = 'cn' | 'global';
export type ProxyService = 'auth' | 'device-link' | 'agent-net';

export const UPSTREAM_ORIGINS: Readonly<Record<ProxyRegion, Readonly<Record<ProxyService, string>>>> = {
  cn: {
    auth: 'https://auth.cindy.com.cn',
    'device-link': 'https://device-link.cindy.com.cn',
    'agent-net': 'https://agent-net.cindy.com.cn',
  },
  global: {
    auth: 'https://auth.cindy.app',
    'device-link': 'https://device-link.cindy.app',
    'agent-net': 'https://agent-net.cindy.app',
  },
};

export interface DiagnosticsR2Bucket {
  put(
    key: string,
    value: string | ArrayBuffer | ArrayBufferView | ReadableStream,
    options?: {
      httpMetadata?: { contentType?: string };
      customMetadata?: Record<string, string>;
    },
  ): Promise<unknown>;
}

export interface DraftsR2Object {
  body: ReadableStream | null;
  size: number;
  etag?: string;
  httpMetadata?: { contentType?: string };
  customMetadata?: Record<string, string>;
  text(): Promise<string>;
}

export interface DraftsR2Conditional {
  etagMatches?: string;
  etagDoesNotMatch?: string;
}

export interface DraftsR2ListResult {
  objects: ReadonlyArray<{ key: string; size: number }>;
  truncated: boolean;
  cursor?: string;
}

export interface DraftsR2Bucket {
  get(key: string): Promise<DraftsR2Object | null>;
  head?(key: string): Promise<{ size: number; etag?: string } | null>;
  list?(options?: { prefix?: string; cursor?: string; limit?: number }): Promise<DraftsR2ListResult>;
  put(
    key: string,
    value: string | ArrayBuffer | ArrayBufferView | ReadableStream,
    options?: {
      httpMetadata?: { contentType?: string };
      customMetadata?: Record<string, string>;
      onlyIf?: DraftsR2Conditional;
    },
  ): Promise<unknown | null>;
  delete(keys: string | string[]): Promise<unknown>;
}

export interface DraftSyncHubStub {
  fetch(request: Request): Promise<Response>;
}

export interface DraftSyncHubNamespace {
  idFromName(name: string): unknown;
  get(id: unknown): DraftSyncHubStub;
}

export interface WorkerEnv {
  ASSETS?: {
    fetch(request: Request): Promise<Response>;
  };
  /** R2 bucket storing opt-in redacted web diagnostics NDJSON batches (`nara-diagnostics`). */
  DIAGNOSTICS_BUCKET?: DiagnosticsR2Bucket;
  /** R2 bucket storing temporary unsent cross-browser draft attachment blobs (`nara-drafts`). */
  DRAFTS_BUCKET?: DraftsR2Bucket;
  /** Per-membership SQLite Durable Object coordinating real-time cross-browser draft sync. */
  DRAFT_SYNC_HUB?: DraftSyncHubNamespace;
  /** Cloudflare Workers native edge rate limiter binding (enforced across isolates per PoP). */
  TURN_RATE_LIMITER?: {
    limit(options: { key: string }): Promise<{ success: boolean }>;
  };
  /** Edge rate limiter for opt-in web diagnostics ingestion. */
  DIAGNOSTICS_RATE_LIMITER?: {
    limit(options: { key: string }): Promise<{ success: boolean }>;
  };
  /** Edge rate limiter for cross-browser new-thread draft sync. */
  DRAFTS_RATE_LIMITER?: {
    limit(options: { key: string }): Promise<{ success: boolean }>;
  };
  /** Optional Cloudflare Realtime TURN Key ID (Phase 3 Anycast TURN). */
  CF_TURN_TOKEN_ID?: string;
  /** Optional Cloudflare Realtime TURN Key API Token (Phase 3 Anycast TURN). */
  CF_TURN_API_TOKEN?: string;
}

const DEFAULT_STUN_ICE_SERVERS = [{ urls: ['stun:stun.cloudflare.com:3478'] }];
const TURN_CREDENTIAL_TTL_SECONDS = 3600;
const TURN_CACHE_MIN_REMAINING_SECONDS = 300;
const TURN_MAX_MINTS_PER_HOUR = 6;
const TURN_MINT_WINDOW_MS = 60 * 60 * 1000;
const TURN_MAX_REQUESTS_PER_WINDOW = 20;
const TURN_REQUEST_WINDOW_MS = 10 * 60 * 1000;
const TURN_LIMITER_MAX_ENTRIES = 2_000;
const CF_TURN_API_ORIGIN = 'https://rtc.live.cloudflare.com';

export interface TurnCredentialLimiterOptions {
  now?: () => number;
  maxMintsPerWindow?: number;
  mintWindowMs?: number;
  maxRequestsPerWindow?: number;
  requestWindowMs?: number;
  maxEntries?: number;
}

export interface TurnCredentialLimiter {
  checkRequest(tokenKey: string): { allowed: boolean; retryAfterSec?: number };
  getCached(accountKey: string): { iceServers: unknown[]; ttlSeconds: number } | null;
  tryConsumeMint(accountKey: string): { allowed: boolean; retryAfterSec?: number };
  storeCached(accountKey: string, iceServers: unknown[], ttlSeconds: number): void;
  /** Serializes / coalesces concurrent cache misses for the same verified account. */
  coalesceMint<T>(accountKey: string, work: () => Promise<T>): Promise<T>;
  clear(): void;
}

function setBoundedMap<K, V>(map: Map<K, V>, key: K, value: V, maxEntries: number): void {
  if (map.has(key)) map.delete(key);
  else if (map.size >= maxEntries) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
  map.set(key, value);
}

export function createTurnCredentialLimiter(options: TurnCredentialLimiterOptions = {}): TurnCredentialLimiter {
  const now = options.now ?? (() => Date.now());
  const maxMintsPerWindow = options.maxMintsPerWindow ?? TURN_MAX_MINTS_PER_HOUR;
  const mintWindowMs = options.mintWindowMs ?? TURN_MINT_WINDOW_MS;
  const maxRequestsPerWindow = options.maxRequestsPerWindow ?? TURN_MAX_REQUESTS_PER_WINDOW;
  const requestWindowMs = options.requestWindowMs ?? TURN_REQUEST_WINDOW_MS;
  const maxEntries = options.maxEntries ?? TURN_LIMITER_MAX_ENTRIES;

  const requestBuckets = new Map<string, number[]>();
  const mintBuckets = new Map<string, number[]>();
  const cachedCredentials = new Map<string, { iceServers: unknown[]; expiresAtMs: number }>();
  const inFlightMints = new Map<string, Promise<unknown>>();

  const consumeWindow = (
    map: Map<string, number[]>,
    key: string,
    limit: number,
    windowMs: number,
  ): { allowed: boolean; retryAfterSec?: number } => {
    const t = now();
    const cutoff = t - windowMs;
    const recent = (map.get(key) ?? []).filter((ts) => ts > cutoff);
    if (recent.length >= limit) {
      setBoundedMap(map, key, recent, maxEntries);
      const retryAfterSec = Math.max(1, Math.ceil((recent[0]! + windowMs - t) / 1000));
      return { allowed: false, retryAfterSec };
    }
    recent.push(t);
    setBoundedMap(map, key, recent, maxEntries);
    return { allowed: true };
  };

  return {
    checkRequest(tokenKey) {
      return consumeWindow(requestBuckets, tokenKey, maxRequestsPerWindow, requestWindowMs);
    },
    getCached(accountKey) {
      const entry = cachedCredentials.get(accountKey);
      if (!entry) return null;
      const remainingSec = Math.floor((entry.expiresAtMs - now()) / 1000);
      if (remainingSec < TURN_CACHE_MIN_REMAINING_SECONDS) {
        cachedCredentials.delete(accountKey);
        return null;
      }
      // Touch for LRU ordering.
      setBoundedMap(cachedCredentials, accountKey, entry, maxEntries);
      return { iceServers: entry.iceServers, ttlSeconds: remainingSec };
    },
    tryConsumeMint(accountKey) {
      return consumeWindow(mintBuckets, accountKey, maxMintsPerWindow, mintWindowMs);
    },
    storeCached(accountKey, iceServers, ttlSeconds) {
      setBoundedMap(cachedCredentials, accountKey, { iceServers, expiresAtMs: now() + ttlSeconds * 1000 }, maxEntries);
    },
    coalesceMint<T>(accountKey: string, work: () => Promise<T>): Promise<T> {
      const existing = inFlightMints.get(accountKey) as Promise<T> | undefined;
      if (existing) return existing;
      const promise = work().finally(() => {
        if (inFlightMints.get(accountKey) === promise) inFlightMints.delete(accountKey);
      });
      inFlightMints.set(accountKey, promise);
      return promise;
    },
    clear() {
      requestBuckets.clear();
      mintBuckets.clear();
      cachedCredentials.clear();
      inFlightMints.clear();
    },
  };
}

const defaultTurnLimiter = createTurnCredentialLimiter();

const DIAGNOSTICS_MAX_BODY_BYTES = 32 * 1024;
const DIAGNOSTICS_MAX_EVENTS_PER_BATCH = 100;
const DIAGNOSTICS_MAX_REQUESTS_PER_WINDOW = 30;
const DIAGNOSTICS_MAX_UNVERIFIED_PER_WINDOW = 20;
const DIAGNOSTICS_REQUEST_WINDOW_MS = 60 * 1000;
const DIAGNOSTICS_AUTH_CACHE_TTL_MS = 5 * 60 * 1000;
const DIAGNOSTICS_OPAQUE_AUTH_CACHE_TTL_MS = 30 * 1000;
const DIAGNOSTICS_LIMITER_MAX_ENTRIES = 2_000;
const DIAGNOSTICS_MIN_TS_MS = Date.UTC(2020, 0, 1);
const DIAGNOSTICS_MAX_FUTURE_SKEW_MS = 24 * 60 * 60 * 1000;

const ALLOWED_DIAGNOSTIC_LEVELS = new Set(['info', 'warn', 'error']);
const ALLOWED_DIAGNOSTIC_CATEGORIES = new Set([
  'runtime-error',
  'unhandled-rejection',
  'react-error',
  'sync-error',
  'transport-issue',
  'media-error',
  'manual-snapshot',
]);

function parseBearerJwtExpMs(authHeader: string): number | null {
  if (!authHeader.startsWith('Bearer ')) return null;
  const token = authHeader.slice('Bearer '.length).trim();
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  const decoded = decodeBase64Url(parts[1]!);
  if (!decoded) return null;
  try {
    const payload = JSON.parse(decoded) as { exp?: unknown };
    if (typeof payload?.exp === 'number' && Number.isFinite(payload.exp) && payload.exp > 0) {
      return Math.floor(payload.exp * 1000);
    }
  } catch {
    return null;
  }
  return null;
}

function normalizeDiagnosticTimestamp(value: unknown, nowMs: number): number {
  if (
    typeof value === 'number' &&
    Number.isFinite(value) &&
    value >= DIAGNOSTICS_MIN_TS_MS &&
    value <= nowMs + DIAGNOSTICS_MAX_FUTURE_SKEW_MS
  ) {
    return Math.floor(value);
  }
  return nowMs;
}

const SERVER_SCRUB_RULES: ReadonlyArray<readonly [RegExp, string]> = [
  [
    /\b(authorization|auth|token|access[_-]?token|refresh[_-]?token|secret|api[_-]?key)\s*[:=]\s*(?:Bearer|Basic|AgentNetGuest|AgentNet)\s+[^\r\n"',;}\]]+/gi,
    '$1=[REDACTED]',
  ],
  [
    /(['"])([A-Za-z0-9_.-]*(?:token|secret|password|passwd|pwd|api[_-]?key|private[_-]?key|signing[_-]?key|session[_-]?key|authorization|cookie|credential|ws[_-]?ticket)[A-Za-z0-9_.-]*|auth)\1\s*:\s*(['"])(?:\\.|[^\\])*?\3/gi,
    '$1$2$1:$3[REDACTED]$3',
  ],
  [
    /(\\+['"])([A-Za-z0-9_.-]*(?:token|secret|password|passwd|pwd|api[_-]?key|private[_-]?key|signing[_-]?key|session[_-]?key|authorization|cookie|credential|ws[_-]?ticket)[A-Za-z0-9_.-]*|auth)\1\s*:\s*\1(?:(?!\1).)*?\1/gi,
    '$1$2$1:$1[REDACTED]$1',
  ],
  [
    /\b([A-Za-z0-9_.-]*(?:token|secret|password|passwd|pwd|api[_-]?key|private[_-]?key|signing[_-]?key|session[_-]?key|ws[_-]?ticket|authorization|cookie|credential)[A-Za-z0-9_.-]*|auth)\s*[:=]\s*(['"])(?:\\.|[^\\])*?\2/gi,
    '$1=$2[REDACTED]$2',
  ],
  [
    /\b([A-Za-z0-9_.-]*(?:token|secret|password|passwd|pwd|api[_-]?key|private[_-]?key|signing[_-]?key|session[_-]?key|ws[_-]?ticket|authorization|cookie|credential)[A-Za-z0-9_.-]*|auth)\s*[:=]\s*[^\s&"',;}\]]+/gi,
    '$1=[REDACTED]',
  ],
  [/\b(Bearer|AgentNetGuest|AgentNet)\s+[A-Za-z0-9._~+/=-]{8,}/g, '$1 [REDACTED]'],
  [/\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, '[REDACTED_JWT]'],
  [/\b(?:sk-[A-Za-z0-9_-]{12,}|pk_(?:live|test)_[A-Za-z0-9]{12,}|gh[pousr]_[A-Za-z0-9]{16,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{20,}|xox[baprs]-[A-Za-z0-9-]{12,})\b/g, '[REDACTED_KEY]'],
];

function scrubServerText(value: unknown, maxChars: number): string {
  if (typeof value !== 'string') return '';
  let out = value.replace(/\0/g, '').trim();
  for (const [pattern, replacement] of SERVER_SCRUB_RULES) {
    out = out.replace(pattern, replacement);
  }
  return out.length > maxChars ? `${out.slice(0, Math.max(0, maxChars - 1))}…` : out;
}

function sanitizeAccountPathSegment(accountId: string): string {
  const cleaned = accountId.replace(/[^A-Za-z0-9._-]/g, '_').replace(/\.{2,}/g, '_').slice(0, 96);
  return cleaned || 'unknown';
}

export interface DiagnosticsIngestLimiterOptions {
  now?: () => number;
  maxRequestsPerWindow?: number;
  maxUnverifiedPerWindow?: number;
  requestWindowMs?: number;
  authCacheTtlMs?: number;
  opaqueAuthCacheTtlMs?: number;
  maxEntries?: number;
}

export interface DiagnosticsIngestLimiter {
  checkUnverifiedAdmission(admissionKey: string): { allowed: boolean; retryAfterSec?: number };
  checkRequest(accountKey: string): { allowed: boolean; retryAfterSec?: number };
  getCachedAccount(tokenKey: string): string | null;
  storeCachedAccount(tokenKey: string, accountId: string, tokenExpMs?: number | null): void;
  clear(): void;
}

export function createDiagnosticsIngestLimiter(
  options: DiagnosticsIngestLimiterOptions = {},
): DiagnosticsIngestLimiter {
  const now = options.now ?? (() => Date.now());
  const maxRequestsPerWindow = options.maxRequestsPerWindow ?? DIAGNOSTICS_MAX_REQUESTS_PER_WINDOW;
  const maxUnverifiedPerWindow = options.maxUnverifiedPerWindow ?? DIAGNOSTICS_MAX_UNVERIFIED_PER_WINDOW;
  const requestWindowMs = options.requestWindowMs ?? DIAGNOSTICS_REQUEST_WINDOW_MS;
  const authCacheTtlMs = options.authCacheTtlMs ?? DIAGNOSTICS_AUTH_CACHE_TTL_MS;
  const opaqueAuthCacheTtlMs = options.opaqueAuthCacheTtlMs ?? DIAGNOSTICS_OPAQUE_AUTH_CACHE_TTL_MS;
  const maxEntries = options.maxEntries ?? DIAGNOSTICS_LIMITER_MAX_ENTRIES;

  const admissionBuckets = new Map<string, number[]>();
  const requestBuckets = new Map<string, number[]>();
  const accountCache = new Map<string, { accountId: string; expiresAtMs: number }>();

  const consume = (
    map: Map<string, number[]>,
    key: string,
    limit: number,
  ): { allowed: boolean; retryAfterSec?: number } => {
    const t = now();
    const cutoff = t - requestWindowMs;
    const recent = (map.get(key) ?? []).filter((ts) => ts > cutoff);
    if (recent.length >= limit) {
      setBoundedMap(map, key, recent, maxEntries);
      const retryAfterSec = Math.max(1, Math.ceil((recent[0]! + requestWindowMs - t) / 1000));
      return { allowed: false, retryAfterSec };
    }
    recent.push(t);
    setBoundedMap(map, key, recent, maxEntries);
    return { allowed: true };
  };

  return {
    checkUnverifiedAdmission(admissionKey) {
      return consume(admissionBuckets, admissionKey, maxUnverifiedPerWindow);
    },
    checkRequest(accountKey) {
      return consume(requestBuckets, accountKey, maxRequestsPerWindow);
    },
    getCachedAccount(tokenKey) {
      const entry = accountCache.get(tokenKey);
      if (!entry) return null;
      if (entry.expiresAtMs <= now()) {
        accountCache.delete(tokenKey);
        return null;
      }
      setBoundedMap(accountCache, tokenKey, entry, maxEntries);
      return entry.accountId;
    },
    storeCachedAccount(tokenKey, accountId, tokenExpMs = null) {
      const t = now();
      const maxExpires =
        typeof tokenExpMs === 'number' && Number.isFinite(tokenExpMs)
          ? Math.min(t + authCacheTtlMs, tokenExpMs)
          : t + opaqueAuthCacheTtlMs;
      if (maxExpires <= t) {
        accountCache.delete(tokenKey);
        return;
      }
      setBoundedMap(accountCache, tokenKey, { accountId, expiresAtMs: maxExpires }, maxEntries);
    },
    clear() {
      admissionBuckets.clear();
      requestBuckets.clear();
      accountCache.clear();
    },
  };
}

const defaultDiagnosticsLimiter = createDiagnosticsIngestLimiter();
const defaultDraftsLimiter = createDiagnosticsIngestLimiter({
  maxRequestsPerWindow: 60,
  maxUnverifiedPerWindow: 20,
});

const DRAFTS_MAX_JSON_BYTES = 128 * 1024;
const DRAFTS_MAX_BLOB_BYTES = 25 * 1024 * 1024;
const DRAFTS_MAX_TOTAL_CLOUD_BYTES = 50 * 1024 * 1024;
const DRAFTS_MAX_ATTACHMENT_META_BYTES = 2 * 1024 * 1024 * 1024;
const DRAFTS_MAX_ATTACHMENTS = 20;
const DRAFTS_MAX_PROMPT_CHARS = 100_000;
const DRAFTS_BLOB_ID_RE = /^[A-Za-z0-9_-]{8,64}$/;
const DRAFTS_SHA256_RE = /^[a-fA-F0-9]{64}$/;
const ALLOWED_DRAFT_HARNESSES = new Set(['claude-code', 'codex', 'pi', 'acp']);
const ALLOWED_DRAFT_CATEGORIES = new Set(['image', 'pdf', 'text', 'office', 'file']);

interface CloudDraftModelSelection {
  itemId: string;
  harness: 'claude-code' | 'codex' | 'pi' | 'acp';
  effort: string;
  speed: boolean | 'ultrafast';
}

interface CloudDraftUploadedAttachment {
  id: string;
  name: string;
  path: string;
  ext: string;
  size: number;
  sha256: string;
  category: 'image' | 'pdf' | 'text' | 'office' | 'file';
  mimeType: string;
  originalName: string;
  url?: string;
  pathOrigin?: 'desktop-host';
}

interface CloudDraftAttachment {
  blobId: string;
  name: string;
  size: number;
  mimeType: string;
  category: 'image' | 'pdf' | 'text' | 'office' | 'file';
  sha256?: string;
  cloudStored: boolean;
  uploaded?: CloudDraftUploadedAttachment | null;
  uploadedTargetDeviceId?: string;
  uploadedAt?: number;
}

export interface CloudNewThreadDraft {
  schemaVersion: 1;
  incarnationId?: string;
  prompt: string;
  executorId: string;
  workingDir: string;
  modelSelection: CloudDraftModelSelection | null;
  permissionMode?: string;
  attachments: CloudDraftAttachment[];
  serverRev: number;
  updatedAt: number;
  cleared: boolean;
}

const ALLOWED_DRAFT_PERMISSION_MODES = new Set([
  'ask',
  'acceptEdits',
  'auto',
  'plan',
  'bypassPermissions',
]);

function sanitizeCloudPermissionMode(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (trimmed === 'default') return 'ask';
  return ALLOWED_DRAFT_PERMISSION_MODES.has(trimmed) ? trimmed : undefined;
}

function sanitizeMimeTypeHeader(raw: string | null): string {
  if (!raw) return 'application/octet-stream';
  const base = raw.split(';', 1)[0]?.trim().toLowerCase() ?? '';
  if (/^[a-z0-9][a-z0-9.+-]{0,63}\/[a-z0-9][a-z0-9.+-]{0,63}$/.test(base)) {
    return base;
  }
  return 'application/octet-stream';
}

function sanitizeCloudModelSelection(raw: unknown): CloudDraftModelSelection | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Record<string, unknown>;
  if (typeof obj.itemId !== 'string' || !obj.itemId.trim() || obj.itemId.length > 256) return null;
  if (typeof obj.harness !== 'string' || !ALLOWED_DRAFT_HARNESSES.has(obj.harness)) return null;
  const effort = typeof obj.effort === 'string' ? obj.effort.slice(0, 64) : '';
  const speed = obj.speed === true || obj.speed === 'ultrafast' ? obj.speed : false;
  return {
    itemId: obj.itemId.trim(),
    harness: obj.harness as CloudDraftModelSelection['harness'],
    effort,
    speed,
  };
}

function sanitizeCloudUploadedAttachment(raw: unknown): CloudDraftUploadedAttachment | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Record<string, unknown>;
  if (
    typeof obj.name !== 'string' ||
    !obj.name.trim() ||
    typeof obj.path !== 'string' ||
    !obj.path.trim() ||
    obj.path.length > 2048 ||
    typeof obj.mimeType !== 'string' ||
    typeof obj.size !== 'number' ||
    !Number.isSafeInteger(obj.size) ||
    obj.size <= 0 ||
    obj.size > DRAFTS_MAX_ATTACHMENT_META_BYTES
  ) {
    return null;
  }
  const category =
    typeof obj.category === 'string' && ALLOWED_DRAFT_CATEGORIES.has(obj.category)
      ? (obj.category as CloudDraftUploadedAttachment['category'])
      : 'file';
  const name = obj.name.slice(0, 256);
  const originalName =
    typeof obj.originalName === 'string' && obj.originalName.trim()
      ? obj.originalName.slice(0, 256)
      : name;
  return {
    id: typeof obj.id === 'string' && obj.id.trim() ? obj.id.slice(0, 256) : obj.path.slice(0, 256),
    name,
    path: obj.path,
    ext: typeof obj.ext === 'string' ? obj.ext.slice(0, 32) : '',
    size: obj.size,
    sha256: typeof obj.sha256 === 'string' ? obj.sha256.slice(0, 128) : '',
    category,
    mimeType: sanitizeMimeTypeHeader(obj.mimeType),
    originalName,
    ...(typeof obj.url === 'string' && obj.url.trim() && obj.url.length <= 2048 ? { url: obj.url } : {}),
    ...(obj.pathOrigin === 'desktop-host' ? { pathOrigin: 'desktop-host' as const } : {}),
  };
}

function sanitizeCloudDraftAttachments(raw: unknown): CloudDraftAttachment[] | null {
  if (!Array.isArray(raw) || raw.length > DRAFTS_MAX_ATTACHMENTS) return null;
  const seenBlobIds = new Set<string>();
  const out: CloudDraftAttachment[] = [];
  let totalCloudBytes = 0;
  for (const item of raw) {
    if (!item || typeof item !== 'object') return null;
    const obj = item as Record<string, unknown>;
    if (typeof obj.blobId !== 'string' || !DRAFTS_BLOB_ID_RE.test(obj.blobId)) return null;
    if (seenBlobIds.has(obj.blobId)) continue;
    seenBlobIds.add(obj.blobId);
    if (typeof obj.name !== 'string' || !obj.name.trim()) return null;
    if (
      typeof obj.size !== 'number' ||
      !Number.isSafeInteger(obj.size) ||
      obj.size <= 0 ||
      obj.size > DRAFTS_MAX_ATTACHMENT_META_BYTES
    ) {
      return null;
    }
    const cloudStored = obj.cloudStored === true;
    if (cloudStored) {
      if (obj.size > DRAFTS_MAX_BLOB_BYTES) return null;
      totalCloudBytes += obj.size;
      if (totalCloudBytes > DRAFTS_MAX_TOTAL_CLOUD_BYTES) return null;
    }
    const category =
      typeof obj.category === 'string' && ALLOWED_DRAFT_CATEGORIES.has(obj.category)
        ? (obj.category as CloudDraftAttachment['category'])
        : 'file';
    const mimeType = sanitizeMimeTypeHeader(typeof obj.mimeType === 'string' ? obj.mimeType : null);
    const sha256Val =
      typeof obj.sha256 === 'string' && DRAFTS_SHA256_RE.test(obj.sha256)
        ? obj.sha256.toLowerCase()
        : undefined;
    const uploaded = obj.uploaded ? sanitizeCloudUploadedAttachment(obj.uploaded) : null;
    const uploadedTargetDeviceId =
      typeof obj.uploadedTargetDeviceId === 'string' && obj.uploadedTargetDeviceId.trim()
        ? obj.uploadedTargetDeviceId.trim().slice(0, 128)
        : undefined;
    const uploadedAt =
      typeof obj.uploadedAt === 'number' && Number.isFinite(obj.uploadedAt) && obj.uploadedAt > 0
        ? Math.floor(obj.uploadedAt)
        : undefined;
    out.push({
      blobId: obj.blobId,
      name: obj.name.slice(0, 256),
      size: obj.size,
      mimeType,
      category,
      ...(sha256Val ? { sha256: sha256Val } : {}),
      cloudStored,
      ...(uploaded ? { uploaded } : {}),
      ...(uploaded && uploadedTargetDeviceId ? { uploadedTargetDeviceId } : {}),
      ...(uploaded && uploadedAt ? { uploadedAt } : {}),
    });
  }
  return out;
}

function parseStoredCloudDraft(raw: unknown): CloudNewThreadDraft | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Record<string, unknown>;
  if (obj.schemaVersion !== 1) return null;
  const prompt = typeof obj.prompt === 'string' ? obj.prompt.slice(0, DRAFTS_MAX_PROMPT_CHARS) : '';
  const executorId = typeof obj.executorId === 'string' ? obj.executorId.trim().slice(0, 128) : '';
  const workingDir = typeof obj.workingDir === 'string' ? obj.workingDir.slice(0, 1024) : '';
  const modelSelection = sanitizeCloudModelSelection(obj.modelSelection);
  const permissionMode = sanitizeCloudPermissionMode(obj.permissionMode);
  const attachments = sanitizeCloudDraftAttachments(obj.attachments ?? []) ?? [];
  const serverRev =
    typeof obj.serverRev === 'number' && Number.isSafeInteger(obj.serverRev) && obj.serverRev >= 0
      ? obj.serverRev
      : 0;
  const updatedAt =
    typeof obj.updatedAt === 'number' && Number.isFinite(obj.updatedAt) && obj.updatedAt >= 0
      ? Math.floor(obj.updatedAt)
      : 0;
  const incarnationId =
    typeof obj.incarnationId === 'string' && obj.incarnationId.trim().length > 0 && obj.incarnationId.length <= 128
      ? obj.incarnationId.trim()
      : undefined;
  const cleared = obj.cleared === true;
  return {
    schemaVersion: 1,
    ...(incarnationId ? { incarnationId } : {}),
    prompt,
    executorId,
    workingDir,
    modelSelection,
    ...(permissionMode ? { permissionMode } : {}),
    attachments,
    serverRev,
    updatedAt,
    cleared,
  };
}

function parsePutCloudDraftInput(
  raw: unknown,
  nowMs: number,
): {
  prompt: string;
  executorId: string;
  workingDir: string;
  modelSelection: CloudDraftModelSelection | null;
  hasPermissionMode: boolean;
  permissionMode?: string;
  attachments: CloudDraftAttachment[];
  updatedAt: number;
  expectedServerRev?: number;
  force: boolean;
} | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Record<string, unknown>;
  if (obj.schemaVersion !== 1) return null;
  if (typeof obj.prompt !== 'string' || obj.prompt.length > DRAFTS_MAX_PROMPT_CHARS) return null;
  const executorId = typeof obj.executorId === 'string' ? obj.executorId.trim().slice(0, 128) : '';
  const workingDir = typeof obj.workingDir === 'string' ? obj.workingDir.slice(0, 1024) : '';
  const modelSelection = sanitizeCloudModelSelection(obj.modelSelection);
  const hasPermissionMode = Object.prototype.hasOwnProperty.call(obj, 'permissionMode');
  const permissionMode = sanitizeCloudPermissionMode(obj.permissionMode);
  const attachments = sanitizeCloudDraftAttachments(obj.attachments ?? []);
  if (!attachments) return null;
  const updatedAt = normalizeDiagnosticTimestamp(obj.updatedAt, nowMs);
  let expectedServerRev: number | undefined;
  if (obj.expectedServerRev !== undefined && obj.expectedServerRev !== null) {
    if (
      typeof obj.expectedServerRev !== 'number' ||
      !Number.isSafeInteger(obj.expectedServerRev) ||
      obj.expectedServerRev < 0
    ) {
      return null;
    }
    expectedServerRev = obj.expectedServerRev;
  }
  const force = obj.force === true;
  return {
    prompt: obj.prompt,
    executorId,
    workingDir,
    modelSelection,
    hasPermissionMode,
    ...(permissionMode ? { permissionMode } : {}),
    attachments,
    updatedAt,
    expectedServerRev,
    force,
  };
}

async function readBytesWithLimit(
  request: Request,
  maxBytes: number,
): Promise<{ ok: true; bytes: Uint8Array } | { ok: false; reason: 'empty' | 'too-large' | 'read-error' }> {
  const rawLen = request.headers.get('content-length');
  if (rawLen !== null) {
    const declaredLength = Number(rawLen);
    if (Number.isFinite(declaredLength)) {
      if (declaredLength <= 0) return { ok: false, reason: 'empty' };
      if (declaredLength > maxBytes) return { ok: false, reason: 'too-large' };
    }
  }
  if (!request.body) {
    try {
      const buf = new Uint8Array(await request.arrayBuffer());
      if (buf.byteLength === 0) return { ok: false, reason: 'empty' };
      if (buf.byteLength > maxBytes) return { ok: false, reason: 'too-large' };
      return { ok: true, bytes: buf };
    } catch {
      return { ok: false, reason: 'read-error' };
    }
  }
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined);
        return { ok: false, reason: 'too-large' };
      }
      chunks.push(value);
    }
  } catch {
    return { ok: false, reason: 'read-error' };
  }
  if (total === 0) return { ok: false, reason: 'empty' };
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { ok: true, bytes: merged };
}

async function readTextWithByteLimit(
  request: Request,
  maxBytes: number,
): Promise<{ ok: true; text: string } | { ok: false; reason: 'too-large' | 'read-error' }> {
  const declaredLength = Number(request.headers.get('content-length'));
  if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
    return { ok: false, reason: 'too-large' };
  }
  if (!request.body) {
    try {
      const text = await request.text();
      if (new TextEncoder().encode(text).byteLength > maxBytes) {
        return { ok: false, reason: 'too-large' };
      }
      return { ok: true, text };
    } catch {
      return { ok: false, reason: 'read-error' };
    }
  }
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined);
        return { ok: false, reason: 'too-large' };
      }
      chunks.push(value);
    }
  } catch {
    return { ok: false, reason: 'read-error' };
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { ok: true, text: new TextDecoder().decode(merged) };
}

interface SanitizedDiagnosticEvent {
  ts: number;
  level: 'info' | 'warn' | 'error';
  category: string;
  code?: string;
  message: string;
  stack?: string;
  route?: string;
  runnerId?: string;
  meta?: Record<string, string | number | boolean | null>;
}

interface SanitizedDiagnosticBatch {
  region: ProxyRegion;
  clientSessionId: string;
  buildVersion: string;
  userAgent: string;
  locale: string;
  online: boolean;
  sentAt: number;
  events: SanitizedDiagnosticEvent[];
}

function parseAndSanitizeDiagnosticsBatch(raw: unknown, nowMs: number): SanitizedDiagnosticBatch | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Record<string, unknown>;
  if (obj.schemaVersion !== 1) return null;
  if (obj.region !== 'cn' && obj.region !== 'global') return null;
  if (!Array.isArray(obj.events) || obj.events.length === 0 || obj.events.length > DIAGNOSTICS_MAX_EVENTS_PER_BATCH) {
    return null;
  }

  const events: SanitizedDiagnosticEvent[] = [];
  for (const item of obj.events) {
    if (!item || typeof item !== 'object') continue;
    const ev = item as Record<string, unknown>;
    const level = typeof ev.level === 'string' && ALLOWED_DIAGNOSTIC_LEVELS.has(ev.level)
      ? (ev.level as 'info' | 'warn' | 'error')
      : null;
    const category = typeof ev.category === 'string' && ALLOWED_DIAGNOSTIC_CATEGORIES.has(ev.category)
      ? ev.category
      : null;
    const message = scrubServerText(ev.message, 600);
    if (!level || !category || !message) continue;

    const ts = normalizeDiagnosticTimestamp(ev.ts, nowMs);
    const stack = typeof ev.stack === 'string' ? scrubServerText(ev.stack, 1800) || undefined : undefined;
    const code =
      typeof ev.code === 'string'
        ? ev.code.replace(/[^A-Za-z0-9_.:/-]/g, '_').slice(0, 64) || undefined
        : undefined;
    const route =
      typeof ev.route === 'string' ? scrubServerText(ev.route.split(/[?#]/, 1)[0] ?? '', 120) || undefined : undefined;
    const runnerId =
      typeof ev.runnerId === 'string'
        ? ev.runnerId.trim().replace(/[^A-Za-z0-9_-]/g, '').slice(0, 64) || undefined
        : undefined;

    let meta: Record<string, string | number | boolean | null> | undefined;
    if (ev.meta && typeof ev.meta === 'object' && !Array.isArray(ev.meta)) {
      const cleanedMeta: Record<string, string | number | boolean | null> = {};
      let count = 0;
      for (const [k, v] of Object.entries(ev.meta as Record<string, unknown>)) {
        if (count >= 12) break;
        const safeKey = k.replace(/[^A-Za-z0-9_.-]/g, '').slice(0, 40);
        if (!safeKey) continue;
        if (v === null || typeof v === 'boolean') {
          cleanedMeta[safeKey] = v;
          count += 1;
        } else if (typeof v === 'number' && Number.isFinite(v)) {
          cleanedMeta[safeKey] = v;
          count += 1;
        } else if (typeof v === 'string') {
          cleanedMeta[safeKey] = scrubServerText(v, 160);
          count += 1;
        }
      }
      if (count > 0) meta = cleanedMeta;
    }

    events.push({
      ts,
      level,
      category,
      ...(code ? { code } : {}),
      message,
      ...(stack ? { stack } : {}),
      ...(route ? { route } : {}),
      ...(runnerId ? { runnerId } : {}),
      ...(meta ? { meta } : {}),
    });
  }

  if (events.length === 0) return null;

  const clientSessionId =
    typeof obj.clientSessionId === 'string'
      ? obj.clientSessionId.replace(/[^A-Za-z0-9_-]/g, '').slice(0, 48) || 'unknown'
      : 'unknown';
  const buildVersion =
    typeof obj.buildVersion === 'string'
      ? obj.buildVersion.replace(/[^A-Za-z0-9._-]/g, '').slice(0, 64) || 'unknown'
      : 'unknown';
  const userAgent = scrubServerText(obj.userAgent, 200);
  const locale =
    typeof obj.locale === 'string' ? obj.locale.replace(/[^A-Za-z0-9_-]/g, '').slice(0, 32) || 'unknown' : 'unknown';
  const online = typeof obj.online === 'boolean' ? obj.online : true;
  const sentAt = normalizeDiagnosticTimestamp(obj.sentAt, nowMs);

  return {
    region: obj.region,
    clientSessionId,
    buildVersion,
    userAgent,
    locale,
    online,
    sentAt,
    events,
  };
}

async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));
  let out = '';
  for (const byte of new Uint8Array(digest)) out += byte.toString(16).padStart(2, '0');
  return out;
}

/**
 * Extracts the authoritative Cindy account ID from `GET /api/me` (`packages/auth-client/src/types.ts`
 * `meResponseSchema`: `{ passportId, membership: { id, ... }, identities }`).
 * Returns `null` when the payload does not establish a verified account identity.
 */
function extractVerifiedAccountId(payload: unknown): string | null {
  if (!payload || typeof payload !== 'object') return null;
  const obj = payload as Record<string, unknown>;
  const membership = obj.membership && typeof obj.membership === 'object'
    ? (obj.membership as Record<string, unknown>)
    : null;
  const candidate = obj.passportId ?? membership?.passportId ?? membership?.id;
  if (typeof candidate === 'string' && candidate.trim().length > 0 && candidate.length <= 256) {
    return candidate.trim();
  }
  return null;
}

/**
 * Extracts the active membership-scoped identifier from `GET /api/me` for per-membership
 * draft isolation (a single passport may hold distinct personal and enterprise memberships).
 */
function extractVerifiedDraftNamespace(payload: unknown): string | null {
  if (!payload || typeof payload !== 'object') return null;
  const obj = payload as Record<string, unknown>;
  const membership = obj.membership && typeof obj.membership === 'object'
    ? (obj.membership as Record<string, unknown>)
    : null;
  const membershipId = membership?.id;
  if (typeof membershipId === 'string' && membershipId.trim().length > 0 && membershipId.length <= 256) {
    const orgId =
      typeof membership?.orgId === 'string' && membership.orgId.trim()
        ? membership.orgId.trim()
        : typeof membership?.organizationId === 'string' && membership.organizationId.trim()
          ? membership.organizationId.trim()
          : '';
    return orgId ? `${membershipId.trim()}__${orgId}` : membershipId.trim();
  }
  return extractVerifiedAccountId(payload);
}

const HTTPS_COOKIE_NAME = '__Host-nara_ws_auth';
const LOCAL_COOKIE_NAME = 'nara_ws_auth';
const HTTPS_TICKET_PREFIX = '__Host-nara_wst_';
const LOCAL_TICKET_PREFIX = 'nara_wst_';
const TICKET_ID_RE = /^[a-z0-9]{8,24}$/;
const MAX_AUTH_HEADER_BYTES = 4096;
const ALLOWED_AUTH_PREFIXES = ['Bearer ', 'AgentNet ', 'AgentNetGuest '] as const;

type WsTicketService = 'device-link' | 'agent-net' | 'draft-sync';

function wsCookieName(isHttps: boolean, service?: WsTicketService): string {
  const base = isHttps ? HTTPS_COOKIE_NAME : LOCAL_COOKIE_NAME;
  if (service === 'device-link') return `${base}_dl`;
  if (service === 'agent-net') return `${base}_an`;
  if (service === 'draft-sync') return `${base}_ds`;
  return base;
}

function wsTicketCookieName(isHttps: boolean, ticketId: string): string {
  return `${isHttps ? HTTPS_TICKET_PREFIX : LOCAL_TICKET_PREFIX}${ticketId}`;
}

function generateTicketId(): string {
  const bytes = new Uint8Array(9);
  crypto.getRandomValues(bytes);
  let out = '';
  const alphabet = 'abcdefghijklmnopqrstuvwxyz0123456789';
  for (let i = 0; i < bytes.length; i += 1) {
    out += alphabet[bytes[i]! % alphabet.length]!;
  }
  return out;
}

function isAuthAllowedForWsService(authHeader: string, service: WsTicketService): boolean {
  if (service === 'device-link' || service === 'draft-sync') return authHeader.startsWith('Bearer ');
  return authHeader.startsWith('AgentNet ') || authHeader.startsWith('AgentNetGuest ');
}
const FORWARDED_REQUEST_HEADERS = [
  'authorization',
  'content-type',
  'accept',
  'accept-language',
  'range',
  'x-agent-net-authorization',
  'x-agent-net-content-sha256',
  'x-agent-net-media-transfer',
] as const;

const STRIPPED_RESPONSE_HEADERS = new Set([
  'set-cookie',
  'access-control-allow-origin',
  'access-control-allow-credentials',
  'access-control-allow-headers',
  'access-control-allow-methods',
]);

function jsonResponse(status: number, body: unknown, extraHeaders?: Record<string, string>): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      ...extraHeaders,
    },
  });
}

function isLocalhost(hostname: string): boolean {
  return hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '::1' || hostname === '[::1]';
}

function isSameOrigin(request: Request, url: URL): boolean {
  const origin = request.headers.get('origin');
  if (!origin) return true;
  try {
    const parsed = new URL(origin);
    if (parsed.origin === url.origin) return true;
    // Allow local Vite dev server talking to local wrangler dev on loopback.
    return isLocalhost(url.hostname) && isLocalhost(parsed.hostname);
  } catch {
    return false;
  }
}

function encodeBase64Url(text: string): string {
  const bytes = new TextEncoder().encode(text);
  let binary = '';
  for (let i = 0; i < bytes.length; i += 1) binary += String.fromCharCode(bytes[i]!);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function decodeBase64Url(value: string): string | null {
  if (!/^[A-Za-z0-9_-]{4,6000}$/.test(value)) return null;
  try {
    const padded = value.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (value.length % 4)) % 4);
    const binary = atob(padded);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
    return new TextDecoder().decode(bytes);
  } catch {
    return null;
  }
}

function readCookie(cookieHeader: string | null, name: string): string | null {
  if (!cookieHeader) return null;
  for (const part of cookieHeader.split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const key = part.slice(0, idx).trim();
    if (key === name) return part.slice(idx + 1).trim();
  }
  return null;
}

function isValidAuthorizationHeader(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  if (value.length === 0 || value.length > MAX_AUTH_HEADER_BYTES) return false;
  if (/[\r\n\0]/.test(value)) return false;
  return ALLOWED_AUTH_PREFIXES.some((prefix) => value.startsWith(prefix) && value.length > prefix.length);
}

const LEGACY_MEDIA_UPLOAD_MAX_BYTES = 95 * 1024 * 1024;
const LEGACY_MEDIA_PRESIGN_MAX_RESPONSE_BYTES = 16 * 1024;
const LEGACY_MEDIA_UPLOAD_EXT_RE = /^[A-Za-z0-9]{1,16}$/;
const LEGACY_MEDIA_UPLOAD_ROUTE_RE = /^\/proxy\/(cn|global)\/device-link\/media-upload$/;
const ALIYUN_OSS_HOST_RE = /^[a-z0-9][a-z0-9-]{0,62}\.oss-[a-z0-9-]+\.aliyuncs\.com$/;
const AWS_S3_HOST_RE = /^[a-z0-9][a-z0-9.-]{0,62}\.s3(?:[.-][a-z0-9-]+)?\.amazonaws\.com$/;
const CF_R2_HOST_RE = /^[a-z0-9][a-z0-9-]{0,62}\.r2\.cloudflarestorage\.com$/;

function isAllowlistedStorageHost(host: string, region: ProxyRegion): boolean {
  if (host.startsWith('.') || host.includes('..')) return false;
  if (ALIYUN_OSS_HOST_RE.test(host)) return true;
  if (region === 'cn') {
    return host === 'device-link.cindy.com.cn' || host.endsWith('.cindy.com.cn');
  }
  return (
    host === 'device-link.cindy.app' ||
    host.endsWith('.cindy.app') ||
    AWS_S3_HOST_RE.test(host) ||
    CF_R2_HOST_RE.test(host)
  );
}

function validatePresignedStorageUrl(raw: unknown, region: ProxyRegion): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 4096 || /[\r\n\0\s]/.test(trimmed)) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'https:') return null;
    if (parsed.username || parsed.password) return null;
    if (parsed.port !== '' && parsed.port !== '443') return null;
    const host = parsed.hostname.toLowerCase().replace(/\.+$/, '');
    if (!host || !isAllowlistedStorageHost(host, region)) {
      return null;
    }
    return parsed.toString();
  } catch {
    return null;
  }
}

async function readResponseTextWithByteLimit(
  response: Response,
  maxBytes: number,
): Promise<{ ok: true; text: string } | { ok: false; reason: 'too-large' | 'read-error' }> {
  const declaredLength = Number(response.headers.get('content-length'));
  if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
    await response.body?.cancel().catch(() => undefined);
    return { ok: false, reason: 'too-large' };
  }
  if (!response.body) {
    try {
      const text = await response.text();
      if (new TextEncoder().encode(text).byteLength > maxBytes) {
        return { ok: false, reason: 'too-large' };
      }
      return { ok: true, text };
    } catch {
      return { ok: false, reason: 'read-error' };
    }
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined);
        return { ok: false, reason: 'too-large' };
      }
      chunks.push(value);
    }
  } catch {
    return { ok: false, reason: 'read-error' };
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { ok: true, text: new TextDecoder().decode(merged) };
}

function extractUpstreamErrorDetail(
  parsed: unknown,
  fallbackCode: string,
  fallbackMessage: string,
): { code: string; message: string } {
  const errObj = parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : null;
  const nestedErr =
    errObj?.error && typeof errObj.error === 'object' ? (errObj.error as Record<string, unknown>) : null;
  const rawCode =
    typeof nestedErr?.code === 'string'
      ? nestedErr.code
      : typeof errObj?.code === 'string'
        ? errObj.code
        : '';
  const code = rawCode ? rawCode.replace(/[^A-Za-z0-9_.:/-]/g, '_').slice(0, 64) || fallbackCode : fallbackCode;
  const rawMessage =
    typeof nestedErr?.message === 'string'
      ? nestedErr.message
      : typeof errObj?.message === 'string'
        ? errObj.message
        : typeof errObj?.error === 'string'
          ? errObj.error
          : '';
  const message = scrubServerText(rawMessage, 240) || fallbackMessage;
  return { code, message };
}

function parseProxyTarget(pathname: string): { region: ProxyRegion; service: ProxyService; upstreamPath: string } | null {
  const match = /^\/proxy\/(cn|global)\/(auth|device-link|agent-net)(\/.*)$/.exec(pathname);
  if (!match) return null;
  const region = match[1] as ProxyRegion;
  const service = match[2] as ProxyService;
  const upstreamPath = match[3]!;
  if (upstreamPath.includes('..') || upstreamPath.startsWith('//') || upstreamPath.includes('\\')) {
    return null;
  }
  return { region, service, upstreamPath };
}

const X_NARA_VERSION_HEADER = 'x-nara-version';
// Cache only resolved version strings (never in-flight Promises) so a cancelled or disconnected
// Worker request context can never stall or poison subsequent `/proxy/*` requests in the isolate.
const deployedVersionByAssets = new WeakMap<NonNullable<WorkerEnv['ASSETS']>, string>();

function warmDeployedVersion(env: WorkerEnv, origin: string): Promise<string | null> | null {
  const assets = env.ASSETS;
  if (!assets || deployedVersionByAssets.has(assets)) return null;
  return (async (): Promise<string | null> => {
    try {
      const res = await assets.fetch(new Request(new URL('/version.json', origin).toString()));
      if (!res.ok) return null;
      const data = (await res.json()) as { version?: unknown } | null;
      const version = typeof data?.version === 'string' ? data.version.trim() : '';
      if (!version || version === 'dev') return null;
      deployedVersionByAssets.set(assets, version);
      return version;
    } catch {
      return null;
    }
  })();
}

function attachDeployedVersionHeader(response: Response, version: string | null): Response {
  if (!version || response.status === 101 || response.headers.has(X_NARA_VERSION_HEADER)) {
    return response;
  }
  const headers = new Headers(response.headers);
  headers.set(X_NARA_VERSION_HEADER, version);
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

export async function handleProxyRequest(
  request: Request,
  env: WorkerEnv,
  upstreamFetch: typeof fetch = fetch,
  turnLimiter: TurnCredentialLimiter = defaultTurnLimiter,
  diagnosticsLimiter: DiagnosticsIngestLimiter = defaultDiagnosticsLimiter,
  draftsLimiter: DiagnosticsIngestLimiter = defaultDraftsLimiter,
  ctx?: { waitUntil?: (promise: Promise<unknown>) => void },
): Promise<Response> {
  const url = new URL(request.url);
  const isProxyPath = url.pathname.startsWith('/proxy/');
  const isWebSocketUpgrade = request.headers.get('upgrade')?.toLowerCase() === 'websocket';
  const warmPromise =
    isProxyPath && !isWebSocketUpgrade ? warmDeployedVersion(env, url.origin) : null;
  if (warmPromise && typeof ctx?.waitUntil === 'function') {
    ctx.waitUntil(warmPromise);
  }

  const response = await handleProxyRequestInner(
    request,
    url,
    env,
    upstreamFetch,
    turnLimiter,
    diagnosticsLimiter,
    draftsLimiter,
    ctx,
  );
  if (!isProxyPath || isWebSocketUpgrade || response.status === 101 || !env.ASSETS) {
    return response;
  }
  // Never delay a completed proxy response waiting for an uncached `/version.json` read;
  // only attach `x-nara-version` if already resolved/cached by the time the response is ready.
  const version = deployedVersionByAssets.get(env.ASSETS) ?? null;
  return attachDeployedVersionHeader(response, version);
}

const NON_SPA_ASSET_EXT_RE =
  /\.(?:js|mjs|cjs|css|wasm|map|json|png|jpe?g|gif|webp|avif|svg|ico|woff2?|ttf|otf|webmanifest|txt|xml)$/i;

function isSpaFallbackCandidate(request: Request, pathname: string): boolean {
  if (request.method !== 'GET' && request.method !== 'HEAD') return false;
  if (pathname.startsWith('/assets/') || pathname.startsWith('/announcements/')) return false;
  if (NON_SPA_ASSET_EXT_RE.test(pathname)) return false;
  return true;
}

async function handleProxyRequestInner(
  request: Request,
  url: URL,
  env: WorkerEnv,
  upstreamFetch: typeof fetch,
  turnLimiter: TurnCredentialLimiter,
  diagnosticsLimiter: DiagnosticsIngestLimiter,
  draftsLimiter: DiagnosticsIngestLimiter,
  ctx?: { waitUntil?: (promise: Promise<unknown>) => void },
): Promise<Response> {
  if (url.pathname === '/proxy/health') {
    return jsonResponse(200, { ok: true, service: 'nara', regions: ['cn', 'global'] });
  }

  if (!url.pathname.startsWith('/proxy/')) {
    if (env.ASSETS) {
      const assetRes = await env.ASSETS.fetch(request);
      // Never serve the SPA HTML shell (or cache a miss) for missing hashed build assets under
      // /assets/*; returning 404 + no-store prevents stale or propagating URLs from being pinned
      // as text/html under `/assets/*`'s 1-year `immutable` header.
      if (
        url.pathname.startsWith('/assets/') &&
        (assetRes.status === 404 ||
          (assetRes.status === 200 &&
            (assetRes.headers.get('content-type') ?? '').toLowerCase().includes('text/html')))
      ) {
        return new Response('Not found', {
          status: 404,
          headers: { 'cache-control': 'no-store' },
        });
      }
      if (assetRes.status === 404) {
        if (isSpaFallbackCandidate(request, url.pathname)) {
          const indexHeaders = new Headers();
          for (const conditional of ['if-none-match', 'if-modified-since']) {
            const val = request.headers.get(conditional);
            if (val) indexHeaders.set(conditional, val);
          }
          const indexRes = await env.ASSETS.fetch(
            new Request(new URL('/', url.origin).toString(), {
              method: request.method,
              headers: indexHeaders,
            }),
          );
          if (indexRes.ok || indexRes.status === 304) {
            const headers = new Headers(indexRes.headers);
            headers.set('cache-control', 'no-cache');
            return new Response(indexRes.status === 304 ? null : indexRes.body, {
              status: indexRes.status,
              statusText: indexRes.statusText,
              headers,
            });
          }
        }
        return new Response('Not found', {
          status: 404,
          headers: { 'cache-control': 'no-store' },
        });
      }
      const isAnnouncementsManifest =
        url.pathname === '/announcements.json' ||
        /^\/announcements\/[A-Za-z]{2,3}(?:-[A-Za-z0-9]{1,8})*\.json$/.test(url.pathname);
      if (
        url.pathname === '/version.json' ||
        isAnnouncementsManifest ||
        url.pathname === '/site.webmanifest' ||
        url.pathname === '/sw.js'
      ) {
        const headers = new Headers(assetRes.headers);
        if (url.pathname === '/version.json') {
          headers.set('cache-control', 'no-cache, no-store, must-revalidate');
        } else if (isAnnouncementsManifest) {
          headers.set('cache-control', 'no-cache, must-revalidate');
        } else if (url.pathname === '/site.webmanifest') {
          headers.set('content-type', 'application/manifest+json; charset=utf-8');
          headers.set('cache-control', 'no-cache');
        } else if (url.pathname === '/sw.js') {
          headers.set('content-type', 'application/javascript; charset=utf-8');
          headers.set('cache-control', 'no-cache, no-store, must-revalidate');
          headers.set('service-worker-allowed', '/');
        }
        return new Response(assetRes.body, {
          status: assetRes.status,
          statusText: assetRes.statusText,
          headers,
        });
      }
      return assetRes;
    }
    return jsonResponse(404, { error: 'Not found' });
  }

  if (!isSameOrigin(request, url)) {
    return jsonResponse(403, { error: 'Forbidden origin' });
  }

  // Short-lived HttpOnly cookie ticket so browser WebSockets can authenticate upstream without putting credentials in URLs.
  if (url.pathname === '/proxy/ws-ticket') {
    if (request.method !== 'POST') {
      return jsonResponse(405, { error: 'Method not allowed' });
    }
    const fetchSite = request.headers.get('sec-fetch-site');
    if (fetchSite && fetchSite !== 'same-origin' && !(isLocalhost(url.hostname) && fetchSite === 'same-site')) {
      return jsonResponse(403, { error: 'Cross-site ticket request rejected' });
    }
    let body: { authorization?: unknown; service?: unknown };
    try {
      body = (await request.json()) as { authorization?: unknown; service?: unknown };
    } catch {
      return jsonResponse(400, { error: 'Invalid JSON body' });
    }
    if (!isValidAuthorizationHeader(body?.authorization)) {
      return jsonResponse(400, { error: 'Invalid authorization header' });
    }
    const service: WsTicketService | undefined =
      body.service === 'device-link' ||
      body.service === 'agent-net' ||
      body.service === 'draft-sync'
        ? body.service
        : undefined;
    if (service && !isAuthAllowedForWsService(body.authorization, service)) {
      return jsonResponse(400, { error: 'Authorization scheme does not match service' });
    }
    if (service === 'draft-sync') {
      const tokenExpMs = parseBearerJwtExpMs(body.authorization);
      if (tokenExpMs !== null && tokenExpMs <= Date.now()) {
        return jsonResponse(401, { error: 'Expired account token' });
      }
    }
    const isHttps = url.protocol === 'https:';
    const ticketId = service ? generateTicketId() : undefined;
    const cookieName = ticketId ? wsTicketCookieName(isHttps, ticketId) : wsCookieName(isHttps);
    const encoded = encodeBase64Url(body.authorization);
    const cookieAttrs = isHttps
      ? `${cookieName}=${encoded}; Path=/; Max-Age=30; HttpOnly; Secure; SameSite=Strict`
      : `${cookieName}=${encoded}; Path=/proxy; Max-Age=30; HttpOnly; SameSite=Strict`;
    return jsonResponse(200, ticketId ? { ok: true, ticketId } : { ok: true }, { 'set-cookie': cookieAttrs });
  }

  // Dynamic short-lived ICE servers (free Cloudflare STUN + optional Cloudflare Realtime Anycast TURN).
  if (url.pathname === '/proxy/turn-credentials') {
    if (request.method !== 'POST') {
      return jsonResponse(405, { error: 'Method not allowed' });
    }
    const fetchSite = request.headers.get('sec-fetch-site');
    if (fetchSite && fetchSite !== 'same-origin' && !(isLocalhost(url.hostname) && fetchSite === 'same-site')) {
      return jsonResponse(403, { error: 'Cross-site TURN request rejected' });
    }
    const turnTokenId = env.CF_TURN_TOKEN_ID?.trim();
    const turnApiToken = env.CF_TURN_API_TOKEN?.trim();
    if (!turnTokenId || !turnApiToken) {
      return jsonResponse(200, {
        iceServers: DEFAULT_STUN_ICE_SERVERS,
        ttlSeconds: TURN_CREDENTIAL_TTL_SECONDS,
        turnConfigured: false,
      });
    }
    const authHeader = request.headers.get('authorization');
    if (!isValidAuthorizationHeader(authHeader) || !authHeader.startsWith('Bearer ')) {
      return jsonResponse(401, { error: 'Bearer authorization required for TURN credentials' });
    }
    let body: { region?: unknown } = {};
    try {
      const parsed = (await request.json()) as unknown;
      if (parsed && typeof parsed === 'object') body = parsed as { region?: unknown };
    } catch {
      return jsonResponse(400, { error: 'Invalid JSON body' });
    }
    if (body.region !== 'cn' && body.region !== 'global') {
      return jsonResponse(400, { error: 'Valid region ("cn" | "global") is required' });
    }
    const region: ProxyRegion = body.region;
    const tokenKey = `${region}:${await sha256Hex(authHeader)}`;
    const reqBudget = turnLimiter.checkRequest(tokenKey);
    if (!reqBudget.allowed) {
      return jsonResponse(
        429,
        { error: 'TURN credential request rate limit exceeded' },
        { 'retry-after': String(reqBudget.retryAfterSec ?? 60) },
      );
    }

    // Verify caller owns an active Cindy account session before minting metered TURN credentials.
    let accountId: string | null = null;
    try {
      const verifyRes = await upstreamFetch(`${UPSTREAM_ORIGINS[region].auth}/api/me`, {
        method: 'GET',
        headers: { authorization: authHeader, accept: 'application/json' },
        redirect: 'manual',
        signal: AbortSignal.timeout(5_000),
      });
      if (verifyRes.status === 401 || verifyRes.status === 403) {
        return jsonResponse(401, { error: 'Invalid or expired account token' });
      }
      if (!verifyRes.ok) {
        return jsonResponse(200, {
          iceServers: DEFAULT_STUN_ICE_SERVERS,
          ttlSeconds: 300,
          turnConfigured: true,
          degraded: true,
        });
      }
      const mePayload = await verifyRes.json().catch(() => null);
      accountId = extractVerifiedAccountId(mePayload);
    } catch {
      return jsonResponse(200, {
        iceServers: DEFAULT_STUN_ICE_SERVERS,
        ttlSeconds: 300,
        turnConfigured: true,
        degraded: true,
      });
    }

    if (!accountId) {
      return jsonResponse(200, {
        iceServers: DEFAULT_STUN_ICE_SERVERS,
        ttlSeconds: 300,
        turnConfigured: true,
        degraded: true,
      });
    }

    const accountKey = `${region}:${turnTokenId}:${accountId}`;
    const cached = turnLimiter.getCached(accountKey);
    if (cached) {
      return jsonResponse(200, {
        iceServers: cached.iceServers,
        ttlSeconds: cached.ttlSeconds,
        turnConfigured: true,
      });
    }

    const outcome = await turnLimiter.coalesceMint(accountKey, async () => {
      // Re-check cache in case an earlier in-flight call just populated it.
      const rechecked = turnLimiter.getCached(accountKey);
      if (rechecked) {
        return { status: 200 as const, body: { iceServers: rechecked.iceServers, ttlSeconds: rechecked.ttlSeconds, turnConfigured: true } };
      }

      if (env.TURN_RATE_LIMITER) {
        try {
          const edgeLimit = await env.TURN_RATE_LIMITER.limit({ key: `turn:${accountKey}` });
          if (!edgeLimit.success) {
            return {
              status: 429 as const,
              body: { error: 'TURN credential issuance rate limit exceeded' },
              headers: { 'retry-after': '60' },
            };
          }
        } catch {
          // Edge limiter unavailable: fall through to isolate budget.
        }
      }

      const mintBudget = turnLimiter.tryConsumeMint(accountKey);
      if (!mintBudget.allowed) {
        return {
          status: 429 as const,
          body: { error: 'TURN credential issuance budget exceeded' },
          headers: { 'retry-after': String(mintBudget.retryAfterSec ?? 60) },
        };
      }

      try {
        const cfRes = await upstreamFetch(
          `${CF_TURN_API_ORIGIN}/v1/turn/keys/${encodeURIComponent(turnTokenId)}/credentials/generate-ice-servers`,
          {
            method: 'POST',
            headers: {
              authorization: `Bearer ${turnApiToken}`,
              'content-type': 'application/json',
            },
            body: JSON.stringify({ ttl: TURN_CREDENTIAL_TTL_SECONDS }),
            signal: AbortSignal.timeout(5_000),
          },
        );
        if (!cfRes.ok) {
          return {
            status: 200 as const,
            body: { iceServers: DEFAULT_STUN_ICE_SERVERS, ttlSeconds: 300, turnConfigured: true, degraded: true },
          };
        }
        const data = (await cfRes.json()) as { iceServers?: unknown };
        if (!Array.isArray(data?.iceServers) || data.iceServers.length === 0) {
          return {
            status: 200 as const,
            body: { iceServers: DEFAULT_STUN_ICE_SERVERS, ttlSeconds: 300, turnConfigured: true, degraded: true },
          };
        }
        turnLimiter.storeCached(accountKey, data.iceServers, TURN_CREDENTIAL_TTL_SECONDS);
        return {
          status: 200 as const,
          body: { iceServers: data.iceServers, ttlSeconds: TURN_CREDENTIAL_TTL_SECONDS, turnConfigured: true },
        };
      } catch {
        return {
          status: 200 as const,
          body: { iceServers: DEFAULT_STUN_ICE_SERVERS, ttlSeconds: 300, turnConfigured: true, degraded: true },
        };
      }
    });
    return jsonResponse(outcome.status, outcome.body, outcome.headers);
  }

  // Opt-in redacted web diagnostics ingestion -> Cloudflare R2 (`nara-diagnostics`).
  if (url.pathname === '/proxy/diagnostics') {
    if (request.method !== 'POST') {
      return jsonResponse(405, { error: 'Method not allowed' });
    }
    const fetchSite = request.headers.get('sec-fetch-site');
    if (fetchSite && fetchSite !== 'same-origin' && !(isLocalhost(url.hostname) && fetchSite === 'same-site')) {
      return jsonResponse(403, { error: 'Cross-site diagnostics request rejected' });
    }
    if (!env.DIAGNOSTICS_BUCKET) {
      return jsonResponse(503, { error: 'Diagnostics storage not configured' });
    }
    const authHeader = request.headers.get('authorization');
    if (!isValidAuthorizationHeader(authHeader) || !authHeader.startsWith('Bearer ')) {
      return jsonResponse(401, { error: 'Bearer authorization required for diagnostics' });
    }
    const bodyRead = await readTextWithByteLimit(request, DIAGNOSTICS_MAX_BODY_BYTES);
    if (!bodyRead.ok) {
      return bodyRead.reason === 'too-large'
        ? jsonResponse(413, { error: 'Diagnostics payload exceeds 32 KiB limit' })
        : jsonResponse(400, { error: 'Failed to read request body' });
    }
    let parsedRaw: unknown;
    try {
      parsedRaw = JSON.parse(bodyRead.text);
    } catch {
      return jsonResponse(400, { error: 'Invalid JSON body' });
    }
    const nowMs = Date.now();
    const batch = parseAndSanitizeDiagnosticsBatch(parsedRaw, nowMs);
    if (!batch) {
      return jsonResponse(400, { error: 'Invalid diagnostics batch schema' });
    }

    const tokenExpMs = parseBearerJwtExpMs(authHeader);
    if (tokenExpMs !== null && tokenExpMs <= nowMs) {
      return jsonResponse(401, { error: 'Expired account token' });
    }

    const tokenKey = `${batch.region}:${await sha256Hex(authHeader)}`;
    let accountId = diagnosticsLimiter.getCachedAccount(tokenKey);
    if (!accountId) {
      // Bound unverified /api/me probes independently of caller-supplied credentials.
      const clientIp = request.headers.get('cf-connecting-ip')?.trim() || 'anonymous';
      const admissionKey = `auth:${batch.region}:${clientIp}`;
      if (env.DIAGNOSTICS_RATE_LIMITER) {
        try {
          const edgeAuthLimit = await env.DIAGNOSTICS_RATE_LIMITER.limit({ key: `diag-${admissionKey}` });
          if (!edgeAuthLimit.success) {
            return jsonResponse(
              429,
              { error: 'Diagnostics authentication rate limit exceeded' },
              { 'retry-after': '60' },
            );
          }
        } catch {
          // Edge limiter unavailable: fall through to isolate admission budget.
        }
      }
      const preVerifyBudget = diagnosticsLimiter.checkUnverifiedAdmission(admissionKey);
      if (!preVerifyBudget.allowed) {
        return jsonResponse(
          429,
          { error: 'Diagnostics authentication rate limit exceeded' },
          { 'retry-after': String(preVerifyBudget.retryAfterSec ?? 60) },
        );
      }
      try {
        const verifyRes = await upstreamFetch(`${UPSTREAM_ORIGINS[batch.region].auth}/api/me`, {
          method: 'GET',
          headers: { authorization: authHeader, accept: 'application/json' },
          redirect: 'manual',
          signal: AbortSignal.timeout(8_000),
        });
        if (verifyRes.status === 401 || verifyRes.status === 403) {
          return jsonResponse(401, { error: 'Invalid or expired account token' });
        }
        if (!verifyRes.ok) {
          return jsonResponse(503, { error: 'Account verification temporarily unavailable' });
        }
        const mePayload = await verifyRes.json().catch(() => null);
        accountId = extractVerifiedAccountId(mePayload);
      } catch {
        return jsonResponse(503, { error: 'Account verification temporarily unavailable' });
      }
      if (!accountId) {
        return jsonResponse(401, { error: 'Unable to establish verified account identity' });
      }
      diagnosticsLimiter.storeCachedAccount(tokenKey, accountId, tokenExpMs);
    }

    const accountKey = `${batch.region}:${accountId}`;
    if (env.DIAGNOSTICS_RATE_LIMITER) {
      try {
        const edgeLimit = await env.DIAGNOSTICS_RATE_LIMITER.limit({ key: `diag:${accountKey}` });
        if (!edgeLimit.success) {
          return jsonResponse(
            429,
            { error: 'Diagnostics ingestion rate limit exceeded' },
            { 'retry-after': '60' },
          );
        }
      } catch {
        // Edge limiter unavailable: fall through to isolate budget.
      }
    }
    const budget = diagnosticsLimiter.checkRequest(accountKey);
    if (!budget.allowed) {
      return jsonResponse(
        429,
        { error: 'Diagnostics ingestion rate limit exceeded' },
        { 'retry-after': String(budget.retryAfterSec ?? 60) },
      );
    }

    const receivedAt = new Date(nowMs).toISOString();
    const datePrefix = receivedAt.slice(0, 10);
    const safeAccount = sanitizeAccountPathSegment(accountId);
    const batchId = generateTicketId();
    const objectKey = `v1/${datePrefix}/${batch.region}/${safeAccount}/${nowMs}-${batchId}.ndjson`;
    const cfRay = request.headers.get('cf-ray') ?? undefined;
    const cfMeta = (request as Request & { cf?: { country?: unknown } }).cf;
    const country = typeof cfMeta?.country === 'string' ? cfMeta.country.slice(0, 8) : undefined;

    let errorCount = 0;
    const lines = batch.events.map((ev) => {
      if (ev.level === 'error') errorCount += 1;
      return JSON.stringify({
        receivedAt,
        batchId,
        accountId: safeAccount,
        region: batch.region,
        buildVersion: batch.buildVersion,
        clientSessionId: batch.clientSessionId,
        locale: batch.locale,
        userAgent: batch.userAgent,
        online: batch.online,
        sentAt: batch.sentAt,
        ...(cfRay ? { cfRay } : {}),
        ...(country ? { country } : {}),
        ...ev,
      });
    });

    try {
      await env.DIAGNOSTICS_BUCKET.put(`${objectKey}`, `${lines.join('\n')}\n`, {
        httpMetadata: { contentType: 'application/x-ndjson; charset=utf-8' },
        customMetadata: {
          accountId: safeAccount,
          region: batch.region,
          buildVersion: batch.buildVersion,
          eventCount: String(batch.events.length),
          errorCount: String(errorCount),
        },
      });
    } catch {
      return jsonResponse(503, { error: 'Failed to persist diagnostics batch' });
    }

    return jsonResponse(202, {
      ok: true,
      batchId,
      stored: batch.events.length,
    });
  }

  // Cross-browser real-time draft sync (per-membership SQLite DO `DraftSyncHub`) + R2 attachment blobs (`nara-drafts`).
  const isDraftsWsRoute = url.pathname === '/proxy/drafts/ws';
  const isDraftsSnapshotRoute = url.pathname === '/proxy/drafts/snapshot';
  const isDraftsThreadsRoute = url.pathname === '/proxy/drafts/threads';
  const isDraftsNewThreadRoute = url.pathname === '/proxy/drafts/new-thread';
  const isDraftsBlobRoute =
    url.pathname.startsWith('/proxy/drafts/new-thread/blobs/') ||
    url.pathname.startsWith('/proxy/drafts/blobs/');
  if (
    isDraftsWsRoute ||
    isDraftsSnapshotRoute ||
    isDraftsThreadsRoute ||
    isDraftsNewThreadRoute ||
    isDraftsBlobRoute
  ) {
    const blobId = url.pathname.startsWith('/proxy/drafts/new-thread/blobs/')
      ? url.pathname.slice('/proxy/drafts/new-thread/blobs/'.length)
      : url.pathname.startsWith('/proxy/drafts/blobs/')
        ? url.pathname.slice('/proxy/drafts/blobs/'.length)
        : null;
    if (isDraftsBlobRoute && (!blobId || !DRAFTS_BLOB_ID_RE.test(blobId))) {
      return jsonResponse(400, { error: 'Invalid draft blob identifier' });
    }
    if (isDraftsWsRoute) {
      if (request.method !== 'GET') {
        return jsonResponse(405, { error: 'Method not allowed' });
      }
      if (request.headers.get('upgrade')?.toLowerCase() !== 'websocket') {
        return jsonResponse(426, { error: 'WebSocket upgrade required' });
      }
    } else if (isDraftsSnapshotRoute) {
      if (request.method !== 'GET') {
        return jsonResponse(405, { error: 'Method not allowed' });
      }
    } else if (isDraftsThreadsRoute) {
      if (request.method !== 'PUT') {
        return jsonResponse(405, { error: 'Method not allowed' });
      }
    } else if (request.method !== 'GET' && request.method !== 'PUT' && request.method !== 'DELETE') {
      return jsonResponse(405, { error: 'Method not allowed' });
    }

    const fetchSite = request.headers.get('sec-fetch-site');
    if (fetchSite && fetchSite !== 'same-origin' && !(isLocalhost(url.hostname) && fetchSite === 'same-site')) {
      return jsonResponse(403, { error: 'Cross-site draft request rejected' });
    }

    if ((isDraftsWsRoute || isDraftsSnapshotRoute || isDraftsThreadsRoute) && !env.DRAFT_SYNC_HUB) {
      return jsonResponse(503, { error: 'Live draft sync not configured' });
    }
    if (isDraftsBlobRoute && !env.DRAFTS_BUCKET) {
      return jsonResponse(503, { error: 'Draft attachment storage not configured' });
    }
    if (isDraftsNewThreadRoute && !env.DRAFT_SYNC_HUB && !env.DRAFTS_BUCKET) {
      return jsonResponse(503, { error: 'Draft storage not configured' });
    }

    const regionParam = url.searchParams.get('region') ?? request.headers.get('x-nara-region');
    if (regionParam !== 'cn' && regionParam !== 'global') {
      return jsonResponse(400, { error: 'Valid region ("cn" | "global") is required' });
    }
    const region: ProxyRegion = regionParam;

    let authHeader = request.headers.get('authorization');
    if (isDraftsWsRoute && (!authHeader || !authHeader.startsWith('Bearer '))) {
      const isHttps = url.protocol === 'https:';
      const cookieHeader = request.headers.get('cookie');
      const rawTicketId = url.searchParams.get('ws_ticket');
      const ticketId = rawTicketId && TICKET_ID_RE.test(rawTicketId) ? rawTicketId : null;
      const ticketCookieRaw = ticketId ? readCookie(cookieHeader, wsTicketCookieName(isHttps, ticketId)) : null;
      const serviceCookieRaw = readCookie(cookieHeader, wsCookieName(isHttps, 'draft-sync'));
      const decodedTicket = ticketCookieRaw ? decodeBase64Url(ticketCookieRaw) : null;
      const decodedService = serviceCookieRaw ? decodeBase64Url(serviceCookieRaw) : null;
      if (isValidAuthorizationHeader(decodedTicket) && isAuthAllowedForWsService(decodedTicket, 'draft-sync')) {
        authHeader = decodedTicket;
      } else if (isValidAuthorizationHeader(decodedService) && isAuthAllowedForWsService(decodedService, 'draft-sync')) {
        authHeader = decodedService;
      }
    }
    if (!isValidAuthorizationHeader(authHeader) || !authHeader.startsWith('Bearer ')) {
      return jsonResponse(401, { error: 'Bearer authorization required for drafts' });
    }
    const nowMs = Date.now();
    const tokenExpMs = parseBearerJwtExpMs(authHeader);
    if (tokenExpMs !== null && tokenExpMs <= nowMs) {
      return jsonResponse(401, { error: 'Expired account token' });
    }

    const tokenKey = `${region}:${await sha256Hex(authHeader)}`;
    let accountId = draftsLimiter.getCachedAccount(tokenKey);
    if (!accountId) {
      const clientIp = request.headers.get('cf-connecting-ip')?.trim() || 'anonymous';
      const admissionKey = `draft-auth:${region}:${clientIp}`;
      if (env.DRAFTS_RATE_LIMITER) {
        try {
          const edgeAuthLimit = await env.DRAFTS_RATE_LIMITER.limit({ key: admissionKey });
          if (!edgeAuthLimit.success) {
            return jsonResponse(
              429,
              { error: 'Draft authentication rate limit exceeded' },
              { 'retry-after': '60' },
            );
          }
        } catch {
          // Edge limiter unavailable: fall through to isolate admission budget.
        }
      }
      const preVerifyBudget = draftsLimiter.checkUnverifiedAdmission(admissionKey);
      if (!preVerifyBudget.allowed) {
        return jsonResponse(
          429,
          { error: 'Draft authentication rate limit exceeded' },
          { 'retry-after': String(preVerifyBudget.retryAfterSec ?? 60) },
        );
      }
      try {
        const verifyRes = await upstreamFetch(`${UPSTREAM_ORIGINS[region].auth}/api/me`, {
          method: 'GET',
          headers: { authorization: authHeader, accept: 'application/json' },
          redirect: 'manual',
          signal: AbortSignal.timeout(8_000),
        });
        if (verifyRes.status === 401 || verifyRes.status === 403) {
          return jsonResponse(401, { error: 'Invalid or expired account token' });
        }
        if (!verifyRes.ok) {
          return jsonResponse(503, { error: 'Account verification temporarily unavailable' });
        }
        const mePayload = await verifyRes.json().catch(() => null);
        accountId = extractVerifiedDraftNamespace(mePayload);
      } catch {
        return jsonResponse(503, { error: 'Account verification temporarily unavailable' });
      }
      if (!accountId) {
        return jsonResponse(401, { error: 'Unable to establish verified account identity' });
      }
      draftsLimiter.storeCachedAccount(tokenKey, accountId, tokenExpMs);
    }

    const accountKey = `${region}:${accountId}`;
    if (env.DRAFTS_RATE_LIMITER) {
      try {
        const edgeLimit = await env.DRAFTS_RATE_LIMITER.limit({ key: `draft:${accountKey}` });
        if (!edgeLimit.success) {
          return jsonResponse(
            429,
            { error: 'Draft sync rate limit exceeded' },
            { 'retry-after': '60' },
          );
        }
      } catch {
        // Edge limiter unavailable: fall through to isolate budget.
      }
    }
    const budget = draftsLimiter.checkRequest(accountKey);
    if (!budget.allowed) {
      return jsonResponse(
        429,
        { error: 'Draft sync rate limit exceeded' },
        { 'retry-after': String(budget.retryAfterSec ?? 60) },
      );
    }

    const safeAccount = sanitizeAccountPathSegment(accountId);
    const draftKey = `v1/${region}/${safeAccount}/new-thread.json`;
    const blobKeyFor = (id: string) => `v1/${region}/${safeAccount}/blobs/${id}`;
    const isBlobRoute = isDraftsBlobRoute;

    // Route live WS, metadata/thread draft operations, and reference-checked blob DELETEs
    // through the per-membership SQLite DO. Binary blob GET/PUT stays direct to R2.
    if ((!isBlobRoute || (blobId && request.method === 'DELETE')) && env.DRAFT_SYNC_HUB) {
      const stub = env.DRAFT_SYNC_HUB.get(env.DRAFT_SYNC_HUB.idFromName(`${region}:${safeAccount}`));
      const rawClientId = url.searchParams.get('clientId') ?? request.headers.get('x-nara-client-id') ?? '';
      const doHeaders = new Headers();
      doHeaders.set('x-nara-region', region);
      doHeaders.set('x-nara-account', safeAccount);
      if (rawClientId.trim()) {
        doHeaders.set('x-nara-client-id', rawClientId.trim().slice(0, 64));
      }

      if (isDraftsWsRoute) {
        const authExpMs = tokenExpMs !== null ? tokenExpMs : nowMs + 60 * 60 * 1000;
        doHeaders.set('x-nara-auth-exp', String(authExpMs));
        doHeaders.set('upgrade', 'websocket');
        doHeaders.set('connection', 'Upgrade');
        for (const h of ['sec-websocket-key', 'sec-websocket-version', 'sec-websocket-protocol', 'sec-websocket-extensions']) {
          const val = request.headers.get(h);
          if (val) doHeaders.set(h, val);
        }
        return stub.fetch(new Request('https://draft-sync.internal/ws', { method: 'GET', headers: doHeaders }));
      }

      const contentType = request.headers.get('content-type');
      if (contentType) doHeaders.set('content-type', contentType);
      const contentLength = request.headers.get('content-length');
      if (contentLength) doHeaders.set('content-length', contentLength);

      const internalPath = isBlobRoute && blobId
        ? `/blobs/${encodeURIComponent(blobId)}`
        : isDraftsSnapshotRoute
          ? '/snapshot'
          : isDraftsThreadsRoute
            ? '/thread'
            : '/new-thread';
      const internalParams = new URLSearchParams();
      if (isDraftsNewThreadRoute && request.method === 'DELETE') {
        const expectedServerRev = url.searchParams.get('expectedServerRev');
        const blobIds = url.searchParams.get('blobIds');
        const updatedAt = url.searchParams.get('updatedAt');
        if (expectedServerRev !== null) internalParams.set('expectedServerRev', expectedServerRev);
        if (blobIds !== null) internalParams.set('blobIds', blobIds);
        if (updatedAt !== null) internalParams.set('updatedAt', updatedAt);
      }
      const qs = internalParams.toString();
      const doUrl = `https://draft-sync.internal${internalPath}${qs ? `?${qs}` : ''}`;
      let forwardBody: string | undefined;
      if (request.method !== 'GET' && request.method !== 'DELETE') {
        const bodyRead = await readTextWithByteLimit(request, 192 * 1024);
        if (!bodyRead.ok) {
          return bodyRead.reason === 'too-large'
            ? jsonResponse(413, { error: 'Draft payload exceeds limit' })
            : jsonResponse(400, { error: 'Failed to read draft body' });
        }
        forwardBody = bodyRead.text;
        doHeaders.delete('content-length');
      }
      return stub.fetch(
        new Request(doUrl, {
          method: request.method,
          headers: doHeaders,
          ...(forwardBody ? { body: forwardBody } : {}),
        }),
      );
    }

    if (!env.DRAFTS_BUCKET) {
      return jsonResponse(503, { error: 'Draft storage not configured' });
    }

    const readExistingDraftWithMeta = async (): Promise<{
      draft: CloudNewThreadDraft | null;
      etag: string | undefined;
      exists: boolean;
    }> => {
      const obj = await env.DRAFTS_BUCKET!.get(draftKey);
      if (!obj) return { draft: null, etag: undefined, exists: false };
      try {
        const text = await obj.text();
        return { draft: parseStoredCloudDraft(JSON.parse(text)), etag: obj.etag, exists: true };
      } catch {
        return { draft: null, etag: obj.etag, exists: true };
      }
    };

    if (isBlobRoute && blobId) {
      const key = blobKeyFor(blobId);
      if (request.method === 'GET') {
        let obj: DraftsR2Object | null;
        try {
          obj = await env.DRAFTS_BUCKET.get(key);
        } catch {
          return jsonResponse(503, { error: 'Failed to read draft attachment' });
        }
        if (!obj || !obj.body) {
          return jsonResponse(404, { error: 'Draft attachment not found' });
        }
        return new Response(obj.body, {
          status: 200,
          headers: {
            'content-type': sanitizeMimeTypeHeader(obj.httpMetadata?.contentType ?? null),
            'content-length': String(obj.size),
            'cache-control': 'private, no-store',
            'x-content-type-options': 'nosniff',
            'content-disposition': 'attachment',
          },
        });
      }
      if (request.method === 'PUT') {
        const readRes = await readBytesWithLimit(request, DRAFTS_MAX_BLOB_BYTES);
        if (!readRes.ok) {
          if (readRes.reason === 'too-large') {
            return jsonResponse(413, { error: 'Draft attachment exceeds 25 MiB limit' });
          }
          return jsonResponse(400, {
            error: readRes.reason === 'empty' ? 'Draft attachment cannot be empty' : 'Failed to read attachment body',
          });
        }
        const contentType = sanitizeMimeTypeHeader(request.headers.get('content-type'));
        const rawSha256 = request.headers.get('x-nara-sha256')?.trim() ?? '';
        const sha256Meta = DRAFTS_SHA256_RE.test(rawSha256) ? rawSha256.toLowerCase() : undefined;

        // Enforce per-account stored-blob quota (50 MiB total / 20 blobs max) against actual R2 objects
        // so direct blob PUTs without metadata saves cannot bypass storage limits.
        if (typeof env.DRAFTS_BUCKET.list === 'function') {
          const blobsPrefix = `v1/${region}/${safeAccount}/blobs/`;
          let storedBytes = 0;
          let storedCount = 0;
          let replacingExisting = false;
          let cursor: string | undefined;
          let pages = 0;
          try {
            while (pages < 10) {
              pages += 1;
              const page = await env.DRAFTS_BUCKET.list({
                prefix: blobsPrefix,
                cursor,
                limit: 100,
              });
              for (const item of page.objects) {
                if (item.key === key) {
                  replacingExisting = true;
                  continue;
                }
                storedCount += 1;
                storedBytes += Number.isFinite(item.size) && item.size > 0 ? item.size : 0;
              }
              if (!page.truncated || !page.cursor) break;
              cursor = page.cursor;
            }
          } catch {
            return jsonResponse(503, { error: 'Failed to verify draft storage quota' });
          }
          if (!replacingExisting && storedCount >= DRAFTS_MAX_ATTACHMENTS) {
            return jsonResponse(413, { error: 'Draft attachment count limit exceeded' });
          }
          if (storedBytes + readRes.bytes.byteLength > DRAFTS_MAX_TOTAL_CLOUD_BYTES) {
            return jsonResponse(413, { error: 'Draft storage exceeds 50 MiB total limit' });
          }
        }

        try {
          await env.DRAFTS_BUCKET.put(key, readRes.bytes, {
            httpMetadata: { contentType },
            customMetadata: {
              accountId: safeAccount,
              region,
              size: String(readRes.bytes.byteLength),
              ...(sha256Meta ? { sha256: sha256Meta } : {}),
            },
          });
        } catch {
          return jsonResponse(503, { error: 'Failed to store draft attachment' });
        }
        return jsonResponse(200, { ok: true, blobId, size: readRes.bytes.byteLength });
      }
      // DELETE blob: verify the current committed draft does not reference this blob before deleting.
      try {
        const { draft: existingDraft } = await readExistingDraftWithMeta();
        if (
          existingDraft &&
          !existingDraft.cleared &&
          existingDraft.attachments.some((att) => att.blobId === blobId)
        ) {
          return jsonResponse(409, { error: 'Draft attachment still referenced', blobId });
        }
      } catch {
        return jsonResponse(503, { error: 'Failed to verify draft attachment references' });
      }
      try {
        await env.DRAFTS_BUCKET.delete(key);
      } catch {
        return jsonResponse(503, { error: 'Failed to delete draft attachment' });
      }
      return jsonResponse(200, { ok: true, blobId });
    }

    // Metadata route: /proxy/drafts/new-thread
    if (request.method === 'GET') {
      try {
        const { draft: existing } = await readExistingDraftWithMeta();
        return jsonResponse(200, { draft: existing });
      } catch {
        return jsonResponse(503, { error: 'Failed to read draft' });
      }
    }

    if (request.method === 'PUT') {
      const bodyRead = await readTextWithByteLimit(request, DRAFTS_MAX_JSON_BYTES);
      if (!bodyRead.ok) {
        return bodyRead.reason === 'too-large'
          ? jsonResponse(413, { error: 'Draft payload exceeds 128 KiB limit' })
          : jsonResponse(400, { error: 'Failed to read draft body' });
      }
      let parsedRaw: unknown;
      try {
        parsedRaw = JSON.parse(bodyRead.text);
      } catch {
        return jsonResponse(400, { error: 'Invalid JSON body' });
      }
      const input = parsePutCloudDraftInput(parsedRaw, nowMs);
      if (!input) {
        return jsonResponse(400, { error: 'Invalid draft payload schema' });
      }

      let existingSnap: { draft: CloudNewThreadDraft | null; etag: string | undefined; exists: boolean };
      try {
        existingSnap = await readExistingDraftWithMeta();
      } catch {
        return jsonResponse(503, { error: 'Failed to read existing draft' });
      }
      const existing = existingSnap.draft;
      const currentRev = existing?.serverRev ?? 0;
      if (!input.force && input.expectedServerRev !== undefined && input.expectedServerRev !== currentRev) {
        return jsonResponse(409, { error: 'Draft conflict', draft: existing });
      }

      // Verify that blobs marked `cloudStored: true` still exist in R2 (protects against
      // 7-day blob lifecycle expiry or concurrent deletion before a rebased metadata commit).
      let verifiedAttachments = input.attachments;
      if (typeof env.DRAFTS_BUCKET.head === 'function' && input.attachments.some((att) => att.cloudStored)) {
        const checked = await Promise.all(
          input.attachments.map(async (att) => {
            if (!att.cloudStored) return att;
            try {
              const head = await env.DRAFTS_BUCKET!.head!(blobKeyFor(att.blobId));
              return head ? att : { ...att, cloudStored: false };
            } catch {
              return att;
            }
          }),
        );
        verifiedAttachments = checked;
      }

      const incarnationId = existing?.incarnationId ?? crypto.randomUUID();
      const preservedPermissionMode = input.hasPermissionMode
        ? input.permissionMode
        : existing &&
            !existing.cleared &&
            existing.executorId === input.executorId &&
            existing.workingDir === input.workingDir
          ? existing.permissionMode
          : undefined;
      const stored: CloudNewThreadDraft = {
        schemaVersion: 1,
        incarnationId,
        prompt: input.prompt,
        executorId: input.executorId,
        workingDir: input.workingDir,
        modelSelection: input.modelSelection,
        ...(preservedPermissionMode ? { permissionMode: preservedPermissionMode } : {}),
        attachments: verifiedAttachments,
        serverRev: currentRev + 1,
        updatedAt: input.updatedAt,
        cleared: false,
      };

      const onlyIf: DraftsR2Conditional | undefined = input.force
        ? undefined
        : existingSnap.exists
          ? existingSnap.etag
            ? { etagMatches: existingSnap.etag }
            : undefined
          : { etagDoesNotMatch: '*' };

      try {
        const putResult = await env.DRAFTS_BUCKET.put(draftKey, JSON.stringify(stored), {
          httpMetadata: { contentType: 'application/json; charset=utf-8' },
          customMetadata: {
            accountId: safeAccount,
            region,
            serverRev: String(stored.serverRev),
          },
          ...(onlyIf ? { onlyIf } : {}),
        });
        if (onlyIf && putResult === null) {
          const latest = await readExistingDraftWithMeta().catch(() => ({
            draft: existing,
            etag: undefined,
            exists: existingSnap.exists,
          }));
          return jsonResponse(409, { error: 'Draft conflict', draft: latest.draft });
        }
      } catch {
        return jsonResponse(503, { error: 'Failed to persist draft' });
      }

      // Only clean up removed blobs AFTER the winning conditional write commits,
      // and re-check the latest committed metadata so a concurrent rebase retaining a blob
      // is never left with a dangling reference.
      if (existing?.attachments.length) {
        const nextBlobIds = new Set(stored.attachments.map((att) => att.blobId));
        const candidateRemoved = existing.attachments
          .filter((att) => !nextBlobIds.has(att.blobId))
          .map((att) => att.blobId);
        if (candidateRemoved.length > 0) {
          const latestAfterCommit = await readExistingDraftWithMeta().catch(() => ({
            draft: stored,
            etag: undefined,
            exists: true,
          }));
          const liveBlobIds = new Set(
            (latestAfterCommit.draft?.attachments ?? stored.attachments).map((att) => att.blobId),
          );
          const removedKeys = candidateRemoved
            .filter((id) => !liveBlobIds.has(id))
            .map((id) => blobKeyFor(id));
          if (removedKeys.length > 0) {
            await env.DRAFTS_BUCKET.delete(removedKeys).catch(() => undefined);
          }
        }
      }

      return jsonResponse(200, { ok: true, draft: stored });
    }

    // DELETE /proxy/drafts/new-thread
    let existingSnap: { draft: CloudNewThreadDraft | null; etag: string | undefined; exists: boolean };
    try {
      existingSnap = await readExistingDraftWithMeta();
    } catch {
      return jsonResponse(503, { error: 'Failed to read existing draft' });
    }
    const existing = existingSnap.draft;
    const rawExpectedRev = url.searchParams.get('expectedServerRev');
    let hasExpectedRev = false;
    if (rawExpectedRev !== null && rawExpectedRev !== '') {
      const expectedRev = Number(rawExpectedRev);
      if (!Number.isSafeInteger(expectedRev) || expectedRev < 0) {
        return jsonResponse(400, { error: 'Invalid expectedServerRev' });
      }
      hasExpectedRev = true;
      if (existing && !existing.cleared && existing.serverRev !== expectedRev) {
        return jsonResponse(409, { error: 'Draft conflict', draft: existing });
      }
    }

    const keysToDelete = new Set<string>();
    if (existing?.attachments.length) {
      for (const att of existing.attachments) {
        keysToDelete.add(blobKeyFor(att.blobId));
      }
    }
    const extraBlobIds = url.searchParams.get('blobIds');
    if (extraBlobIds) {
      for (const rawId of extraBlobIds.split(',').slice(0, DRAFTS_MAX_ATTACHMENTS)) {
        const trimmed = rawId.trim();
        if (DRAFTS_BLOB_ID_RE.test(trimmed)) {
          keysToDelete.add(blobKeyFor(trimmed));
        }
      }
    }

    if (existing?.cleared && keysToDelete.size === 0) {
      return jsonResponse(200, { ok: true, draft: existing });
    }

    const rawDeleteUpdatedAt = url.searchParams.get('updatedAt');
    let normalizedDeleteUpdatedAt = nowMs;
    if (rawDeleteUpdatedAt !== null && rawDeleteUpdatedAt !== '') {
      const parsedTs = Number(rawDeleteUpdatedAt);
      if (Number.isFinite(parsedTs)) {
        const floored = Math.floor(parsedTs);
        const maxPast = nowMs - 30 * 24 * 60 * 60 * 1000;
        const maxFuture = nowMs + 5 * 60 * 1000;
        if (floored >= maxPast && floored <= maxFuture) {
          normalizedDeleteUpdatedAt = floored;
        }
      }
    }

    const tombstone: CloudNewThreadDraft = {
      schemaVersion: 1,
      incarnationId: existing?.incarnationId ?? crypto.randomUUID(),
      prompt: '',
      executorId: '',
      workingDir: '',
      modelSelection: null,
      attachments: [],
      serverRev: (existing?.serverRev ?? 0) + 1,
      updatedAt: normalizedDeleteUpdatedAt,
      cleared: true,
    };
    const deleteOnlyIf: DraftsR2Conditional | undefined = !hasExpectedRev
      ? undefined
      : existingSnap.exists
        ? existingSnap.etag
          ? { etagMatches: existingSnap.etag }
          : undefined
        : { etagDoesNotMatch: '*' };

    try {
      const putResult = await env.DRAFTS_BUCKET.put(draftKey, JSON.stringify(tombstone), {
        httpMetadata: { contentType: 'application/json; charset=utf-8' },
        customMetadata: {
          accountId: safeAccount,
          region,
          serverRev: String(tombstone.serverRev),
          cleared: '1',
        },
        ...(deleteOnlyIf ? { onlyIf: deleteOnlyIf } : {}),
      });
      if (deleteOnlyIf && putResult === null) {
        const latest = await readExistingDraftWithMeta().catch(() => ({
          draft: existing,
          etag: undefined,
          exists: existingSnap.exists,
        }));
        return jsonResponse(409, { error: 'Draft conflict', draft: latest.draft });
      }
    } catch {
      return jsonResponse(503, { error: 'Failed to clear draft' });
    }

    // Only delete attachment blobs AFTER the tombstone commit wins.
    if (keysToDelete.size > 0) {
      await env.DRAFTS_BUCKET.delete([...keysToDelete]).catch(() => undefined);
    }

    return jsonResponse(200, { ok: true, draft: tombstone });
  }

  const legacyMediaUploadMatch = LEGACY_MEDIA_UPLOAD_ROUTE_RE.exec(url.pathname);
  if (legacyMediaUploadMatch) {
    const cancelRequestBody = async () => {
      if (request.body && !request.body.locked) {
        await request.body.cancel().catch(() => undefined);
      }
    };
    if (request.method !== 'PUT') {
      await cancelRequestBody();
      return jsonResponse(405, { error: 'Method not allowed' });
    }
    const fetchSite = request.headers.get('sec-fetch-site');
    if (fetchSite && fetchSite !== 'same-origin' && !(isLocalhost(url.hostname) && fetchSite === 'same-site')) {
      await cancelRequestBody();
      return jsonResponse(403, { error: 'Cross-site media upload request rejected' });
    }
    const authHeader = request.headers.get('authorization');
    if (!isValidAuthorizationHeader(authHeader) || !authHeader.startsWith('Bearer ')) {
      await cancelRequestBody();
      return jsonResponse(401, { error: 'Bearer authorization required for media upload' });
    }
    if (request.headers.has('content-encoding')) {
      await cancelRequestBody();
      return jsonResponse(400, { code: 'INVALID_UPLOAD_ENCODING', error: 'Encoded upload bodies are not supported', retryable: false });
    }
    const rawContentLength = request.headers.get('content-length')?.trim();
    if (!rawContentLength) {
      await cancelRequestBody();
      return jsonResponse(411, { code: 'LENGTH_REQUIRED', error: 'Content-Length header is required', retryable: false });
    }
    if (!/^\d+$/.test(rawContentLength)) {
      await cancelRequestBody();
      return jsonResponse(400, { code: 'INVALID_CONTENT_LENGTH', error: 'Invalid Content-Length header', retryable: false });
    }
    const size = Number(rawContentLength);
    if (!Number.isSafeInteger(size) || size <= 0) {
      await cancelRequestBody();
      return jsonResponse(400, { code: 'INVALID_MEDIA_SIZE', error: 'Upload body must be non-empty', retryable: false });
    }
    if (size > LEGACY_MEDIA_UPLOAD_MAX_BYTES) {
      await cancelRequestBody();
      return jsonResponse(413, { code: 'MEDIA_TOO_LARGE', error: 'Attachment exceeds maximum upload size', retryable: false });
    }
    if (!request.body) {
      return jsonResponse(400, { code: 'EMPTY_UPLOAD_BODY', error: 'Missing upload body', retryable: false });
    }

    const region = legacyMediaUploadMatch[1] as ProxyRegion;
    const contentType = sanitizeMimeTypeHeader(request.headers.get('content-type'));
    const rawExt = (url.searchParams.get('ext') ?? '').trim().replace(/^\.+/, '');
    const ext = LEGACY_MEDIA_UPLOAD_EXT_RE.test(rawExt) ? rawExt.toLowerCase() : 'bin';
    const preferAccelerate = url.searchParams.get('route') === 'accelerate';
    const deviceLinkOrigin = UPSTREAM_ORIGINS[region]['device-link'];

    const presignSignal = request.signal
      ? AbortSignal.any([AbortSignal.timeout(12_000), request.signal])
      : AbortSignal.timeout(12_000);
    let presignRes: Response;
    try {
      presignRes = await upstreamFetch(`${deviceLinkOrigin}/api/device-link/media/presign-put`, {
        method: 'POST',
        headers: {
          authorization: authHeader,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ size, contentType, ext }),
        redirect: 'manual',
        signal: presignSignal,
      });
    } catch (err) {
      await cancelRequestBody();
      if (request.signal?.aborted) {
        return jsonResponse(408, { code: 'UPLOAD_ABORTED', error: 'Attachment upload aborted', retryable: false });
      }
      const isTimeout = err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError');
      return jsonResponse(isTimeout ? 504 : 502, {
        code: isTimeout ? 'PRESIGN_TIMEOUT' : 'PRESIGN_NETWORK_ERROR',
        error: isTimeout ? 'Attachment presign timed out' : 'Attachment presign request failed',
        retryable: true,
      });
    }

    if (!presignRes.ok) {
      await cancelRequestBody();
      const errRead = await readResponseTextWithByteLimit(presignRes, LEGACY_MEDIA_PRESIGN_MAX_RESPONSE_BYTES);
      let parsedErr: unknown = null;
      if (errRead.ok && errRead.text) {
        try {
          parsedErr = JSON.parse(errRead.text);
        } catch {
          parsedErr = null;
        }
      }
      const status = presignRes.status >= 300 && presignRes.status < 400 ? 502 : presignRes.status;
      const detail = extractUpstreamErrorDetail(
        parsedErr,
        `HTTP_${status}`,
        `Attachment presign failed (HTTP ${status})`,
      );
      const retryAfter = presignRes.headers.get('retry-after');
      const retryable =
        detail.code !== 'MEDIA_QUOTA' && (status === 408 || status === 429 || status >= 500);
      return jsonResponse(
        status,
        { code: detail.code, error: detail.message, retryable },
        retryAfter && (status === 429 || status === 503) ? { 'retry-after': retryAfter } : undefined,
      );
    }

    const presignRead = await readResponseTextWithByteLimit(presignRes, LEGACY_MEDIA_PRESIGN_MAX_RESPONSE_BYTES);
    if (!presignRead.ok && presignRead.reason === 'read-error') {
      await cancelRequestBody();
      if (request.signal?.aborted) {
        return jsonResponse(408, { code: 'UPLOAD_ABORTED', error: 'Attachment upload aborted', retryable: false });
      }
      const isTimeout = presignSignal.aborted;
      return jsonResponse(isTimeout ? 504 : 502, {
        code: isTimeout ? 'PRESIGN_TIMEOUT' : 'PRESIGN_NETWORK_ERROR',
        error: isTimeout ? 'Attachment presign timed out' : 'Attachment presign response read failed',
        retryable: true,
      });
    }
    let presigned: { putUrl?: unknown; key?: unknown; accelerateUrl?: unknown } | null = null;
    if (presignRead.ok && presignRead.text) {
      try {
        const parsed = JSON.parse(presignRead.text);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          presigned = parsed as { putUrl?: unknown; key?: unknown; accelerateUrl?: unknown };
        }
      } catch {
        presigned = null;
      }
    }
    const key = typeof presigned?.key === 'string' ? presigned.key.trim() : '';
    const safePutUrl = validatePresignedStorageUrl(presigned?.putUrl, region);
    const safeAccelerateUrl =
      presigned?.accelerateUrl !== presigned?.putUrl
        ? validatePresignedStorageUrl(presigned?.accelerateUrl, region)
        : null;

    const cleanupPresignedObject = async (objectKey: string): Promise<boolean> => {
      const work = upstreamFetch(`${deviceLinkOrigin}/api/device-link/media`, {
        method: 'DELETE',
        headers: {
          authorization: authHeader,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ key: objectKey }),
        redirect: 'manual',
        signal: AbortSignal.timeout(5_000),
      })
        .then(async (res) => {
          await res.body?.cancel().catch(() => undefined);
          return res.ok || res.status === 404;
        })
        .catch(() => false);
      if (typeof ctx?.waitUntil === 'function') {
        ctx.waitUntil(work);
      }
      return work;
    };

    if (!key || !safePutUrl) {
      await cancelRequestBody();
      const cleaned = key ? await cleanupPresignedObject(key) : true;
      return jsonResponse(502, {
        code: 'INVALID_PRESIGN_URL',
        error: 'Invalid attachment upload URL',
        retryable: false,
        ...(!cleaned && key ? { cleanupPendingKey: key } : {}),
      });
    }

    const uploadUrl = preferAccelerate && safeAccelerateUrl ? safeAccelerateUrl : safePutUrl;
    const hasAccelerate = Boolean(safeAccelerateUrl);
    const FixedLengthStreamCtor = (
      globalThis as unknown as {
        FixedLengthStream?: new (length: number) => TransformStream<Uint8Array, Uint8Array>;
      }
    ).FixedLengthStream;
    let outgoingBody: BodyInit = request.body;
    let pipeFailed = false;
    let pipePromise: Promise<void> | null = null;
    if (typeof FixedLengthStreamCtor === 'function') {
      const fixedStream = new FixedLengthStreamCtor(size);
      pipePromise = request.body.pipeTo(fixedStream.writable).catch(() => {
        pipeFailed = true;
      });
      outgoingBody = fixedStream.readable;
    }

    const putHeaders = new Headers({
      'content-type': contentType,
      'x-oss-object-acl': 'private',
    });
    if (typeof FixedLengthStreamCtor !== 'function') {
      putHeaders.set('content-length', String(size));
    }

    try {
      const putRes = await upstreamFetch(uploadUrl, {
        method: 'PUT',
        headers: putHeaders,
        body: outgoingBody,
        redirect: 'manual',
        ...(request.signal ? { signal: request.signal } : {}),
      });
      await putRes.body?.cancel().catch(() => undefined);
      if (putRes.ok) {
        if (pipePromise) {
          await pipePromise;
        }
        if (request.signal?.aborted) {
          const cleaned = await cleanupPresignedObject(key);
          return jsonResponse(408, {
            code: 'UPLOAD_ABORTED',
            error: 'Attachment upload aborted',
            retryable: false,
            hasAccelerate,
            ...(!cleaned ? { cleanupPendingKey: key } : {}),
          });
        }
        if (pipeFailed) {
          const cleaned = await cleanupPresignedObject(key);
          return jsonResponse(502, {
            code: 'OSS_PUT_NETWORK_ERROR',
            error: 'Attachment upload stream failed',
            retryable: true,
            hasAccelerate,
            ...(!cleaned ? { cleanupPendingKey: key } : {}),
          });
        }
        return jsonResponse(
          200,
          { key },
          !/[\r\n]/.test(key) ? { 'x-nara-media-key': key } : undefined,
        );
      }
      if (outgoingBody instanceof ReadableStream && !outgoingBody.locked) {
        await outgoingBody.cancel().catch(() => undefined);
      }
      const cleaned = await cleanupPresignedObject(key);
      const cleanupExtra = !cleaned ? { cleanupPendingKey: key } : {};
      if (putRes.status === 408 || putRes.status === 504) {
        return jsonResponse(504, {
          code: 'OSS_PUT_TIMEOUT',
          error: `Attachment upload timed out (HTTP ${putRes.status})`,
          upstreamStatus: putRes.status,
          retryable: true,
          hasAccelerate,
          ...cleanupExtra,
        });
      }
      if (putRes.status === 429) {
        const ossRetryAfter = putRes.headers.get('retry-after');
        return jsonResponse(
          429,
          {
            code: 'OSS_PUT_RATE_LIMITED',
            error: 'Attachment upload rate limited (HTTP 429)',
            upstreamStatus: 429,
            retryable: true,
            hasAccelerate,
            ...cleanupExtra,
          },
          ossRetryAfter ? { 'retry-after': ossRetryAfter } : undefined,
        );
      }
      if (putRes.status === 413) {
        return jsonResponse(413, {
          code: 'MEDIA_TOO_LARGE',
          error: 'Attachment exceeds upload size limit',
          upstreamStatus: 413,
          retryable: false,
          hasAccelerate,
          ...cleanupExtra,
        });
      }
      if (putRes.status >= 500) {
        const ossRetryAfter = putRes.status === 503 ? putRes.headers.get('retry-after') : null;
        return jsonResponse(
          502,
          {
            code: 'OSS_PUT_UPSTREAM_ERROR',
            error: `Attachment upload failed (HTTP ${putRes.status})`,
            upstreamStatus: putRes.status,
            retryable: true,
            hasAccelerate,
            ...cleanupExtra,
          },
          ossRetryAfter ? { 'retry-after': ossRetryAfter } : undefined,
        );
      }
      return jsonResponse(502, {
        code: 'OSS_PUT_REJECTED',
        error: `Attachment upload rejected (HTTP ${putRes.status})`,
        upstreamStatus: putRes.status,
        retryable: false,
        hasAccelerate,
        ...cleanupExtra,
      });
    } catch (err) {
      if (outgoingBody instanceof ReadableStream && !outgoingBody.locked) {
        await outgoingBody.cancel().catch(() => undefined);
      }
      const cleaned = await cleanupPresignedObject(key);
      const cleanupExtra = !cleaned ? { cleanupPendingKey: key } : {};
      if (request.signal?.aborted) {
        return jsonResponse(408, {
          code: 'UPLOAD_ABORTED',
          error: 'Attachment upload aborted',
          retryable: false,
          hasAccelerate,
          ...cleanupExtra,
        });
      }
      const isTimeout = err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError');
      return jsonResponse(isTimeout ? 504 : 502, {
        code: isTimeout ? 'OSS_PUT_TIMEOUT' : 'OSS_PUT_NETWORK_ERROR',
        error: isTimeout ? 'Attachment upload timed out' : 'Attachment upload failed',
        retryable: true,
        hasAccelerate,
        ...cleanupExtra,
      });
    }
  }

  const target = parseProxyTarget(url.pathname);
  if (!target) {
    return jsonResponse(404, { error: 'Unknown proxy route' });
  }

  const upstreamOrigin = UPSTREAM_ORIGINS[target.region][target.service];
  const forwardedParams = new URLSearchParams(url.search);
  const rawTicketId = forwardedParams.get('ws_ticket');
  const ticketId = rawTicketId && TICKET_ID_RE.test(rawTicketId) ? rawTicketId : null;
  forwardedParams.delete('ws_ticket');
  const forwardedSearch = forwardedParams.toString();
  const upstreamUrl = new URL(
    target.upstreamPath + (forwardedSearch ? `?${forwardedSearch}` : ''),
    upstreamOrigin,
  );
  if (upstreamUrl.origin !== upstreamOrigin) {
    return jsonResponse(400, { error: 'Invalid upstream path' });
  }

  // WebSocket passthrough proxy (device-link / agent-net only)
  const isWebSocketUpgrade = request.headers.get('upgrade')?.toLowerCase() === 'websocket';
  if (isWebSocketUpgrade) {
    if (target.service === 'auth') {
      return jsonResponse(400, { error: 'WebSocket not supported on auth route' });
    }
    const wsService: WsTicketService = target.service;
    const cookieHeader = request.headers.get('cookie');
    const isHttps = url.protocol === 'https:';
    const ticketRawCookie = ticketId
      ? (isHttps ? readCookie(cookieHeader, wsTicketCookieName(true, ticketId)) : null) ??
        readCookie(cookieHeader, wsTicketCookieName(false, ticketId))
      : null;
    const serviceRawCookie =
      (isHttps ? readCookie(cookieHeader, wsCookieName(true, wsService)) : null) ??
      readCookie(cookieHeader, wsCookieName(false, wsService));
    const legacyRawCookie =
      (isHttps ? readCookie(cookieHeader, HTTPS_COOKIE_NAME) : null) ??
      readCookie(cookieHeader, LOCAL_COOKIE_NAME);
    const ticketAuth = ticketRawCookie ? decodeBase64Url(ticketRawCookie) : null;
    const serviceAuth = serviceRawCookie ? decodeBase64Url(serviceRawCookie) : null;
    const legacyAuth = legacyRawCookie ? decodeBase64Url(legacyRawCookie) : null;
    const directAuth = request.headers.get('authorization');
    const authHeader =
      isValidAuthorizationHeader(ticketAuth) && isAuthAllowedForWsService(ticketAuth, wsService)
        ? ticketAuth
        : isValidAuthorizationHeader(legacyAuth) && isAuthAllowedForWsService(legacyAuth, wsService)
          ? legacyAuth
          : isValidAuthorizationHeader(serviceAuth) && isAuthAllowedForWsService(serviceAuth, wsService)
            ? serviceAuth
            : isValidAuthorizationHeader(directAuth) && isAuthAllowedForWsService(directAuth, wsService)
              ? directAuth
              : null;
    if (!authHeader) {
      return jsonResponse(401, { error: 'Missing WebSocket auth ticket' });
    }

    const wsHeaders = new Headers();
    wsHeaders.set('upgrade', 'websocket');
    wsHeaders.set('connection', 'Upgrade');
    wsHeaders.set('authorization', authHeader);
    for (const passthrough of ['sec-websocket-key', 'sec-websocket-version', 'sec-websocket-protocol', 'sec-websocket-extensions']) {
      const value = request.headers.get(passthrough);
      if (value) wsHeaders.set(passthrough, value);
    }

    // Pass directly through to upstream without creating a WebSocketPair: zero Worker duration billing & zero decryption.
    return upstreamFetch(upstreamUrl.toString(), {
      method: 'GET',
      headers: wsHeaders,
    });
  }

  // Standard stateless HTTP proxy (streaming request & response bodies)
  const upstreamHeaders = new Headers();
  for (const name of FORWARDED_REQUEST_HEADERS) {
    const value = request.headers.get(name);
    if (value) upstreamHeaders.set(name, value);
  }

  const hasBody = request.method !== 'GET' && request.method !== 'HEAD';
  let outgoingBody: BodyInit | null | undefined = hasBody ? request.body : undefined;
  const rawContentLength =
    hasBody && request.body && !request.headers.has('content-encoding')
      ? request.headers.get('content-length')?.trim()
      : undefined;
  if (rawContentLength && /^\d+$/.test(rawContentLength)) {
    const expectedLength = Number(rawContentLength);
    if (Number.isSafeInteger(expectedLength) && expectedLength === 0) {
      outgoingBody = new Uint8Array(0);
    } else if (Number.isSafeInteger(expectedLength) && expectedLength > 0) {
      const FixedLengthStreamCtor = (
        globalThis as unknown as {
          FixedLengthStream?: new (length: number) => TransformStream<Uint8Array, Uint8Array>;
        }
      ).FixedLengthStream;
      if (typeof FixedLengthStreamCtor === 'function') {
        const fixedStream = new FixedLengthStreamCtor(expectedLength);
        void request.body!.pipeTo(fixedStream.writable).catch(() => undefined);
        outgoingBody = fixedStream.readable;
      }
    }
  }
  const upstreamRes = await upstreamFetch(upstreamUrl.toString(), {
    method: request.method,
    headers: upstreamHeaders,
    body: outgoingBody,
    redirect: 'manual',
  });

  const responseHeaders = new Headers();
  upstreamRes.headers.forEach((value, key) => {
    if (!STRIPPED_RESPONSE_HEADERS.has(key.toLowerCase())) {
      responseHeaders.set(key, value);
    }
  });
  responseHeaders.set('cache-control', 'no-store');

  return new Response(upstreamRes.body, {
    status: upstreamRes.status,
    statusText: upstreamRes.statusText,
    headers: responseHeaders,
  });
}

export default {
  async fetch(
    request: Request,
    env: WorkerEnv,
    ctx?: { waitUntil?: (promise: Promise<unknown>) => void },
  ): Promise<Response> {
    return handleProxyRequest(
      request,
      env,
      fetch,
      defaultTurnLimiter,
      defaultDiagnosticsLimiter,
      defaultDraftsLimiter,
      ctx,
    );
  },
};
