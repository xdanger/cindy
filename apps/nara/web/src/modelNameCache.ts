/**
 * Synchronous, account- and device-scoped browser-local cache of model display names and icon kinds.
 *
 * `RunnerMetaResponse` lives in IndexedDB (`localCache.ts`), which hydrates asynchronously,
 * and `useRunnerModelCatalog` is intentionally disabled while a newly created thread is still
 * pending (`creationPending`), when its runner is offline, or on SSH Codex threads. Keeping a
 * bounded per-device lookup table in `localStorage` lets `ThreadView` render human-readable model
 * names on frame 0 instead of flashing raw model slugs.
 *
 * Security, isolation, and multi-tab invariants:
 * - Keys are strictly account-scoped (`region:userId`) and partitioned by execution `deviceId`
 *   so runners with different custom names never bleed into one another.
 * - Explicit `providerId` lookups never substitute another provider's label on a miss (only
 *   exact provider matches or provider-neutral capability labels apply).
 * - Remote/shared catalogs preserve independent trust expiry deadlines for built-in providers
 *   and plugin engines (`REMOTE_MODEL_NAME_TRUST_TTL_MS`), and are replaced on confirmed remote
 *   refreshes so revoked or expired shares never linger.
 * - All internal dictionaries use `Object.create(null)` so arbitrary model IDs (e.g. `constructor`,
 *   `__proto__`) are handled purely as data without prototype collisions.
 * - Account-wide serialized records are bounded (`MAX_SERIALIZED_CACHE_CHARS`) before writing so
 *   multi-runner accounts never overflow browser `localStorage` quotas.
 * - Stored records stamp `nara_local_cache_invalidation_v1` generation counters and callers bind
 *   writes to `expectedGenerations` so stale writes cannot resurrect logged-out data.
 */
import { isAntigravityEngine } from '@cindy/maker-shared/branding';
import type {
  AgentKind,
  CatalogModel,
  ProviderView,
  catalogModelIdCandidates,
  unifiedModelEntries,
  unifiedModelKeyId,
} from '@cindy/model-providers';
import {
  PLUGIN_ENGINE_DEFAULT_MODEL,
  inferModelIconKind,
  isGeminiModel,
  isPluginEngineProviderId,
  normalizeAgentDeviceId,
  normalizeAgentKindToHarness,
  normalizePluginEngines,
  parseProviderListPayload,
  pluginEngineModelsOrDefault,
  type ModelIconKind,
  type ModelPickerCatalog,
  type ResolvedModelSelection,
  type ThreadModelRoute,
} from './modelPickerPure';
import type { NaraRemoteRunnerCatalog, RunnerMetaResponse } from './types';

export const MODEL_NAME_CACHE_STORAGE_PREFIX = 'nara_model_names_v1::';

const CACHE_INVALIDATION_STORAGE_KEY = 'nara_local_cache_invalidation_v1';
const GLOBAL_INVALIDATION_KEY = '*';

/** Matches `DeviceConfigSyncStore`'s remote/share catalog trust window (5 minutes). */
export const REMOTE_MODEL_NAME_TRUST_TTL_MS = 5 * 60 * 1000;

export const MAX_CACHED_DEVICES = 16;
export const MAX_REMOTE_CATALOGS_PER_DEVICE = 16;
export const MAX_PROVIDER_MODEL_ENTRIES = 500;
export const MAX_BARE_MODEL_ENTRIES = 300;
/** Account-wide serialized character cap so multi-runner caches stay well under 5MB localStorage quotas. */
export const MAX_SERIALIZED_CACHE_CHARS = 256 * 1024;
const MAX_DISPLAY_NAME_LENGTH = 120;

const VALID_ICON_KINDS = new Set<ModelIconKind>([
  'anthropic',
  'openai',
  'gemini',
  'antigravity',
  'xai',
  'deepseek',
  'other',
]);

const BUILTIN_AGENTS: readonly AgentKind[] = ['claude-code', 'codex', 'pi'];

export interface CachedModelDisplay {
  displayName: string;
  iconKind: ModelIconKind;
  /** Present for remote/shared catalog hits so callers can invalidate UI when trust expires. */
  expiresAt?: number;
}

type CompactModelDisplay = [string, ModelIconKind];

interface StoredRemoteCatalogModels {
  /** Trust deadline (epoch ms) for built-in provider labels (`pm`, `m`). */
  pe?: number;
  /** Trust deadline (epoch ms) for plugin engine labels (`pl`). */
  ge?: number;
  pm: Record<string, CompactModelDisplay>;
  m: Record<string, CompactModelDisplay>;
  pl?: Record<string, CompactModelDisplay>;
}

interface StoredDeviceModels {
  /** Exact `${providerId}\n${modelId}` -> `[displayName, iconKind]` */
  pm: Record<string, CompactModelDisplay>;
  /** Provider-derived bare `modelId` -> `[displayName, iconKind]` (only used when route omits providerId). */
  m: Record<string, CompactModelDisplay>;
  /** Provider-neutral capability `modelId` -> `[displayName, iconKind]` (safe fallback when provider misses). */
  cm?: Record<string, CompactModelDisplay>;
  /** True once a live confirmed remote-catalog refresh has been persisted (prevents stale IDB hydration from restoring revoked remotes). */
  rc?: true;
  /** Remote/shared catalogs keyed by remote `deviceId`. */
  r?: Record<string, StoredRemoteCatalogModels>;
}

interface StoredModelNameRecord {
  v: 1;
  scopeGen: number;
  globalGen: number;
  d: Record<string, StoredDeviceModels>;
}

interface ParsedCacheSnapshot {
  raw: string;
  record: StoredModelNameRecord;
}

interface MemoryFallbackEntry {
  record: StoredModelNameRecord;
  /** The `localStorage` raw string observed when the write failed (null if empty/unreadable). */
  baseRaw: string | null;
}

export interface ModelNameInvalidationGenerations {
  scopeGen: number;
  globalGen: number;
}

export interface RecordModelNamesOptions {
  storage?: StorageWriter | null;
  expectedGenerations?: ModelNameInvalidationGenerations | null;
  /** Execution runner deviceId. When both `deviceId` and `meta.deviceId` exist they must match. */
  deviceId?: string | null;
  /**
   * When true, replace `d[deviceId].r` with the trusted remote catalogs present on `meta`
   * (dropping revoked/expired shares). Defaults to true when `Array.isArray(meta.remoteCatalogs)`
   * and `fromCacheHydration` is not set.
   */
  replaceRemoteCatalogs?: boolean;
  /**
   * True when hydrating from an asynchronous IndexedDB snapshot rather than a live runner read.
   * Never overwrites or restores remote catalogs once a live confirmed remote refresh (`rc: true`)
   * has been persisted in shared `localStorage`.
   */
  fromCacheHydration?: boolean;
  now?: number;
}

export interface ResolveCachedModelDisplayOptions {
  executorId?: string | null;
  storage?: StorageReader | null;
  now?: number;
}

/**
 * Catalog-dependent helpers of `@cindy/model-providers`. Importing them here would bundle the
 * model catalog JSON into the Thin Shell, so the UI bundle, which owns the catalog, hands them
 * over through `installModelNameCatalog` when it loads (`modelNameCatalog.ts`).
 */
export interface ModelNameCatalog {
  catalogModelIdCandidates: typeof catalogModelIdCandidates;
  unifiedModelEntries: typeof unifiedModelEntries;
  unifiedModelKeyId: typeof unifiedModelKeyId;
}

type StorageReader = Pick<Storage, 'getItem'>;
type StorageWriter = Pick<Storage, 'setItem' | 'removeItem'> & Partial<Pick<Storage, 'getItem'>>;
type StorageClearer = Pick<Storage, 'getItem' | 'length' | 'key' | 'removeItem'>;

interface PendingRunnerMetaRecord {
  accountScope: string;
  meta: RunnerMetaResponse;
  opts: RecordModelNamesOptions;
}

/** A page keeps at most this many runner-meta records waiting for the catalog; oldest drop first. */
const MAX_PENDING_RUNNER_META_RECORDS = 64;

let modelNameCatalog: ModelNameCatalog | null = null;
/**
 * The Thin Shell starts hydrating and reading runner metadata while the UI bundle is still
 * downloading, so its records can arrive before the catalog does. They wait here in call order
 * and replay once the catalog is installed.
 */
const pendingRunnerMetaRecords: PendingRunnerMetaRecord[] = [];

/**
 * Installs the catalog helpers and replays the records that waited for them. Each UI bundle
 * installs its own copy on load, so a UI hot-swap also refreshes the catalog logic.
 */
export function installModelNameCatalog(catalog: ModelNameCatalog): void {
  modelNameCatalog = catalog;
  for (const pending of pendingRunnerMetaRecords.splice(0)) {
    recordRunnerMetaModelNames(pending.accountScope, pending.meta, pending.opts);
  }
}

