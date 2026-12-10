import { asRecord, createNullMap, isRecord, ownGet, ownKeys } from '../record';
import {
  CACHE_INVALIDATION_STORAGE_KEY,
  extractCacheScope,
  getDefaultLocalStorage,
  readInvalidationGenerations,
  type StorageReader,
} from '../scopedStorage';
import {
  buildStoredDeviceModels,
  cloneDevicesMap,
  cloneNullMap,
  hasEntries,
  isDeviceModelsEmpty,
  pruneExpiredRemotes,
  sliceCompactMapPrefix,
} from './maps';
import {
  MAX_BARE_MODEL_ENTRIES,
  MAX_CACHED_DEVICES,
  MAX_PROVIDER_MODEL_ENTRIES,
  MAX_REMOTE_CATALOGS_PER_DEVICE,
  MAX_SERIALIZED_CACHE_CHARS,
  MODEL_NAME_CACHE_STORAGE_PREFIX,
  sanitizeDisplayName,
  sanitizeIconKind,
  sanitizePositiveNumber,
  type CompactModelDisplay,
  type ModelNameInvalidationGenerations,
  type StoredDeviceModels,
  type StoredModelNameRecord,
  type StoredRemoteCatalogModels,
} from './types';

export function cacheStorageKeyForScope(cacheScope: string): string {
  return `${MODEL_NAME_CACHE_STORAGE_PREFIX}${cacheScope}`;
}

