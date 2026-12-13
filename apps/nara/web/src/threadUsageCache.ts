import {
  extractErrorCode,
  isDeviceMissingChannelError,
  isExplicitUnsupportedChannelError,
} from './net/channelErrors';
import type {
  ClaudeSessionRoute,
  ModelContextLimitResult,
  NaraRuntimeEvent,
} from './net/runtimeContract';
import { readRemotePush } from './net/remoteEvents';
import { getNaraShellHost } from './shellHost';
import { parseThreadKey } from './threadKey';
import type { ThreadHarnessKind } from './threadSidebarUsage';

const KEY_SEP = '\u0000';
const MAX_MODEL_LIMIT_ENTRIES = 128;
const MAX_CLAUDE_ROUTE_ENTRIES = 128;
const MAX_DEVICE_TRACKING_ENTRIES = 256;
export const MODEL_CONTEXT_LIMIT_TTL_MS = 60_000;
export const CLAUDE_ROUTE_UNSUPPORTED_BACKOFF_MS = 15 * 60_000;

interface CachedModelLimitEntry {
  deviceId: string;
  value: ModelContextLimitResult;
  fetchedAt: number;
  refreshKey: string;
  stale: boolean;
}

interface InFlightModelLimit {
  deviceId: string;
  refreshKey: string;
  promise: Promise<ModelContextLimitResult | null>;
}

interface CachedClaudeRouteEntry {
  deviceId: string;
  threadId: string;
  route: ClaudeSessionRoute;
  turnsSettled: number;
  liveRouteSeq: number;
  stale: boolean;
}

interface InFlightClaudeRoute {
  deviceId: string;
  threadId: string;
  turnsSettled: number;
  promise: Promise<void>;
}

export type ThreadUsageCacheNotification = 'value' | 'refetch';
type CacheListener = (reason: ThreadUsageCacheNotification) => void;

interface ThreadUsageCacheState {
  generation: number;
  disconnectEpoch: number;
  seqCounter: number;
  deviceEpochs: Map<string, number>;
  modelLimits: Map<string, CachedModelLimitEntry>;
  modelLimitInFlight: Map<string, InFlightModelLimit>;
  modelLimitActiveSeq: Map<string, number>;
  modelLimitListeners: Map<string, Set<CacheListener>>;
  claudeRoutes: Map<string, CachedClaudeRouteEntry>;
  claudeRouteInFlight: Map<string, InFlightClaudeRoute>;
  claudeRouteActiveSeq: Map<string, number>;
  claudeRouteUnsupportedUntil: Map<string, number>;
  claudeRouteListeners: Map<string, Set<CacheListener>>;
  globalListeners: Set<CacheListener>;
}

function createThreadUsageCacheState(): ThreadUsageCacheState {
  return {
    generation: 0,
    disconnectEpoch: 0,
    seqCounter: 0,
    deviceEpochs: new Map(),
    modelLimits: new Map(),
    modelLimitInFlight: new Map(),
    modelLimitActiveSeq: new Map(),
    modelLimitListeners: new Map(),
    claudeRoutes: new Map(),
    claudeRouteInFlight: new Map(),
    claudeRouteActiveSeq: new Map(),
    claudeRouteUnsupportedUntil: new Map(),
    claudeRouteListeners: new Map(),
    globalListeners: new Set(),
  };
}

const fallbackState = createThreadUsageCacheState();

function getState(): ThreadUsageCacheState {
  const host = getNaraShellHost();
  if (!host) return fallbackState;
  const existing = host.singletons.threadUsageCache as ThreadUsageCacheState | undefined;
  if (existing && existing.modelLimits instanceof Map && existing.claudeRoutes instanceof Map) {
    return existing;
  }
  const created = createThreadUsageCacheState();
  host.singletons.threadUsageCache = created;
  return created;
}

function touchBoundedMap<K, V>(map: Map<K, V>, key: K, value: V, maxEntries: number): void {
  if (map.has(key)) {
    map.delete(key);
  }
  map.set(key, value);
  while (map.size > maxEntries) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
}

