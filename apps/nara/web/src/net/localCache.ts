import { SingleFlight } from '../asyncPrimitives';
import { openBroadcastChannel } from '../browserUtils';
import { HISTORY_WORK_ROLE } from '../historyView';
import { parseMessageTimestamp, unwrapMessages } from '../messageOrder';
import { hasOwn, isRecord, ownGet } from '../record';
import {
  CACHE_INVALIDATION_STORAGE_KEY as DEFAULT_INVALIDATION_STORAGE_KEY,
  GLOBAL_INVALIDATION_KEY,
  bumpInvalidationGeneration,
  readInvalidationGenerations,
  readInvalidationMap,
  type CacheInvalidationGenerations,
} from '../scopedStorage';
import { randomUuid } from './browserCrypto';
import type {
  AuthState,
  BuddyProfile,
  NaraProjectOrderSnapshot,
  RawMessage,
  RunnerMetaResponse,
  RunnerProjectAliasesSnapshot,
  ThreadMessagesResponse,
  ThreadsResponse,
} from '../types';

export const NARA_CACHE_DB_NAME = 'nara_local_cache_v1';
export const NARA_CACHE_DB_VERSION = 7;
export const DEFAULT_MAX_THREAD_MESSAGES = 40;
export const DEFAULT_MAX_MESSAGES_PER_THREAD = 120;
export const DEFAULT_MAX_HISTORY_PAGES_PER_THREAD = 200;
export const DEFAULT_MAX_AVATAR_BLOBS = 128;
export const DEFAULT_MAX_AVATAR_BYTES = 16 * 1024 * 1024;
export const MAX_SINGLE_AVATAR_BYTES = 2 * 1024 * 1024;
export const DEFAULT_WRITE_DEBOUNCE_MS = 500;
export const MAX_SAVED_DIR_MODELS = 200;

const DEFAULT_SYNC_CHANNEL_NAME = 'nara_local_cache_sync_v1';
const MAX_SEEN_EVENT_IDS = 64;
const MAX_HISTORY_CHAIN_HOPS = 100;
const AVATAR_ACCESS_TOUCH_INTERVAL_MS = 60_000;
const IMAGE_MIME_TYPE_RE = /^image\/[a-z0-9.+-]+$/i;

const STORE = {
  threadsSnapshot: 'threadsSnapshot',
  runnerMeta: 'runnerMeta',
  threadMessages: 'threadMessages',
  threadAccess: 'threadAccess',
  threadHistory: 'threadHistoryPages',
  userPrefs: 'userPrefs',
  avatarBlobs: 'avatarBlobs',
} as const;

const INDEX = {
  byScope: 'by_scope',
  byScopeAccess: 'by_scope_access',
  byScopeAccessSize: 'by_scope_access_size',
  byScopeDevice: 'by_scope_device',
  byScopeThread: 'by_scope_thread',
  byScopedMsg: 'by_scoped_msg',
  byThreadNewest: 'by_thread_newest',
} as const;

type IndexSpec = readonly [name: string, keyPath: string | string[], multiEntry?: boolean];
const STORE_SCHEMAS: ReadonlyArray<readonly [name: string, indexes?: readonly IndexSpec[]]> = [
  [STORE.threadsSnapshot],
  [STORE.runnerMeta],
  [STORE.threadMessages, [[INDEX.byScopeAccess, ['scope', 'lastAccessedAt']]]],
  [STORE.threadAccess, [[INDEX.byScopeAccess, ['scope', 'lastAccessedAt']]]],
  [
    STORE.threadHistory,
    [
      [INDEX.byScopeThread, 'scopeThread'],
      [INDEX.byScopedMsg, 'scopedMsgIds', true],
      [INDEX.byThreadNewest, ['scopeThread', 'newestTs']],
    ],
  ],
  [STORE.userPrefs],
  [
    STORE.avatarBlobs,
    [
      [INDEX.byScopeAccessSize, ['scope', 'lastAccessedAt', 'size']],
      [INDEX.byScopeDevice, ['scope', 'deviceId']],
    ],
  ],
];
const ALL_STORES = STORE_SCHEMAS.map(([name]) => name);
const THREAD_STORES = [STORE.threadMessages, STORE.threadAccess, STORE.threadHistory] as const;
const ACCESS_STORES = [STORE.threadMessages, STORE.threadAccess] as const;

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
  preserveMetaWorkdirs?: boolean;
  preserveMetaAgents?: boolean;
  preserveMetaProviders?: boolean;
  preserveMetaFavorites?: boolean;
  preserveMetaPluginEngines?: boolean;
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
export interface CachedThreadHistoryPageEntry {
  key: string;
  scope: string;
  threadKey: string;
  scopeThread: string;
  anchorId: string;
  messages: RawMessage[];
  scopedMsgIds: string[];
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
  kind: 'threads' | 'buddy' | 'bot-group';
  statusMode?: 'active' | 'archived';
  buddyId?: string;
  groupId?: string;
  threadId?: string;
  tabId?: string;
  workerId?: string;
}
export interface CachedExecutorComposerPrefs {
  lastModel?: CachedComposerModelPref;
  lastModelByDir?: Record<string, CachedComposerModelPref>;
  lastPermissionMode?: string;
  lastPermissionModeByDir?: Record<string, string>;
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
  lastModelForDir?: { workingDir: string; model: CachedComposerModelPref };
  lastPermissionMode?: string;
  lastPermissionModeForDir?: { workingDir: string; permissionMode: string };
  lastWorkingDir?: string;
}
export interface CachedAvatarBlobEntry {
  key: string;
  scope: string;
  deviceId: string;
  url: string;
  bytes: ArrayBuffer;
  mimeType: string;
  size: number;
  savedAt: number;
  lastAccessedAt: number;
}
export interface NaraLocalCacheOptions {
  dbName?: string;
  maxThreadMessages?: number;
  maxMessagesPerThread?: number;
  maxHistoryPagesPerThread?: number;
  maxAvatarBlobs?: number;
  maxAvatarBytes?: number;
  maxSingleAvatarBytes?: number;
  writeDebounceMs?: number;
  nowFn?: () => number;
  indexedDBFactory?: IDBFactory | null;
  syncChannelName?: string;
  invalidationStorageKey?: string;
}
export interface CacheInvalidationSnapshot {
  globalEpoch: number;
  scopeEpochs: Map<string, number>;
  persistedMap: Record<string, number>;
}

interface ThreadAccessEntry { key: string; scope: string; threadKey: string; lastAccessedAt: number }
interface EpochToken extends CacheInvalidationGenerations { globalEpoch: number; scopeEpoch: number }
interface PendingWriteBase { scope: string; token: EpochToken; onCommitted?: (committed: boolean) => void }
interface PendingThreadWrite extends PendingWriteBase {
  threadKey: string;
  data: ThreadMessagesResponse;
  savedAt: number;
  lastAccessedAt: number;
}
interface PendingSnapshotWrite extends PendingWriteBase {
  status: ThreadsSnapshotStatus;
  data: ThreadsResponse;
  savedAt: number;
}
interface PendingAccessTouch extends ThreadAccessEntry { token: EpochToken }
type HistoryPageResult = { messages: RawMessage[]; hasMoreOlder: boolean };
type CacheSyncMessage =
  | { type: 'clear-scope'; scope: string; generation: number; eventId: string }
  | { type: 'clear-all'; generation: number; eventId: string };
type PreserveMetaFlag = Extract<keyof RunnerMetaCachePatch, `preserveMeta${string}`>;

const RUNNER_META_PRESERVE_GROUPS: ReadonlyArray<
  readonly [PreserveMetaFlag, ReadonlyArray<keyof RunnerMetaResponse>, (keyof RunnerMetaResponse)?]
> = [
  ['preserveMetaWorkdirs', ['workdirs']],
  ['preserveMetaAgents', ['agents']],
  [
    'preserveMetaProviders',
    ['providers', 'providerOrder', 'modelVisibilityOverrides', 'agentFastModeCaps', 'agentCapabilities'],
  ],
  ['preserveMetaFavorites', ['favorites', 'favoritesLoaded', 'favoritesSourceDeviceId'], 'favorites'],
  ['preserveMetaPluginEngines', ['pluginEngines']],
  ['preserveMetaRemoteCatalogs', ['remoteCatalogs']],
];

const safely = (fn: () => void): void => {
  try { fn(); } catch {}
};
const trimNonEmpty = (value: string | null | undefined): string | null =>
  typeof value === 'string' && value.trim() ? value.trim() : null;
