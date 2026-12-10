// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  CACHE_INVALIDATION_STORAGE_KEY,
  beginAccountStoreSignOut,
  bumpInvalidationGeneration,
  createScopeSignOutTracker,
  createScopedStore,
  endAccountStoreSignOut,
  extractCacheScope,
  invalidateAccountStores,
  readInvalidationGenerations,
  readInvalidationMap,
} from './scopedStorage';

function createMemoryStorage(nativePrototype = false) {
  const data = new Map<string, string>();
  const getItem = vi.fn((key: string) => data.get(key) ?? null);
  const setItem = vi.fn((key: string, value: string) => void data.set(key, String(value)));
  const removeItem = vi.fn((key: string) => void data.delete(key));
  const proto = nativePrototype && typeof Storage !== 'undefined' ? Storage.prototype : Object.prototype;
  const storage = Object.create(proto) as Storage;
  Object.defineProperties(storage, {
    length: { get: () => data.size, enumerable: true },
    clear: { value: () => data.clear() },
    getItem: { value: getItem },
    key: { value: (index: number) => [...data.keys()][index] ?? null },
    removeItem: { value: removeItem },
    setItem: { value: setItem },
  });
  return { data, getItem, setItem, removeItem, storage };
}

class FakeBroadcastChannel {
  static peers = new Map<string, Set<FakeBroadcastChannel>>();
  onmessage: ((event: MessageEvent) => void) | null = null;
  constructor(readonly name: string) {
    let set = FakeBroadcastChannel.peers.get(name);
    if (!set) FakeBroadcastChannel.peers.set(name, (set = new Set()));
    set.add(this);
  }
  postMessage(data: unknown): void {
    for (const peer of FakeBroadcastChannel.peers.get(this.name) ?? []) {
      if (peer !== this) peer.onmessage?.({ data } as MessageEvent);
    }
  }
  close(): void {
    FakeBroadcastChannel.peers.get(this.name)?.delete(this);
  }
}

