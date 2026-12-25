// Basis: Phase 1 Browser-side IndexedDB SWR persistent cache (`localCache.ts`) requirements and
// codex review fixes — account scoping, key-only cursor LRU eviction without reading transcripts,
// bounded per-thread message history, cross-tab logout invalidation, debounced writes + flush,
// and graceful degradation when IndexedDB is unavailable, blocked, or hits quota/security errors.
// Coverage gap: verifies v2 compound index key-cursor eviction, per-thread message bounding, and
// cross-tab BroadcastChannel + localStorage invalidation preventing sibling-tab write resurrection.
// Minimal failing input: cross-account reads, inserting max+1 threads (must not call getAll),
// appending >maxMessagesPerThread, or sibling tab flushing a debounced write after logout.
// Tier: unit
import { afterEach, describe, expect, it, vi } from 'vitest';
import type {
  BuddyProfile,
  RunnerDevice,
  RunnerMetaResponse,
  ThreadMessagesResponse,
  ThreadsResponse,
  UnifiedThread,
} from '../types';
import { computeThreadsSnapshotFingerprint } from './runtime/helpers';
import {
  MAX_SAVED_DIR_MODELS,
  NARA_CACHE_DB_VERSION,
  NaraLocalCache,
  boundThreadMessagesResponse,
  getSavedModelForDir,
  getSavedPermissionModeForDir,
  makeCacheScope,
  mergeExecutorComposerPrefs,
  normalizeWorkingDirPrefKey,
  resolveAuthCacheScope,
  type CachedRunnerAliases,
} from './localCache';

interface FakeIdbStats {
  threadMessagesGetAllCalls: number;
  threadMessagesPutCalls: number;
  threadMessagesReadonlyTxCount: number;
  threadMessagesReadWriteTxCount: number;
  threadAccessKeyCursorCalls: number;
  threadMessagesKeyCursorCalls: number;
  threadMessagesCountCalls: number;
  threadHistoryGetAllCalls?: number;
  threadHistoryKeyCursorCalls?: number;
}

interface FakeIdbOptions {
  openErrorName?: string;
  blockOpen?: boolean;
  failPutErrorName?: string;
  onPut?: (storeName: string, value: unknown) => void;
  stats?: FakeIdbStats;
}

function compareIdbKeys(a: unknown, b: unknown): number {
  if (Array.isArray(a) && Array.isArray(b)) {
    const len = Math.min(a.length, b.length);
    for (let i = 0; i < len; i += 1) {
      const cmp = compareIdbKeys(a[i], b[i]);
      if (cmp !== 0) return cmp;
    }
    return a.length - b.length;
  }
  if (typeof a === 'number' && typeof b === 'number') return a - b;
  return String(a).localeCompare(String(b));
}

function extractIndexKey(row: Record<string, unknown>, keyPath: string | string[]): unknown {
  if (Array.isArray(keyPath)) {
    return keyPath.map((field) => row[field]);
  }
  return row[keyPath];
}

function matchesKeyQuery(indexKey: unknown, query: unknown): boolean {
  if (query === undefined) return true;
  if (query && typeof query === 'object' && 'lower' in query && 'upper' in query) {
    const range = query as { lower: unknown; upper: unknown; lowerOpen?: boolean; upperOpen?: boolean };
    const lowCmp = compareIdbKeys(indexKey, range.lower);
    const highCmp = compareIdbKeys(indexKey, range.upper);
    if (range.lowerOpen ? lowCmp <= 0 : lowCmp < 0) return false;
    if (range.upperOpen ? highCmp >= 0 : highCmp > 0) return false;
    return true;
  }
  return compareIdbKeys(indexKey, query) === 0;
}

/**
 * Lightweight in-memory IDBFactory shim supporting object stores, single & compound indexes,
 * `count()`, `openKeyCursor()`, transactions, and injectable failure modes.
 */
