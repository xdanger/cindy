/**
 * Browser-side IndexedDB Stale-While-Revalidate (SWR) persistent cache for Nara.
 *
 * All keys are strictly account-scoped (`${region}:${userId}`) so switching
 * accounts or regions never leaks cached data. Every operation degrades
 * silently to a no-op when IndexedDB is unavailable, blocked (e.g. private
 * browsing), or hits quota/security errors.
 *
 * Cross-tab sign-out invalidation uses `BroadcastChannel` (with unique event IDs
 * so broadcasts still apply even when `localStorage` is full) + `localStorage`
 * persisted generation counters (mirroring `tabLeader.ts`).
 *
 * Transcript reads (`getThreadMessages`) run in a `readonly` transaction and never
 * rewrite full transcript payloads; LRU access timestamps live in a dedicated
 * lightweight `threadAccess` store updated asynchronously.
 */
import { parseMessageTimestamp, unwrapMessages } from '../messageOrder';
import { randomUuid } from './browserCrypto';
import type {
  AuthState,
  BuddyProfile,
  RawMessage,
  NaraProjectOrderSnapshot,
  RunnerMetaResponse,
  RunnerProjectAliasesSnapshot,
  ThreadMessagesResponse,
  ThreadsResponse,
} from '../types';

export const NARA_CACHE_DB_NAME = 'nara_local_cache_v1';
export const NARA_CACHE_DB_VERSION = 6;
export const DEFAULT_MAX_THREAD_MESSAGES = 40;
export const DEFAULT_MAX_MESSAGES_PER_THREAD = 120;
export const DEFAULT_MAX_HISTORY_PAGES_PER_THREAD = 200;
export const DEFAULT_WRITE_DEBOUNCE_MS = 500;
export const MAX_SAVED_DIR_MODELS = 200;

const DEFAULT_SYNC_CHANNEL_NAME = 'nara_local_cache_sync_v1';
const DEFAULT_INVALIDATION_STORAGE_KEY = 'nara_local_cache_invalidation_v1';
const GLOBAL_INVALIDATION_KEY = '*';
const MAX_SEEN_EVENT_IDS = 64;
const MAX_HISTORY_CHAIN_HOPS = 100;

const STORE_THREADS_SNAPSHOT = 'threadsSnapshot';
const STORE_RUNNER_META = 'runnerMeta';
const STORE_THREAD_MESSAGES = 'threadMessages';
const STORE_THREAD_ACCESS = 'threadAccess';
const STORE_THREAD_HISTORY = 'threadHistoryPages';
const STORE_USER_PREFS = 'userPrefs';
const INDEX_BY_SCOPE = 'by_scope';
const INDEX_BY_SCOPE_ACCESS = 'by_scope_access';
const INDEX_BY_SCOPE_THREAD = 'by_scope_thread';
const INDEX_BY_SCOPED_MSG = 'by_scoped_msg';
const INDEX_BY_THREAD_NEWEST = 'by_thread_newest';

export type ThreadsSnapshotStatus = 'active' | 'archived';

export type CachedRunnerAliases = RunnerProjectAliasesSnapshot;

export interface CachedThreadsSnapshotEntry {
  key: string;
  scope: string;
  status: ThreadsSnapshotStatus;
  data: ThreadsResponse;
  savedAt: number;
}

export interface CachedRunnerMetaEntry {
  key: string;
  scope: string;
  deviceId: string;
  meta?: RunnerMetaResponse;
  projectAliases?: CachedRunnerAliases;
  projectOrder?: NaraProjectOrderSnapshot;
  recentWorkdirs?: string[];
  buddies?: BuddyProfile[];
  savedAt: number;
}

export interface RunnerMetaCachePatch {
  meta?: RunnerMetaResponse;
  /** When true, keep any previously persisted `meta.workdirs` instead of overwriting with `[]`. */
  preserveMetaWorkdirs?: boolean;
  /** When true, keep any previously persisted `meta.agents` instead of overwriting with `[]`. */
  preserveMetaAgents?: boolean;
  /** When true, keep any previously persisted `meta.providers` instead of overwriting with `[]`. */
  preserveMetaProviders?: boolean;
  /** When true, keep any previously persisted `meta.favorites` instead of overwriting with `[]`. */
  preserveMetaFavorites?: boolean;
  /** When true, keep any previously persisted `meta.pluginEngines` instead of overwriting with `[]`. */
  preserveMetaPluginEngines?: boolean;
  /** When true, keep any previously persisted `meta.remoteCatalogs` instead of overwriting with `[]`. */
  preserveMetaRemoteCatalogs?: boolean;
  projectAliases?: CachedRunnerAliases;
  projectOrder?: NaraProjectOrderSnapshot;
  recentWorkdirs?: string[];
  buddies?: BuddyProfile[];
}

export interface CachedThreadMessagesEntry {
  key: string;
  scope: string;
  threadKey: string;
  data: ThreadMessagesResponse;
  savedAt: number;
  lastAccessedAt: number;
}

interface ThreadAccessEntry {
  key: string;
  scope: string;
  threadKey: string;
  lastAccessedAt: number;
}

export interface CachedThreadHistoryPageEntry {
  key: string;
  scope: string;
  threadKey: string;
  scopeThread: string;
  anchorId: string;
  messages: RawMessage[];
  /** MultiEntry index keys (`${scopeThread}::${msgId}`) for O(1) mid-chunk lookup without scanning bodies. */
  scopedMsgIds: string[];
  /** Timestamp of the newest message in this chunk (used to evict from the far end of the history chain). */
  newestTs: number;
  reachedStart: boolean;
  clearedAt: number | null;
  savedAt: number;
}

export interface CachedComposerModelPref {
  itemId: string;
  harness: 'claude-code' | 'codex' | 'pi' | 'acp';
  effort: string;
  speed: false | true | 'ultrafast';
}

export interface CachedLastViewedRoute {
  kind: 'threads' | 'buddy';
  statusMode?: 'active' | 'archived';
  buddyId?: string;
  threadId?: string;
  tabId?: string;
  workerId?: string;
}

export interface CachedExecutorComposerPrefs {
  lastModel?: CachedComposerModelPref;
  /**
   * Per-working-directory last model selection (model, harness, effort, speed),
   * keyed by `normalizeWorkingDirPrefKey` (`""` = Dialogue / no directory).
   */
  lastModelByDir?: Record<string, CachedComposerModelPref>;
  lastPermissionMode?: string;
  /**
   * Per-working-directory last permission mode selection,
   * keyed by `normalizeWorkingDirPrefKey` (`""` = Dialogue / no directory).
   */
  lastPermissionModeByDir?: Record<string, string>;
  /** Explicit empty string `""` means Dialogue (no directory); `undefined` means never chosen yet. */
  lastWorkingDir?: string;
  updatedAt: number;
}

export interface CachedScopePrefs {
  lastExecutorId?: string;
  lastViewedRoute?: CachedLastViewedRoute;
  updatedAt: number;
}

export interface CachedUserPrefEntry {
  key: string;
  scope: string;
  kind: 'scope' | 'executor';
  deviceId?: string;
  scopePrefs?: CachedScopePrefs;
  executorPrefs?: CachedExecutorComposerPrefs;
  savedAt: number;
}

export interface ScopePrefsPatch {
  lastExecutorId?: string;
  lastViewedRoute?: CachedLastViewedRoute | null;
}

export interface ExecutorComposerPrefsPatch {
  lastModel?: CachedComposerModelPref;
  /** Persist `model` as the last selection for `workingDir` (normalized; `""` = Dialogue). */
  lastModelForDir?: {
    workingDir: string;
    model: CachedComposerModelPref;
  };
  lastPermissionMode?: string;
  /** Persist `permissionMode` as the last selection for `workingDir` (normalized; `""` = Dialogue). */
  lastPermissionModeForDir?: {
    workingDir: string;
    permissionMode: string;
  };
  lastWorkingDir?: string;
}

/**
 * Normalizes a working directory path into a stable preference map key.
 * Empty / whitespace-only inputs normalize to `""` (Dialogue / no directory).
 */
export function normalizeWorkingDirPrefKey(rawDir: string | null | undefined): string {
  if (typeof rawDir !== 'string') return '';
  let value = rawDir.trim();
  if (!value) return '';
  if (value.startsWith('\\\\?\\UNC\\')) value = `\\\\${value.slice(8)}`;
  else if (value.startsWith('\\\\?\\')) value = value.slice(4);

  const isWinDrive = /^[A-Za-z]:[\\/]/.test(value);
  const isUnc = value.startsWith('\\\\') || /^\/\/[^/]/.test(value);
  if (isWinDrive || isUnc) {
    const slashes = value.replace(/\\+/g, '/');
    const collapsed = isUnc
      ? `//${slashes.replace(/^\/+/, '').replace(/\/+/g, '/')}`
      : slashes.replace(/\/+/g, '/');
    const stripped =
      collapsed.length > 2 && !/^[A-Za-z]:\/$/.test(collapsed)
        ? collapsed.replace(/\/+$/, '')
        : collapsed;
    return stripped.toLowerCase();
  }

  const collapsed = value.replace(/\/+/g, '/');
  return collapsed.length > 1 ? collapsed.replace(/\/+$/, '') : collapsed;
}

function cloneComposerModelPref(pref: CachedComposerModelPref): CachedComposerModelPref {
  return {
    itemId: pref.itemId,
    harness: pref.harness,
    effort: pref.effort,
    speed: pref.speed,
  };
}

function setRecordEntry<T>(target: Record<string, T>, key: string, value: T): void {
  Object.defineProperty(target, key, {
    value,
    enumerable: true,
    writable: true,
    configurable: true,
  });
}

