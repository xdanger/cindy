import { openBroadcastChannel } from './browserUtils';
import { asRecord, createNullMap, hasOwn, isRecord, ownGet } from './record';

export const CACHE_INVALIDATION_STORAGE_KEY = 'nara_local_cache_invalidation_v1';
export const GLOBAL_INVALIDATION_KEY = '*';

const REGISTRY_KEY = Symbol.for('nara.scopedStorageRegistry');
const MAX_EPOCH_ENTRIES = 512;
const NULL_STORAGE: StorageReader = { getItem: () => null };
const ZERO_GENS: CacheInvalidationGenerations = { scopeGen: 0, globalGen: 0 };

export type StorageReader = Pick<Storage, 'getItem'>;
export type StorageWriter = Pick<Storage, 'setItem'> & Partial<Pick<Storage, 'getItem' | 'removeItem'>>;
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
export interface ScopedReadOptions {
  storage?: StorageReader | null;
  fresh?: boolean;
}
export interface ScopedWriteOptions {
  storage?: StorageWriter | null;
  expectedGenerations?: CacheInvalidationGenerations | null;
}
export interface ScopedClearOptions {
  storage?: StorageClearer | null;
  onlyIfStale?: boolean;
}

interface BaseStoreOptions<T, K> {
  prefix?: string;
  scopeOf?: (scope: K) => string | null;
  keyMatchesScope?: (storageKey: string, scope: string) => boolean;
  scopeFromKey?: (storageKey: string) => string | null;
  accountScoped?: boolean;
  fallbackToMemory?: boolean;
  channelName?: string;
  onClear?: (scope: string | null, onlyIfStale: boolean) => void;
  defaultValue: T | (() => T);
}
type CodecOptions<T> =
  | { versioned?: false; decode: (raw: string) => T; encode: (value: T) => string | null }
  | { versioned: true; dataField?: string; decode: (data: unknown) => T; decodeLegacy?: (raw: string) => T; encode: (value: T) => unknown };
export type SingletonScopedStoreOptions<T> = BaseStoreOptions<T, void> & CodecOptions<T> & { key: string };
export type KeyedScopedStoreOptions<T, K> = BaseStoreOptions<T, K> & CodecOptions<T> & { key: (scope: K) => string | null };

export interface SingletonScopedStore<T> {
  readonly key: string;
  get(opts?: ScopedReadOptions): T;
  set(value: T, opts?: ScopedWriteOptions): boolean;
  remove(opts?: ScopedWriteOptions): boolean;
  subscribe(listener: () => void): () => void;
  matchesStorageEvent(eventKey: string | null): boolean;
}
export interface KeyedScopedStore<T, K> {
  readonly prefix: string | undefined;
  keyOf(scope: K): string | null;
  get(scope: K, opts?: ScopedReadOptions): T;
  set(scope: K, value: T, opts?: ScopedWriteOptions): boolean;
  remove(scope: K, opts?: ScopedWriteOptions): boolean;
  clearScope(scope: string | null | undefined, opts?: ScopedClearOptions): boolean;
  clearAll(opts?: ScopedClearOptions): boolean;
  subscribe(scope: K, listener: () => void): () => void;
  matchesStorageEvent(scope: K, eventKey: string | null): boolean;
}

interface SharedRegistry {
  accountStores: Map<string, { clearScope(scope: string, opts?: ScopedClearOptions): boolean; clearAll(opts?: ScopedClearOptions): boolean }>;
  signOut: ScopeSignOutTracker;
  epochs: WeakMap<object, Map<string, number>>;
  invalidation: WeakMap<object, Map<string, { raw: string | null; map: Record<string, number> }>>;
  storageListeners: Set<(eventKey: string | null) => void>;
  windowBound: boolean;
}
interface CacheEntry<T> extends CacheInvalidationGenerations {
  hasValue: boolean;
  value: T | undefined;
  raw: string | null;
  memRaw: string | null;
  stamp: string;
  memOnly: boolean;
}