function getDeviceEpoch(state: ThreadUsageCacheState, deviceId: string): number {
  const id = deviceId.trim();
  if (!id) return 0;
  return state.deviceEpochs.get(id) ?? 0;
}

function bumpDeviceEpoch(state: ThreadUsageCacheState, deviceId: string): void {
  const id = deviceId.trim();
  if (!id) return;
  const next = (state.deviceEpochs.get(id) ?? 0) + 1;
  touchBoundedMap(state.deviceEpochs, id, next, MAX_DEVICE_TRACKING_ENTRIES);
}

function notifyKey(
  listenersMap: Map<string, Set<CacheListener>>,
  key: string,
  reason: ThreadUsageCacheNotification,
): void {
  const listeners = listenersMap.get(key);
  if (!listeners) return;
  for (const fn of [...listeners]) {
    fn(reason);
  }
}

function notifyAll(state: ThreadUsageCacheState, reason: ThreadUsageCacheNotification): void {
  const seen = new Set<CacheListener>();
  for (const listeners of state.modelLimitListeners.values()) {
    for (const fn of listeners) seen.add(fn);
  }
  for (const listeners of state.claudeRouteListeners.values()) {
    for (const fn of listeners) seen.add(fn);
  }
  for (const fn of state.globalListeners) {
    seen.add(fn);
  }
  for (const fn of seen) {
    fn(reason);
  }
}

function notifyDeviceListeners(
  state: ThreadUsageCacheState,
  deviceId: string,
  reason: ThreadUsageCacheNotification,
): void {
  const seen = new Set<CacheListener>();
  for (const [key, listeners] of state.modelLimitListeners.entries()) {
    if (extractDeviceIdFromKey(key) === deviceId) {
      for (const fn of listeners) seen.add(fn);
    }
  }
  for (const [key, listeners] of state.claudeRouteListeners.entries()) {
    if (extractDeviceIdFromKey(key) === deviceId) {
      for (const fn of listeners) seen.add(fn);
    }
  }
  for (const fn of seen) {
    fn(reason);
  }
}

function extractDeviceIdFromKey(key: string): string {
  const parts = key.split(KEY_SEP);
  return parts[1] ?? '';
}

function extractThreadIdFromRouteKey(key: string): string {
  const parts = key.split(KEY_SEP);
  return parts[2] ?? '';
}

function isUnsupportedRouteError(error: unknown): boolean {
  const code = extractErrorCode(error);
  return (
    code === 'DEVICE_LINK_CHANNEL_NOT_ALLOWED' ||
    code === 'CHANNEL_NOT_ALLOWED' ||
    isDeviceMissingChannelError(error) ||
    isExplicitUnsupportedChannelError(error)
  );
}

export function buildModelContextLimitCacheKey(params: {
  accountScope?: string | null;
  executorId: string;
  threadId: string;
  providerId: string;
  harness: ThreadHarnessKind | null;
  modelId: string;
  sessionId: string;
}): string {
  return [
    params.accountScope?.trim() ?? '',
    params.executorId.trim(),
    params.threadId.trim(),
    params.providerId.trim(),
    params.harness ?? '',
    params.modelId.trim(),
    params.sessionId.trim(),
  ].join(KEY_SEP);
}

export function buildClaudeSessionRouteCacheKey(params: {
  accountScope?: string | null;
  executorId: string;
  threadId: string;
  modelSignature: string;
}): string {
  return [
    params.accountScope?.trim() ?? '',
    params.executorId.trim(),
    params.threadId.trim(),
    params.modelSignature.trim(),
  ].join(KEY_SEP);
}

export function getThreadUsageCacheGeneration(): number {
  return getState().generation;
}

export function peekCachedModelContextLimit(key: string): ModelContextLimitResult | null {
  return getState().modelLimits.get(key)?.value ?? null;
}

export function isCachedModelContextLimitFresh(
  key: string,
  refreshKey: string,
  now = Date.now(),
): boolean {
  const entry = getState().modelLimits.get(key);
  if (!entry || entry.stale) return false;
  if (entry.refreshKey !== refreshKey) return false;
  return entry.fetchedAt > 0 && now - entry.fetchedAt < MODEL_CONTEXT_LIMIT_TTL_MS;
}