const scopedKey = (...parts: string[]): string => parts.join('::');
const stripRunningActivityAt = (
  thread: ThreadsResponse['threads'][number],
): ThreadsResponse['threads'][number] => {
  if (thread.runningActivityAt === undefined) return thread;
  const { runningActivityAt: _runningActivityAt, ...persisted } = thread;
  return persisted;
};
const sanitizeThreadsResponse = (data: ThreadsResponse): ThreadsResponse => ({
  ...data,
  threads: data.threads.map(stripRunningActivityAt),
  errors: [],
  unhealthyRunners: [],
});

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
    const collapsed = isUnc ? `//${slashes.replace(/^\/+/, '').replace(/\/+/g, '/')}` : slashes.replace(/\/+/g, '/');
    const stripped = collapsed.length > 2 && !/^[A-Za-z]:\/$/.test(collapsed) ? collapsed.replace(/\/+$/, '') : collapsed;
    return stripped.toLowerCase();
  }
  const collapsed = value.replace(/\/+/g, '/');
  return collapsed.length > 1 ? collapsed.replace(/\/+$/, '') : collapsed;
}

const cloneModelPref = (pref: CachedComposerModelPref): CachedComposerModelPref => ({
  itemId: pref.itemId,
  harness: pref.harness,
  effort: pref.effort,
  speed: pref.speed,
});
const normalizeModelPref = (value: CachedComposerModelPref): CachedComposerModelPref | null =>
  isRecord(value) ? cloneModelPref(value) : null;

function setOwnDataProperty<T>(target: Record<string, T>, key: string, value: T): void {
  Object.defineProperty(target, key, { value, enumerable: true, writable: true, configurable: true });
}

function cloneDirMap<T>(
  map: Record<string, T> | undefined,
  normalize: (value: T) => T | null,
): Record<string, T> | undefined {
  if (!isRecord(map)) return undefined;
  const out: Record<string, T> = {};
  let hasEntry = false;
  for (const [key, raw] of Object.entries(map)) {
    const normalized = normalize(raw);
    if (normalized !== null) {
      setOwnDataProperty(out, key, normalized);
      hasEntry = true;
    }
  }
  return hasEntry ? out : undefined;
}

function upsertDirMap<T>(prev: Record<string, T> | undefined, workingDir: string, value: T): Record<string, T> {
  const dirKey = normalizeWorkingDirPrefKey(workingDir);
  const next: Record<string, T> = {};
  for (const [key, entry] of Object.entries(prev ?? {})) {
    if (key !== dirKey) setOwnDataProperty(next, key, entry);
  }
  setOwnDataProperty(next, dirKey, value);
  const keys = Object.keys(next);
  for (let i = 0; i < keys.length - MAX_SAVED_DIR_MODELS; i += 1) delete next[keys[i]!];
  return next;
}

function lookupDirMap<T>(
  map: Record<string, T> | undefined,
  workingDir: string | null | undefined,
  normalize: (value: T) => T | null,
): T | null {
  if (!isRecord(map)) return null;
  const dirKey = normalizeWorkingDirPrefKey(workingDir);
  if (hasOwn.call(map, dirKey)) return normalize(map[dirKey]!);
  const rawTrimmed = trimNonEmpty(workingDir);
  return rawTrimmed && rawTrimmed !== dirKey && hasOwn.call(map, rawTrimmed) ? normalize(map[rawTrimmed]!) : null;
}

export function cloneExecutorComposerPrefs(prefs: CachedExecutorComposerPrefs): CachedExecutorComposerPrefs {
  const lastModelByDir = cloneDirMap(prefs.lastModelByDir, normalizeModelPref);
  const lastPermissionMode = trimNonEmpty(prefs.lastPermissionMode);
  const lastPermissionModeByDir = cloneDirMap(prefs.lastPermissionModeByDir, trimNonEmpty);
  return {
    updatedAt: prefs.updatedAt,
    ...(prefs.lastModel ? { lastModel: cloneModelPref(prefs.lastModel) } : {}),
    ...(lastModelByDir ? { lastModelByDir } : {}),
    ...(lastPermissionMode ? { lastPermissionMode } : {}),
    ...(lastPermissionModeByDir ? { lastPermissionModeByDir } : {}),
    ...(prefs.lastWorkingDir !== undefined ? { lastWorkingDir: prefs.lastWorkingDir } : {}),
  };
}

export function mergeExecutorComposerPrefs(
  prev: CachedExecutorComposerPrefs | undefined,
  patch: ExecutorComposerPrefsPatch,
  now: number,
): CachedExecutorComposerPrefs {
  const next: CachedExecutorComposerPrefs = prev ? cloneExecutorComposerPrefs(prev) : { updatedAt: now };
  next.updatedAt = now;
  if (patch.lastModel !== undefined) next.lastModel = cloneModelPref(patch.lastModel);
  if (patch.lastModelForDir !== undefined) {
    next.lastModelByDir = upsertDirMap(
      next.lastModelByDir,
      patch.lastModelForDir.workingDir,
      cloneModelPref(patch.lastModelForDir.model),
    );
  }
  const permissionMode = trimNonEmpty(patch.lastPermissionMode);
  if (permissionMode) next.lastPermissionMode = permissionMode;
  const dirPermissionMode = trimNonEmpty(patch.lastPermissionModeForDir?.permissionMode);
  if (patch.lastPermissionModeForDir !== undefined && dirPermissionMode) {
    next.lastPermissionModeByDir = upsertDirMap(
      next.lastPermissionModeByDir,
      patch.lastPermissionModeForDir.workingDir,
      dirPermissionMode,
    );
  }
  if (patch.lastWorkingDir !== undefined) next.lastWorkingDir = patch.lastWorkingDir.trim();
  return next;
}

export const getSavedPermissionModeForDir = (
  prefs: CachedExecutorComposerPrefs | null | undefined,
  workingDir: string | null | undefined,
): string | null => lookupDirMap(prefs?.lastPermissionModeByDir, workingDir, trimNonEmpty);

export const getSavedModelForDir = (
  prefs: CachedExecutorComposerPrefs | null | undefined,
  workingDir: string | null | undefined,
): CachedComposerModelPref | null => lookupDirMap(prefs?.lastModelByDir, workingDir, normalizeModelPref);

export function makeCacheScope(region: string | null | undefined, userId: string | null | undefined): string | null {
  const r = trimNonEmpty(region);
  const u = trimNonEmpty(userId);
  return r && u ? `${r}:${u}` : null;
}

export const resolveAuthCacheScope = (
  auth: Pick<AuthState, 'authenticated' | 'region' | 'user'> | null | undefined,
): string | null => (auth?.authenticated ? makeCacheScope(auth.region, auth.user?.id) : null);

function sanitizeHistoryWorkSummaryForOfflineCache(summary: unknown): unknown {
  if (!isRecord(summary)) return summary;
  const nextPreview = isRecord(summary.preview)
    ? sanitizeHistoryWorkSummaryForOfflineCache(summary.preview)
    : summary.preview;
  const hasStreaming = summary.isStreaming === true;
  const hasRunning = 'hasRunningTools' in summary;
  const previewChanged = nextPreview !== summary.preview;
  if (!hasStreaming && !hasRunning && !previewChanged) return summary;
  const next: Record<string, unknown> = { ...summary };
  if (hasStreaming) next.isStreaming = false;
  if (hasRunning) delete next.hasRunningTools;
  if (previewChanged) next.preview = nextPreview;
  return next;
}

function sanitizeMessageForOfflineCache(msg: RawMessage): RawMessage {
  if (msg.role !== HISTORY_WORK_ROLE || !isRecord(msg.content) || msg.content.kind !== 'history_work') {
    return msg;
  }
  const nextSummary = sanitizeHistoryWorkSummaryForOfflineCache(msg.content.summary);
  if (nextSummary === msg.content.summary) return msg;
  return {
    ...msg,
    content: {
      ...msg.content,
      summary: nextSummary,
    },
  };
}

function sanitizeMessagesForOfflineCache(messages: readonly RawMessage[]): RawMessage[] {
  let changed = false;
  const next = messages.map((msg) => {
    const sanitized = sanitizeMessageForOfflineCache(msg);
    if (sanitized !== msg) changed = true;
    return sanitized;
  });
  return changed ? next : (messages as RawMessage[]);
}

function sanitizeThreadMessagesForOfflineCache(
  data: ThreadMessagesResponse,
  maxMessages: number,
): ThreadMessagesResponse {
  const bounded = boundThreadMessagesResponse(data, maxMessages);
  const rawMessages = unwrapMessages(bounded.messages);
  const messages = sanitizeMessagesForOfflineCache(rawMessages);
  return messages === rawMessages ? bounded : { ...bounded, messages };
}