interface ExtractedModelEntry {
  providerId: string;
  modelId: string;
  displayName: string;
  iconKind: ModelIconKind;
  isPlugin: boolean;
  isCapability?: boolean;
  lowPriority?: boolean;
}

const hasOwn = Object.prototype.hasOwnProperty;

function createNullMap<T>(): Record<string, T> {
  return Object.create(null) as Record<string, T>;
}

function ownGet<T>(map: Record<string, T> | null | undefined, key: string): T | undefined {
  if (!map || !hasOwn.call(map, key)) return undefined;
  return map[key];
}

function ownKeys(obj: Record<string, unknown> | null | undefined): string[] {
  return obj ? Object.keys(obj) : [];
}

const parsedSnapshotByKey = new Map<string, ParsedCacheSnapshot>();
const fallbackMemoryByScope = new Map<string, MemoryFallbackEntry>();
const signingOutCacheScopes = new Map<string, number>();
const listenersByScope = new Map<string, Set<() => void>>();

function getDefaultStorage(): Storage | null {
  try {
    return typeof localStorage !== 'undefined' ? localStorage : null;
  } catch {
    return null;
  }
}

function readStorageValue(storage: StorageReader | null, key: string): string | null {
  if (!storage) return null;
  try {
    return storage.getItem(key);
  } catch {
    return null;
  }
}

function extractCacheScope(accountScope: string | null | undefined): string | null {
  const trimmed = typeof accountScope === 'string' ? accountScope.trim() : '';
  if (!trimmed) return null;
  const parts = trimmed.split(':');
  if (parts.length >= 2) {
    if (!parts[0] || !parts[1]) return null;
    return `${parts[0]}:${parts[1]}`;
  }
  return trimmed;
}

export function modelNameCacheStorageKey(accountScope: string | null | undefined): string | null {
  const cacheScope = extractCacheScope(accountScope);
  return cacheScope ? `${MODEL_NAME_CACHE_STORAGE_PREFIX}${cacheScope}` : null;
}

export function isModelNameCacheStorageEvent(
  accountScope: string | null | undefined,
  eventKey: string | null,
): boolean {
  if (eventKey === null) return true;
  if (eventKey === CACHE_INVALIDATION_STORAGE_KEY) return true;
  const key = modelNameCacheStorageKey(accountScope);
  return key !== null && eventKey === key;
}

function readInvalidationGenerations(
  cacheScope: string | null,
  storage: StorageReader | null,
): ModelNameInvalidationGenerations {
  const raw = readStorageValue(storage, CACHE_INVALIDATION_STORAGE_KEY);
  if (!raw) return { scopeGen: 0, globalGen: 0 };
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { scopeGen: 0, globalGen: 0 };
    }
    const rec = parsed as Record<string, unknown>;
    const rawGlobal = ownGet(rec, GLOBAL_INVALIDATION_KEY);
    const rawScope = cacheScope ? ownGet(rec, cacheScope) : undefined;
    return {
      scopeGen:
        typeof rawScope === 'number' && Number.isFinite(rawScope) && rawScope >= 0 ? rawScope : 0,
      globalGen:
        typeof rawGlobal === 'number' && Number.isFinite(rawGlobal) && rawGlobal >= 0
          ? rawGlobal
          : 0,
    };
  } catch {
    return { scopeGen: 0, globalGen: 0 };
  }
}

export function readModelNameInvalidationGenerations(
  accountScope: string | null | undefined,
  storage: StorageReader | null = getDefaultStorage(),
): ModelNameInvalidationGenerations {
  return readInvalidationGenerations(extractCacheScope(accountScope), storage);
}

function isRecordStale(
  record: StoredModelNameRecord,
  cacheScope: string | null,
  storage: StorageReader | null,
): boolean {
  const current = readInvalidationGenerations(cacheScope, storage);
  return current.scopeGen > record.scopeGen || current.globalGen > record.globalGen;
}

function isCacheScopeSigningOut(accountScope: string | null | undefined): boolean {
  const cacheScope = extractCacheScope(accountScope);
  return cacheScope !== null && (signingOutCacheScopes.get(cacheScope) ?? 0) > 0;
}

export function beginModelNameCacheSignOut(accountScope: string | null | undefined): void {
  const cacheScope = extractCacheScope(accountScope);
  if (!cacheScope) return;
  signingOutCacheScopes.set(cacheScope, (signingOutCacheScopes.get(cacheScope) ?? 0) + 1);
}

export function endModelNameCacheSignOut(accountScope: string | null | undefined): void {
  const cacheScope = extractCacheScope(accountScope);
  if (!cacheScope) return;
  const remaining = (signingOutCacheScopes.get(cacheScope) ?? 0) - 1;
  if (remaining > 0) signingOutCacheScopes.set(cacheScope, remaining);
  else signingOutCacheScopes.delete(cacheScope);
}

function notifyScopeListeners(cacheScope: string): void {
  const listeners = listenersByScope.get(cacheScope);
  if (!listeners || listeners.size === 0) return;
  for (const listener of [...listeners]) {
    try {
      listener();
    } catch {
      // ignore subscriber errors
    }
  }
}

function notifyAllListeners(): void {
  for (const scope of [...listenersByScope.keys()]) {
    notifyScopeListeners(scope);
  }
}

export function subscribeModelNameCache(
  accountScope: string | null | undefined,
  listener: () => void,
): () => void {
  const cacheScope = extractCacheScope(accountScope);
  if (!cacheScope) return () => {};
  let set = listenersByScope.get(cacheScope);
  if (!set) {
    set = new Set();
    listenersByScope.set(cacheScope, set);
  }
  set.add(listener);
  return () => {
    const current = listenersByScope.get(cacheScope);
    if (!current) return;
    current.delete(listener);
    if (current.size === 0) listenersByScope.delete(cacheScope);
  };
}

function sanitizeDisplayName(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  const trimmed = raw.trim();
  return trimmed ? trimmed.slice(0, MAX_DISPLAY_NAME_LENGTH) : '';
}

function sanitizeIconKind(raw: unknown): ModelIconKind {
  return typeof raw === 'string' && VALID_ICON_KINDS.has(raw as ModelIconKind)
    ? (raw as ModelIconKind)
    : 'other';
}

function sanitizePositiveNumber(raw: unknown): number | undefined {
  return typeof raw === 'number' && Number.isFinite(raw) && raw > 0 ? raw : undefined;
}

function sanitizeCompactMap(raw: unknown, maxEntries: number): Record<string, CompactModelDisplay> {
  const out = createNullMap<CompactModelDisplay>();
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  const entries = Object.entries(raw as Record<string, unknown>);
  const limit = Math.min(entries.length, maxEntries);
  for (let i = 0; i < limit; i += 1) {
    const [k, v] = entries[i]!;
    if (!k || !Array.isArray(v) || v.length < 1) continue;
    const displayName = sanitizeDisplayName(v[0]);
    if (!displayName) continue;
    out[k] = [displayName, sanitizeIconKind(v[1])];
  }
  return out;
}

function sanitizeRemoteCatalogModels(raw: unknown): StoredRemoteCatalogModels | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const pe = sanitizePositiveNumber(ownGet(obj, 'pe'));
  const ge = sanitizePositiveNumber(ownGet(obj, 'ge'));
  const pm = sanitizeCompactMap(ownGet(obj, 'pm'), MAX_PROVIDER_MODEL_ENTRIES);
  const m = sanitizeCompactMap(ownGet(obj, 'm'), MAX_BARE_MODEL_ENTRIES);
  const pl = sanitizeCompactMap(ownGet(obj, 'pl'), MAX_PROVIDER_MODEL_ENTRIES);
  const hasPl = ownKeys(pl).length > 0;
  if (ownKeys(pm).length === 0 && ownKeys(m).length === 0 && !hasPl) return null;
  return {
    ...(pe !== undefined ? { pe } : {}),
    ...(ge !== undefined ? { ge } : {}),
    pm,
    m,
    ...(hasPl ? { pl } : {}),
  };
}