export function subscribeModelContextLimitKey(
  key: string,
  listener: CacheListener,
): () => void {
  const state = getState();
  let listeners = state.modelLimitListeners.get(key);
  if (!listeners) {
    listeners = new Set();
    state.modelLimitListeners.set(key, listeners);
  }
  listeners.add(listener);
  return () => {
    const current = state.modelLimitListeners.get(key);
    if (!current) return;
    current.delete(listener);
    if (current.size === 0) {
      state.modelLimitListeners.delete(key);
    }
  };
}

export function ensureModelContextLimitLoaded(params: {
  key: string;
  executorId: string;
  refreshKey: string;
  fetch: () => Promise<ModelContextLimitResult | null>;
}): void {
  const state = getState();
  const { key, executorId, refreshKey } = params;
  if (isCachedModelContextLimitFresh(key, refreshKey)) {
    const existing = state.modelLimits.get(key);
    if (existing) {
      touchBoundedMap(state.modelLimits, key, existing, MAX_MODEL_LIMIT_ENTRIES);
    }
    state.modelLimitInFlight.delete(key);
    state.modelLimitActiveSeq.delete(key);
    return;
  }
  const existingFlight = state.modelLimitInFlight.get(key);
  if (existingFlight && existingFlight.refreshKey === refreshKey) {
    return;
  }
  const startGen = state.generation;
  const startDeviceEpoch = getDeviceEpoch(state, executorId);
  const startDisconnectEpoch = state.disconnectEpoch;
  const reqSeq = ++state.seqCounter;
  state.modelLimitActiveSeq.set(key, reqSeq);

  const promise = params
    .fetch()
    .then((res) => {
      if (
        state.generation !== startGen ||
        getDeviceEpoch(state, executorId) !== startDeviceEpoch ||
        state.modelLimitActiveSeq.get(key) !== reqSeq
      ) {
        return null;
      }
      if (res === null) {
        return null;
      }
      const disconnected = state.disconnectEpoch !== startDisconnectEpoch;
      const hasListeners = (state.modelLimitListeners.get(key)?.size ?? 0) > 0;
      if (disconnected && !hasListeners) {
        return null;
      }
      touchBoundedMap(
        state.modelLimits,
        key,
        {
          deviceId: executorId,
          value: res,
          fetchedAt: disconnected ? 0 : Date.now(),
          refreshKey,
          stale: disconnected,
        },
        MAX_MODEL_LIMIT_ENTRIES,
      );
      notifyKey(state.modelLimitListeners, key, 'value');
      return res;
    })
    .catch(() => null)
    .finally(() => {
      if (state.modelLimitActiveSeq.get(key) === reqSeq) {
        state.modelLimitActiveSeq.delete(key);
      }
      const active = state.modelLimitInFlight.get(key);
      if (active && active.promise === promise) {
        state.modelLimitInFlight.delete(key);
      }
    });

  state.modelLimitInFlight.set(key, { deviceId: executorId, refreshKey, promise });
}

export interface CachedClaudeRouteSnapshot {
  readonly route: ClaudeSessionRoute;
  readonly liveRouteSeq: number;
  readonly turnsSettled: number;
  readonly stale: boolean;
}

export function peekCachedClaudeSessionRoute(key: string): CachedClaudeRouteSnapshot | null {
  return getState().claudeRoutes.get(key) ?? null;
}

export function subscribeClaudeSessionRouteKey(
  key: string,
  listener: CacheListener,
): () => void {
  const state = getState();
  let listeners = state.claudeRouteListeners.get(key);
  if (!listeners) {
    listeners = new Set();
    state.claudeRouteListeners.set(key, listeners);
  }
  listeners.add(listener);
  return () => {
    const current = state.claudeRouteListeners.get(key);
    if (!current) return;
    current.delete(listener);
    if (current.size === 0) {
      state.claudeRouteListeners.delete(key);
    }
  };
}