export function boundThreadMessagesResponse(
  data: ThreadMessagesResponse,
  maxMessages = DEFAULT_MAX_MESSAGES_PER_THREAD,
): ThreadMessagesResponse {
  const limit = Math.max(1, maxMessages);
  const unwrapped = unwrapMessages(data.messages);
  const truncated = unwrapped.length > limit;
  const messages = truncated ? unwrapped.slice(unwrapped.length - limit) : unwrapped;
  const hasMoreOlder = data.hasMoreOlder === true || truncated ? true : data.hasMoreOlder;
  return {
    ...data,
    messages,
    ...(hasMoreOlder !== undefined ? { hasMoreOlder } : {}),
    pendingInteractions: [],
    inTurn: false,
  };
}

function mergeRunnerMeta(prev: RunnerMetaResponse | undefined, patch: RunnerMetaCachePatch): RunnerMetaResponse | undefined {
  if (patch.meta === undefined) return prev;
  const { projectAliases: _, ...next } = patch.meta;
  if (!prev) return next;
  const target = next as unknown as Record<string, unknown>;
  for (const [flag, fields, requiredKey] of RUNNER_META_PRESERVE_GROUPS) {
    if (!patch[flag] || (requiredKey && prev[requiredKey] === undefined)) continue;
    for (const field of fields) {
      if (prev[field] !== undefined || field === 'favoritesLoaded') target[field] = prev[field];
    }
  }
  return next;
}

function prependUniqueMessages(
  older: readonly RawMessage[],
  acc: RawMessage[],
  seenIds: Set<string>,
  seenClientIds: Set<string>,
): RawMessage[] {
  const prefix: RawMessage[] = [];
  for (const msg of older) {
    if ((msg.id && seenIds.has(msg.id)) || (msg.clientId && seenClientIds.has(msg.clientId))) continue;
    if (msg.id) seenIds.add(msg.id);
    if (msg.clientId) seenClientIds.add(msg.clientId);
    prefix.push(msg);
  }
  return prefix.length > 0 ? [...prefix, ...acc] : acc;
}

function buildHistoryPageEntry(
  scope: string,
  threadKey: string,
  anchorId: string,
  page: { messages: readonly RawMessage[]; reachedStart: boolean; clearedAt: number | null },
  savedAt: number,
): CachedThreadHistoryPageEntry {
  const scopeThread = scopedKey(scope, threadKey);
  const messages = sanitizeMessagesForOfflineCache(unwrapMessages(page.messages));
  let newestTs = -Number.MAX_SAFE_INTEGER;
  const scopedMsgIds = new Set<string>();
  for (const msg of messages) {
    const ts = parseMessageTimestamp(msg.createdAt);
    if (ts !== null && ts > newestTs) newestTs = ts;
    const id = trimNonEmpty(msg.id);
    if (id) scopedMsgIds.add(scopedKey(scopeThread, id));
  }
  return {
    key: scopedKey(scope, threadKey, anchorId),
    scope,
    threadKey,
    scopeThread,
    anchorId,
    messages,
    scopedMsgIds: [...scopedMsgIds],
    newestTs,
    reachedStart: page.reachedStart,
    clearedAt: page.clearedAt,
    savedAt,
  };
}

function resolveDefaultIdbFactory(): IDBFactory | null {
  try {
    const factory = (globalThis as { indexedDB?: IDBFactory }).indexedDB;
    return factory && typeof factory.open === 'function' ? factory : null;
  } catch {
    return null;
  }
}

function onRequest<T>(req: IDBRequest<T>, onOk: (result: T) => void, onErr?: () => void): void {
  req.onsuccess = () => onOk(req.result);
  if (onErr) req.onerror = onErr;
}

function waitForTransaction(tx: IDBTransaction): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error ?? new Error('IndexedDB transaction failed'));
    tx.onabort = () => reject(tx.error ?? new Error('IndexedDB transaction aborted'));
  });
}

function prefixRange(prefix: string): IDBKeyRange | undefined {
  return typeof IDBKeyRange !== 'undefined' && typeof IDBKeyRange.bound === 'function'
    ? IDBKeyRange.bound([prefix, -Infinity], [prefix, Infinity])
    : undefined;
}

function prefixRange3(prefix: string): IDBKeyRange | undefined {
  return typeof IDBKeyRange !== 'undefined' && typeof IDBKeyRange.bound === 'function'
    ? IDBKeyRange.bound([prefix, -Infinity, -Infinity], [prefix, Infinity, Infinity])
    : undefined;
}

function toStandaloneArrayBuffer(input: unknown): ArrayBuffer | null {
  if (input instanceof ArrayBuffer) {
    return input.byteLength > 0 ? input.slice(0) : null;
  }
  if (ArrayBuffer.isView(input)) {
    if (input.byteLength <= 0) return null;
    const copy = new Uint8Array(input.byteLength);
    copy.set(new Uint8Array(input.buffer, input.byteOffset, input.byteLength));
    return copy.buffer;
  }
  return null;
}

function normalizeAvatarMimeType(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const base = value.split(';')[0]?.trim().toLowerCase() ?? '';
  return IMAGE_MIME_TYPE_RE.test(base) ? base : null;
}

function normalizeStoredAvatarEntry(
  raw: CachedAvatarBlobEntry | undefined,
  scope: string,
): CachedAvatarBlobEntry | null {
  if (!raw || raw.scope !== scope) return null;
  const deviceId = trimNonEmpty(raw.deviceId);
  const url = trimNonEmpty(raw.url);
  const mimeType = normalizeAvatarMimeType(raw.mimeType);
  const bytes = toStandaloneArrayBuffer(raw.bytes);
  if (!deviceId || !url || !mimeType || !bytes) return null;
  return {
    key: raw.key,
    scope: raw.scope,
    deviceId,
    url,
    bytes,
    mimeType,
    size: bytes.byteLength,
    savedAt: typeof raw.savedAt === 'number' && Number.isFinite(raw.savedAt) ? raw.savedAt : 0,
    lastAccessedAt:
      typeof raw.lastAccessedAt === 'number' && Number.isFinite(raw.lastAccessedAt)
        ? raw.lastAccessedAt
        : 0,
  };
}

function deleteByIndex(store: IDBObjectStore, indexName: string, key: IDBValidKey, guard?: () => boolean): void {
  onRequest(store.index(indexName).getAllKeys(key), (keys) => {
    if (guard && !guard()) return;
    for (const primaryKey of keys) store.delete(primaryKey);
  });
}

function walkPrefixKeyCursor(
  index: IDBIndex,
  prefix: string,
  visit: (primaryKey: IDBValidKey, next: () => void) => void,
  onDone?: () => void,
): void {
  const range = prefixRange(prefix);
  onRequest(index.openKeyCursor(range, 'next'), (cursor) => {
    if (!cursor) return onDone?.();
    const tuple = cursor.key;
    if (!Array.isArray(tuple) || tuple[0] !== prefix) {
      if (!range) cursor.continue();
      else onDone?.();
      return;
    }
    visit(cursor.primaryKey, () => cursor.continue());
  });
}

function syncAccessRow(
  msgStore: IDBObjectStore,
  accessStore: IDBObjectStore,
  row: ThreadAccessEntry,
  guard?: () => boolean,
  onResult?: (exists: boolean) => void,
): void {
  onRequest(msgStore.getKey(row.key), (found) => {
    if (guard && !guard()) return;
    const exists = found !== undefined;
    if (exists) {
      const { key, scope, threadKey, lastAccessedAt } = row;
      accessStore.put({ key, scope, threadKey, lastAccessedAt } satisfies ThreadAccessEntry);
    } else {
      accessStore.delete(row.key);
    }
    onResult?.(exists);
  });
}

function upgradeSchema(db: IDBDatabase, tx: IDBTransaction | null): void {
  for (const [storeName, extraIndexes = []] of STORE_SCHEMAS) {
    const store = db.objectStoreNames.contains(storeName)
      ? (tx?.objectStore(storeName) ?? null)
      : db.createObjectStore(storeName, { keyPath: 'key' });
    if (!store) continue;
    for (const [name, keyPath, multiEntry] of [[INDEX.byScope, 'scope'] as const, ...extraIndexes]) {
      if (!store.indexNames.contains(name)) {
        store.createIndex(name, keyPath, { unique: false, ...(multiEntry ? { multiEntry: true } : {}) });
      }
    }
  }
}

class KeyedDebouncedWriter<T extends PendingWriteBase> {
  private readonly entries = new Map<string, { item: T; timer: ReturnType<typeof setTimeout> }>();

  constructor(
    private readonly isCurrent: (scope: string, token: EpochToken) => boolean,
    private readonly commit: (item: T) => Promise<boolean>,
  ) {}

  peek(key: string): T | null {
    const slot = this.entries.get(key);
    if (!slot) return null;
    if (this.isCurrent(slot.item.scope, slot.item.token)) return slot.item;
    this.cancel(key);
    return null;
  }

