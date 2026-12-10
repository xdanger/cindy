import {
  PLUGIN_ENGINE_DEFAULT_MODEL,
  isPluginEngineProviderId,
  normalizeAgentDeviceId,
  normalizeAgentKindToHarness,
  type ModelPickerCatalog,
  type ResolvedModelSelection,
  type ThreadModelRoute,
} from '../modelPickerPure';
import { ownGet, ownKeys } from '../record';
import {
  createScopeSignOutTracker,
  extractCacheScope,
  getDefaultLocalStorage,
  readInvalidationGenerations,
  readStorageItem,
  type StorageClearer,
  type StorageReader,
  type StorageWriter,
} from '../scopedStorage';
import type { RunnerMetaResponse } from '../types';
import {
  applyCatalogDeviceUpdate,
  applyResolvedModelDeviceUpdate,
  applyRunnerMetaDeviceUpdate,
  extractCatalogModelEntries,
  extractLocalModelNamesWithCatalog,
  extractResolvedModelEntries,
} from './ingest';
import { areDevicesMapsEqual, cloneNullMap, trimDevicesMap } from './maps';
import {
  cacheStorageKeyForScope,
  enforceSerializedSizeBudget,
  isRecordStale,
  parseStoredRecord,
  readModelNameInvalidationGenerations,
} from './storage';
import {
  MAX_PENDING_RUNNER_META_RECORDS,
  MODEL_NAME_CACHE_STORAGE_PREFIX,
  createEmptyModelNameRecord,
  providerModelKey,
  type CachedModelDisplay,
  type CompactModelDisplay,
  type DeviceUpdateResult,
  type ExtractedModelEntry,
  type MemoryFallbackEntry,
  type ModelNameCatalog,
  type ModelNameInvalidationGenerations,
  type ParsedCacheSnapshot,
  type PendingRunnerMetaRecord,
  type RecordModelNamesOptions,
  type ResolveCachedModelDisplayOptions,
  type StoredDeviceModels,
  type StoredModelNameRecord,
  type StoredRemoteCatalogModels,
} from './types';

let modelNameCatalog: ModelNameCatalog | null = null;
const pendingRunnerMetaRecords: PendingRunnerMetaRecord[] = [];
const parsedSnapshotByKey = new Map<string, ParsedCacheSnapshot>();
const fallbackMemoryByScope = new Map<string, MemoryFallbackEntry>();
const signOutTracker = createScopeSignOutTracker();
const listenersByScope = new Map<string, Set<() => void>>();

export function installModelNameCatalog(catalog: ModelNameCatalog): void {
  modelNameCatalog = catalog;
  for (const pending of pendingRunnerMetaRecords.splice(0)) {
    recordRunnerMetaModelNames(pending.accountScope, pending.meta, pending.opts);
  }
}

export function beginModelNameCacheSignOut(accountScope: string | null | undefined): void {
  signOutTracker.begin(accountScope);
}

export function endModelNameCacheSignOut(accountScope: string | null | undefined): void {
  signOutTracker.end(accountScope);
}