function sanitizeDeviceModels(raw: unknown): StoredDeviceModels | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const pm = sanitizeCompactMap(ownGet(obj, 'pm'), MAX_PROVIDER_MODEL_ENTRIES);
  const m = sanitizeCompactMap(ownGet(obj, 'm'), MAX_BARE_MODEL_ENTRIES);
  const cm = sanitizeCompactMap(ownGet(obj, 'cm'), MAX_BARE_MODEL_ENTRIES);
  const hasCm = ownKeys(cm).length > 0;
  const rawRemotes = ownGet(obj, 'r');
  let remotes: Record<string, StoredRemoteCatalogModels> | undefined;
  if (rawRemotes && typeof rawRemotes === 'object' && !Array.isArray(rawRemotes)) {
    const map = createNullMap<StoredRemoteCatalogModels>();
    const entries = Object.entries(rawRemotes as Record<string, unknown>);
    const limit = Math.min(entries.length, MAX_REMOTE_CATALOGS_PER_DEVICE);
    for (let i = 0; i < limit; i += 1) {
      const [remoteId, remoteVal] = entries[i]!;
      const trimmedRemoteId = remoteId.trim();
      if (!trimmedRemoteId) continue;
      const sanitized = sanitizeRemoteCatalogModels(remoteVal);
      if (sanitized) map[trimmedRemoteId] = sanitized;
    }
    if (ownKeys(map).length > 0) remotes = map;
  }
  const rc = ownGet(obj, 'rc') === true ? (true as const) : undefined;
  if (ownKeys(pm).length === 0 && ownKeys(m).length === 0 && !hasCm && !rc && !remotes) return null;
  return {
    pm,
    m,
    ...(hasCm ? { cm } : {}),
    ...(rc ? { rc } : {}),
    ...(remotes ? { r: remotes } : {}),
  };
}

function parseStoredRecord(raw: string | null): StoredModelNameRecord | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    const rec = parsed as Record<string, unknown>;
    if (ownGet(rec, 'v') !== 1) return null;
    const rawDevices = ownGet(rec, 'd');
    const d = createNullMap<StoredDeviceModels>();
    if (rawDevices && typeof rawDevices === 'object' && !Array.isArray(rawDevices)) {
      const entries = Object.entries(rawDevices as Record<string, unknown>);
      const limit = Math.min(entries.length, MAX_CACHED_DEVICES);
      for (let i = 0; i < limit; i += 1) {
        const [deviceId, val] = entries[i]!;
        const trimmedDeviceId = deviceId.trim();
        if (!trimmedDeviceId) continue;
        const sanitized = sanitizeDeviceModels(val);
        if (sanitized) d[trimmedDeviceId] = sanitized;
      }
    }
    const rawScopeGen = ownGet(rec, 'scopeGen');
    const rawGlobalGen = ownGet(rec, 'globalGen');
    return {
      v: 1,
      scopeGen:
        typeof rawScopeGen === 'number' && Number.isFinite(rawScopeGen) && rawScopeGen >= 0
          ? rawScopeGen
          : 0,
      globalGen:
        typeof rawGlobalGen === 'number' && Number.isFinite(rawGlobalGen) && rawGlobalGen >= 0
          ? rawGlobalGen
          : 0,
      d,
    };
  } catch {
    return null;
  }
}

function readCacheRecordWithRaw(
  cacheScope: string,
  storage: StorageReader | null,
): { record: StoredModelNameRecord | null; raw: string | null; storageReadable: boolean } {
  const key = `${MODEL_NAME_CACHE_STORAGE_PREFIX}${cacheScope}`;
  let raw: string | null = null;
  let storageReadable = false;
  if (storage) {
    try {
      raw = storage.getItem(key);
      storageReadable = true;
    } catch {
      storageReadable = false;
    }
  }

  const mem = fallbackMemoryByScope.get(cacheScope);
  if (mem) {
    if (!storageReadable || raw === mem.baseRaw) {
      if (isRecordStale(mem.record, cacheScope, storageReadable ? storage : null)) {
        return { record: null, raw, storageReadable };
      }
      return { record: mem.record, raw, storageReadable };
    }
    fallbackMemoryByScope.delete(cacheScope);
  }

  if (!storageReadable) {
    return { record: null, raw: null, storageReadable: false };
  }
  if (raw === null) {
    parsedSnapshotByKey.delete(key);
    return { record: null, raw: null, storageReadable: true };
  }
  const cached = parsedSnapshotByKey.get(key);
  const record = cached && cached.raw === raw ? cached.record : parseStoredRecord(raw);
  if (!record) {
    parsedSnapshotByKey.delete(key);
    return { record: null, raw, storageReadable: true };
  }
  if (!cached || cached.raw !== raw) {
    parsedSnapshotByKey.set(key, { raw, record });
  }
  if (isRecordStale(record, cacheScope, storage)) {
    return { record: null, raw, storageReadable: true };
  }
  return { record, raw, storageReadable: true };
}

function providerModelKey(providerId: string, modelId: string): string {
  return `${providerId}\n${modelId}`;
}

function isBareSlugName(displayName: string, modelId: string): boolean {
  return displayName.toLowerCase() === modelId.toLowerCase();
}

function areCompactMapsEqual(
  a: Record<string, CompactModelDisplay> | undefined,
  b: Record<string, CompactModelDisplay> | undefined,
): boolean {
  const keysA = ownKeys(a);
  const keysB = ownKeys(b);
  if (keysA.length !== keysB.length) return false;
  for (let i = 0; i < keysA.length; i += 1) {
    const k = keysA[i]!;
    const va = ownGet(a, k);
    const vb = ownGet(b, k);
    if (!va || !vb || va[0] !== vb[0] || va[1] !== vb[1]) return false;
  }
  return true;
}

function areRemoteMapsEqual(
  a: Record<string, StoredRemoteCatalogModels> | undefined,
  b: Record<string, StoredRemoteCatalogModels> | undefined,
): boolean {
  const keysA = ownKeys(a);
  const keysB = ownKeys(b);
  if (keysA.length !== keysB.length) return false;
  for (let i = 0; i < keysA.length; i += 1) {
    const k = keysA[i]!;
    const ra = ownGet(a, k);
    const rb = ownGet(b, k);
    if (!ra || !rb) return false;
    if (ra.pe !== rb.pe || ra.ge !== rb.ge) return false;
    if (
      !areCompactMapsEqual(ra.pm, rb.pm) ||
      !areCompactMapsEqual(ra.m, rb.m) ||
      !areCompactMapsEqual(ra.pl, rb.pl)
    ) {
      return false;
    }
  }
  return true;
}

function areDevicesMapsEqual(
  a: Record<string, StoredDeviceModels>,
  b: Record<string, StoredDeviceModels>,
): boolean {
  const keysA = ownKeys(a);
  const keysB = ownKeys(b);
  if (keysA.length !== keysB.length) return false;
  for (let i = 0; i < keysA.length; i += 1) {
    const k = keysA[i]!;
    const da = ownGet(a, k);
    const db = ownGet(b, k);
    if (!da || !db) return false;
    if (
      !areCompactMapsEqual(da.pm, db.pm) ||
      !areCompactMapsEqual(da.m, db.m) ||
      !areCompactMapsEqual(da.cm, db.cm) ||
      da.rc !== db.rc ||
      !areRemoteMapsEqual(da.r, db.r)
    ) {
      return false;
    }
  }
  return true;
}

function mergeIntoBoundedMap(
  base: Record<string, CompactModelDisplay>,
  incoming: ReadonlyArray<{
    key: string;
    modelId: string;
    displayName: string;
    iconKind: ModelIconKind;
    preserveHumanNameAgainstSlug: boolean;
    skipIfExists?: boolean;
  }>,
  maxEntries: number,
): Record<string, CompactModelDisplay> {
  const batchMap = createNullMap<CompactModelDisplay>();
  const batchKeys: string[] = [];

  for (const item of incoming) {
    const existingInBatch = ownGet(batchMap, item.key);
    const existingInBase = ownGet(base, item.key);
    if (item.skipIfExists && (existingInBatch || existingInBase)) continue;
    const reference = existingInBatch ?? existingInBase;
    if (
      reference &&
      item.preserveHumanNameAgainstSlug &&
      isBareSlugName(item.displayName, item.modelId) &&
      !isBareSlugName(reference[0], item.modelId)
    ) {
      continue;
    }
    if (!existingInBatch) {
      if (batchKeys.length >= maxEntries) continue;
      batchKeys.push(item.key);
    }
    batchMap[item.key] = [item.displayName, item.iconKind];
  }

  if (batchKeys.length === 0) return base;

  const baseKeys = ownKeys(base);
  const retainedBaseKeys: string[] = [];
  for (let i = 0; i < baseKeys.length; i += 1) {
    const k = baseKeys[i]!;
    if (!hasOwn.call(batchMap, k)) retainedBaseKeys.push(k);
  }

  const remainingCapacity = Math.max(0, maxEntries - batchKeys.length);
  const startBase =
    retainedBaseKeys.length > remainingCapacity ? retainedBaseKeys.length - remainingCapacity : 0;

  const next = createNullMap<CompactModelDisplay>();
  for (let i = startBase; i < retainedBaseKeys.length; i += 1) {
    const k = retainedBaseKeys[i]!;
    const v = ownGet(base, k);
    if (v) next[k] = v;
  }
  for (let i = 0; i < batchKeys.length; i += 1) {
    const k = batchKeys[i]!;
    const v = ownGet(batchMap, k);
    if (v) next[k] = v;
  }

  return areCompactMapsEqual(base, next) ? base : next;
}