  schedule(key: string, item: T, delayMs: number): void {
    this.cancel(key);
    const slot = {
      item,
      timer: setTimeout(() => {
        if (this.entries.get(key) !== slot) return;
        this.entries.delete(key);
        void this.dispatch(item);
      }, Math.max(0, delayMs)),
    };
    this.entries.set(key, slot);
  }

  cancel(key: string): void {
    const slot = this.entries.get(key);
    if (!slot) return;
    clearTimeout(slot.timer);
    this.entries.delete(key);
    slot.item.onCommitted?.(false);
  }

  cancelScope(scope?: string): void {
    for (const [key, slot] of [...this.entries]) {
      if (!scope || slot.item.scope === scope) this.cancel(key);
    }
  }

  flush(scope?: string): Promise<void>[] {
    const tasks: Promise<void>[] = [];
    for (const [key, slot] of [...this.entries]) {
      if (scope && slot.item.scope !== scope) continue;
      clearTimeout(slot.timer);
      this.entries.delete(key);
      tasks.push(this.dispatch(slot.item));
    }
    return tasks;
  }

  private dispatch(item: T): Promise<void> {
    if (!this.isCurrent(item.scope, item.token)) {
      item.onCommitted?.(false);
      return Promise.resolve();
    }
    return this.commit(item).then((ok) => item.onCommitted?.(ok));
  }
}

export class NaraLocalCache {
  private readonly dbName: string;
  private readonly maxThreadMessages: number;
  private readonly maxMessagesPerThread: number;
  private readonly maxHistoryPagesPerThread: number;
  private readonly maxAvatarBlobs: number;
  private readonly maxAvatarBytes: number;
  private readonly maxSingleAvatarBytes: number;
  private readonly writeDebounceMs: number;
  private readonly nowFn: () => number;
  private readonly explicitFactory: IDBFactory | null | undefined;
  private readonly syncChannelName: string;
  private readonly invalidationStorageKey: string;

  private readonly openFlight = new SingleFlight<'db', IDBDatabase | null>();
  private openGeneration = 0;
  private dbInstance: IDBDatabase | null = null;
  private disabled = false;

  private globalEpoch = 0;
  private readonly scopeEpochs = new Map<string, number>();
  private readonly observedPersistedGens = new Map<string, number>();
  private readonly seenInvalidationEventIds = new Set<string>();
  private readonly invalidationListeners = new Set<(scope: string | null) => void>();
  private readonly threadWriter: KeyedDebouncedWriter<PendingThreadWrite>;
  private readonly snapshotWriter: KeyedDebouncedWriter<PendingSnapshotWrite>;
  private readonly pendingAccessTouches = new Map<string, PendingAccessTouch>();
  private accessTouchTimer: ReturnType<typeof setTimeout> | null = null;
  private syncChannel: BroadcastChannel | null = null;
  private boundStorageHandler: ((ev: StorageEvent) => void) | null = null;

  constructor(opts: NaraLocalCacheOptions = {}) {
    this.dbName = opts.dbName ?? NARA_CACHE_DB_NAME;
    this.maxThreadMessages = Math.max(1, opts.maxThreadMessages ?? DEFAULT_MAX_THREAD_MESSAGES);
    this.maxMessagesPerThread = Math.max(1, opts.maxMessagesPerThread ?? DEFAULT_MAX_MESSAGES_PER_THREAD);
    this.maxHistoryPagesPerThread = Math.max(1, opts.maxHistoryPagesPerThread ?? DEFAULT_MAX_HISTORY_PAGES_PER_THREAD);
    this.maxAvatarBlobs = Math.max(1, opts.maxAvatarBlobs ?? DEFAULT_MAX_AVATAR_BLOBS);
    this.maxAvatarBytes = Math.max(1, opts.maxAvatarBytes ?? DEFAULT_MAX_AVATAR_BYTES);
    this.maxSingleAvatarBytes = Math.max(1, opts.maxSingleAvatarBytes ?? MAX_SINGLE_AVATAR_BYTES);
    this.writeDebounceMs = Math.max(0, opts.writeDebounceMs ?? DEFAULT_WRITE_DEBOUNCE_MS);
    this.nowFn = opts.nowFn ?? (() => Date.now());
    this.explicitFactory = opts.indexedDBFactory;
    this.syncChannelName = opts.syncChannelName ?? DEFAULT_SYNC_CHANNEL_NAME;
    this.invalidationStorageKey = opts.invalidationStorageKey ?? DEFAULT_INVALIDATION_STORAGE_KEY;

    const isCurrent = (scope: string, token: EpochToken) => this.isEpochCurrent(scope, token);
    this.threadWriter = new KeyedDebouncedWriter(isCurrent, (item) =>
      this.writeThreadMessages(item.scope, item.threadKey, item.data, item.token, true),
    );
    this.snapshotWriter = new KeyedDebouncedWriter(isCurrent, (item) =>
      this.putThreadsSnapshot(item.scope, item.status, item.data, item.token),
    );

    for (const [k, v] of Object.entries(readInvalidationMap(this.invalidationStorageKey))) {
      this.observedPersistedGens.set(k, v);
    }
    this.attachCrossTabListeners();
  }

  onScopeInvalidated(listener: (scope: string | null) => void): () => void {
    this.invalidationListeners.add(listener);
    return () => void this.invalidationListeners.delete(listener);
  }

  snapshotInvalidationState(): CacheInvalidationSnapshot {
    return {
      globalEpoch: this.globalEpoch,
      scopeEpochs: new Map(this.scopeEpochs),
      persistedMap: readInvalidationMap(this.invalidationStorageKey),
    };
  }

  wasScopeInvalidatedSince(scope: string, snapshot: CacheInvalidationSnapshot): boolean {
    return !this.isEpochCurrent(scope, {
      globalEpoch: snapshot.globalEpoch,
      scopeEpoch: snapshot.scopeEpochs.get(scope) ?? 0,
      globalGen: ownGet(snapshot.persistedMap, GLOBAL_INVALIDATION_KEY) ?? 0,
      scopeGen: ownGet(snapshot.persistedMap, scope) ?? 0,
    });
  }

  getPersistedInvalidationSignature(scope: string | null): string {
    const gens = readInvalidationGenerations(scope, undefined, this.invalidationStorageKey);
    const globalGen = Math.max(gens.globalGen, this.observedPersistedGens.get(GLOBAL_INVALIDATION_KEY) ?? 0);
    const scopeGen = scope ? Math.max(gens.scopeGen, this.observedPersistedGens.get(scope) ?? 0) : 0;
    return `${globalGen}:${scopeGen}`;
  }

  touchThreadAccess(scope: string, threadKey: string): Promise<boolean> {
    if (!scope || !threadKey) return Promise.resolve(false);
    const key = scopedKey(scope, threadKey);
    const pending = this.threadWriter.peek(key);
    if (pending) {
      pending.lastAccessedAt = this.nowFn();
      return Promise.resolve(true);
    }
    const guard = this.epochGuard(scope);
    this.pendingAccessTouches.delete(key);
    return this.runWrite(ACCESS_STORES, guard, (tx) => {
      let exists = false;
      syncAccessRow(
        tx.objectStore(STORE.threadMessages),
        tx.objectStore(STORE.threadAccess),
        { key, scope, threadKey, lastAccessedAt: this.nowFn() },
        guard,
        (found) => { exists = found; },
      );
      return () => exists;
    });
  }

  getThreadsSnapshot(scope: string, status: ThreadsSnapshotStatus = 'active'): Promise<CachedThreadsSnapshotEntry | null> {
    if (!scope) return Promise.resolve(null);
    const key = scopedKey(scope, status);
    const pending = this.snapshotWriter.peek(key);
    if (pending) return Promise.resolve({ key, scope, status, data: pending.data, savedAt: pending.savedAt });
    return this.readOne(STORE.threadsSnapshot, scope, key);
  }

  putThreadsSnapshot(
    scope: string,
    status: ThreadsSnapshotStatus,
    data: ThreadsResponse,
    existingToken?: EpochToken,
  ): Promise<boolean> {
    if (!scope) return Promise.resolve(false);
    const key = scopedKey(scope, status);
    this.snapshotWriter.cancel(key);
    return this.runWrite(STORE.threadsSnapshot, this.epochGuard(scope, existingToken), (tx) => {
      tx.objectStore(STORE.threadsSnapshot).put({
        key,
        scope,
        status,
        data: sanitizeThreadsResponse(data),
        savedAt: this.nowFn(),
      } satisfies CachedThreadsSnapshotEntry);
    });
  }

  scheduleThreadsSnapshotWrite(
    scope: string,
    status: ThreadsSnapshotStatus,
    data: ThreadsResponse,
    delayMs = this.writeDebounceMs,
    onCommitted?: (committed: boolean) => void,
  ): void {
    if (!scope) return;
    this.snapshotWriter.schedule(
      scopedKey(scope, status),
      { scope, status, data: sanitizeThreadsResponse(data), savedAt: this.nowFn(), token: this.captureEpoch(scope), onCommitted },
      delayMs,
    );
  }

