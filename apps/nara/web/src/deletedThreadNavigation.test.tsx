// @vitest-environment jsdom
import { act, useRef, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const apiMocks = vi.hoisted(() => ({
  getCachedThreads: vi.fn(),
  getCachedThreadMessages: vi.fn(),
  getThreadMessages: vi.fn(),
  getThreadSession: vi.fn(),
  getLastScopePrefs: vi.fn(),
  saveScopePrefs: vi.fn(),
  unsubscribeThread: vi.fn(),
  peekCachedRunnerProjectAliases: vi.fn(),
  subscribeEvents: vi.fn(),
  getThreadInputProjection: vi.fn(),
  getThreadModelSwitchIntent: vi.fn(),
  peekThreadLiveState: vi.fn(),
  peekCachedThreadMessages: vi.fn(),
  hasUnopenedThreadPrefetch: vi.fn(),
  flushCache: vi.fn(),
  subscribeThread: vi.fn(),
  getInFlightLocalThreadDelete: vi.fn<() => Promise<void> | null>(() => null),
}));

vi.mock('./api', () => ({
  api: apiMocks,
}));

import { synthesizeDeepLinkThread } from './app/lazyViews';
import { useActiveThreadSession } from './app/useActiveThreadSession';
import { useAppRouting, useRouteThreadReconciliation } from './app/useAppRouting';
import { useRuntimeEvents } from './app/useRuntimeEvents';
import { useThreadActions } from './app/useThreadActions';
import type { AppSharedState } from './app/types';
import type { useAppPreferences } from './app/useAppPreferences';
import type { useOrcaCollab } from './app/useOrcaCollab';
import type {
  usePendingCreationsState,
  usePendingThreadCreations,
} from './app/usePendingThreadCreations';
import type { useThreadsAndSchedulesSync } from './app/useThreadsAndSchedulesSync';
import {
  classifyThreadSessionLookup,
  isAuthoritativeSessionNotFoundError,
  isAuthoritativelyUnavailableResponse,
  type ThreadSessionLookupResult,
} from './net/channelErrors';
import { applyLocalThreadPatch } from './net/threadAggregator/hydration';
import { createThreadAggregatorContext } from './net/threadAggregator/state';
import type { ThreadControllerPort } from './net/threadAggregator/types';
import { getThreadMessagesForCaller } from './net/runtime/threadHistory';
import type { BrowserRuntimeContext } from './net/runtime/context';
import type { NaraRuntimeEvent } from './net/runtimeContract';
import { ReadReceiptGate } from './readReceipt';
import {
  formatNaraUrl,
  readOverlayHistoryMeta,
  resolveBackgroundWorkspaceRoute,
  type NaraRoute,
  type WorkspaceRoute,
} from './router';
import { ThreadSessionStore } from './threadSessionStore';
import type { RunnerDevice, ThreadMessagesResponse, UnifiedThread } from './types';

function makeRunner(deviceId = 'dev-1', online = true): RunnerDevice {
  return {
    deviceId,
    name: 'Studio Mac',
    platform: 'darwin',
    online,
    remoteControlEnabled: true,
    isSelf: false,
  } as RunnerDevice;
}

function makeThread(id: string, status: 'active' | 'archived' = 'active'): UnifiedThread {
  const [executorId, sessionId] = id.split('::');
  return {
    id,
    sessionId,
    executorId,
    executorName: 'Studio Mac',
    executorOnline: true,
    title: `Thread ${sessionId}`,
    preview: null,
    workingDir: null,
    projectDir: null,
    projectName: null,
    agentKind: null,
    model: null,
    status,
    pinned: false,
    running: false,
    needsYou: false,
    waitingOn: 'none',
    pendingInteractionCount: 0,
    createdAt: 1,
    updatedAt: 1,
  };
}

function createDeferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function flushMicrotasks(rounds = 4): Promise<void> {
  for (let i = 0; i < rounds; i += 1) {
    await act(async () => {
      await Promise.resolve();
    });
  }
}

function makeFakeHistoryRuntime(
  invokeImpl: (deviceId: string, channel: string, args?: unknown[]) => Promise<unknown>,
  prevCached?: ThreadMessagesResponse,
) {
  const threadMessagesMemCache = new Map<string, ThreadMessagesResponse>();
  if (prevCached) {
    threadMessagesMemCache.set(prevCached.threadId, prevCached);
  }
  const applyLocalThreadPatch = vi.fn();
  const purgeDeletedThreadCache = vi.fn((threadId: string) => {
    threadMessagesMemCache.delete(threadId);
  });
  const putThreadsSnapshot = vi.fn().mockResolvedValue(true);
  const putRunnerMeta = vi.fn().mockResolvedValue(true);
  const exportRunnerMeta = vi.fn(() => ({ buddies: [] }));
  const emit = vi.fn();
  const buildCachedThreadsSnapshot = vi.fn((status: 'active' | 'archived') => ({
    threads: [],
    runners: [],
    status,
    syncedAt: 100,
  }));
  const lastPersistedSnapshotFp = new Map<string, string>();
  const lastPersistedRunnerMetaFp = new Map<string, string>();
  const runtime = {
    scopeGeneration: 1,
    activeScope: 'global:u1',
    getCurrentScope: () => 'global:u1',
    requireThreadKey: (threadId: string) => {
      const [executorId, sessionId] = threadId.split('::');
      return { executorId, sessionId };
    },
    liveThreads: {
      getEventSeq: () => 0,
      getUsageSeq: () => 0,
      getInteractionSeq: () => 0,
      reconcilePendingInteractions: (_threadId: string, listed: unknown[]) => listed,
      applyMessagesResponse: vi.fn(() => ({ threadId: 'dev-1::s1' })),
    },
    inFlightThreadMessageReads: new Map(),
    sessionModelMutationSeq: new Map(),
    threadMessagesFetchSeq: new Map(),
    threadHistoryGeneration: new Map(),
    inFlightFetchCount: new Map(),
    inFlightPushedMessages: new Map(),
    inFlightTurnCostPatches: new Map(),
    inFlightHistoryWorkPatches: new Map(),
    historyViewUnsupportedExecutors: new Set(['dev-1']),
    threadMessagesMemCache,
    threadMessagesLiveVersion: new Map(),
    validatedOlderAnchors: new Map(),
    pendingOfflineRevalidations: new Map(),
    speculativeThreadKeys: new Set<string>(),
    activeThreadOps: new Set<string>(),
    beginThreadOp: vi.fn(),
    endThreadOp: vi.fn(),
    mergeNewerModelFieldsIntoSession: (
      _threadId: string,
      session: Record<string, unknown> | null,
    ) => session,
    syncSessionModelFieldsFromRead: vi.fn(),
    clearWorkDetailsCacheForThread: vi.fn(),
    setMemThreadMessages: vi.fn((threadId: string, data: ThreadMessagesResponse) => {
      threadMessagesMemCache.set(threadId, data);
    }),
    persistThreadMessagesIfChanged: vi.fn(),
    emit,
    localCache: {
      clearThreadHistoryPages: vi.fn().mockResolvedValue(undefined),
      putOlderThreadHistoryPage: vi.fn().mockResolvedValue(undefined),
      putThreadsSnapshot,
      putRunnerMeta,
    },
    buildCachedThreadsSnapshot,
    lastPersistedSnapshotFp,
    lastPersistedRunnerMetaFp,
    aggregator: {
      applyLocalThreadPatch,
      exportRunnerMeta,
    },
    purgeDeletedThreadCache,
    controller: {
      invoke: vi.fn(invokeImpl),
      supportsCapability: () => false,
    },
  } as unknown as BrowserRuntimeContext;
  return {
    runtime,
    threadMessagesMemCache,
    applyLocalThreadPatch,
    purgeDeletedThreadCache,
    putThreadsSnapshot,
    putRunnerMeta,
    emit,
  };
}

function makeRoutingSharedState() {
  const authScopeKeyRef = { current: 'global:u1' };
  const statusModeRef = { current: 'active' as 'active' | 'archived' };
  const deepLinkThreadRef = { current: null as UnifiedThread | null };
  const deepLinkInFlightRef = { current: new Set<string>() };
  const deepLinkCacheCheckedRef = { current: new Set<string>() };
  const deepLinkFailedKeyRef = { current: new Map<string, string>() };
  const threadsRef = { current: [] as UnifiedThread[] };
  const buddiesRef = { current: [] };
  const activeBuddyIdRef = { current: null as string | null };
  const authSessionGenRef = { current: 1 };
  const runnersRef = { current: [makeRunner()] };
  const setDeepLinkThread = vi.fn();
  const setDeepLinkUnavailableId = vi.fn();
  const setStatusMode = vi.fn();
  const setActiveBuddyId = vi.fn();
  const setThreads = vi.fn();
  const setBuddies = vi.fn();
  const setAccountOpen = vi.fn();
  const setSearchOpen = vi.fn();
  const setSyncDiag = vi.fn();
  const diagSeqRef = { current: 1 };
  const shared = {
    authScopeKeyRef,
    authSessionGenRef,
    statusModeRef,
    deepLinkThreadRef,
    deepLinkInFlightRef,
    deepLinkCacheCheckedRef,
    deepLinkFailedKeyRef,
    threadsRef,
    buddiesRef,
    activeBuddyIdRef,
    runnersRef,
    diagSeqRef,
    setDeepLinkThread,
    setDeepLinkUnavailableId,
    setStatusMode,
    setActiveBuddyId,
    setThreads,
    setBuddies,
    setAccountOpen,
    setSearchOpen,
    setSyncDiag,
  } as unknown as AppSharedState;
  return {
    shared,
    setDeepLinkThread,
    setDeepLinkUnavailableId,
    setStatusMode,
    setActiveBuddyId,
    setThreads,
  };
}

let container: HTMLDivElement | null = null;
let root: Root | null = null;

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  vi.clearAllMocks();
  apiMocks.getCachedThreads.mockReturnValue(null);
  apiMocks.getCachedThreadMessages.mockResolvedValue(null);
  apiMocks.getLastScopePrefs.mockReturnValue(null);
  apiMocks.saveScopePrefs.mockResolvedValue(undefined);
  apiMocks.unsubscribeThread.mockResolvedValue({ ok: true });
  apiMocks.peekCachedRunnerProjectAliases.mockReturnValue(null);
  apiMocks.subscribeEvents.mockReturnValue(() => undefined);
  apiMocks.getThreadInputProjection.mockResolvedValue(null);
  apiMocks.getThreadModelSwitchIntent.mockResolvedValue(null);
  apiMocks.getInFlightLocalThreadDelete.mockReturnValue(null);
  window.history.replaceState(null, '', '/threads');
});