const registry = (): SharedRegistry =>
  ((globalThis as Record<symbol, SharedRegistry | undefined>)[REGISTRY_KEY] ??= {
    accountStores: new Map(),
    signOut: createScopeSignOutTracker(),
    epochs: new WeakMap(),
    invalidation: new WeakMap(),
    storageListeners: new Set(),
    windowBound: false,
  });

function getOrInitMap<V>(weak: WeakMap<object, Map<string, V>>, target: object): Map<string, V> {
  let map = weak.get(target);
  if (!map) weak.set(target, (map = new Map()));
  return map;
}

function epochStamp(storage: object, scope: string | null, key: string): string {
  const map = registry().epochs.get(storage);
  if (!map) return '0:0:0';
  return `${map.get('*') ?? 0}:${scope ? (map.get(`s:${scope}`) ?? 0) : 0}:${map.get(`k:${key}`) ?? 0}`;
}

function bumpEpoch(storage: object | null, slot: string): void {
  if (!storage) return;
  const map = getOrInitMap(registry().epochs, storage);
  if (slot === '*' || (map.size >= MAX_EPOCH_ENTRIES && !map.has(slot))) {
    const nextGlobal = (map.get('*') ?? 0) + 1;
    map.clear();
    map.set('*', nextGlobal);
    if (slot === '*') return;
  }
  map.set(slot, (map.get(slot) ?? 0) + 1);
}

function ensureStorageListener(): SharedRegistry {
  const reg = registry();
  if (!reg.windowBound && typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
    window.addEventListener('storage', (event: StorageEvent) => {
      bumpEpoch(getDefaultLocalStorage(), event.key === null ? '*' : `k:${event.key}`);
      for (const fn of [...reg.storageListeners]) {
        try { fn(event.key); } catch {}
      }
    });
    reg.windowBound = true;
  }
  return reg;
}

export function getDefaultLocalStorage(): Storage | null {
  try {
    if (typeof window !== 'undefined' && window.localStorage) return window.localStorage;
    return typeof localStorage !== 'undefined' ? localStorage : null;
  } catch {
    return null;
  }
}

export const asStorageReader = (storage: StorageWriter | null | undefined): StorageReader | null =>
  storage && typeof storage.getItem === 'function' ? (storage as StorageReader) : null;

function tryRead(storage: StorageReader | null, key: string): { ok: boolean; raw: string | null } {
  if (!storage) return { ok: false, raw: null };
  try {
    return { ok: true, raw: storage.getItem(key) };
  } catch {
    return { ok: false, raw: null };
  }
}

export const readStorageItem = (storage: StorageReader | null, key: string): string | null => tryRead(storage, key).raw;

export function writeStorageItem(storage: StorageWriter | null, key: string, value: string): boolean {
  if (!storage) return false;
  try {
    storage.setItem(key, value);
    return true;
  } catch {
    return false;
  }
}

export function removeStorageItem(storage: Partial<Pick<Storage, 'removeItem'>> | null, key: string): boolean {
  if (!storage || typeof storage.removeItem !== 'function') return false;
  try {
    storage.removeItem(key);
    return true;
  } catch {
    return false;
  }
}

export function listStorageKeys(storage: Pick<Storage, 'length' | 'key'> | null, predicate: (key: string) => boolean): string[] {
  if (!storage) return [];
  const keys: string[] = [];
  try {
    for (let i = 0; i < storage.length; i += 1) {
      const key = storage.key(i);
      if (key !== null && predicate(key)) keys.push(key);
    }
  } catch {}
  return keys;
}

export function extractCacheScope(accountScope: string | null | undefined): string | null {
  const trimmed = typeof accountScope === 'string' ? accountScope.trim() : '';
  if (!trimmed) return null;
  const parts = trimmed.split(':');
  return parts.length >= 2 ? (parts[0] && parts[1] ? `${parts[0]}:${parts[1]}` : null) : trimmed;
}

export const isGenerationStale = (entry: CacheInvalidationGenerations, current: CacheInvalidationGenerations): boolean =>
  current.scopeGen > entry.scopeGen || current.globalGen > entry.globalGen;

const asValidGen = (value: unknown): number =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : 0;