function mergeLocalEntries(
  basePm: Record<string, CompactModelDisplay>,
  baseM: Record<string, CompactModelDisplay>,
  baseCm: Record<string, CompactModelDisplay> | undefined,
  entries: readonly ExtractedModelEntry[],
): {
  pm: Record<string, CompactModelDisplay>;
  m: Record<string, CompactModelDisplay>;
  cm: Record<string, CompactModelDisplay> | undefined;
  changed: boolean;
} {
  const pmIncoming: Array<{
    key: string;
    modelId: string;
    displayName: string;
    iconKind: ModelIconKind;
    preserveHumanNameAgainstSlug: boolean;
  }> = [];
  const mIncoming: Array<{
    key: string;
    modelId: string;
    displayName: string;
    iconKind: ModelIconKind;
    preserveHumanNameAgainstSlug: boolean;
    skipIfExists?: boolean;
  }> = [];
  const cmIncoming: Array<{
    key: string;
    modelId: string;
    displayName: string;
    iconKind: ModelIconKind;
    preserveHumanNameAgainstSlug: boolean;
  }> = [];

  for (const entry of entries) {
    const modelId = entry.modelId.trim();
    const displayName = sanitizeDisplayName(entry.displayName);
    if (!modelId || !displayName) continue;
    const providerId = entry.providerId.trim();
    const iconKind = sanitizeIconKind(entry.iconKind);

    if (entry.isCapability) {
      if (modelId !== PLUGIN_ENGINE_DEFAULT_MODEL) {
        cmIncoming.push({
          key: modelId,
          modelId,
          displayName,
          iconKind,
          preserveHumanNameAgainstSlug: true,
        });
      }
      continue;
    }

    if (providerId) {
      pmIncoming.push({
        key: providerModelKey(providerId, modelId),
        modelId,
        displayName,
        iconKind,
        preserveHumanNameAgainstSlug: Boolean(entry.lowPriority),
      });
    }

    if (modelId !== PLUGIN_ENGINE_DEFAULT_MODEL && !entry.isPlugin) {
      mIncoming.push({
        key: modelId,
        modelId,
        displayName,
        iconKind,
        preserveHumanNameAgainstSlug: true,
      });
    }
  }

  const nextPm = mergeIntoBoundedMap(basePm, pmIncoming, MAX_PROVIDER_MODEL_ENTRIES);
  const nextM = mergeIntoBoundedMap(baseM, mIncoming, MAX_BARE_MODEL_ENTRIES);
  const currentCm = baseCm ?? createNullMap<CompactModelDisplay>();
  const mergedCm = mergeIntoBoundedMap(currentCm, cmIncoming, MAX_BARE_MODEL_ENTRIES);
  const nextCm = ownKeys(mergedCm).length > 0 ? mergedCm : undefined;

  return {
    pm: nextPm,
    m: nextM,
    cm: nextCm,
    changed: nextPm !== basePm || nextM !== baseM || !areCompactMapsEqual(baseCm, nextCm),
  };
}

function collectEntriesFromProviders(rawProviders: unknown, out: ExtractedModelEntry[]): void {
  // Records wait in `pendingRunnerMetaRecords` until the catalog is installed, so it is only
  // missing for a direct `extractLocalModelNamesFromRunnerMeta` call, which keeps exact IDs.
  const catalog = modelNameCatalog;
  const parsed = parseProviderListPayload(
    Array.isArray(rawProviders) ? { providers: rawProviders } : rawProviders,
  );
  const exactProviderModels = new Set<string>();

  const pushCatalogModels = (
    provider: ProviderView,
    modelMap: ProviderView['models'] | undefined,
  ) => {
    if (!modelMap || typeof modelMap !== 'object') return;
    const providerId = provider.id.trim();
    if (!providerId) return;
    for (const agent of BUILTIN_AGENTS) {
      const models = modelMap[agent];
      if (!Array.isArray(models)) continue;
      const stripPrefix = provider.routing?.[agent]?.modelIdRewrite?.stripPrefix;
      for (const rawModel of models) {
        if (!rawModel || typeof rawModel !== 'object') continue;
        const m = rawModel as CatalogModel;
        const id = typeof m.id === 'string' ? m.id.trim() : '';
        const name = sanitizeDisplayName(m.name);
        if (!id || !name) continue;
        const iconKind = inferModelIconKind(id, name, providerId, m.group);
        exactProviderModels.add(providerModelKey(providerId, id));
        out.push({
          providerId,
          modelId: id,
          displayName: name,
          iconKind,
          isPlugin: false,
        });
        const aliasIds = new Set<string>();
        const normalizedId = catalog ? catalog.unifiedModelKeyId(id) : id;
        if (normalizedId && normalizedId !== id) aliasIds.add(normalizedId);
        if (stripPrefix && id.startsWith(stripPrefix)) {
          const stripped = id.slice(stripPrefix.length).trim();
          if (stripped && stripped !== id) aliasIds.add(stripped);
        }
        for (const aliasId of aliasIds) {
          const aliasKey = providerModelKey(providerId, aliasId);
          if (!exactProviderModels.has(aliasKey)) {
            out.push({
              providerId,
              modelId: aliasId,
              displayName: name,
              iconKind,
              isPlugin: false,
              lowPriority: true,
            });
          }
        }
      }
    }
  };

  for (const provider of parsed.providers) {
    pushCatalogModels(provider, provider.models);
    if (provider.subscriptionDisplayModels) {
      pushCatalogModels(provider, provider.subscriptionDisplayModels);
    }
  }

  // Re-emit display metadata from `unifiedModelEntries` so the recommended harness's
  // displayName and iconKind always match the live `ModelPicker` (even when a provider gives
  // the same model ID different names across harnesses).
  if (catalog && parsed.providers.length > 0) {
    try {
      const unified = catalog.unifiedModelEntries({
        providers: parsed.providers,
        agents: BUILTIN_AGENTS,
        scope: 'draft',
        includeHiddenProviders: true,
      });
      for (const entry of unified) {
        const displayName = sanitizeDisplayName(entry.displayName);
        if (!displayName) continue;
        const iconKind = inferModelIconKind(
          entry.modelId,
          displayName,
          entry.providerId,
          entry.group,
        );
        const ids = new Set<string>();
        if (entry.modelId.trim()) ids.add(entry.modelId.trim());
        for (const cap of Object.values(entry.capabilities)) {
          if (cap?.wireModelId?.trim()) ids.add(cap.wireModelId.trim());
        }
        for (const id of ids) {
          out.push({
            providerId: entry.providerId,
            modelId: id,
            displayName,
            iconKind,
            isPlugin: false,
          });
        }
      }
    } catch {
      // Partial test fixtures without full routing metadata still retain the raw entries above.
    }
  }
}

function collectEntriesFromPluginEngines(rawEngines: unknown, out: ExtractedModelEntry[]): void {
  const engines = normalizePluginEngines(rawEngines);
  for (const engine of engines) {
    const isAg = isAntigravityEngine({
      ghostId: engine.ghostId,
      providerId: engine.providerId,
      name: engine.name,
    });
    for (const model of pluginEngineModelsOrDefault(engine)) {
      const id = model.id.trim();
      const displayName = sanitizeDisplayName(model.displayName);
      if (!id || !displayName) continue;
      const iconKind: ModelIconKind = isGeminiModel(model)
        ? 'gemini'
        : isAg
          ? 'antigravity'
          : inferModelIconKind(id, displayName, engine.providerId);
      out.push({
        providerId: engine.providerId,
        modelId: id,
        displayName,
        iconKind,
        isPlugin: true,
      });
    }
  }
}

function isRemoteTimestampTrusted(
  domainTs: number | undefined,
  fallbackTs: number | undefined,
  now: number,
): { trusted: boolean; expiresAt?: number } {
  const effective = domainTs ?? fallbackTs;
  if (typeof effective !== 'number' || !Number.isFinite(effective)) {
    return { trusted: true, expiresAt: now + REMOTE_MODEL_NAME_TRUST_TTL_MS };
  }
  const expiresAt = effective + REMOTE_MODEL_NAME_TRUST_TTL_MS;
  return { trusted: now < expiresAt, expiresAt };
}