afterEach(() => {
  if (root) {
    act(() => {
      root?.unmount();
    });
    root = null;
  }
  container?.remove();
  container = null;
  vi.restoreAllMocks();
});

describe('session lookup classification', () => {
  it('distinguishes authoritative missing and deleted results from RPC failures', () => {
    expect(isAuthoritativeSessionNotFoundError(new Error('[NOT_FOUND] Session 不存在'))).toBe(true);
    expect(
      isAuthoritativeSessionNotFoundError(new Error('[IPC_ERROR] [NOT_FOUND] Session 不存在')),
    ).toBe(true);
    expect(
      isAuthoritativeSessionNotFoundError(Object.assign(new Error('missing'), { code: 'NOT_FOUND' })),
    ).toBe(true);
    expect(isAuthoritativeSessionNotFoundError(new Error('session not found'))).toBe(true);
    expect(isAuthoritativeSessionNotFoundError(new Error('[IPC_ERROR] session not found'))).toBe(
      true,
    );
    expect(
      isAuthoritativeSessionNotFoundError(
        new Error("[IPC_ERROR] [NOT_FOUND] no local IPC handler for channel 'local-db:sessions:get'"),
      ),
    ).toBe(false);
    expect(
      isAuthoritativeSessionNotFoundError({
        code: 'NOT_FOUND',
        message: "no local IPC handler for channel 'local-db:sessions:get'",
      }),
    ).toBe(false);
    expect(
      isAuthoritativeSessionNotFoundError(new Error('[DEVICE_LINK_CHANNEL_NOT_ALLOWED] denied')),
    ).toBe(false);
    expect(
      isAuthoritativeSessionNotFoundError(Object.assign(new Error('offline'), { code: 'NOT_CONNECTED' })),
    ).toBe(false);
    expect(
      isAuthoritativeSessionNotFoundError(new Error('[NOT_FOUND] Host account changed')),
    ).toBe(false);
    expect(
      isAuthoritativeSessionNotFoundError(new Error('[IPC_ERROR] [NOT_FOUND] Account changed')),
    ).toBe(false);
    expect(
      isAuthoritativeSessionNotFoundError(new Error('[IPC_ERROR] [NOT_FOUND] Session does not exist')),
    ).toBe(false);
    expect(
      isAuthoritativeSessionNotFoundError(new Error('[NOT_FOUND] Resource does not exist')),
    ).toBe(false);
    expect(isAuthoritativelyUnavailableResponse({ session: { id: 's1', status: 'deleted' } })).toBe(
      true,
    );
    expect(isAuthoritativelyUnavailableResponse({ session: null })).toBe(false);
    expect(isAuthoritativelyUnavailableResponse({ session: null, sessionKnown: true })).toBe(true);
    expect(
      isAuthoritativeSessionNotFoundError(Object.assign(new Error('timeout'), { code: 'TIMEOUT' })),
    ).toBe(false);

    expect(classifyThreadSessionLookup(null)).toEqual({ status: 'missing' });
    expect(classifyThreadSessionLookup({ id: 's1', status: 'deleted' })).toEqual({
      status: 'deleted',
      session: { id: 's1', status: 'deleted' },
    });
    expect(classifyThreadSessionLookup({ id: 's1', status: 'active' })).toEqual({
      status: 'found',
      session: { id: 's1', status: 'active' },
    });
    expect(classifyThreadSessionLookup({ id: 's1', status: 'archived' })).toEqual({
      status: 'found',
      session: { id: 's1', status: 'archived' },
    });
    expect(classifyThreadSessionLookup(undefined)).toEqual({ status: 'unknown' });
  });
});

describe('synthesizeDeepLinkThread', () => {
  it('returns null for null and deleted sessions while keeping active and archived sessions', () => {
    const runners = [makeRunner('dev-1')];
    expect(synthesizeDeepLinkThread('dev-1::s-missing', null, runners)).toBeNull();
    expect(
      synthesizeDeepLinkThread('dev-1::s-deleted', { id: 's-deleted', status: 'deleted', title: 'Gone' }, runners),
    ).toBeNull();

    const active = synthesizeDeepLinkThread(
      'dev-1::s-active',
      { id: 's-active', status: 'active', title: 'Active Task' },
      runners,
    );
    expect(active).toMatchObject({ id: 'dev-1::s-active', status: 'active', title: 'Active Task' });

    const archived = synthesizeDeepLinkThread(
      'dev-1::s-archived',
      { id: 's-archived', status: 'archived', title: 'Archived Task' },
      runners,
    );
    expect(archived).toMatchObject({
      id: 'dev-1::s-archived',
      status: 'archived',
      title: 'Archived Task',
    });
  });
});

describe('getThreadMessagesForCaller session authority', () => {
  it('marks sessionKnown true and purges stale cache on authoritative null, NOT_FOUND, and deleted', async () => {
    const stale: ThreadMessagesResponse = {
      threadId: 'dev-1::s-gone',
      executorId: 'dev-1',
      sessionId: 's-gone',
      session: { id: 's-gone', status: 'active', title: 'Stale' },
      messages: [],
      pendingInteractions: [],
      inTurn: false,
    };

    for (const mode of ['null', 'not-found', 'deleted'] as const) {
      const { runtime, threadMessagesMemCache, applyLocalThreadPatch, purgeDeletedThreadCache } =
        makeFakeHistoryRuntime(async (_dev, channel) => {
          if (channel === 'local-db:messages:list') return [];
          if (channel === 'local-db:sessions:get') {
            if (mode === 'null') return null;
            if (mode === 'not-found') throw new Error('[NOT_FOUND] Session 不存在');
            return { id: 's-gone', status: 'deleted' };
          }
          if (channel === 'maker:get-pending-interactions') return [];
          return false;
        }, stale);

      const res = await getThreadMessagesForCaller(runtime, 'dev-1::s-gone', 80, 'tab-1');
      expect(res.sessionKnown).toBe(true);
      expect(res.session).toEqual(mode === 'deleted' ? { id: 's-gone', status: 'deleted' } : null);
      expect(applyLocalThreadPatch).toHaveBeenCalledWith('dev-1::s-gone', { status: 'deleted' });
      expect(purgeDeletedThreadCache).toHaveBeenCalledWith('dev-1::s-gone', 'global:u1');
      expect(threadMessagesMemCache.has('dev-1::s-gone')).toBe(false);
    }
  });

  it('honors authoritative missing session and persists snapshot removal even when history fetch rejects', async () => {
    const stale: ThreadMessagesResponse = {
      threadId: 'dev-1::s-gone',
      executorId: 'dev-1',
      sessionId: 's-gone',
      session: { id: 's-gone', status: 'active', title: 'Stale' },
      messages: [],
      pendingInteractions: [],
      inTurn: false,
    };
    const {
      runtime,
      applyLocalThreadPatch,
      purgeDeletedThreadCache,
      putThreadsSnapshot,
      putRunnerMeta,
      emit,
    } =
      makeFakeHistoryRuntime(async (_dev, channel) => {
        if (channel === 'local-db:messages:list') {
          throw new Error('[NOT_FOUND] Session not found');
        }
        if (channel === 'local-db:sessions:get') return null;
        if (channel === 'maker:get-pending-interactions') return [];
        return false;
      }, stale);

    const res = await getThreadMessagesForCaller(runtime, 'dev-1::s-gone', 80, 'tab-1');
    expect(res.sessionKnown).toBe(true);
    expect(res.session).toBeNull();
    expect(res.messages).toEqual([]);
    expect(applyLocalThreadPatch).toHaveBeenCalledWith('dev-1::s-gone', { status: 'deleted' });
    expect(purgeDeletedThreadCache).toHaveBeenCalledWith('dev-1::s-gone', 'global:u1');
    expect(putThreadsSnapshot).toHaveBeenCalledTimes(2);
    expect(putRunnerMeta).toHaveBeenCalledWith('global:u1', 'dev-1', { buddies: [] });
    expect(emit).toHaveBeenCalledWith({
      type: 'threads-changed',
      data: { reason: 'missing', threadId: 'dev-1::s-gone' },
    });
  });

  it('strips deleted thread ids from cached Buddy entries in applyLocalThreadPatch', () => {
    const buddyCache = new Map([
      [
        'dev-1::bot-1',
        {
          id: 'dev-1::bot-1',
          botId: 'bot-1',
          executorId: 'dev-1',
          executorName: 'Studio Mac',
          executorOnline: true,
          name: 'Cindy',
          description: null,
          avatar: null,
          avatarColor: null,
          status: 'active',
          canonicalThreadId: 'dev-1::s-gone',
          canonicalSessionId: 's-gone',
          memberThreadIds: ['dev-1::s-gone', 'dev-1::s-keep'],
          sessionIds: ['s-gone', 's-keep'],
          running: false,
          needsYou: false,
          lastActivityAt: 1,
        },
      ],
    ]);
    const ctx = createThreadAggregatorContext({} as ThreadControllerPort, () => 1000);
    ctx.cache.set('dev-1::s-gone', makeThread('dev-1::s-gone'));
    for (const [id, entry] of buddyCache) {
      ctx.buddyCache.set(id, entry);
    }

    applyLocalThreadPatch(ctx, 'dev-1::s-gone', { status: 'deleted' });

    expect(ctx.cache.has('dev-1::s-gone')).toBe(false);
    expect(ctx.buddyCache.get('dev-1::bot-1')).toMatchObject({
      canonicalThreadId: null,
      canonicalSessionId: null,
      memberThreadIds: ['dev-1::s-keep'],
      sessionIds: ['s-keep'],
    });
  });

  it('rethrows history failure instead of purging when sessions:get reports host account changed', async () => {
    const { runtime, applyLocalThreadPatch, purgeDeletedThreadCache } = makeFakeHistoryRuntime(
      async (_dev, channel) => {
        if (channel === 'local-db:messages:list') {
          throw new Error('history failed');
        }
        if (channel === 'local-db:sessions:get') {
          throw new Error('[NOT_FOUND] Host account changed');
        }
        if (channel === 'maker:get-pending-interactions') return [];
        return false;
      },
    );

    await expect(getThreadMessagesForCaller(runtime, 'dev-1::s-live', 80, 'tab-1')).rejects.toThrow(
      'history failed',
    );
    expect(applyLocalThreadPatch).not.toHaveBeenCalled();
    expect(purgeDeletedThreadCache).not.toHaveBeenCalled();
  });

  it('marks sessionKnown false and preserves cached session on non-authoritative RPC failure', async () => {
    const stale: ThreadMessagesResponse = {
      threadId: 'dev-1::s-live',
      executorId: 'dev-1',
      sessionId: 's-live',
      session: { id: 's-live', status: 'active', title: 'Cached Title' },
      messages: [],
      pendingInteractions: [],
      inTurn: false,
    };
    const { runtime, applyLocalThreadPatch, purgeDeletedThreadCache } = makeFakeHistoryRuntime(
      async (_dev, channel) => {
        if (channel === 'local-db:messages:list') return [];
        if (channel === 'local-db:sessions:get') {
          throw new Error("[DEVICE_LINK_CHANNEL_NOT_ALLOWED] channel 'local-db:sessions:get' denied");
        }
        if (channel === 'maker:get-pending-interactions') return [];
        return false;
      },
      stale,
    );

    const res = await getThreadMessagesForCaller(runtime, 'dev-1::s-live', 80, 'tab-1');
    expect(res.sessionKnown).toBe(false);
    expect(res.session).toEqual({ id: 's-live', status: 'active', title: 'Cached Title' });
    expect(applyLocalThreadPatch).not.toHaveBeenCalled();
    expect(purgeDeletedThreadCache).not.toHaveBeenCalled();
  });
});