describe('scopedStorage', () => {
  const originalLocalStorage = window.localStorage;
  let activeStorage: ReturnType<typeof createMemoryStorage>;

  beforeEach(() => {
    activeStorage = createMemoryStorage(true);
    Object.defineProperty(window, 'localStorage', { value: activeStorage.storage, configurable: true, writable: true });
    Object.defineProperty(globalThis, 'localStorage', { value: activeStorage.storage, configurable: true, writable: true });
    FakeBroadcastChannel.peers.clear();
  });

  afterEach(() => {
    Object.defineProperty(window, 'localStorage', { value: originalLocalStorage, configurable: true, writable: true });
    Object.defineProperty(globalThis, 'localStorage', { value: originalLocalStorage, configurable: true, writable: true });
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('ignores inherited prototype properties when reading invalidation state', () => {
    const { storage } = createMemoryStorage();
    storage.setItem(CACHE_INVALIDATION_STORAGE_KEY, '{"*":2,"cn:user-1":5}');

    expect(readInvalidationGenerations('constructor', storage)).toEqual({ scopeGen: 0, globalGen: 2 });
    expect(readInvalidationGenerations('toString', storage)).toEqual({ scopeGen: 0, globalGen: 2 });
    expect(readInvalidationGenerations('__proto__', storage)).toEqual({ scopeGen: 0, globalGen: 2 });
    expect(readInvalidationGenerations('cn:user-1', storage)).toEqual({ scopeGen: 5, globalGen: 2 });

    const map = readInvalidationMap(CACHE_INVALIDATION_STORAGE_KEY, storage);
    expect(Object.getPrototypeOf(map)).toBeNull();
    expect(map['cn:user-1']).toBe(5);
  });

  it('bumps persisted generations and rejects incomplete colon-delimited scopes', () => {
    const { storage } = createMemoryStorage();
    expect(bumpInvalidationGeneration('cn:user-1', CACHE_INVALIDATION_STORAGE_KEY, storage)).toBe(1);
    expect(bumpInvalidationGeneration('cn:user-1', CACHE_INVALIDATION_STORAGE_KEY, storage)).toBe(2);
    expect(extractCacheScope('cn:user-1:extra')).toBe('cn:user-1');
    expect(extractCacheScope(':user-1')).toBeNull();
    expect(extractCacheScope('cn:')).toBeNull();
  });

  it('tracks nested sign-out transitions per canonical cache scope', () => {
    const onTransition = vi.fn();
    const tracker = createScopeSignOutTracker(onTransition);
    tracker.begin('cn:u1:tab-a');
    tracker.begin('cn:u1:tab-b');
    expect(tracker.isSigningOut('cn:u1')).toBe(true);
    tracker.end('cn:u1');
    expect(tracker.isSigningOut('cn:u1')).toBe(true);
    tracker.end('cn:u1');
    expect(tracker.isSigningOut('cn:u1')).toBe(false);
    tracker.end('cn:u1');
    expect(onTransition.mock.calls).toEqual([
      ['begin', 'cn:u1'],
      ['end', 'cn:u1'],
    ]);
  });

  it('caches snapshots in memory on native localStorage and invalidates on write, storage events, and BroadcastChannel', () => {
    vi.stubGlobal('BroadcastChannel', FakeBroadcastChannel);
    const key = 'test_cached_singleton_v1';
    activeStorage.data.set(key, JSON.stringify({ count: 3 }));
    const { getItem: getSpy, setItem: setSpy, data } = activeStorage;
    const decode = vi.fn((raw: string) => JSON.parse(raw) as { count: number });
    const store = createScopedStore<{ count: number }>({
      key,
      channelName: 'test_scoped_store_ch',
      defaultValue: { count: 0 },
      decode,
      encode: (value) => JSON.stringify(value),
    });

    expect(store.get()).toEqual({ count: 3 });
    expect(store.get()).toEqual({ count: 3 });
    expect(getSpy).toHaveBeenCalledTimes(1);
    expect(decode).toHaveBeenCalledTimes(1);

    expect(store.set({ count: 3 })).toBe(false);
    expect(setSpy).toHaveBeenCalledTimes(0);

    const listener = vi.fn();
    const unsub = store.subscribe(listener);
    expect(store.set({ count: 7 })).toBe(true);
    expect(listener).toHaveBeenCalledTimes(1);
    expect(store.get()).toEqual({ count: 7 });
    expect(getSpy).toHaveBeenCalledTimes(1);

    data.set(key, JSON.stringify({ count: 11 }));
    window.dispatchEvent(new StorageEvent('storage', { key }));
    expect(listener).toHaveBeenCalledTimes(2);
    expect(store.get()).toEqual({ count: 11 });
    expect(getSpy).toHaveBeenCalledTimes(2);

    data.set(key, JSON.stringify({ count: 19 }));
    const remotePeer = new FakeBroadcastChannel('test_scoped_store_ch');
    remotePeer.postMessage({ key });
    expect(listener).toHaveBeenCalledTimes(3);
    expect(store.get()).toEqual({ count: 19 });
    remotePeer.close();
    unsub();
  });

  it('enforces versioned invalidation generations and clears registered account stores together', () => {
    const prefix = 'test_account_store_v1:';
    const store = createScopedStore<string, string>({
      key: (scope) => (scope ? `${prefix}${scope}` : null),
      prefix,
      accountScoped: true,
      versioned: true,
      defaultValue: '',
      decode: (data) => (typeof data === 'string' ? data : ''),
      encode: (value) => value || null,
    });
    const gens = readInvalidationGenerations('cn:u-1');
    expect(store.set('cn:u-1', 'alpha', { expectedGenerations: gens })).toBe(true);
    expect(store.set('cn:u-2', 'beta')).toBe(true);

    bumpInvalidationGeneration('cn:u-1');
    expect(store.get('cn:u-1')).toBe('');
    expect(store.set('cn:u-1', 'stale', { expectedGenerations: gens })).toBe(false);
    invalidateAccountStores('cn:u-1', { onlyIfStale: true });
    expect(window.localStorage.getItem(`${prefix}cn:u-1`)).toBeNull();
    expect(store.get('cn:u-2')).toBe('beta');

    beginAccountStoreSignOut('cn:u-2');
    invalidateAccountStores('cn:u-2');
    expect(store.set('cn:u-2', 'blocked')).toBe(false);
    endAccountStoreSignOut('cn:u-2');
    expect(store.get('cn:u-2')).toBe('');
  });

  it('drops removed keys and caps per-storage cached entries including misses', () => {
    const decode = vi.fn((raw: string) => raw);
    const store = createScopedStore<string, string>({
      key: (id) => `test_bounded_store_v1:${id}`,
      prefix: 'test_bounded_store_v1:',
      defaultValue: '',
      decode,
      encode: (value) => value || null,
    });
    const { data: backing, storage } = createMemoryStorage();

    expect(store.set('drop-me', 'v1', { storage })).toBe(true);
    expect(store.remove('drop-me', { storage })).toBe(true);
    expect(store.remove('drop-me', { storage })).toBe(false);

    const listener = vi.fn();
    const unsub = store.subscribe('cleared-out-of-band', listener);
    expect(store.set('cleared-out-of-band', 'v1', { storage })).toBe(true);
    backing.delete('test_bounded_store_v1:cleared-out-of-band');
    expect(store.remove('cleared-out-of-band', { storage })).toBe(true);
    expect(listener).toHaveBeenCalledTimes(2);
    unsub();

    backing.set('test_bounded_store_v1:k0', 'zero');
    expect(store.get('k0', { storage })).toBe('zero');
    expect(decode).toHaveBeenCalledTimes(1);
    for (let i = 1; i <= 260; i++) {
      store.get(`missing-${i}`, { storage });
    }
    expect(store.get('k0', { storage })).toBe('zero');
    expect(decode).toHaveBeenCalledTimes(2);
  });
});