function buildTrustedRemoteEntry(
  remote: NaraRemoteRunnerCatalog,
  now: number,
): StoredRemoteCatalogModels | null {
  if (!remote || typeof remote !== 'object' || remote.offline === true) return null;
  const provTrust = isRemoteTimestampTrusted(remote.providersFetchedAt, remote.fetchedAt, now);
  const pluginTrust = isRemoteTimestampTrusted(remote.pluginsFetchedAt, remote.fetchedAt, now);

  let pm = createNullMap<CompactModelDisplay>();
  let m = createNullMap<CompactModelDisplay>();
  let pe: number | undefined;
  if (provTrust.trusted && remote.providers !== undefined) {
    const provEntries: ExtractedModelEntry[] = [];
    collectEntriesFromProviders(remote.providers, provEntries);
    if (provEntries.length > 0) {
      const merged = mergeLocalEntries(pm, m, undefined, provEntries);
      pm = merged.pm;
      m = merged.m;
      if (ownKeys(pm).length > 0 || ownKeys(m).length > 0) {
        pe = provTrust.expiresAt;
      }
    }
  }

  let pl = createNullMap<CompactModelDisplay>();
  let ge: number | undefined;
  if (pluginTrust.trusted && Array.isArray(remote.pluginEngines) && remote.pluginEngines.length > 0) {
    const pluginEntries: ExtractedModelEntry[] = [];
    collectEntriesFromPluginEngines(remote.pluginEngines, pluginEntries);
    if (pluginEntries.length > 0) {
      const merged = mergeLocalEntries(pl, createNullMap(), undefined, pluginEntries);
      pl = merged.pm;
      if (ownKeys(pl).length > 0) {
        ge = pluginTrust.expiresAt;
      }
    }
  }

  const hasProv = ownKeys(pm).length > 0 || ownKeys(m).length > 0;
  const hasPl = ownKeys(pl).length > 0;
  if (!hasProv && !hasPl) return null;

  return {
    ...(hasProv && pe !== undefined ? { pe } : {}),
    ...(hasPl && ge !== undefined ? { ge } : {}),
    pm,
    m,
    ...(hasPl ? { pl } : {}),
  };
}

function pruneExpiredRemoteEntry(
  entry: StoredRemoteCatalogModels,
  now: number,
): StoredRemoteCatalogModels | null {
  const keepProv =
    (ownKeys(entry.pm).length > 0 || ownKeys(entry.m).length > 0) &&
    (typeof entry.pe !== 'number' || now < entry.pe);
  const keepPl =
    ownKeys(entry.pl).length > 0 && (typeof entry.ge !== 'number' || now < entry.ge);
  if (!keepProv && !keepPl) return null;
  if (
    keepProv &&
    (keepPl || ownKeys(entry.pl).length === 0) &&
    (ownKeys(entry.pm).length > 0 || ownKeys(entry.m).length > 0)
  ) {
    return entry;
  }
  return {
    ...(keepProv && entry.pe !== undefined ? { pe: entry.pe } : {}),
    ...(keepPl && entry.ge !== undefined ? { ge: entry.ge } : {}),
    pm: keepProv ? entry.pm : createNullMap(),
    m: keepProv ? entry.m : createNullMap(),
    ...(keepPl && entry.pl ? { pl: entry.pl } : {}),
  };
}

function pruneExpiredRemotes(
  remotes: Record<string, StoredRemoteCatalogModels> | undefined,
  now: number,
): Record<string, StoredRemoteCatalogModels> | undefined {
  if (!remotes) return undefined;
  const next = createNullMap<StoredRemoteCatalogModels>();
  let count = 0;
  for (const remoteId of ownKeys(remotes)) {
    const entry = ownGet(remotes, remoteId);
    if (!entry) continue;
    const pruned = pruneExpiredRemoteEntry(entry, now);
    if (!pruned) continue;
    next[remoteId] = pruned;
    count += 1;
  }
  return count > 0 ? next : undefined;
}

function trimDevicesMap(
  devices: Record<string, StoredDeviceModels>,
  pinnedDeviceId: string,
): Record<string, StoredDeviceModels> {
  const keys = ownKeys(devices);
  if (keys.length <= MAX_CACHED_DEVICES) return devices;
  const next = createNullMap<StoredDeviceModels>();
  const otherKeys = keys.filter((k) => k !== pinnedDeviceId);
  const keepCount = Math.max(0, MAX_CACHED_DEVICES - (hasOwn.call(devices, pinnedDeviceId) ? 1 : 0));
  const start = otherKeys.length > keepCount ? otherKeys.length - keepCount : 0;
  for (let i = start; i < otherKeys.length; i += 1) {
    const k = otherKeys[i]!;
    const v = ownGet(devices, k);
    if (v) next[k] = v;
  }
  const pinned = ownGet(devices, pinnedDeviceId);
  if (pinned) next[pinnedDeviceId] = pinned;
  return next;
}

function sliceCompactMapPrefix(
  map: Record<string, CompactModelDisplay>,
  limit: number,
): Record<string, CompactModelDisplay> {
  const keys = ownKeys(map);
  if (keys.length <= limit) return map;
  const next = createNullMap<CompactModelDisplay>();
  for (let i = 0; i < limit; i += 1) {
    const k = keys[i]!;
    const v = ownGet(map, k);
    if (v) next[k] = v;
  }
  return next;
}

/**
 * Enforces an account-wide serialized character cap (`MAX_SERIALIZED_CACHE_CHARS`) before
 * persisting to `localStorage`:
 * 1. Prunes expired remote catalogs across all devices.
 * 2. Evicts remote catalogs on non-pinned devices, then oldest non-pinned devices.
 * 3. Evicts excess remote catalogs on the pinned device, and finally shrinks pinned maps if needed.
 */
function enforceSerializedSizeBudget(
  record: StoredModelNameRecord,
  pinnedDeviceId: string,
  now: number,
  maxChars = MAX_SERIALIZED_CACHE_CHARS,
): { record: StoredModelNameRecord; serialized: string } {
  let current = record;
  let serialized = JSON.stringify(current);
  if (serialized.length <= maxChars) return { record: current, serialized };

  const cloneDevices = (src: Record<string, StoredDeviceModels>) => {
    const out = createNullMap<StoredDeviceModels>();
    for (const id of ownKeys(src)) {
      const dev = ownGet(src, id);
      if (dev) {
        out[id] = {
          pm: dev.pm,
          m: dev.m,
          ...(dev.cm ? { cm: dev.cm } : {}),
          ...(dev.rc ? { rc: dev.rc } : {}),
          ...(dev.r ? { r: dev.r } : {}),
        };
      }
    }
    return out;
  };

  const devices = cloneDevices(current.d);

  // Step 1: Prune expired remote catalogs across all devices.
  for (const id of ownKeys(devices)) {
    const dev = ownGet(devices, id);
    if (!dev?.r) continue;
    const pruned = pruneExpiredRemotes(dev.r, now);
    if (pruned) dev.r = pruned;
    else delete dev.r;
  }
  current = { ...current, d: devices };
  serialized = JSON.stringify(current);
  if (serialized.length <= maxChars) return { record: current, serialized };

  // Step 2: Drop remote catalogs from non-pinned devices (oldest first).
  for (const id of ownKeys(devices)) {
    if (id === pinnedDeviceId) continue;
    const dev = ownGet(devices, id);
    if (!dev?.r) continue;
    delete dev.r;
    serialized = JSON.stringify(current);
    if (serialized.length <= maxChars) return { record: current, serialized };
  }

  // Step 3: Evict oldest non-pinned devices.
  for (const id of ownKeys(devices)) {
    if (id === pinnedDeviceId) continue;
    delete devices[id];
    serialized = JSON.stringify(current);
    if (serialized.length <= maxChars) return { record: current, serialized };
  }

  // Step 4: Drop oldest remote catalogs on the pinned device.
  const pinned = ownGet(devices, pinnedDeviceId);
  if (pinned?.r) {
    const nextRemotes = createNullMap<StoredRemoteCatalogModels>();
    for (const rId of ownKeys(pinned.r)) {
      const rv = ownGet(pinned.r, rId);
      if (rv) nextRemotes[rId] = rv;
    }
    pinned.r = nextRemotes;
    for (const rId of ownKeys(nextRemotes)) {
      delete nextRemotes[rId];
      if (ownKeys(nextRemotes).length === 0) delete pinned.r;
      serialized = JSON.stringify(current);
      if (serialized.length <= maxChars) return { record: current, serialized };
    }
  }

  // Step 5: Deterministically shrink pinned device maps until within budget.
  if (pinned) {
    let cap = Math.max(ownKeys(pinned.pm).length, ownKeys(pinned.m).length, ownKeys(pinned.cm).length);
    while (serialized.length > maxChars && cap > 1) {
      cap = Math.floor(cap / 2);
      pinned.pm = sliceCompactMapPrefix(pinned.pm, cap);
      pinned.m = sliceCompactMapPrefix(pinned.m, cap);
      if (pinned.cm) {
        const shrunkCm = sliceCompactMapPrefix(pinned.cm, cap);
        if (ownKeys(shrunkCm).length > 0) pinned.cm = shrunkCm;
        else delete pinned.cm;
      }
      serialized = JSON.stringify(current);
    }
  }

  return { record: current, serialized };
}

