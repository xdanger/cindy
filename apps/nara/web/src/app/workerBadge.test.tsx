// @vitest-environment jsdom
import { act, useRef } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { NaraRuntimeEvent } from '../net/runtimeContract';
import * as pwa from '../pwa';
import { LiveInteractionIds } from '../threadMarkRead';
import type { UnifiedThread } from '../types';

const apiMocks = vi.hoisted(() => ({
  subscribeEvents: vi.fn<(listener: (event: NaraRuntimeEvent) => void) => () => void>(),
  listThreads: vi.fn<(...args: unknown[]) => Promise<unknown>>(),
  getCachedThreads: vi.fn<() => { threads: UnifiedThread[] } | null>(() => null),
  getInFlightLocalThreadDelete: vi.fn<() => Promise<void> | null>(() => null),
}));

vi.mock('../api', () => ({ api: apiMocks }));

import { useAppNotifications } from './useAppNotifications';
import { useRuntimeEvents } from './useRuntimeEvents';

const REMOTE_LEAD = {
  leadDeviceId: 'dev-2',
  leadDeviceName: 'Office',
  leadSessionId: 'lead',
  leadTitle: 'Lead',
  workerLabel: 'W',
  releasedAt: null,
} as unknown as NonNullable<UnifiedThread['orcaRemoteLead']>;

function makeThread(sessionId: string, overrides: Partial<UnifiedThread> = {}): UnifiedThread {
  return {
    id: `dev-1::${sessionId}`,
    sessionId,
    executorId: 'dev-1',
    executorName: 'Mac',
    executorOnline: true,
    title: sessionId,
    preview: null,
    workingDir: '/repo',
    projectDir: '/repo',
    projectName: 'repo',
    agentKind: 'claude-code',
    model: 'claude-opus-5-5',
    status: 'active',
    pinned: false,
    running: false,
    needsYou: false,
    waitingOn: 'none',
    pendingInteractionCount: 0,
    createdAt: 1,
    updatedAt: 2,
    ...overrides,
  };
}

const COMPLETED = { phase: 'completed', attention: true };
const QUESTION = { phase: 'needs-interaction', attention: true };