  getRunnerMeta(scope: string, deviceId: string): Promise<CachedRunnerMetaEntry | null> {
    return scope && deviceId ? this.readOne(STORE.runnerMeta, scope, scopedKey(scope, deviceId)) : Promise.resolve(null);
  }

  getAllRunnerMeta(scope: string): Promise<CachedRunnerMetaEntry[]> {
    return this.readAll(STORE.runnerMeta, scope);
  }

  deleteRunnerMeta(scope: string, deviceId: string): Promise<boolean> {
    if (!scope || !deviceId) return Promise.resolve(false);
    return this.runWrite(STORE.runnerMeta, this.epochGuard(scope), (tx) => {
      tx.objectStore(STORE.runnerMeta).delete(scopedKey(scope, deviceId));
    });
  }

  putRunnerMeta(scope: string, deviceId: string, patch: RunnerMetaCachePatch): Promise<boolean> {
    if (!scope || !deviceId) return Promise.resolve(false);
    const key = scopedKey(scope, deviceId);
    return this.updateScopedRecord<CachedRunnerMetaEntry>(STORE.runnerMeta, scope, key, (existing) => {
      const meta = mergeRunnerMeta(existing?.meta, patch);
      return {
        ...existing,
        key,
        scope,
        deviceId,
        ...(meta !== undefined ? { meta } : {}),
        ...(patch.projectAliases !== undefined ? { projectAliases: patch.projectAliases } : {}),
        ...(patch.projectOrder !== undefined ? { projectOrder: patch.projectOrder } : {}),
        ...(patch.recentWorkdirs !== undefined ? { recentWorkdirs: patch.recentWorkdirs } : {}),
        ...(patch.buddies !== undefined ? { buddies: patch.buddies } : {}),
        savedAt: this.nowFn(),
      };
    });
  }

  async getThreadMessages(
    scope: string,
    threadKey: string,
    opts: { touchAccess?: boolean } = {},
  ): Promise<CachedThreadMessagesEntry | null> {
    if (!scope || !threadKey) return null;
    const touchAccess = opts.touchAccess !== false;
    const key = scopedKey(scope, threadKey);
    const pending = this.threadWriter.peek(key);
    if (pending) {
      if (touchAccess) pending.lastAccessedAt = this.nowFn();
      return { key, scope, threadKey, data: pending.data, savedAt: pending.savedAt, lastAccessedAt: pending.lastAccessedAt };
    }
    const token = this.captureEpoch(scope);
    const entry = await this.readOne<CachedThreadMessagesEntry>(STORE.threadMessages, scope, key, token);
    if (!entry || !isRecord(entry.data)) return null;
    let data: ThreadMessagesResponse;
    try {
      data = sanitizeThreadMessagesForOfflineCache(entry.data, this.maxMessagesPerThread);
    } catch {
      return null;
    }
    const lastAccessedAt = touchAccess ? Math.max(this.nowFn(), entry.lastAccessedAt) : entry.lastAccessedAt;
    if (lastAccessedAt > entry.lastAccessedAt && this.isEpochCurrent(scope, token)) {
      this.scheduleAccessTouch({ key, scope, threadKey, lastAccessedAt, token });
    }
    return { ...entry, data, lastAccessedAt };
  }

  putThreadMessages(scope: string, threadKey: string, data: ThreadMessagesResponse): Promise<boolean> {
    return this.writeThreadMessages(scope, threadKey, data, undefined, false);
  }

  scheduleThreadMessagesWrite(
    scope: string,
    threadKey: string,
    data: ThreadMessagesResponse,
    delayMs = this.writeDebounceMs,
    onCommitted?: (committed: boolean) => void,
  ): void {
    if (!scope || !threadKey) return;
    const now = this.nowFn();
    this.threadWriter.schedule(
      scopedKey(scope, threadKey),
      {
        scope,
        threadKey,
        data: sanitizeThreadMessagesForOfflineCache(data, this.maxMessagesPerThread),
        savedAt: now,
        lastAccessedAt: now,
        token: this.captureEpoch(scope),
        onCommitted,
      },
      delayMs,
    );
  }

  async getOlderThreadHistoryPage(
    scope: string,
    threadKey: string,
    beforeId: string,
    clearedAt: number | null,
    targetCount = 80,
  ): Promise<HistoryPageResult | null> {
    if (!scope || !threadKey || !beforeId) return null;
    const token = this.captureEpoch(scope);
    const scopeThread = scopedKey(scope, threadKey);
    const safeTarget = Math.max(1, targetCount);
    const maxHops = Math.min(MAX_HISTORY_CHAIN_HOPS, Math.max(16, safeTarget));
    const result = await this.readTx<HistoryPageResult | null>(STORE.threadHistory, scope, null, (store, done) => {
      const seenAnchors = new Set([beforeId]);
      const seenIds = new Set([beforeId]);
      const seenClientIds = new Set<string>();
      let collected: RawMessage[] = [];
      let matchedAny = false;
      let hops = 0;

      const finish = (hitStart: boolean) =>
        done(
          collected.length > safeTarget
            ? { messages: collected.slice(collected.length - safeTarget), hasMoreOlder: true }
            : { messages: collected, hasMoreOlder: !hitStart },
        );

      const consume = (chunk: readonly RawMessage[], hitStart: boolean, anchorFromCollected: boolean) => {
        matchedAny = true;
        collected = prependUniqueMessages(chunk, collected, seenIds, seenClientIds);
        hops += 1;
        const nextAnchor = trimNonEmpty((anchorFromCollected ? collected : chunk)[0]?.id);
        if (hitStart || collected.length >= safeTarget || hops >= maxHops || !nextAnchor || seenAnchors.has(nextAnchor)) {
          return finish(hitStart);
        }
        seenAnchors.add(nextAnchor);
        step(nextAnchor, false);
      };

      const lookupContaining = () => {
        const req = store.index(INDEX.byScopedMsg).get(scopedKey(scopeThread, beforeId)) as IDBRequest<
          CachedThreadHistoryPageEntry | undefined
        >;
        onRequest(req, (entry) => {
          if (!entry || entry.scope !== scope || entry.scopeThread !== scopeThread || entry.clearedAt !== clearedAt) {
            return done(null);
          }
          const msgs = sanitizeMessagesForOfflineCache(unwrapMessages(entry.messages));
          const idx = msgs.findIndex((msg) => msg.id === beforeId);
          if (idx < 0) return done(null);
          if (idx === 0) return done(entry.reachedStart ? { messages: [], hasMoreOlder: false } : null);
          consume(msgs.slice(0, idx), entry.reachedStart, true);
        }, () => done(null));
      };

      const step = (anchor: string, allowFallback: boolean) => {
        const req = store.get(scopedKey(scope, threadKey, anchor)) as IDBRequest<CachedThreadHistoryPageEntry | undefined>;
        onRequest(req, (entry) => {
          if (!entry || entry.scope !== scope || entry.clearedAt !== clearedAt) {
            if (matchedAny) finish(false);
            else if (allowFallback) lookupContaining();
            else done(null);
            return;
          }
          consume(sanitizeMessagesForOfflineCache(unwrapMessages(entry.messages)), entry.reachedStart, false);
        }, () => (matchedAny ? finish(false) : done(null)));
      };

      step(beforeId, true);
    }, token);
    if (result && this.isEpochCurrent(scope, token)) {
      this.scheduleAccessTouch({ key: scopeThread, scope, threadKey, lastAccessedAt: this.nowFn(), token });
    }
    return result;
  }

  putOlderThreadHistoryPage(
    scope: string,
    threadKey: string,
    page: { anchorId: string; messages: readonly RawMessage[]; reachedStart: boolean; clearedAt: number | null },
  ): Promise<boolean> {
    const anchorId = page.anchorId.trim();
    if (!scope || !threadKey || !anchorId || (page.messages.length === 0 && !page.reachedStart)) {
      return Promise.resolve(false);
    }
    const scopeThread = scopedKey(scope, threadKey);
    return this.runWrite(STORE.threadHistory, this.epochGuard(scope), (tx) => {
      const store = tx.objectStore(STORE.threadHistory);
      store.put(buildHistoryPageEntry(scope, threadKey, anchorId, page, this.nowFn()));
      onRequest(store.index(INDEX.byScopeThread).count(scopeThread), (total) => {
        const excess = total - this.maxHistoryPagesPerThread;
        if (excess <= 0) return;
        let deleted = 0;
        walkPrefixKeyCursor(store.index(INDEX.byThreadNewest), scopeThread, (primaryKey, next) => {
          store.delete(primaryKey);
          deleted += 1;
          if (deleted < excess) next();
        });
      });
    });
  }