function commitDeviceUpdate(
  accountScope: string | null | undefined,
  deviceId: string,
  updater: (
    prevDevice: StoredDeviceModels | undefined,
    now: number,
  ) => { nextDevice: StoredDeviceModels | undefined; changed: boolean },
  opts?: {
    storage?: StorageWriter | null;
    expectedGenerations?: ModelNameInvalidationGenerations | null;
    now?: number;
  },
): boolean {
  const trimmedDeviceId = deviceId.trim();
  if (!trimmedDeviceId) return false;
  const cacheScope = extractCacheScope(accountScope);
  if (!cacheScope || isCacheScopeSigningOut(cacheScope)) return false;

  const storage = opts?.storage !== undefined ? opts.storage : getDefaultStorage();
  const reader: StorageReader | null = storage?.getItem ? (storage as StorageReader) : null;
  const currentGens = readInvalidationGenerations(cacheScope, reader);
  const expected = opts?.expectedGenerations;
  if (
    expected &&
    (currentGens.scopeGen > expected.scopeGen || currentGens.globalGen > expected.globalGen)
  ) {
    return false;
  }

  const now = opts?.now ?? Date.now();
  const { record: existingRecord, raw: baseRaw } = readCacheRecordWithRaw(cacheScope, reader);
  const stampGens = expected ?? currentGens;
  const baseRecord: StoredModelNameRecord = existingRecord ?? {
    v: 1,
    scopeGen: stampGens.scopeGen,
    globalGen: stampGens.globalGen,
    d: createNullMap<StoredDeviceModels>(),
  };

  const prevDevice = ownGet(baseRecord.d, trimmedDeviceId);
  const { nextDevice, changed } = updater(prevDevice, now);
  if (!changed) return false;

  const nextDevices = createNullMap<StoredDeviceModels>();
  for (const k of ownKeys(baseRecord.d)) {
    const v = ownGet(baseRecord.d, k);
    if (v) nextDevices[k] = v;
  }
  if (nextDevice) {
    nextDevices[trimmedDeviceId] = nextDevice;
  } else {
    delete nextDevices[trimmedDeviceId];
  }

  const candidateRecord: StoredModelNameRecord = {
    v: 1,
    scopeGen: stampGens.scopeGen,
    globalGen: stampGens.globalGen,
    d: trimDevicesMap(nextDevices, trimmedDeviceId),
  };

  const { record: boundedRecord, serialized } = enforceSerializedSizeBudget(
    candidateRecord,
    trimmedDeviceId,
    now,
  );
  if (
    existingRecord &&
    existingRecord.scopeGen === boundedRecord.scopeGen &&
    existingRecord.globalGen === boundedRecord.globalGen &&
    areDevicesMapsEqual(existingRecord.d, boundedRecord.d)
  ) {
    return false;
  }

  const key = `${MODEL_NAME_CACHE_STORAGE_PREFIX}${cacheScope}`;
  let persisted = false;
  if (storage) {
    try {
      storage.setItem(key, serialized);
      parsedSnapshotByKey.set(key, { raw: serialized, record: boundedRecord });
      fallbackMemoryByScope.delete(cacheScope);
      persisted = true;
    } catch {
      // Storage blocked or quota exceeded — retain in-memory update for current tab.
    }
  }
  if (!persisted) {
    fallbackMemoryByScope.set(cacheScope, { record: boundedRecord, baseRaw });
  }
  notifyScopeListeners(cacheScope);
  return true;
}

export function extractLocalModelNamesFromRunnerMeta(
  meta: RunnerMetaResponse | null | undefined,
): ExtractedModelEntry[] {
  if (!meta) return [];
  const entries: ExtractedModelEntry[] = [];

  if (meta.agentCapabilities && typeof meta.agentCapabilities === 'object') {
    for (const snap of Object.values(meta.agentCapabilities)) {
      if (!snap || !Array.isArray(snap.availableModels)) continue;
      for (const m of snap.availableModels) {
        if (!m || typeof m !== 'object') continue;
        const id = typeof m.id === 'string' ? m.id.trim() : '';
        const displayName = sanitizeDisplayName(m.label);
        if (!id || !displayName) continue;
        entries.push({
          providerId: '',
          modelId: id,
          displayName,
          iconKind: inferModelIconKind(id, displayName, ''),
          isPlugin: false,
          isCapability: true,
          lowPriority: true,
        });
      }
    }
  }

  if (meta.providers !== undefined) {
    collectEntriesFromProviders(meta.providers, entries);
  }

  if (Array.isArray(meta.pluginEngines) && meta.pluginEngines.length > 0) {
    collectEntriesFromPluginEngines(meta.pluginEngines, entries);
  }

  return entries;
}

export function recordRunnerMetaModelNames(
  accountScope: string | null | undefined,
  meta: RunnerMetaResponse | null | undefined,
  optsOrStorage?: RecordModelNamesOptions | StorageWriter | null,
): boolean {
  if (!meta) return false;
  const opts: RecordModelNamesOptions =
    optsOrStorage && 'setItem' in optsOrStorage
      ? { storage: optsOrStorage }
      : ((optsOrStorage as RecordModelNamesOptions | null | undefined) ?? {});

  const metaDeviceId = typeof meta.deviceId === 'string' ? meta.deviceId.trim() : '';
  const explicitDeviceId = typeof opts.deviceId === 'string' ? opts.deviceId.trim() : '';
  // Reject mismatched metadata so switching threads/executors never writes runner A's meta into runner B.
  if (metaDeviceId && explicitDeviceId && metaDeviceId !== explicitDeviceId) return false;
  const deviceId = explicitDeviceId || metaDeviceId;
  if (!deviceId) return false;

  if (!modelNameCatalog) {
    if (!accountScope) return false;
    // Pin the record to the invalidation generations of this moment, so a sign-out or cache
    // clear that happens before the replay still rejects it.
    const storage = opts.storage;
    const generationReader =
      storage === undefined
        ? getDefaultStorage()
        : storage && typeof storage.getItem === 'function'
          ? (storage as StorageReader)
          : null;
    pendingRunnerMetaRecords.push({
      accountScope,
      meta,
      opts: {
        ...opts,
        expectedGenerations:
          opts.expectedGenerations ??
          readModelNameInvalidationGenerations(accountScope, generationReader),
      },
    });
    if (pendingRunnerMetaRecords.length > MAX_PENDING_RUNNER_META_RECORDS) {
      pendingRunnerMetaRecords.shift();
    }
    return false;
  }

  const localEntries = extractLocalModelNamesFromRunnerMeta(meta);
  const hasRemoteField = Array.isArray(meta.remoteCatalogs);
  const fromCacheHydration = opts.fromCacheHydration === true;
  const shouldReplaceRemotes = opts.replaceRemoteCatalogs ?? (hasRemoteField && !fromCacheHydration);

  if (localEntries.length === 0 && !shouldReplaceRemotes && !(fromCacheHydration && hasRemoteField)) {
    return false;
  }

  return commitDeviceUpdate(
    accountScope,
    deviceId,
    (prevDevice, now) => {
      const basePm = prevDevice?.pm ?? createNullMap<CompactModelDisplay>();
      const baseM = prevDevice?.m ?? createNullMap<CompactModelDisplay>();
      const mergedLocal = mergeLocalEntries(basePm, baseM, prevDevice?.cm, localEntries);

      let nextRemotes = pruneExpiredRemotes(prevDevice?.r, now);
      let nextRc: true | undefined = prevDevice?.rc;

      const buildFreshRemotes = (preserveOfflineFromPrev: boolean) => {
        const freshRemotes = createNullMap<StoredRemoteCatalogModels>();
        let remoteCount = 0;
        for (const remote of meta.remoteCatalogs ?? []) {
          if (remoteCount >= MAX_REMOTE_CATALOGS_PER_DEVICE) break;
          const remoteId = typeof remote?.deviceId === 'string' ? remote.deviceId.trim() : '';
          if (!remoteId || remoteId === deviceId || hasOwn.call(freshRemotes, remoteId)) continue;
          if (remote.offline === true) {
            // Active share whose host is temporarily offline: preserve existing unexpired
            // display-only labels at their original deadline without renewing trust.
            if (preserveOfflineFromPrev) {
              const prevRemote = ownGet(prevDevice?.r, remoteId);
              const kept = prevRemote ? pruneExpiredRemoteEntry(prevRemote, now) : null;
              if (kept) {
                freshRemotes[remoteId] = kept;
                remoteCount += 1;
              }
            }
            continue;
          }
          const built = buildTrustedRemoteEntry(remote, now);
          if (built) {
            freshRemotes[remoteId] = built;
            remoteCount += 1;
          }
        }
        return remoteCount > 0 ? freshRemotes : undefined;
      };

      if (shouldReplaceRemotes) {
        nextRemotes = buildFreshRemotes(true);
        nextRc = true;
      } else if (fromCacheHydration && hasRemoteField && prevDevice?.rc !== true) {
        // Hydrating from IndexedDB only backfills remote catalogs before any live confirmation.
        nextRemotes = buildFreshRemotes(false);
      }

      const remotesChanged = !areRemoteMapsEqual(prevDevice?.r, nextRemotes);
      const rcChanged = prevDevice?.rc !== nextRc;
      const changed = mergedLocal.changed || remotesChanged || rcChanged;
      if (!changed) {
        return { nextDevice: prevDevice, changed: false };
      }
      if (
        ownKeys(mergedLocal.pm).length === 0 &&
        ownKeys(mergedLocal.m).length === 0 &&
        !mergedLocal.cm &&
        !nextRc &&
        !nextRemotes
      ) {
        return { nextDevice: undefined, changed: Boolean(prevDevice) };
      }
      return {
        changed: true,
        nextDevice: {
          pm: mergedLocal.pm,
          m: mergedLocal.m,
          ...(mergedLocal.cm ? { cm: mergedLocal.cm } : {}),
          ...(nextRc ? { rc: nextRc } : {}),
          ...(nextRemotes ? { r: nextRemotes } : {}),
        },
      };
    },
    opts,
  );
}