function readCachedInvalidationMap(storageKey: string, storage: StorageReader | null): Record<string, number> {
  if (!storage) return createNullMap<number>();
  const raw = readStorageItem(storage, storageKey);
  const byKey = getOrInitMap(registry().invalidation, storage);
  const cached = byKey.get(storageKey);
  if (cached && cached.raw === raw) return cached.map;
  const map = createNullMap<number>();
  if (raw) {
    try {
      const parsed = asRecord(JSON.parse(raw));
      for (const [k, v] of Object.entries(parsed ?? {})) {
        if (typeof v === 'number' && Number.isFinite(v) && v >= 0) map[k] = v;
      }
    } catch {}
  }
  byKey.set(storageKey, { raw, map });
  return map;
}

export const readInvalidationMap = (
  storageKey = CACHE_INVALIDATION_STORAGE_KEY,
  storage: StorageReader | null = getDefaultLocalStorage(),
): Record<string, number> => Object.assign(createNullMap<number>(), readCachedInvalidationMap(storageKey, storage));

export function bumpInvalidationGeneration(
  key: string,
  storageKey = CACHE_INVALIDATION_STORAGE_KEY,
  storage: (StorageReader & StorageWriter) | null = getDefaultLocalStorage(),
): number {
  if (!storage) return 0;
  const map = readInvalidationMap(storageKey, storage);
  const next = (ownGet(map, key) ?? 0) + 1;
  map[key] = next;
  const serialized = JSON.stringify(map);
  if (!writeStorageItem(storage, storageKey, serialized)) return 0;
  getOrInitMap(registry().invalidation, storage).set(storageKey, { raw: serialized, map });
  return next;
}

export function readInvalidationGenerations(
  cacheScope: string | null,
  storage: StorageReader | null = getDefaultLocalStorage(),
  storageKey = CACHE_INVALIDATION_STORAGE_KEY,
): CacheInvalidationGenerations {
  const map = readCachedInvalidationMap(storageKey, storage);
  return {
    scopeGen: cacheScope ? asValidGen(ownGet(map, cacheScope)) : 0,
    globalGen: asValidGen(ownGet(map, GLOBAL_INVALIDATION_KEY)),
  };
}

export function createScopeSignOutTracker(onTransition?: ScopeSignOutHook): ScopeSignOutTracker {
  const counts = new Map<string, number>();
  return {
    begin(accountScope) {
      const scope = extractCacheScope(accountScope);
      if (!scope) return;
      const prev = counts.get(scope) ?? 0;
      counts.set(scope, prev + 1);
      if (prev === 0) onTransition?.('begin', scope);
    },
    end(accountScope) {
      const scope = extractCacheScope(accountScope);
      if (!scope) return;
      const remaining = (counts.get(scope) ?? 0) - 1;
      if (remaining > 0) counts.set(scope, remaining);
      else if (counts.delete(scope)) onTransition?.('end', scope);
    },
    isSigningOut(accountScope) {
      const scope = extractCacheScope(accountScope);
      return scope !== null && (counts.get(scope) ?? 0) > 0;
    },
  };
}

export const beginAccountStoreSignOut = (accountScope: string | null | undefined): void => registry().signOut.begin(accountScope);
export const endAccountStoreSignOut = (accountScope: string | null | undefined): void => registry().signOut.end(accountScope);
export const isAccountScopeSigningOut = (accountScope: string | null | undefined): boolean => registry().signOut.isSigningOut(accountScope);

export function invalidateAccountStores(accountScope: string | null | undefined, opts?: ScopedClearOptions): void {
  const scope = extractCacheScope(accountScope);
  if (!scope) return;
  if (!opts?.onlyIfStale) {
    bumpEpoch(opts?.storage !== undefined ? opts.storage : getDefaultLocalStorage(), `s:${scope}`);
    bumpEpoch(NULL_STORAGE, `s:${scope}`);
  }
  for (const store of registry().accountStores.values()) store.clearScope(scope, opts);
}