  async clearThreadHistoryPages(scope: string, threadKey: string): Promise<void> {
    if (!scope || !threadKey) return;
    await this.runWrite(STORE.threadHistory, this.epochGuard(scope), (tx) => {
      deleteByIndex(tx.objectStore(STORE.threadHistory), INDEX.byScopeThread, scopedKey(scope, threadKey));
    });
  }

  async deleteThreadData(scope: string, threadKey: string): Promise<void> {
    if (!scope || !threadKey) return;
    const key = scopedKey(scope, threadKey);
    this.threadWriter.cancel(key);
    this.pendingAccessTouches.delete(key);
    await this.runWrite(THREAD_STORES, this.epochGuard(scope), (tx, opened) => {
      if (opened.includes(STORE.threadMessages)) tx.objectStore(STORE.threadMessages).delete(key);
      if (opened.includes(STORE.threadAccess)) tx.objectStore(STORE.threadAccess).delete(key);
      if (opened.includes(STORE.threadHistory)) {
        deleteByIndex(tx.objectStore(STORE.threadHistory), INDEX.byScopeThread, key);
      }
    }, true);
  }

  async flushPendingWrites(scope?: string): Promise<void> {
    await Promise.all([
      ...this.threadWriter.flush(scope),
      ...this.snapshotWriter.flush(scope),
      this.flushAccessTouches(scope),
    ]);
  }

  getAllUserPrefs(scope: string): Promise<CachedUserPrefEntry[]> {
    return this.readAll(STORE.userPrefs, scope);
  }

  putScopePrefs(scope: string, patch: ScopePrefsPatch): Promise<boolean> {
    if (!scope) return Promise.resolve(false);
    const key = scopedKey(scope, 'scope');
    return this.updateScopedRecord<CachedUserPrefEntry>(STORE.userPrefs, scope, key, (existing) => {
      const now = this.nowFn();
      const scopePrefs: CachedScopePrefs = { ...(existing?.kind === 'scope' ? existing.scopePrefs : undefined), updatedAt: now };
      const executorId = trimNonEmpty(patch.lastExecutorId);
      if (executorId) scopePrefs.lastExecutorId = executorId;
      if (patch.lastViewedRoute === null) delete scopePrefs.lastViewedRoute;
      else if (patch.lastViewedRoute !== undefined) scopePrefs.lastViewedRoute = { ...patch.lastViewedRoute };
      return { key, scope, kind: 'scope', scopePrefs, savedAt: now };
    });
  }

  putExecutorComposerPrefs(scope: string, deviceId: string, patch: ExecutorComposerPrefsPatch): Promise<boolean> {
    const trimmedDeviceId = deviceId.trim();
    if (!scope || !trimmedDeviceId) return Promise.resolve(false);
    const key = scopedKey(scope, 'executor', trimmedDeviceId);
    return this.updateScopedRecord<CachedUserPrefEntry>(STORE.userPrefs, scope, key, (existing) => {
      const now = this.nowFn();
      const prev = existing?.kind === 'executor' ? existing.executorPrefs : undefined;
      return { key, scope, kind: 'executor', deviceId: trimmedDeviceId, executorPrefs: mergeExecutorComposerPrefs(prev, patch, now), savedAt: now };
    });
  }

  async getAvatarBlob(
    scope: string,
    deviceId: string,
    url: string,
    opts: { touchAccess?: boolean } = {},
  ): Promise<CachedAvatarBlobEntry | null> {
    const trimmedDeviceId = trimNonEmpty(deviceId);
    const trimmedUrl = trimNonEmpty(url);
    if (!scope || !trimmedDeviceId || !trimmedUrl) return null;
    const key = scopedKey(scope, trimmedDeviceId, trimmedUrl);
    const token = this.captureEpoch(scope);
    const raw = await this.readOne<CachedAvatarBlobEntry>(STORE.avatarBlobs, scope, key, token);
    const entry = normalizeStoredAvatarEntry(raw ?? undefined, scope);
    if (!entry || entry.deviceId !== trimmedDeviceId || entry.url !== trimmedUrl) return null;
    const now = this.nowFn();
    if (
      opts.touchAccess !== false &&
      now - entry.lastAccessedAt >= AVATAR_ACCESS_TOUCH_INTERVAL_MS &&
      this.isEpochCurrent(scope, token)
    ) {
      const touched: CachedAvatarBlobEntry = { ...entry, lastAccessedAt: now };
      void this.runWrite(
        STORE.avatarBlobs,
        this.epochGuard(scope, token),
        (tx) => {
          const store = tx.objectStore(STORE.avatarBlobs);
          onRequest(store.get(key) as IDBRequest<CachedAvatarBlobEntry | undefined>, (latest) => {
            if (!latest || latest.scope !== scope || !this.isEpochCurrent(scope, token)) return;
            store.put({ ...latest, lastAccessedAt: Math.max(latest.lastAccessedAt ?? 0, now) });
          });
        },
        true,
      );
      return touched;
    }
    return entry;
  }

  async getAllAvatarBlobs(scope: string): Promise<CachedAvatarBlobEntry[]> {
    if (!scope) return [];
    const rows = await this.readAll<CachedAvatarBlobEntry>(STORE.avatarBlobs, scope);
    const valid: CachedAvatarBlobEntry[] = [];
    for (const row of rows) {
      const normalized = normalizeStoredAvatarEntry(row, scope);
      if (normalized) valid.push(normalized);
    }
    return valid;
  }

  putAvatarBlob(
    scope: string,
    deviceId: string,
    url: string,
    payload: { bytes: ArrayBuffer | Uint8Array; mimeType: string },
  ): Promise<boolean> {
    const trimmedDeviceId = trimNonEmpty(deviceId);
    const trimmedUrl = trimNonEmpty(url);
    const mimeType = normalizeAvatarMimeType(payload.mimeType);
    const buffer = toStandaloneArrayBuffer(payload.bytes);
    if (
      !scope ||
      !trimmedDeviceId ||
      !trimmedUrl ||
      !mimeType ||
      !buffer ||
      buffer.byteLength > this.maxSingleAvatarBytes ||
      buffer.byteLength > this.maxAvatarBytes
    ) {
      return Promise.resolve(false);
    }
    const key = scopedKey(scope, trimmedDeviceId, trimmedUrl);
    const now = this.nowFn();
    const guard = this.epochGuard(scope);
    return this.runWrite(
      STORE.avatarBlobs,
      guard,
      (tx) => {
        const store = tx.objectStore(STORE.avatarBlobs);
        store.put({
          key,
          scope,
          deviceId: trimmedDeviceId,
          url: trimmedUrl,
          bytes: buffer,
          mimeType,
          size: buffer.byteLength,
          savedAt: now,
          lastAccessedAt: now,
        } satisfies CachedAvatarBlobEntry);
        if (!store.indexNames.contains(INDEX.byScopeAccessSize)) return;
        const range = prefixRange3(scope);
        const candidates: Array<{ primaryKey: IDBValidKey; size: number }> = [];
        let totalCount = 0;
        let totalBytes = 0;
        onRequest(
          store.index(INDEX.byScopeAccessSize).openKeyCursor(range, 'next'),
          (cursor) => {
            if (!cursor) {
              for (const item of candidates) {
                if (totalCount <= this.maxAvatarBlobs && totalBytes <= this.maxAvatarBytes) break;
                if (item.primaryKey === key) continue;
                store.delete(item.primaryKey);
                totalCount -= 1;
                totalBytes = Math.max(0, totalBytes - item.size);
              }
              return;
            }
            const tuple = cursor.key;
            if (!Array.isArray(tuple) || tuple[0] !== scope) {
              if (!range) cursor.continue();
              return;
            }
            const entrySize =
              typeof tuple[2] === 'number' && Number.isFinite(tuple[2]) && tuple[2] > 0
                ? tuple[2]
                : 0;
            totalCount += 1;
            totalBytes += entrySize;
            candidates.push({ primaryKey: cursor.primaryKey, size: entrySize });
            cursor.continue();
          },
        );
      },
      true,
    );
  }

  deleteAvatarBlob(scope: string, deviceId: string, url: string): Promise<boolean> {
    const trimmedDeviceId = trimNonEmpty(deviceId);
    const trimmedUrl = trimNonEmpty(url);
    if (!scope || !trimmedDeviceId || !trimmedUrl) return Promise.resolve(false);
    const key = scopedKey(scope, trimmedDeviceId, trimmedUrl);
    return this.runWrite(
      STORE.avatarBlobs,
      this.epochGuard(scope),
      (tx) => {
        tx.objectStore(STORE.avatarBlobs).delete(key);
      },
      true,
    );
  }

