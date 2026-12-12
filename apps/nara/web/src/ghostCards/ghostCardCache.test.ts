import { describe, expect, it, vi } from 'vitest';
import type {
  RemoteCollectionListRequest,
  RemoteCollectionListResponse,
  RemoteResource,
  RemoteResourceGetRequest,
} from '@cindy/device-link';
import type { NaraRuntimeEvent } from '../net/runtimeContract';
import {
  GHOST_RESOURCE_RETRY_DELAYS_MS,
  MAX_CONCURRENT_READS_PER_DEVICE,
  MAX_GHOST_CACHE_ENTRIES,
  PLUGIN_RESULT_CARD_PRIMITIVES,
  buildGhostResourceCacheKey,
  buildGhostSpawnCacheKey,
  createGhostCardStore,
  extractPluginIdentityIcon,
  hasLockingPendingAction,
  type GhostCardTransport,
} from './ghostCardCache';

function createDeferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeCardResource(
  sessionId: string,
  callId: string,
  revision: string,
  extraData: Record<string, unknown> = {},
): RemoteResource {
  return {
    ref: {
      collectionId: 'plugin-results',
      kind: 'card',
      id: JSON.stringify([sessionId, callId]),
    },
    display: { title: `Card ${callId}` },
    links: [],
    revision,
    blocks: [
      {
        id: 'actions',
        primitive: 'plugin-card-actions',
        fallbackMarkdown: '',
        data: {
          pluginId: 'github',
          revision,
          actions: [],
          ...extraData,
        },
      },
    ],
  };
}