export function invalidateAllAccountStores(opts?: ScopedClearOptions): void {
  if (!opts?.onlyIfStale) {
    bumpEpoch(opts?.storage !== undefined ? opts.storage : getDefaultLocalStorage(), '*');
    bumpEpoch(NULL_STORAGE, '*');
  }
  for (const store of registry().accountStores.values()) store.clearAll(opts);
}

export function registerAccountStorePrefix(
  prefix: string,
  keyMatchesScope?: (storageKey: string, scope: string) => boolean,
): void {
  const stores = registry().accountStores;
  if (stores.has(prefix)) return;
  const matcherFor = (scope: string) => (storageKey: string) =>
    keyMatchesScope
      ? keyMatchesScope(storageKey, scope)
      : storageKey === `${prefix}${scope}` || storageKey.startsWith(`${prefix}${scope}:`);
  const purge = (matcher: (storageKey: string) => boolean, opts?: ScopedClearOptions): boolean => {
    if (opts?.onlyIfStale) return false;
    const storage = opts?.storage !== undefined ? opts.storage : getDefaultLocalStorage();
    let removed = false;
    for (const key of listStorageKeys(storage, matcher)) {
      if (removeStorageItem(storage, key)) removed = true;
    }
    return removed;
  };
  stores.set(prefix, {
    clearScope: (scope, opts) => purge(matcherFor(scope), opts),
    clearAll: (opts) => purge((key) => key.startsWith(prefix), opts),
  });
}

export function registerAccountStoreInvalidator(
  id: string,
  onClear: (scope: string | null, onlyIfStale: boolean) => void,
): void {
  registry().accountStores.set(id, {
    clearScope: (scope, opts) => {
      onClear(scope, opts?.onlyIfStale === true);
      return false;
    },
    clearAll: (opts) => {
      onClear(null, opts?.onlyIfStale === true);
      return false;
    },
  });
}

export function matchesEncodedScopeKey(prefix: string, storageKey: string, scope: string, hasSuffix = false): boolean {
  if (!storageKey.startsWith(prefix)) return false;
  const rest = storageKey.slice(prefix.length);
  const encoded = hasSuffix ? rest.slice(0, rest.indexOf(':')) : rest;
  if (!encoded) return false;
  try {
    const decoded = decodeURIComponent(encoded);
    return decoded === scope || decoded.startsWith(`${scope}:`);
  } catch {
    return false;
  }
}

