import { PLUGIN_ENGINE_DEFAULT_MODEL } from '../modelPickerPure';
import { createNullMap, hasOwn, ownGet, ownKeys } from '../record';
import {
  MAX_BARE_MODEL_ENTRIES,
  MAX_CACHED_DEVICES,
  MAX_PROVIDER_MODEL_ENTRIES,
  providerModelKey,
  sanitizeDisplayName,
  sanitizeIconKind,
  type BoundedMapIncomingItem,
  type CompactModelDisplay,
  type ExtractedModelEntry,
  type MergedLocalEntries,
  type StoredDeviceModels,
  type StoredRemoteCatalogModels,
} from './types';

export function hasEntries(map: Record<string, unknown> | undefined): boolean {
  return ownKeys(map).length > 0;
}

export function cloneNullMap<T>(src: Record<string, T> | undefined): Record<string, T> {
  const out = createNullMap<T>();
  for (const key of ownKeys(src)) {
    const value = ownGet(src, key);
    if (value !== undefined) out[key] = value;
  }
  return out;
}

export function buildStoredDeviceModels(fields: {
  pm: Record<string, CompactModelDisplay>;
  m: Record<string, CompactModelDisplay>;
  cm?: Record<string, CompactModelDisplay>;
  rc?: true;
  r?: Record<string, StoredRemoteCatalogModels>;
}): StoredDeviceModels {
  return {
    pm: fields.pm,
    m: fields.m,
    ...(fields.cm ? { cm: fields.cm } : {}),
    ...(fields.rc ? { rc: fields.rc } : {}),
    ...(fields.r ? { r: fields.r } : {}),
  };
}

export function isDeviceModelsEmpty(fields: {
  pm: Record<string, CompactModelDisplay>;
  m: Record<string, CompactModelDisplay>;
  cm?: Record<string, CompactModelDisplay>;
  rc?: true;
  r?: Record<string, StoredRemoteCatalogModels>;
}): boolean {
  return !hasEntries(fields.pm) && !hasEntries(fields.m) && !fields.cm && !fields.rc && !fields.r;
}

export function cloneDevicesMap(
  src: Record<string, StoredDeviceModels>,
): Record<string, StoredDeviceModels> {
  const out = createNullMap<StoredDeviceModels>();
  for (const id of ownKeys(src)) {
    const dev = ownGet(src, id);
    if (dev) out[id] = buildStoredDeviceModels(dev);
  }
  return out;
}

function isBareSlugName(displayName: string, modelId: string): boolean {
  return displayName.toLowerCase() === modelId.toLowerCase();
}

function areNullMapsEqual<T>(
  a: Record<string, T> | undefined,
  b: Record<string, T> | undefined,
  valuesEqual: (left: T, right: T) => boolean,
): boolean {
  const keysA = ownKeys(a);
  const keysB = ownKeys(b);
  if (keysA.length !== keysB.length) return false;
  for (let i = 0; i < keysA.length; i += 1) {
    const key = keysA[i]!;
    const left = ownGet(a, key);
    const right = ownGet(b, key);
    if (!left || !right || !valuesEqual(left, right)) return false;
  }
  return true;
}

export function areCompactMapsEqual(
  a: Record<string, CompactModelDisplay> | undefined,
  b: Record<string, CompactModelDisplay> | undefined,
): boolean {
  return areNullMapsEqual(a, b, (left, right) => left[0] === right[0] && left[1] === right[1]);
}

export function areRemoteMapsEqual(
  a: Record<string, StoredRemoteCatalogModels> | undefined,
  b: Record<string, StoredRemoteCatalogModels> | undefined,
): boolean {
  return areNullMapsEqual(
    a,
    b,
    (left, right) =>
      left.pe === right.pe &&
      left.ge === right.ge &&
      areCompactMapsEqual(left.pm, right.pm) &&
      areCompactMapsEqual(left.m, right.m) &&
      areCompactMapsEqual(left.pl, right.pl),
  );
}