describe('app badge and Orca Workers', () => {
  let host: HTMLDivElement;
  let root: Root;
  let emit: (event: NaraRuntimeEvent) => void = () => {};
  let notifications: ReturnType<typeof useAppNotifications>;
  let scheduleThreadsSync: ReturnType<typeof vi.fn>;
  let threadsRef: { current: UnifiedThread[] };
  let rosterRef: { current: ReadonlySet<string> };
  let scopeRef: { current: string };
  let deepLinkRef: { current: UnifiedThread | null };
  let statusModeRef: { current: 'active' | 'archived' };

  function Harness() {
    const liveInteractionIds = useRef(new LiveInteractionIds()).current;
    const leaveDeletedThreadRef = useRef(vi.fn());
    notifications = useAppNotifications({
      authScopeKeyRef: { current: 'scope' },
      tabLeadershipRef: { current: 'leader' },
      routeRef: { current: { kind: 'threads', statusMode: 'active' } },
      threadTabsRef: { current: {} },
      getActiveThreadId: () => null,
      threadsRef,
      buddiesRef: { current: [] },
      orcaWorkerViewRef: { current: null },
      orcaRosterWorkerThreadIdsRef: rosterRef,
      tRef: { current: (key: string) => key },
      setAccountOpen: vi.fn(),
      setMobileDrawerOpen: vi.fn(),
      navigate: vi.fn(),
    } as never);
    useRuntimeEvents({
      shared: {
        threadsRef,
        setThreads: vi.fn(),
        buddiesRef: { current: [] },
        setBuddies: vi.fn(),
        runnersRef: { current: [] },
        setRunners: vi.fn(),
        setSchedules: vi.fn(),
        setFailedScheduleRunnerIds: vi.fn(),
        setScheduleListState: vi.fn(),
        setDeviceListState: vi.fn(),
        setLogs: vi.fn(),
        setSyncDiag: vi.fn(),
        diagSeqRef: { current: 1 },
        orcaRosterWorkerThreadIdsRef: rosterRef,
        authRef: { current: { authenticated: true, region: 'global', user: { id: 'u1', orgId: '' } } },
        setAuth: vi.fn(),
        authScopeKeyRef: scopeRef,
        authSessionGenRef: { current: 1 },
        lastControllerIssueSigRef: { current: null },
        deepLinkThreadRef: deepLinkRef,
        setDeepLinkThread: vi.fn(),
        setDeepLinkUnavailableId: vi.fn(),
        deepLinkInFlightRef: { current: new Set<string>() },
        deepLinkFailedKeyRef: { current: new Map<string, string>() },
        deepLinkCacheCheckedRef: { current: new Set<string>() },
        onlineEpochRef: { current: 1 },
        presenceEpochRef: { current: 1 },
        recentPresenceByDeviceRef: { current: new Map() },
        setRunnersFreshTracked: vi.fn(),
        setLiveOnlineDeviceIds: vi.fn(),
        setPresenceCheck: vi.fn(),
        setCommandPaletteOpen: vi.fn(),
        setSearchOpen: vi.fn(),
        setSearchQuery: vi.fn(),
        setLoadingStatusSwitch: vi.fn(),
        controllerStatusRef: { current: 'online' },
        activeBuddyIdRef: { current: null },
        statusModeRef,
        limitPerRunnerRef: { current: 80 },
      } as never,
      store: {
        getTargetThreadId: () => null,
        applyRemotePush: vi.fn(() => false),
        freshRevision: 0,
      } as never,
      liveInteractionIds,
      unsentRetryTracker: {} as never,
      tRef: { current: (key) => key },
      threadTabsRef: { current: {} },
      setThreadTabsByThread: vi.fn(),
      session: {
        pendingSubscribeThreadIdRef: { current: null },
        subscribedThreadIdRef: { current: null },
        threadOpenEpochRef: { current: 1 },
        clearActiveThreadView: vi.fn(),
        applySessionModelFieldsToThread: vi.fn(),
      } as never,
      sync: {
        threadsSyncSeqRef: { current: 1 },
        liveSyncedStatusesRef: { current: new Set() },
        cleanSyncedStatusesRef: { current: new Set() },
        schedulesLiveSyncedRef: { current: false },
        resetScheduleSyncState: vi.fn(),
        scheduleThreadsSync,
        scheduleSchedulesSync: vi.fn(),
      } as never,
      notifications,
      pending: {} as never,
      leaveDeletedThreadRef,
    });
    return null;
  }

  const start = (threads: UnifiedThread[], roster: string[] = []) => {
    threadsRef = { current: threads };
    rosterRef = { current: new Set(roster) };
    act(() => root.render(<Harness />));
    act(() => notifications.syncActiveAttentionSnapshot(threadsRef.current));
  };
  const push = (sessionId: string, payload: Record<string, unknown>) =>
    act(() =>
      emit({
        type: 'remote-push',
        data: { deviceId: 'dev-1', channel: 'local-db:sessions:activity', payload: { sessionId, ...payload } },
      }),
    );
  const settle = () => vi.setSystemTime(Date.now() + 1_000);
  const count = () => notifications.activeAttentionCount;
  const expectBadge = (expected: number) => {
    expect(count()).toBe(expected);
    act(() => notifications.syncActiveAttentionSnapshot(threadsRef.current));
    expect(count()).toBe(expected);
  };

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    apiMocks.subscribeEvents.mockImplementation((listener) => {
      emit = listener;
      return () => {};
    });
    apiMocks.getCachedThreads.mockReturnValue(null);
    scheduleThreadsSync = vi.fn();
    statusModeRef = { current: 'active' };
    scopeRef = { current: 'scope' };
    deepLinkRef = { current: null };
    host = document.createElement('div');
    document.body.append(host);
    root = createRoot(host);
  });

  afterEach(() => {
    vi.useRealTimers();
    act(() => root.unmount());
    host.remove();
  });

  it.each([
    ['a Worker on the same computer', { orcaRole: 'worker' as const, orcaLeadSessionId: 'lead' }],
    ['a Worker led from another computer', { orcaRemoteLead: REMOTE_LEAD }],
  ])('counts the question but not the completion of %s', (_name, worker) => {
    start([makeThread('w', worker), makeThread('plain')]);
    push('w', COMPLETED);
    expect(threadsRef.current[0]).toMatchObject({ needsYou: true, unreadAttention: true });
    expectBadge(0);
    push('plain', COMPLETED);
    expectBadge(1);
    push('w', QUESTION);
    expectBadge(2);
    push('w', COMPLETED);
    expectBadge(2);
    push('w', { phase: 'running', attention: false });
    expectBadge(1);
    push('w', { phase: 'error', attention: true, lastActivityAtMs: Date.now() });
    expectBadge(2);
  });

  it('counts a waiting plugin page once and never notifies for its phases', () => {
    vi.useFakeTimers();
    const show = vi.spyOn(pwa, 'showNaraNotification').mockResolvedValue(undefined as never);
    start([makeThread('page', { source: 'plugin-page' })]);
    const patchPhase = (pluginPageActivityPhase: string) =>
      act(() =>
        emit({
          type: 'remote-push',
          data: {
            deviceId: 'dev-1',
            channel: 'local-db:sessions:patched',
            payload: { sessionId: 'page', patch: { pluginPageActivityPhase } },
          },
        }),
      );
    patchPhase('running');
    expectBadge(0);
    patchPhase('needs-interaction');
    expectBadge(1);
    patchPhase('needs-interaction');
    expectBadge(1);
    push('page', { phase: 'completed', attention: false });
    expectBadge(1);
    push('page', { ...COMPLETED, completionNotification: 'silent' });
    expectBadge(1);
    patchPhase('running');
    expectBadge(0);
    patchPhase('idle');
    expectBadge(1);
    settle();
    push('page', { phase: 'completed', attention: false });
    expectBadge(0);
    expect(show).not.toHaveBeenCalled();
    expect(threadsRef.current[0]).toMatchObject({ running: false, pluginPageActivityPhase: 'idle' });
  });

  it('keeps a waiting plugin page counted while the archived list is shown', () => {
    statusModeRef.current = 'archived';
    start([]);
    const page = makeThread('page', {
      source: 'plugin-page',
      pluginPageActivityPhase: 'needs-interaction',
    });
    apiMocks.getCachedThreads.mockReturnValue({ threads: [page] });
    act(() => notifications.syncActiveAttentionSnapshot([page]));
    push('page', { phase: 'completed', attention: false });
    expect(count()).toBe(1);
  });

  it('ignores phases patched onto an archived page', () => {
    start([]);
    apiMocks.getCachedThreads.mockReturnValue({
      threads: [makeThread('page', { source: 'plugin-page', status: 'archived' })],
    });
    act(() =>
      emit({
        type: 'remote-push',
        data: {
          deviceId: 'dev-1',
          channel: 'local-db:sessions:patched',
          payload: { sessionId: 'page', patch: { pluginPageActivityPhase: 'needs-interaction' } },
        },
      }),
    );
    expect(count()).toBe(0);
  });

  it('looks up a page that starts waiting outside the cached active list', async () => {
    statusModeRef.current = 'archived';
    start([]);
    const waitingPatch = () =>
      act(async () =>
        emit({
          type: 'remote-push',
          data: {
            deviceId: 'dev-1',
            channel: 'local-db:sessions:patched',
            payload: { sessionId: 'page', patch: { pluginPageActivityPhase: 'needs-interaction' } },
          },
        }),
      );
    apiMocks.listThreads.mockResolvedValueOnce({
      threads: [
        makeThread('page', { source: 'plugin-page', pluginPageActivityPhase: 'needs-interaction' }),
      ],
      errors: [],
    });
    await waitingPatch();
    expect(apiMocks.listThreads).toHaveBeenLastCalledWith('active', 80, null, false, ['dev-1']);
    expect(count()).toBe(1);

    apiMocks.listThreads.mockResolvedValueOnce({ threads: [], errors: [] });
    await waitingPatch();
    expect(count()).toBe(0);
  });

  it('keeps a waiting page counted when its old error expires in the archived list', () => {
    statusModeRef.current = 'archived';
    start([]);
    act(() =>
      notifications.syncActiveAttentionSnapshot([
        makeThread('page', {
          source: 'plugin-page',
          pluginPageActivityPhase: 'needs-interaction',
          needsYou: true,
          hasError: true,
          unreadAttention: true,
        }),
      ]),
    );
    act(() =>
      emit({ type: 'thread-error-attention-expired', data: { threadIds: ['dev-1::page'] } }),
    );
    expect(count()).toBe(1);
  });

  it('forgets a running plugin page phase when its device goes offline', () => {
    const running = { source: 'plugin-page', pluginPageActivityPhase: 'running' } as const;
    start([makeThread('page', { ...running, needsYou: true, unreadAttention: true })]);
    deepLinkRef.current = makeThread('linked', running);
    expectBadge(0);
    const presence = (online: boolean) =>
      act(() =>
        emit({
          type: 'presence',
          data: { deviceId: 'dev-1', online, remoteControlEnabled: true } as never,
        }),
      );
    presence(false);
    expectBadge(1);
    expect(deepLinkRef.current.pluginPageActivityPhase).toBeUndefined();
    expect(threadsRef.current[0]).toMatchObject({ executorOnline: false });
    expect(threadsRef.current[0]!.pluginPageActivityPhase).toBeUndefined();
    presence(true);
    expect(threadsRef.current[0]!.pluginPageActivityPhase).toBeUndefined();
  });

  it('counts a released remote Worker as an ordinary task', () => {
    start([makeThread('w', { orcaRemoteLead: { ...REMOTE_LEAD, releasedAt: 5 } })]);
    push('w', COMPLETED);
    expectBadge(1);
  });

  it('waits for the list before counting a completion it cannot place', () => {
    start([]);
    push('new', COMPLETED);
    expectBadge(0);
    expect(scheduleThreadsSync).toHaveBeenCalledWith('activity-unlisted', false, ['dev-1']);
    const unread = { needsYou: true, unreadAttention: true };
    act(() => notifications.syncActiveAttentionSnapshot([makeThread('new', { ...unread, orcaRole: 'worker' })]));
    expect(count()).toBe(0);
    act(() => notifications.syncActiveAttentionSnapshot([makeThread('new', unread)]));
    expect(count()).toBe(1);
  });

  it('recognises an unlisted Worker from the open roster', () => {
    start([], ['dev-1::rostered']);
    push('rostered', COMPLETED);
    expect(count()).toBe(0);
    expect(scheduleThreadsSync).not.toHaveBeenCalled();
  });

  it('places a completion missing from the shown list through the cached active list', () => {
    start([]);
    apiMocks.getCachedThreads.mockReturnValue({ threads: [makeThread('plain'), makeThread('w', { orcaRole: 'worker' })] });
    push('w', COMPLETED);
    expect(count()).toBe(0);
    push('plain', COMPLETED);
    expect(count()).toBe(1);
    expect(scheduleThreadsSync).not.toHaveBeenCalled();
  });

  it('keeps an approval known only from the cached active list', () => {
    start([]);
    apiMocks.getCachedThreads.mockReturnValue({
      threads: [makeThread('w', { orcaRole: 'worker', needsYou: true, pendingInteractionCount: 1 })],
    });
    push('w', COMPLETED);
    expect(count()).toBe(1);
  });

  it('forgets a dismissed question through interaction-dismissed before a roster-only Worker fails and completes', () => {
    vi.useFakeTimers();
    start([], ['dev-1::w']);
    push('w', QUESTION);
    expect(notifications.questionAttentionThreadIdsRef.current.has('dev-1::w')).toBe(true);
    act(() =>
      emit({
        type: 'remote-push',
        data: {
          deviceId: 'dev-1',
          channel: 'maker:interaction-dismissed',
          payload: { sessionId: 'w', requestId: 'req-1' },
        },
      }),
    );
    expect(count()).toBe(0);
    expect(notifications.questionAttentionThreadIdsRef.current.has('dev-1::w')).toBe(false);
    push('w', { phase: 'error', attention: true, lastActivityAtMs: Date.now() });
    expect(count()).toBe(1);
    settle();
    push('w', COMPLETED);
    expect(count()).toBe(0);
  });

  it('clears open-question badge state on auth reset, delete, archive, error expiry, and runner removal', async () => {
    start([], ['dev-1::w']);

    push('w', QUESTION);
    expect(notifications.questionAttentionThreadIdsRef.current.has('dev-1::w')).toBe(true);
    act(() =>
      emit({
        type: 'auth',
        data: { authenticated: false, region: 'global', user: null } as never,
      }),
    );
    expect(count()).toBe(0);
    expect(notifications.questionAttentionThreadIdsRef.current.size).toBe(0);

    scopeRef.current = 'scope';
    push('w', QUESTION);
    expect(notifications.questionAttentionThreadIdsRef.current.has('dev-1::w')).toBe(true);
    act(() =>
      emit({
        type: 'remote-push',
        data: {
          deviceId: 'dev-1',
          channel: 'local-db:sessions:patched',
          payload: { sessionId: 'w', patch: { status: 'deleted' } },
        },
      }),
    );
    expect(count()).toBe(0);
    expect(notifications.questionAttentionThreadIdsRef.current.has('dev-1::w')).toBe(false);

    push('w', QUESTION);
    expect(notifications.questionAttentionThreadIdsRef.current.has('dev-1::w')).toBe(true);
    act(() =>
      emit({
        type: 'remote-push',
        data: {
          deviceId: 'dev-1',
          channel: 'local-db:sessions:patched',
          payload: { sessionId: 'w', patch: { status: 'archived' } },
        },
      }),
    );
    expect(count()).toBe(0);
    expect(notifications.questionAttentionThreadIdsRef.current.has('dev-1::w')).toBe(false);

    push('w', QUESTION);
    expect(notifications.questionAttentionThreadIdsRef.current.has('dev-1::w')).toBe(true);
    act(() => emit({ type: 'thread-error-attention-expired', data: { threadIds: ['dev-1::w'] } }));
    expect(count()).toBe(0);
    expect(notifications.questionAttentionThreadIdsRef.current.has('dev-1::w')).toBe(false);

    let resolveLookup!: (value: unknown) => void;
    apiMocks.listThreads.mockReset().mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveLookup = resolve;
        }),
    );
    statusModeRef.current = 'archived';
    push('w', QUESTION);
    push('x', COMPLETED);
    expect(notifications.questionAttentionThreadIdsRef.current.has('dev-1::w')).toBe(true);
    act(() => emit({ type: 'runner-removed', data: { deviceId: 'dev-1' } }));
    expect(count()).toBe(0);
    expect(notifications.questionAttentionThreadIdsRef.current.size).toBe(0);
    await act(async () => {
      resolveLookup({ threads: [], errors: [{ executorId: 'dev-1' }] });
    });
    expect(count()).toBe(0);
  });

  it('suppresses both app badge and OS notifications for a cached active Orca Worker while viewing archived tasks', () => {
    const showSpy = vi.spyOn(pwa, 'showNaraNotification').mockResolvedValue(undefined);
    const hiddenSpy = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
    const origNotification = globalThis.Notification;
    Object.defineProperty(globalThis, 'Notification', {
      value: { permission: 'granted' },
      configurable: true,
    });
    try {
      start([]);
      notifications.notificationsEnabledRef.current = true;
      statusModeRef.current = 'archived';
      apiMocks.getCachedThreads.mockReturnValue({
        threads: [
          makeThread('w-active', { orcaRole: 'worker', orcaLeadSessionId: 'lead' }),
          makeThread('plain-active'),
        ],
      });
      apiMocks.getCachedThreads.mockClear();
      push('w-active', { phase: 'running', attention: false });
      expect(apiMocks.getCachedThreads).not.toHaveBeenCalled();
      push('w-active', COMPLETED);
      expect(count()).toBe(0);
      expect(showSpy).not.toHaveBeenCalled();

      push('plain-active', { phase: 'running', attention: false });
      push('plain-active', COMPLETED);
      expect(count()).toBe(1);
      expect(showSpy).toHaveBeenCalledTimes(1);
      expect(showSpy.mock.calls[0]?.[0]).toMatchObject({ threadId: 'dev-1::plain-active' });
    } finally {
      Object.defineProperty(globalThis, 'Notification', {
        value: origNotification,
        configurable: true,
      });
      hiddenSpy.mockRestore();
      showSpy.mockRestore();
    }
  });

  describe('while archived tasks are shown', () => {
    const unread = { needsYou: true, unreadAttention: true };
    let answer: (res: unknown) => Promise<void>;
    const rows = (threads: UnifiedThread[], extra = {}) => ({ threads, errors: [], ...extra });

    beforeEach(() => {
      apiMocks.listThreads.mockReset().mockImplementation(
        () =>
          new Promise((resolve) => {
            answer = (res) =>
              act(async () => {
                resolve(res);
              });
          }),
      );
      start([]);
      statusModeRef.current = 'archived';
      push('x', COMPLETED);
      expect(count()).toBe(0);
    });

    it.each([
      ['a Worker', { ...unread, orcaRole: 'worker' as const }, 0],
      ['an ordinary task', unread, 1],
      ['a Worker with an open approval', { needsYou: true, orcaRole: 'worker' as const, pendingInteractionCount: 1 }, 1],
      ['a task read meanwhile', {}, 0],
    ])('reads the active row before counting %s, leaving the shown list alone', async (_name, row, expected) => {
      expect(apiMocks.listThreads).toHaveBeenCalledWith('active', 80, null, false, ['dev-1']);
      await answer(rows([makeThread('x', row)]));
      expect(count()).toBe(expected);
      expect(threadsRef.current).toEqual([]);
      expect(scheduleThreadsSync).not.toHaveBeenCalled();
    });

    it.each([
      ['counts it when the device cannot answer', rows([], { errors: [{ executorId: 'dev-1' }] }), 1],
      ['counts it when the read is cancelled', rows([], { cancelled: true }), 1],
      ['leaves it out when the device has no such active task', rows([]), 0],
    ])('%s', async (_name, res, expected) => {
      await answer(res);
      expect(count()).toBe(expected);
    });

    it('lets newer activity win over a late answer', async () => {
      push('x', { phase: 'running', attention: false });
      await answer(rows([makeThread('x', unread)]));
      expect(count()).toBe(0);
    });

    it('drops the answer after the account changes', async () => {
      scopeRef.current = 'other';
      await answer(rows([makeThread('x', unread)]));
      expect(count()).toBe(0);
    });
  });

  it('keeps an open question of a Worker known only from the roster', () => {
    start([], ['dev-1::w']);
    push('w', QUESTION);
    push('w', COMPLETED);
    expect(count()).toBe(1);
    push('w', { phase: 'running', attention: false });
    expect(count()).toBe(0);
  });

  it('drops the error of a Worker known only from the roster once it completes, but not its question', () => {
    vi.useFakeTimers();
    const error = { phase: 'error', attention: true, lastActivityAtMs: Date.now() };
    start([], ['dev-1::w']);
    push('w', error);
    push('w', error);
    expect(count()).toBe(1);
    settle();
    push('w', COMPLETED);
    expect(count()).toBe(0);
    push('w', QUESTION);
    push('w', error);
    settle();
    push('w', COMPLETED);
    expect(count()).toBe(1);
  });

  it('still counts a question from a task the list has not brought yet', () => {
    start([]);
    push('new', QUESTION);
    expect(count()).toBe(1);
  });
});