describe('useRouteThreadReconciliation deep-link hydration', () => {
  function mountReconciliation(initialProps: {
    path: string;
    onlineRunnerSignature?: string;
    lastThreadsSyncAt?: number | null;
    threads?: UnifiedThread[];
  }) {
    window.history.replaceState(null, '', initialProps.path);
    const { shared } = makeRoutingSharedState();
    const openThread = vi.fn().mockResolvedValue(undefined);
    const clearActiveThreadView = vi.fn();
    const setLoadingMessages = vi.fn();
    let activeThreadId: string | null = null;
    let unavailableId: string | null = null;
    let latestRouting!: ReturnType<typeof useAppRouting>;
    let latestRouteActions!: ReturnType<typeof useRouteThreadReconciliation>;

    const session = {
      clearActiveThreadView,
      getSessionModelPatchRev: () => 0,
      applySessionModelFieldsToThread: vi.fn(),
      subscribedThreadIdRef: { current: null },
      pendingSubscribeThreadIdRef: { current: null },
      openThread,
    } as unknown as ReturnType<typeof useActiveThreadSession>;
    const prefs = {
      isMobile: false,
      setMobileDrawerOpen: vi.fn(),
    } as unknown as ReturnType<typeof useAppPreferences>;

    function Harness({
      onlineRunnerSignature,
      lastThreadsSyncAt,
      threads,
    }: {
      onlineRunnerSignature: string;
      lastThreadsSyncAt: number | null;
      threads: UnifiedThread[];
    }) {
      const [deepLinkUnavailableId, setUnavailable] = useState<string | null>(null);
      const [deepLinkThread, setDeepLink] = useState<UnifiedThread | null>(null);
      unavailableId = deepLinkUnavailableId;
      shared.setDeepLinkUnavailableId = setUnavailable;
      shared.setDeepLinkThread = setDeepLink;
      shared.deepLinkThreadRef.current = deepLinkThread;
      const routing = useAppRouting({
        authScopeKey: 'global:u1',
        authScopeKeyRef: shared.authScopeKeyRef,
        deepLinkFailedKeyRef: shared.deepLinkFailedKeyRef,
        deepLinkCacheCheckedRef: shared.deepLinkCacheCheckedRef,
        setActiveThreadIdDirect: (id) => {
          activeThreadId = id;
        },
        setDeepLinkUnavailableId: setUnavailable,
        setStatusMode: shared.setStatusMode,
        setActiveBuddyId: shared.setActiveBuddyId,
      });
      const effectiveBackgroundRoute = resolveBackgroundWorkspaceRoute(
        routing.route,
        routing.backgroundRoute,
        'active',
      );
      const threadById = new Map<string, UnifiedThread>(threads.map((item) => [item.id, item]));
      if (deepLinkThread && !threadById.has(deepLinkThread.id)) {
        threadById.set(deepLinkThread.id, deepLinkThread);
      }
      const routeActions = useRouteThreadReconciliation({
        shared,
        routing,
        prefs,
        session,
        authenticated: true,
        effectiveBackgroundRoute,
        buddies: [],
        threads,
        runners: [makeRunner('dev-1', onlineRunnerSignature.includes('dev-1'))],
        onlineRunnerSignature,
        threadById,
        activeBuddyId: null,
        statusMode: 'active',
        lastThreadsSyncAt,
        getActiveThreadId: () => activeThreadId,
        setActiveThreadIdDirect: (id) => {
          activeThreadId = id;
        },
        setLoadingMessages,
      });
      latestRouting = routing;
      latestRouteActions = routeActions;
      return null;
    }

    const render = (next?: Partial<typeof initialProps>) => {
      act(() => {
        root!.render(
          <Harness
            onlineRunnerSignature={next?.onlineRunnerSignature ?? initialProps.onlineRunnerSignature ?? 'dev-1'}
            lastThreadsSyncAt={next?.lastThreadsSyncAt === undefined ? (initialProps.lastThreadsSyncAt ?? 100) : next.lastThreadsSyncAt}
            threads={next?.threads ?? initialProps.threads ?? []}
          />,
        );
      });
    };

    render();
    return {
      render,
      openThread,
      clearActiveThreadView,
      setLoadingMessages,
      setActiveThreadId: (id: string | null) => {
        activeThreadId = id;
      },
      getUnavailableId: () => unavailableId,
      getRouting: () => latestRouting,
      getRouteActions: () => latestRouteActions,
      shared,
    };
  }

  it.each([
    ['null session', null],
    ['deleted session', { id: 's-gone', status: 'deleted', title: 'Deleted' }],
  ])('marks deep link unavailable for authoritative %s without synthesizing a thread', async (_label, sessionPayload) => {
    apiMocks.getThreadMessages.mockResolvedValue({
      threadId: 'dev-1::s-gone',
      executorId: 'dev-1',
      sessionId: 's-gone',
      session: sessionPayload,
      sessionKnown: true,
      messages: [],
      pendingInteractions: [],
      inTurn: false,
    });

    apiMocks.getLastScopePrefs.mockReturnValue({
      lastViewedRoute: { kind: 'threads', statusMode: 'active', threadId: 'dev-1::s-gone' },
    });
    const harness = mountReconciliation({ path: '/threads/dev-1/s-gone' });
    await flushMicrotasks();

    expect(harness.openThread).not.toHaveBeenCalled();
    expect(harness.getUnavailableId()).toBe('dev-1::s-gone');
    expect(apiMocks.saveScopePrefs).toHaveBeenCalledWith({ lastViewedRoute: null });
    expect(harness.setLoadingMessages).toHaveBeenLastCalledWith(false);
  });

  it('marks deep link unavailable without throwing on RPC failure and retries after runner reconnect', async () => {
    apiMocks.getThreadMessages
      .mockRejectedValueOnce(Object.assign(new Error('offline'), { code: 'NOT_CONNECTED' }))
      .mockResolvedValueOnce({
        threadId: 'dev-1::s-retry',
        executorId: 'dev-1',
        sessionId: 's-retry',
        session: { id: 's-retry', status: 'active', title: 'Recovered' },
        sessionKnown: true,
        messages: [],
        pendingInteractions: [],
        inTurn: false,
      });

    const harness = mountReconciliation({
      path: '/threads/dev-1/s-retry',
      onlineRunnerSignature: '',
    });
    await flushMicrotasks();
    expect(harness.getUnavailableId()).toBe('dev-1::s-retry');
    expect(harness.openThread).not.toHaveBeenCalled();

    harness.render({ onlineRunnerSignature: 'dev-1' });
    await flushMicrotasks();
    expect(harness.openThread).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'dev-1::s-retry', title: 'Recovered', status: 'active' }),
      'threads',
      expect.objectContaining({ syncUrl: false }),
    );
    expect(harness.shared.deepLinkThreadRef.current).toBe(harness.openThread.mock.calls[0]![0]);
  });

  it('opens a legacy host deep link when session lookup is unconfirmed and messages are returned', async () => {
    apiMocks.getThreadMessages.mockResolvedValue({
      threadId: 'dev-1::s-legacy',
      executorId: 'dev-1',
      sessionId: 's-legacy',
      session: null,
      sessionKnown: false,
      messages: [{ id: 'm-1', role: 'assistant', content: 'Hello', createdAt: 1000 }],
      pendingInteractions: [],
      inTurn: false,
    });

    const harness = mountReconciliation({ path: '/threads/dev-1/s-legacy' });
    await flushMicrotasks();

    expect(harness.getUnavailableId()).toBeNull();
    expect(harness.openThread).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'dev-1::s-legacy', status: 'active' }),
      'threads',
      expect.objectContaining({ syncUrl: false }),
    );
  });

  it('preserves cached message-backed deep links when sessionKnown is false offline', async () => {
    apiMocks.getCachedThreadMessages.mockResolvedValueOnce({
      threadId: 'dev-1::s-cached-legacy',
      executorId: 'dev-1',
      sessionId: 's-cached-legacy',
      session: null,
      sessionKnown: false,
      messages: [{ id: 'm-1', role: 'assistant', content: 'Offline cached', createdAt: 1000 }],
      pendingInteractions: [],
      inTurn: false,
    });

    const harness = mountReconciliation({
      path: '/threads/dev-1/s-cached-legacy',
      lastThreadsSyncAt: null,
    });
    await flushMicrotasks();

    expect(harness.getUnavailableId()).toBeNull();
    expect(harness.openThread).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'dev-1::s-cached-legacy', status: 'active' }),
      'threads',
      expect.objectContaining({ syncUrl: false }),
    );
  });

  it('treats omitted sessionKnown from an older leader tab as retryable rather than permanently missing', async () => {
    apiMocks.getThreadMessages
      .mockResolvedValueOnce({
        threadId: 'dev-1::s-old-leader',
        executorId: 'dev-1',
        sessionId: 's-old-leader',
        session: null,
        messages: [],
        pendingInteractions: [],
        inTurn: false,
      })
      .mockResolvedValueOnce({
        threadId: 'dev-1::s-old-leader',
        executorId: 'dev-1',
        sessionId: 's-old-leader',
        session: { id: 's-old-leader', status: 'active', title: 'Now Known' },
        sessionKnown: true,
        messages: [],
        pendingInteractions: [],
        inTurn: false,
      });

    const harness = mountReconciliation({
      path: '/threads/dev-1/s-old-leader',
      onlineRunnerSignature: '',
    });
    await flushMicrotasks();
    expect(harness.getUnavailableId()).toBe('dev-1::s-old-leader');

    harness.render({ onlineRunnerSignature: 'dev-1' });
    await flushMicrotasks();
    expect(harness.openThread).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'dev-1::s-old-leader', title: 'Now Known' }),
      'threads',
      expect.objectContaining({ syncUrl: false }),
    );
  });

  it('clears stale overlay background route in leaveActiveThread without dismissing overlay or stepping history back', async () => {
    const thread = makeThread('dev-1::s-1');
    const harness = mountReconciliation({
      path: '/threads/dev-1/s-1',
      threads: [thread],
    });
    harness.setActiveThreadId('dev-1::s-1');
    act(() => {
      harness.getRouting().navigate({ kind: 'settings', section: 'general' });
    });
    expect(harness.getRouting().route).toEqual({ kind: 'settings', section: 'general' });
    expect(readOverlayHistoryMeta(window.history.state)).toEqual({
      openedInApp: true,
      backgroundUrl: '/threads/dev-1/s-1',
    });

    const backSpy = vi.spyOn(window.history, 'back').mockImplementation(() => undefined);
    const replaceSpy = vi.spyOn(window.history, 'replaceState');
    apiMocks.getThreadMessages.mockClear();
    apiMocks.getCachedThreadMessages.mockClear();

    act(() => {
      harness.getRouteActions().leaveActiveThread('dev-1::s-1', null);
    });
    harness.render({ threads: [] });
    await flushMicrotasks();

    expect(harness.getRouting().route).toEqual({ kind: 'settings', section: 'general' });
    expect(harness.getRouting().backgroundRoute).toEqual({ kind: 'threads', statusMode: 'active' });
    expect(readOverlayHistoryMeta(window.history.state)).toEqual({
      openedInApp: false,
      backgroundUrl: '/threads',
    });
    expect(replaceSpy).toHaveBeenCalled();
    expect(apiMocks.getCachedThreadMessages).not.toHaveBeenCalled();
    expect(apiMocks.getThreadMessages).not.toHaveBeenCalled();

    act(() => {
      harness.getRouting().closeOverlayPanel();
    });
    expect(backSpy).not.toHaveBeenCalled();
    expect(harness.getRouting().route).toEqual({ kind: 'threads', statusMode: 'active' });
    expect(window.location.pathname).toBe('/threads');
  });

  it('does not clobber overlay background route when it already targets another thread', () => {
    const other = makeThread('dev-1::s-other');
    const harness = mountReconciliation({
      path: '/threads/dev-1/s-other',
      threads: [other],
    });
    harness.setActiveThreadId('dev-1::s-removed');
    act(() => {
      harness.getRouting().navigate({ kind: 'settings', section: 'general' });
    });

    act(() => {
      harness.getRouteActions().leaveActiveThread('dev-1::s-removed', null);
    });

    expect(harness.getRouting().backgroundRoute).toEqual({
      kind: 'threads',
      statusMode: 'active',
      threadId: 'dev-1::s-other',
    });
    expect(readOverlayHistoryMeta(window.history.state)).toEqual({
      openedInApp: true,
      backgroundUrl: '/threads/dev-1/s-other',
    });
  });

  it('replaces history entry on live deleted session push instead of pushing', () => {
    let listener: ((event: NaraRuntimeEvent) => void) | null = null;
    apiMocks.subscribeEvents.mockImplementation((cb: (event: NaraRuntimeEvent) => void) => {
      listener = cb;
      return () => {
        listener = null;
      };
    });
    const thread = makeThread('dev-1::s-live');
    window.history.pushState(null, '', '/threads/dev-1/s-other');
    window.history.pushState(null, '', '/threads/dev-1/s-live');
    const { shared } = makeRoutingSharedState();
    shared.threadsRef.current = [makeThread('dev-1::s-other'), thread];
    let activeThreadId: string | null = 'dev-1::s-live';

    function Harness() {
      const routing = useAppRouting({
        authScopeKey: 'global:u1',
        authScopeKeyRef: shared.authScopeKeyRef,
        deepLinkFailedKeyRef: shared.deepLinkFailedKeyRef,
        deepLinkCacheCheckedRef: shared.deepLinkCacheCheckedRef,
        setActiveThreadIdDirect: (id) => {
          activeThreadId = id;
        },
        setDeepLinkUnavailableId: shared.setDeepLinkUnavailableId,
        setStatusMode: shared.setStatusMode,
        setActiveBuddyId: shared.setActiveBuddyId,
      });
      const session = {
        clearActiveThreadView: () => {
          activeThreadId = null;
        },
        getSessionModelPatchRev: () => 0,
        applySessionModelFieldsToThread: vi.fn(),
        modelSwitchIntentsByThreadRef: { current: new Map() },
        subscribedThreadIdRef: { current: null },
        pendingSubscribeThreadIdRef: { current: null },
        openThread: vi.fn(),
      } as unknown as ReturnType<typeof useActiveThreadSession>;
      const routeActions = useRouteThreadReconciliation({
        shared,
        routing,
        prefs: { isMobile: false, setMobileDrawerOpen: vi.fn() } as unknown as ReturnType<
          typeof useAppPreferences
        >,
        session,
        authenticated: true,
        effectiveBackgroundRoute: resolveBackgroundWorkspaceRoute(
          routing.route,
          routing.backgroundRoute,
          'active',
        ),
        buddies: [],
        threads: shared.threadsRef.current,
        runners: [makeRunner()],
        onlineRunnerSignature: 'dev-1',
        threadById: new Map(shared.threadsRef.current.map((t) => [t.id, t])),
        activeBuddyId: null,
        statusMode: 'active',
        lastThreadsSyncAt: 100,
        getActiveThreadId: () => activeThreadId,
        setActiveThreadIdDirect: (id) => {
          activeThreadId = id;
        },
        setLoadingMessages: vi.fn(),
      });
      const leaveDeletedThreadRef = useRef(
        (targetId: string, buddyFallback?: UnifiedThread | null) => {
          routeActions.leaveActiveThread(targetId, buddyFallback, { replace: true });
        },
      );
      leaveDeletedThreadRef.current = (targetId, buddyFallback) => {
        routeActions.leaveActiveThread(targetId, buddyFallback, { replace: true });
      };
      useRuntimeEvents({
        shared,
        store: {
          getTargetThreadId: () => activeThreadId,
          applyRemotePush: vi.fn(),
        } as unknown as ThreadSessionStore,
        liveInteractionIds: { clear: vi.fn() } as never,
        unsentRetryTracker: {} as never,
        tRef: { current: (key) => key },
        threadTabsRef: routing.threadTabsRef,
        setThreadTabsByThread: routing.setThreadTabsByThread,
        session: session as never,
        sync: { scheduleThreadsSync: vi.fn() } as never,
        notifications: {
          setThreadActiveAttention: vi.fn(),
        } as never,
        pending: {} as never,
        leaveDeletedThreadRef,
      });
      return null;
    }

    act(() => {
      root!.render(<Harness />);
    });

    const pushSpy = vi.spyOn(window.history, 'pushState');
    const replaceSpy = vi.spyOn(window.history, 'replaceState');

    act(() => {
      listener?.({
        type: 'remote-push',
        data: {
          deviceId: 'dev-1',
          channel: 'local-db:sessions:patched',
          payload: { sessionId: 's-live', patch: { status: 'deleted' } },
        },
      });
    });

    expect(pushSpy).not.toHaveBeenCalled();
    expect(replaceSpy).toHaveBeenCalledWith(null, '', '/threads');
    expect(window.location.pathname).toBe('/threads');
    expect(activeThreadId).toBeNull();
  });

  it('defers live deleted push exit while a local delete request for the same thread is in flight', async () => {
    let listener: ((event: NaraRuntimeEvent) => void) | null = null;
    apiMocks.subscribeEvents.mockImplementation((cb: (event: NaraRuntimeEvent) => void) => {
      listener = cb;
      return () => {
        listener = null;
      };
    });
    const pendingDelete = createDeferred<void>();
    apiMocks.getInFlightLocalThreadDelete.mockReturnValue(pendingDelete.promise);
    const { shared } = makeRoutingSharedState();
    const leaveDeletedThread = vi.fn();

    function Harness() {
      const leaveDeletedThreadRef = useRef(leaveDeletedThread);
      useRuntimeEvents({
        shared,
        store: {
          getTargetThreadId: () => 'dev-1::s-mid',
          applyRemotePush: vi.fn(),
        } as unknown as ThreadSessionStore,
        liveInteractionIds: { clear: vi.fn() } as never,
        unsentRetryTracker: {} as never,
        tRef: { current: (key) => key },
        threadTabsRef: { current: {} },
        setThreadTabsByThread: vi.fn(),
        session: {
          applySessionModelFieldsToThread: vi.fn(),
          modelSwitchIntentsByThreadRef: { current: new Map() },
        } as never,
        sync: { scheduleThreadsSync: vi.fn() } as never,
        notifications: {
          setThreadActiveAttention: vi.fn(),
        } as never,
        pending: {} as never,
        leaveDeletedThreadRef,
      });
      return null;
    }

    act(() => {
      root!.render(<Harness />);
    });

    act(() => {
      listener?.({
        type: 'remote-push',
        data: {
          deviceId: 'dev-1',
          channel: 'local-db:sessions:patched',
          payload: { sessionId: 's-mid', patch: { status: 'deleted' } },
        },
      });
    });
    expect(leaveDeletedThread).not.toHaveBeenCalled();

    pendingDelete.resolve();
    await flushMicrotasks();
    expect(leaveDeletedThread).toHaveBeenCalledWith('dev-1::s-mid', null);
  });

  it('exits an open thread when another tab broadcasts threads-changed with reason delete', () => {
    let listener: ((event: NaraRuntimeEvent) => void) | null = null;
    apiMocks.subscribeEvents.mockImplementation((cb: (event: NaraRuntimeEvent) => void) => {
      listener = cb;
      return () => {
        listener = null;
      };
    });
    const { shared } = makeRoutingSharedState();
    shared.authRef = { current: { authenticated: true } } as AppSharedState['authRef'];
    shared.controllerStatusRef = { current: 'online' };
    const leaveDeletedThread = vi.fn();

    function Harness() {
      const leaveDeletedThreadRef = useRef(leaveDeletedThread);
      useRuntimeEvents({
        shared,
        store: {
          getTargetThreadId: () => 'dev-1::s-other-tab',
          applyRemotePush: vi.fn(),
        } as unknown as ThreadSessionStore,
        liveInteractionIds: { clear: vi.fn() } as never,
        unsentRetryTracker: {} as never,
        tRef: { current: (key) => key },
        threadTabsRef: { current: {} },
        setThreadTabsByThread: vi.fn(),
        session: {
          applySessionModelFieldsToThread: vi.fn(),
          modelSwitchIntentsByThreadRef: { current: new Map() },
        } as never,
        sync: { scheduleThreadsSync: vi.fn() } as never,
        notifications: {
          setThreadActiveAttention: vi.fn(),
        } as never,
        pending: {} as never,
        leaveDeletedThreadRef,
      });
      return null;
    }

    act(() => {
      root!.render(<Harness />);
    });
    act(() => {
      listener?.({
        type: 'threads-changed',
        data: { reason: 'delete', threadId: 'dev-1::s-other-tab' },
      });
      listener?.({
        type: 'threads-changed',
        data: { reason: 'missing', threadId: 'dev-1::s-other-tab' },
      });
    });
    expect(leaveDeletedThread).toHaveBeenCalledTimes(2);
    expect(leaveDeletedThread).toHaveBeenCalledWith('dev-1::s-other-tab', null);
  });

  it('keeps initial unlisted deep link on route to show unavailable state when getThreadMessages emits threads-changed missing synchronously', async () => {
    let listener: ((event: NaraRuntimeEvent) => void) | null = null;
    apiMocks.subscribeEvents.mockImplementation((cb: (event: NaraRuntimeEvent) => void) => {
      listener = cb;
      return () => {
        listener = null;
      };
    });
    apiMocks.getLastScopePrefs.mockReturnValue({
      lastViewedRoute: { kind: 'threads', statusMode: 'active', threadId: 'dev-1::s-gone' },
    });
    apiMocks.getThreadMessages.mockImplementationOnce(async () => {
      listener?.({
        type: 'threads-changed',
        data: { reason: 'missing', threadId: 'dev-1::s-gone' },
      });
      return {
        threadId: 'dev-1::s-gone',
        executorId: 'dev-1',
        sessionId: 's-gone',
        session: null,
        sessionKnown: true,
        messages: [],
        pendingInteractions: [],
        inTurn: false,
      };
    });
    window.history.replaceState(null, '', '/threads/dev-1/s-gone');
    const { shared } = makeRoutingSharedState();
    shared.authRef = { current: { authenticated: true } } as AppSharedState['authRef'];
    shared.controllerStatusRef = { current: 'online' };
    const setLoadingMessages = vi.fn();
    let activeThreadId: string | null = null;
    let unavailableId: string | null = null;

    function Harness() {
      const [deepLinkUnavailableId, setUnavailable] = useState<string | null>(null);
      const [deepLinkThread, setDeepLink] = useState<UnifiedThread | null>(null);
      unavailableId = deepLinkUnavailableId;
      shared.setDeepLinkUnavailableId = setUnavailable;
      shared.setDeepLinkThread = setDeepLink;
      shared.deepLinkThreadRef.current = deepLinkThread;
      const routing = useAppRouting({
        authScopeKey: 'global:u1',
        authScopeKeyRef: shared.authScopeKeyRef,
        deepLinkFailedKeyRef: shared.deepLinkFailedKeyRef,
        deepLinkCacheCheckedRef: shared.deepLinkCacheCheckedRef,
        setActiveThreadIdDirect: (id) => {
          activeThreadId = id;
        },
        setDeepLinkUnavailableId: setUnavailable,
        setStatusMode: shared.setStatusMode,
        setActiveBuddyId: shared.setActiveBuddyId,
      });
      const session = {
        clearActiveThreadView: () => {
          activeThreadId = null;
        },
        getSessionModelPatchRev: () => 0,
        applySessionModelFieldsToThread: vi.fn(),
        modelSwitchIntentsByThreadRef: { current: new Map() },
        subscribedThreadIdRef: { current: null },
        pendingSubscribeThreadIdRef: { current: null },
        openThread: vi.fn(),
      } as unknown as ReturnType<typeof useActiveThreadSession>;
      const routeActions = useRouteThreadReconciliation({
        shared,
        routing,
        prefs: { isMobile: false, setMobileDrawerOpen: vi.fn() } as unknown as ReturnType<
          typeof useAppPreferences
        >,
        session,
        authenticated: true,
        effectiveBackgroundRoute: resolveBackgroundWorkspaceRoute(
          routing.route,
          routing.backgroundRoute,
          'active',
        ),
        buddies: [],
        threads: [],
        runners: [makeRunner('dev-1')],
        onlineRunnerSignature: 'dev-1',
        threadById: new Map(),
        activeBuddyId: null,
        statusMode: 'active',
        lastThreadsSyncAt: 100,
        getActiveThreadId: () => activeThreadId,
        setActiveThreadIdDirect: (id) => {
          activeThreadId = id;
        },
        setLoadingMessages,
      });
      const leaveDeletedThreadRef = useRef(
        (targetId: string, buddyFallback?: UnifiedThread | null) => {
          routeActions.leaveActiveThread(targetId, buddyFallback, { replace: true });
        },
      );
      leaveDeletedThreadRef.current = (targetId, buddyFallback) => {
        routeActions.leaveActiveThread(targetId, buddyFallback, { replace: true });
      };
      useRuntimeEvents({
        shared,
        store: {
          getTargetThreadId: () => activeThreadId,
          applyRemotePush: vi.fn(),
        } as unknown as ThreadSessionStore,
        liveInteractionIds: { clear: vi.fn() } as never,
        unsentRetryTracker: {} as never,
        tRef: { current: (key) => key },
        threadTabsRef: routing.threadTabsRef,
        setThreadTabsByThread: routing.setThreadTabsByThread,
        session: session as never,
        sync: { scheduleThreadsSync: vi.fn() } as never,
        notifications: {
          setThreadActiveAttention: vi.fn(),
        } as never,
        pending: {} as never,
        leaveDeletedThreadRef,
      });
      return null;
    }

    act(() => {
      root!.render(<Harness />);
    });
    await flushMicrotasks();

    expect(window.location.pathname).toBe('/threads/dev-1/s-gone');
    expect(unavailableId).toBe('dev-1::s-gone');
    expect(setLoadingMessages).toHaveBeenLastCalledWith(false);
    expect(apiMocks.saveScopePrefs).toHaveBeenCalledWith({ lastViewedRoute: null });
  });

  it('persists replacement buddy lastViewedRoute when leaving a buddy thread behind an overlay', () => {
    const fallback = makeThread('dev-1::s-buddy-next');
    const harness = mountReconciliation({
      path: '/buddy/dev-1%3Abot-1/dev-1/s-buddy-old',
    });
    harness.setActiveThreadId('dev-1::s-buddy-old');
    act(() => {
      harness.getRouting().navigate({
        kind: 'buddy',
        buddyId: 'dev-1::bot-1',
        threadId: 'dev-1::s-buddy-old',
      });
    });
    act(() => {
      harness.getRouting().navigate({ kind: 'settings', section: 'general' });
    });
    apiMocks.saveScopePrefs.mockClear();

    act(() => {
      harness.getRouteActions().leaveActiveThread('dev-1::s-buddy-old', fallback);
    });

    expect(harness.getRouting().route).toEqual({ kind: 'settings', section: 'general' });
    expect(harness.getRouting().backgroundRoute).toEqual({
      kind: 'buddy',
      buddyId: 'dev-1::bot-1',
      threadId: 'dev-1::s-buddy-next',
    });
    expect(apiMocks.saveScopePrefs).toHaveBeenCalledWith({
      lastViewedRoute: {
        kind: 'buddy',
        buddyId: 'dev-1::bot-1',
        threadId: 'dev-1::s-buddy-next',
      },
    });
  });
});