export function recordCatalogModelNames(
  accountScope: string | null | undefined,
  catalog: ModelPickerCatalog | null | undefined,
  opts: {
    deviceId: string;
    storage?: StorageWriter | null;
    expectedGenerations?: ModelNameInvalidationGenerations | null;
    now?: number;
  },
): boolean {
  if (!catalog || catalog.allItems.length === 0) return false;
  const deviceId = opts.deviceId.trim();
  if (!deviceId) return false;

  const localEntries: ExtractedModelEntry[] = [];
  for (const item of catalog.allItems) {
    if (item.offline) continue;
    // Only record local models here; remote catalogs carry source trust deadlines via `recordRunnerMetaModelNames`.
    if (normalizeAgentDeviceId(item.agentDeviceId, deviceId)) continue;
    const isPlugin = item.kind === 'plugin' || isPluginEngineProviderId(item.providerId);
    const displayName = sanitizeDisplayName(item.displayName);
    if (!displayName) continue;
    if (item.modelId.trim()) {
      localEntries.push({
        providerId: item.providerId,
        modelId: item.modelId,
        displayName,
        iconKind: item.iconKind,
        isPlugin,
      });
    }
    for (const harness of item.harnesses) {
      if (harness.wireModelId && harness.wireModelId !== item.modelId) {
        localEntries.push({
          providerId: item.providerId,
          modelId: harness.wireModelId,
          displayName,
          iconKind: item.iconKind,
          isPlugin,
        });
      }
    }
  }

  if (localEntries.length === 0) return false;

  return commitDeviceUpdate(
    accountScope,
    deviceId,
    (prevDevice, now) => {
      const basePm = prevDevice?.pm ?? createNullMap<CompactModelDisplay>();
      const baseM = prevDevice?.m ?? createNullMap<CompactModelDisplay>();
      const mergedLocal = mergeLocalEntries(basePm, baseM, prevDevice?.cm, localEntries);
      const nextRemotes = pruneExpiredRemotes(prevDevice?.r, now);
      const remotesChanged = !areRemoteMapsEqual(prevDevice?.r, nextRemotes);
      if (!mergedLocal.changed && !remotesChanged) {
        return { nextDevice: prevDevice, changed: false };
      }
      return {
        changed: true,
        nextDevice: {
          pm: mergedLocal.pm,
          m: mergedLocal.m,
          ...(mergedLocal.cm ? { cm: mergedLocal.cm } : {}),
          ...(prevDevice?.rc ? { rc: prevDevice.rc } : {}),
          ...(nextRemotes ? { r: nextRemotes } : {}),
        },
      };
    },
    opts,
  );
}

export function recordResolvedModelDisplay(
  accountScope: string | null | undefined,
  resolved: ResolvedModelSelection | null | undefined,
  opts: {
    executorId: string;
    storage?: StorageWriter | null;
    expectedGenerations?: ModelNameInvalidationGenerations | null;
    now?: number;
  },
): boolean {
  if (!resolved) return false;
  const executorId = opts.executorId.trim();
  if (!executorId) return false;
  const { item, harness } = resolved;
  const displayName = sanitizeDisplayName(item.displayName);
  if (!displayName) return false;
  const isPlugin = item.kind === 'plugin' || isPluginEngineProviderId(item.providerId);
  const entries: ExtractedModelEntry[] = [];
  if (item.modelId.trim()) {
    entries.push({
      providerId: item.providerId,
      modelId: item.modelId,
      displayName,
      iconKind: item.iconKind,
      isPlugin,
    });
  }
  if (harness.wireModelId && harness.wireModelId !== item.modelId) {
    entries.push({
      providerId: item.providerId,
      modelId: harness.wireModelId,
      displayName,
      iconKind: item.iconKind,
      isPlugin,
    });
  }
  if (entries.length === 0) return false;

  const remoteId = normalizeAgentDeviceId(item.agentDeviceId, executorId);

  return commitDeviceUpdate(
    accountScope,
    executorId,
    (prevDevice, now) => {
      const basePm = prevDevice?.pm ?? createNullMap<CompactModelDisplay>();
      const baseM = prevDevice?.m ?? createNullMap<CompactModelDisplay>();
      const baseRemotes = pruneExpiredRemotes(prevDevice?.r, now);

      if (remoteId) {
        // Only update a remote selection when the exact model is still present in an
        // already-trusted, unexpired remote catalog bucket — never re-insert a removed model
        // or extend its trust deadline without a fresh remote read.
        const prevRemote = ownGet(baseRemotes, remoteId);
        if (!prevRemote) return { nextDevice: prevDevice, changed: false };
        if (isPlugin) {
          if (typeof prevRemote.ge !== 'number' || now >= prevRemote.ge || !prevRemote.pl) {
            return { nextDevice: prevDevice, changed: false };
          }
          const matchingEntries = entries.filter(
            (e) =>
              e.providerId.trim() &&
              hasOwn.call(prevRemote.pl, providerModelKey(e.providerId.trim(), e.modelId.trim())),
          );
          if (matchingEntries.length === 0) return { nextDevice: prevDevice, changed: false };
          const mergedPl = mergeLocalEntries(
            prevRemote.pl,
            createNullMap(),
            undefined,
            matchingEntries,
          );
          if (!mergedPl.changed) return { nextDevice: prevDevice, changed: false };
          const updatedRemotes = createNullMap<StoredRemoteCatalogModels>();
          for (const k of ownKeys(baseRemotes)) {
            const v = ownGet(baseRemotes, k);
            if (v) updatedRemotes[k] = v;
          }
          updatedRemotes[remoteId] = {
            ...prevRemote,
            pl: mergedPl.pm,
          };
          return {
            changed: true,
            nextDevice: {
              pm: basePm,
              m: baseM,
              ...(prevDevice?.cm ? { cm: prevDevice.cm } : {}),
              ...(prevDevice?.rc ? { rc: prevDevice.rc } : {}),
              r: updatedRemotes,
            },
          };
        }

        if (typeof prevRemote.pe !== 'number' || now >= prevRemote.pe) {
          return { nextDevice: prevDevice, changed: false };
        }
        const matchingEntries = entries.filter(
          (e) =>
            e.providerId.trim() &&
            hasOwn.call(prevRemote.pm, providerModelKey(e.providerId.trim(), e.modelId.trim())),
        );
        if (matchingEntries.length === 0) return { nextDevice: prevDevice, changed: false };
        const mergedProv = mergeLocalEntries(prevRemote.pm, prevRemote.m, undefined, matchingEntries);
        if (!mergedProv.changed) return { nextDevice: prevDevice, changed: false };
        const updatedRemotes = createNullMap<StoredRemoteCatalogModels>();
        for (const k of ownKeys(baseRemotes)) {
          const v = ownGet(baseRemotes, k);
          if (v) updatedRemotes[k] = v;
        }
        updatedRemotes[remoteId] = {
          ...prevRemote,
          pm: mergedProv.pm,
          m: mergedProv.m,
        };
        return {
          changed: true,
          nextDevice: {
            pm: basePm,
            m: baseM,
            ...(prevDevice?.cm ? { cm: prevDevice.cm } : {}),
            ...(prevDevice?.rc ? { rc: prevDevice.rc } : {}),
            r: updatedRemotes,
          },
        };
      }

      const mergedLocal = mergeLocalEntries(basePm, baseM, prevDevice?.cm, entries);
      const remotesChanged = !areRemoteMapsEqual(prevDevice?.r, baseRemotes);
      if (!mergedLocal.changed && !remotesChanged) {
        return { nextDevice: prevDevice, changed: false };
      }
      return {
        changed: true,
        nextDevice: {
          pm: mergedLocal.pm,
          m: mergedLocal.m,
          ...(mergedLocal.cm ? { cm: mergedLocal.cm } : {}),
          ...(prevDevice?.rc ? { rc: prevDevice.rc } : {}),
          ...(baseRemotes ? { r: baseRemotes } : {}),
        },
      };
    },
    opts,
  );
}