function createFakeIdbFactory(opts: FakeIdbOptions = {}): IDBFactory {
  const databases = new Map<
    string,
    {
      version: number;
      stores: Map<
        string,
        {
          keyPath: string;
          rows: Map<string, Record<string, unknown>>;
          indexes: Map<string, { keyPath: string | string[]; multiEntry: boolean }>;
        }
      >;
    }
  >();

  function cloneVal<T>(value: T): T {
    return structuredClone(value);
  }

  function makeDomError(name: string): DOMException {
    return new DOMException(name, name);
  }

  function createRequest<T>(): {
    req: IDBRequest<T>;
    succeed: (val: T) => void;
    fail: (err: DOMException) => void;
  } {
    const req = {
      result: undefined as unknown as T,
      error: null as DOMException | null,
      onsuccess: null as ((this: IDBRequest<T>, ev: Event) => unknown) | null,
      onerror: null as ((this: IDBRequest<T>, ev: Event) => unknown) | null,
    } as unknown as IDBRequest<T>;
    return {
      req,
      succeed(val: T) {
        (req as unknown as { result: T }).result = val;
        req.onsuccess?.call(req, new Event('success'));
      },
      fail(err: DOMException) {
        (req as unknown as { error: DOMException }).error = err;
        req.onerror?.call(req, new Event('error'));
      },
    };
  }

  const factory = {
    open(dbName: string, version = 1): IDBOpenDBRequest {
      let dbEntry = databases.get(dbName);
      const needsUpgrade = !dbEntry || version > dbEntry.version;
      if (!dbEntry) {
        dbEntry = { version: 0, stores: new Map() };
        databases.set(dbName, dbEntry);
      }

      const storeMap = dbEntry.stores;
      const openReq = {
        result: null as unknown as IDBDatabase,
        transaction: null as unknown as IDBTransaction,
        error: null as DOMException | null,
        onsuccess: null as ((this: IDBOpenDBRequest, ev: Event) => unknown) | null,
        onerror: null as ((this: IDBOpenDBRequest, ev: Event) => unknown) | null,
        onupgradeneeded: null as ((this: IDBOpenDBRequest, ev: IDBVersionChangeEvent) => unknown) | null,
        onblocked: null as ((this: IDBOpenDBRequest, ev: Event) => unknown) | null,
      } as unknown as IDBOpenDBRequest;

      function makeStoreAdminView(storeName: string): IDBObjectStore {
        const entry = storeMap.get(storeName)!;
        return {
          indexNames: {
            contains: (idxName: string) => entry.indexes.has(idxName),
          },
          createIndex(
            idxName: string,
            idxKeyPath: string | string[],
            idxOpts?: IDBIndexParameters,
          ) {
            entry.indexes.set(idxName, {
              keyPath: idxKeyPath,
              multiEntry: Boolean(idxOpts?.multiEntry),
            });
            return {} as IDBIndex;
          },
        } as unknown as IDBObjectStore;
      }

      const db = {
        name: dbName,
        objectStoreNames: {
          contains: (name: string) => storeMap.has(name),
        },
        onversionchange: null as ((this: IDBDatabase, ev: Event) => unknown) | null,
        onclose: null as ((this: IDBDatabase, ev: Event) => unknown) | null,
        close: () => undefined,
        createObjectStore(name: string, options?: IDBObjectStoreParameters) {
          const keyPath = typeof options?.keyPath === 'string' ? options.keyPath : 'key';
          storeMap.set(name, {
            keyPath,
            rows: new Map<string, Record<string, unknown>>(),
            indexes: new Map<string, { keyPath: string | string[]; multiEntry: boolean }>(),
          });
          return makeStoreAdminView(name);
        },
        transaction(names: string | string[], mode: IDBTransactionMode = 'readonly') {
          const allowed = new Set(Array.isArray(names) ? names : [names]);
          if (opts.stats && allowed.has('threadMessages')) {
            if (mode === 'readonly') opts.stats.threadMessagesReadonlyTxCount += 1;
            else opts.stats.threadMessagesReadWriteTxCount += 1;
          }
          let pendingOps = 0;
          let failed = false;
          let finished = false;
          let scheduledComplete = false;

          const tx = {
            error: null as DOMException | null,
            oncomplete: null as ((this: IDBTransaction, ev: Event) => unknown) | null,
            onerror: null as ((this: IDBTransaction, ev: Event) => unknown) | null,
            onabort: null as ((this: IDBTransaction, ev: Event) => unknown) | null,
            objectStore(storeName: string): IDBObjectStore {
              if (!allowed.has(storeName) || !storeMap.has(storeName)) {
                throw makeDomError('NotFoundError');
              }
              const storeData = storeMap.get(storeName)!;

              const scheduleOp = <T>(fn: () => T): IDBRequest<T> => {
                const { req, succeed, fail } = createRequest<T>();
                pendingOps += 1;
                queueMicrotask(() => {
                  try {
                    const value = fn();
                    succeed(value);
                  } catch (err) {
                    const domErr =
                      err instanceof DOMException ? err : makeDomError(String(err));
                    failed = true;
                    (tx as unknown as { error: DOMException }).error = domErr;
                    fail(domErr);
                    if (!finished) {
                      finished = true;
                      tx.onerror?.call(tx, new Event('error'));
                    }
                  } finally {
                    pendingOps -= 1;
                    maybeComplete();
                  }
                });
                return req;
              };

              return {
                indexNames: {
                  contains: (idxName: string) => storeData.indexes.has(idxName),
                },
                get(key: IDBValidKey) {
                  return scheduleOp(() => {
                    const row = storeData.rows.get(String(key));
                    return row ? cloneVal(row) : undefined;
                  });
                },
                getKey(key: IDBValidKey) {
                  return scheduleOp(() => {
                    const strKey = String(key);
                    return storeData.rows.has(strKey) ? strKey : undefined;
                  });
                },
                put(value: Record<string, unknown>) {
                  return scheduleOp(() => {
                    if (opts.failPutErrorName) {
                      throw makeDomError(opts.failPutErrorName);
                    }
                    const key = String(value[storeData.keyPath]);
                    const copy = cloneVal(value);
                    storeData.rows.set(key, copy);
                    if (storeName === 'threadMessages' && opts.stats) {
                      opts.stats.threadMessagesPutCalls += 1;
                    }
                    opts.onPut?.(storeName, copy);
                    return key;
                  });
                },
                delete(key: IDBValidKey) {
                  return scheduleOp(() => {
                    storeData.rows.delete(String(key));
                    return undefined;
                  });
                },
                clear() {
                  return scheduleOp(() => {
                    storeData.rows.clear();
                    return undefined;
                  });
                },
                index(idxName: string) {
                  const idxDef = storeData.indexes.get(idxName);
                  if (!idxDef) throw makeDomError('NotFoundError');
                  const { keyPath: idxKeyPath, multiEntry } = idxDef;
                  const rowMatches = (row: Record<string, unknown>, query?: IDBValidKey | IDBKeyRange) => {
                    const keyVal = extractIndexKey(row, idxKeyPath);
                    if (multiEntry && Array.isArray(keyVal)) {
                      return keyVal.some((entry) => matchesKeyQuery(entry, query));
                    }
                    return matchesKeyQuery(keyVal, query);
                  };
                  return {
                    get(query: IDBValidKey | IDBKeyRange) {
                      return scheduleOp(() => {
                        for (const row of storeData.rows.values()) {
                          if (rowMatches(row, query)) {
                            return cloneVal(row);
                          }
                        }
                        return undefined;
                      });
                    },
                    count(query?: IDBValidKey | IDBKeyRange) {
                      return scheduleOp(() => {
                        if (storeName === 'threadMessages' && opts.stats) {
                          opts.stats.threadMessagesCountCalls += 1;
                        }
                        let total = 0;
                        for (const row of storeData.rows.values()) {
                          if (rowMatches(row, query)) {
                            total += 1;
                          }
                        }
                        return total;
                      });
                    },
                    getAll(query?: IDBValidKey | IDBKeyRange) {
                      return scheduleOp(() => {
                        if (opts.stats) {
                          if (storeName === 'threadMessages') {
                            opts.stats.threadMessagesGetAllCalls += 1;
                          } else if (storeName === 'threadHistoryPages') {
                            opts.stats.threadHistoryGetAllCalls =
                              (opts.stats.threadHistoryGetAllCalls ?? 0) + 1;
                          }
                        }
                        const out: Record<string, unknown>[] = [];
                        for (const row of storeData.rows.values()) {
                          if (rowMatches(row, query)) {
                            out.push(cloneVal(row));
                          }
                        }
                        return out;
                      });
                    },
                    getAllKeys(query?: IDBValidKey | IDBKeyRange) {
                      return scheduleOp(() => {
                        const out: string[] = [];
                        for (const [k, row] of storeData.rows.entries()) {
                          if (rowMatches(row, query)) {
                            out.push(k);
                          }
                        }
                        return out;
                      });
                    },
                    openKeyCursor(query?: IDBValidKey | IDBKeyRange) {
                      const { req, succeed } = createRequest<IDBCursor | null>();
                      if (opts.stats) {
                        if (storeName === 'threadAccess') {
                          opts.stats.threadAccessKeyCursorCalls += 1;
                        } else if (storeName === 'threadMessages') {
                          opts.stats.threadMessagesKeyCursorCalls += 1;
                        } else if (storeName === 'threadHistoryPages') {
                          opts.stats.threadHistoryKeyCursorCalls =
                            (opts.stats.threadHistoryKeyCursorCalls ?? 0) + 1;
                        }
                      }
                      pendingOps += 1;
                      queueMicrotask(() => {
                        const entries = [...storeData.rows.entries()]
                          .map(([primaryKey, row]) => ({
                            primaryKey,
                            indexKey: extractIndexKey(row, idxKeyPath),
                          }))
                          .filter((e) => matchesKeyQuery(e.indexKey, query))
                          .sort(
                            (a, b) =>
                              compareIdbKeys(a.indexKey, b.indexKey) ||
                              a.primaryKey.localeCompare(b.primaryKey),
                          );

                        let idx = 0;
                        const emitCurrent = () => {
                          if (idx >= entries.length) {
                            succeed(null);
                            pendingOps -= 1;
                            maybeComplete();
                            return;
                          }
                          const cur = entries[idx]!;
                          const cursor = {
                            key: cur.indexKey,
                            primaryKey: cur.primaryKey,
                            continue() {
                              idx += 1;
                              pendingOps += 1;
                              queueMicrotask(emitCurrent);
                            },
                          } as unknown as IDBCursor;
                          succeed(cursor);
                          pendingOps -= 1;
                          maybeComplete();
                        };
                        emitCurrent();
                      });
                      return req;
                    },
                  } as unknown as IDBIndex;
                },
              } as unknown as IDBObjectStore;
            },
          } as unknown as IDBTransaction;

          const maybeComplete = () => {
            if (scheduledComplete || finished || failed || pendingOps > 0) return;
            scheduledComplete = true;
            queueMicrotask(() => {
              scheduledComplete = false;
              if (finished || failed || pendingOps > 0) return;
              finished = true;
              tx.oncomplete?.call(tx, new Event('complete'));
            });
          };

          maybeComplete();
          return tx;
        },
      } as unknown as IDBDatabase;

      queueMicrotask(() => {
        if (opts.blockOpen) {
          openReq.onblocked?.call(openReq, new Event('blocked'));
          return;
        }
        if (opts.openErrorName) {
          (openReq as unknown as { error: DOMException }).error = makeDomError(opts.openErrorName);
          openReq.onerror?.call(openReq, new Event('error'));
          return;
        }
        (openReq as unknown as { result: IDBDatabase }).result = db;
        if (needsUpgrade) {
          dbEntry!.version = version;
          (openReq as unknown as { transaction: IDBTransaction }).transaction = {
            objectStore: (name: string) => makeStoreAdminView(name),
          } as unknown as IDBTransaction;
          openReq.onupgradeneeded?.call(openReq, new Event('upgradeneeded') as IDBVersionChangeEvent);
        }
        openReq.onsuccess?.call(openReq, new Event('success'));
      });

      return openReq;
    },
  } as unknown as IDBFactory;

  return factory;
}

function createMemoryStorage(): Storage {
  const map = new Map<string, string>();
  return {
    get length() {
      return map.size;
    },
    clear() {
      map.clear();
    },
    getItem(key: string) {
      return map.get(key) ?? null;
    },
    key(index: number) {
      return [...map.keys()][index] ?? null;
    },
    removeItem(key: string) {
      map.delete(key);
    },
    setItem(key: string, value: string) {
      map.set(key, value);
    },
  };
}

function makeThread(id: string, title: string): UnifiedThread {
  const [executorId = 'dev-1', sessionId = id] = id.split('::');
  return {
    id,
    sessionId,
    executorId,
    executorName: 'Mac Studio',
    executorOnline: true,
    title,
    preview: null,
    workingDir: '/work/cindy',
    projectDir: '/work/cindy',
    projectName: 'cindy',
    agentKind: 'claude-code',
    model: 'claude-sonnet-4-5',
    status: 'active',
    pinned: false,
    running: false,
    needsYou: false,
    waitingOn: 'none',
    pendingInteractionCount: 0,
    createdAt: 1_000,
    updatedAt: 2_000,
  };
}

function makeRunner(deviceId: string): RunnerDevice {
  return {
    deviceId,
    name: 'Mac Studio',
    online: true,
    remoteControlEnabled: true,
    busy: false,
    platform: 'darwin',
    appVersion: '1.0.0',
    lastSeenAt: 1_000,
    transport: 'agent-net',
    path: 'direct',
    rttMs: 12,
    linked: true,
    isSelf: false,
  };
}

function makeThreadsResponse(threadId: string, title: string): ThreadsResponse {
  return {
    threads: [makeThread(threadId, title)],
    buddies: [],
    counts: { total: 1, running: 0, needsYou: 0 },
    runners: [makeRunner('dev-1')],
    errors: [{ executorId: 'dev-bad', executorName: 'Bad', error: 'transient' }],
    unhealthyRunners: [{ executorId: 'dev-bad', executorName: 'Bad', error: 'transient' }],
  };
}