export function areDevicesMapsEqual(
  a: Record<string, StoredDeviceModels>,
  b: Record<string, StoredDeviceModels>,
): boolean {
  return areNullMapsEqual(
    a,
    b,
    (left, right) =>
      areCompactMapsEqual(left.pm, right.pm) &&
      areCompactMapsEqual(left.m, right.m) &&
      areCompactMapsEqual(left.cm, right.cm) &&
      left.rc === right.rc &&
      areRemoteMapsEqual(left.r, right.r),
  );
}

export function mergeIntoBoundedMap(
  base: Record<string, CompactModelDisplay>,
  incoming: readonly BoundedMapIncomingItem[],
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
    const key = baseKeys[i]!;
    if (!hasOwn.call(batchMap, key)) retainedBaseKeys.push(key);
  }

  const remainingCapacity = Math.max(0, maxEntries - batchKeys.length);
  const startBase =
    retainedBaseKeys.length > remainingCapacity ? retainedBaseKeys.length - remainingCapacity : 0;

  const next = createNullMap<CompactModelDisplay>();
  for (let i = startBase; i < retainedBaseKeys.length; i += 1) {
    const key = retainedBaseKeys[i]!;
    const value = ownGet(base, key);
    if (value) next[key] = value;
  }
  for (let i = 0; i < batchKeys.length; i += 1) {
    const key = batchKeys[i]!;
    const value = ownGet(batchMap, key);
    if (value) next[key] = value;
  }

  return areCompactMapsEqual(base, next) ? base : next;
}

export function mergeLocalEntries(
  basePm: Record<string, CompactModelDisplay>,
  baseM: Record<string, CompactModelDisplay>,
  baseCm: Record<string, CompactModelDisplay> | undefined,
  entries: readonly ExtractedModelEntry[],
): MergedLocalEntries {
  const pmIncoming: BoundedMapIncomingItem[] = [];
  const mIncoming: BoundedMapIncomingItem[] = [];
  const cmIncoming: BoundedMapIncomingItem[] = [];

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
  const nextCm = hasEntries(mergedCm) ? mergedCm : undefined;

  return {
    pm: nextPm,
    m: nextM,
    cm: nextCm,
    changed: nextPm !== basePm || nextM !== baseM || !areCompactMapsEqual(baseCm, nextCm),
  };
}

export function pruneExpiredRemoteEntry(
  entry: StoredRemoteCatalogModels,
  now: number,
): StoredRemoteCatalogModels | null {
  const hasProv = hasEntries(entry.pm) || hasEntries(entry.m);
  const hasPl = hasEntries(entry.pl);
  const keepProv = hasProv && (typeof entry.pe !== 'number' || now < entry.pe);
  const keepPl = hasPl && (typeof entry.ge !== 'number' || now < entry.ge);
  if (!keepProv && !keepPl) return null;
  if (keepProv && (keepPl || !hasPl)) {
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

export function pruneExpiredRemotes(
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

export function trimDevicesMap(
  devices: Record<string, StoredDeviceModels>,
  pinnedDeviceId: string,
): Record<string, StoredDeviceModels> {
  const keys = ownKeys(devices);
  if (keys.length <= MAX_CACHED_DEVICES) return devices;
  const next = createNullMap<StoredDeviceModels>();
  const otherKeys = keys.filter((key) => key !== pinnedDeviceId);
  const keepCount = Math.max(0, MAX_CACHED_DEVICES - (hasOwn.call(devices, pinnedDeviceId) ? 1 : 0));
  const start = otherKeys.length > keepCount ? otherKeys.length - keepCount : 0;
  for (let i = start; i < otherKeys.length; i += 1) {
    const key = otherKeys[i]!;
    const value = ownGet(devices, key);
    if (value) next[key] = value;
  }
  const pinned = ownGet(devices, pinnedDeviceId);
  if (pinned) next[pinnedDeviceId] = pinned;
  return next;
}

export function sliceCompactMapPrefix(
  map: Record<string, CompactModelDisplay>,
  limit: number,
): Record<string, CompactModelDisplay> {
  const keys = ownKeys(map);
  if (keys.length <= limit) return map;
  const next = createNullMap<CompactModelDisplay>();
  for (let i = 0; i < limit; i += 1) {
    const key = keys[i]!;
    const value = ownGet(map, key);
    if (value) next[key] = value;
  }
  return next;
}