export function cloneExecutorComposerPrefs(
  prefs: CachedExecutorComposerPrefs,
): CachedExecutorComposerPrefs {
  const cloned: CachedExecutorComposerPrefs = {
    updatedAt: prefs.updatedAt,
  };
  if (prefs.lastModel) {
    cloned.lastModel = cloneComposerModelPref(prefs.lastModel);
  }
  if (prefs.lastModelByDir && typeof prefs.lastModelByDir === 'object') {
    const byDir: Record<string, CachedComposerModelPref> = {};
    for (const [k, v] of Object.entries(prefs.lastModelByDir)) {
      if (v && typeof v === 'object') {
        setRecordEntry(byDir, k, cloneComposerModelPref(v));
      }
    }
    if (Object.keys(byDir).length > 0) {
      cloned.lastModelByDir = byDir;
    }
  }
  if (typeof prefs.lastPermissionMode === 'string' && prefs.lastPermissionMode.trim()) {
    cloned.lastPermissionMode = prefs.lastPermissionMode.trim();
  }
  if (prefs.lastPermissionModeByDir && typeof prefs.lastPermissionModeByDir === 'object') {
    const permByDir: Record<string, string> = {};
    for (const [k, v] of Object.entries(prefs.lastPermissionModeByDir)) {
      if (typeof v === 'string' && v.trim()) {
        setRecordEntry(permByDir, k, v.trim());
      }
    }
    if (Object.keys(permByDir).length > 0) {
      cloned.lastPermissionModeByDir = permByDir;
    }
  }
  if (prefs.lastWorkingDir !== undefined) {
    cloned.lastWorkingDir = prefs.lastWorkingDir;
  }
  return cloned;
}

export function mergeExecutorComposerPrefs(
  prev: CachedExecutorComposerPrefs | undefined,
  patch: ExecutorComposerPrefsPatch,
  now: number,
): CachedExecutorComposerPrefs {
  const next: CachedExecutorComposerPrefs = prev
    ? cloneExecutorComposerPrefs(prev)
    : { updatedAt: now };
  next.updatedAt = now;
  if (patch.lastModel !== undefined) {
    next.lastModel = cloneComposerModelPref(patch.lastModel);
  }
  if (patch.lastModelForDir !== undefined) {
    const dirKey = normalizeWorkingDirPrefKey(patch.lastModelForDir.workingDir);
    const nextByDir: Record<string, CachedComposerModelPref> = {};
    if (next.lastModelByDir) {
      for (const [k, v] of Object.entries(next.lastModelByDir)) {
        if (k === dirKey) continue;
        setRecordEntry(nextByDir, k, v);
      }
    }
    setRecordEntry(nextByDir, dirKey, cloneComposerModelPref(patch.lastModelForDir.model));
    const keys = Object.keys(nextByDir);
    if (keys.length > MAX_SAVED_DIR_MODELS) {
      const overflow = keys.length - MAX_SAVED_DIR_MODELS;
      for (let i = 0; i < overflow; i += 1) {
        delete nextByDir[keys[i]!];
      }
    }
    next.lastModelByDir = nextByDir;
  }
  if (typeof patch.lastPermissionMode === 'string' && patch.lastPermissionMode.trim()) {
    next.lastPermissionMode = patch.lastPermissionMode.trim();
  }
  if (
    patch.lastPermissionModeForDir !== undefined &&
    typeof patch.lastPermissionModeForDir.permissionMode === 'string' &&
    patch.lastPermissionModeForDir.permissionMode.trim()
  ) {
    const dirKey = normalizeWorkingDirPrefKey(patch.lastPermissionModeForDir.workingDir);
    const nextPermByDir: Record<string, string> = {};
    if (next.lastPermissionModeByDir) {
      for (const [k, v] of Object.entries(next.lastPermissionModeByDir)) {
        if (k === dirKey) continue;
        setRecordEntry(nextPermByDir, k, v);
      }
    }
    setRecordEntry(nextPermByDir, dirKey, patch.lastPermissionModeForDir.permissionMode.trim());
    const keys = Object.keys(nextPermByDir);
    if (keys.length > MAX_SAVED_DIR_MODELS) {
      const overflow = keys.length - MAX_SAVED_DIR_MODELS;
      for (let i = 0; i < overflow; i += 1) {
        delete nextPermByDir[keys[i]!];
      }
    }
    next.lastPermissionModeByDir = nextPermByDir;
  }
  if (patch.lastWorkingDir !== undefined) {
    next.lastWorkingDir = patch.lastWorkingDir.trim();
  }
  return next;
}

export function getSavedPermissionModeForDir(
  prefs: CachedExecutorComposerPrefs | null | undefined,
  workingDir: string | null | undefined,
): string | null {
  const map = prefs?.lastPermissionModeByDir;
  if (!map || typeof map !== 'object') return null;
  const dirKey = normalizeWorkingDirPrefKey(workingDir);
  if (Object.prototype.hasOwnProperty.call(map, dirKey)) {
    const entry = map[dirKey];
    return typeof entry === 'string' && entry.trim() ? entry.trim() : null;
  }
  const rawTrimmed = typeof workingDir === 'string' ? workingDir.trim() : '';
  if (
    rawTrimmed &&
    rawTrimmed !== dirKey &&
    Object.prototype.hasOwnProperty.call(map, rawTrimmed)
  ) {
    const entry = map[rawTrimmed];
    return typeof entry === 'string' && entry.trim() ? entry.trim() : null;
  }
  return null;
}

export function getSavedModelForDir(
  prefs: CachedExecutorComposerPrefs | null | undefined,
  workingDir: string | null | undefined,
): CachedComposerModelPref | null {
  const map = prefs?.lastModelByDir;
  if (!map || typeof map !== 'object') return null;
  const dirKey = normalizeWorkingDirPrefKey(workingDir);
  if (Object.prototype.hasOwnProperty.call(map, dirKey)) {
    const entry = map[dirKey];
    return entry ? cloneComposerModelPref(entry) : null;
  }
  const rawTrimmed = typeof workingDir === 'string' ? workingDir.trim() : '';
  if (
    rawTrimmed &&
    rawTrimmed !== dirKey &&
    Object.prototype.hasOwnProperty.call(map, rawTrimmed)
  ) {
    const entry = map[rawTrimmed];
    return entry ? cloneComposerModelPref(entry) : null;
  }
  return null;
}

export interface NaraLocalCacheOptions {
  dbName?: string;
  maxThreadMessages?: number;
  maxMessagesPerThread?: number;
  maxHistoryPagesPerThread?: number;
  writeDebounceMs?: number;
  nowFn?: () => number;
  /** Override IndexedDB factory (primarily for unit tests). */
  indexedDBFactory?: IDBFactory | null;
  /** Override BroadcastChannel name for cross-tab invalidation (primarily for unit tests). */
  syncChannelName?: string;
  /** Override localStorage key for cross-tab invalidation generations (primarily for unit tests). */
  invalidationStorageKey?: string;
}

type CacheSyncMessage =
  | { type: 'clear-scope'; scope: string; generation: number; eventId: string }
  | { type: 'clear-all'; generation: number; eventId: string };

interface EpochToken {
  globalEpoch: number;
  scopeEpoch: number;
  persistedGlobalGen: number;
  persistedScopeGen: number;
}

interface PendingThreadWrite {
  scope: string;
  threadKey: string;
  data: ThreadMessagesResponse;
  savedAt: number;
  lastAccessedAt: number;
  token: EpochToken;
  onCommitted?: (committed: boolean) => void;
  timer: ReturnType<typeof setTimeout> | null;
}

export interface CacheInvalidationSnapshot {
  globalEpoch: number;
  scopeEpochs: Map<string, number>;
  persistedMap: Record<string, number>;
}

interface PendingSnapshotWrite {
  scope: string;
  status: ThreadsSnapshotStatus;
  data: ThreadsResponse;
  savedAt: number;
  token: EpochToken;
  onCommitted?: (committed: boolean) => void;
  timer: ReturnType<typeof setTimeout> | null;
}

interface PendingAccessTouch {
  key: string;
  scope: string;
  threadKey: string;
  lastAccessedAt: number;
  token: EpochToken;
}

export function makeCacheScope(
  region: string | null | undefined,
  userId: string | null | undefined,
): string | null {
  const r = typeof region === 'string' ? region.trim() : '';
  const u = typeof userId === 'string' ? userId.trim() : '';
  if (!r || !u) return null;
  return `${r}:${u}`;
}

export function resolveAuthCacheScope(
  auth: Pick<AuthState, 'authenticated' | 'region' | 'user'> | null | undefined,
): string | null {
  if (!auth?.authenticated) return null;
  return makeCacheScope(auth.region, auth.user?.id);
}

/**
 * Normalizes and bounds a thread's cached message list to the most recent `maxMessages`
 * entries in oldest-first chronological order, and clears ephemeral live control state
 * (`inTurn`, `pendingInteractions`) so stale approvals or running pulses are never
 * resurrected from cached transcripts.
 */
export function boundThreadMessagesResponse(
  data: ThreadMessagesResponse,
  maxMessages = DEFAULT_MAX_MESSAGES_PER_THREAD,
): ThreadMessagesResponse {
  const limit = Math.max(1, maxMessages);
  const unwrapped = unwrapMessages(data.messages);
  const truncated = unwrapped.length > limit;
  const bounded = truncated ? unwrapped.slice(unwrapped.length - limit) : unwrapped;
  const hasMoreOlder =
    data.hasMoreOlder === true || truncated
      ? true
      : data.hasMoreOlder === false
        ? false
        : undefined;
  return {
    ...data,
    messages: bounded,
    ...(hasMoreOlder !== undefined ? { hasMoreOlder } : {}),
    pendingInteractions: [],
    inTurn: false,
  };
}

function makeScopedKey(scope: string, suffix: string): string {
  return `${scope}::${suffix}`;
}

function makeHistoryPageKey(scope: string, threadKey: string, anchorId: string): string {
  return `${scope}::${threadKey}::${anchorId}`;
}

function sanitizeThreadsResponse(data: ThreadsResponse): ThreadsResponse {
  return {
    ...data,
    errors: [],
    unhealthyRunners: [],
  };
}

function resolveDefaultIdbFactory(): IDBFactory | null {
  try {
    if (typeof globalThis === 'undefined') return null;
    const factory = (globalThis as { indexedDB?: IDBFactory }).indexedDB;
    return factory && typeof factory.open === 'function' ? factory : null;
  } catch {
    return null;
  }
}

function requestToPromise<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error ?? new Error('IndexedDB request failed'));
  });
}

function waitForTransaction(tx: IDBTransaction): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error ?? new Error('IndexedDB transaction failed'));
    tx.onabort = () => reject(tx.error ?? new Error('IndexedDB transaction aborted'));
  });
}

