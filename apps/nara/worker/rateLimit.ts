import type { EdgeRateLimiter } from './types';

export interface WindowBudgetResult {
  allowed: boolean;
  retryAfterSec?: number;
}

export interface AccountAuthGate {
  checkUnverifiedAdmission(admissionKey: string): WindowBudgetResult;
  getCachedAccount(tokenKey: string): string | null;
  storeCachedAccount(tokenKey: string, accountId: string, tokenExpMs?: number | null): void;
  clear(): void;
}

export interface TurnCredentialLimiterOptions {
  now?: () => number;
  maxMintsPerWindow?: number;
  mintWindowMs?: number;
  maxRequestsPerWindow?: number;
  requestWindowMs?: number;
  maxUnverifiedPerWindow?: number;
  unverifiedWindowMs?: number;
  authCacheTtlMs?: number;
  opaqueAuthCacheTtlMs?: number;
  maxEntries?: number;
}

export interface TurnCredentialLimiter extends AccountAuthGate {
  checkRequest(tokenKey: string): WindowBudgetResult;
  getCached(accountKey: string): { iceServers: unknown[]; ttlSeconds: number } | null;
  tryConsumeMint(accountKey: string): WindowBudgetResult;
  refundMint(accountKey: string): void;
  storeCached(accountKey: string, iceServers: unknown[], ttlSeconds: number): void;
  coalesceMint<T>(accountKey: string, work: () => Promise<T>): Promise<T>;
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

export interface DiagnosticsIngestLimiter extends AccountAuthGate {
  checkRequest(accountKey: string): WindowBudgetResult;
}

const DEFAULT_AUTH_CACHE_TTL_MS = 5 * 60 * 1000;
const DEFAULT_OPAQUE_AUTH_CACHE_TTL_MS = 30 * 1000;
const DEFAULT_UNVERIFIED_MAX_PER_WINDOW = 20;
const DEFAULT_UNVERIFIED_WINDOW_MS = 60 * 1000;
const DEFAULT_LIMITER_MAX_ENTRIES = 2_000;

const TURN_CACHE_MIN_REMAINING_SECONDS = 300;
const TURN_MAX_MINTS_PER_HOUR = 6;
const TURN_MINT_WINDOW_MS = 60 * 60 * 1000;
const TURN_MAX_REQUESTS_PER_WINDOW = 20;
const TURN_REQUEST_WINDOW_MS = 10 * 60 * 1000;

const DIAGNOSTICS_MAX_REQUESTS_PER_WINDOW = 30;
const DIAGNOSTICS_REQUEST_WINDOW_MS = 60 * 1000;

export function setBoundedMap<K, V>(map: Map<K, V>, key: K, value: V, maxEntries: number): void {
  if (map.has(key)) {
    map.delete(key);
  } else if (map.size >= maxEntries) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
  map.set(key, value);
}

export function consumeWindowTimestamps(
  existing: readonly number[] | undefined,
  limit: number,
  windowMs: number,
  nowMs: number,
): { allowed: boolean; retryAfterSec?: number; timestamps: number[] } {
  const cutoff = nowMs - windowMs;
  const recent = existing ? existing.filter((ts) => ts > cutoff) : [];
  if (recent.length >= limit) {
    const retryAfterSec = Math.max(1, Math.ceil((recent[0]! + windowMs - nowMs) / 1000));
    return { allowed: false, retryAfterSec, timestamps: recent };
  }
  recent.push(nowMs);
  return { allowed: true, timestamps: recent };
}

export function consumeSlidingWindow(
  map: Map<string, number[]>,
  key: string,
  limit: number,
  windowMs: number,
  nowMs: number,
  maxEntries: number,
): WindowBudgetResult {
  const outcome = consumeWindowTimestamps(map.get(key), limit, windowMs, nowMs);
  setBoundedMap(map, key, outcome.timestamps, maxEntries);
  return outcome.allowed ? { allowed: true } : { allowed: false, retryAfterSec: outcome.retryAfterSec };
}

export async function isEdgeRateLimitAllowed(
  limiter: EdgeRateLimiter | undefined,
  key: string,
): Promise<boolean> {
  if (!limiter) return true;
  try {
    const result = await limiter.limit({ key });
    return result.success;
  } catch {
    return true;
  }
}

function createAccountAuthGate(options: {
  now: () => number;
  maxUnverifiedPerWindow: number;
  unverifiedWindowMs: number;
  authCacheTtlMs: number;
  opaqueAuthCacheTtlMs: number;
  maxEntries: number;
}): AccountAuthGate {
  const admissionBuckets = new Map<string, number[]>();
  const accountCache = new Map<string, { accountId: string; expiresAtMs: number }>();

  return {
    checkUnverifiedAdmission(admissionKey) {
      return consumeSlidingWindow(
        admissionBuckets,
        admissionKey,
        options.maxUnverifiedPerWindow,
        options.unverifiedWindowMs,
        options.now(),
        options.maxEntries,
      );
    },
    getCachedAccount(tokenKey) {
      const entry = accountCache.get(tokenKey);
      if (!entry) return null;
      if (entry.expiresAtMs <= options.now()) {
        accountCache.delete(tokenKey);
        return null;
      }
      setBoundedMap(accountCache, tokenKey, entry, options.maxEntries);
      return entry.accountId;
    },
    storeCachedAccount(tokenKey, accountId, tokenExpMs = null) {
      const nowMs = options.now();
      const maxExpires =
        typeof tokenExpMs === 'number' && Number.isFinite(tokenExpMs)
          ? Math.min(nowMs + options.authCacheTtlMs, tokenExpMs)
          : nowMs + options.opaqueAuthCacheTtlMs;
      if (maxExpires <= nowMs) {
        accountCache.delete(tokenKey);
        return;
      }
      setBoundedMap(accountCache, tokenKey, { accountId, expiresAtMs: maxExpires }, options.maxEntries);
    },
    clear() {
      admissionBuckets.clear();
      accountCache.clear();
    },
  };
}

export function createTurnCredentialLimiter(options: TurnCredentialLimiterOptions = {}): TurnCredentialLimiter {
  const now = options.now ?? (() => Date.now());
  const maxMintsPerWindow = options.maxMintsPerWindow ?? TURN_MAX_MINTS_PER_HOUR;
  const mintWindowMs = options.mintWindowMs ?? TURN_MINT_WINDOW_MS;
  const maxRequestsPerWindow = options.maxRequestsPerWindow ?? TURN_MAX_REQUESTS_PER_WINDOW;
  const requestWindowMs = options.requestWindowMs ?? TURN_REQUEST_WINDOW_MS;
  const maxEntries = options.maxEntries ?? DEFAULT_LIMITER_MAX_ENTRIES;

  const authGate = createAccountAuthGate({
    now,
    maxUnverifiedPerWindow: options.maxUnverifiedPerWindow ?? DEFAULT_UNVERIFIED_MAX_PER_WINDOW,
    unverifiedWindowMs: options.unverifiedWindowMs ?? DEFAULT_UNVERIFIED_WINDOW_MS,
    authCacheTtlMs: options.authCacheTtlMs ?? DEFAULT_AUTH_CACHE_TTL_MS,
    opaqueAuthCacheTtlMs: options.opaqueAuthCacheTtlMs ?? DEFAULT_OPAQUE_AUTH_CACHE_TTL_MS,
    maxEntries,
  });
  const requestBuckets = new Map<string, number[]>();
  const mintBuckets = new Map<string, number[]>();
  const cachedCredentials = new Map<string, { iceServers: unknown[]; expiresAtMs: number }>();
  const inFlightMints = new Map<string, Promise<unknown>>();

  return {
    checkUnverifiedAdmission: authGate.checkUnverifiedAdmission,
    getCachedAccount: authGate.getCachedAccount,
    storeCachedAccount: authGate.storeCachedAccount,
    checkRequest(tokenKey) {
      return consumeSlidingWindow(requestBuckets, tokenKey, maxRequestsPerWindow, requestWindowMs, now(), maxEntries);
    },
    getCached(accountKey) {
      const entry = cachedCredentials.get(accountKey);
      if (!entry) return null;
      const remainingSec = Math.floor((entry.expiresAtMs - now()) / 1000);
      if (remainingSec < TURN_CACHE_MIN_REMAINING_SECONDS) {
        cachedCredentials.delete(accountKey);
        return null;
      }
      setBoundedMap(cachedCredentials, accountKey, entry, maxEntries);
      return { iceServers: entry.iceServers, ttlSeconds: remainingSec };
    },
    tryConsumeMint(accountKey) {
      return consumeSlidingWindow(mintBuckets, accountKey, maxMintsPerWindow, mintWindowMs, now(), maxEntries);
    },
    refundMint(accountKey) {
      const timestamps = mintBuckets.get(accountKey);
      if (!timestamps || timestamps.length === 0) return;
      timestamps.pop();
      if (timestamps.length === 0) {
        mintBuckets.delete(accountKey);
      }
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
      authGate.clear();
      requestBuckets.clear();
      mintBuckets.clear();
      cachedCredentials.clear();
      inFlightMints.clear();
    },
  };
}

export function createDiagnosticsIngestLimiter(
  options: DiagnosticsIngestLimiterOptions = {},
): DiagnosticsIngestLimiter {
  const now = options.now ?? (() => Date.now());
  const maxRequestsPerWindow = options.maxRequestsPerWindow ?? DIAGNOSTICS_MAX_REQUESTS_PER_WINDOW;
  const requestWindowMs = options.requestWindowMs ?? DIAGNOSTICS_REQUEST_WINDOW_MS;
  const maxEntries = options.maxEntries ?? DEFAULT_LIMITER_MAX_ENTRIES;

  const authGate = createAccountAuthGate({
    now,
    maxUnverifiedPerWindow: options.maxUnverifiedPerWindow ?? DEFAULT_UNVERIFIED_MAX_PER_WINDOW,
    unverifiedWindowMs: requestWindowMs,
    authCacheTtlMs: options.authCacheTtlMs ?? DEFAULT_AUTH_CACHE_TTL_MS,
    opaqueAuthCacheTtlMs: options.opaqueAuthCacheTtlMs ?? DEFAULT_OPAQUE_AUTH_CACHE_TTL_MS,
    maxEntries,
  });
  const requestBuckets = new Map<string, number[]>();

  return {
    checkUnverifiedAdmission: authGate.checkUnverifiedAdmission,
    getCachedAccount: authGate.getCachedAccount,
    storeCachedAccount: authGate.storeCachedAccount,
    checkRequest(accountKey) {
      return consumeSlidingWindow(requestBuckets, accountKey, maxRequestsPerWindow, requestWindowMs, now(), maxEntries);
    },
    clear() {
      authGate.clear();
      requestBuckets.clear();
    },
  };
}

export const defaultTurnLimiter = createTurnCredentialLimiter();
export const defaultDiagnosticsLimiter = createDiagnosticsIngestLimiter();
export const defaultDraftsLimiter = createDiagnosticsIngestLimiter({
  maxRequestsPerWindow: 60,
  maxUnverifiedPerWindow: 20,
});
