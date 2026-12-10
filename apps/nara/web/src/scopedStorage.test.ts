import { describe, expect, it, vi } from 'vitest';
import {
  CACHE_INVALIDATION_STORAGE_KEY,
  bumpInvalidationGeneration,
  createScopeSignOutTracker,
  extractCacheScope,
  readInvalidationGenerations,
  readInvalidationMap,
} from './scopedStorage';

function createMemoryStorage(): Storage {
  const data = new Map<string, string>();
  return {
    get length() {
      return data.size;
    },
    clear: () => data.clear(),
    getItem: (key: string) => data.get(key) ?? null,
    key: (index: number) => [...data.keys()][index] ?? null,
    removeItem: (key: string) => {
      data.delete(key);
    },
    setItem: (key: string, value: string) => {
      data.set(key, value);
    },
  };
}

describe('scopedStorage', () => {
  it('ignores inherited prototype properties when reading invalidation state', () => {
    const storage = createMemoryStorage();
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
    const storage = createMemoryStorage();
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
});