describe('useThreadActions handleNavigateInternalLink', () => {
  function mountActions(
    initialThreads: UnifiedThread[] = [],
    extraThreadById: UnifiedThread[] = [],
  ) {
    window.history.replaceState(null, '', '/threads/dev-1/current');
    const { shared } = makeRoutingSharedState();
    const navigate = vi.fn((next: NaraRoute) => {
      routeRef.current = next;
    });
    const routeRef = {
      current: { kind: 'threads', statusMode: 'active', threadId: 'dev-1::current' } as NaraRoute,
    };
    const backgroundRouteRef = {
      current: {
        kind: 'threads',
        statusMode: 'active',
        threadId: 'dev-1::current',
      } as WorkspaceRoute,
    };
    let latestActions!: ReturnType<typeof useThreadActions>;
    let triggerSetRoute!: (next: NaraRoute) => void;

    function Harness({ threads }: { threads: UnifiedThread[] }) {
      const [route, setRoute] = useState<NaraRoute>(routeRef.current);
      routeRef.current = route;
      triggerSetRoute = (next: NaraRoute) => {
        routeRef.current = next;
        setRoute(next);
      };
      latestActions = useThreadActions({
        shared,
        store: { getTargetThreadId: () => 'dev-1::current' } as unknown as ThreadSessionStore,
        prefs: { isMobile: false, setMobileDrawerOpen: vi.fn() } as unknown as ReturnType<
          typeof useAppPreferences
        >,
        routing: {
          route,
          routeRef,
          backgroundRouteRef,
          threadTabsRef: { current: {} },
          fragmentScrollCleanupRef: { current: null },
          updateThreadTabs: vi.fn(),
          navigate,
        } as unknown as ReturnType<typeof useAppRouting>,
        routeActions: { leaveActiveThread: vi.fn() } as unknown as ReturnType<
          typeof useRouteThreadReconciliation
        >,
        session: {
          openThread: vi.fn(),
          handleLoadOlderMessages: vi.fn(),
        } as unknown as ReturnType<typeof useActiveThreadSession>,
        sync: {
          scheduleThreadsSync: vi.fn(),
          scheduleSchedulesSync: vi.fn(),
        } as unknown as ReturnType<typeof useThreadsAndSchedulesSync>,
        pendingState: {
          pendingCreationsRef: { current: {} },
          setNewThreadOpen: vi.fn(),
          setNewThreadExecutorId: vi.fn(),
          setNewThreadWorkingDir: vi.fn(),
        } as unknown as ReturnType<typeof usePendingCreationsState>,
        pendingActions: { handleThreadCreated: vi.fn() } as unknown as ReturnType<
          typeof usePendingThreadCreations
        >,
        orca: {
          activeLeadWorkerThreads: [],
          sidebarThreads: threads,
          orcaTeam: { workers: [] },
        } as unknown as ReturnType<typeof useOrcaCollab>,
        authScopeKey: 'global:u1',
        threadDraftScope: 'global:u1',
        threads,
        deepLinkThread: null,
        activeBuddy: null,
        activeThread: null,
        threadById: new Map([...initialThreads, ...extraThreadById].map((t) => [t.id, t])),
        runners: [makeRunner()],
        scheduleIndex: new Map(),
        setActiveAnnouncementSlug: vi.fn(),
        t: (key) => key,
        tp: (_count, one) => one,
      });
      return null;
    }

    act(() => {
      root!.render(<Harness threads={initialThreads} />);
    });

    return {
      navigate,
      setRoute: (next: NaraRoute) => {
        act(() => {
          triggerSetRoute(next);
        });
      },
      getActions: () => latestActions,
    };
  }

  it('blocks deleted and missing internal thread links with an error toast without navigating', async () => {
    for (const lookup of [
      { status: 'deleted', session: { id: 's-gone', status: 'deleted' } },
      { status: 'missing' },
    ] as ThreadSessionLookupResult[]) {
      apiMocks.getThreadSession.mockResolvedValueOnce(lookup);
      const harness = mountActions();
      act(() => {
        harness.getActions().handleNavigateInternalLink({
          route: { kind: 'threads', statusMode: 'active', threadId: 'dev-1::s-gone' },
          hash: '',
        });
      });
      await flushMicrotasks();

      expect(harness.navigate).not.toHaveBeenCalled();
      expect(harness.getActions().toastNotice).toMatchObject({
        message: 'route.threadUnavailableTitle',
        kind: 'error',
      });
    }
  });

  it('navigates immediately when the target thread is already live in threadById', () => {
    const loaded = makeThread('dev-1::s-loaded');
    const harness = mountActions([loaded]);
    const targetRoute: NaraRoute = {
      kind: 'threads',
      statusMode: 'active',
      threadId: 'dev-1::s-loaded',
    };
    act(() => {
      harness.getActions().handleNavigateInternalLink({ route: targetRoute, hash: '' });
    });

    expect(apiMocks.getThreadSession).not.toHaveBeenCalled();
    expect(harness.navigate).toHaveBeenCalledWith(targetRoute, false, {
      hash: '',
      exactLine: true,
    });
  });

  it('verifies links present only as stubs in threadById instead of listed threads', async () => {
    const stubOnly = makeThread('dev-1::s-buddy-stub');
    apiMocks.getThreadSession.mockResolvedValueOnce({ status: 'missing' });
    const harness = mountActions([], [stubOnly]);
    act(() => {
      harness.getActions().handleNavigateInternalLink({
        route: { kind: 'buddy', buddyId: 'dev-1::bot-1', threadId: 'dev-1::s-buddy-stub' },
        hash: '',
      });
    });
    await flushMicrotasks();

    expect(apiMocks.getThreadSession).toHaveBeenCalledWith('dev-1::s-buddy-stub');
    expect(harness.navigate).not.toHaveBeenCalled();
    expect(harness.getActions().toastNotice).toMatchObject({
      message: 'route.threadUnavailableTitle',
      kind: 'error',
    });
  });

  it('still navigates without error toast when session lookup is unknown due to RPC failure', async () => {
    apiMocks.getThreadSession.mockResolvedValueOnce({ status: 'unknown' });
    const harness = mountActions();
    const targetRoute: NaraRoute = {
      kind: 'threads',
      statusMode: 'active',
      threadId: 'dev-1::s-offline',
    };
    act(() => {
      harness.getActions().handleNavigateInternalLink({ route: targetRoute, hash: '' });
    });
    await flushMicrotasks();

    expect(harness.getActions().toastNotice).toBeNull();
    expect(harness.navigate).toHaveBeenCalledWith(targetRoute, false, {
      hash: '',
      exactLine: true,
    });
  });

  it('drops superseded link verification after a newer click or route round-trip', async () => {
    const first = createDeferred<ThreadSessionLookupResult>();
    const second = createDeferred<ThreadSessionLookupResult>();
    apiMocks.getThreadSession
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise);
    const harness = mountActions();
    const firstRoute: NaraRoute = {
      kind: 'threads',
      statusMode: 'active',
      threadId: 'dev-1::s-first',
    };
    const secondRoute: NaraRoute = {
      kind: 'threads',
      statusMode: 'active',
      threadId: 'dev-1::s-second',
    };

    act(() => {
      harness.getActions().handleNavigateInternalLink({ route: firstRoute, hash: '' });
    });
    expect(harness.getActions().verifyingInternalLink).toBe(true);
    act(() => {
      harness.getActions().handleNavigateInternalLink({ route: secondRoute, hash: '' });
    });
    first.resolve({ status: 'missing' });
    await flushMicrotasks();
    expect(harness.getActions().verifyingInternalLink).toBe(true);
    expect(harness.getActions().toastNotice).toBeNull();
    expect(harness.navigate).not.toHaveBeenCalled();

    harness.setRoute({ kind: 'threads', statusMode: 'active', threadId: 'dev-1::elsewhere' });
    expect(harness.getActions().verifyingInternalLink).toBe(false);
    harness.setRoute({ kind: 'threads', statusMode: 'active', threadId: 'dev-1::current' });
    second.resolve({ status: 'found', session: { id: 's-second', status: 'active' } });
    await flushMicrotasks();
    expect(harness.navigate).not.toHaveBeenCalled();
  });
});