function ensureStoreWithScopeIndex(
  db: IDBDatabase,
  tx: IDBTransaction | null,
  storeName: string,
): IDBObjectStore | null {
  let store: IDBObjectStore | null = null;
  if (!db.objectStoreNames.contains(storeName)) {
    store = db.createObjectStore(storeName, { keyPath: 'key' });
  } else if (tx) {
    store = tx.objectStore(storeName);
  }
  if (store && !store.indexNames.contains(INDEX_BY_SCOPE)) {
    store.createIndex(INDEX_BY_SCOPE, 'scope', { unique: false });
  }
  return store;
}

function readInvalidationMap(storageKey: string): Record<string, number> {
  try {
    if (typeof localStorage === 'undefined') return {};
    const raw = localStorage.getItem(storageKey);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const out: Record<string, number> = {};
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof v === 'number' && Number.isFinite(v) && v >= 0) {
        out[k] = v;
      }
    }
    return out;
  } catch {
    return {};
  }
}

function bumpPersistedGeneration(storageKey: string, key: string): number {
  try {
    if (typeof localStorage === 'undefined') return 0;
    const map = readInvalidationMap(storageKey);
    const next = (map[key] ?? 0) + 1;
    map[key] = next;
    localStorage.setItem(storageKey, JSON.stringify(map));
    return next;
  } catch {
    return 0;
  }
}

export class NaraLocalCache {
  private readonly dbName: string;
  private readonly maxThreadMessages: number;
  private readonly maxMessagesPerThread: number;
  private readonly maxHistoryPagesPerThread: number;
  private readonly writeDebounceMs: number;
  private readonly nowFn: () => number;
  private readonly explicitFactory: IDBFactory | null | undefined;
  private readonly syncChannelName: string;
  private readonly invalidationStorageKey: string;

  private dbPromise: Promise<IDBDatabase | null> | null = null;
  private dbInstance: IDBDatabase | null = null;
  private disabled = false;

  private globalEpoch = 0;
  private readonly scopeEpochs = new Map<string, number>();
  private readonly observedPersistedGens = new Map<string, number>();
  private readonly seenInvalidationEventIds = new Set<string>();

  private readonly pendingThreadWrites = new Map<string, PendingThreadWrite>();
  private readonly pendingSnapshotWrites = new Map<string, PendingSnapshotWrite>();
  private readonly pendingAccessTouches = new Map<string, PendingAccessTouch>();
  private accessTouchTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly invalidationListeners = new Set<(scope: string | null) => void>();

  private syncChannel: BroadcastChannel | null = null;
  private boundStorageHandler: ((ev: StorageEvent) => void) | null = null;

  constructor(opts: NaraLocalCacheOptions = {}) {
    this.dbName = opts.dbName ?? NARA_CACHE_DB_NAME;
    this.maxThreadMessages = Math.max(1, opts.maxThreadMessages ?? DEFAULT_MAX_THREAD_MESSAGES);
    this.maxMessagesPerThread = Math.max(
      1,
      opts.maxMessagesPerThread ?? DEFAULT_MAX_MESSAGES_PER_THREAD,
    );
    this.maxHistoryPagesPerThread = Math.max(
      1,
      opts.maxHistoryPagesPerThread ?? DEFAULT_MAX_HISTORY_PAGES_PER_THREAD,
    );
    this.writeDebounceMs = Math.max(0, opts.writeDebounceMs ?? DEFAULT_WRITE_DEBOUNCE_MS);
    this.nowFn = opts.nowFn ?? (() => Date.now());
    this.explicitFactory = opts.indexedDBFactory;
    this.syncChannelName = opts.syncChannelName ?? DEFAULT_SYNC_CHANNEL_NAME;
    this.invalidationStorageKey =
      opts.invalidationStorageKey ?? DEFAULT_INVALIDATION_STORAGE_KEY;

    const initialMap = readInvalidationMap(this.invalidationStorageKey);
    for (const [k, v] of Object.entries(initialMap)) {
      this.observedPersistedGens.set(k, v);
    }

    this.attachCrossTabListeners();
  }

  onScopeInvalidated(listener: (scope: string | null) => void): () => void {
    this.invalidationListeners.add(listener);
    return () => {
      this.invalidationListeners.delete(listener);
    };
  }

  snapshotInvalidationState(): CacheInvalidationSnapshot {
    return {
      globalEpoch: this.globalEpoch,
      scopeEpochs: new Map(this.scopeEpochs),
      persistedMap: readInvalidationMap(this.invalidationStorageKey),
    };
  }

  wasScopeInvalidatedSince(scope: string, snapshot: CacheInvalidationSnapshot): boolean {
    if (this.globalEpoch !== snapshot.globalEpoch) return true;
    if ((this.scopeEpochs.get(scope) ?? 0) !== (snapshot.scopeEpochs.get(scope) ?? 0)) return true;
    const latest = readInvalidationMap(this.invalidationStorageKey);
    if ((latest[GLOBAL_INVALIDATION_KEY] ?? 0) !== (snapshot.persistedMap[GLOBAL_INVALIDATION_KEY] ?? 0)) {
      return true;
    }
    return (latest[scope] ?? 0) !== (snapshot.persistedMap[scope] ?? 0);
  }

  /**
   * Updates `threadAccess` for an existing transcript and returns `true` if the
   * transcript is still present in IndexedDB (or pending write), or `false` if it
   * was evicted (e.g. by another tab), cleaning up any orphan `threadAccess` row.
   */
  async touchThreadAccess(scope: string, threadKey: string): Promise<boolean> {
    if (!scope || !threadKey) return false;
    const key = makeScopedKey(scope, threadKey);
    const pending = this.pendingThreadWrites.get(key);
    if (pending) {
      if (!this.isEpochCurrent(scope, pending.token)) {
        if (pending.timer !== null) clearTimeout(pending.timer);
        this.pendingThreadWrites.delete(key);
        pending.onCommitted?.(false);
      } else {
        pending.lastAccessedAt = this.nowFn();
        return true;
      }
    }

    const token = this.captureEpoch(scope);
    if (!this.isEpochCurrent(scope, token)) return false;

    // Clear any older deferred access touch for this key so a later flush cannot
    // overwrite this fresher timestamp backwards.
    this.pendingAccessTouches.delete(key);

    const db = await this.openDb();
    if (!db || !this.isEpochCurrent(scope, token)) return false;

    let exists = false;
    try {
      const tx = db.transaction([STORE_THREAD_MESSAGES, STORE_THREAD_ACCESS], 'readwrite');
      if (!this.isEpochCurrent(scope, token)) return false;
      const msgStore = tx.objectStore(STORE_THREAD_MESSAGES);
      const accessStore = tx.objectStore(STORE_THREAD_ACCESS);
      const keyReq = msgStore.getKey(key);
      keyReq.onsuccess = () => {
        if (!this.isEpochCurrent(scope, token)) return;
        if (keyReq.result !== undefined) {
          exists = true;
          accessStore.put({
            key,
            scope,
            threadKey,
            lastAccessedAt: this.nowFn(),
          } satisfies ThreadAccessEntry);
        } else {
          exists = false;
          accessStore.delete(key);
        }
      };
      await waitForTransaction(tx);
      return exists;
    } catch {
      return false;
    }
  }

  private emitInvalidation(scope: string | null): void {
    for (const listener of [...this.invalidationListeners]) {
      try {
        listener(scope);
      } catch {
        // isolate listener errors
      }
    }
  }

  private recordSeenEventId(eventId: string): boolean {
    if (this.seenInvalidationEventIds.has(eventId)) return false;
    this.seenInvalidationEventIds.add(eventId);
    while (this.seenInvalidationEventIds.size > MAX_SEEN_EVENT_IDS) {
      const oldest = this.seenInvalidationEventIds.values().next().value;
      if (!oldest) break;
      this.seenInvalidationEventIds.delete(oldest);
    }
    return true;
  }

  private handleExternalInvalidation(
    scope: string | null,
    generation: number,
    eventId?: string,
  ): void {
    const genKey = scope ?? GLOBAL_INVALIDATION_KEY;
    const prev = this.observedPersistedGens.get(genKey) ?? 0;

    if (eventId) {
      // Unique broadcast eventId works even when `localStorage.setItem` failed (`generation === 0`).
      if (!this.recordSeenEventId(eventId)) return;
      if (generation > prev) {
        this.observedPersistedGens.set(genKey, generation);
      }
    } else {
      if (generation <= prev) return;
      this.observedPersistedGens.set(genKey, generation);
    }

    if (scope === null) {
      this.globalEpoch += 1;
      this.cancelPendingForScope();
    } else {
      this.scopeEpochs.set(scope, (this.scopeEpochs.get(scope) ?? 0) + 1);
      this.cancelPendingForScope(scope);
    }
    this.emitInvalidation(scope);
  }