export function ensureClaudeSessionRouteLoaded(params: {
  key: string;
  executorId: string;
  threadId: string;
  turnsSettled: number;
  liveRouteSeq: number;
  fetch: () => Promise<ClaudeSessionRoute>;
}): void {
  const state = getState();
  const { key, executorId, threadId, turnsSettled, liveRouteSeq } = params;
  const unsupportedUntil = state.claudeRouteUnsupportedUntil.get(executorId);
  if (unsupportedUntil !== undefined && Date.now() < unsupportedUntil) {
    return;
  }
  const existing = state.claudeRoutes.get(key);
  if (existing && !existing.stale && existing.turnsSettled === turnsSettled) {
    touchBoundedMap(state.claudeRoutes, key, existing, MAX_CLAUDE_ROUTE_ENTRIES);
    state.claudeRouteInFlight.delete(key);
    state.claudeRouteActiveSeq.delete(key);
    return;
  }
  const existingFlight = state.claudeRouteInFlight.get(key);
  if (existingFlight && existingFlight.turnsSettled === turnsSettled) {
    return;
  }
  const startGen = state.generation;
  const startDeviceEpoch = getDeviceEpoch(state, executorId);
  const startDisconnectEpoch = state.disconnectEpoch;
  const reqSeq = ++state.seqCounter;
  state.claudeRouteActiveSeq.set(key, reqSeq);

  const promise = params
    .fetch()
    .then((route) => {
      if (
        state.generation !== startGen ||
        getDeviceEpoch(state, executorId) !== startDeviceEpoch ||
        state.claudeRouteActiveSeq.get(key) !== reqSeq
      ) {
        return;
      }
      const disconnected = state.disconnectEpoch !== startDisconnectEpoch;
      const hasListeners = (state.claudeRouteListeners.get(key)?.size ?? 0) > 0;
      if (disconnected && !hasListeners) {
        return;
      }
      touchBoundedMap(
        state.claudeRoutes,
        key,
        {
          deviceId: executorId,
          threadId,
          route,
          turnsSettled,
          liveRouteSeq,
          stale: disconnected,
        },
        MAX_CLAUDE_ROUTE_ENTRIES,
      );
      notifyKey(state.claudeRouteListeners, key, 'value');
    })
    .catch((err: unknown) => {
      if (
        state.generation !== startGen ||
        getDeviceEpoch(state, executorId) !== startDeviceEpoch ||
        state.claudeRouteActiveSeq.get(key) !== reqSeq ||
        state.disconnectEpoch !== startDisconnectEpoch
      ) {
        return;
      }
      if (isUnsupportedRouteError(err)) {
        touchBoundedMap(
          state.claudeRouteUnsupportedUntil,
          executorId,
          Date.now() + CLAUDE_ROUTE_UNSUPPORTED_BACKOFF_MS,
          MAX_DEVICE_TRACKING_ENTRIES,
        );
      }
    })
    .finally(() => {
      if (state.claudeRouteActiveSeq.get(key) === reqSeq) {
        state.claudeRouteActiveSeq.delete(key);
      }
      const active = state.claudeRouteInFlight.get(key);
      if (active && active.promise === promise) {
        state.claudeRouteInFlight.delete(key);
      }
    });

  state.claudeRouteInFlight.set(key, {
    deviceId: executorId,
    threadId,
    turnsSettled,
    promise,
  });
}

export function markClaudeSessionRouteStaleForThread(threadId: string): void {
  const target = threadId.trim();
  if (!target) return;
  const state = getState();
  for (const [key, entry] of state.claudeRoutes) {
    if (entry.threadId === target && !entry.stale) {
      state.claudeRoutes.set(key, { ...entry, stale: true });
    }
  }
  for (const [key, flight] of [...state.claudeRouteInFlight.entries()]) {
    if (flight.threadId === target) {
      state.claudeRouteInFlight.delete(key);
      state.claudeRouteActiveSeq.delete(key);
    }
  }
}