describe('buddy navigation', () => {
  it.each([
    { openChat: true, mainLoaded: true },
    { openChat: true, mainLoaded: false },
    { openChat: false, mainLoaded: true },
  ])(
    'opens the main thread with the requested tab (openChat=$openChat, mainLoaded=$mainLoaded)',
    async ({ openChat, mainLoaded }) => {
      const { shared } = makeRoutingSharedState();
      const main = { ...makeThread('dev-1::main'), isBuddyThread: true, companionId: 'bot-1' };
      const other = { ...main, id: 'dev-1::other', sessionId: 'other' };
      shared.threadsRef.current = mainLoaded ? [other, main] : [other];
      shared.controllerStatusRef = { current: 'offline' };
      const store = new ThreadSessionStore();
      store.setThreadId('dev-1::task');
      const route: NaraRoute = { kind: 'buddy', buddyId: 'dev-1::bot-1', threadId: 'dev-1::task' };
      const tabs = {
        [main.id]: {
          activeTabId: 'files',
          tabs: [{ id: 'files', kind: 'files' as const }],
          updatedAt: 1,
        },
      };
      const navigate = vi.fn();
      let session!: ReturnType<typeof useActiveThreadSession>;
      function Harness() {
        session = useActiveThreadSession({
          shared,
          store,
          route,
          navigate,
          threads: shared.threadsRef.current,
          deepLinkThread: null,
          routeRef: { current: route },
          threadTabsByThread: tabs,
          threadTabsRef: { current: tabs },
          getViewedThreadId: () => store.getTargetThreadId(),
          setThreadActiveAttention: vi.fn(),
          tRef: { current: (key: string) => key },
          readReceiptGateRef: { current: new ReadReceiptGate() },
          pendingCreationsRef: { current: {} },
          updatePendingCreations: vi.fn(),
        });
        return null;
      }
      act(() => root!.render(<Harness />));
      await act(async () => {
        session.selectBuddy(
          {
            id: route.buddyId,
            botId: 'bot-1',
            executorId: 'dev-1',
            executorName: 'Studio Mac',
            executorOnline: true,
            name: 'Cindy',
            description: null,
            avatar: null,
            avatarColor: null,
            status: 'active',
            canonicalThreadId: main.id,
            canonicalSessionId: 'main',
            sessionIds: ['main', 'other'],
            running: false,
            needsYou: false,
            lastActivityAt: 1,
          },
          { openChat },
        );
      });
      expect(store.getTargetThreadId()).toBe(main.id);
      expect(formatNaraUrl(navigate.mock.calls[0]![0])).toBe(
        '/buddies/dev-1/bot-1/threads/dev-1/main' + (openChat ? '' : '?tab=files'),
      );
    },
  );
});