function createMockTransport() {
  const listeners = new Set<(event: NaraRuntimeEvent) => void>();
  const remoteResourceGet = vi.fn<
    (deviceId: string, request: RemoteResourceGetRequest) => Promise<RemoteResource | null>
  >();
  const remoteResourceList = vi.fn<
    (deviceId: string, request: RemoteCollectionListRequest) => Promise<RemoteCollectionListResponse | null>
  >();
  const transport: GhostCardTransport = {
    remoteResourceGet,
    remoteResourceList,
    subscribeEvents: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
  const emit = (event: NaraRuntimeEvent) => {
    for (const listener of [...listeners]) listener(event);
  };
  return { transport, remoteResourceGet, remoteResourceList, emit };
}

describe('ghostCardCache remote state edges', () => {
  it('edge 1: discards stale in-flight reads on account switch and hides cards superseded by newer revisions', async () => {
    const { transport, remoteResourceGet, emit } = createMockTransport();
    const store = createGhostCardStore(transport);
    const parts = {
      accountScope: 'global:u1',
      deviceId: 'dev-1',
      sessionId: 'sess-1',
      resourceId: 'call-1',
      collectionId: 'plugin-results' as const,
      kind: 'card' as const,
    };
    const key = buildGhostResourceCacheKey(parts);
    const unsub = store.subscribeResource(key, () => undefined);

    const first = createDeferred<RemoteResource | null>();
    remoteResourceGet.mockReturnValueOnce(first.promise);

    const fetchPromise = store.fetchResource(parts);
    emit({
      type: 'auth',
      data: {
        authenticated: false,
        region: 'global',
        user: null,
        tokenExpiry: null,
      },
    });
    first.resolve(makeCardResource('sess-1', 'call-1', 'rev-1'));
    await fetchPromise;

    expect(store.getResourceSnapshot(key).status).toBe('idle');

    remoteResourceGet.mockResolvedValueOnce(
      makeCardResource('sess-1', 'call-1', 'rev-2', { supersededBy: 'call-2' }),
    );
    await store.fetchResource(parts, { force: true });
    const snap = store.getResourceSnapshot(key);
    expect(snap.status).toBe('ready');
    expect(snap.superseded).toBe(true);
    expect(snap.hidden).toBe(true);

    unsub();
    store.dispose();
  });

  it('edge 2: preserves last cached card while offline, discards offline-stale flights, and revalidates on reconnect', async () => {
    const { transport, remoteResourceGet, emit } = createMockTransport();
    const store = createGhostCardStore(transport);
    const parts = {
      accountScope: 'global:u1',
      deviceId: 'dev-1',
      sessionId: 'sess-1',
      resourceId: 'call-1',
      collectionId: 'plugin-results' as const,
      kind: 'card' as const,
    };
    const key = buildGhostResourceCacheKey(parts);
    const unsub = store.subscribeResource(key, () => undefined);

    remoteResourceGet.mockResolvedValueOnce(makeCardResource('sess-1', 'call-1', 'rev-1'));
    await store.fetchResource(parts);
    expect(store.getResourceSnapshot(key).revision).toBe('rev-1');

    const inflightBeforeDrop = createDeferred<RemoteResource | null>();
    remoteResourceGet.mockReturnValueOnce(inflightBeforeDrop.promise);
    const pendingRefresh = store.fetchResource(parts, { force: true });

    emit({
      type: 'presence',
      data: { deviceId: 'dev-1', online: false, remoteControlEnabled: true },
    });
    expect(store.getResourceSnapshot(key).stale).toBe(true);
    expect(store.getResourceSnapshot(key).blocks).toHaveLength(1);

    inflightBeforeDrop.resolve(makeCardResource('sess-1', 'call-1', 'rev-old-dropped'));
    await pendingRefresh;
    expect(store.getResourceSnapshot(key).revision).toBe('rev-1');

    emit({
      type: 'presence',
      data: { deviceId: 'dev-1', online: true, remoteControlEnabled: true, becameConnectable: true },
    });
    remoteResourceGet.mockResolvedValueOnce(makeCardResource('sess-1', 'call-1', 'rev-3'));
    await store.fetchResource(parts);
    expect(store.getResourceSnapshot(key).revision).toBe('rev-3');
    expect(store.getResourceSnapshot(key).stale).toBe(false);

    unsub();
    store.dispose();
  });

  it('edge 3: isolates partial loads between card, identity, and paginated spawn cards', async () => {
    const { transport, remoteResourceGet, remoteResourceList } = createMockTransport();
    const store = createGhostCardStore(transport);
    const cardParts = {
      accountScope: 'global:u1',
      deviceId: 'dev-1',
      sessionId: 'sess-1',
      resourceId: 'call-root',
      collectionId: 'plugin-results' as const,
      kind: 'card' as const,
    };
    const identityParts = {
      accountScope: 'global:u1',
      deviceId: 'dev-1',
      sessionId: 'sess-1',
      resourceId: 'github',
      collectionId: 'plugin-identities' as const,
      kind: 'plugin' as const,
    };
    const spawnParts = {
      accountScope: 'global:u1',
      deviceId: 'dev-1',
      sessionId: 'sess-1',
      rootCallId: 'call-root',
    };

    const identityDeferred = createDeferred<RemoteResource | null>();
    remoteResourceGet.mockImplementation(async (_deviceId, req) => {
      if (req.ref.collectionId === 'plugin-results') {
        return makeCardResource('sess-1', 'call-root', 'rev-1');
      }
      return identityDeferred.promise;
    });

    remoteResourceList
      .mockResolvedValueOnce({
        collectionId: 'plugin-results',
        revision: '1',
        nextCursor: 'c2',
        items: [
          {
            ref: { collectionId: 'plugin-results', kind: 'card', id: JSON.stringify(['sess-1', 'call-root::sp2']) },
            display: { title: 'Spawn 2' },
            links: [],
            revision: 'sp2',
          },
        ],
      })
      .mockResolvedValueOnce({
        collectionId: 'plugin-results',
        revision: '1',
        nextCursor: 'c2',
        items: [
          {
            ref: { collectionId: 'plugin-results', kind: 'card', id: JSON.stringify(['sess-1', 'call-root::sp1']) },
            display: { title: 'Spawn 1' },
            links: [],
            revision: 'sp1',
          },
        ],
      });

    await store.fetchResource(cardParts);
    const identityPromise = store.fetchResource(identityParts);
    expect(store.getResourceSnapshot(buildGhostResourceCacheKey(cardParts)).status).toBe('ready');
    expect(store.getResourceSnapshot(buildGhostResourceCacheKey(identityParts)).status).toBe('loading');

    identityDeferred.reject(new Error('[IPC_ERROR] [NOT_FOUND] Plugin not found'));
    await identityPromise;
    expect(store.getResourceSnapshot(buildGhostResourceCacheKey(identityParts)).unavailable).toBe(true);
    expect(store.getResourceSnapshot(buildGhostResourceCacheKey(cardParts)).status).toBe('ready');

    await store.fetchSpawns(spawnParts);
    const spawnSnap = store.getSpawnSnapshot(buildGhostSpawnCacheKey(spawnParts));
    expect(spawnSnap.status).toBe('ready');
    expect(spawnSnap.ids).toEqual(['call-root::sp1', 'call-root::sp2']);
    expect(remoteResourceList).toHaveBeenCalledTimes(2);

    store.dispose();
  });

  it('edge 4: resolves cache vs live push disagreement by re-fetching when invalidation arrives mid-flight', async () => {
    const { transport, remoteResourceGet, emit } = createMockTransport();
    const store = createGhostCardStore(transport);
    const parts = {
      accountScope: 'global:u1',
      deviceId: 'dev-1',
      sessionId: 'sess-1',
      resourceId: 'call-1',
      collectionId: 'plugin-results' as const,
      kind: 'card' as const,
    };
    const key = buildGhostResourceCacheKey(parts);
    const unsub = store.subscribeResource(key, () => undefined);

    const staleFlight = createDeferred<RemoteResource | null>();
    const freshFlight = createDeferred<RemoteResource | null>();
    remoteResourceGet
      .mockReturnValueOnce(staleFlight.promise)
      .mockReturnValueOnce(freshFlight.promise);

    const firstFetch = store.fetchResource(parts);
    emit({
      type: 'remote-resources-changed',
      data: {
        deviceId: 'dev-1',
        collectionId: 'plugin-results',
        revision: 'rev-live',
        resourceRefs: [
          { collectionId: 'plugin-results', kind: 'card', id: JSON.stringify(['sess-1', 'call-1']) },
        ],
      },
    });

    staleFlight.resolve(makeCardResource('sess-1', 'call-1', 'rev-stale'));
    await firstFetch;
    expect(remoteResourceGet).toHaveBeenCalledTimes(2);

    freshFlight.resolve(makeCardResource('sess-1', 'call-1', 'rev-live'));
    await vi.waitFor(() => {
      expect(store.getResourceSnapshot(key).revision).toBe('rev-live');
    });
    expect(store.getResourceSnapshot(key).stale).toBe(false);

    unsub();
    store.dispose();
  });

  it('treats headless CHANNEL_NOT_ALLOWED as unavailable fallback without error state and validates identity icons', async () => {
    const { transport, remoteResourceGet } = createMockTransport();
    const store = createGhostCardStore(transport);
    const parts = {
      accountScope: 'global:u1',
      deviceId: 'headless-1',
      sessionId: 'sess-1',
      resourceId: 'call-1',
      collectionId: 'plugin-results' as const,
      kind: 'card' as const,
    };
    remoteResourceGet.mockRejectedValueOnce(new Error('[CHANNEL_NOT_ALLOWED] maker:remote-resources:get'));
    await store.fetchResource(parts);
    const snap = store.getResourceSnapshot(buildGhostResourceCacheKey(parts));
    expect(snap.status).toBe('unavailable');
    expect(snap.unavailable).toBe(true);
    expect(snap.hidden).toBe(true);

    expect(
      extractPluginIdentityIcon([
        {
          id: 'icon',
          primitive: 'image',
          fallbackMarkdown: '',
          data: { url: 'data:image/png;base64,iVBORw0KGgo=' },
        },
      ]),
    ).toBe('data:image/png;base64,iVBORw0KGgo=');
    expect(
      extractPluginIdentityIcon([
        {
          id: 'icon',
          primitive: 'image',
          fallbackMarkdown: '',
          data: { url: 'data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=' },
        },
      ]),
    ).toBeUndefined();

    store.dispose();
  });

  it('bounds retries after persistent read failures without marking stale and omits unsupported form primitives', async () => {
    const { transport, remoteResourceGet } = createMockTransport();
    const store = createGhostCardStore(transport);
    const parts = {
      accountScope: 'global:u1',
      deviceId: 'dev-1',
      sessionId: 'sess-1',
      resourceId: 'call-net-err',
      collectionId: 'plugin-results' as const,
      kind: 'card' as const,
    };
    const key = buildGhostResourceCacheKey(parts);

    expect(PLUGIN_RESULT_CARD_PRIMITIVES).not.toContain('plugin-card-forms');
    remoteResourceGet.mockRejectedValue(new Error('Network timeout'));

    await store.fetchResource(parts);
    expect(remoteResourceGet).toHaveBeenCalledTimes(1);
    expect(remoteResourceGet.mock.calls[0]?.[1].client.primitives).not.toContain(
      'plugin-card-forms',
    );
    let snap = store.getResourceSnapshot(key);
    expect(snap.status).toBe('error');
    expect(snap.stale).toBe(false);
    expect(snap.nextRetryAt).not.toBeNull();

    await store.fetchResource(parts);
    expect(remoteResourceGet).toHaveBeenCalledTimes(1);

    for (let i = 0; i < GHOST_RESOURCE_RETRY_DELAYS_MS.length; i += 1) {
      await store.fetchResource(parts, { retry: true });
    }
    snap = store.getResourceSnapshot(key);
    expect(snap.status).toBe('error');
    expect(snap.stale).toBe(false);
    expect(snap.nextRetryAt).toBeNull();

    remoteResourceGet.mockResolvedValueOnce(makeCardResource('sess-1', 'call-net-err', 'rev-ok'));
    await store.fetchResource(parts, { force: true });
    snap = store.getResourceSnapshot(key);
    expect(snap.status).toBe('ready');
    expect(snap.nextRetryAt).toBeNull();

    store.dispose();
  });

  it('advances invalidationEpoch across link-closed and link-accept even when snapshot is already stale', async () => {
    const { transport, remoteResourceGet, emit } = createMockTransport();
    const store = createGhostCardStore(transport);
    const parts = {
      accountScope: 'global:u1',
      deviceId: 'dev-1',
      sessionId: 'sess-1',
      resourceId: 'call-link',
      collectionId: 'plugin-results' as const,
      kind: 'card' as const,
    };
    const key = buildGhostResourceCacheKey(parts);
    const unsub = store.subscribeResource(key, () => undefined);

    remoteResourceGet.mockResolvedValueOnce(makeCardResource('sess-1', 'call-link', 'rev-1'));
    await store.fetchResource(parts);
    const initialEpoch = store.getResourceSnapshot(key).invalidationEpoch;

    emit({ type: 'link-closed', data: { deviceId: 'dev-1' } });
    const closedSnap = store.getResourceSnapshot(key);
    expect(closedSnap.stale).toBe(true);
    expect(closedSnap.invalidationEpoch).toBeGreaterThan(initialEpoch);

    const droppedFlight = createDeferred<RemoteResource | null>();
    remoteResourceGet.mockReturnValueOnce(droppedFlight.promise);
    const firstRetry = store.fetchResource(parts, { force: true });

    emit({ type: 'link-accept', data: { deviceId: 'dev-1' } });
    const acceptSnap = store.getResourceSnapshot(key);
    expect(acceptSnap.stale).toBe(true);
    expect(acceptSnap.invalidationEpoch).toBeGreaterThan(closedSnap.invalidationEpoch);

    droppedFlight.resolve(makeCardResource('sess-1', 'call-link', 'rev-dropped'));
    await firstRetry;
    expect(store.getResourceSnapshot(key).revision).toBe('rev-1');

    remoteResourceGet.mockResolvedValueOnce(makeCardResource('sess-1', 'call-link', 'rev-fresh'));
    await store.fetchResource(parts, { force: true });
    expect(store.getResourceSnapshot(key).revision).toBe('rev-fresh');
    expect(store.getResourceSnapshot(key).stale).toBe(false);

    unsub();
    store.dispose();
  });

  it('invalidates cached devices on controller disconnect even before any presence event and ignores duplicate remote-push', async () => {
    const { transport, remoteResourceGet, emit } = createMockTransport();
    const store = createGhostCardStore(transport);
    const parts = {
      accountScope: 'global:u1',
      deviceId: 'dev-first-disconnect',
      sessionId: 'sess-1',
      resourceId: 'call-1',
      collectionId: 'plugin-results' as const,
      kind: 'card' as const,
    };
    const key = buildGhostResourceCacheKey(parts);
    const unsub = store.subscribeResource(key, () => undefined);

    remoteResourceGet.mockResolvedValueOnce(makeCardResource('sess-1', 'call-1', 'rev-1'));
    await store.fetchResource(parts);
    expect(store.getResourceSnapshot(key).stale).toBe(false);

    emit({ type: 'status', data: { status: 'reconnecting' } });
    expect(store.getResourceSnapshot(key).stale).toBe(true);
    const epochAfterDisconnect = store.getResourceSnapshot(key).invalidationEpoch;

    emit({
      type: 'remote-resources-changed',
      data: {
        deviceId: 'dev-first-disconnect',
        collectionId: 'plugin-results',
      },
    });
    const epochAfterCanonical = store.getResourceSnapshot(key).invalidationEpoch;
    expect(epochAfterCanonical).toBe(epochAfterDisconnect + 1);

    emit({
      type: 'remote-push',
      data: {
        deviceId: 'dev-first-disconnect',
        channel: 'maker:remote-resources:changed',
        payload: { collectionId: 'plugin-results' },
      },
    });
    expect(store.getResourceSnapshot(key).invalidationEpoch).toBe(epochAfterCanonical);

    unsub();
    store.dispose();
  });

  it('bounds concurrent reads per device so large spawn bursts do not saturate transport queues', async () => {
    const { transport, remoteResourceGet } = createMockTransport();
    const store = createGhostCardStore(transport);
    let active = 0;
    let maxActive = 0;
    const pending: Array<() => void> = [];

    remoteResourceGet.mockImplementation(async (_deviceId, req) => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      await new Promise<void>((resolve) => {
        pending.push(() => {
          active -= 1;
          resolve();
        });
      });
      return makeCardResource('sess-1', req.ref.id, 'rev-1');
    });

    const reads = Array.from({ length: 10 }, (_, idx) =>
      store.fetchResource({
        accountScope: 'global:u1',
        deviceId: 'dev-burst',
        sessionId: 'sess-1',
        resourceId: `call-root::sp${idx}`,
        collectionId: 'plugin-results',
        kind: 'card',
      }),
    );

    await vi.waitFor(() => {
      expect(pending.length).toBe(MAX_CONCURRENT_READS_PER_DEVICE);
    });
    expect(maxActive).toBe(MAX_CONCURRENT_READS_PER_DEVICE);

    while (pending.length > 0) {
      const next = pending.shift();
      next?.();
      await Promise.resolve();
      await Promise.resolve();
    }
    await Promise.all(reads);
    expect(maxActive).toBe(MAX_CONCURRENT_READS_PER_DEVICE);
    expect(remoteResourceGet).toHaveBeenCalledTimes(10);

    remoteResourceGet.mockClear();
    remoteResourceGet.mockImplementation(async (_deviceId, req) =>
      makeCardResource('sess-1', req.ref.id, 'rev-sync'),
    );
    await Promise.all(
      Array.from({ length: 10 }, (_, idx) =>
        store.fetchResource({
          accountScope: 'global:u1',
          deviceId: 'dev-fast',
          sessionId: 'sess-1',
          resourceId: `call-fast::sp${idx}`,
          collectionId: 'plugin-results',
          kind: 'card',
        }),
      ),
    );
    expect(remoteResourceGet).toHaveBeenCalledTimes(10);

    store.dispose();
  });

  it('tracks refreshFailed on ready cached snapshots and cancels queued reads or spawn pagination when consumers unmount', async () => {
    const { transport, remoteResourceGet, remoteResourceList } = createMockTransport();
    const store = createGhostCardStore(transport);
    const parts = {
      accountScope: 'global:u1',
      deviceId: 'dev-refresh',
      sessionId: 'sess-1',
      resourceId: 'call-ready',
      collectionId: 'plugin-results' as const,
      kind: 'card' as const,
    };
    const key = buildGhostResourceCacheKey(parts);
    const unsubReady = store.subscribeResource(key, () => undefined);

    remoteResourceGet.mockResolvedValueOnce(makeCardResource('sess-1', 'call-ready', 'rev-1'));
    await store.fetchResource(parts);
    expect(store.getResourceSnapshot(key).status).toBe('ready');
    expect(store.getResourceSnapshot(key).refreshFailed).toBe(false);

    remoteResourceGet.mockRejectedValueOnce(new Error('Temporary disconnect'));
    await store.fetchResource(parts, { force: true });
    const failedRefreshSnap = store.getResourceSnapshot(key);
    expect(failedRefreshSnap.status).toBe('ready');
    expect(failedRefreshSnap.blocks.length).toBeGreaterThan(0);
    expect(failedRefreshSnap.refreshFailed).toBe(true);

    remoteResourceGet.mockResolvedValueOnce(makeCardResource('sess-1', 'call-ready', 'rev-2'));
    await store.fetchResource(parts, { force: true });
    expect(store.getResourceSnapshot(key).refreshFailed).toBe(false);
    expect(store.getResourceSnapshot(key).revision).toBe('rev-2');
    unsubReady();

    remoteResourceGet.mockClear();
    const blockers: Array<() => void> = [];
    remoteResourceGet.mockImplementation(async (_deviceId, req) => {
      await new Promise<void>((resolve) => {
        blockers.push(resolve);
      });
      return makeCardResource('sess-1', req.ref.id, 'rev-1');
    });

    const activeUnsubs: Array<() => void> = [];
    const activeReads: Array<Promise<void>> = [];
    for (let i = 0; i < MAX_CONCURRENT_READS_PER_DEVICE; i += 1) {
      const p = {
        accountScope: 'global:u1',
        deviceId: 'dev-cancel',
        sessionId: 'sess-1',
        resourceId: `active-${i}`,
        collectionId: 'plugin-results' as const,
        kind: 'card' as const,
      };
      activeUnsubs.push(store.subscribeResource(buildGhostResourceCacheKey(p), () => undefined));
      activeReads.push(store.fetchResource(p));
    }
    const queuedParts = {
      accountScope: 'global:u1',
      deviceId: 'dev-cancel',
      sessionId: 'sess-1',
      resourceId: 'queued-victim',
      collectionId: 'plugin-results' as const,
      kind: 'card' as const,
    };
    const queuedKey = buildGhostResourceCacheKey(queuedParts);
    const unsubQueued = store.subscribeResource(queuedKey, () => undefined);
    const queuedRead = store.fetchResource(queuedParts);
    unsubQueued();

    while (blockers.length > 0) {
      blockers.shift()?.();
      await Promise.resolve();
      await Promise.resolve();
    }
    await Promise.all([...activeReads, queuedRead]);
    expect(remoteResourceGet).toHaveBeenCalledTimes(MAX_CONCURRENT_READS_PER_DEVICE);
    for (const unsub of activeUnsubs) unsub();

    const spawnKeyParts = {
      accountScope: 'global:u1',
      deviceId: 'dev-spawn-stop',
      sessionId: 'sess-1',
      rootCallId: 'root-paged',
    };
    const spawnKey = buildGhostSpawnCacheKey(spawnKeyParts);
    const firstPage = createDeferred<{
      items: Array<{ ref: { collectionId: string; kind: string; id: string } }>;
      nextCursor?: string;
    }>();
    remoteResourceList.mockReturnValueOnce(firstPage.promise);
    const unsubSpawn = store.subscribeSpawn(spawnKey, () => undefined);
    const spawnFetch = store.fetchSpawns(spawnKeyParts);
    await vi.waitFor(() => {
      expect(remoteResourceList).toHaveBeenCalledTimes(1);
    });
    unsubSpawn();
    firstPage.resolve({
      items: [
        {
          ref: {
            collectionId: 'plugin-results',
            kind: 'card',
            id: JSON.stringify(['sess-1', 'root-paged::sp1']),
          },
        },
      ],
      nextCursor: 'cursor-page-2',
    });
    await spawnFetch;
    expect(remoteResourceList).toHaveBeenCalledTimes(1);

    store.dispose();
  });

  it('evicts overflow cache entries once their last subscriber unsubscribes and detects locking pending states', async () => {
    const { transport, remoteResourceGet } = createMockTransport();
    const store = createGhostCardStore(transport);
    remoteResourceGet.mockImplementation(async (_deviceId, req) =>
      makeCardResource('sess-1', req.ref.id, 'rev-1'),
    );

    const unsubs: Array<() => void> = [];
    const total = MAX_GHOST_CACHE_ENTRIES + 5;
    for (let i = 0; i < total; i += 1) {
      const p = {
        accountScope: 'global:u1',
        deviceId: 'dev-evict',
        sessionId: 'sess-1',
        resourceId: `card-${i}`,
        collectionId: 'plugin-results' as const,
        kind: 'card' as const,
      };
      const k = buildGhostResourceCacheKey(p);
      unsubs.push(store.subscribeResource(k, () => undefined));
      await store.fetchResource(p);
    }

    const firstKey = buildGhostResourceCacheKey({
      accountScope: 'global:u1',
      deviceId: 'dev-evict',
      sessionId: 'sess-1',
      resourceId: 'card-0',
      collectionId: 'plugin-results',
      kind: 'card',
    });
    expect(store.getResourceSnapshot(firstKey).status).toBe('ready');

    for (const unsub of unsubs) unsub();
    expect(store.getResourceSnapshot(firstKey).status).toBe('idle');

    expect(
      hasLockingPendingAction([
        {
          id: 'actions',
          primitive: 'plugin-card-actions',
          fallbackMarkdown: '',
          data: {
            pluginId: 'github',
            revision: 'rev-1',
            pending: {
              clickId: 'click-lock-1',
              actionId: 'actions:follow',
              phase: 'pending',
              label: 'Working...',
            },
          },
        },
      ]),
    ).toBe(true);
    expect(
      hasLockingPendingAction([
        {
          id: 'actions',
          primitive: 'plugin-card-actions',
          fallbackMarkdown: '',
          data: {
            pluginId: 'github',
            revision: 'rev-1',
            pending: {
              clickId: 'click-lock-2',
              actionId: 'actions:follow',
              phase: 'unconfirmed',
            },
          },
        },
      ]),
    ).toBe(false);

    store.dispose();
  });

  it('restarts aborted queued reads when subscribers remount under StrictMode burst', async () => {
    const { transport, remoteResourceGet } = createMockTransport();
    const store = createGhostCardStore(transport);
    const blockers: Array<() => void> = [];
    remoteResourceGet.mockImplementation(async (_deviceId, req) => {
      await new Promise<void>((resolve) => {
        blockers.push(resolve);
      });
      return makeCardResource('sess-1', req.ref.id, 'rev-strict');
    });

    const partsList = Array.from({ length: 7 }, (_, idx) => ({
      accountScope: 'global:u1',
      deviceId: 'dev-strict',
      sessionId: 'sess-1',
      resourceId: `strict-card-${idx}`,
      collectionId: 'plugin-results' as const,
      kind: 'card' as const,
    }));

    const firstUnsubs = partsList.map((parts) =>
      store.subscribeResource(buildGhostResourceCacheKey(parts), () => undefined),
    );
    for (const parts of partsList) {
      void store.fetchResource(parts);
    }
    for (const unsub of firstUnsubs) unsub();

    const remountUnsubs = partsList.map((parts) =>
      store.subscribeResource(buildGhostResourceCacheKey(parts), () => undefined),
    );
    for (const parts of partsList) {
      void store.fetchResource(parts);
    }

    for (let tick = 0; tick < 20; tick += 1) {
      while (blockers.length > 0) {
        blockers.shift()?.();
      }
      await Promise.resolve();
      await Promise.resolve();
    }

    for (const parts of partsList) {
      expect(store.getResourceSnapshot(buildGhostResourceCacheKey(parts)).status).toBe('ready');
    }
    expect(remoteResourceGet).toHaveBeenCalledTimes(7);

    for (const unsub of remountUnsubs) unsub();
    store.dispose();
  });

  it('invalidates plugin-identities entries on plugins roster change pushes', async () => {
    const { transport, remoteResourceGet, emit } = createMockTransport();
    const store = createGhostCardStore(transport);
    const idParts = {
      accountScope: 'global:u1',
      deviceId: 'dev-roster',
      sessionId: 'sess-1',
      resourceId: 'github',
      collectionId: 'plugin-identities' as const,
      kind: 'plugin' as const,
    };
    const key = buildGhostResourceCacheKey(idParts);
    const unsub = store.subscribeResource(key, () => undefined);

    remoteResourceGet.mockRejectedValueOnce(
      Object.assign(new Error('NOT_FOUND'), { code: 'NOT_FOUND' }),
    );
    await store.fetchResource(idParts);
    expect(store.getResourceSnapshot(key).unavailable).toBe(true);

    emit({
      type: 'remote-resources-changed',
      data: {
        deviceId: 'dev-roster',
        collectionId: 'plugins',
      },
    });
    const afterPush = store.getResourceSnapshot(key);
    expect(afterPush.stale).toBe(true);
    expect(afterPush.unavailable).toBe(false);

    unsub();
    store.dispose();
  });

  it('preserves stale flag when a queued refresh on a ready card is cancelled before a slot opens', async () => {
    const { transport, remoteResourceGet, emit } = createMockTransport();
    const store = createGhostCardStore(transport);
    const targetParts = {
      accountScope: 'global:u1',
      deviceId: 'dev-stale-cancel',
      sessionId: 'sess-1',
      resourceId: 'card-stale-target',
      collectionId: 'plugin-results' as const,
      kind: 'card' as const,
    };
    const targetKey = buildGhostResourceCacheKey(targetParts);
    let unsubTarget = store.subscribeResource(targetKey, () => undefined);
    remoteResourceGet.mockResolvedValueOnce(
      makeCardResource('sess-1', 'card-stale-target', 'rev-1'),
    );
    await store.fetchResource(targetParts);
    expect(store.getResourceSnapshot(targetKey).status).toBe('ready');
    expect(store.getResourceSnapshot(targetKey).stale).toBe(false);

    const blockers: Array<() => void> = [];
    remoteResourceGet.mockImplementation(async (_deviceId, req) => {
      await new Promise<void>((resolve) => {
        blockers.push(resolve);
      });
      return makeCardResource('sess-1', req.ref.id, 'rev-2');
    });
    const activeUnsubs: Array<() => void> = [];
    const activeReads: Array<Promise<void>> = [];
    for (let i = 0; i < MAX_CONCURRENT_READS_PER_DEVICE; i += 1) {
      const p = {
        accountScope: 'global:u1',
        deviceId: 'dev-stale-cancel',
        sessionId: 'sess-1',
        resourceId: `busy-${i}`,
        collectionId: 'plugin-results' as const,
        kind: 'card' as const,
      };
      activeUnsubs.push(store.subscribeResource(buildGhostResourceCacheKey(p), () => undefined));
      activeReads.push(store.fetchResource(p));
    }

    emit({
      type: 'remote-resources-changed',
      data: { deviceId: 'dev-stale-cancel', collectionId: 'plugin-results' },
    });
    expect(store.getResourceSnapshot(targetKey).stale).toBe(true);
    const queuedRefresh = store.fetchResource(targetParts, { force: true });
    unsubTarget();

    while (blockers.length > 0) {
      blockers.shift()?.();
      await Promise.resolve();
      await Promise.resolve();
    }
    await Promise.all([...activeReads, queuedRefresh]);
    expect(store.getResourceSnapshot(targetKey).status).toBe('ready');
    expect(store.getResourceSnapshot(targetKey).stale).toBe(true);

    unsubTarget = store.subscribeResource(targetKey, () => undefined);
    remoteResourceGet.mockResolvedValueOnce(
      makeCardResource('sess-1', 'card-stale-target', 'rev-fresh'),
    );
    await store.fetchResource(targetParts);
    expect(store.getResourceSnapshot(targetKey).revision).toBe('rev-fresh');
    expect(store.getResourceSnapshot(targetKey).stale).toBe(false);

    unsubTarget();
    for (const unsub of activeUnsubs) unsub();
    store.dispose();
  });
});