export function modelNameCacheStorageKey(accountScope: string | null | undefined): string | null {
  const cacheScope = extractCacheScope(accountScope);
  return cacheScope ? cacheStorageKeyForScope(cacheScope) : null;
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

export function readModelNameInvalidationGenerations(
  accountScope: string | null | undefined,
  storage: StorageReader | null = getDefaultLocalStorage(),
): ModelNameInvalidationGenerations {
  return readInvalidationGenerations(extractCacheScope(accountScope), storage);
}

export function isRecordStale(
  record: StoredModelNameRecord,
  cacheScope: string | null,
  storage: StorageReader | null,
): boolean {
  const current = readInvalidationGenerations(cacheScope, storage);
  return current.scopeGen > record.scopeGen || current.globalGen > record.globalGen;
}

function sanitizeNonNegativeGeneration(raw: unknown): number {
  return typeof raw === 'number' && Number.isFinite(raw) && raw >= 0 ? raw : 0;
}

function sanitizeTrimmedRecordMap<T>(
  raw: unknown,
  maxEntries: number,
  sanitizeValue: (value: unknown) => T | null,
): Record<string, T> {
  const out = createNullMap<T>();
  if (!isRecord(raw)) return out;
  const entries = Object.entries(raw);
  const limit = Math.min(entries.length, maxEntries);
  for (let i = 0; i < limit; i += 1) {
    const [rawKey, rawValue] = entries[i]!;
    const trimmedKey = rawKey.trim();
    if (!trimmedKey) continue;
    const sanitized = sanitizeValue(rawValue);
    if (sanitized !== null) out[trimmedKey] = sanitized;
  }
  return out;
}

function sanitizeCompactMap(raw: unknown, maxEntries: number): Record<string, CompactModelDisplay> {
  const out = createNullMap<CompactModelDisplay>();
  if (!isRecord(raw)) return out;
  const entries = Object.entries(raw);
  const limit = Math.min(entries.length, maxEntries);
  for (let i = 0; i < limit; i += 1) {
    const [key, value] = entries[i]!;
    if (!key || !Array.isArray(value) || value.length < 1) continue;
    const displayName = sanitizeDisplayName(value[0]);
    if (!displayName) continue;
    out[key] = [displayName, sanitizeIconKind(value[1])];
  }
  return out;
}

function sanitizeRemoteCatalogModels(raw: unknown): StoredRemoteCatalogModels | null {
  const obj = asRecord(raw);
  if (!obj) return null;
  const pe = sanitizePositiveNumber(ownGet(obj, 'pe'));
  const ge = sanitizePositiveNumber(ownGet(obj, 'ge'));
  const pm = sanitizeCompactMap(ownGet(obj, 'pm'), MAX_PROVIDER_MODEL_ENTRIES);
  const m = sanitizeCompactMap(ownGet(obj, 'm'), MAX_BARE_MODEL_ENTRIES);
  const pl = sanitizeCompactMap(ownGet(obj, 'pl'), MAX_PROVIDER_MODEL_ENTRIES);
  const hasPl = hasEntries(pl);
  if (!hasEntries(pm) && !hasEntries(m) && !hasPl) return null;
  return {
    ...(pe !== undefined ? { pe } : {}),
    ...(ge !== undefined ? { ge } : {}),
    pm,
    m,
    ...(hasPl ? { pl } : {}),
  };
}

function sanitizeDeviceModels(raw: unknown): StoredDeviceModels | null {
  const obj = asRecord(raw);
  if (!obj) return null;
  const pm = sanitizeCompactMap(ownGet(obj, 'pm'), MAX_PROVIDER_MODEL_ENTRIES);
  const m = sanitizeCompactMap(ownGet(obj, 'm'), MAX_BARE_MODEL_ENTRIES);
  const rawCm = sanitizeCompactMap(ownGet(obj, 'cm'), MAX_BARE_MODEL_ENTRIES);
  const cm = hasEntries(rawCm) ? rawCm : undefined;
  const rawRemotes = sanitizeTrimmedRecordMap(
    ownGet(obj, 'r'),
    MAX_REMOTE_CATALOGS_PER_DEVICE,
    sanitizeRemoteCatalogModels,
  );
  const r = hasEntries(rawRemotes) ? rawRemotes : undefined;
  const rc = ownGet(obj, 'rc') === true ? (true as const) : undefined;
  const candidate = { pm, m, cm, rc, r };
  if (isDeviceModelsEmpty(candidate)) return null;
  return buildStoredDeviceModels(candidate);
}

export function parseStoredRecord(raw: string | null): StoredModelNameRecord | null {
  if (!raw) return null;
  try {
    const rec = asRecord(JSON.parse(raw));
    if (!rec || ownGet(rec, 'v') !== 1) return null;
    const d = sanitizeTrimmedRecordMap(ownGet(rec, 'd'), MAX_CACHED_DEVICES, sanitizeDeviceModels);
    return {
      v: 1,
      scopeGen: sanitizeNonNegativeGeneration(ownGet(rec, 'scopeGen')),
      globalGen: sanitizeNonNegativeGeneration(ownGet(rec, 'globalGen')),
      d,
    };
  } catch {
    return null;
  }
}

function pruneAllDevicesExpiredRemotes(
  devices: Record<string, StoredDeviceModels>,
  now: number,
): void {
  for (const id of ownKeys(devices)) {
    const dev = ownGet(devices, id);
    if (!dev?.r) continue;
    const pruned = pruneExpiredRemotes(dev.r, now);
    if (pruned) dev.r = pruned;
    else delete dev.r;
  }
}

function dropNonPinnedDeviceRemotes(
  current: StoredModelNameRecord,
  devices: Record<string, StoredDeviceModels>,
  pinnedDeviceId: string,
  maxChars: number,
  serialized: string,
): string {
  let latest = serialized;
  for (const id of ownKeys(devices)) {
    if (id === pinnedDeviceId) continue;
    const dev = ownGet(devices, id);
    if (!dev?.r) continue;
    delete dev.r;
    latest = JSON.stringify(current);
    if (latest.length <= maxChars) return latest;
  }
  return latest;
}

function evictNonPinnedDevices(
  current: StoredModelNameRecord,
  devices: Record<string, StoredDeviceModels>,
  pinnedDeviceId: string,
  maxChars: number,
  serialized: string,
): string {
  let latest = serialized;
  for (const id of ownKeys(devices)) {
    if (id === pinnedDeviceId) continue;
    delete devices[id];
    latest = JSON.stringify(current);
    if (latest.length <= maxChars) return latest;
  }
  return latest;
}

function dropPinnedDeviceRemotes(
  current: StoredModelNameRecord,
  pinned: StoredDeviceModels,
  maxChars: number,
  serialized: string,
): string {
  if (!pinned.r) return serialized;
  let latest = serialized;
  const nextRemotes = cloneNullMap(pinned.r);
  pinned.r = nextRemotes;
  for (const remoteId of ownKeys(nextRemotes)) {
    delete nextRemotes[remoteId];
    if (!hasEntries(nextRemotes)) delete pinned.r;
    latest = JSON.stringify(current);
    if (latest.length <= maxChars) return latest;
  }
  return latest;
}

function shrinkPinnedDeviceMaps(
  current: StoredModelNameRecord,
  pinned: StoredDeviceModels,
  maxChars: number,
  serialized: string,
): string {
  let latest = serialized;
  let cap = Math.max(ownKeys(pinned.pm).length, ownKeys(pinned.m).length, ownKeys(pinned.cm).length);
  while (latest.length > maxChars && cap > 1) {
    cap = Math.floor(cap / 2);
    pinned.pm = sliceCompactMapPrefix(pinned.pm, cap);
    pinned.m = sliceCompactMapPrefix(pinned.m, cap);
    if (pinned.cm) {
      const shrunkCm = sliceCompactMapPrefix(pinned.cm, cap);
      if (hasEntries(shrunkCm)) pinned.cm = shrunkCm;
      else delete pinned.cm;
    }
    latest = JSON.stringify(current);
  }
  return latest;
}

export function enforceSerializedSizeBudget(
  record: StoredModelNameRecord,
  pinnedDeviceId: string,
  now: number,
  maxChars = MAX_SERIALIZED_CACHE_CHARS,
): { record: StoredModelNameRecord; serialized: string } {
  let serialized = JSON.stringify(record);
  if (serialized.length <= maxChars) return { record, serialized };

  const devices = cloneDevicesMap(record.d);
  pruneAllDevicesExpiredRemotes(devices, now);
  const current: StoredModelNameRecord = { ...record, d: devices };
  serialized = JSON.stringify(current);
  if (serialized.length <= maxChars) return { record: current, serialized };

  serialized = dropNonPinnedDeviceRemotes(current, devices, pinnedDeviceId, maxChars, serialized);
  if (serialized.length <= maxChars) return { record: current, serialized };

  serialized = evictNonPinnedDevices(current, devices, pinnedDeviceId, maxChars, serialized);
  if (serialized.length <= maxChars) return { record: current, serialized };

  const pinned = ownGet(devices, pinnedDeviceId);
  if (pinned) {
    serialized = dropPinnedDeviceRemotes(current, pinned, maxChars, serialized);
    if (serialized.length <= maxChars) return { record: current, serialized };

    serialized = shrinkPinnedDeviceMaps(current, pinned, maxChars, serialized);
  }

  return { record: current, serialized };
}
