import { describe, expect, it, vi } from 'vitest';
import type {
  RemoteCollectionListRequest,
  RemoteCollectionListResponse,
  RemoteResource,
  RemoteResourceGetRequest,
} from '@cindy/device-link';
import { PLUGIN_CARD_REMOTE_SESSION_LINKS_PRIMITIVE } from '@cindy/maker-shared/ghost-card-form';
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
  registerGhostCardUnavailableListener,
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

  it('bounds retries after persistent read failures without marking stale and advertises form primitives', async () => {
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

    expect(PLUGIN_RESULT_CARD_PRIMITIVES).toContain('plugin-card-forms');
    remoteResourceGet.mockRejectedValue(new Error('Network timeout'));

    await store.fetchResource(parts);
    expect(remoteResourceGet).toHaveBeenCalledTimes(1);
    expect(remoteResourceGet.mock.calls[0]?.[1].client.primitives).toContain(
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

  it('suppresses post-inflight follow-up reads for inactive consumers while preserving stale for visibility restore', async () => {
    const { transport, remoteResourceGet, emit } = createMockTransport();
    const store = createGhostCardStore(transport);
    const parts = {
      accountScope: 'global:u1',
      deviceId: 'dev-hidden',
      sessionId: 'sess-1',
      resourceId: 'card-hidden-follow',
      collectionId: 'plugin-results' as const,
      kind: 'card' as const,
    };
    const key = buildGhostResourceCacheKey(parts);
    const firstRead = createDeferred<RemoteResource | null>();
    remoteResourceGet.mockReturnValueOnce(firstRead.promise);

    let unsub = store.subscribeResource(key, () => undefined, { active: true });
    const inflight = store.fetchResource(parts);
    expect(remoteResourceGet).toHaveBeenCalledTimes(1);

    unsub();
    unsub = store.subscribeResource(key, () => undefined, { active: false });

    emit({
      type: 'remote-resources-changed',
      data: { deviceId: 'dev-hidden', collectionId: 'plugin-results' },
    });

    firstRead.resolve(makeCardResource('sess-1', 'card-hidden-follow', 'rev-1'));
    await inflight;
    await Promise.resolve();
    await Promise.resolve();

    expect(remoteResourceGet).toHaveBeenCalledTimes(1);
    expect(store.getResourceSnapshot(key).stale).toBe(true);

    unsub();
    unsub = store.subscribeResource(key, () => undefined, { active: true });
    remoteResourceGet.mockResolvedValueOnce(
      makeCardResource('sess-1', 'card-hidden-follow', 'rev-2'),
    );
    await store.fetchResource(parts);
    expect(remoteResourceGet).toHaveBeenCalledTimes(2);
    expect(store.getResourceSnapshot(key).revision).toBe('rev-2');
    expect(store.getResourceSnapshot(key).stale).toBe(false);

    unsub();
    store.dispose();
  });

  it('preserves forced refresh intent as stale when a queued resource or spawn refresh aborts on inactive consumer', async () => {
    const { transport, remoteResourceGet, remoteResourceList } = createMockTransport();
    const store = createGhostCardStore(transport);
    const targetParts = {
      accountScope: 'global:u1',
      deviceId: 'dev-slot-force',
      sessionId: 'sess-1',
      resourceId: 'card-force-target',
      collectionId: 'plugin-results' as const,
      kind: 'card' as const,
    };
    const spawnParts = {
      accountScope: 'global:u1',
      deviceId: 'dev-slot-force',
      sessionId: 'sess-1',
      rootCallId: 'card-force-target',
    };
    const targetKey = buildGhostResourceCacheKey(targetParts);
    const spawnKey = buildGhostSpawnCacheKey(spawnParts);
    const resToken = {};
    const spawnToken = {};
    const unsubRes = store.subscribeResource(targetKey, () => undefined);
    const unsubSpawn = store.subscribeSpawn(spawnKey, () => undefined);
    store.setResourceConsumerActive(targetKey, resToken, true);
    store.setSpawnConsumerActive(spawnKey, spawnToken, true);

    remoteResourceGet.mockResolvedValueOnce(
      makeCardResource('sess-1', 'card-force-target', 'rev-1'),
    );
    remoteResourceList.mockResolvedValueOnce({ items: [] });
    await Promise.all([store.fetchResource(targetParts), store.fetchSpawns(spawnParts)]);
    expect(store.getResourceSnapshot(targetKey).stale).toBe(false);
    expect(store.getSpawnSnapshot(spawnKey).stale).toBe(false);

    const blockers = Array.from({ length: 4 }, () => createDeferred<RemoteResource | null>());
    const blockerUnsubs: Array<() => void> = [];
    const blockerReads: Array<Promise<void>> = [];
    for (let i = 0; i < blockers.length; i += 1) {
      const p = {
        accountScope: 'global:u1',
        deviceId: 'dev-slot-force',
        sessionId: 'sess-1',
        resourceId: `blocker-${i}`,
        collectionId: 'plugin-results' as const,
        kind: 'card' as const,
      };
      blockerUnsubs.push(store.subscribeResource(buildGhostResourceCacheKey(p), () => undefined));
      remoteResourceGet.mockReturnValueOnce(blockers[i]!.promise);
      blockerReads.push(store.fetchResource(p));
    }

    const queuedCardRefresh = store.fetchResource(targetParts, { force: true });
    const queuedSpawnRefresh = store.fetchSpawns(spawnParts, { force: true });
    await Promise.resolve();

    store.setResourceConsumerActive(targetKey, resToken, false);
    store.setSpawnConsumerActive(spawnKey, spawnToken, false);

    await Promise.all([queuedCardRefresh, queuedSpawnRefresh]);
    expect(remoteResourceGet).toHaveBeenCalledTimes(5);
    expect(remoteResourceList).toHaveBeenCalledTimes(1);
    expect(store.getResourceSnapshot(targetKey).status).toBe('ready');
    expect(store.getResourceSnapshot(targetKey).stale).toBe(true);
    expect(store.getSpawnSnapshot(spawnKey).status).toBe('ready');
    expect(store.getSpawnSnapshot(spawnKey).stale).toBe(true);

    blockers.forEach((d, i) => d.resolve(makeCardResource('sess-1', `blocker-${i}`, 'rev-b')));
    await Promise.all(blockerReads);

    store.setResourceConsumerActive(targetKey, resToken, true);
    store.setSpawnConsumerActive(spawnKey, spawnToken, true);
    remoteResourceGet.mockResolvedValueOnce(
      makeCardResource('sess-1', 'card-force-target', 'rev-2'),
    );
    remoteResourceList.mockResolvedValueOnce({
      items: [
        {
          ref: {
            collectionId: 'plugin-results',
            kind: 'card',
            id: JSON.stringify(['sess-1', 'card-force-target::sp1']),
          },
          revision: 'rev-sp-1',
        },
      ],
    });
    await Promise.all([store.fetchResource(targetParts), store.fetchSpawns(spawnParts)]);
    expect(store.getResourceSnapshot(targetKey).revision).toBe('rev-2');
    expect(store.getResourceSnapshot(targetKey).stale).toBe(false);
    expect(store.getSpawnSnapshot(spawnKey).ids).toEqual(['card-force-target::sp1']);
    expect(store.getSpawnSnapshot(spawnKey).stale).toBe(false);

    store.setResourceConsumerActive(targetKey, resToken, null);
    store.setSpawnConsumerActive(spawnKey, spawnToken, null);
    unsubRes();
    unsubSpawn();
    for (const unsub of blockerUnsubs) unsub();
    store.dispose();
  });

  it('settles queued reads immediately when unsubscribing past cache capacity', async () => {
    const { transport, remoteResourceGet, remoteResourceList } = createMockTransport();
    const store = createGhostCardStore(transport);
    remoteResourceGet.mockImplementation(() => new Promise<RemoteResource | null>(() => undefined));
    remoteResourceList.mockImplementation(() => new Promise(() => undefined));

    const subscribed: Array<{
      key: string;
      token: object;
      unsub: () => void;
      read: Promise<void>;
    }> = [];
    for (let i = 0; i < 245; i += 1) {
      const parts = {
        accountScope: 'global:u1',
        deviceId: 'dev-overflow',
        sessionId: 'sess-1',
        resourceId: `parent::sp${i}`,
        collectionId: 'plugin-results' as const,
        kind: 'card' as const,
      };
      const key = buildGhostResourceCacheKey(parts);
      const token = {};
      const unsub = store.subscribeResource(key, () => undefined);
      store.setResourceConsumerActive(key, token, true);
      subscribed.push({ key, token, unsub, read: store.fetchResource(parts) });
    }

    const flushMicrotasks = async () => {
      for (let i = 0; i < 20; i += 1) await Promise.resolve();
    };
    const last = subscribed[subscribed.length - 1]!;
    let resSettled = false;
    void last.read.then(() => {
      resSettled = true;
    });
    await flushMicrotasks();
    expect(resSettled).toBe(false);
    store.setResourceConsumerActive(last.key, last.token, null);
    last.unsub();
    await flushMicrotasks();
    expect(resSettled).toBe(true);

    const spawnEntries: Array<{
      key: string;
      token: object;
      unsub: () => void;
      read: Promise<void>;
    }> = [];
    for (let i = 0; i < 245; i += 1) {
      const parts = {
        accountScope: 'global:u1',
        deviceId: 'dev-overflow',
        sessionId: 'sess-1',
        rootCallId: `root-${i}`,
      };
      const key = buildGhostSpawnCacheKey(parts);
      const token = {};
      const unsub = store.subscribeSpawn(key, () => undefined);
      store.setSpawnConsumerActive(key, token, true);
      spawnEntries.push({ key, token, unsub, read: store.fetchSpawns(parts) });
    }
    const lastSpawn = spawnEntries[spawnEntries.length - 1]!;
    let spawnSettled = false;
    void lastSpawn.read.then(() => {
      spawnSettled = true;
    });
    await flushMicrotasks();
    expect(spawnSettled).toBe(false);
    store.setSpawnConsumerActive(lastSpawn.key, lastSpawn.token, null);
    lastSpawn.unsub();
    await flushMicrotasks();
    expect(spawnSettled).toBe(true);

    for (const entry of subscribed.slice(0, -1)) {
      store.setResourceConsumerActive(entry.key, entry.token, null);
      entry.unsub();
    }
    for (const entry of spawnEntries.slice(0, -1)) {
      store.setSpawnConsumerActive(entry.key, entry.token, null);
      entry.unsub();
    }
    store.dispose();
  });

  it('stops superseded spawn pagination, preserves retry budgets on queued retry cancellation, and deduplicates offline notifications', async () => {
    const { transport, remoteResourceGet, remoteResourceList } = createMockTransport();
    const store = createGhostCardStore(transport);

    const spawnParts = {
      accountScope: 'global:u1',
      deviceId: 'dev-spawn-page',
      sessionId: 'sess-1',
      rootCallId: 'root-page',
    };
    const spawnKey = buildGhostSpawnCacheKey(spawnParts);
    const spawnToken = {};
    const unsubSpawn = store.subscribeSpawn(spawnKey, () => undefined);
    store.setSpawnConsumerActive(spawnKey, spawnToken, true);

    const oldPage1 = createDeferred<{
      items: Array<{ ref: { collectionId: string; kind: string; id: string }; revision: string }>;
      nextCursor?: string;
    } | null>();
    remoteResourceList.mockReturnValueOnce(oldPage1.promise).mockResolvedValueOnce({
      items: [
        {
          ref: {
            collectionId: 'plugin-results',
            kind: 'card',
            id: JSON.stringify(['sess-1', 'root-page::sp-new']),
          },
          revision: 'rev-new',
        },
      ],
    });

    const oldRead = store.fetchSpawns(spawnParts);
    await Promise.resolve();
    expect(remoteResourceList).toHaveBeenCalledTimes(1);

    store.setSpawnConsumerActive(spawnKey, spawnToken, false);
    store.markSpawnOffline(spawnParts);
    store.setSpawnConsumerActive(spawnKey, spawnToken, true);
    const replacementRead = store.fetchSpawns(spawnParts, { force: true });
    await replacementRead;
    expect(remoteResourceList).toHaveBeenCalledTimes(2);

    oldPage1.resolve({
      items: [
        {
          ref: {
            collectionId: 'plugin-results',
            kind: 'card',
            id: JSON.stringify(['sess-1', 'root-page::sp-old']),
          },
          revision: 'rev-old',
        },
      ],
      nextCursor: 'cursor-page-2',
    });
    await oldRead;
    expect(remoteResourceList).toHaveBeenCalledTimes(2);
    expect(store.getSpawnSnapshot(spawnKey).ids).toEqual(['root-page::sp-new']);

    const retryParts = {
      accountScope: 'global:u1',
      deviceId: 'dev-retry-budget',
      sessionId: 'sess-1',
      resourceId: 'card-budget',
      collectionId: 'plugin-results' as const,
      kind: 'card' as const,
    };
    const retryKey = buildGhostResourceCacheKey(retryParts);
    const retryToken = {};
    const unsubRetry = store.subscribeResource(retryKey, () => undefined);
    store.setResourceConsumerActive(retryKey, retryToken, true);
    remoteResourceGet.mockRejectedValue(new Error('Persistent error'));

    await store.fetchResource(retryParts);
    for (let i = 0; i < GHOST_RESOURCE_RETRY_DELAYS_MS.length - 1; i += 1) {
      await store.fetchResource(retryParts, { retry: true });
    }
    expect(store.getResourceSnapshot(retryKey).nextRetryAt).not.toBeNull();

    const blockers = Array.from({ length: 4 }, () => createDeferred<RemoteResource | null>());
    const blockerUnsubs: Array<() => void> = [];
    const blockerReads: Array<Promise<void>> = [];
    for (let i = 0; i < blockers.length; i += 1) {
      const bp = {
        accountScope: 'global:u1',
        deviceId: 'dev-retry-budget',
        sessionId: 'sess-1',
        resourceId: `blk-${i}`,
        collectionId: 'plugin-results' as const,
        kind: 'card' as const,
      };
      blockerUnsubs.push(store.subscribeResource(buildGhostResourceCacheKey(bp), () => undefined));
      remoteResourceGet.mockReturnValueOnce(blockers[i]!.promise);
      blockerReads.push(store.fetchResource(bp));
    }

    const cancelledRetry = store.fetchResource(retryParts, { retry: true });
    store.setResourceConsumerActive(retryKey, retryToken, false);
    await cancelledRetry;
    const afterAbort = store.getResourceSnapshot(retryKey);
    expect(afterAbort.status).toBe('error');
    expect(afterAbort.stale).toBe(false);
    expect(afterAbort.nextRetryAt).not.toBeNull();

    blockers.forEach((d, i) => d.resolve(makeCardResource('sess-1', `blk-${i}`, 'rev-b')));
    await Promise.all(blockerReads);

    store.setResourceConsumerActive(retryKey, retryToken, true);
    await store.fetchResource(retryParts, { retry: true });
    expect(store.getResourceSnapshot(retryKey).nextRetryAt).toBeNull();

    const idParts = {
      accountScope: 'global:u1',
      deviceId: 'dev-idempotent-off',
      sessionId: 'sess-1',
      resourceId: 'github',
      collectionId: 'plugin-identities' as const,
      kind: 'plugin' as const,
    };
    const idKey = buildGhostResourceCacheKey(idParts);
    let notifications = 0;
    const unsubId = store.subscribeResource(idKey, () => {
      notifications += 1;
    });
    const idToken = {};
    store.setResourceConsumerActive(idKey, idToken, true);
    remoteResourceGet.mockResolvedValueOnce({
      ref: {
        collectionId: 'plugin-identities',
        kind: 'plugin',
        id: JSON.stringify(['sess-1', 'github']),
      },
      revision: 'rev-id-1',
      display: { title: 'GitHub' },
      blocks: [],
    });
    await store.fetchResource(idParts);
    notifications = 0;
    store.setResourceConsumerActive(idKey, idToken, false);
    store.markResourceOffline(idParts);
    store.markResourceOffline(idParts);
    store.markResourceOffline(idParts);
    expect(notifications).toBe(1);

    store.setSpawnConsumerActive(spawnKey, spawnToken, null);
    store.setResourceConsumerActive(retryKey, retryToken, null);
    store.setResourceConsumerActive(idKey, idToken, null);
    unsubSpawn();
    unsubRetry();
    unsubId();
    for (const unsub of blockerUnsubs) unsub();
    store.dispose();
  });

  it('follows mail replacement chains with identity checks, cycle/hop guards, and resolved-id invalidation', async () => {
    const { transport, remoteResourceGet, emit } = createMockTransport();
    const store = createGhostCardStore(transport);

    const makeMailResource = (
      callId: string,
      opts: {
        pluginId?: string;
        accountId?: string;
        draftId?: string;
        supersededBy?: string;
        subject?: string;
      } = {},
    ): RemoteResource => ({
      ref: {
        collectionId: 'plugin-results',
        kind: 'card',
        id: JSON.stringify(['sess-mail', callId]),
      },
      revision: `rev-${callId}`,
      display: { title: opts.subject ?? callId },
      blocks: [
        {
          id: 'actions',
          primitive: 'plugin-card-actions',
          fallbackMarkdown: '',
          data: {
            pluginId: opts.pluginId ?? 'mail',
            revision: `rev-${callId}`,
            items: [],
            mail: {
              accountId: opts.accountId ?? 'acc-1',
              draftId: opts.draftId ?? 'draft-1',
              key: '11111111-2222-4333-8444-555555555555',
              from: 'a@example.com',
              fromLabel: 'From',
              sendLabel: 'Send',
              status: 'Draft',
              state: 'draft',
              attachments: [],
              fields: [
                { name: 'to', label: 'To', value: 'b@example.com' },
                { name: 'cc', label: 'Cc', value: '' },
                { name: 'bcc', label: 'Bcc', value: '' },
                { name: 'subject', label: 'Subject', value: opts.subject ?? callId },
                { name: 'body', label: 'Body', value: 'Hello' },
              ],
              ...(opts.supersededBy ? { supersededBy: opts.supersededBy } : {}),
            },
          },
        },
      ],
    });

    const parts = {
      accountScope: 'global:u1',
      deviceId: 'dev-mail',
      sessionId: 'sess-mail',
      resourceId: 'mail-1',
      collectionId: 'plugin-results' as const,
      kind: 'card' as const,
      followMailReplacement: true,
    };
    const key = buildGhostResourceCacheKey(parts);

    remoteResourceGet.mockImplementation(async (_deviceId, req) => {
      const [, callId] = JSON.parse(req.ref.id) as [string, string];
      if (callId === 'mail-1') return makeMailResource('mail-1', { supersededBy: 'mail-2' });
      if (callId === 'mail-2') return makeMailResource('mail-2', { supersededBy: 'mail-3' });
      if (callId === 'mail-3') return makeMailResource('mail-3', { subject: 'Latest draft' });
      if (callId === 'cycle-a') return makeMailResource('cycle-a', { supersededBy: 'cycle-b' });
      if (callId === 'cycle-b') return makeMailResource('cycle-b', { supersededBy: 'cycle-a' });
      if (callId === 'mismatch-1') return makeMailResource('mismatch-1', { supersededBy: 'mismatch-2' });
      if (callId === 'mismatch-2') return makeMailResource('mismatch-2', { draftId: 'other-draft' });
      if (callId.startsWith('hop-')) {
        const n = Number(callId.slice(4));
        return makeMailResource(callId, { supersededBy: `hop-${n + 1}` });
      }
      return null;
    });

    await store.fetchResource(parts);
    const snap = store.getResourceSnapshot(key);
    expect(snap.status).toBe('ready');
    expect(snap.resolvedCallId).toBe('mail-3');
    expect(snap.title).toBe('Latest draft');

    emit({
      type: 'remote-resources-changed',
      data: {
        deviceId: 'dev-mail',
        collectionId: 'plugin-results',
        resourceRefs: [
          {
            collectionId: 'plugin-results',
            kind: 'card',
            id: JSON.stringify(['sess-mail', 'mail-3']),
          },
        ],
      },
    });
    expect(store.getResourceSnapshot(key).stale).toBe(true);

    const cycleParts = { ...parts, resourceId: 'cycle-a' };
    await store.fetchResource(cycleParts);
    expect(store.getResourceSnapshot(buildGhostResourceCacheKey(cycleParts)).status).toBe(
      'unavailable',
    );

    const mismatchParts = { ...parts, resourceId: 'mismatch-1' };
    await store.fetchResource(mismatchParts);
    expect(store.getResourceSnapshot(buildGhostResourceCacheKey(mismatchParts)).status).toBe(
      'unavailable',
    );

    const hopParts = { ...parts, resourceId: 'hop-0' };
    await store.fetchResource(hopParts);
    expect(store.getResourceSnapshot(buildGhostResourceCacheKey(hopParts)).status).toBe(
      'unavailable',
    );

    const inFlightB = createDeferred<RemoteResource | null>();
    let bReadCount = 0;
    const raceParts = { ...parts, resourceId: 'race-a' };
    const raceKey = buildGhostResourceCacheKey(raceParts);
    remoteResourceGet.mockImplementation(async (_deviceId, req) => {
      const [, callId] = JSON.parse(req.ref.id) as [string, string];
      if (callId === 'race-a') return makeMailResource('race-a', { supersededBy: 'race-b' });
      if (callId === 'race-b') {
        bReadCount += 1;
        if (bReadCount === 1) return inFlightB.promise;
        return { ...makeMailResource('race-b', { subject: 'Fresh B' }), revision: 'rev-b2' };
      }
      return null;
    });

    const unsubRace = store.subscribeResource(raceKey, () => undefined, { active: true });
    const firstFetch = store.fetchResource(raceParts);
    await Promise.resolve();
    await Promise.resolve();
    expect(bReadCount).toBe(1);

    emit({
      type: 'remote-resources-changed',
      data: {
        deviceId: 'dev-mail',
        collectionId: 'plugin-results',
        resourceRefs: [
          {
            collectionId: 'plugin-results',
            kind: 'card',
            id: JSON.stringify(['sess-mail', 'race-b']),
          },
        ],
      },
    });

    inFlightB.resolve({ ...makeMailResource('race-b', { subject: 'Stale B' }), revision: 'rev-b1' });
    await firstFetch;
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();

    expect(bReadCount).toBe(2);
    expect(store.getResourceSnapshot(raceKey).revision).toBe('rev-b2');
    expect(store.getResourceSnapshot(raceKey).title).toBe('Fresh B');

    unsubRace();

    let origRemoved = false;
    let bSupersededByC = false;
    const persistParts = { ...parts, resourceId: 'persist-a' };
    const persistKey = buildGhostResourceCacheKey(persistParts);
    remoteResourceGet.mockImplementation(async (_deviceId, req) => {
      const [, callId] = JSON.parse(req.ref.id) as [string, string];
      if (callId === 'persist-a') {
        return origRemoved ? null : makeMailResource('persist-a', { supersededBy: 'persist-b' });
      }
      if (callId === 'persist-b') {
        return bSupersededByC
          ? makeMailResource('persist-b', { supersededBy: 'persist-c' })
          : { ...makeMailResource('persist-b', { subject: 'Live B' }), revision: 'rev-pb1' };
      }
      if (callId === 'persist-c') {
        return { ...makeMailResource('persist-c', { subject: 'Live C' }), revision: 'rev-pc1' };
      }
      return null;
    });

    await store.fetchResource(persistParts, { force: true });
    expect(store.getResourceSnapshot(persistKey).status).toBe('ready');
    expect(store.getResourceSnapshot(persistKey).resolvedCallId).toBe('persist-b');

    origRemoved = true;
    await store.fetchResource(persistParts, { force: true });
    expect(store.getResourceSnapshot(persistKey).status).toBe('ready');
    expect(store.getResourceSnapshot(persistKey).resolvedCallId).toBe('persist-b');
    expect(store.getResourceSnapshot(persistKey).title).toBe('Live B');

    bSupersededByC = true;
    await store.fetchResource(persistParts, { force: true });
    expect(store.getResourceSnapshot(persistKey).status).toBe('ready');
    expect(store.getResourceSnapshot(persistKey).resolvedCallId).toBe('persist-c');
    expect(store.getResourceSnapshot(persistKey).title).toBe('Live C');

    let fbPhase: 'b-live' | 'b-gone-a-timeout' | 'b-gone-a-to-c' | 'c-gone-a-to-c' | 'both-gone' =
      'b-live';
    const fbRequestedIds: string[] = [];
    const retiredCallIds: string[] = [];
    const unsubUnavailable = registerGhostCardUnavailableListener((_dev, _sess, callId) => {
      retiredCallIds.push(callId);
    });
    const fbParts = { ...parts, resourceId: 'fb-a' };
    const fbKey = buildGhostResourceCacheKey(fbParts);
    remoteResourceGet.mockImplementation(async (_deviceId, req) => {
      const [, callId] = JSON.parse(req.ref.id) as [string, string];
      fbRequestedIds.push(callId);
      if (callId === 'fb-a') {
        if (fbPhase === 'b-live') return makeMailResource('fb-a', { supersededBy: 'fb-b' });
        if (fbPhase === 'b-gone-a-timeout') {
          throw new Error('DEVICE_LINK_TIMEOUT');
        }
        if (fbPhase === 'b-gone-a-to-c' || fbPhase === 'c-gone-a-to-c') {
          return makeMailResource('fb-a', { supersededBy: 'fb-c' });
        }
        return null;
      }
      if (callId === 'fb-b') {
        if (fbPhase === 'b-live') {
          return { ...makeMailResource('fb-b', { subject: 'Draft B' }), revision: 'rev-fb-b' };
        }
        throw Object.assign(new Error('NOT_FOUND'), { code: 'NOT_FOUND' });
      }
      if (callId === 'fb-c') {
        if (fbPhase === 'b-gone-a-to-c') {
          return { ...makeMailResource('fb-c', { subject: 'Draft C' }), revision: 'rev-fb-c' };
        }
        throw Object.assign(new Error('NOT_FOUND'), { code: 'NOT_FOUND' });
      }
      return null;
    });

    await store.fetchResource(fbParts, { force: true });
    expect(store.getResourceSnapshot(fbKey).status).toBe('ready');
    expect(store.getResourceSnapshot(fbKey).resolvedCallId).toBe('fb-b');

    fbPhase = 'b-gone-a-timeout';
    fbRequestedIds.length = 0;
    retiredCallIds.length = 0;
    const sharedTimeoutError = new Error('DEVICE_LINK_TIMEOUT');
    const siblingParts = { ...parts, resourceId: 'sibling-card', followMailReplacement: false };
    const siblingKey = buildGhostResourceCacheKey(siblingParts);
    let siblingFail = false;
    remoteResourceGet.mockImplementation(async (_deviceId, req) => {
      const [, callId] = JSON.parse(req.ref.id) as [string, string];
      if (callId === 'sibling-card') {
        if (siblingFail) throw sharedTimeoutError;
        return makeCardResource('sess-mail', 'sibling-card', 'rev-sib');
      }
      fbRequestedIds.push(callId);
      if (callId === 'fb-a') {
        if (fbPhase === 'b-gone-a-timeout') throw sharedTimeoutError;
        if (fbPhase === 'b-gone-a-to-c' || fbPhase === 'c-gone-a-to-c') {
          return makeMailResource('fb-a', { supersededBy: 'fb-c' });
        }
        return null;
      }
      if (callId === 'fb-b') {
        throw Object.assign(new Error('NOT_FOUND'), { code: 'NOT_FOUND' });
      }
      if (callId === 'fb-c') {
        if (fbPhase === 'b-gone-a-to-c') {
          return { ...makeMailResource('fb-c', { subject: 'Draft C' }), revision: 'rev-fb-c' };
        }
        throw Object.assign(new Error('NOT_FOUND'), { code: 'NOT_FOUND' });
      }
      return null;
    });
    await store.fetchResource(siblingParts, { force: true });
    expect(store.getResourceSnapshot(siblingKey).status).toBe('ready');

    siblingFail = true;
    await Promise.all([
      store.fetchResource(fbParts, { force: true }),
      store.fetchResource(siblingParts, { force: true }),
    ]);
    expect(fbRequestedIds).toEqual(['fb-b', 'fb-a']);
    expect(retiredCallIds).toContain('fb-b');
    expect(retiredCallIds).not.toContain('sibling-card');
    expect(store.getResourceSnapshot(siblingKey).status).toBe('ready');
    expect(store.getResourceSnapshot(siblingKey).blocks?.length).toBeGreaterThan(0);
    expect(store.getResourceSnapshot(fbKey).status).toBe('error');
    expect(store.getResourceSnapshot(fbKey).blocks).toBeUndefined();
    expect(store.getResourceSnapshot(fbKey).resolvedCallId).toBeUndefined();
    expect(store.getResourceSnapshot(fbKey).replacementPending).toBe(true);
    expect(store.getResourceSnapshot(fbKey).nextRetryAt).not.toBeNull();

    fbPhase = 'b-gone-a-to-c';
    fbRequestedIds.length = 0;
    await store.fetchResource(fbParts, { force: true });
    expect(fbRequestedIds).toEqual(['fb-a', 'fb-c']);
    expect(store.getResourceSnapshot(fbKey).status).toBe('ready');
    expect(store.getResourceSnapshot(fbKey).resolvedCallId).toBe('fb-c');
    expect(store.getResourceSnapshot(fbKey).replacementPending).toBe(false);
    expect(store.getResourceSnapshot(fbKey).title).toBe('Draft C');

    let idPhase: 'live' | 'timeout' | 'mismatch' = 'live';
    const idParts = { ...parts, resourceId: 'id-a' };
    const idKey = buildGhostResourceCacheKey(idParts);
    remoteResourceGet.mockImplementation(async (_deviceId, req) => {
      const [, callId] = JSON.parse(req.ref.id) as [string, string];
      if (callId === 'id-a') {
        if (idPhase === 'live') return makeMailResource('id-a', { supersededBy: 'id-b' });
        if (idPhase === 'timeout') throw new Error('DEVICE_LINK_TIMEOUT');
        return makeMailResource('id-a', { supersededBy: 'id-c' });
      }
      if (callId === 'id-b') {
        if (idPhase === 'live') {
          return { ...makeMailResource('id-b', { subject: 'ID B' }), revision: 'rev-id-b' };
        }
        throw Object.assign(new Error('NOT_FOUND'), { code: 'NOT_FOUND' });
      }
      if (callId === 'id-c') {
        return makeMailResource('id-c', { draftId: 'different-draft', subject: 'Wrong Draft' });
      }
      return null;
    });
    await store.fetchResource(idParts, { force: true });
    expect(store.getResourceSnapshot(idKey).resolvedCallId).toBe('id-b');
    idPhase = 'timeout';
    await store.fetchResource(idParts, { force: true });
    expect(store.getResourceSnapshot(idKey).replacementPending).toBe(true);
    idPhase = 'mismatch';
    await store.fetchResource(idParts, { force: true });
    expect(store.getResourceSnapshot(idKey).status).toBe('unavailable');
    expect(store.getResourceSnapshot(idKey).replacementPending).toBe(false);

    fbPhase = 'c-gone-a-to-c';
    remoteResourceGet.mockImplementation(async (_deviceId, req) => {
      const [, callId] = JSON.parse(req.ref.id) as [string, string];
      fbRequestedIds.push(callId);
      if (callId === 'fb-a') return makeMailResource('fb-a', { supersededBy: 'fb-c' });
      if (callId === 'fb-c') throw Object.assign(new Error('NOT_FOUND'), { code: 'NOT_FOUND' });
      return null;
    });
    fbRequestedIds.length = 0;
    await store.fetchResource(fbParts, { force: true });
    expect(fbRequestedIds).toEqual(['fb-c', 'fb-a']);
    expect(store.getResourceSnapshot(fbKey).status).toBe('unavailable');

    unsubUnavailable();
    store.dispose();
  });

  it('advertises cross-device session link primitive on both resource reads and spawn listings', async () => {
    const { transport, remoteResourceGet, remoteResourceList } = createMockTransport();
    const store = createGhostCardStore(transport);
    remoteResourceGet.mockResolvedValueOnce(makeCardResource('sess-1', 'call-links', 'rev-1'));
    remoteResourceList.mockResolvedValueOnce({
      collectionId: 'plugin-results',
      revision: '1',
      items: [],
    });

    expect(PLUGIN_RESULT_CARD_PRIMITIVES).toContain('plugin-card-session-links');
    expect(PLUGIN_RESULT_CARD_PRIMITIVES).toContain(PLUGIN_CARD_REMOTE_SESSION_LINKS_PRIMITIVE);

    await store.fetchResource({
      accountScope: 'global:u1',
      deviceId: 'dev-1',
      sessionId: 'sess-1',
      resourceId: 'call-links',
      collectionId: 'plugin-results',
      kind: 'card',
    });
    expect(remoteResourceGet.mock.calls[0]?.[1].client.primitives).toEqual(
      expect.arrayContaining([
        'plugin-card-session-links',
        PLUGIN_CARD_REMOTE_SESSION_LINKS_PRIMITIVE,
      ]),
    );

    await store.fetchSpawns({
      accountScope: 'global:u1',
      deviceId: 'dev-1',
      sessionId: 'sess-1',
      rootCallId: 'call-links',
    });
    expect(remoteResourceList.mock.calls[0]?.[1].client?.primitives).toEqual(
      expect.arrayContaining([
        'plugin-card-session-links',
        PLUGIN_CARD_REMOTE_SESSION_LINKS_PRIMITIVE,
      ]),
    );

    store.dispose();
  });
});