function makeMessagesResponse(threadKey: string, text: string): ThreadMessagesResponse {
  const [executorId = 'dev-1', sessionId = threadKey] = threadKey.split('::');
  return {
    threadId: threadKey,
    executorId,
    sessionId,
    session: { id: sessionId },
    messages: [{ id: `m-${text}`, role: 'assistant', content: text, createdAt: 1_000 }],
    pendingInteractions: [],
    inTurn: false,
  };
}

describe('NaraLocalCache (IndexedDB SWR cache)', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('derives account-scoped keys and strictly isolates accounts and regions', async () => {
    expect(makeCacheScope('cn', 'u1')).toBe('cn:u1');
    expect(makeCacheScope('cn', '  ')).toBeNull();
    expect(
      resolveAuthCacheScope({
        authenticated: true,
        region: 'global',
        user: { id: 'u2', displayName: 'Bob', email: null, kind: 'personal', orgId: null, orgName: null, role: 'member' },
      }),
    ).toBe('global:u2');
    expect(resolveAuthCacheScope({ authenticated: false, region: 'cn', user: null })).toBeNull();

    const factory = createFakeIdbFactory();
    const now = 10_000;
    const cache = new NaraLocalCache({ indexedDBFactory: factory, nowFn: () => now });

    await cache.putThreadsSnapshot('cn:user-a', 'active', makeThreadsResponse('dev-1::s1', 'User A Task'));
    await cache.putThreadsSnapshot('cn:user-b', 'active', makeThreadsResponse('dev-1::s2', 'User B Task'));
    await cache.putThreadsSnapshot('global:user-a', 'active', makeThreadsResponse('dev-1::s3', 'Global A Task'));
    await cache.putThreadMessages('cn:user-a', 'dev-1::s1', makeMessagesResponse('dev-1::s1', 'secret-a'));

    const snapA = await cache.getThreadsSnapshot('cn:user-a', 'active');
    const snapB = await cache.getThreadsSnapshot('cn:user-b', 'active');
    const snapGlobalA = await cache.getThreadsSnapshot('global:user-a', 'active');

    expect(snapA?.data.threads[0]?.title).toBe('User A Task');
    expect(snapA?.data.errors).toEqual([]);
    expect(snapA?.data.unhealthyRunners).toEqual([]);
    expect(snapB?.data.threads[0]?.title).toBe('User B Task');
    expect(snapGlobalA?.data.threads[0]?.title).toBe('Global A Task');

    expect(await cache.getThreadMessages('cn:user-b', 'dev-1::s1')).toBeNull();
    expect(await cache.getThreadMessages('global:user-a', 'dev-1::s1')).toBeNull();
    expect((await cache.getThreadMessages('cn:user-a', 'dev-1::s1'))?.data.threadId).toBe('dev-1::s1');
    cache.dispose();
  });

  it('merges runnerMeta patches atomically across NewThreadModal meta and aggregator aliases/workdirs/buddies', async () => {
    const factory = createFakeIdbFactory();
    let now = 20_000;
    const cache = new NaraLocalCache({ indexedDBFactory: factory, nowFn: () => now });

    const aliases: CachedRunnerAliases = {
      platform: 'darwin',
      aliases: [['local:/work/cindy', 'Cindy Main']],
    };
    const buddy: BuddyProfile = {
      id: 'dev-1::bot-cindy',
      botId: 'bot-cindy',
      executorId: 'dev-1',
      executorName: 'Mac Studio',
      executorOnline: true,
      name: 'Cindy',
      description: null,
      avatar: null,
      avatarColor: null,
      status: 'active',
      canonicalSessionId: 'sess-cindy',
      canonicalThreadId: 'dev-1::sess-cindy',
      sessionIds: ['sess-cindy'],
      lastActivityAt: 5_000,
      running: false,
      needsYou: false,
    };
    const meta: RunnerMetaResponse = {
      workdirs: ['/work/cindy'],
      agents: [{ id: 'claude-code', name: 'Claude Code' }],
      agentsLoadError: null,
      providers: [],
    };

    await cache.putRunnerMeta('cn:u1', 'dev-1', {
      projectAliases: aliases,
      recentWorkdirs: ['/work/cindy'],
      buddies: [buddy],
    });
    now += 100;
    await cache.putRunnerMeta('cn:u1', 'dev-1', { meta });
    await cache.putRunnerMeta('cn:u2', 'dev-1', { recentWorkdirs: ['/other'] });

    const merged = await cache.getRunnerMeta('cn:u1', 'dev-1');
    expect(merged?.projectAliases).toEqual(aliases);
    expect(merged?.recentWorkdirs).toEqual(['/work/cindy']);
    expect(merged?.buddies).toHaveLength(1);
    expect(merged?.meta).toEqual(meta);

    const allU1 = await cache.getAllRunnerMeta('cn:u1');
    expect(allU1).toHaveLength(1);
    expect(allU1[0]?.deviceId).toBe('dev-1');
    cache.dispose();
  });

  it('evicts least-recently-used threadMessages via threadAccess key-only cursor, uses readonly reads without rewriting transcripts, and strips ephemeral control state', async () => {
    const stats: FakeIdbStats = {
      threadMessagesGetAllCalls: 0,
      threadMessagesPutCalls: 0,
      threadMessagesReadonlyTxCount: 0,
      threadMessagesReadWriteTxCount: 0,
      threadAccessKeyCursorCalls: 0,
      threadMessagesKeyCursorCalls: 0,
      threadMessagesCountCalls: 0,
    };
    const factory = createFakeIdbFactory({ stats });
    let now = 1_000;
    const cache = new NaraLocalCache({
      indexedDBFactory: factory,
      maxThreadMessages: 3,
      maxMessagesPerThread: 5,
      nowFn: () => now,
    });

    // Verify per-thread message bounding keeps newest 5 messages AND clears stale inTurn/pendingInteractions
    const largeThread: ThreadMessagesResponse = {
      threadId: 'dev-1::t1',
      executorId: 'dev-1',
      sessionId: 't1',
      session: null,
      messages: Array.from({ length: 8 }, (_, idx) => ({
        id: `m-${idx + 1}`,
        role: 'assistant',
        content: `msg-${idx + 1}`,
        createdAt: (idx + 1) * 1_000,
      })),
      pendingInteractions: [{ requestId: 'req-stale', kind: 'permission' }],
      inTurn: true,
    };
    const boundedPreview = boundThreadMessagesResponse(largeThread, 5);
    expect((boundedPreview.messages as Array<{ id: string }>).map((m) => m.id)).toEqual([
      'm-4',
      'm-5',
      'm-6',
      'm-7',
      'm-8',
    ]);
    expect(boundedPreview.inTurn).toBe(false);
    expect(boundedPreview.pendingInteractions).toEqual([]);

    expect(await cache.putThreadMessages('cn:u1', 'dev-1::t1', largeThread)).toBe(true);
    now = 2_000;
    expect(await cache.putThreadMessages('cn:u1', 'dev-1::t2', makeMessagesResponse('dev-1::t2', 'two'))).toBe(true);
    now = 3_000;
    expect(await cache.putThreadMessages('cn:u1', 'dev-1::t3', makeMessagesResponse('dev-1::t3', 'three'))).toBe(true);
    expect(await cache.putThreadMessages('cn:u2', 'dev-1::other', makeMessagesResponse('dev-1::other', 'other'))).toBe(true);

    // At or under capacity: zero getAll, zero cursor scans, 4 puts
    expect(stats.threadMessagesGetAllCalls).toBe(0);
    expect(stats.threadAccessKeyCursorCalls).toBe(0);
    expect(stats.threadMessagesKeyCursorCalls).toBe(0);
    expect(stats.threadMessagesPutCalls).toBe(4);
    expect(stats.threadMessagesReadWriteTxCount).toBe(4);

    // Touch t1 via read: MUST use readonly tx and MUST NOT rewrite threadMessages!
    now = 4_000;
    const touched = await cache.getThreadMessages('cn:u1', 'dev-1::t1');
    expect(touched?.lastAccessedAt).toBe(4_000);
    expect(touched?.data.inTurn).toBe(false);
    expect(touched?.data.pendingInteractions).toEqual([]);
    expect((touched?.data.messages as Array<{ id: string }>).map((m) => m.id)).toEqual([
      'm-4',
      'm-5',
      'm-6',
      'm-7',
      'm-8',
    ]);
    expect(stats.threadMessagesReadonlyTxCount).toBe(1);
    expect(stats.threadMessagesReadWriteTxCount).toBe(4);
    expect(stats.threadMessagesPutCalls).toBe(4);

    // Writing t4 exceeds maxThreadMessages=3 -> opens key cursor on lightweight threadAccess store and evicts t2
    now = 5_000;
    await cache.putThreadMessages('cn:u1', 'dev-1::t4', makeMessagesResponse('dev-1::t4', 'four'));

    expect(stats.threadMessagesGetAllCalls).toBe(0);
    expect(stats.threadAccessKeyCursorCalls).toBe(1);
    expect(stats.threadMessagesKeyCursorCalls).toBe(0);
    expect(await cache.getThreadMessages('cn:u1', 'dev-1::t2')).toBeNull();
    expect(await cache.getThreadMessages('cn:u1', 'dev-1::t1')).not.toBeNull();
    expect(await cache.getThreadMessages('cn:u1', 'dev-1::t3')).not.toBeNull();
    expect(await cache.getThreadMessages('cn:u1', 'dev-1::t4')).not.toBeNull();
    expect(await cache.getThreadMessages('cn:u2', 'dev-1::other')).not.toBeNull();

    // touchThreadAccess returns true for existing transcript and false for evicted/absent transcript
    // without creating orphan threadAccess rows (#6).
    now = 5_500;
    expect(await cache.touchThreadAccess('cn:u1', 'dev-1::t4')).toBe(true);
    now = 6_000;
    expect(await cache.touchThreadAccess('cn:u1', 'dev-1::t1')).toBe(true);
    expect(await cache.touchThreadAccess('cn:u1', 'dev-1::t2')).toBe(false);
    expect(await cache.touchThreadAccess('cn:u1', 'dev-1::never-existed')).toBe(false);

    // Inject an orphan threadAccess row with an ancient timestamp and verify eviction cleans it up
    // WITHOUT under-evicting real threadMessages (count stays strictly <= maxThreadMessages=3).
    const db = await new Promise<IDBDatabase>((resolve) => {
      const req = factory.open('nara_local_cache_v1', NARA_CACHE_DB_VERSION);
      req.onsuccess = () => resolve(req.result);
    });
    const orphanTx = db.transaction('threadAccess', 'readwrite');
    orphanTx.objectStore('threadAccess').put({
      key: 'cn:u1::dev-1::orphan',
      scope: 'cn:u1',
      threadKey: 'dev-1::orphan',
      lastAccessedAt: 1,
    });
    await new Promise<void>((resolve) => {
      orphanTx.oncomplete = () => resolve();
    });

    now = 7_000;
    await cache.putThreadMessages('cn:u1', 'dev-1::t5', makeMessagesResponse('dev-1::t5', 'five'));
    // Orphan removed AND oldest real transcript (t3, lastAccessedAt=3000) evicted; t1 (6000), t4 (5000), t5 (7000) kept!
    expect(await cache.getThreadMessages('cn:u1', 'dev-1::t3')).toBeNull();
    expect(await cache.getThreadMessages('cn:u1', 'dev-1::t1')).not.toBeNull();
    expect(await cache.getThreadMessages('cn:u1', 'dev-1::t4')).not.toBeNull();
    expect(await cache.getThreadMessages('cn:u1', 'dev-1::t5')).not.toBeNull();
    cache.dispose();
  });

  // Basis: transcript prefetch (sidebar hover, startup warm-up) reads transcripts nobody has opened;
  // docs/dev-rules/engineering-conventions.md §8.2 forbids persistent writes on such read paths.
  // Coverage gap: every existing read went through the touching path, so nothing pinned that a
  // speculative read leaves the persisted eviction order alone.
  // Minimal failing input: a full cache, a `touchAccess: false` read of the least recently used
  // transcript, then one more write: the touching read would evict the other transcript instead.
  // Tier: unit
  it('leaves the eviction order alone when a transcript is read without touching access', async () => {
    let now = 1_000;
    const cache = new NaraLocalCache({
      indexedDBFactory: createFakeIdbFactory(),
      maxThreadMessages: 2,
      nowFn: () => now,
    });
    await cache.putThreadMessages('cn:u1', 'dev-1::t1', makeMessagesResponse('dev-1::t1', 'one'));
    now = 2_000;
    await cache.putThreadMessages('cn:u1', 'dev-1::t2', makeMessagesResponse('dev-1::t2', 'two'));

    now = 3_000;
    const peeked = await cache.getThreadMessages('cn:u1', 'dev-1::t1', { touchAccess: false });
    expect(peeked?.data.threadId).toBe('dev-1::t1');
    expect(peeked?.lastAccessedAt).toBe(1_000);

    now = 4_000;
    await cache.putThreadMessages('cn:u1', 'dev-1::t3', makeMessagesResponse('dev-1::t3', 'three'));
    expect(await cache.getThreadMessages('cn:u1', 'dev-1::t1')).toBeNull();
    expect(await cache.getThreadMessages('cn:u1', 'dev-1::t2')).not.toBeNull();
    cache.dispose();
  });

  it('debounces rapid thread message writes, flushes on demand, and cancels pending writes across sibling tabs on clearScope', async () => {
    vi.useFakeTimers();
    const storage = createMemoryStorage();
    vi.stubGlobal('localStorage', storage);

    // Fake BroadcastChannel bus connecting Tab A and Tab B
    const channelPeers = new Set<{ onmessage: ((ev: MessageEvent) => void) | null }>();
    class FakeBroadcastChannel {
      onmessage: ((ev: MessageEvent) => void) | null = null;
      constructor(_name: string) {
        channelPeers.add(this);
      }
      postMessage(data: unknown) {
        for (const peer of channelPeers) {
          if (peer !== this) {
            peer.onmessage?.({ data } as MessageEvent);
          }
        }
      }
      close() {
        channelPeers.delete(this);
      }
    }
    vi.stubGlobal('BroadcastChannel', FakeBroadcastChannel);

    let putCount = 0;
    const factory = createFakeIdbFactory({
      onPut(storeName) {
        if (storeName === 'threadMessages') putCount += 1;
      },
    });
    const tabA = new NaraLocalCache({ indexedDBFactory: factory, writeDebounceMs: 500 });
    const tabB = new NaraLocalCache({ indexedDBFactory: factory, writeDebounceMs: 500 });

    const tabBInvalidated: Array<string | null> = [];
    tabB.onScopeInvalidated((s) => tabBInvalidated.push(s));

    // Rapid burst in Tab A coalesces into one IDB write after 500ms
    tabA.scheduleThreadMessagesWrite('cn:u1', 'dev-1::s1', makeMessagesResponse('dev-1::s1', 'v1'));
    tabA.scheduleThreadMessagesWrite('cn:u1', 'dev-1::s1', makeMessagesResponse('dev-1::s1', 'v2'));
    tabA.scheduleThreadMessagesWrite('cn:u1', 'dev-1::s1', makeMessagesResponse('dev-1::s1', 'v3'));

    const immediate = await tabA.getThreadMessages('cn:u1', 'dev-1::s1');
    expect((immediate?.data.messages as Array<{ content: string }>)[0]?.content).toBe('v3');
    expect(putCount).toBe(0);

    await vi.advanceTimersByTimeAsync(500);
    expect(putCount).toBe(1);

    // Explicit flush persists immediately
    tabA.scheduleThreadMessagesWrite('cn:u1', 'dev-1::s2', makeMessagesResponse('dev-1::s2', 'flush-me'));
    await tabA.flushPendingWrites('cn:u1');
    expect(putCount).toBe(2);

    // Sibling Tab B has a pending debounced write AND User 2 has data in IDB
    await tabA.putThreadsSnapshot('cn:u2', 'active', makeThreadsResponse('dev-1::s9', 'User 2'));
    tabB.scheduleThreadMessagesWrite(
      'cn:u1',
      'dev-1::s3',
      makeMessagesResponse('dev-1::s3', 'sibling-must-not-resurrect'),
    );

    // Tab A signs out -> clears IDB AND notifies Tab B so Tab B cancels its debounced write
    await tabA.clearScope('cn:u1');
    expect(tabBInvalidated).toEqual(['cn:u1']);

    await vi.advanceTimersByTimeAsync(1_000);
    await tabB.flushPendingWrites();

    expect(await tabA.getThreadMessages('cn:u1', 'dev-1::s1')).toBeNull();
    expect(await tabA.getThreadMessages('cn:u1', 'dev-1::s3')).toBeNull();
    expect(await tabB.getThreadMessages('cn:u1', 'dev-1::s3')).toBeNull();
    expect((await tabA.getThreadsSnapshot('cn:u2', 'active'))?.data.threads[0]?.title).toBe('User 2');

    // Even when localStorage.setItem throws QuotaExceededError (generation === 0),
    // BroadcastChannel eventId MUST still invalidate sibling tabs and cancel pending writes!
    const fullStorage: Storage = {
      ...storage,
      get length() {
        return storage.length;
      },
      key: (i) => storage.key(i),
      getItem: (k) => storage.getItem(k),
      removeItem: (k) => storage.removeItem(k),
      clear: () => storage.clear(),
      setItem() {
        throw new DOMException('QuotaExceededError', 'QuotaExceededError');
      },
    };
    vi.stubGlobal('localStorage', fullStorage);
    tabB.scheduleThreadMessagesWrite(
      'cn:u1',
      'dev-1::s-quota',
      makeMessagesResponse('dev-1::s-quota', 'must-cancel-even-when-ls-full'),
    );
    await tabA.clearScope('cn:u1');
    expect(tabBInvalidated).toEqual(['cn:u1', 'cn:u1']);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(await tabA.getThreadMessages('cn:u1', 'dev-1::s-quota')).toBeNull();

    // Even WITHOUT BroadcastChannel (e.g. direct localStorage persisted generation mismatch),
    // a sibling tab's stale pending write cannot resurrect data after clearScope.
    vi.stubGlobal('localStorage', storage);
    vi.stubGlobal('BroadcastChannel', undefined);
    const tabC = new NaraLocalCache({ indexedDBFactory: factory, writeDebounceMs: 500 });
    tabC.scheduleThreadMessagesWrite('cn:u1', 'dev-1::s4', makeMessagesResponse('dev-1::s4', 'stale-c'));
    await tabA.clearScope('cn:u1');
    await vi.advanceTimersByTimeAsync(1_000);
    expect(await tabA.getThreadMessages('cn:u1', 'dev-1::s4')).toBeNull();

    await tabA.clearAll();
    expect(await tabA.getThreadsSnapshot('cn:u2', 'active')).toBeNull();
    tabA.dispose();
    tabB.dispose();
    tabC.dispose();
  });

  it('degrades silently and reports false commit status when IndexedDB is unavailable, throws SecurityError, is blocked, or hits QuotaExceededError', async () => {
    const noIdb = new NaraLocalCache({ indexedDBFactory: null });
    await expect(noIdb.putThreadsSnapshot('cn:u1', 'active', makeThreadsResponse('dev-1::s1', 'T'))).resolves.toBe(false);
    await expect(noIdb.putRunnerMeta('cn:u1', 'dev-1', { recentWorkdirs: ['/a'] })).resolves.toBe(false);
    await expect(noIdb.getThreadsSnapshot('cn:u1', 'active')).resolves.toBeNull();
    await expect(noIdb.getAllRunnerMeta('cn:u1')).resolves.toEqual([]);
    await expect(noIdb.clearScope('cn:u1')).resolves.toBeUndefined();

    const origDesc = Object.getOwnPropertyDescriptor(globalThis, 'indexedDB');
    Object.defineProperty(globalThis, 'indexedDB', {
      configurable: true,
      get() {
        throw new DOMException('Access denied', 'SecurityError');
      },
    });
    try {
      const throwingGlobal = new NaraLocalCache();
      await expect(throwingGlobal.getThreadMessages('cn:u1', 'dev-1::s1')).resolves.toBeNull();
      await expect(
        throwingGlobal.putThreadMessages('cn:u1', 'dev-1::s1', makeMessagesResponse('dev-1::s1', 'hi')),
      ).resolves.toBe(false);
    } finally {
      if (origDesc) {
        Object.defineProperty(globalThis, 'indexedDB', origDesc);
      } else {
        delete (globalThis as { indexedDB?: unknown }).indexedDB;
      }
    }

    const openErrCache = new NaraLocalCache({
      indexedDBFactory: createFakeIdbFactory({ openErrorName: 'SecurityError' }),
    });
    await expect(openErrCache.getThreadsSnapshot('cn:u1', 'active')).resolves.toBeNull();

    const blockedCache = new NaraLocalCache({
      indexedDBFactory: createFakeIdbFactory({ blockOpen: true }),
    });
    await expect(blockedCache.getThreadsSnapshot('cn:u1', 'active')).resolves.toBeNull();

    const quotaCache = new NaraLocalCache({
      indexedDBFactory: createFakeIdbFactory({ failPutErrorName: 'QuotaExceededError' }),
    });
    await expect(
      quotaCache.putThreadMessages('cn:u1', 'dev-1::s1', makeMessagesResponse('dev-1::s1', 'big')),
    ).resolves.toBe(false);
    await expect(quotaCache.getThreadMessages('cn:u1', 'dev-1::s1')).resolves.toBeNull();
  });

  it('caches older thread history pages by anchor, chains spill chunks, reconnects mid-chunk cursors via O(1) index without scanning bodies, evicts from the far end of the chain, respects clearedAt, and cleans up on LRU eviction or clearScope', async () => {
    const stats: FakeIdbStats = {
      threadMessagesGetAllCalls: 0,
      threadMessagesPutCalls: 0,
      threadMessagesReadonlyTxCount: 0,
      threadMessagesReadWriteTxCount: 0,
      threadAccessKeyCursorCalls: 0,
      threadMessagesKeyCursorCalls: 0,
      threadMessagesCountCalls: 0,
      threadHistoryGetAllCalls: 0,
      threadHistoryKeyCursorCalls: 0,
    };
    const factory = createFakeIdbFactory({ stats });
    let now = 1_000;
    const cache = new NaraLocalCache({
      indexedDBFactory: factory,
      maxThreadMessages: 2,
      maxMessagesPerThread: 4,
      maxHistoryPagesPerThread: 2,
      nowFn: () => now,
    });

    const mkMsg = (n: number) => ({
      id: `m-${n}`,
      rowid: n,
      role: n % 2 === 0 ? 'assistant' : 'user',
      content: `msg-${n}`,
      createdAt: 1_795_900_000_000 + n * 1_000,
    });

    // Truncating via boundThreadMessagesResponse upgrades hasMoreOlder to true
    const truncated = boundThreadMessagesResponse(
      {
        threadId: 'dev-1::t1',
        executorId: 'dev-1',
        sessionId: 't1',
        session: null,
        messages: [mkMsg(1), mkMsg(2), mkMsg(3), mkMsg(4), mkMsg(5)],
        pendingInteractions: [],
        inTurn: false,
        hasMoreOlder: false,
      },
      4,
    );
    expect(truncated.hasMoreOlder).toBe(true);
    expect((truncated.messages as Array<{ id: string }>).map((m) => m.id)).toEqual([
      'm-2',
      'm-3',
      'm-4',
      'm-5',
    ]);

    await cache.putThreadMessages('cn:u1', 'dev-1::t1', makeMessagesResponse('dev-1::t1', 'hot-t1'));
    // Store two chained older chunks: small spill [m-6, m-7] anchored at m-8 + older [m-1..m-5] anchored at m-6
    expect(
      await cache.putOlderThreadHistoryPage('cn:u1', 'dev-1::t1', {
        anchorId: 'm-8',
        messages: [mkMsg(6), mkMsg(7)],
        reachedStart: false,
        clearedAt: null,
      }),
    ).toBe(true);
    expect(
      await cache.putOlderThreadHistoryPage('cn:u1', 'dev-1::t1', {
        anchorId: 'm-6',
        messages: [mkMsg(1), mkMsg(2), mkMsg(3), mkMsg(4), mkMsg(5)],
        reachedStart: true,
        clearedAt: null,
      }),
    ).toBe(true);

    // Account isolation: another user cannot read cn:u1 history pages
    expect(await cache.getOlderThreadHistoryPage('cn:u2', 'dev-1::t1', 'm-8', null, 10)).toBeNull();

    // Fast path chains small spill chunk [m-6, m-7] with [m-1..m-5] up to targetCount=10 and sees reachedStart
    const chained = await cache.getOlderThreadHistoryPage('cn:u1', 'dev-1::t1', 'm-8', null, 10);
    expect(chained?.messages.map((m) => m.id)).toEqual(['m-1', 'm-2', 'm-3', 'm-4', 'm-5', 'm-6', 'm-7']);
    expect(chained?.hasMoreOlder).toBe(false);

    // Mid-chunk fallback: querying before m-4 reconnects inside [m-1..m-5] -> returns [m-1, m-2, m-3]
    const midHit = await cache.getOlderThreadHistoryPage('cn:u1', 'dev-1::t1', 'm-4', null, 10);
    expect(midHit?.messages.map((m) => m.id)).toEqual(['m-1', 'm-2', 'm-3']);
    expect(midHit?.hasMoreOlder).toBe(false);

    // Querying before m-1 (start of reachedStart chunk) returns empty with hasMoreOlder=false
    const atStart = await cache.getOlderThreadHistoryPage('cn:u1', 'dev-1::t1', 'm-1', null, 10);
    expect(atStart).toEqual({ messages: [], hasMoreOlder: false });

    // ClearedAt mismatch misses stale chunks without calling getAll on threadHistoryPages
    expect(await cache.getOlderThreadHistoryPage('cn:u1', 'dev-1::t1', 'm-8', 999_000, 10)).toBeNull();
    expect(await cache.getOlderThreadHistoryPage('cn:u1', 'dev-1::t1', 'missing-cursor', null, 10)).toBeNull();
    expect(stats.threadHistoryGetAllCalls).toBe(0);

    // Writing a 3rd page (even older far-end page) when maxHistoryPagesPerThread=2 evicts from the
    // far end via key-only cursor so the entry-point chunk closest to the latest-page cache stays intact!
    now = 1_500;
    await cache.putOlderThreadHistoryPage('cn:u1', 'dev-1::t1', {
      anchorId: 'm-1',
      messages: [mkMsg(-2), mkMsg(-1)],
      reachedStart: true,
      clearedAt: null,
    });
    expect(stats.threadHistoryGetAllCalls).toBe(0);
    expect(stats.threadHistoryKeyCursorCalls).toBe(1);
    // Entry point anchored at m-8 MUST survive; far-end chunk anchored at m-1 is evicted.
    expect((await cache.getOlderThreadHistoryPage('cn:u1', 'dev-1::t1', 'm-8', null, 2))?.messages.map((m) => m.id)).toEqual([
      'm-6',
      'm-7',
    ]);
    expect(await cache.getOlderThreadHistoryPage('cn:u1', 'dev-1::t1', 'm-1', null, 10)).toEqual({
      messages: [],
      hasMoreOlder: false,
    });

    // LRU eviction of t1 from threadMessages MUST also purge t1's threadHistoryPages
    now = 2_000;
    await cache.putThreadMessages('cn:u1', 'dev-1::t2', makeMessagesResponse('dev-1::t2', 'hot-t2'));
    now = 3_000;
    await cache.putThreadMessages('cn:u1', 'dev-1::t3', makeMessagesResponse('dev-1::t3', 'hot-t3'));
    expect(await cache.getThreadMessages('cn:u1', 'dev-1::t1')).toBeNull();
    expect(await cache.getOlderThreadHistoryPage('cn:u1', 'dev-1::t1', 'm-8', null, 10)).toBeNull();

    // clearScope purges threadHistoryPages only for the cleared scope
    await cache.putOlderThreadHistoryPage('cn:u1', 'dev-1::t2', {
      anchorId: 'm-10',
      messages: [mkMsg(1)],
      reachedStart: true,
      clearedAt: null,
    });
    await cache.putOlderThreadHistoryPage('cn:u2', 'dev-1::t2', {
      anchorId: 'm-10',
      messages: [mkMsg(1)],
      reachedStart: true,
      clearedAt: null,
    });
    await cache.clearScope('cn:u1');
    expect(await cache.getOlderThreadHistoryPage('cn:u1', 'dev-1::t2', 'm-10', null, 10)).toBeNull();
    expect(
      (await cache.getOlderThreadHistoryPage('cn:u2', 'dev-1::t2', 'm-10', null, 10))?.messages.map(
        (m) => m.id,
      ),
    ).toEqual(['m-1']);

    cache.dispose();
  });

  // Basis: Persisting user preferences (last-used model, working directory, executor, and last-viewed route)
  // in IndexedDB with strict account-scope isolation and sign-out cleanup.
  // Coverage gap: Prior tests did not cover the v6 `userPrefs` object store or partial patch merging.
  // Minimal failing input: Patching `lastWorkingDir` after `lastModel` (including explicit `""` for Dialogue),
  // reading across two scopes, or calling `clearScope`.
  // Tier: unit
  it('persists account-scoped userPrefs (model, workingDir, executor, lastViewedRoute) and wipes on clearScope', async () => {
    const idb = createFakeIdbFactory();
    let now = 5_000;
    const cache = new NaraLocalCache({
      indexedDBFactory: idb,
      nowFn: () => now,
      writeDebounceMs: 0,
    });

    // Save scope prefs (executor + last viewed route) and per-executor model + workingDir
    await cache.putScopePrefs('cn:u1', {
      lastExecutorId: 'dev-mac',
      lastViewedRoute: {
        kind: 'threads',
        statusMode: 'active',
        threadId: 'dev-mac::sess-42',
      },
    });
    await cache.putExecutorComposerPrefs('cn:u1', 'dev-mac', {
      lastModel: {
        itemId: 'builtin:anthropic:claude-sonnet-4-5',
        harness: 'claude-code',
        effort: 'high',
        speed: false,
      },
    });
    // Patching only workingDir must preserve lastModel
    now = 6_000;
    await cache.putExecutorComposerPrefs('cn:u1', 'dev-mac', {
      lastWorkingDir: '/Users/dev/cindy',
    });
    // Explicit empty string "" must be persisted (Dialogue / no directory)
    await cache.putExecutorComposerPrefs('cn:u1', 'dev-win', {
      lastWorkingDir: '',
    });
    // Different scope must be isolated
    await cache.putExecutorComposerPrefs('global:u2', 'dev-mac', {
      lastWorkingDir: '/Users/other/repo',
    });

    const u1Prefs = await cache.getAllUserPrefs('cn:u1');
    const scopeRow = u1Prefs.find((p) => p.kind === 'scope');
    const macRow = u1Prefs.find((p) => p.kind === 'executor' && p.deviceId === 'dev-mac');
    const winRow = u1Prefs.find((p) => p.kind === 'executor' && p.deviceId === 'dev-win');

    expect(scopeRow?.scopePrefs).toMatchObject({
      lastExecutorId: 'dev-mac',
      lastViewedRoute: {
        kind: 'threads',
        statusMode: 'active',
        threadId: 'dev-mac::sess-42',
      },
    });
    expect(macRow?.executorPrefs).toMatchObject({
      lastModel: {
        itemId: 'builtin:anthropic:claude-sonnet-4-5',
        harness: 'claude-code',
        effort: 'high',
        speed: false,
      },
      lastWorkingDir: '/Users/dev/cindy',
    });
    expect(winRow?.executorPrefs?.lastWorkingDir).toBe('');

    // Clearing lastViewedRoute with null removes it while preserving lastExecutorId
    await cache.putScopePrefs('cn:u1', { lastViewedRoute: null });
    const afterClearRoute = (await cache.getAllUserPrefs('cn:u1')).find((p) => p.kind === 'scope');
    expect(afterClearRoute?.scopePrefs?.lastExecutorId).toBe('dev-mac');
    expect(afterClearRoute?.scopePrefs?.lastViewedRoute).toBeUndefined();

    // clearScope removes cn:u1 prefs without affecting global:u2
    await cache.clearScope('cn:u1');
    expect(await cache.getAllUserPrefs('cn:u1')).toEqual([]);
    const u2Prefs = await cache.getAllUserPrefs('global:u2');
    expect(u2Prefs).toHaveLength(1);
    expect(u2Prefs[0]?.executorPrefs?.lastWorkingDir).toBe('/Users/other/repo');

    cache.dispose();
  });

  // Basis: Per-directory model/harness/effort memory in Nara NewThreadModal must normalize paths
  // (POSIX trailing slashes, Windows backslashes/case, empty string for Dialogue), preserve sibling
  // directories across partial patches, and cap stored directory entries via LRU eviction.
  // Coverage gap: Prior userPrefs tests only stored a single executor-wide `lastModel`.
  // Minimal failing input: Saving distinct selections for `/Users/dev/cindy/`, `C:\Work\App\`, and
  // `""` (Dialogue), then reading with normalized equivalents or exceeding `MAX_SAVED_DIR_MODELS`.
  // Tier: unit
  it('persists per-directory lastModelByDir with path normalization and LRU capping', async () => {
    expect(normalizeWorkingDirPrefKey('')).toBe('');
    expect(normalizeWorkingDirPrefKey('   ')).toBe('');
    expect(normalizeWorkingDirPrefKey('/')).toBe('/');
    expect(normalizeWorkingDirPrefKey('/Users/dev/cindy///')).toBe('/Users/dev/cindy');
    expect(normalizeWorkingDirPrefKey('C:\\Users\\Dev\\Cindy\\')).toBe('c:/users/dev/cindy');
    expect(normalizeWorkingDirPrefKey('\\\\?\\C:\\Users\\Dev\\Cindy')).toBe('c:/users/dev/cindy');
    expect(normalizeWorkingDirPrefKey('\\\\Server\\Share\\Repo\\')).toBe('//server/share/repo');

    const idb = createFakeIdbFactory();
    let now = 10_000;
    const cache = new NaraLocalCache({
      indexedDBFactory: idb,
      nowFn: () => now,
      writeDebounceMs: 0,
    });

    const repoAModel = {
      itemId: 'builtin:anthropic:claude-opus-4-6',
      harness: 'claude-code' as const,
      effort: 'high',
      speed: false as const,
    };
    const repoBModel = {
      itemId: 'builtin:openai:gpt-5.4',
      harness: 'codex' as const,
      effort: 'xhigh',
      speed: true as const,
    };
    const dialogueModel = {
      itemId: 'builtin:anthropic:claude-sonnet-4-5',
      harness: 'pi' as const,
      effort: 'low',
      speed: false as const,
    };

    await cache.putExecutorComposerPrefs('cn:u1', 'dev-mac', {
      lastModel: repoAModel,
      lastModelForDir: { workingDir: '/Users/dev/cindy/', model: repoAModel },
      lastWorkingDir: '/Users/dev/cindy',
    });
    now = 11_000;
    await cache.putExecutorComposerPrefs('cn:u1', 'dev-mac', {
      lastModel: repoBModel,
      lastModelForDir: { workingDir: 'C:\\Work\\App\\', model: repoBModel },
    });
    now = 12_000;
    await cache.putExecutorComposerPrefs('cn:u1', 'dev-mac', {
      lastModelForDir: { workingDir: '   ', model: dialogueModel },
    });

    const prefs = (await cache.getAllUserPrefs('cn:u1')).find(
      (p) => p.kind === 'executor' && p.deviceId === 'dev-mac',
    )?.executorPrefs;
    expect(getSavedModelForDir(prefs, '/Users/dev/cindy')).toEqual(repoAModel);
    expect(getSavedModelForDir(prefs, 'c:/work/app')).toEqual(repoBModel);
    expect(getSavedModelForDir(prefs, '')).toEqual(dialogueModel);
    expect(getSavedModelForDir(prefs, '/Users/dev/unseen')).toBeNull();
    expect(prefs?.lastWorkingDir).toBe('/Users/dev/cindy');

    // LRU cap keeps the most recently updated MAX_SAVED_DIR_MODELS entries.
    let merged = prefs;
    for (let i = 0; i < MAX_SAVED_DIR_MODELS + 5; i += 1) {
      merged = mergeExecutorComposerPrefs(
        merged,
        {
          lastModelForDir: {
            workingDir: `/workspace/repo-${i}`,
            model: { ...repoAModel, effort: i % 2 === 0 ? 'low' : 'high' },
          },
        },
        20_000 + i,
      );
    }
    expect(Object.keys(merged?.lastModelByDir ?? {})).toHaveLength(MAX_SAVED_DIR_MODELS);
    expect(getSavedModelForDir(merged, '/workspace/repo-0')).toBeNull();
    expect(getSavedModelForDir(merged, `/workspace/repo-${MAX_SAVED_DIR_MODELS + 4}`)).not.toBeNull();

    // Per-directory permission mode persists independently with path normalization & LRU cap.
    await cache.putExecutorComposerPrefs('cn:u1', 'dev-mac', {
      lastPermissionMode: 'bypassPermissions',
      lastPermissionModeForDir: { workingDir: '/workspace/repo-a/', permissionMode: 'ask' },
    });
    await cache.putExecutorComposerPrefs('cn:u1', 'dev-mac', {
      lastPermissionModeForDir: { workingDir: 'C:\\Work\\App\\', permissionMode: 'bypassPermissions' },
    });
    await cache.putExecutorComposerPrefs('cn:u1', 'dev-mac', {
      lastPermissionModeForDir: { workingDir: '  ', permissionMode: 'acceptEdits' },
    });
    const permPrefs = (await cache.getAllUserPrefs('cn:u1')).find(
      (p) => p.kind === 'executor' && p.deviceId === 'dev-mac',
    )?.executorPrefs;
    expect(getSavedPermissionModeForDir(permPrefs, '/workspace/repo-a')).toBe('ask');
    expect(getSavedPermissionModeForDir(permPrefs, 'c:/work/app')).toBe('bypassPermissions');
    expect(getSavedPermissionModeForDir(permPrefs, '')).toBe('acceptEdits');
    expect(getSavedPermissionModeForDir(permPrefs, '/workspace/unseen')).toBeNull();

    let permMerged = permPrefs;
    for (let i = 0; i < MAX_SAVED_DIR_MODELS + 3; i += 1) {
      permMerged = mergeExecutorComposerPrefs(
        permMerged,
        {
          lastPermissionModeForDir: {
            workingDir: `/workspace/perm-${i}`,
            permissionMode: i % 2 === 0 ? 'ask' : 'bypassPermissions',
          },
        },
        30_000 + i,
      );
    }
    expect(Object.keys(permMerged?.lastPermissionModeByDir ?? {})).toHaveLength(
      MAX_SAVED_DIR_MODELS,
    );
    expect(getSavedPermissionModeForDir(permMerged, '/workspace/perm-0')).toBeNull();
    expect(
      getSavedPermissionModeForDir(permMerged, `/workspace/perm-${MAX_SAVED_DIR_MODELS + 2}`),
    ).toBe('ask');

    cache.dispose();
  });

  it('writes, deletes, and clears available stores on a partial v6 schema', async () => {
    const factory = createFakeIdbFactory();
    await new Promise<void>((resolve) => {
      const req = factory.open('partial_v6', NARA_CACHE_DB_VERSION);
      req.onupgradeneeded = () => {
        for (const name of ['threadMessages', 'threadAccess']) {
          const store = req.result.createObjectStore(name, { keyPath: 'key' });
          store.createIndex('by_scope', 'scope', { unique: false });
          store.createIndex('by_scope_access', ['scope', 'lastAccessedAt'], { unique: false });
        }
      };
      req.onsuccess = () => resolve();
    });

    const cache = new NaraLocalCache({ dbName: 'partial_v6', indexedDBFactory: factory });
    expect(await cache.putThreadMessages('cn:u1', 'dev-1::t1', makeMessagesResponse('dev-1::t1', 'one'))).toBe(true);
    expect(await cache.putThreadMessages('cn:u1', 'dev-1::t2', makeMessagesResponse('dev-1::t2', 'two'))).toBe(true);
    await cache.deleteThreadData('cn:u1', 'dev-1::t1');
    expect(await cache.getThreadMessages('cn:u1', 'dev-1::t1')).toBeNull();
    expect(await cache.getThreadMessages('cn:u1', 'dev-1::t2')).not.toBeNull();
    await cache.clearScope('cn:u1');
    expect(await cache.getThreadMessages('cn:u1', 'dev-1::t2')).toBeNull();
    cache.dispose();
  });

  it('treats malformed persisted transcript rows as cache misses without touching access', async () => {
    const factory = createFakeIdbFactory();
    const cache = new NaraLocalCache({ indexedDBFactory: factory, nowFn: () => 5_000 });
    await cache.putThreadMessages('cn:u1', 'dev-1::corrupt', makeMessagesResponse('dev-1::corrupt', 'ok'));

    const db = await new Promise<IDBDatabase>((resolve) => {
      const req = factory.open('nara_local_cache_v1', NARA_CACHE_DB_VERSION);
      req.onsuccess = () => resolve(req.result);
    });
    const tx = db.transaction(['threadMessages', 'threadAccess'], 'readwrite');
    tx.objectStore('threadMessages').put({
      key: 'cn:u1::dev-1::corrupt',
      scope: 'cn:u1',
      threadKey: 'dev-1::corrupt',
      data: null,
      savedAt: 1_000,
      lastAccessedAt: 1_000,
    });
    tx.objectStore('threadAccess').put({
      key: 'cn:u1::dev-1::corrupt',
      scope: 'cn:u1',
      threadKey: 'dev-1::corrupt',
      lastAccessedAt: 1_000,
    });
    await new Promise<void>((resolve) => {
      tx.oncomplete = () => resolve();
    });

    await expect(cache.getThreadMessages('cn:u1', 'dev-1::corrupt')).resolves.toBeNull();
    await cache.flushPendingWrites('cn:u1');

    const accessRow = await new Promise<{ lastAccessedAt: number } | undefined>((resolve) => {
      const readReq = db.transaction('threadAccess', 'readonly').objectStore('threadAccess').get('cn:u1::dev-1::corrupt');
      readReq.onsuccess = () => resolve(readReq.result as { lastAccessedAt: number } | undefined);
    });
    expect(accessRow?.lastAccessedAt).toBe(1_000);
    cache.dispose();
  });

  it('strips ephemeral runningActivityAt from persisted snapshots and ignores running progress and order swaps in snapshot fingerprints', async () => {
    const factory = createFakeIdbFactory();
    const cache = new NaraLocalCache({ indexedDBFactory: factory, nowFn: () => 5_000 });
    const baseA = makeThreadsResponse('dev-1::s1', 'Long Run A');
    const baseB = makeThreadsResponse('dev-1::s2', 'Long Run B');
    const threadA = { ...baseA.threads[0]!, updatedAt: 1_000, createdAt: 1_000, running: true };
    const threadB = { ...baseB.threads[0]!, updatedAt: 2_000, createdAt: 2_000, running: true };
    const orderAB: ThreadsResponse = {
      ...baseA,
      threads: [
        { ...threadA, runningActivityAt: 12_000, autoRunStartedAtMs: 11_000 },
        { ...threadB, runningActivityAt: 9_000 },
      ],
    };
    const orderBA: ThreadsResponse = {
      ...baseA,
      threads: [
        { ...threadB, runningActivityAt: 15_000 },
        { ...threadA, runningActivityAt: 12_000 },
      ],
    };

    expect(computeThreadsSnapshotFingerprint(orderAB)).toBe(
      computeThreadsSnapshotFingerprint(orderBA),
    );
    await cache.putThreadsSnapshot('cn:u1', 'active', orderAB);
    const restored = await cache.getThreadsSnapshot('cn:u1', 'active');
    expect(restored?.data.threads[0]?.runningActivityAt).toBeUndefined();
    expect(restored?.data.threads[1]?.runningActivityAt).toBeUndefined();
    expect(restored?.data.threads[0]).not.toHaveProperty('autoRunStartedAtMs');
    expect(restored?.data.threads[0]?.updatedAt).toBe(1_000);
    cache.dispose();
  });

  it('strips transient hasRunningTools and isStreaming flags from history_work entries persisted to or read from IndexedDB', async () => {
    const factory = createFakeIdbFactory();
    const cache = new NaraLocalCache({ indexedDBFactory: factory, nowFn: () => 5_000 });
    const historyWorkMessage = {
      id: 'hw-1',
      clientId: 'nara-history-work:hw-1',
      role: 'nara_history_work',
      createdAt: 1_000,
      content: {
        kind: 'history_work',
        key: 'hw-1',
        summary: {
          key: 'hw-1',
          firstMessageId: 't1-use',
          lastMessageId: 't1-use',
          startedAtMs: 1_000,
          endedAtMs: 2_000,
          isStreaming: true,
          hasRunningTools: true,
          messageCount: 1,
          toolCount: 1,
          revision: 'r1',
          contentRevision: 'c1',
          preview: {
            isStreaming: true,
            hasRunningTools: true,
            contentRevision: 'pc1',
            lines: [
              { kind: 'tool', key: 't1', toolName: 'Bash', status: 'running' },
            ],
          },
        },
      },
    };

    const payload: ThreadMessagesResponse = {
      threadId: 'dev-1::s-bg',
      executorId: 'dev-1',
      sessionId: 's-bg',
      session: { id: 's-bg' },
      messages: [historyWorkMessage],
      pendingInteractions: [],
      inTurn: true,
    };

    await cache.putThreadMessages('cn:u1', 'dev-1::s-bg', payload);
    const restored = await cache.getThreadMessages('cn:u1', 'dev-1::s-bg');
    const restoredSummary = (restored?.data.messages as Array<{ content: { summary: Record<string, unknown> } }>)[0]!.content.summary;
    expect(restoredSummary.isStreaming).toBe(false);
    expect('hasRunningTools' in restoredSummary).toBe(false);
    const restoredPreview = restoredSummary.preview as Record<string, unknown>;
    expect(restoredPreview.isStreaming).toBe(false);
    expect(restoredSummary.contentRevision).toBe('c1');
    expect(restoredPreview.contentRevision).toBe('pc1');
    expect('hasRunningTools' in restoredPreview).toBe(false);

    await cache.putOlderThreadHistoryPage('cn:u1', 'dev-1::s-bg', {
      anchorId: 'hw-2',
      messages: [historyWorkMessage],
      reachedStart: true,
      clearedAt: null,
    });
    const restoredOlder = await cache.getOlderThreadHistoryPage('cn:u1', 'dev-1::s-bg', 'hw-2', null);
    const olderSummary = (restoredOlder?.messages[0]?.content as { summary: Record<string, unknown> }).summary;
    expect(olderSummary.isStreaming).toBe(false);
    expect('hasRunningTools' in olderSummary).toBe(false);

    const db = await new Promise<IDBDatabase>((resolve) => {
      const req = factory.open('nara_local_cache_v1', NARA_CACHE_DB_VERSION);
      req.onsuccess = () => resolve(req.result);
    });
    const tx = db.transaction('threadMessages', 'readwrite');
    tx.objectStore('threadMessages').put({
      key: 'cn:u1::dev-1::s-legacy',
      scope: 'cn:u1',
      threadKey: 'dev-1::s-legacy',
      data: payload,
      savedAt: 4_000,
      lastAccessedAt: 4_000,
    });
    await new Promise<void>((resolve) => {
      tx.oncomplete = () => resolve();
    });
    const legacy = await cache.getThreadMessages('cn:u1', 'dev-1::s-legacy');
    const legacySummary = (legacy?.data.messages as Array<{ content: { summary: Record<string, unknown> } }>)[0]!.content.summary;
    expect(legacySummary.isStreaming).toBe(false);
    expect('hasRunningTools' in legacySummary).toBe(false);
    cache.dispose();
  });

  it('persists avatar blobs per scope with count and byte LRU eviction, device deletion, and logout purge', async () => {
    let now = 1_000;
    const factory = createFakeIdbFactory();
    const cache = new NaraLocalCache({
      indexedDBFactory: factory,
      nowFn: () => now,
      maxAvatarBlobs: 3,
      maxAvatarBytes: 10,
      maxSingleAvatarBytes: 8,
    });
    const urlA = `cindy-media://blobs/${'a'.repeat(64)}.png`;
    const urlB = `cindy-media://blobs/${'b'.repeat(64)}.png`;
    const urlC = `cindy-media://blobs/${'c'.repeat(64)}.png`;
    const urlD = `cindy-media://blobs/${'d'.repeat(64)}.webp`;

    expect(
      await cache.putAvatarBlob('cn:u1', 'dev-1', urlA, {
        bytes: new Uint8Array([1, 2, 3, 4]),
        mimeType: 'image/png',
      }),
    ).toBe(true);
    now = 2_000;
    expect(
      await cache.putAvatarBlob('cn:u1', 'dev-1', urlB, {
        bytes: new Uint8Array([5, 6, 7, 8]),
        mimeType: 'image/png',
      }),
    ).toBe(true);
    expect(
      await cache.putAvatarBlob('global:u2', 'dev-1', urlA, {
        bytes: new Uint8Array([9, 9]),
        mimeType: 'image/webp',
      }),
    ).toBe(true);

    expect(
      await cache.putAvatarBlob('cn:u1', 'dev-1', urlC, {
        bytes: new Uint8Array(9),
        mimeType: 'image/png',
      }),
    ).toBe(false);
    expect(
      await cache.putAvatarBlob('cn:u1', 'dev-1', urlC, {
        bytes: new Uint8Array([1, 2]),
        mimeType: 'text/html',
      }),
    ).toBe(false);

    now = 100_000;
    const readA = await cache.getAvatarBlob('cn:u1', 'dev-1', urlA);
    expect(readA?.size).toBe(4);
    expect(readA?.mimeType).toBe('image/png');
    expect(readA?.lastAccessedAt).toBe(1_000);
    expect(await cache.touchAvatarAccess('cn:u1', 'dev-1', urlA)).toBe(true);
    expect(await cache.touchAvatarAccess('cn:u1', 'dev-1', urlA)).toBe(false);

    now = 101_000;
    expect(
      await cache.putAvatarBlob('cn:u1', 'dev-2', urlC, {
        bytes: new Uint8Array([10, 11, 12, 13]),
        mimeType: 'image/webp',
      }),
    ).toBe(true);

    expect(await cache.getAvatarBlob('cn:u1', 'dev-1', urlB)).toBeNull();
    expect((await cache.getAvatarBlob('cn:u1', 'dev-1', urlA))?.size).toBe(4);
    expect((await cache.getAvatarBlob('cn:u1', 'dev-2', urlC))?.size).toBe(4);

    now = 102_000;
    expect(
      await cache.putAvatarBlob('cn:u1', 'dev-2', urlD, {
        bytes: new Uint8Array([14, 15]),
        mimeType: 'image/webp',
      }),
    ).toBe(true);
    expect((await cache.getAllAvatarBlobs('cn:u1')).map((e) => e.url).sort()).toEqual(
      [urlA, urlC, urlD].sort(),
    );

    expect(await cache.deleteAvatarBlobsForDevice('cn:u1', 'dev-2')).toBe(true);
    expect((await cache.getAllAvatarBlobs('cn:u1')).map((e) => e.url)).toEqual([urlA]);

    await cache.clearScope('cn:u1');
    expect(await cache.getAllAvatarBlobs('cn:u1')).toEqual([]);
    expect((await cache.getAllAvatarBlobs('global:u2')).map((e) => e.url)).toEqual([urlA]);

    cache.dispose();
  });

  it('degrades gracefully for avatar blobs when IndexedDB is unavailable or quota fails', async () => {
    const urlA = `cindy-media://blobs/${'e'.repeat(64)}.png`;
    const noIdb = new NaraLocalCache({ indexedDBFactory: null });
    expect(
      await noIdb.putAvatarBlob('cn:u1', 'dev-1', urlA, {
        bytes: new Uint8Array([1, 2, 3]),
        mimeType: 'image/png',
      }),
    ).toBe(false);
    expect(await noIdb.getAvatarBlob('cn:u1', 'dev-1', urlA)).toBeNull();
    expect(await noIdb.getAllAvatarBlobs('cn:u1')).toEqual([]);
    noIdb.dispose();

    const quotaFactory = createFakeIdbFactory({ failPutErrorName: 'QuotaExceededError' });
    const quotaCache = new NaraLocalCache({ indexedDBFactory: quotaFactory });
    expect(
      await quotaCache.putAvatarBlob('cn:u1', 'dev-1', urlA, {
        bytes: new Uint8Array([1, 2, 3]),
        mimeType: 'image/png',
      }),
    ).toBe(false);
    expect(await quotaCache.getAvatarBlob('cn:u1', 'dev-1', urlA)).toBeNull();
    quotaCache.dispose();
  });
});