export function evictClaudeSessionRouteForThread(
  accountScope: string | null | undefined,
  executorId: string,
  threadId: string,
  exceptKey?: string,
): void {
  const state = getState();
  const prefix = `${accountScope?.trim() ?? ''}${KEY_SEP}${executorId.trim()}${KEY_SEP}${threadId.trim()}${KEY_SEP}`;
  const keys = new Set<string>([
    ...state.claudeRoutes.keys(),
    ...state.claudeRouteInFlight.keys(),
    ...state.claudeRouteActiveSeq.keys(),
  ]);
  for (const key of keys) {
    if (key.startsWith(prefix) && key !== exceptKey) {
      state.claudeRoutes.delete(key);
      state.claudeRouteInFlight.delete(key);
      state.claudeRouteActiveSeq.delete(key);
    }
  }
}

export function applyLiveClaudeSessionRoute(
  deviceId: string,
  threadId: string,
  route: ClaudeSessionRoute,
): void {
  const targetDevice = deviceId.trim();
  const targetThread = threadId.trim();
  if (!targetDevice || !targetThread) return;
  const state = getState();
  state.claudeRouteUnsupportedUntil.delete(targetDevice);
  const matchingKeys = new Set<string>();
  for (const key of [
    ...state.claudeRoutes.keys(),
    ...state.claudeRouteInFlight.keys(),
    ...state.claudeRouteActiveSeq.keys(),
    ...state.claudeRouteListeners.keys(),
  ]) {
    if (
      extractDeviceIdFromKey(key) === targetDevice &&
      extractThreadIdFromRouteKey(key) === targetThread
    ) {
      matchingKeys.add(key);
    }
  }
  for (const key of matchingKeys) {
    state.claudeRouteActiveSeq.delete(key);
    state.claudeRouteInFlight.delete(key);
    const prev = state.claudeRoutes.get(key);
    if (prev) {
      touchBoundedMap(
        state.claudeRoutes,
        key,
        {
          ...prev,
          route,
          stale: false,
        },
        MAX_CLAUDE_ROUTE_ENTRIES,
      );
      notifyKey(state.claudeRouteListeners, key, 'value');
    }
  }
}

export function invalidateThreadClaudeRoute(threadId: string): void {
  const targetThread = threadId.trim();
  if (!targetThread) return;
  const state = getState();
  const keys = new Set<string>([
    ...state.claudeRoutes.keys(),
    ...state.claudeRouteInFlight.keys(),
    ...state.claudeRouteActiveSeq.keys(),
  ]);
  for (const key of keys) {
    if (extractThreadIdFromRouteKey(key) === targetThread) {
      state.claudeRoutes.delete(key);
      state.claudeRouteInFlight.delete(key);
      state.claudeRouteActiveSeq.delete(key);
      notifyKey(state.claudeRouteListeners, key, 'value');
    }
  }
}

export function invalidateThreadUsageCacheForDevice(
  deviceId: string,
  opts?: { bumpEpoch?: boolean; refetch?: boolean },
): void {
  const target = deviceId.trim();
  if (!target) return;
  const state = getState();
  const shouldBump = opts?.bumpEpoch !== false;
  if (shouldBump) {
    bumpDeviceEpoch(state, target);
  }
  state.claudeRouteUnsupportedUntil.delete(target);

  for (const [key, entry] of [...state.modelLimits.entries()]) {
    if (entry.deviceId === target || extractDeviceIdFromKey(key) === target) {
      state.modelLimits.delete(key);
    }
  }
  if (shouldBump) {
    for (const [key, flight] of [...state.modelLimitInFlight.entries()]) {
      if (flight.deviceId === target || extractDeviceIdFromKey(key) === target) {
        state.modelLimitInFlight.delete(key);
        state.modelLimitActiveSeq.delete(key);
      }
    }
    for (const key of [...state.modelLimitActiveSeq.keys()]) {
      if (extractDeviceIdFromKey(key) === target) {
        state.modelLimitActiveSeq.delete(key);
      }
    }
  }

  for (const [key, entry] of [...state.claudeRoutes.entries()]) {
    if (entry.deviceId === target || extractDeviceIdFromKey(key) === target) {
      state.claudeRoutes.delete(key);
    }
  }
  if (shouldBump) {
    for (const [key, flight] of [...state.claudeRouteInFlight.entries()]) {
      if (flight.deviceId === target || extractDeviceIdFromKey(key) === target) {
        state.claudeRouteInFlight.delete(key);
        state.claudeRouteActiveSeq.delete(key);
      }
    }
    for (const key of [...state.claudeRouteActiveSeq.keys()]) {
      if (extractDeviceIdFromKey(key) === target) {
        state.claudeRouteActiveSeq.delete(key);
      }
    }
  }

  notifyDeviceListeners(state, target, opts?.refetch === true ? 'refetch' : 'value');
}