describe('useActiveThreadSession stale cache invalidation', () => {
  it('clears the active thread and marks deepLinkUnavailableId on authoritative missing session response', async () => {
    const staleThread = makeThread('dev-1::s-stale');
    const { shared, setDeepLinkThread, setDeepLinkUnavailableId, setThreads } =
      makeRoutingSharedState();
    shared.threadsRef.current = [staleThread];
    shared.deepLinkThreadRef.current = staleThread;
    shared.authRef = { current: { authenticated: true } } as AppSharedState['authRef'];
    shared.controllerStatusRef = { current: 'online' };
    shared.appendLog = vi.fn();
    shared.setSyncDiag = vi.fn();
    const store = new ThreadSessionStore();
    store.setThreadId('dev-1::s-stale');
    const readReceiptGate = { resetRetries: vi.fn(), markViewed: vi.fn() } as unknown as ReadReceiptGate;
    apiMocks.getThreadInputProjection.mockResolvedValue(null);
    apiMocks.getThreadMessages.mockResolvedValueOnce({
      threadId: 'dev-1::s-stale',
      executorId: 'dev-1',
      sessionId: 's-stale',
      session: null,
      sessionKnown: true,
      messages: [],
      pendingInteractions: [],
      inTurn: false,
    });

    const setThreadActiveAttention = vi.fn();
    const tRef = { current: (key: string) => `i18n:${key}` };
    const syncRuns: Array<{ error?: string }> = [];
    shared.setSyncDiag = vi.fn((updater) => {
      if (typeof updater === 'function') {
        const next = updater({ runs: [], events: [] } as never) as { runs: Array<{ error?: string }> };
        syncRuns.push(...next.runs);
      }
    });
    let latestSession!: ReturnType<typeof useActiveThreadSession>;
    function Harness() {
      latestSession = useActiveThreadSession({
        store,
        shared,
        threads: [staleThread],
        deepLinkThread: staleThread,
        route: { kind: 'threads', statusMode: 'active', threadId: 'dev-1::s-stale' },
        routeRef: { current: { kind: 'threads', statusMode: 'active', threadId: 'dev-1::s-stale' } },
        threadTabsByThread: {},
        threadTabsRef: { current: {} },
        navigate: vi.fn(),
        getViewedThreadId: () => store.getTargetThreadId(),
        setThreadActiveAttention,
        tRef,
        readReceiptGateRef: { current: readReceiptGate },
        pendingCreationsRef: { current: {} },
        updatePendingCreations: vi.fn(),
      });
      return null;
    }

    act(() => {
      root!.render(<Harness />);
    });
    await act(async () => {
      await latestSession.loadMessagesForThread('dev-1::s-stale', 'open');
    });

    expect(shared.appendLog).toHaveBeenCalledTimes(0);
    expect(store.getTargetThreadId()).toBeNull();
    expect(shared.threadsRef.current).toEqual([]);
    expect(shared.deepLinkThreadRef.current).toBeNull();
    expect(setThreads).toHaveBeenCalledWith([]);
    expect(setDeepLinkThread).toHaveBeenCalled();
    expect(setDeepLinkUnavailableId).toHaveBeenCalledWith('dev-1::s-stale');
    expect(setThreadActiveAttention).toHaveBeenCalledWith('dev-1::s-stale', false, {
      removed: true,
    });
    expect(syncRuns.at(-1)?.error).toBe('i18n:route.threadUnavailableTitle');
  });

  it('refreshes a plugin page phase and its badge from a fresh session read', async () => {
    const page = {
      ...makeThread('dev-1::s-page'),
      source: 'plugin-page',
      pluginPageActivityPhase: 'needs-interaction' as const,
    };
    const { shared } = makeRoutingSharedState();
    shared.threadsRef.current = [page];
    shared.activeThreadRef = { current: null };
    shared.authRef = { current: { authenticated: true } } as AppSharedState['authRef'];
    shared.controllerStatusRef = { current: 'online' };
    shared.appendLog = vi.fn();
    shared.setSyncDiag = vi.fn();
    const store = new ThreadSessionStore();
    store.setThreadId(page.id);
    apiMocks.getThreadInputProjection.mockResolvedValue(null);
    apiMocks.getThreadMessages.mockResolvedValueOnce({
      threadId: page.id,
      executorId: 'dev-1',
      sessionId: 's-page',
      session: { id: 's-page', source: 'plugin-page', pluginPageActivityPhase: 'idle' },
      sessionKnown: true,
      messages: [],
      pendingInteractions: [],
      inTurn: false,
    });
    const setPluginPageAttentionPhase = vi.fn();
    let latestSession!: ReturnType<typeof useActiveThreadSession>;
    function Harness() {
      latestSession = useActiveThreadSession({
        store,
        shared,
        threads: [page],
        deepLinkThread: null,
        route: { kind: 'threads', statusMode: 'active', threadId: page.id },
        routeRef: { current: { kind: 'threads', statusMode: 'active', threadId: page.id } },
        threadTabsByThread: {},
        threadTabsRef: { current: {} },
        navigate: vi.fn(),
        getViewedThreadId: () => store.getTargetThreadId(),
        setThreadActiveAttention: vi.fn(),
        setPluginPageAttentionPhase,
        tRef: { current: (key: string) => key },
        readReceiptGateRef: {
          current: { resetRetries: vi.fn(), markViewed: vi.fn() } as unknown as ReadReceiptGate,
        },
        pendingCreationsRef: { current: {} },
        updatePendingCreations: vi.fn(),
      });
      return null;
    }
    act(() => {
      root!.render(<Harness />);
    });
    await act(async () => {
      await latestSession.loadMessagesForThread(page.id, 'open');
    });
    expect(shared.threadsRef.current[0]?.pluginPageActivityPhase).toBe('idle');
    expect(setPluginPageAttentionPhase).toHaveBeenLastCalledWith(page.id, undefined);
  });

  it('forgets per-thread model revisions, intents, and side-chat boundaries by thread, device, and scope', () => {
    const t1 = makeThread('dev-1::s-1');
    const t2 = makeThread('dev-1::s-2');
    const t3 = makeThread('dev-2::s-3');
    const { shared } = makeRoutingSharedState();
    shared.threadsRef.current = [t1, t2, t3];
    shared.activeThreadRef = { current: null };
    shared.authRef = { current: { authenticated: true } } as AppSharedState['authRef'];
    shared.controllerStatusRef = { current: 'online' };
    const store = new ThreadSessionStore();
    let latestSession!: ReturnType<typeof useActiveThreadSession>;
    function Harness() {
      latestSession = useActiveThreadSession({
        store,
        shared,
        threads: [t1, t2, t3],
        deepLinkThread: null,
        route: { kind: 'threads', statusMode: 'active' },
        routeRef: { current: { kind: 'threads', statusMode: 'active' } },
        threadTabsByThread: {},
        threadTabsRef: { current: {} },
        navigate: vi.fn(),
        getViewedThreadId: () => store.getTargetThreadId(),
        setThreadActiveAttention: vi.fn(),
        tRef: { current: (key: string) => key },
        readReceiptGateRef: {
          current: { resetRetries: vi.fn(), markViewed: vi.fn() } as unknown as ReadReceiptGate,
        },
        pendingCreationsRef: { current: {} },
        updatePendingCreations: vi.fn(),
      });
      return null;
    }
    act(() => {
      root!.render(<Harness />);
    });

    const intent = {
      targetAgentKind: 'codex' as const,
      model: 'gpt-5.4',
      providerId: 'openai',
    };
    for (const thread of [t1, t2, t3]) {
      act(() => {
        latestSession.applySessionModelFieldsToThread(
          thread.id,
          { model: 'gpt-5.4', pluginPageActivityPhase: 'running' },
          { authoritative: true },
        );
      });
      latestSession.modelSwitchIntentsByThreadRef.current.set(thread.id, intent);
      latestSession.bumpThreadModelIntentRev(thread.id);
      latestSession.sideChatCreatedAtByThreadRef.current.set(thread.id, 1_000);
    }

    const t2PatchRev = latestSession.getSessionModelPatchRev(t2.id);
    const t3PatchRev = latestSession.getSessionModelPatchRev(t3.id);
    const t3IntentRev = latestSession.getThreadModelIntentRev(t3.id);

    act(() => {
      latestSession.forgetThreadSessionState(t1.id);
    });
    expect(latestSession.getSessionModelPatchRev(t1.id)).toBe(0);
    expect(latestSession.modelSwitchIntentsByThreadRef.current.has(t1.id)).toBe(false);
    expect(latestSession.getThreadModelIntentRev(t1.id)).toBe(0);
    expect(latestSession.sideChatCreatedAtByThreadRef.current.has(t1.id)).toBe(false);
    expect(latestSession.getSessionModelPatchRev(t2.id)).toBe(t2PatchRev);
    expect(latestSession.modelSwitchIntentsByThreadRef.current.has(t2.id)).toBe(true);

    act(() => {
      latestSession.forgetDeviceSessionState('dev-1');
    });
    expect(latestSession.getSessionModelPatchRev(t2.id)).toBe(0);
    expect(latestSession.modelSwitchIntentsByThreadRef.current.has(t2.id)).toBe(false);
    expect(latestSession.getThreadModelIntentRev(t2.id)).toBe(0);
    expect(latestSession.sideChatCreatedAtByThreadRef.current.has(t2.id)).toBe(false);
    expect(latestSession.getSessionModelPatchRev(t3.id)).toBe(t3PatchRev);
    expect(latestSession.modelSwitchIntentsByThreadRef.current.has(t3.id)).toBe(true);
    expect(latestSession.getThreadModelIntentRev(t3.id)).toBe(t3IntentRev);
    expect(latestSession.sideChatCreatedAtByThreadRef.current.has(t3.id)).toBe(true);

    const prevRev = latestSession.modelIntentRevisionRef.current;
    act(() => {
      latestSession.clearThreadSessionState('global:u2:');
    });
    expect(latestSession.getSessionModelPatchRev(t3.id)).toBe(0);
    expect(latestSession.modelSwitchIntentsByThreadRef.current.size).toBe(0);
    expect(latestSession.getThreadModelIntentRev(t3.id)).toBe(0);
    expect(latestSession.sideChatCreatedAtByThreadRef.current.size).toBe(0);
    expect(latestSession.modelIntentRevisionRef.current).toBe(prevRev + 1);
    expect(latestSession.bumpThreadModelIntentRev(t3.id)).toBeGreaterThan(t3IntentRev);

    act(() => {
      latestSession.applySessionModelFieldsToThread(t3.id, { model: 'gpt-5.4' }, { authoritative: true });
      latestSession.clearThreadSessionState('global:u2:\0global:u2');
    });
    expect(latestSession.getSessionModelPatchRev(t3.id)).toBe(0);

    act(() => {
      latestSession.applySessionModelFieldsToThread(t3.id, { model: 'gpt-5.4' }, { authoritative: true });
      latestSession.clearThreadSessionState('global:u2:\0global:u2');
    });
    expect(latestSession.getSessionModelPatchRev(t3.id)).toBeGreaterThan(t3PatchRev);

    act(() => {
      latestSession.clearThreadSessionState('global:u2:\0global:u2', { force: true });
    });
    expect(latestSession.getSessionModelPatchRev(t3.id)).toBe(0);
  });

  it('defers purging an active in-flight thread until its load settles, rejecting stale phases and clearing afterwards', async () => {
    const page = {
      ...makeThread('dev-1::s-page-removed'),
      source: 'plugin-page',
      pluginPageActivityPhase: 'idle' as const,
    };
    const { shared } = makeRoutingSharedState();
    shared.deepLinkThreadRef.current = page;
    shared.activeThreadRef = { current: page };
    shared.authRef = { current: { authenticated: true } } as AppSharedState['authRef'];
    shared.controllerStatusRef = { current: 'online' };
    shared.appendLog = vi.fn();
    shared.setSyncDiag = vi.fn();
    const store = new ThreadSessionStore();
    store.setThreadId(page.id);
    let resolveMessages!: (value: unknown) => void;
    apiMocks.getThreadInputProjection.mockResolvedValue(null);
    apiMocks.getThreadMessages.mockReset().mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveMessages = resolve;
        }),
    );
    const setPluginPageAttentionPhase = vi.fn();
    let latestSession!: ReturnType<typeof useActiveThreadSession>;
    function Harness() {
      latestSession = useActiveThreadSession({
        store,
        shared,
        threads: [],
        deepLinkThread: page,
        route: { kind: 'threads', statusMode: 'active', threadId: page.id },
        routeRef: { current: { kind: 'threads', statusMode: 'active', threadId: page.id } },
        threadTabsByThread: {},
        threadTabsRef: { current: {} },
        navigate: vi.fn(),
        getViewedThreadId: () => store.getTargetThreadId(),
        setThreadActiveAttention: vi.fn(),
        setPluginPageAttentionPhase,
        tRef: { current: (key: string) => key },
        readReceiptGateRef: {
          current: { resetRetries: vi.fn(), markViewed: vi.fn() } as unknown as ReadReceiptGate,
        },
        pendingCreationsRef: { current: {} },
        updatePendingCreations: vi.fn(),
      });
      return null;
    }
    act(() => {
      root!.render(<Harness />);
    });
    let loadPromise!: Promise<void>;
    act(() => {
      loadPromise = latestSession.loadMessagesForThread(page.id, 'open');
    });
    expect(store.getSnapshot().loadingMessages).toBe(true);
    const intentRevBeforeForget = latestSession.modelIntentRevisionRef.current;
    act(() => {
      latestSession.applySessionModelFieldsToThread(
        page.id,
        { pluginPageActivityPhase: 'idle' },
        { authoritative: true },
      );
      latestSession.forgetDeviceSessionState('dev-1');
    });
    expect(latestSession.modelIntentRevisionRef.current).toBe(intentRevBeforeForget + 1);
    await act(async () => {
      resolveMessages({
        threadId: page.id,
        executorId: 'dev-1',
        sessionId: 's-page-removed',
        session: {
          id: 's-page-removed',
          source: 'plugin-page',
          pluginPageActivityPhase: 'needs-interaction',
        },
        sessionKnown: true,
        messages: [],
        pendingInteractions: [],
        inTurn: false,
      });
      await loadPromise;
    });
    expect(store.getSnapshot().loadingMessages).toBe(false);
    expect(shared.deepLinkThreadRef.current?.pluginPageActivityPhase).toBe('idle');
    expect(setPluginPageAttentionPhase).toHaveBeenLastCalledWith(page.id, undefined);
    expect(latestSession.getSessionModelPatchRev(page.id)).toBe(0);

    const deepLinkId = 'dev-1::s-deep-inflight';
    shared.deepLinkInFlightRef.current.add(deepLinkId);
    act(() => {
      latestSession.applySessionModelFieldsToThread(
        deepLinkId,
        { pluginPageActivityPhase: 'idle' },
        { authoritative: true },
      );
      latestSession.forgetDeviceSessionState('dev-1');
    });
    expect(latestSession.getSessionModelPatchRev(deepLinkId)).toBeGreaterThan(0);
    shared.deepLinkInFlightRef.current.delete(deepLinkId);
    act(() => {
      latestSession.flushDeferredThreadSessionForget(deepLinkId);
    });
    expect(latestSession.getSessionModelPatchRev(deepLinkId)).toBe(0);
  });

  it('keeps the active thread open when session lookup is unconfirmed', async () => {
    const liveThread = makeThread('dev-1::s-legacy');
    const { shared, setDeepLinkUnavailableId } = makeRoutingSharedState();
    shared.threadsRef.current = [liveThread];
    shared.authRef = { current: { authenticated: true } } as AppSharedState['authRef'];
    shared.controllerStatusRef = { current: 'online' };
    shared.appendLog = vi.fn();
    shared.setSyncDiag = vi.fn();
    const store = new ThreadSessionStore();
    store.setThreadId('dev-1::s-legacy');
    const readReceiptGate = { resetRetries: vi.fn(), markViewed: vi.fn() } as unknown as ReadReceiptGate;
    apiMocks.getThreadInputProjection.mockResolvedValue(null);
    apiMocks.getThreadMessages.mockResolvedValueOnce({
      threadId: 'dev-1::s-legacy',
      executorId: 'dev-1',
      sessionId: 's-legacy',
      session: null,
      sessionKnown: false,
      messages: [{ id: 'm1', role: 'assistant', content: 'Kept', createdAt: 1000 }],
      pendingInteractions: [],
      inTurn: false,
    });

    let latestSession!: ReturnType<typeof useActiveThreadSession>;
    function Harness() {
      latestSession = useActiveThreadSession({
        store,
        shared,
        threads: [liveThread],
        deepLinkThread: null,
        route: { kind: 'threads', statusMode: 'active', threadId: 'dev-1::s-legacy' },
        routeRef: { current: { kind: 'threads', statusMode: 'active', threadId: 'dev-1::s-legacy' } },
        threadTabsByThread: {},
        threadTabsRef: { current: {} },
        navigate: vi.fn(),
        getViewedThreadId: () => store.getTargetThreadId(),
        setThreadActiveAttention: vi.fn(),
        tRef: { current: (key) => key },
        readReceiptGateRef: { current: readReceiptGate },
        pendingCreationsRef: { current: {} },
        updatePendingCreations: vi.fn(),
      });
      return null;
    }

    act(() => {
      root!.render(<Harness />);
    });
    await act(async () => {
      await latestSession.loadMessagesForThread('dev-1::s-legacy', 'open');
    });

    expect(shared.appendLog).toHaveBeenCalledTimes(0);
    expect(store.getTargetThreadId()).toBe('dev-1::s-legacy');
    expect(setDeepLinkUnavailableId).not.toHaveBeenCalled();
  });

  it('exits the active route with replace when unarchiveAfterSend confirms deletion via sessions:get', async () => {
    const archivedThread = makeThread('dev-1::s-gone', 'archived');
    const { shared, setThreads } = makeRoutingSharedState();
    shared.threadsRef.current = [archivedThread];
    shared.statusModeRef.current = 'archived';
    setThreads.mockImplementation(
      (updater: UnifiedThread[] | ((prev: UnifiedThread[]) => UnifiedThread[])) => {
        shared.threadsRef.current =
          typeof updater === 'function' ? updater(shared.threadsRef.current) : updater;
      },
    );
    const leaveActiveThread = vi.fn();
    const scheduleThreadsSync = vi.fn();
    apiMocks.getThreadSession.mockResolvedValue({ status: 'missing' });

    let latestActions!: ReturnType<typeof useThreadActions>;
    function Harness() {
      const route: NaraRoute = {
        kind: 'threads',
        statusMode: 'archived',
        threadId: archivedThread.id,
      };
      latestActions = useThreadActions({
        shared,
        store: { getTargetThreadId: () => archivedThread.id } as unknown as ThreadSessionStore,
        prefs: { isMobile: false, setMobileDrawerOpen: vi.fn() } as unknown as ReturnType<
          typeof useAppPreferences
        >,
        routing: {
          route,
          routeRef: { current: route },
          backgroundRouteRef: { current: route },
          threadTabsRef: { current: {} },
          fragmentScrollCleanupRef: { current: null },
          updateThreadTabs: vi.fn(),
          navigate: vi.fn(),
        } as unknown as ReturnType<typeof useAppRouting>,
        routeActions: { leaveActiveThread } as unknown as ReturnType<
          typeof useRouteThreadReconciliation
        >,
        session: {
          openThread: vi.fn(),
          handleLoadOlderMessages: vi.fn(),
        } as unknown as ReturnType<typeof useActiveThreadSession>,
        sync: {
          scheduleThreadsSync,
          scheduleSchedulesSync: vi.fn(),
        } as unknown as ReturnType<typeof useThreadsAndSchedulesSync>,
        pendingState: {
          pendingCreationsRef: { current: {} },
          setNewThreadOpen: vi.fn(),
          setNewThreadExecutorId: vi.fn(),
          setNewThreadWorkingDir: vi.fn(),
        } as unknown as ReturnType<typeof usePendingCreationsState>,
        pendingActions: { handleThreadCreated: vi.fn() } as unknown as ReturnType<
          typeof usePendingThreadCreations
        >,
        orca: {
          activeLeadWorkerThreads: [],
          sidebarThreads: [archivedThread],
          orcaTeam: { workers: [] },
        } as unknown as ReturnType<typeof useOrcaCollab>,
        authScopeKey: 'global:u1',
        threadDraftScope: 'global:u1',
        threads: [archivedThread],
        deepLinkThread: null,
        activeBuddy: null,
        activeThread: archivedThread,
        threadById: new Map([[archivedThread.id, archivedThread]]),
        runners: [makeRunner()],
        scheduleIndex: new Map(),
        setActiveAnnouncementSlug: vi.fn(),
        t: (key) => key,
        tp: (_count, one) => one,
      });
      return null;
    }

    act(() => {
      root!.render(<Harness />);
    });

    await act(async () => {
      await latestActions.unarchiveAfterSend.afterSendAccepted(
        archivedThread,
        latestActions.unarchiveAfterSend.revisionOf(archivedThread.id),
      );
    });

    expect(apiMocks.getThreadSession).toHaveBeenCalledWith(archivedThread.id);
    expect(shared.threadsRef.current).toEqual([]);
    expect(leaveActiveThread).toHaveBeenCalledWith(archivedThread.id, null, { replace: true });
    expect(scheduleThreadsSync).toHaveBeenCalledWith('unarchive-after-send', true, ['dev-1']);
  });
});