function notifyScopeListeners(cacheScope: string): void {
  const listeners = listenersByScope.get(cacheScope);
  if (!listeners || listeners.size === 0) return;
  for (const listener of [...listeners]) {
    try {
      listener();
    } catch {}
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

function readCacheRecordWithRaw(
  cacheScope: string,
  storage: StorageReader | null,
): { record: StoredModelNameRecord | null; raw: string | null; storageReadable: boolean } {
  const key = cacheStorageKeyForScope(cacheScope);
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

function commitDeviceUpdate(
  accountScope: string | null | undefined,
  deviceId: string,
  updater: (prevDevice: StoredDeviceModels | undefined, now: number) => DeviceUpdateResult,
  opts?: {
    storage?: StorageWriter | null;
    expectedGenerations?: ModelNameInvalidationGenerations | null;
    now?: number;
  },
): boolean {
  const trimmedDeviceId = deviceId.trim();
  if (!trimmedDeviceId) return false;
  const cacheScope = extractCacheScope(accountScope);
  if (!cacheScope || signOutTracker.isSigningOut(cacheScope)) return false;

  const storage = opts?.storage !== undefined ? opts.storage : getDefaultLocalStorage();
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
  const baseRecord =
    existingRecord ?? createEmptyModelNameRecord(stampGens.scopeGen, stampGens.globalGen);

  const prevDevice = ownGet(baseRecord.d, trimmedDeviceId);
  const { nextDevice, changed } = updater(prevDevice, now);
  if (!changed) return false;

  const nextDevices = cloneNullMap(baseRecord.d);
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

  const key = cacheStorageKeyForScope(cacheScope);
  let persisted = false;
  if (storage) {
    try {
      storage.setItem(key, serialized);
      parsedSnapshotByKey.set(key, { raw: serialized, record: boundedRecord });
      fallbackMemoryByScope.delete(cacheScope);
      persisted = true;
    } catch {}
  }
  if (!persisted) {
    fallbackMemoryByScope.set(cacheScope, { record: boundedRecord, baseRaw });
  }
  notifyScopeListeners(cacheScope);
  return true;
}

function enqueuePendingRunnerMeta(
  accountScope: string,
  meta: RunnerMetaResponse,
  opts: RecordModelNamesOptions,
): void {
  const storage = opts.storage;
  const generationReader =
    storage === undefined
      ? getDefaultLocalStorage()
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
}

export function extractLocalModelNamesFromRunnerMeta(
  meta: RunnerMetaResponse | null | undefined,
): ExtractedModelEntry[] {
  return extractLocalModelNamesWithCatalog(meta, modelNameCatalog);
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
  if (metaDeviceId && explicitDeviceId && metaDeviceId !== explicitDeviceId) return false;
  const deviceId = explicitDeviceId || metaDeviceId;
  if (!deviceId) return false;

  if (!modelNameCatalog) {
    if (!accountScope) return false;
    enqueuePendingRunnerMeta(accountScope, meta, opts);
    return false;
  }

  const catalog = modelNameCatalog;
  const localEntries = extractLocalModelNamesWithCatalog(meta, catalog);
  const hasRemoteField = Array.isArray(meta.remoteCatalogs);
  const fromCacheHydration = opts.fromCacheHydration === true;
  const shouldReplaceRemotes = opts.replaceRemoteCatalogs ?? (hasRemoteField && !fromCacheHydration);

  if (localEntries.length === 0 && !shouldReplaceRemotes && !(fromCacheHydration && hasRemoteField)) {
    return false;
  }

  return commitDeviceUpdate(
    accountScope,
    deviceId,
    (prevDevice, now) =>
      applyRunnerMetaDeviceUpdate(
        prevDevice,
        deviceId,
        meta,
        localEntries,
        { hasRemoteField, fromCacheHydration, shouldReplaceRemotes },
        catalog,
        now,
      ),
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

  const localEntries = extractCatalogModelEntries(catalog, deviceId);
  if (localEntries.length === 0) return false;

  return commitDeviceUpdate(
    accountScope,
    deviceId,
    (prevDevice, now) => applyCatalogDeviceUpdate(prevDevice, localEntries, now),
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

  const { entries, isPlugin } = extractResolvedModelEntries(resolved);
  if (entries.length === 0) return false;

  const remoteId = normalizeAgentDeviceId(resolved.item.agentDeviceId, executorId);

  return commitDeviceUpdate(
    accountScope,
    executorId,
    (prevDevice, now) => applyResolvedModelDeviceUpdate(prevDevice, remoteId, isPlugin, entries, now),
    opts,
  );
}

function findCompactCandidate(
  map: Record<string, CompactModelDisplay> | undefined,
  candidates: readonly string[],
  providerId: string,
  expiresAt?: number,
): CachedModelDisplay | null {
  if (!map) return null;
  for (const candidate of candidates) {
    if (!providerId && candidate === PLUGIN_ENGINE_DEFAULT_MODEL) continue;
    const key = providerId ? providerModelKey(providerId, candidate) : candidate;
    const hit = ownGet(map, key);
    if (hit) {
      return {
        displayName: hit[0],
        iconKind: hit[1],
        ...(expiresAt !== undefined ? { expiresAt } : {}),
      };
    }
  }
  return null;
}

function lookupLocalDeviceBucket(
  deviceBucket: StoredDeviceModels,
  providerId: string,
  candidates: readonly string[],
  isPlugin: boolean,
): CachedModelDisplay | null {
  if (providerId) {
    return (
      findCompactCandidate(deviceBucket.pm, candidates, providerId) ??
      (!isPlugin ? findCompactCandidate(deviceBucket.cm, candidates, '') : null)
    );
  }
  if (!isPlugin) {
    return (
      findCompactCandidate(deviceBucket.m, candidates, '') ??
      findCompactCandidate(deviceBucket.cm, candidates, '')
    );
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
    if (!providerId) return null;
    return findCompactCandidate(remoteBucket.pl, candidates, providerId, remoteBucket.ge);
  }
  if (typeof remoteBucket.pe === 'number' && now >= remoteBucket.pe) return null;
  if (providerId) {
    return findCompactCandidate(remoteBucket.pm, candidates, providerId, remoteBucket.pe);
  }
  return findCompactCandidate(remoteBucket.m, candidates, '', remoteBucket.pe);
}

function lookupDeviceBucket(
  deviceBucket: StoredDeviceModels,
  remoteDeviceId: string | null,
  providerId: string,
  candidates: readonly string[],
  isPlugin: boolean,
  now: number,
): CachedModelDisplay | null {
  if (remoteDeviceId) {
    const remoteBucket = ownGet(deviceBucket.r, remoteDeviceId);
    if (!remoteBucket) return null;
    return lookupRemoteBucket(remoteBucket, providerId, candidates, isPlugin, now);
  }
  return lookupLocalDeviceBucket(deviceBucket, providerId, candidates, isPlugin);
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

  const storage = opts.storage !== undefined ? opts.storage : getDefaultLocalStorage();
  const now = opts.now ?? Date.now();
  const { record } = readCacheRecordWithRaw(cacheScope, storage);
  if (!record) return null;

  const providerId = typeof route.providerId === 'string' ? route.providerId.trim() : '';
  const isPlugin =
    isPluginEngineProviderId(providerId) ||
    normalizeAgentKindToHarness(route.agentKind) === 'acp';
  const candidates =
    isPlugin || !modelNameCatalog ? [model] : modelNameCatalog.catalogModelIdCandidates(model);

  const executorId = typeof opts.executorId === 'string' ? opts.executorId.trim() : '';
  const remoteDeviceId = normalizeAgentDeviceId(route.agentDeviceId, executorId || null);

  if (executorId) {
    const deviceBucket = ownGet(record.d, executorId);
    return deviceBucket
      ? lookupDeviceBucket(deviceBucket, remoteDeviceId, providerId, candidates, isPlugin, now)
      : null;
  }

  for (const deviceId of ownKeys(record.d)) {
    const deviceBucket = ownGet(record.d, deviceId);
    if (!deviceBucket) continue;
    const hit = lookupDeviceBucket(
      deviceBucket,
      remoteDeviceId,
      providerId,
      candidates,
      isPlugin,
      now,
    );
    if (hit) return hit;
  }
  return null;
}

export function clearScopedModelNameCache(
  accountScope: string | null | undefined,
  storage: StorageClearer | null = getDefaultLocalStorage(),
  opts?: { onlyIfStale?: boolean },
): void {
  const cacheScope = extractCacheScope(accountScope);
  if (!cacheScope) return;
  const key = cacheStorageKeyForScope(cacheScope);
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
    } catch {}
  }

  if (removed) {
    notifyScopeListeners(cacheScope);
  }
}

export function clearAllScopedModelNameCache(
  storage: StorageClearer | null = getDefaultLocalStorage(),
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
        const key = storage.key(i);
        if (key !== null && key.startsWith(MODEL_NAME_CACHE_STORAGE_PREFIX)) {
          if (opts?.onlyIfStale) {
            const scopePart = key.slice(MODEL_NAME_CACHE_STORAGE_PREFIX.length);
            const parsed = parseStoredRecord(readStorageItem(storage, key));
            if (parsed && !isRecordStale(parsed, extractCacheScope(scopePart), storage)) {
              continue;
            }
          }
          keysToRemove.push(key);
        }
      }
      for (const key of keysToRemove) {
        storage.removeItem(key);
        parsedSnapshotByKey.delete(key);
        removedAny = true;
      }
    } catch {}
  }
  if (removedAny) {
    notifyAllListeners();
  }
}