export function createScopedStore<T>(options: SingletonScopedStoreOptions<T>): SingletonScopedStore<T>;
export function createScopedStore<T, K>(options: KeyedScopedStoreOptions<T, K>): KeyedScopedStore<T, K>;
export function createScopedStore<T, K = void>(
  options: BaseStoreOptions<T, K> & CodecOptions<T> & { key: string | ((scope: K) => string | null) },
): SingletonScopedStore<T> | KeyedScopedStore<T, K> {
  const keyFn = typeof options.key === 'string' ? () => options.key as string : options.key;
  const { prefix } = options;
  const dataField = options.versioned ? (options.dataField ?? 'data') : 'data';
  const cache = new WeakMap<object, Map<string, CacheEntry<T>>>();
  const listenersByKey = new Map<string, Set<() => void>>();
  let channel: BroadcastChannel | null = null;
  let bound = false;

  const fallback = (): T => (typeof options.defaultValue === 'function' ? (options.defaultValue as () => T)() : options.defaultValue);
  const scopeOf = (scope: K): string | null =>
    options.scopeOf ? options.scopeOf(scope) : typeof scope === 'string' ? extractCacheScope(scope) : null;
  const matchesScope = (storageKey: string, scope: string): boolean =>
    options.keyMatchesScope
      ? options.keyMatchesScope(storageKey, scope)
      : Boolean(prefix && (storageKey === `${prefix}${scope}` || storageKey.startsWith(`${prefix}${scope}:`)));
  const scopeFromKey = (storageKey: string): string | null =>
    options.scopeFromKey
      ? options.scopeFromKey(storageKey)
      : prefix && storageKey.startsWith(prefix) ? extractCacheScope(storageKey.slice(prefix.length)) : null;
  const bucketFor = (storage: object | null): object | null => storage ?? (options.fallbackToMemory ? NULL_STORAGE : null);
  const isEventTracked = (storage: object | null): boolean => {
    const def = getDefaultLocalStorage();
    return ensureStorageListener().windowBound && def !== null && storage === def && typeof Storage !== 'undefined' && storage instanceof Storage;
  };
  const resolveEntry = (entry: { hasValue: boolean; value: T | undefined } & CacheInvalidationGenerations, gens: CacheInvalidationGenerations): T =>
    entry.hasValue && (!options.versioned || !isGenerationStale(entry, gens)) ? (entry.value as T) : fallback();

  const decodeRaw = (raw: string): { hasValue: boolean; value: T | undefined } & CacheInvalidationGenerations => {
    try {
      if (options.versioned) {
        try {
          const parsed: unknown = JSON.parse(raw);
          if (isRecord(parsed) && ownGet(parsed, 'v') === 1 && hasOwn.call(parsed, dataField)) {
            return {
              hasValue: true,
              value: options.decode(ownGet(parsed, dataField)),
              scopeGen: asValidGen(ownGet(parsed, 'scopeGen')),
              globalGen: asValidGen(ownGet(parsed, 'globalGen')),
            };
          }
        } catch {}
        return options.decodeLegacy
          ? { hasValue: true, value: options.decodeLegacy(raw), ...ZERO_GENS }
          : { hasValue: false, value: undefined, ...ZERO_GENS };
      }
      return { hasValue: true, value: options.decode(raw), ...ZERO_GENS };
    } catch {
      return { hasValue: false, value: undefined, ...ZERO_GENS };
    }
  };

  const notify = (eventKey: string | null): void => {
    const keys = eventKey === null || (options.versioned && eventKey === CACHE_INVALIDATION_STORAGE_KEY)
      ? [...listenersByKey.keys()]
      : [eventKey];
    for (const key of keys) {
      for (const listener of [...(listenersByKey.get(key) ?? [])]) {
        try { listener(); } catch {}
      }
    }
  };

  const ensureChannel = (): BroadcastChannel | null => {
    if (!options.channelName) return null;
    return (channel ??= openBroadcastChannel<{ key?: string | null }>(options.channelName, (msg) => {
      const eventKey = typeof msg?.key === 'string' ? msg.key : null;
      bumpEpoch(getDefaultLocalStorage(), eventKey === null ? '*' : `k:${eventKey}`);
      notify(eventKey);
    }));
  };

  const broadcast = (eventKey: string, storage: object | null): void => {
    if (!options.channelName || !storage || storage !== getDefaultLocalStorage()) return;
    try { ensureChannel()?.postMessage({ key: eventKey }); } catch {}
  };

  const MAX_CACHE_ENTRIES = 256;
  const setCached = (bucket: object, key: string, entry: CacheEntry<T>): void => {
    const map = getOrInitMap(cache, bucket);
    map.delete(key);
    map.set(key, entry);
    if (map.size <= MAX_CACHE_ENTRIES) return;
    for (const [oldestKey, oldestEntry] of map) {
      if (!oldestEntry.memOnly) {
        map.delete(oldestKey);
        return;
      }
    }
    const oldestKey = map.keys().next().value;
    if (oldestKey !== undefined) map.delete(oldestKey);
  };

  const get = (scope: K, opts?: ScopedReadOptions): T => {
    const key = keyFn(scope);
    const storage = opts?.storage !== undefined ? opts.storage : getDefaultLocalStorage();
    const bucket = key ? bucketFor(storage) : null;
    if (!key || !bucket) return fallback();
    const cacheScope = scopeOf(scope);
    const gens = options.versioned ? readInvalidationGenerations(cacheScope, storage) : ZERO_GENS;
    const stamp = epochStamp(bucket, cacheScope, key);
    const cachedMap = cache.get(bucket);
    const cached = cachedMap?.get(key);
    const valid = cached !== undefined && cached.stamp === stamp;
    const hit = (entry: CacheEntry<T>): T => {
      cachedMap!.delete(key);
      cachedMap!.set(key, entry);
      return resolveEntry(entry, gens);
    };
    if (valid && cached.memOnly) {
      const probe = tryRead(storage, key);
      if (!probe.ok || probe.raw === cached.raw) return hit(cached);
    } else if (valid && !opts?.fresh && isEventTracked(storage)) {
      return hit(cached);
    }
    const { ok, raw } = tryRead(storage, key);
    if (!ok) return fallback();
    if (valid && !cached.memOnly && cached.raw === raw) return hit(cached);
    const decoded = raw === null ? { hasValue: false, value: undefined, ...gens } : decodeRaw(raw);
    setCached(bucket, key, { ...decoded, raw, memRaw: raw, stamp, memOnly: false });
    return resolveEntry(decoded, gens);
  };

  const commit = (key: string, cacheScope: string | null, value: T | undefined, serialized: string | null, gens: CacheInvalidationGenerations, storage: StorageWriter | null): boolean => {
    const reader = asStorageReader(storage);
    const bucket = bucketFor(storage);
    const cached = bucket ? cache.get(bucket)?.get(key) : undefined;
    const valid = bucket !== null && cached !== undefined && cached.stamp === epochStamp(bucket, cacheScope, key);
    if (valid && (cached.memOnly ? cached.memRaw === serialized : cached.raw === serialized && (isEventTracked(storage) || (reader !== null && readStorageItem(reader, key) === serialized)))) {
      return false;
    }
    if (serialized === null && (!valid || (!cached.memOnly && !cached.hasValue)) && reader !== null) {
      const probe = tryRead(reader, key);
      if (probe.ok && probe.raw === null) {
        if (bucket) cache.get(bucket)?.delete(key);
        return false;
      }
    }
    const persisted = serialized === null ? removeStorageItem(storage, key) : writeStorageItem(storage, key, serialized);
    if (persisted || (options.fallbackToMemory && bucket)) {
      if (bucket) {
        bumpEpoch(bucket, `k:${key}`);
        if (persisted && serialized === null) {
          cache.get(bucket)?.delete(key);
        } else {
          const raw = persisted ? serialized : valid && cached.memOnly ? cached.raw : tryRead(reader, key).raw;
          setCached(bucket, key, {
            hasValue: serialized !== null,
            value: serialized !== null ? value : undefined,
            raw,
            memRaw: serialized,
            stamp: epochStamp(bucket, cacheScope, key),
            ...gens,
            memOnly: !persisted,
          });
        }
      }
      if (persisted) broadcast(key, storage);
      notify(key);
      return true;
    }
    if (bucket) {
      bumpEpoch(bucket, `k:${key}`);
      cache.get(bucket)?.delete(key);
    }
    return false;
  };

  const set = (scope: K, value: T, opts?: ScopedWriteOptions): boolean => {
    const key = keyFn(scope);
    const cacheScope = scopeOf(scope);
    if (!key || (options.accountScoped && isAccountScopeSigningOut(cacheScope))) return false;
    const storage = opts?.storage !== undefined ? opts.storage : getDefaultLocalStorage();
    let gens = ZERO_GENS;
    if (options.versioned) {
      const current = readInvalidationGenerations(cacheScope, asStorageReader(storage));
      if (opts?.expectedGenerations && isGenerationStale(opts.expectedGenerations, current)) return false;
      gens = opts?.expectedGenerations ?? current;
    }
    let serialized: string | null;
    if (options.versioned) {
      const payload = options.encode(value);
      serialized = payload === null || payload === undefined ? null : JSON.stringify({ v: 1, [dataField]: payload, ...gens });
    } else {
      serialized = options.encode(value);
    }
    return commit(key, cacheScope, value, serialized, gens, storage);
  };

  const remove = (scope: K, opts?: ScopedWriteOptions): boolean => {
    const key = keyFn(scope);
    return key ? commit(key, scopeOf(scope), undefined, null, ZERO_GENS, opts?.storage !== undefined ? opts.storage : getDefaultLocalStorage()) : false;
  };

  const clearMatching = (matcher: (storageKey: string) => boolean, opts?: ScopedClearOptions, clearedScope: string | null = null): boolean => {
    const onlyIfStale = opts?.onlyIfStale === true;
    options.onClear?.(clearedScope, onlyIfStale);
    if (onlyIfStale && !options.versioned) return false;
    const storage = opts?.storage !== undefined ? opts.storage : getDefaultLocalStorage();
    const bucket = bucketFor(storage);
    const removed = new Set<string>();
    const droppable = (key: string, entry: { hasValue: boolean } & CacheInvalidationGenerations) =>
      !onlyIfStale || !entry.hasValue || isGenerationStale(entry, readInvalidationGenerations(scopeFromKey(key), storage));
    const cachedMap = bucket ? cache.get(bucket) : undefined;
    for (const [key, entry] of [...(cachedMap?.entries() ?? [])]) {
      if (!matcher(key) || !droppable(key, entry)) continue;
      cachedMap!.delete(key);
      if (entry.hasValue || entry.memOnly) removed.add(key);
    }
    for (const key of listStorageKeys(storage, matcher)) {
      if (onlyIfStale) {
        const raw = readStorageItem(storage, key);
        if (raw !== null && !droppable(key, decodeRaw(raw))) continue;
      }
      if (removeStorageItem(storage, key)) {
        cachedMap?.delete(key);
        removed.add(key);
      }
    }
    if (!onlyIfStale && clearedScope === null) bumpEpoch(bucket, '*');
    else if (!onlyIfStale && clearedScope !== null && clearedScope === extractCacheScope(clearedScope)) bumpEpoch(bucket, `s:${clearedScope}`);
    else for (const key of removed) bumpEpoch(bucket, `k:${key}`);
    for (const key of removed) {
      notify(key);
      broadcast(key, storage);
    }
    return removed.size > 0;
  };

  const clearScope = (scope: string | null | undefined, opts?: ScopedClearOptions): boolean => {
    const trimmed = typeof scope === 'string' ? scope.trim() : '';
    return trimmed ? clearMatching((key) => matchesScope(key, trimmed), opts, trimmed) : false;
  };
  const clearAll = (opts?: ScopedClearOptions): boolean => (prefix ? clearMatching((key) => key.startsWith(prefix), opts, null) : false);

  const subscribe = (scope: K, listener: () => void): (() => void) => {
    const key = keyFn(scope);
    if (!key) return () => {};
    let setForKey = listenersByKey.get(key);
    if (!setForKey) listenersByKey.set(key, (setForKey = new Set()));
    setForKey.add(listener);
    if (!bound) {
      ensureStorageListener().storageListeners.add(notify);
      ensureChannel();
      bound = true;
    }
    return () => {
      const current = listenersByKey.get(key);
      current?.delete(listener);
      if (current?.size === 0) listenersByKey.delete(key);
      if (listenersByKey.size === 0 && bound) {
        ensureStorageListener().storageListeners.delete(notify);
        try { channel?.close(); } catch {}
        channel = null;
        bound = false;
      }
    };
  };

  const matchesStorageEvent = (scope: K, eventKey: string | null): boolean => {
    const key = keyFn(scope);
    return Boolean(key && (eventKey === null || eventKey === key || (options.versioned && eventKey === CACHE_INVALIDATION_STORAGE_KEY)));
  };

  if (options.accountScoped && prefix) registry().accountStores.set(prefix, { clearScope, clearAll });
  ensureStorageListener();

  if (typeof options.key === 'string') {
    const singleton: SingletonScopedStore<T> = {
      key: options.key,
      get: (opts) => get(undefined as K, opts),
      set: (value, opts) => set(undefined as K, value, opts),
      remove: (opts) => remove(undefined as K, opts),
      subscribe: (listener) => subscribe(undefined as K, listener),
      matchesStorageEvent: (eventKey) => matchesStorageEvent(undefined as K, eventKey),
    };
    return singleton;
  }
  return { prefix, keyOf: keyFn, get, set, remove, clearScope, clearAll, subscribe, matchesStorageEvent };
}