export function markThreadUsageCacheDisconnected(): void {
  const state = getState();
  state.disconnectEpoch += 1;
  state.modelLimitInFlight.clear();
  state.claudeRouteInFlight.clear();
  for (const entry of state.modelLimits.values()) {
    entry.stale = true;
  }
  for (const entry of state.claudeRoutes.values()) {
    entry.stale = true;
  }
}

export function handleThreadUsageCacheReconnected(): void {
  const state = getState();
  state.claudeRouteUnsupportedUntil.clear();
  state.modelLimits.clear();
  state.modelLimitInFlight.clear();
  state.modelLimitActiveSeq.clear();
  state.claudeRoutes.clear();
  state.claudeRouteInFlight.clear();
  state.claudeRouteActiveSeq.clear();
  notifyAll(state, 'refetch');
}

export function resetThreadUsageCache(): void {
  const state = getState();
  state.generation += 1;
  state.disconnectEpoch = 0;
  state.deviceEpochs.clear();
  state.modelLimits.clear();
  state.modelLimitInFlight.clear();
  state.modelLimitActiveSeq.clear();
  state.claudeRoutes.clear();
  state.claudeRouteInFlight.clear();
  state.claudeRouteActiveSeq.clear();
  state.claudeRouteUnsupportedUntil.clear();
  notifyAll(state, 'value');
}

export function observeThreadUsageRuntimeEvent(event: NaraRuntimeEvent): void {
  if (event.type === 'link-closed' && event.data && typeof event.data === 'object') {
    const deviceId = (event.data as { deviceId?: unknown }).deviceId;
    if (typeof deviceId === 'string' && deviceId) {
      invalidateThreadUsageCacheForDevice(deviceId, { bumpEpoch: true, refetch: false });
    }
    return;
  }
  if (event.type === 'link-accept' && event.data && typeof event.data === 'object') {
    const deviceId = (event.data as { deviceId?: unknown }).deviceId;
    if (typeof deviceId === 'string' && deviceId) {
      invalidateThreadUsageCacheForDevice(deviceId, { bumpEpoch: false, refetch: true });
    }
    return;
  }
  if (event.type === 'presence' && event.data && typeof event.data === 'object') {
    const snap = event.data as {
      deviceId?: unknown;
      online?: unknown;
      remoteControlEnabled?: unknown;
      becameConnectable?: unknown;
    };
    if (typeof snap.deviceId === 'string' && snap.deviceId) {
      const connectable = Boolean(snap.online && snap.remoteControlEnabled);
      if (!connectable) {
        invalidateThreadUsageCacheForDevice(snap.deviceId, { bumpEpoch: true, refetch: false });
      } else if (snap.becameConnectable) {
        invalidateThreadUsageCacheForDevice(snap.deviceId, { bumpEpoch: false, refetch: true });
      }
    }
    return;
  }
  if (event.type === 'status' && event.data && typeof event.data === 'object') {
    const nextStatus = (event.data as { status?: unknown }).status;
    if (nextStatus === 'online') {
      handleThreadUsageCacheReconnected();
    } else if (typeof nextStatus === 'string') {
      markThreadUsageCacheDisconnected();
    }
    return;
  }
  if (event.type === 'remote-push') {
    const push = readRemotePush(event.data);
    if (!push) return;
    if (push.kind === 'claude-session-route-changed') {
      applyLiveClaudeSessionRoute(push.deviceId, push.threadId, push.route);
    } else if (push.kind === 'session-patched' && push.hasClearedAt && push.threadId) {
      invalidateThreadClaudeRoute(push.threadId);
    }
  }
}

export function resolveExecutorIdForThread(threadId: string, fallbackExecutorId?: string): string {
  return parseThreadKey(threadId)?.executorId ?? fallbackExecutorId?.trim() ?? '';
}