  private attachCrossTabListeners(): void {
    if (typeof BroadcastChannel !== 'undefined') {
      try {
        const channel = new BroadcastChannel(this.syncChannelName);
        channel.onmessage = (ev: MessageEvent<CacheSyncMessage>) => {
          const msg = ev.data;
          if (!msg || typeof msg !== 'object') return;
          const eventId = typeof msg.eventId === 'string' && msg.eventId ? msg.eventId : undefined;
          if (msg.type === 'clear-scope' && typeof msg.scope === 'string') {
            this.handleExternalInvalidation(msg.scope, Number(msg.generation) || 0, eventId);
          } else if (msg.type === 'clear-all') {
            this.handleExternalInvalidation(null, Number(msg.generation) || 0, eventId);
          }
        };
        this.syncChannel = channel;
      } catch {
        // BroadcastChannel unavailable
      }
    }

    if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
      this.boundStorageHandler = (ev: StorageEvent) => {
        if (ev.key !== this.invalidationStorageKey) return;
        const latest = readInvalidationMap(this.invalidationStorageKey);
        const globalGen = latest[GLOBAL_INVALIDATION_KEY] ?? 0;
        if (globalGen > (this.observedPersistedGens.get(GLOBAL_INVALIDATION_KEY) ?? 0)) {
          this.handleExternalInvalidation(null, globalGen);
        }
        for (const [k, gen] of Object.entries(latest)) {
          if (k === GLOBAL_INVALIDATION_KEY) continue;
          if (gen > (this.observedPersistedGens.get(k) ?? 0)) {
            this.handleExternalInvalidation(k, gen);
          }
        }
      };
      window.addEventListener('storage', this.boundStorageHandler);
    }
  }

  private broadcastInvalidation(msg: CacheSyncMessage): void {
    try {
      this.syncChannel?.postMessage(msg);
    } catch {
      // ignore broadcast failures
    }
  }

  private captureEpoch(scope: string): EpochToken {
    const map = readInvalidationMap(this.invalidationStorageKey);
    return {
      globalEpoch: this.globalEpoch,
      scopeEpoch: this.scopeEpochs.get(scope) ?? 0,
      persistedGlobalGen: map[GLOBAL_INVALIDATION_KEY] ?? 0,
      persistedScopeGen: map[scope] ?? 0,
    };
  }

  private isEpochCurrent(scope: string, token: EpochToken): boolean {
    if (
      this.globalEpoch !== token.globalEpoch ||
      (this.scopeEpochs.get(scope) ?? 0) !== token.scopeEpoch
    ) {
      return false;
    }
    const map = readInvalidationMap(this.invalidationStorageKey);
    return (
      (map[GLOBAL_INVALIDATION_KEY] ?? 0) === token.persistedGlobalGen &&
      (map[scope] ?? 0) === token.persistedScopeGen
    );
  }

  private getFactory(): IDBFactory | null {
    if (this.disabled) return null;
    if (this.explicitFactory !== undefined) return this.explicitFactory;
    return resolveDefaultIdbFactory();
  }

  private async openDb(): Promise<IDBDatabase | null> {
    if (this.disabled) return null;
    if (this.dbInstance) return this.dbInstance;
    if (this.dbPromise) return this.dbPromise;

    const factory = this.getFactory();
    if (!factory) {
      return null;
    }

    const promise = new Promise<IDBDatabase | null>((resolve) => {
      let req: IDBOpenDBRequest;
      try {
        req = factory.open(this.dbName, NARA_CACHE_DB_VERSION);
      } catch {
        this.disabled = true;
        resolve(null);
        return;
      }

      req.onupgradeneeded = () => {
        try {
          const db = req.result;
          const upgradeTx = req.transaction ?? null;
          ensureStoreWithScopeIndex(db, upgradeTx, STORE_THREADS_SNAPSHOT);
          ensureStoreWithScopeIndex(db, upgradeTx, STORE_RUNNER_META);
          const msgStore = ensureStoreWithScopeIndex(db, upgradeTx, STORE_THREAD_MESSAGES);
          if (msgStore && !msgStore.indexNames.contains(INDEX_BY_SCOPE_ACCESS)) {
            msgStore.createIndex(INDEX_BY_SCOPE_ACCESS, ['scope', 'lastAccessedAt'], {
              unique: false,
            });
          }
          const accessStore = ensureStoreWithScopeIndex(db, upgradeTx, STORE_THREAD_ACCESS);
          if (accessStore && !accessStore.indexNames.contains(INDEX_BY_SCOPE_ACCESS)) {
            accessStore.createIndex(INDEX_BY_SCOPE_ACCESS, ['scope', 'lastAccessedAt'], {
              unique: false,
            });
          }
          const historyStore = ensureStoreWithScopeIndex(db, upgradeTx, STORE_THREAD_HISTORY);
          if (historyStore && !historyStore.indexNames.contains(INDEX_BY_SCOPE_THREAD)) {
            historyStore.createIndex(INDEX_BY_SCOPE_THREAD, 'scopeThread', {
              unique: false,
            });
          }
          if (historyStore && !historyStore.indexNames.contains(INDEX_BY_SCOPED_MSG)) {
            historyStore.createIndex(INDEX_BY_SCOPED_MSG, 'scopedMsgIds', {
              unique: false,
              multiEntry: true,
            });
          }
          if (historyStore && !historyStore.indexNames.contains(INDEX_BY_THREAD_NEWEST)) {
            historyStore.createIndex(INDEX_BY_THREAD_NEWEST, ['scopeThread', 'newestTs'], {
              unique: false,
            });
          }
          ensureStoreWithScopeIndex(db, upgradeTx, STORE_USER_PREFS);
        } catch {
          // handled by onerror / abort
        }
      };

      req.onsuccess = () => {
        const db = req.result;
        this.dbInstance = db;
        db.onversionchange = () => {
          try {
            db.close();
          } catch {
            // ignore close errors
          }
          if (this.dbInstance === db) {
            this.dbInstance = null;
            this.dbPromise = null;
          }
        };
        db.onclose = () => {
          if (this.dbInstance === db) {
            this.dbInstance = null;
            this.dbPromise = null;
          }
        };
        resolve(db);
      };

      req.onerror = () => {
        const errName = req.error?.name ?? '';
        if (errName === 'SecurityError' || errName === 'InvalidStateError') {
          this.disabled = true;
        }
        this.dbPromise = null;
        resolve(null);
      };

      req.onblocked = () => {
        this.dbPromise = null;
        resolve(null);
      };
    });

    this.dbPromise = promise;
    return promise;
  }

  private scheduleAccessTouch(
    scope: string,
    threadKey: string,
    lastAccessedAt: number,
    token: EpochToken,
  ): void {
    const key = makeScopedKey(scope, threadKey);
    const existing = this.pendingAccessTouches.get(key);
    const effectiveTs = existing ? Math.max(existing.lastAccessedAt, lastAccessedAt) : lastAccessedAt;
    this.pendingAccessTouches.set(key, {
      key,
      scope,
      threadKey,
      lastAccessedAt: effectiveTs,
      token,
    });
    if (this.accessTouchTimer === null) {
      this.accessTouchTimer = setTimeout(() => {
        this.accessTouchTimer = null;
        void this.flushAccessTouches();
      }, 0);
    }
  }

  private async flushAccessTouches(scopeFilter?: string): Promise<void> {
    if (this.accessTouchTimer !== null && !scopeFilter) {
      clearTimeout(this.accessTouchTimer);
      this.accessTouchTimer = null;
    }
    const batch: PendingAccessTouch[] = [];
    for (const [key, touch] of [...this.pendingAccessTouches.entries()]) {
      if (scopeFilter && touch.scope !== scopeFilter) continue;
      this.pendingAccessTouches.delete(key);
      if (this.isEpochCurrent(touch.scope, touch.token)) {
        batch.push(touch);
      }
    }
    if (batch.length === 0) return;

    const db = await this.openDb();
    if (!db) return;

    try {
      const tx = db.transaction([STORE_THREAD_MESSAGES, STORE_THREAD_ACCESS], 'readwrite');
      const msgStore = tx.objectStore(STORE_THREAD_MESSAGES);
      const accessStore = tx.objectStore(STORE_THREAD_ACCESS);
      let checkedAny = false;
      for (const touch of batch) {
        if (!this.isEpochCurrent(touch.scope, touch.token)) continue;
        checkedAny = true;
        const keyReq = msgStore.getKey(touch.key);
        keyReq.onsuccess = () => {
          if (!this.isEpochCurrent(touch.scope, touch.token)) return;
          if (keyReq.result !== undefined) {
            const row: ThreadAccessEntry = {
              key: touch.key,
              scope: touch.scope,
              threadKey: touch.threadKey,
              lastAccessedAt: touch.lastAccessedAt,
            };
            accessStore.put(row);
          } else {
            accessStore.delete(touch.key);
          }
        };
      }
      if (checkedAny) {
        await waitForTransaction(tx);
      }
    } catch {
      // ignore access-touch write errors
    }
  }

  async getThreadsSnapshot(
    scope: string,
    status: ThreadsSnapshotStatus = 'active',
  ): Promise<CachedThreadsSnapshotEntry | null> {
    if (!scope) return null;
    const key = makeScopedKey(scope, status);
    const pending = this.pendingSnapshotWrites.get(key);
    if (pending) {
      if (!this.isEpochCurrent(scope, pending.token)) {
        if (pending.timer !== null) clearTimeout(pending.timer);
        this.pendingSnapshotWrites.delete(key);
      } else {
        return {
          key,
          scope,
          status,
          data: sanitizeThreadsResponse(pending.data),
          savedAt: pending.savedAt,
        };
      }
    }

    const db = await this.openDb();
    if (!db) return null;
    try {
      const tx = db.transaction(STORE_THREADS_SNAPSHOT, 'readonly');
      const store = tx.objectStore(STORE_THREADS_SNAPSHOT);
      const entry = await requestToPromise<CachedThreadsSnapshotEntry | undefined>(store.get(key));
      if (!entry || entry.scope !== scope) return null;
      return entry;
    } catch {
      return null;
    }
  }

  async putThreadsSnapshot(
    scope: string,
    status: ThreadsSnapshotStatus,
    data: ThreadsResponse,
    existingToken?: EpochToken,
  ): Promise<boolean> {
    if (!scope) return false;
    const key = makeScopedKey(scope, status);
    const pending = this.pendingSnapshotWrites.get(key);
    if (pending) {
      if (pending.timer !== null) clearTimeout(pending.timer);
      this.pendingSnapshotWrites.delete(key);
    }

    const token = existingToken ?? this.captureEpoch(scope);
    if (!this.isEpochCurrent(scope, token)) return false;

    const db = await this.openDb();
    if (!db || !this.isEpochCurrent(scope, token)) return false;

    const entry: CachedThreadsSnapshotEntry = {
      key,
      scope,
      status,
      data: sanitizeThreadsResponse(data),
      savedAt: this.nowFn(),
    };

    try {
      const tx = db.transaction(STORE_THREADS_SNAPSHOT, 'readwrite');
      if (!this.isEpochCurrent(scope, token)) return false;
      tx.objectStore(STORE_THREADS_SNAPSHOT).put(entry);
      await waitForTransaction(tx);
      return true;
    } catch {
      // silently degrade on quota/storage failure
      return false;
    }
  }

  scheduleThreadsSnapshotWrite(
    scope: string,
    status: ThreadsSnapshotStatus,
    data: ThreadsResponse,
    delayMs = this.writeDebounceMs,
    onCommitted?: (committed: boolean) => void,
  ): void {
    if (!scope) return;
    const key = makeScopedKey(scope, status);
    const existing = this.pendingSnapshotWrites.get(key);
    if (existing?.timer !== null && existing?.timer !== undefined) {
      clearTimeout(existing.timer);
    }
    const now = this.nowFn();
    const record: PendingSnapshotWrite = {
      scope,
      status,
      data: sanitizeThreadsResponse(data),
      savedAt: now,
      token: this.captureEpoch(scope),
      onCommitted,
      timer: null,
    };
    record.timer = setTimeout(() => {
      const current = this.pendingSnapshotWrites.get(key);
      if (current !== record) return;
      this.pendingSnapshotWrites.delete(key);
      void this.putThreadsSnapshot(record.scope, record.status, record.data, record.token).then(
        (ok) => record.onCommitted?.(ok),
      );
    }, Math.max(0, delayMs));
    this.pendingSnapshotWrites.set(key, record);
  }

  async getRunnerMeta(scope: string, deviceId: string): Promise<CachedRunnerMetaEntry | null> {
    if (!scope || !deviceId) return null;
    const db = await this.openDb();
    if (!db) return null;
    const key = makeScopedKey(scope, deviceId);
    try {
      const tx = db.transaction(STORE_RUNNER_META, 'readonly');
      const entry = await requestToPromise<CachedRunnerMetaEntry | undefined>(
        tx.objectStore(STORE_RUNNER_META).get(key),
      );
      if (!entry || entry.scope !== scope) return null;
      return entry;
    } catch {
      return null;
    }
  }

  async getAllRunnerMeta(scope: string): Promise<CachedRunnerMetaEntry[]> {
    if (!scope) return [];
    const db = await this.openDb();
    if (!db) return [];
    try {
      const tx = db.transaction(STORE_RUNNER_META, 'readonly');
      const index = tx.objectStore(STORE_RUNNER_META).index(INDEX_BY_SCOPE);
      const entries = await requestToPromise<CachedRunnerMetaEntry[]>(index.getAll(scope));
      return Array.isArray(entries) ? entries.filter((e) => e && e.scope === scope) : [];
    } catch {
      return [];
    }
  }

  /** Forgets the cached metadata (aliases, workdirs, buddies) of a device deleted from the account. */
  async deleteRunnerMeta(scope: string, deviceId: string): Promise<boolean> {
    if (!scope || !deviceId) return false;
    const token = this.captureEpoch(scope);
    const db = await this.openDb();
    if (!db || !this.isEpochCurrent(scope, token)) return false;
    try {
      const tx = db.transaction(STORE_RUNNER_META, 'readwrite');
      tx.objectStore(STORE_RUNNER_META).delete(makeScopedKey(scope, deviceId));
      await waitForTransaction(tx);
      return true;
    } catch {
      return false;
    }
  }

  async putRunnerMeta(
    scope: string,
    deviceId: string,
    patch: RunnerMetaCachePatch,
  ): Promise<boolean> {
    if (!scope || !deviceId) return false;
    const token = this.captureEpoch(scope);
    if (!this.isEpochCurrent(scope, token)) return false;

    const db = await this.openDb();
    if (!db || !this.isEpochCurrent(scope, token)) return false;

    const key = makeScopedKey(scope, deviceId);
    let wrote = false;
    try {
      const tx = db.transaction(STORE_RUNNER_META, 'readwrite');
      const store = tx.objectStore(STORE_RUNNER_META);
      const getReq = store.get(key) as IDBRequest<CachedRunnerMetaEntry | undefined>;
      getReq.onsuccess = () => {
        if (!this.isEpochCurrent(scope, token)) return;
        const existing = getReq.result;
        const existingValid = existing && existing.scope === scope ? existing : undefined;

        let nextMeta: RunnerMetaResponse | undefined = existingValid?.meta;
        if (patch.meta !== undefined) {
          const { projectAliases: _stripAliases, ...incomingMeta } = patch.meta;
          const keepAgents = patch.preserveMetaAgents && existingValid?.meta;
          const keepProviders = patch.preserveMetaProviders && existingValid?.meta;
          const keepFavorites = patch.preserveMetaFavorites && existingValid?.meta;
          const keepPluginEngines = patch.preserveMetaPluginEngines && existingValid?.meta;
          const keepRemoteCatalogs = patch.preserveMetaRemoteCatalogs && existingValid?.meta;
          nextMeta = {
            ...incomingMeta,
            workdirs:
              patch.preserveMetaWorkdirs && existingValid?.meta?.workdirs
                ? existingValid.meta.workdirs
                : incomingMeta.workdirs,
            agents: keepAgents ? existingValid.meta!.agents : incomingMeta.agents,
            providers: keepProviders
              ? existingValid.meta!.providers
              : incomingMeta.providers,
            ...(keepProviders && existingValid.meta!.providerOrder !== undefined
              ? { providerOrder: existingValid.meta!.providerOrder }
              : {}),
            ...(keepProviders && existingValid.meta!.modelVisibilityOverrides !== undefined
              ? { modelVisibilityOverrides: existingValid.meta!.modelVisibilityOverrides }
              : {}),
            ...(keepProviders && existingValid.meta!.agentFastModeCaps !== undefined
              ? { agentFastModeCaps: existingValid.meta!.agentFastModeCaps }
              : {}),
            ...(keepProviders && existingValid.meta!.agentCapabilities !== undefined
              ? { agentCapabilities: existingValid.meta!.agentCapabilities }
              : {}),
            ...(keepFavorites && existingValid.meta!.favorites !== undefined
              ? {
                  favorites: existingValid.meta!.favorites,
                  favoritesLoaded: existingValid.meta!.favoritesLoaded,
                  ...(existingValid.meta!.favoritesSourceDeviceId !== undefined
                    ? { favoritesSourceDeviceId: existingValid.meta!.favoritesSourceDeviceId }
                    : {}),
                }
              : {}),
            ...(keepPluginEngines && existingValid.meta!.pluginEngines !== undefined
              ? { pluginEngines: existingValid.meta!.pluginEngines }
              : {}),
            ...(keepRemoteCatalogs && existingValid.meta!.remoteCatalogs !== undefined
              ? { remoteCatalogs: existingValid.meta!.remoteCatalogs }
              : {}),
          };
        }

        const merged: CachedRunnerMetaEntry = {
          ...(existingValid ?? {}),
          key,
          scope,
          deviceId,
          ...(nextMeta !== undefined ? { meta: nextMeta } : {}),
          ...(patch.projectAliases !== undefined ? { projectAliases: patch.projectAliases } : {}),
          ...(patch.projectOrder !== undefined ? { projectOrder: patch.projectOrder } : {}),
          ...(patch.recentWorkdirs !== undefined ? { recentWorkdirs: patch.recentWorkdirs } : {}),
          ...(patch.buddies !== undefined ? { buddies: patch.buddies } : {}),
          savedAt: this.nowFn(),
        };
        store.put(merged);
        wrote = true;
      };
      await waitForTransaction(tx);
      return wrote;
    } catch {
      // silently degrade on quota/storage failure
      return false;
    }
  }

  /**
   * Reads a cached transcript using a `readonly` transaction (never rewrites the
   * transcript payload on read). Updates the lightweight `threadAccess` LRU index
   * asynchronously in the background.
   *
   * Pass `touchAccess: false` for speculative reads (prefetch): a transcript nobody opened
   * must not move up the eviction order, and the read then writes nothing at all.
   */
  async getThreadMessages(
    scope: string,
    threadKey: string,
    opts: { touchAccess?: boolean } = {},
  ): Promise<CachedThreadMessagesEntry | null> {
    if (!scope || !threadKey) return null;
    const touchAccess = opts.touchAccess !== false;
    const key = makeScopedKey(scope, threadKey);
    const pending = this.pendingThreadWrites.get(key);
    if (pending) {
      if (!this.isEpochCurrent(scope, pending.token)) {
        if (pending.timer !== null) clearTimeout(pending.timer);
        this.pendingThreadWrites.delete(key);
      } else {
        if (touchAccess) pending.lastAccessedAt = this.nowFn();
        return {
          key,
          scope,
          threadKey,
          data: pending.data,
          savedAt: pending.savedAt,
          lastAccessedAt: pending.lastAccessedAt,
        };
      }
    }

    const token = this.captureEpoch(scope);
    const db = await this.openDb();
    if (!db || !this.isEpochCurrent(scope, token)) return null;

    try {
      const tx = db.transaction(STORE_THREAD_MESSAGES, 'readonly');
      const store = tx.objectStore(STORE_THREAD_MESSAGES);
      const entry = await requestToPromise<CachedThreadMessagesEntry | undefined>(store.get(key));
      if (!entry || entry.scope !== scope) return null;
      const effectiveAccessedAt = touchAccess
        ? Math.max(this.nowFn(), entry.lastAccessedAt)
        : entry.lastAccessedAt;
      if (effectiveAccessedAt > entry.lastAccessedAt && this.isEpochCurrent(scope, token)) {
        this.scheduleAccessTouch(scope, threadKey, effectiveAccessedAt, token);
      }
      return {
        ...entry,
        data: boundThreadMessagesResponse(entry.data, this.maxMessagesPerThread),
        lastAccessedAt: effectiveAccessedAt,
      };
    } catch {
      return null;
    }
  }

  async putThreadMessages(
    scope: string,
    threadKey: string,
    data: ThreadMessagesResponse,
    existingToken?: EpochToken,
  ): Promise<boolean> {
    if (!scope || !threadKey) return false;
    const key = makeScopedKey(scope, threadKey);
    const pending = this.pendingThreadWrites.get(key);
    if (pending) {
      if (pending.timer !== null) clearTimeout(pending.timer);
      this.pendingThreadWrites.delete(key);
    }

    const token = existingToken ?? this.captureEpoch(scope);
    if (!this.isEpochCurrent(scope, token)) return false;

    const db = await this.openDb();
    if (!db || !this.isEpochCurrent(scope, token)) return false;

    const now = this.nowFn();
    const boundedData = boundThreadMessagesResponse(data, this.maxMessagesPerThread);
    const entry: CachedThreadMessagesEntry = {
      key,
      scope,
      threadKey,
      data: boundedData,
      savedAt: now,
      lastAccessedAt: now,
    };
    const accessEntry: ThreadAccessEntry = {
      key,
      scope,
      threadKey,
      lastAccessedAt: now,
    };

    // Fold any pending lightweight access touches for this scope into this transaction
    // so eviction sees exact up-to-date LRU timestamps without an extra round-trip.
    const scopeTouches: PendingAccessTouch[] = [];
    for (const [touchKey, touch] of [...this.pendingAccessTouches.entries()]) {
      if (touch.scope !== scope) continue;
      this.pendingAccessTouches.delete(touchKey);
      if (touchKey !== key && this.isEpochCurrent(touch.scope, touch.token)) {
        scopeTouches.push(touch);
      }
    }

    try {
      const hasHistoryStore = db.objectStoreNames.contains(STORE_THREAD_HISTORY);
      const txStores = hasHistoryStore
        ? [STORE_THREAD_MESSAGES, STORE_THREAD_ACCESS, STORE_THREAD_HISTORY]
        : [STORE_THREAD_MESSAGES, STORE_THREAD_ACCESS];
      const tx = db.transaction(txStores, 'readwrite');
      if (!this.isEpochCurrent(scope, token)) return false;
      const msgStore = tx.objectStore(STORE_THREAD_MESSAGES);
      const accessStore = tx.objectStore(STORE_THREAD_ACCESS);
      const historyStore = hasHistoryStore ? tx.objectStore(STORE_THREAD_HISTORY) : null;

      const deleteThreadHistoryForPrimaryKey = (primaryKey: IDBValidKey) => {
        if (!historyStore || typeof primaryKey !== 'string') return;
        const hKeysReq = historyStore
          .index(INDEX_BY_SCOPE_THREAD)
          .getAllKeys(primaryKey) as IDBRequest<IDBValidKey[]>;
        hKeysReq.onsuccess = () => {
          const hKeys = hKeysReq.result;
          if (!Array.isArray(hKeys)) return;
          for (const hk of hKeys) {
            historyStore.delete(hk);
          }
        };
      };

      msgStore.put(entry);
      accessStore.put(accessEntry);
      for (const touch of scopeTouches) {
        const touchKeyReq = msgStore.getKey(touch.key);
        touchKeyReq.onsuccess = () => {
          if (touchKeyReq.result !== undefined) {
            accessStore.put({
              key: touch.key,
              scope: touch.scope,
              threadKey: touch.threadKey,
              lastAccessedAt: touch.lastAccessedAt,
            } satisfies ThreadAccessEntry);
          } else {
            accessStore.delete(touch.key);
          }
        };
      }

      // Check per-scope count without reading/cloning any transcript values.
      const countReq = msgStore.index(INDEX_BY_SCOPE).count(scope);
      countReq.onsuccess = () => {
        const excess = (countReq.result ?? 0) - this.maxThreadMessages;
        if (excess <= 0) return;

        const range =
          typeof IDBKeyRange !== 'undefined' && typeof IDBKeyRange.bound === 'function'
            ? IDBKeyRange.bound([scope, -Infinity], [scope, Infinity])
            : undefined;
        let deleted = 0;

        const walkCursor = (useAccessIndex: boolean) => {
          const evictIndex = useAccessIndex
            ? accessStore.index(INDEX_BY_SCOPE_ACCESS)
            : msgStore.index(INDEX_BY_SCOPE_ACCESS);
          const cursorReq = evictIndex.openKeyCursor(range, 'next');
          cursorReq.onsuccess = () => {
            const cursor = cursorReq.result;
            if (!cursor) {
              // If `threadAccess` exhausted before deleting `excess` transcripts (e.g., legacy
              // v2 rows without `threadAccess` entries), finish evicting via `threadMessages`.
              if (useAccessIndex && deleted < excess) {
                walkCursor(false);
              }
              return;
            }
            if (deleted >= excess) return;
            const tuple = cursor.key;
            if (!Array.isArray(tuple) || tuple[0] !== scope) {
              if (!range) cursor.continue();
              return;
            }
            const primaryKey = cursor.primaryKey;
            if (!useAccessIndex) {
              msgStore.delete(primaryKey);
              accessStore.delete(primaryKey);
              deleteThreadHistoryForPrimaryKey(primaryKey);
              deleted += 1;
              if (deleted < excess) cursor.continue();
              return;
            }
            // Verify the transcript actually exists before counting an eviction so removing
            // an orphan `threadAccess` row never under-evicts `threadMessages`.
            const existsReq = msgStore.getKey(primaryKey);
            existsReq.onsuccess = () => {
              accessStore.delete(primaryKey);
              if (existsReq.result !== undefined) {
                msgStore.delete(primaryKey);
                deleteThreadHistoryForPrimaryKey(primaryKey);
                deleted += 1;
              }
              if (deleted < excess) {
                cursor.continue();
              }
            };
          };
        };

        walkCursor(true);
      };

      await waitForTransaction(tx);
      return true;
    } catch {
      // silently degrade on quota/storage failure
      return false;
    }
  }

  /**
   * Reads a contiguous cached older history page preceding `beforeId` for a thread
   * in a single `readonly` transaction. Returns `null` on a cache miss (or when
   * `clearedAt` no longer matches).
   *
   * Fast path: O(1) lookup by `anchorId === beforeId`, chaining across small spill
   * chunks up to `targetCount`. Fallback: scans this thread's chunks to reconnect
   * if `beforeId` falls inside an already-cached chunk (e.g. after a tail shift).
   */
  async getOlderThreadHistoryPage(
    scope: string,
    threadKey: string,
    beforeId: string,
    clearedAt: number | null,
    targetCount = 80,
  ): Promise<{ messages: RawMessage[]; hasMoreOlder: boolean } | null> {
    if (!scope || !threadKey || !beforeId) return null;
    const token = this.captureEpoch(scope);
    const db = await this.openDb();
    if (!db || !this.isEpochCurrent(scope, token)) return null;
    if (!db.objectStoreNames.contains(STORE_THREAD_HISTORY)) return null;

    const scopeThread = makeScopedKey(scope, threadKey);
    const safeTarget = Math.max(1, targetCount);

    const prependDedup = (
      older: readonly RawMessage[],
      acc: RawMessage[],
      seenIds: Set<string>,
      seenClientIds: Set<string>,
    ): RawMessage[] => {
      const prefix: RawMessage[] = [];
      for (const msg of older) {
        if (msg.id && seenIds.has(msg.id)) continue;
        if (msg.clientId && seenClientIds.has(msg.clientId)) continue;
        if (msg.id) seenIds.add(msg.id);
        if (msg.clientId) seenClientIds.add(msg.clientId);
        prefix.push(msg);
      }
      return prefix.length > 0 ? [...prefix, ...acc] : acc;
    };

    try {
      const result = await new Promise<{ messages: RawMessage[]; hasMoreOlder: boolean } | null>(
        (resolve) => {
          const tx = db.transaction(STORE_THREAD_HISTORY, 'readonly');
          const store = tx.objectStore(STORE_THREAD_HISTORY);
          let settled = false;
          const done = (value: { messages: RawMessage[]; hasMoreOlder: boolean } | null) => {
            if (settled) return;
            settled = true;
            resolve(value);
          };
          tx.onerror = () => done(null);
          tx.onabort = () => done(null);

          const maxHops = Math.min(MAX_HISTORY_CHAIN_HOPS, Math.max(16, safeTarget));
          const seenAnchors = new Set<string>([beforeId]);
          const seenIds = new Set<string>([beforeId]);
          const seenClientIds = new Set<string>();
          let collected: RawMessage[] = [];
          let matchedAny = false;
          let reachedStart = false;
          let hop = 0;

          const finalize = (acc: RawMessage[], hitStart: boolean) => {
            if (acc.length > safeTarget) {
              return {
                messages: acc.slice(acc.length - safeTarget),
                hasMoreOlder: true,
              };
            }
            return {
              messages: acc,
              hasMoreOlder: !hitStart,
            };
          };

          const stepFast = (anchor: string, allowIndexedFallback: boolean) => {
            const req = store.get(
              makeHistoryPageKey(scope, threadKey, anchor),
            ) as IDBRequest<CachedThreadHistoryPageEntry | undefined>;
            req.onsuccess = () => {
              const entry = req.result;
              if (!entry || entry.scope !== scope || entry.clearedAt !== clearedAt) {
                if (matchedAny) {
                  done(finalize(collected, reachedStart));
                  return;
                }
                if (!allowIndexedFallback || !store.indexNames.contains(INDEX_BY_SCOPED_MSG)) {
                  done(null);
                  return;
                }
                // O(1) multiEntry index lookup to find a chunk containing `beforeId`
                // without loading or sorting unrelated cached message bodies.
                const msgLookupKey = `${scopeThread}::${beforeId}`;
                const msgReq = store
                  .index(INDEX_BY_SCOPED_MSG)
                  .get(msgLookupKey) as IDBRequest<CachedThreadHistoryPageEntry | undefined>;
                msgReq.onsuccess = () => {
                  const containing = msgReq.result;
                  if (
                    !containing ||
                    containing.scope !== scope ||
                    containing.scopeThread !== scopeThread ||
                    containing.clearedAt !== clearedAt
                  ) {
                    done(null);
                    return;
                  }
                  const msgs = unwrapMessages(containing.messages);
                  const idx = msgs.findIndex((m) => m.id === beforeId);
                  if (idx < 0) {
                    done(null);
                    return;
                  }
                  if (idx === 0) {
                    done(containing.reachedStart ? { messages: [], hasMoreOlder: false } : null);
                    return;
                  }
                  matchedAny = true;
                  const initialSlice = msgs.slice(0, idx);
                  collected = prependDedup(initialSlice, collected, seenIds, seenClientIds);
                  if (containing.reachedStart) {
                    reachedStart = true;
                    done(finalize(collected, true));
                    return;
                  }
                  hop += 1;
                  if (collected.length >= safeTarget || hop >= maxHops) {
                    done(finalize(collected, false));
                    return;
                  }
                  const nextAnchor = collected[0]?.id?.trim() || null;
                  if (!nextAnchor || seenAnchors.has(nextAnchor)) {
                    done(finalize(collected, false));
                    return;
                  }
                  seenAnchors.add(nextAnchor);
                  stepFast(nextAnchor, false);
                };
                msgReq.onerror = () => done(null);
                return;
              }
              matchedAny = true;
              const pageMsgs = unwrapMessages(entry.messages);
              collected = prependDedup(pageMsgs, collected, seenIds, seenClientIds);
              if (entry.reachedStart) {
                reachedStart = true;
                done(finalize(collected, true));
                return;
              }
              hop += 1;
              if (collected.length >= safeTarget || hop >= maxHops) {
                done(finalize(collected, false));
                return;
              }
              const oldestId = pageMsgs[0]?.id?.trim() || null;
              if (!oldestId || seenAnchors.has(oldestId)) {
                done(finalize(collected, false));
                return;
              }
              seenAnchors.add(oldestId);
              stepFast(oldestId, false);
            };
            req.onerror = () =>
              done(matchedAny ? finalize(collected, reachedStart) : null);
          };

          stepFast(beforeId, true);
        },
      );

      if (result && this.isEpochCurrent(scope, token)) {
        this.scheduleAccessTouch(scope, threadKey, this.nowFn(), token);
      }
      return result;
    } catch {
      return null;
    }
  }

  /**
   * Persists an older history page anchored at `anchorId` (the message ID passed as
   * `before` to `local-db:messages:list`). Silently degrades on quota/storage errors.
   *
   * When per-thread page count exceeds `maxHistoryPagesPerThread`, evicts from the
   * far end of the history chain (lowest `newestTs`) via a key-only cursor so the
   * contiguous range linked to the latest-page cache stays intact and no bodies are read.
   */
  async putOlderThreadHistoryPage(
    scope: string,
    threadKey: string,
    page: {
      anchorId: string;
      messages: readonly RawMessage[];
      reachedStart: boolean;
      clearedAt: number | null;
    },
  ): Promise<boolean> {
    const anchorId = page.anchorId.trim();
    if (!scope || !threadKey || !anchorId) return false;
    if (page.messages.length === 0 && !page.reachedStart) return false;

    const token = this.captureEpoch(scope);
    if (!this.isEpochCurrent(scope, token)) return false;

    const db = await this.openDb();
    if (!db || !this.isEpochCurrent(scope, token)) return false;
    if (!db.objectStoreNames.contains(STORE_THREAD_HISTORY)) return false;

    const scopeThread = makeScopedKey(scope, threadKey);
    const ordered = unwrapMessages(page.messages);
    let newestTs = -Number.MAX_SAFE_INTEGER;
    const msgKeySet = new Set<string>();
    for (const msg of ordered) {
      const ts = parseMessageTimestamp(msg.createdAt);
      if (ts !== null && ts > newestTs) newestTs = ts;
      const id = typeof msg.id === 'string' ? msg.id.trim() : '';
      if (id) msgKeySet.add(`${scopeThread}::${id}`);
    }

    const entry: CachedThreadHistoryPageEntry = {
      key: makeHistoryPageKey(scope, threadKey, anchorId),
      scope,
      threadKey,
      scopeThread,
      anchorId,
      messages: ordered,
      scopedMsgIds: [...msgKeySet],
      newestTs,
      reachedStart: page.reachedStart,
      clearedAt: page.clearedAt,
      savedAt: this.nowFn(),
    };

    try {
      const tx = db.transaction(STORE_THREAD_HISTORY, 'readwrite');
      if (!this.isEpochCurrent(scope, token)) return false;
      const store = tx.objectStore(STORE_THREAD_HISTORY);
      store.put(entry);

      const countReq = store.index(INDEX_BY_SCOPE_THREAD).count(scopeThread);
      countReq.onsuccess = () => {
        const excess = (countReq.result ?? 0) - this.maxHistoryPagesPerThread;
        if (excess <= 0 || !store.indexNames.contains(INDEX_BY_THREAD_NEWEST)) return;
        const range =
          typeof IDBKeyRange !== 'undefined' && typeof IDBKeyRange.bound === 'function'
            ? IDBKeyRange.bound([scopeThread, -Infinity], [scopeThread, Infinity])
            : undefined;
        let deleted = 0;
        const cursorReq = store.index(INDEX_BY_THREAD_NEWEST).openKeyCursor(range, 'next');
        cursorReq.onsuccess = () => {
          const cursor = cursorReq.result;
          if (!cursor || deleted >= excess) return;
          const tuple = cursor.key;
          if (!Array.isArray(tuple) || tuple[0] !== scopeThread) {
            if (!range) cursor.continue();
            return;
          }
          store.delete(cursor.primaryKey);
          deleted += 1;
          if (deleted < excess) cursor.continue();
        };
      };

      await waitForTransaction(tx);
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Removes all cached older history pages for a single thread (e.g. after `/clear`,
   * message deletion/rewind, or when the latest page covers the entire conversation).
   */
  async clearThreadHistoryPages(scope: string, threadKey: string): Promise<void> {
    if (!scope || !threadKey) return;
    const token = this.captureEpoch(scope);
    const db = await this.openDb();
    if (!db || !this.isEpochCurrent(scope, token)) return;
    if (!db.objectStoreNames.contains(STORE_THREAD_HISTORY)) return;

    const scopeThread = makeScopedKey(scope, threadKey);
    try {
      const tx = db.transaction(STORE_THREAD_HISTORY, 'readwrite');
      if (!this.isEpochCurrent(scope, token)) return;
      const store = tx.objectStore(STORE_THREAD_HISTORY);
      const keysReq = store
        .index(INDEX_BY_SCOPE_THREAD)
        .getAllKeys(scopeThread) as IDBRequest<IDBValidKey[]>;
      keysReq.onsuccess = () => {
        const keys = keysReq.result;
        if (!Array.isArray(keys)) return;
        for (const k of keys) {
          store.delete(k);
        }
      };
      await waitForTransaction(tx);
    } catch {
      // silently degrade on storage failure
    }
  }

  /**
   * Purges all persisted transcript data for a deleted thread: cancels any pending
   * debounced message write and deletes its latest transcript, LRU access record,
   * and older history pages from IndexedDB.
   */
  async deleteThreadData(scope: string, threadKey: string): Promise<void> {
    if (!scope || !threadKey) return;
    const scopedKey = makeScopedKey(scope, threadKey);
    const pending = this.pendingThreadWrites.get(scopedKey);
    if (pending) {
      if (pending.timer !== null) clearTimeout(pending.timer);
      this.pendingThreadWrites.delete(scopedKey);
      pending.onCommitted?.(false);
    }
    const token = this.captureEpoch(scope);
    const db = await this.openDb();
    if (!db || !this.isEpochCurrent(scope, token)) return;

    const storesToOpen: string[] = [];
    if (db.objectStoreNames.contains(STORE_THREAD_MESSAGES)) storesToOpen.push(STORE_THREAD_MESSAGES);
    if (db.objectStoreNames.contains(STORE_THREAD_ACCESS)) storesToOpen.push(STORE_THREAD_ACCESS);
    if (db.objectStoreNames.contains(STORE_THREAD_HISTORY)) storesToOpen.push(STORE_THREAD_HISTORY);
    if (storesToOpen.length === 0) return;

    try {
      const tx = db.transaction(storesToOpen, 'readwrite');
      if (!this.isEpochCurrent(scope, token)) return;
      if (storesToOpen.includes(STORE_THREAD_MESSAGES)) {
        tx.objectStore(STORE_THREAD_MESSAGES).delete(scopedKey);
      }
      if (storesToOpen.includes(STORE_THREAD_ACCESS)) {
        tx.objectStore(STORE_THREAD_ACCESS).delete(scopedKey);
      }
      if (storesToOpen.includes(STORE_THREAD_HISTORY)) {
        const histStore = tx.objectStore(STORE_THREAD_HISTORY);
        const keysReq = histStore
          .index(INDEX_BY_SCOPE_THREAD)
          .getAllKeys(scopedKey) as IDBRequest<IDBValidKey[]>;
        keysReq.onsuccess = () => {
          const keys = keysReq.result;
          if (!Array.isArray(keys)) return;
          for (const k of keys) {
            histStore.delete(k);
          }
        };
      }
      await waitForTransaction(tx);
    } catch {
      // silently degrade on storage failure
    }
  }

  scheduleThreadMessagesWrite(
    scope: string,
    threadKey: string,
    data: ThreadMessagesResponse,
    delayMs = this.writeDebounceMs,
    onCommitted?: (committed: boolean) => void,
  ): void {
    if (!scope || !threadKey) return;
    const key = makeScopedKey(scope, threadKey);
    const existing = this.pendingThreadWrites.get(key);
    if (existing?.timer !== null && existing?.timer !== undefined) {
      clearTimeout(existing.timer);
      existing.onCommitted?.(false);
    }
    const now = this.nowFn();
    const record: PendingThreadWrite = {
      scope,
      threadKey,
      data: boundThreadMessagesResponse(data, this.maxMessagesPerThread),
      savedAt: now,
      lastAccessedAt: now,
      token: this.captureEpoch(scope),
      onCommitted,
      timer: null,
    };
    record.timer = setTimeout(() => {
      const current = this.pendingThreadWrites.get(key);
      if (current !== record) return;
      this.pendingThreadWrites.delete(key);
      void this.putThreadMessages(record.scope, record.threadKey, record.data, record.token).then(
        (ok) => record.onCommitted?.(ok),
      );
    }, Math.max(0, delayMs));
    this.pendingThreadWrites.set(key, record);
  }

  async flushPendingWrites(scope?: string): Promise<void> {
    const writes: Promise<unknown>[] = [];

    for (const [key, pending] of [...this.pendingThreadWrites.entries()]) {
      if (scope && pending.scope !== scope) continue;
      if (pending.timer !== null) clearTimeout(pending.timer);
      this.pendingThreadWrites.delete(key);
      if (!this.isEpochCurrent(pending.scope, pending.token)) {
        pending.onCommitted?.(false);
        continue;
      }
      writes.push(
        this.putThreadMessages(pending.scope, pending.threadKey, pending.data, pending.token).then(
          (ok) => pending.onCommitted?.(ok),
        ),
      );
    }

    for (const [key, pending] of [...this.pendingSnapshotWrites.entries()]) {
      if (scope && pending.scope !== scope) continue;
      if (pending.timer !== null) clearTimeout(pending.timer);
      this.pendingSnapshotWrites.delete(key);
      if (!this.isEpochCurrent(pending.scope, pending.token)) {
        pending.onCommitted?.(false);
        continue;
      }
      writes.push(
        this.putThreadsSnapshot(pending.scope, pending.status, pending.data, pending.token).then(
          (ok) => pending.onCommitted?.(ok),
        ),
      );
    }

    writes.push(this.flushAccessTouches(scope));

    if (writes.length > 0) {
      await Promise.all(writes);
    }
  }

  private cancelPendingForScope(scope?: string): void {
    for (const [key, pending] of [...this.pendingThreadWrites.entries()]) {
      if (scope && pending.scope !== scope) continue;
      if (pending.timer !== null) clearTimeout(pending.timer);
      this.pendingThreadWrites.delete(key);
      pending.onCommitted?.(false);
    }
    for (const [key, pending] of [...this.pendingSnapshotWrites.entries()]) {
      if (scope && pending.scope !== scope) continue;
      if (pending.timer !== null) clearTimeout(pending.timer);
      this.pendingSnapshotWrites.delete(key);
      pending.onCommitted?.(false);
    }
    for (const [key, touch] of [...this.pendingAccessTouches.entries()]) {
      if (scope && touch.scope !== scope) continue;
      this.pendingAccessTouches.delete(key);
    }
    if (!scope && this.accessTouchTimer !== null) {
      clearTimeout(this.accessTouchTimer);
      this.accessTouchTimer = null;
    }
  }

  async getAllUserPrefs(scope: string): Promise<CachedUserPrefEntry[]> {
    if (!scope) return [];
    const token = this.captureEpoch(scope);
    const db = await this.openDb();
    if (!db || !this.isEpochCurrent(scope, token)) return [];
    if (!db.objectStoreNames.contains(STORE_USER_PREFS)) return [];
    try {
      const tx = db.transaction(STORE_USER_PREFS, 'readonly');
      const index = tx.objectStore(STORE_USER_PREFS).index(INDEX_BY_SCOPE);
      const entries = await requestToPromise<CachedUserPrefEntry[]>(index.getAll(scope));
      if (!this.isEpochCurrent(scope, token)) return [];
      return Array.isArray(entries) ? entries.filter((e) => e && e.scope === scope) : [];
    } catch {
      return [];
    }
  }

  async putScopePrefs(scope: string, patch: ScopePrefsPatch): Promise<boolean> {
    if (!scope) return false;
    const token = this.captureEpoch(scope);
    if (!this.isEpochCurrent(scope, token)) return false;

    const db = await this.openDb();
    if (!db || !this.isEpochCurrent(scope, token)) return false;
    if (!db.objectStoreNames.contains(STORE_USER_PREFS)) return false;

    const key = makeScopedKey(scope, 'scope');
    let wrote = false;
    try {
      const tx = db.transaction(STORE_USER_PREFS, 'readwrite');
      const store = tx.objectStore(STORE_USER_PREFS);
      const getReq = store.get(key) as IDBRequest<CachedUserPrefEntry | undefined>;
      getReq.onsuccess = () => {
        if (!this.isEpochCurrent(scope, token)) return;
        const existing = getReq.result;
        const prev =
          existing && existing.scope === scope && existing.kind === 'scope'
            ? existing.scopePrefs
            : undefined;
        const now = this.nowFn();
        const nextScopePrefs: CachedScopePrefs = {
          ...(prev ?? {}),
          updatedAt: now,
        };
        if (patch.lastExecutorId !== undefined) {
          const trimmed = patch.lastExecutorId.trim();
          if (trimmed) nextScopePrefs.lastExecutorId = trimmed;
        }
        if (patch.lastViewedRoute === null) {
          delete nextScopePrefs.lastViewedRoute;
        } else if (patch.lastViewedRoute !== undefined) {
          nextScopePrefs.lastViewedRoute = { ...patch.lastViewedRoute };
        }
        const entry: CachedUserPrefEntry = {
          key,
          scope,
          kind: 'scope',
          scopePrefs: nextScopePrefs,
          savedAt: now,
        };
        store.put(entry);
        wrote = true;
      };
      await waitForTransaction(tx);
      return wrote;
    } catch {
      return false;
    }
  }

  async putExecutorComposerPrefs(
    scope: string,
    deviceId: string,
    patch: ExecutorComposerPrefsPatch,
  ): Promise<boolean> {
    const trimmedDeviceId = deviceId.trim();
    if (!scope || !trimmedDeviceId) return false;
    const token = this.captureEpoch(scope);
    if (!this.isEpochCurrent(scope, token)) return false;

    const db = await this.openDb();
    if (!db || !this.isEpochCurrent(scope, token)) return false;
    if (!db.objectStoreNames.contains(STORE_USER_PREFS)) return false;

    const key = makeScopedKey(scope, `executor::${trimmedDeviceId}`);
    let wrote = false;
    try {
      const tx = db.transaction(STORE_USER_PREFS, 'readwrite');
      const store = tx.objectStore(STORE_USER_PREFS);
      const getReq = store.get(key) as IDBRequest<CachedUserPrefEntry | undefined>;
      getReq.onsuccess = () => {
        if (!this.isEpochCurrent(scope, token)) return;
        const existing = getReq.result;
        const prev =
          existing && existing.scope === scope && existing.kind === 'executor'
            ? existing.executorPrefs
            : undefined;
        const now = this.nowFn();
        const nextExecutorPrefs = mergeExecutorComposerPrefs(prev, patch, now);
        const entry: CachedUserPrefEntry = {
          key,
          scope,
          kind: 'executor',
          deviceId: trimmedDeviceId,
          executorPrefs: nextExecutorPrefs,
          savedAt: now,
        };
        store.put(entry);
        wrote = true;
      };
      await waitForTransaction(tx);
      return wrote;
    } catch {
      return false;
    }
  }

  private async deleteScopeFromDb(
    db: IDBDatabase,
    scope: string,
    shouldDelete?: () => boolean,
  ): Promise<void> {
    const storeNames = [
      STORE_THREADS_SNAPSHOT,
      STORE_RUNNER_META,
      STORE_THREAD_MESSAGES,
      STORE_THREAD_ACCESS,
      STORE_THREAD_HISTORY,
      STORE_USER_PREFS,
    ].filter((name) => db.objectStoreNames.contains(name));
    if (storeNames.length === 0) return;
    try {
      if (shouldDelete && !shouldDelete()) return;
      const tx = db.transaction([...storeNames], 'readwrite');
      for (const name of storeNames) {
        const store = tx.objectStore(name);
        const keysReq = store.index(INDEX_BY_SCOPE).getAllKeys(scope) as IDBRequest<IDBValidKey[]>;
        keysReq.onsuccess = () => {
          if (shouldDelete && !shouldDelete()) return;
          const keys = keysReq.result;
          if (!Array.isArray(keys)) return;
          for (const key of keys) {
            store.delete(key);
          }
        };
      }
      await waitForTransaction(tx);
    } catch {
      // silently degrade on storage failure
    }
  }

  private async clearAllFromDb(
    db: IDBDatabase,
    shouldDelete?: () => boolean,
  ): Promise<void> {
    const storeNames = [
      STORE_THREADS_SNAPSHOT,
      STORE_RUNNER_META,
      STORE_THREAD_MESSAGES,
      STORE_THREAD_ACCESS,
      STORE_THREAD_HISTORY,
      STORE_USER_PREFS,
    ].filter((name) => db.objectStoreNames.contains(name));
    if (storeNames.length === 0) return;
    try {
      if (shouldDelete && !shouldDelete()) return;
      const tx = db.transaction([...storeNames], 'readwrite');
      for (const name of storeNames) {
        tx.objectStore(name).clear();
      }
      await waitForTransaction(tx);
    } catch {
      // silently degrade on storage failure
    }
  }

  /**
   * Deletes persisted IndexedDB entries for `scope` without emitting another
   * cross-tab invalidation broadcast. Used by newer-schema tabs during rolling
   * upgrades when an older leader tab cannot open the upgraded database.
   */
  async purgeScopeFromStorage(scope: string, shouldDelete?: () => boolean): Promise<void> {
    if (!scope) return;
    if (shouldDelete && !shouldDelete()) return;
    const db = await this.openDb();
    if (!db) return;
    await this.deleteScopeFromDb(db, scope, shouldDelete);
  }

  /**
   * Clears all persisted IndexedDB stores without emitting another cross-tab
   * invalidation broadcast.
   */
  async purgeAllFromStorage(shouldDelete?: () => boolean): Promise<void> {
    if (shouldDelete && !shouldDelete()) return;
    const db = await this.openDb();
    if (!db) return;
    await this.clearAllFromDb(db, shouldDelete);
  }

  getPersistedInvalidationSignature(scope: string | null): string {
    const map = readInvalidationMap(this.invalidationStorageKey);
    const globalGen = Math.max(
      map[GLOBAL_INVALIDATION_KEY] ?? 0,
      this.observedPersistedGens.get(GLOBAL_INVALIDATION_KEY) ?? 0,
    );
    const scopeGen = scope
      ? Math.max(map[scope] ?? 0, this.observedPersistedGens.get(scope) ?? 0)
      : 0;
    return `${globalGen}:${scopeGen}`;
  }

  async clearScope(scope: string): Promise<void> {
    if (!scope) return;
    this.scopeEpochs.set(scope, (this.scopeEpochs.get(scope) ?? 0) + 1);
    const generation = bumpPersistedGeneration(this.invalidationStorageKey, scope);
    if (generation > 0) {
      this.observedPersistedGens.set(scope, generation);
    }
    const eventId = randomUuid();
    this.recordSeenEventId(eventId);
    this.cancelPendingForScope(scope);
    this.broadcastInvalidation({ type: 'clear-scope', scope, generation, eventId });

    const db = await this.openDb();
    if (!db) return;
    await this.deleteScopeFromDb(db, scope);
  }

  async clearAll(): Promise<void> {
    this.globalEpoch += 1;
    const generation = bumpPersistedGeneration(
      this.invalidationStorageKey,
      GLOBAL_INVALIDATION_KEY,
    );
    if (generation > 0) {
      this.observedPersistedGens.set(GLOBAL_INVALIDATION_KEY, generation);
    }
    const eventId = randomUuid();
    this.recordSeenEventId(eventId);
    this.cancelPendingForScope();
    this.broadcastInvalidation({ type: 'clear-all', generation, eventId });

    const db = await this.openDb();
    if (!db) return;
    await this.clearAllFromDb(db);
  }

  dispose(): void {
    this.cancelPendingForScope();
    if (this.syncChannel) {
      try {
        this.syncChannel.close();
      } catch {
        // ignore close errors
      }
      this.syncChannel = null;
    }
    if (
      this.boundStorageHandler &&
      typeof window !== 'undefined' &&
      typeof window.removeEventListener === 'function'
    ) {
      window.removeEventListener('storage', this.boundStorageHandler);
      this.boundStorageHandler = null;
    }
    if (this.dbInstance) {
      try {
        this.dbInstance.close();
      } catch {
        // ignore close errors
      }
      this.dbInstance = null;
    }
    this.dbPromise = null;
  }
}