  deleteAvatarBlobsForDevice(scope: string, deviceId: string): Promise<boolean> {
    const trimmedDeviceId = trimNonEmpty(deviceId);
    if (!scope || !trimmedDeviceId) return Promise.resolve(false);
    const guard = this.epochGuard(scope);
    return this.runWrite(
      STORE.avatarBlobs,
      guard,
      (tx) => {
        const store = tx.objectStore(STORE.avatarBlobs);
        if (!store.indexNames.contains(INDEX.byScopeDevice)) return;
        deleteByIndex(store, INDEX.byScopeDevice, [scope, trimmedDeviceId], guard);
      },
      true,
    );
  }

  touchAvatarAccess(scope: string, deviceId: string, url: string): Promise<boolean> {
    const trimmedDeviceId = trimNonEmpty(deviceId);
    const trimmedUrl = trimNonEmpty(url);
    if (!scope || !trimmedDeviceId || !trimmedUrl) return Promise.resolve(false);
    const key = scopedKey(scope, trimmedDeviceId, trimmedUrl);
    const now = this.nowFn();
    const guard = this.epochGuard(scope);
    return this.runWrite(
      STORE.avatarBlobs,
      guard,
      (tx) => {
        let touched = false;
        const store = tx.objectStore(STORE.avatarBlobs);
        onRequest(store.get(key) as IDBRequest<CachedAvatarBlobEntry | undefined>, (latest) => {
          if (!latest || latest.scope !== scope || !guard()) return;
          if (now - (latest.lastAccessedAt ?? 0) < AVATAR_ACCESS_TOUCH_INTERVAL_MS) return;
          store.put({ ...latest, lastAccessedAt: Math.max(latest.lastAccessedAt ?? 0, now) });
          touched = true;
        });
        return () => touched;
      },
      true,
    );
  }

  purgeScopeFromStorage(scope: string, shouldDelete?: () => boolean): Promise<void> {
    return scope ? this.purgeStorage(scope, shouldDelete) : Promise.resolve();
  }

  purgeAllFromStorage(shouldDelete?: () => boolean): Promise<void> {
    return this.purgeStorage(null, shouldDelete);
  }

  clearScope(scope: string): Promise<void> {
    return scope ? this.invalidateAndPurge(scope) : Promise.resolve();
  }

  clearAll(): Promise<void> {
    return this.invalidateAndPurge(null);
  }

  dispose(): void {
    this.openGeneration += 1;
    this.openFlight.clear();
    this.cancelPending();
    const channel = this.syncChannel;
    this.syncChannel = null;
    if (channel) safely(() => channel.close());
    if (this.boundStorageHandler && typeof window !== 'undefined') {
      window.removeEventListener('storage', this.boundStorageHandler);
      this.boundStorageHandler = null;
    }
    const db = this.dbInstance;
    this.dbInstance = null;
    if (db) safely(() => db.close());
  }

  private writeThreadMessages(
    scope: string,
    threadKey: string,
    data: ThreadMessagesResponse,
    existingToken: EpochToken | undefined,
    alreadyBounded: boolean,
  ): Promise<boolean> {
    if (!scope || !threadKey) return Promise.resolve(false);
    const key = scopedKey(scope, threadKey);
    this.threadWriter.cancel(key);
    return this.runWrite(THREAD_STORES, this.epochGuard(scope, existingToken), (tx, opened) => {
      if (!opened.includes(STORE.threadMessages) || !opened.includes(STORE.threadAccess)) {
        return () => false;
      }
      const now = this.nowFn();
      const msgStore = tx.objectStore(STORE.threadMessages);
      const accessStore = tx.objectStore(STORE.threadAccess);
      const historyStore = opened.includes(STORE.threadHistory) ? tx.objectStore(STORE.threadHistory) : null;
      msgStore.put({
        key,
        scope,
        threadKey,
        data: alreadyBounded
          ? data
          : sanitizeThreadMessagesForOfflineCache(data, this.maxMessagesPerThread),
        savedAt: now,
        lastAccessedAt: now,
      } satisfies CachedThreadMessagesEntry);
      accessStore.put({ key, scope, threadKey, lastAccessedAt: now } satisfies ThreadAccessEntry);
      for (const touch of this.drainAccessTouches(scope, key)) {
        syncAccessRow(msgStore, accessStore, touch);
      }
      onRequest(msgStore.index(INDEX.byScope).count(scope), (total) => {
        const excess = total - this.maxThreadMessages;
        if (excess > 0) this.evictOldestThreads(msgStore, accessStore, historyStore, scope, excess);
      });
    }, true);
  }

  private evictOldestThreads(
    msgStore: IDBObjectStore,
    accessStore: IDBObjectStore,
    historyStore: IDBObjectStore | null,
    scope: string,
    excess: number,
  ): void {
    let deleted = 0;
    const dropTranscript = (primaryKey: IDBValidKey) => {
      msgStore.delete(primaryKey);
      if (historyStore) deleteByIndex(historyStore, INDEX.byScopeThread, primaryKey);
      deleted += 1;
    };
    const evictFrom = (useAccessIndex: boolean) => {
      const index = (useAccessIndex ? accessStore : msgStore).index(INDEX.byScopeAccess);
      walkPrefixKeyCursor(
        index,
        scope,
        (primaryKey, next) => {
          if (deleted >= excess) return;
          accessStore.delete(primaryKey);
          if (!useAccessIndex) {
            dropTranscript(primaryKey);
            if (deleted < excess) next();
            return;
          }
          onRequest(msgStore.getKey(primaryKey), (found) => {
            if (found !== undefined) dropTranscript(primaryKey);
            if (deleted < excess) next();
          });
        },
        () => { if (useAccessIndex && deleted < excess) evictFrom(false); },
      );
    };
    evictFrom(true);
  }

  private async readTx<T>(
    storeName: string,
    scope: string,
    fallback: T,
    exec: (store: IDBObjectStore, done: (value: T) => void) => void,
    token = this.captureEpoch(scope),
  ): Promise<T> {
    if (!this.isEpochCurrent(scope, token)) return fallback;
    const db = await this.openDb();
    if (!db || !this.isEpochCurrent(scope, token)) return fallback;
    try {
      const value = await new Promise<T>((resolve) => {
        let settled = false;
        const done = (result: T) => {
          if (!settled) {
            settled = true;
            resolve(result);
          }
        };
        const tx = db.transaction(storeName, 'readonly');
        tx.onerror = () => done(fallback);
        tx.onabort = () => done(fallback);
        exec(tx.objectStore(storeName), done);
      });
      return this.isEpochCurrent(scope, token) ? value : fallback;
    } catch {
      return fallback;
    }
  }

  private readOne<T extends { scope: string }>(
    storeName: string,
    scope: string,
    key: string,
    token?: EpochToken,
  ): Promise<T | null> {
    return this.readTx<T | null>(storeName, scope, null, (store, done) => {
      onRequest(store.get(key) as IDBRequest<T | undefined>, (entry) => done(entry?.scope === scope ? entry : null), () => done(null));
    }, token);
  }

  private readAll<T extends { scope: string }>(storeName: string, scope: string): Promise<T[]> {
    if (!scope) return Promise.resolve([]);
    return this.readTx<T[]>(storeName, scope, [], (store, done) => {
      onRequest(
        store.index(INDEX.byScope).getAll(scope) as IDBRequest<T[]>,
        (rows) => done(rows.filter((row) => row.scope === scope)),
        () => done([]),
      );
    });
  }

  private async runWrite(
    stores: string | readonly string[],
    guard: () => boolean,
    run: (tx: IDBTransaction, openedStores: readonly string[]) => (() => boolean) | void,
    presentOnly = false,
  ): Promise<boolean> {
    if (!guard()) return false;
    const db = await this.openDb();
    if (!db || !guard()) return false;
    const requested = typeof stores === 'string' ? [stores] : [...stores];
    const opened = presentOnly ? requested.filter((name) => db.objectStoreNames.contains(name)) : requested;
    if (opened.length === 0) return false;
    try {
      const tx = db.transaction(opened.length === 1 ? opened[0]! : opened, 'readwrite');
      if (!guard()) return false;
      const getResult = run(tx, opened);
      await waitForTransaction(tx);
      return getResult ? getResult() : true;
    } catch {
      return false;
    }
  }

  private updateScopedRecord<T extends { scope: string }>(
    storeName: string,
    scope: string,
    key: string,
    build: (existing: T | undefined) => T,
  ): Promise<boolean> {
    const guard = this.epochGuard(scope);
    return this.runWrite(storeName, guard, (tx) => {
      let wrote = false;
      const store = tx.objectStore(storeName);
      onRequest(store.get(key) as IDBRequest<T | undefined>, (existing) => {
        if (!guard()) return;
        store.put(build(existing?.scope === scope ? existing : undefined));
        wrote = true;
      });
      return () => wrote;
    });
  }