function lookupLocalDeviceBucket(
  deviceBucket: StoredDeviceModels,
  providerId: string,
  candidates: readonly string[],
  isPlugin: boolean,
): CachedModelDisplay | null {
  if (providerId) {
    for (const candidate of candidates) {
      const hit = ownGet(deviceBucket.pm, providerModelKey(providerId, candidate));
      if (hit) return { displayName: hit[0], iconKind: hit[1] };
    }
    // When a route names an explicit provider that misses, never substitute another provider's
    // label; only fall back to provider-neutral agent capability labels (if any).
    if (!isPlugin && deviceBucket.cm) {
      for (const candidate of candidates) {
        if (candidate === PLUGIN_ENGINE_DEFAULT_MODEL) continue;
        const hit = ownGet(deviceBucket.cm, candidate);
        if (hit) return { displayName: hit[0], iconKind: hit[1] };
      }
    }
    return null;
  }

  if (!isPlugin) {
    for (const candidate of candidates) {
      if (candidate === PLUGIN_ENGINE_DEFAULT_MODEL) continue;
      const hit = ownGet(deviceBucket.m, candidate);
      if (hit) return { displayName: hit[0], iconKind: hit[1] };
    }
    if (deviceBucket.cm) {
      for (const candidate of candidates) {
        if (candidate === PLUGIN_ENGINE_DEFAULT_MODEL) continue;
        const hit = ownGet(deviceBucket.cm, candidate);
        if (hit) return { displayName: hit[0], iconKind: hit[1] };
      }
    }
  }
  return null;
}

function lookupRemoteBucket(
  remoteBucket: StoredRemoteCatalogModels,
  providerId: string,
  candidates: readonly string[],
  isPlugin: boolean,
  now: number,
): CachedModelDisplay | null {
  if (isPlugin) {
    if (typeof remoteBucket.ge === 'number' && now >= remoteBucket.ge) return null;
    if (!providerId || !remoteBucket.pl) return null;
    for (const candidate of candidates) {
      const hit = ownGet(remoteBucket.pl, providerModelKey(providerId, candidate));
      if (hit) {
        return {
          displayName: hit[0],
          iconKind: hit[1],
          ...(remoteBucket.ge !== undefined ? { expiresAt: remoteBucket.ge } : {}),
        };
      }
    }
    return null;
  }

  if (typeof remoteBucket.pe === 'number' && now >= remoteBucket.pe) return null;
  if (providerId) {
    for (const candidate of candidates) {
      const hit = ownGet(remoteBucket.pm, providerModelKey(providerId, candidate));
      if (hit) {
        return {
          displayName: hit[0],
          iconKind: hit[1],
          ...(remoteBucket.pe !== undefined ? { expiresAt: remoteBucket.pe } : {}),
        };
      }
    }
    return null;
  }

  for (const candidate of candidates) {
    if (candidate === PLUGIN_ENGINE_DEFAULT_MODEL) continue;
    const hit = ownGet(remoteBucket.m, candidate);
    if (hit) {
      return {
        displayName: hit[0],
        iconKind: hit[1],
        ...(remoteBucket.pe !== undefined ? { expiresAt: remoteBucket.pe } : {}),
      };
    }
  }
  return null;
}

export function resolveCachedModelDisplay(
  accountScope: string | null | undefined,
  route: ThreadModelRoute | null | undefined,
  optsOrStorage?: ResolveCachedModelDisplayOptions | StorageReader | null,
): CachedModelDisplay | null {
  if (!route) return null;
  const model = typeof route.model === 'string' ? route.model.trim() : '';
  if (!model) return null;
  const cacheScope = extractCacheScope(accountScope);
  if (!cacheScope) return null;

  const opts: ResolveCachedModelDisplayOptions =
    optsOrStorage && 'getItem' in optsOrStorage
      ? { storage: optsOrStorage }
      : ((optsOrStorage as ResolveCachedModelDisplayOptions | null | undefined) ?? {});

  const storage = opts.storage !== undefined ? opts.storage : getDefaultStorage();
  const now = opts.now ?? Date.now();
  const { record } = readCacheRecordWithRaw(cacheScope, storage);
  if (!record) return null;

  const providerId = typeof route.providerId === 'string' ? route.providerId.trim() : '';
  const isPlugin =
    isPluginEngineProviderId(providerId) ||
    normalizeAgentKindToHarness(route.agentKind) === 'acp';
  // Without the catalog only the exact ID can match; the UI bundle installs it before rendering.
  const candidates =
    isPlugin || !modelNameCatalog ? [model] : modelNameCatalog.catalogModelIdCandidates(model);

  const executorId = typeof opts.executorId === 'string' ? opts.executorId.trim() : '';
  const remoteDeviceId = normalizeAgentDeviceId(route.agentDeviceId, executorId || null);

  if (executorId) {
    const deviceBucket = ownGet(record.d, executorId);
    if (!deviceBucket) return null;
    if (remoteDeviceId) {
      const remoteBucket = ownGet(deviceBucket.r, remoteDeviceId);
      if (!remoteBucket) return null;
      return lookupRemoteBucket(remoteBucket, providerId, candidates, isPlugin, now);
    }
    return lookupLocalDeviceBucket(deviceBucket, providerId, candidates, isPlugin);
  }

  for (const deviceId of ownKeys(record.d)) {
    const deviceBucket = ownGet(record.d, deviceId);
    if (!deviceBucket) continue;
    if (remoteDeviceId) {
      const remoteBucket = ownGet(deviceBucket.r, remoteDeviceId);
      if (!remoteBucket) continue;
      const hit = lookupRemoteBucket(remoteBucket, providerId, candidates, isPlugin, now);
      if (hit) return hit;
    } else {
      const hit = lookupLocalDeviceBucket(deviceBucket, providerId, candidates, isPlugin);
      if (hit) return hit;
    }
  }
  return null;
}

export function clearScopedModelNameCache(
  accountScope: string | null | undefined,
  storage: StorageClearer | null = getDefaultStorage(),
  opts?: { onlyIfStale?: boolean },
): void {
  const cacheScope = extractCacheScope(accountScope);
  if (!cacheScope) return;
  const key = `${MODEL_NAME_CACHE_STORAGE_PREFIX}${cacheScope}`;
  let removed = false;

  const mem = fallbackMemoryByScope.get(cacheScope);
  if (mem && (!opts?.onlyIfStale || isRecordStale(mem.record, cacheScope, storage))) {
    fallbackMemoryByScope.delete(cacheScope);
    removed = true;
  }

  if (storage) {
    try {
      const raw = storage.getItem(key);
      if (raw !== null) {
        const shouldRemove =
          !opts?.onlyIfStale ||
          (() => {
            const parsed = parseStoredRecord(raw);
            return !parsed || isRecordStale(parsed, cacheScope, storage);
          })();
        if (shouldRemove) {
          storage.removeItem(key);
          parsedSnapshotByKey.delete(key);
          removed = true;
        }
      } else {
        parsedSnapshotByKey.delete(key);
      }
    } catch {
      // ignore storage errors
    }
  }

  if (removed) {
    notifyScopeListeners(cacheScope);
  }
}

export function clearAllScopedModelNameCache(
  storage: StorageClearer | null = getDefaultStorage(),
  opts?: { onlyIfStale?: boolean },
): void {
  let removedAny = false;
  for (const [scope, mem] of [...fallbackMemoryByScope.entries()]) {
    if (!opts?.onlyIfStale || isRecordStale(mem.record, scope, storage)) {
      fallbackMemoryByScope.delete(scope);
      removedAny = true;
    }
  }
  if (storage) {
    try {
      const keysToRemove: string[] = [];
      for (let i = 0; i < storage.length; i += 1) {
        const k = storage.key(i);
        if (k !== null && k.startsWith(MODEL_NAME_CACHE_STORAGE_PREFIX)) {
          if (opts?.onlyIfStale) {
            const scopePart = k.slice(MODEL_NAME_CACHE_STORAGE_PREFIX.length);
            const parsed = parseStoredRecord(readStorageValue(storage, k));
            if (parsed && !isRecordStale(parsed, extractCacheScope(scopePart), storage)) {
              continue;
            }
          }
          keysToRemove.push(k);
        }
      }
      for (const k of keysToRemove) {
        storage.removeItem(k);
        parsedSnapshotByKey.delete(k);
        removedAny = true;
      }
    } catch {
      // ignore storage errors
    }
  }
  if (removedAny) {
    notifyAllListeners();
  }
}
