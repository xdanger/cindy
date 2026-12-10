import { asRecord, createNullMap, ownGet } from './record';

export const CACHE_INVALIDATION_STORAGE_KEY = 'nara_local_cache_invalidation_v1';
export const GLOBAL_INVALIDATION_KEY = '*';

export type StorageReader = Pick<Storage, 'getItem'>;
export type StorageWriter = Pick<Storage, 'setItem' | 'removeItem'> & Partial<Pick<Storage, 'getItem'>>;
export type StorageClearer = Pick<Storage, 'getItem' | 'length' | 'key' | 'removeItem'>;

export interface CacheInvalidationGenerations {
  scopeGen: number;
  globalGen: number;
}

export interface ScopeSignOutTracker {
  begin(accountScope: string | null | undefined): void;
  end(accountScope: string | null | undefined): void;
  isSigningOut(accountScope: string | null | undefined): boolean;
}

export type ScopeSignOutHook = (phase: 'begin' | 'end', cacheScope: string) => void;

export function getDefaultLocalStorage(): Storage | null {
  try {
    if (typeof window !== 'undefined' && window.localStorage) {
      return window.localStorage;
    }
    return typeof localStorage !== 'undefined' ? localStorage : null;
  } catch {
    return null;
  }
}

export function readStorageItem(storage: StorageReader | null, key: string): string | null {
  if (!storage) return null;
  try {
    return storage.getItem(key);
  } catch {
    return null;
  }
}

function writeStorageItem(storage: StorageWriter | null, key: string, value: string): boolean {
  if (!storage) return false;
  try {
    storage.setItem(key, value);
    return true;
  } catch {
    return false;
  }
}

export function extractCacheScope(accountScope: string | null | undefined): string | null {
  const trimmed = typeof accountScope === 'string' ? accountScope.trim() : '';
  if (!trimmed) return null;
  const parts = trimmed.split(':');
  if (parts.length >= 2) {
    if (!parts[0] || !parts[1]) return null;
    return `${parts[0]}:${parts[1]}`;
  }
  return trimmed;
}

function asValidGeneration(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : 0;
}

export function readInvalidationMap(
  storageKey = CACHE_INVALIDATION_STORAGE_KEY,
  storage: StorageReader | null = getDefaultLocalStorage(),
): Record<string, number> {
  const raw = readStorageItem(storage, storageKey);
  if (!raw) return createNullMap<number>();
  try {
    const parsed = asRecord(JSON.parse(raw));
    if (!parsed) return createNullMap<number>();
    const out = createNullMap<number>();
    for (const [key, value] of Object.entries(parsed)) {
      if (typeof value === 'number' && Number.isFinite(value) && value >= 0) {
        out[key] = value;
      }
    }
    return out;
  } catch {
    return createNullMap<number>();
  }
}

export function bumpInvalidationGeneration(
  key: string,
  storageKey = CACHE_INVALIDATION_STORAGE_KEY,
  storage: (StorageReader & StorageWriter) | null = getDefaultLocalStorage(),
): number {
  if (!storage) return 0;
  const map = readInvalidationMap(storageKey, storage);
  const next = (ownGet(map, key) ?? 0) + 1;
  map[key] = next;
  return writeStorageItem(storage, storageKey, JSON.stringify(map)) ? next : 0;
}

export function readInvalidationGenerations(
  cacheScope: string | null,
  storage: StorageReader | null = getDefaultLocalStorage(),
  storageKey = CACHE_INVALIDATION_STORAGE_KEY,
): CacheInvalidationGenerations {
  const raw = readStorageItem(storage, storageKey);
  if (!raw) return { scopeGen: 0, globalGen: 0 };
  try {
    const record = asRecord(JSON.parse(raw));
    if (!record) return { scopeGen: 0, globalGen: 0 };
    return {
      scopeGen: cacheScope ? asValidGeneration(ownGet(record, cacheScope)) : 0,
      globalGen: asValidGeneration(ownGet(record, GLOBAL_INVALIDATION_KEY)),
    };
  } catch {
    return { scopeGen: 0, globalGen: 0 };
  }
}

export function createScopeSignOutTracker(
  onTransition?: ScopeSignOutHook,
): ScopeSignOutTracker {
  const counts = new Map<string, number>();
  return {
    begin(accountScope) {
      const cacheScope = extractCacheScope(accountScope);
      if (!cacheScope) return;
      const prev = counts.get(cacheScope) ?? 0;
      counts.set(cacheScope, prev + 1);
      if (prev === 0) onTransition?.('begin', cacheScope);
    },
    end(accountScope) {
      const cacheScope = extractCacheScope(accountScope);
      if (!cacheScope) return;
      const remaining = (counts.get(cacheScope) ?? 0) - 1;
      if (remaining > 0) {
        counts.set(cacheScope, remaining);
      } else if (counts.delete(cacheScope)) {
        onTransition?.('end', cacheScope);
      }
    },
    isSigningOut(accountScope) {
      const cacheScope = extractCacheScope(accountScope);
      return cacheScope !== null && (counts.get(cacheScope) ?? 0) > 0;
    },
  };
}