  private async purgeStorage(scope: string | null, shouldDelete?: () => boolean): Promise<void> {
    await this.runWrite(ALL_STORES, shouldDelete ?? (() => true), (tx, opened) => {
      for (const name of opened) {
        const store = tx.objectStore(name);
        if (scope === null) store.clear();
        else deleteByIndex(store, INDEX.byScope, scope, shouldDelete);
      }
    }, true);
  }

  private invalidateAndPurge(scope: string | null): Promise<void> {
    this.bumpLocalEpoch(scope);
    const genKey = scope ?? GLOBAL_INVALIDATION_KEY;
    const generation = bumpInvalidationGeneration(genKey, this.invalidationStorageKey);
    if (generation > 0) this.observedPersistedGens.set(genKey, generation);
    const eventId = randomUuid();
    this.recordSeenEventId(eventId);
    this.cancelPending(scope ?? undefined);
    const message: CacheSyncMessage =
      scope === null ? { type: 'clear-all', generation, eventId } : { type: 'clear-scope', scope, generation, eventId };
    safely(() => this.syncChannel?.postMessage(message));
    return this.purgeStorage(scope);
  }

  private scheduleAccessTouch(touch: PendingAccessTouch): void {
    const existing = this.pendingAccessTouches.get(touch.key);
    this.pendingAccessTouches.set(touch.key, {
      ...touch,
      lastAccessedAt: existing ? Math.max(existing.lastAccessedAt, touch.lastAccessedAt) : touch.lastAccessedAt,
    });
    if (this.accessTouchTimer === null) {
      this.accessTouchTimer = setTimeout(() => {
        this.accessTouchTimer = null;
        void this.flushAccessTouches();
      }, 0);
    }
  }

  private drainAccessTouches(scopeFilter?: string, excludeKey?: string): PendingAccessTouch[] {
    const batch: PendingAccessTouch[] = [];
    for (const [key, touch] of [...this.pendingAccessTouches]) {
      if (scopeFilter && touch.scope !== scopeFilter) continue;
      this.pendingAccessTouches.delete(key);
      if (key !== excludeKey && this.isEpochCurrent(touch.scope, touch.token)) batch.push(touch);
    }
    return batch;
  }

  private async flushAccessTouches(scopeFilter?: string): Promise<void> {
    if (this.accessTouchTimer !== null && !scopeFilter) {
      clearTimeout(this.accessTouchTimer);
      this.accessTouchTimer = null;
    }
    const hasPending = () =>
      [...this.pendingAccessTouches.values()].some(
        (touch) => (!scopeFilter || touch.scope === scopeFilter) && this.isEpochCurrent(touch.scope, touch.token),
      );
    await this.runWrite(ACCESS_STORES, hasPending, (tx) => {
      const msgStore = tx.objectStore(STORE.threadMessages);
      const accessStore = tx.objectStore(STORE.threadAccess);
      for (const touch of this.drainAccessTouches(scopeFilter)) {
        syncAccessRow(msgStore, accessStore, touch, () => this.isEpochCurrent(touch.scope, touch.token));
      }
    });
  }

  private cancelPending(scope?: string): void {
    this.threadWriter.cancelScope(scope);
    this.snapshotWriter.cancelScope(scope);
    for (const [key, touch] of [...this.pendingAccessTouches]) {
      if (!scope || touch.scope === scope) this.pendingAccessTouches.delete(key);
    }
    if (!scope && this.accessTouchTimer !== null) {
      clearTimeout(this.accessTouchTimer);
      this.accessTouchTimer = null;
    }
  }

  private bumpLocalEpoch(scope: string | null): void {
    if (scope === null) this.globalEpoch += 1;
    else this.scopeEpochs.set(scope, (this.scopeEpochs.get(scope) ?? 0) + 1);
  }

  private captureEpoch(scope: string): EpochToken {
    const { globalGen, scopeGen } = readInvalidationGenerations(scope, undefined, this.invalidationStorageKey);
    return { globalEpoch: this.globalEpoch, scopeEpoch: this.scopeEpochs.get(scope) ?? 0, globalGen, scopeGen };
  }

  private isEpochCurrent(scope: string, token: EpochToken): boolean {
    if (this.globalEpoch !== token.globalEpoch || (this.scopeEpochs.get(scope) ?? 0) !== token.scopeEpoch) {
      return false;
    }
    const { globalGen, scopeGen } = readInvalidationGenerations(scope, undefined, this.invalidationStorageKey);
    return globalGen === token.globalGen && scopeGen === token.scopeGen;
  }

  private epochGuard(scope: string, existingToken?: EpochToken): () => boolean {
    const token = existingToken ?? this.captureEpoch(scope);
    return () => this.isEpochCurrent(scope, token);
  }

  private recordSeenEventId(eventId: string): boolean {
    if (this.seenInvalidationEventIds.has(eventId)) return false;
    this.seenInvalidationEventIds.add(eventId);
    if (this.seenInvalidationEventIds.size > MAX_SEEN_EVENT_IDS) {
      const oldest = this.seenInvalidationEventIds.values().next().value;
      if (oldest) this.seenInvalidationEventIds.delete(oldest);
    }
    return true;
  }

  private handleExternalInvalidation(scope: string | null, generation: number, eventId?: string): void {
    const genKey = scope ?? GLOBAL_INVALIDATION_KEY;
    const prev = this.observedPersistedGens.get(genKey) ?? 0;
    if (eventId) {
      if (!this.recordSeenEventId(eventId)) return;
      if (generation > prev) this.observedPersistedGens.set(genKey, generation);
    } else {
      if (generation <= prev) return;
      this.observedPersistedGens.set(genKey, generation);
    }
    this.bumpLocalEpoch(scope);
    this.cancelPending(scope ?? undefined);
    for (const listener of [...this.invalidationListeners]) safely(() => listener(scope));
  }

  private attachCrossTabListeners(): void {
    this.syncChannel = openBroadcastChannel<CacheSyncMessage>(this.syncChannelName, (msg) => {
      if (!isRecord(msg)) return;
      const eventId = trimNonEmpty(typeof msg.eventId === 'string' ? msg.eventId : undefined) ?? undefined;
      const generation = Number(msg.generation) || 0;
      if (msg.type === 'clear-scope' && typeof msg.scope === 'string') {
        this.handleExternalInvalidation(msg.scope, generation, eventId);
      } else if (msg.type === 'clear-all') {
        this.handleExternalInvalidation(null, generation, eventId);
      }
    });
    if (typeof window === 'undefined' || typeof window.addEventListener !== 'function') return;
    this.boundStorageHandler = (ev: StorageEvent) => {
      if (ev.key !== this.invalidationStorageKey) return;
      const latest = readInvalidationMap(this.invalidationStorageKey);
      const globalGen = ownGet(latest, GLOBAL_INVALIDATION_KEY) ?? 0;
      if (globalGen > 0) this.handleExternalInvalidation(null, globalGen);
      for (const [k, gen] of Object.entries(latest)) {
        if (k !== GLOBAL_INVALIDATION_KEY) this.handleExternalInvalidation(k, gen);
      }
    };
    window.addEventListener('storage', this.boundStorageHandler);
  }

  private openDb(): Promise<IDBDatabase | null> {
    if (this.disabled) return Promise.resolve(null);
    if (this.dbInstance) return Promise.resolve(this.dbInstance);
    const factory = this.explicitFactory !== undefined ? this.explicitFactory : resolveDefaultIdbFactory();
    return factory ? this.openFlight.run('db', () => this.connectDb(factory)) : Promise.resolve(null);
  }

  private connectDb(factory: IDBFactory): Promise<IDBDatabase | null> {
    const gen = this.openGeneration;
    return new Promise((resolve) => {
      let req: IDBOpenDBRequest;
      try {
        req = factory.open(this.dbName, NARA_CACHE_DB_VERSION);
      } catch {
        this.disabled = true;
        return resolve(null);
      }
      req.onupgradeneeded = () => {
        try {
          upgradeSchema(req.result, req.transaction ?? null);
        } catch {
          safely(() => req.transaction?.abort());
        }
      };
      req.onsuccess = () => {
        const db = req.result;
        if (gen !== this.openGeneration) {
          safely(() => db.close());
          return resolve(null);
        }
        const detach = () => { if (this.dbInstance === db) this.dbInstance = null; };
        this.dbInstance = db;
        db.onversionchange = () => {
          safely(() => db.close());
          detach();
        };
        db.onclose = detach;
        resolve(db);
      };
      req.onerror = () => {
        const name = req.error?.name ?? '';
        if (name === 'SecurityError' || name === 'InvalidStateError') this.disabled = true;
        resolve(null);
      };
      req.onblocked = () => resolve(null);
    });
  }
}
