// @vitest-environment jsdom
import { act, useRef, useState, type Dispatch, type SetStateAction } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '../i18n';
import { ThreadHoverCard } from '../components/ThreadHoverCard';
import { DEFAULT_THREAD_FILTERS, filterThreads } from '../threadFilters';
import { ThreadNotificationTracker } from '../pwa';
import { ReadReceiptGate } from '../readReceipt';
import { LiveInteractionIds } from '../threadMarkRead';
import type { ThreadSessionStore } from '../threadSessionStore';
import type { RunnerDevice, UnifiedThread } from '../types';
import { bindControllerEvents } from './runtime/wiring';
import type { BrowserControllerEvent, NaraRuntimeEvent } from './runtimeContract';
import { BrowserThreadAggregator, type ThreadControllerPort } from './threads';

const apiMocks = vi.hoisted(() => ({
  subscribeEvents: vi.fn<(listener: (event: NaraRuntimeEvent) => void) => () => void>(),
  getCachedThreads: vi.fn(() => null),
  peekCachedRunnerProjectAliases: vi.fn(() => null),
  getInFlightLocalThreadDelete: vi.fn(() => null),
  peekThreadLiveState: vi.fn(() => null),
}));

vi.mock('../api', () => ({
  api: apiMocks,
}));

import { useRuntimeEvents } from '../app/useRuntimeEvents';

const HOUR = 60 * 60 * 1_000;
const NOW = Date.UTC(2026, 5, 1, 12, 0, 0);

const RUNNER: RunnerDevice = {
  deviceId: 'dev-1',
  name: 'Mac Studio',
  online: true,
  remoteControlEnabled: true,
  busy: false,
  platform: 'darwin',
  appVersion: '1.0.0',
  lastSeenAt: NOW,
  transport: 'device-link',
  path: null,
  rttMs: 10,
  linked: true,
  isSelf: false,
};

function makeThread(overrides: Partial<UnifiedThread> & { id: string; sessionId: string }): UnifiedThread {
  return {
    executorId: 'dev-1',
    executorName: 'Mac Studio',
    executorOnline: true,
    title: overrides.sessionId,
    preview: null,
    workingDir: '/work/cindy',
    projectDir: '/work/cindy',
    projectName: 'cindy',
    agentKind: 'codex',
    model: null,
    status: 'active',
    pinned: false,
    running: false,
    needsYou: false,
    waitingOn: 'none',
    pendingInteractionCount: 0,
    createdAt: NOW - 12 * HOUR,
    updatedAt: NOW - 10 * HOUR,
    ...overrides,
  };
}

describe('running activity live events and hover timestamp', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    Object.defineProperty(window, 'innerWidth', { value: 1200, configurable: true });
    Object.defineProperty(window, 'innerHeight', { value: 800, configurable: true });
  });

  afterEach(() => {
    vi.useRealTimers();
    document.body.innerHTML = '';
  });

  it('propagates live running lastActivityAtMs through useRuntimeEvents and clears it on error and offline presence', async () => {
    let emitEvent: ((event: NaraRuntimeEvent) => void) | null = null;
    apiMocks.subscribeEvents.mockImplementation((listener) => {
      emitEvent = listener;
      return () => {
        emitEvent = null;
      };
    });

    const controller: ThreadControllerPort = {
      listDevices: vi.fn(async () => [RUNNER]),
      ensureLink: vi.fn(async () => undefined),
      subscribe: vi.fn(async () => undefined),
      invoke: vi.fn(async (_deviceId, channel) => {
        if (channel === 'local-db:sessions:list') {
          return [
            { id: 's-long', title: 'Long Run', status: 'active', updatedAt: NOW - 10 * HOUR, createdAt: NOW - 12 * HOUR },
            { id: 's-idle', title: 'Idle Recent', status: 'active', updatedAt: NOW - 5 * 60_000, createdAt: NOW - 1 * HOUR },
          ];
        }
        return [];
      }),
    };
    const agg = new BrowserThreadAggregator(controller, () => Date.now());
    const initial = await agg.syncAll({ status: 'active' });

    const threadsRef = { current: initial.threads };
    const setThreads = vi.fn((update: UnifiedThread[] | ((prev: UnifiedThread[]) => UnifiedThread[])) => {
      threadsRef.current = typeof update === 'function' ? update(threadsRef.current) : update;
    });
    const shared = {
      threadsRef,
      setThreads,
      buddiesRef: { current: [] },
      setBuddies: vi.fn(),
      setRunners: vi.fn(),
      runnersFreshRef: { current: true },
      setRunnersFreshTracked: vi.fn(),
      setRunnersDirectoryComplete: vi.fn(),
      setDeviceListState: vi.fn(),
      setScheduleListState: vi.fn(),
      directoryEvidenceEpochRef: { current: 0 },
      setSchedules: vi.fn(),
      setSyncDiag: vi.fn(),
      setPresenceCheck: vi.fn(),
      setLiveOnlineDeviceIds: vi.fn(),
      recentPresenceByDeviceRef: { current: new Map() },
      presenceEpochRef: { current: 0 },
      controllerStatusRef: { current: 'online' },
      diagSeqRef: { current: 1 },
      orcaRosterWorkerThreadIdsRef: { current: new Set<string>() },
      authScopeKeyRef: { current: 'global:u1:org1' },
      statusModeRef: { current: 'active' as const },
    };

    const container = document.createElement('div');
    document.body.appendChild(container);
    let root: Root | null = createRoot(container);

    function Harness() {
      const leaveDeletedThreadRef = useRef(vi.fn());
      useRuntimeEvents({
        shared: shared as never,
        store: {
          getTargetThreadId: () => null,
          applyRemotePush: vi.fn(),
        } as unknown as ThreadSessionStore,
        liveInteractionIds: new LiveInteractionIds(),
        unsentRetryTracker: {} as never,
        tRef: { current: (key) => key },
        threadTabsRef: { current: {} },
        setThreadTabsByThread: vi.fn(),
        session: {
          pendingSubscribeThreadIdRef: { current: null },
          applySessionModelFieldsToThread: vi.fn(),
        } as never,
        sync: {
          scheduleThreadsSync: vi.fn(),
          scheduleSchedulesSync: vi.fn(),
        } as never,
        notifications: {
          resolveThreadNotificationMeta: (id: string) => ({ title: id, url: `/threads/${id}` }),
          notificationTrackerRef: { current: new ThreadNotificationTracker(() => Date.now()) },
          getNotificationContext: () => ({
            enabled: false,
            permission: 'default' as const,
            tabLeadership: 'leader' as const,
            isVisible: true,
            hasFocus: true,
            viewedThreadId: null,
          }),
          handleOpenNotificationRef: { current: vi.fn() },
          notificationsEnabledRef: { current: false },
          readReceiptGateRef: { current: new ReadReceiptGate() },
          setReadReceiptTick: vi.fn(),
          activeAttentionThreadIdsRef: { current: new Set<string>() },
          setThreadActiveAttention: vi.fn(),
        } as never,
        pending: {} as never,
        leaveDeletedThreadRef,
      });
      return null;
    }

    let controllerListener: ((ev: BrowserControllerEvent) => void) | null = null;
    bindControllerEvents({
      controller: {
        onEvent: (listener: (ev: BrowserControllerEvent) => void) => {
          controllerListener = listener;
        },
      },
      aggregator: agg,
      applyRemotePushToLocalCache: vi.fn(),
      clearConfirmedSubscriptionsForDevice: vi.fn(),
      clearValidatedAnchorsForDevice: vi.fn(),
      dropLiveGenerations: vi.fn(),
      flushPendingOfflineRevalidationsForDevice: vi.fn(),
      prewarmedPrRefs: new Set(),
      inFlightPrRefsPrewarm: new Set(),
      cachedRunners: [RUNNER],
      deviceConfigs: { handleRemotePush: vi.fn(), handleDevicePresence: vi.fn(), handleLinkClosed: vi.fn() },
      invalidateUsageProviderList: vi.fn(),
      liveThreads: { applyRemotePushResult: () => ({ snapshot: null, stale: false }) },
      emitLocal: vi.fn(),
      emit: (ev: NaraRuntimeEvent) => {
        emitEvent?.(ev);
      },
    } as never);

    act(() => {
      root!.render(<Harness />);
    });

    act(() => {
      controllerListener?.({
        type: 'remote-push',
        data: {
          deviceId: 'dev-1',
          channel: 'local-db:sessions:activity',
          payload: {
            sessionId: 's-long',
            phase: 'running',
            workingPhase: 'tool',
            compactDetail: 'Running build',
            attention: false,
          },
        },
      });
    });

    expect(
      filterThreads(threadsRef.current, {
        statusFilter: 'all',
        filters: { ...DEFAULT_THREAD_FILTERS, timeRange: '6h' },
        searchQuery: '',
        now: NOW,
      }).map((t) => t.sessionId),
    ).toEqual(['s-long', 's-idle']);
    expect(threadsRef.current.find((t) => t.sessionId === 's-long')).toMatchObject({
      updatedAt: NOW - 10 * HOUR,
      running: true,
      runningActivityAt: NOW,
    });

    vi.advanceTimersByTime(30_000);
    act(() => {
      controllerListener?.({
        type: 'remote-push',
        data: {
          deviceId: 'dev-1',
          channel: 'local-db:sessions:activity',
          payload: {
            sessionId: 's-long',
            phase: 'running',
            workingPhase: 'tool',
            compactDetail: 'Still building',
            attention: false,
          },
        },
      });
    });
    expect(threadsRef.current.find((t) => t.sessionId === 's-long')?.runningActivityAt).toBe(NOW + 30_000);

    vi.advanceTimersByTime(15_000);
    act(() => {
      controllerListener?.({
        type: 'remote-push',
        data: {
          deviceId: 'dev-1',
          channel: 'local-db:sessions:activity',
          payload: {
            sessionId: 's-long',
            phase: 'running',
            workingPhase: 'tool',
            compactDetail: 'Still building',
            attention: false,
          },
        },
      });
    });
    expect(threadsRef.current.find((t) => t.sessionId === 's-long')?.runningActivityAt).toBe(NOW + 30_000);

    const threadsBeforeDisconnect = threadsRef.current;
    act(() => {
      controllerListener?.({
        type: 'presence',
        data: {
          deviceId: 'dev-1',
          online: false,
          remoteControlEnabled: true,
        },
      });
    });
    expect(threadsRef.current).not.toBe(threadsBeforeDisconnect);
    expect(threadsRef.current.find((t) => t.sessionId === 's-long')).toMatchObject({
      executorOnline: false,
      running: false,
      updatedAt: NOW - 10 * HOUR,
    });
    expect(threadsRef.current.find((t) => t.sessionId === 's-long')?.runningActivityAt).toBeUndefined();
    expect(
      filterThreads(threadsRef.current, {
        statusFilter: 'all',
        filters: { ...DEFAULT_THREAD_FILTERS, timeRange: '6h' },
        searchQuery: '',
        now: NOW + 45_000,
      }).map((t) => t.sessionId),
    ).toEqual(['s-idle']);

    act(() => {
      controllerListener?.({
        type: 'remote-push',
        data: {
          deviceId: 'dev-1',
          channel: 'local-db:sessions:activity',
          payload: {
            sessionId: 's-long',
            phase: 'running',
            workingPhase: 'tool',
            compactDetail: 'Delayed after offline',
            lastActivityAtMs: NOW + 120_000,
            attention: false,
          },
        },
      });
    });
    expect(threadsRef.current.find((t) => t.sessionId === 's-long')).toMatchObject({
      executorOnline: false,
      running: false,
      updatedAt: NOW - 10 * HOUR,
    });
    expect(threadsRef.current.find((t) => t.sessionId === 's-long')?.runningActivityAt).toBeUndefined();
    expect(
      filterThreads(threadsRef.current, {
        statusFilter: 'all',
        filters: { ...DEFAULT_THREAD_FILTERS, timeRange: '6h' },
        searchQuery: '',
        now: NOW + 45_000,
      }).map((t) => t.sessionId),
    ).toEqual(['s-idle']);

    act(() => {
      controllerListener?.({
        type: 'remote-push',
        data: {
          deviceId: 'dev-1',
          channel: 'local-db:sessions:activity',
          payload: {
            sessionId: 's-long',
            phase: 'error',
            attention: true,
            lastActivityAtMs: NOW,
          },
        },
      });
    });
    expect(threadsRef.current.find((t) => t.sessionId === 's-long')?.runningActivityAt).toBeUndefined();
    expect(threadsRef.current.find((t) => t.sessionId === 's-long')?.updatedAt).toBe(NOW - 10 * HOUR);

    act(() => {
      controllerListener?.({
        type: 'presence',
        data: {
          deviceId: 'dev-1',
          online: true,
          remoteControlEnabled: true,
          becameConnectable: true,
        },
      });
    });
    expect(threadsRef.current.find((t) => t.sessionId === 's-long')).toMatchObject({
      executorOnline: true,
      running: false,
      updatedAt: NOW - 10 * HOUR,
    });
    expect(threadsRef.current.find((t) => t.sessionId === 's-long')?.runningActivityAt).toBeUndefined();

    act(() => {
      controllerListener?.({
        type: 'remote-push',
        data: {
          deviceId: 'dev-1',
          channel: 'local-db:sessions:activity',
          payload: {
            sessionId: 's-long',
            phase: 'running',
            workingPhase: 'tool',
            compactDetail: 'Reconnect replay without timestamp',
            attention: false,
          },
        },
      });
    });
    expect(threadsRef.current.find((t) => t.sessionId === 's-long')).toMatchObject({
      executorOnline: true,
      running: true,
    });
    expect(threadsRef.current.find((t) => t.sessionId === 's-long')?.runningActivityAt).toBeUndefined();

    act(() => {
      controllerListener?.({
        type: 'remote-push',
        data: {
          deviceId: 'dev-1',
          channel: 'local-db:sessions:activity',
          payload: {
            sessionId: 's-long',
            phase: 'running',
            workingPhase: 'responding',
            compactDetail: 'Fresh timestamped progress',
            lastActivityAtMs: NOW + 60_000,
            attention: false,
          },
        },
      });
    });
    expect(threadsRef.current.find((t) => t.sessionId === 's-long')).toMatchObject({
      executorOnline: true,
      running: true,
      runningActivityAt: NOW + 60_000,
    });

    act(() => {
      controllerListener?.({
        type: 'devices',
        data: {
          runners: [{ ...RUNNER, online: false }],
          directoryConfirmed: true,
          directoryComplete: true,
        },
      });
    });
    expect(threadsRef.current.find((t) => t.sessionId === 's-long')).toMatchObject({
      executorOnline: false,
      running: false,
    });
    expect(threadsRef.current.find((t) => t.sessionId === 's-long')?.runningActivityAt).toBeUndefined();

    act(() => {
      controllerListener?.({
        type: 'devices',
        data: {
          runners: [{ ...RUNNER, online: true, remoteControlEnabled: true }],
          directoryConfirmed: true,
          directoryComplete: true,
        },
      });
    });
    expect(threadsRef.current.find((t) => t.sessionId === 's-long')).toMatchObject({
      executorOnline: true,
      running: false,
    });
    expect(threadsRef.current.find((t) => t.sessionId === 's-long')?.runningActivityAt).toBeUndefined();

    const order = () =>
      filterThreads(threadsRef.current, {
        statusFilter: 'all',
        filters: DEFAULT_THREAD_FILTERS,
        searchQuery: '',
        now: NOW,
      }).map((t) => t.sessionId);
    const push = (channel: string, payload: Record<string, unknown>) =>
      act(() => {
        controllerListener?.({
          type: 'remote-push',
          data: { deviceId: 'dev-1', channel, payload: { sessionId: 's-long', ...payload } },
        });
      });
    const autoRun = { phase: 'running', lastActivityAtMs: NOW + 90_000, autoRunStartedAtMs: NOW };
    push('local-db:sessions:activity', autoRun);
    expect(threadsRef.current.find((t) => t.sessionId === 's-long')).toMatchObject({
      running: true,
      autoRunStartedAtMs: NOW,
    });
    expect(order()).toEqual(['s-idle', 's-long']);

    push('local-db:sessions:patched', { patch: { userSendAt: new Date(NOW + 95_000).toISOString() } });
    expect(order()).toEqual(['s-long', 's-idle']);

    push('local-db:sessions:activity', { phase: 'completed', attention: false });
    expect(threadsRef.current.find((t) => t.sessionId === 's-long')).not.toHaveProperty(
      'autoRunStartedAtMs',
    );

    push('local-db:sessions:activity', autoRun);
    act(() => {
      controllerListener?.({
        type: 'presence',
        data: { deviceId: 'dev-1', online: false, remoteControlEnabled: true },
      });
    });
    expect(threadsRef.current.find((t) => t.sessionId === 's-long')).not.toHaveProperty(
      'autoRunStartedAtMs',
    );

    act(() => {
      root?.unmount();
      root = null;
    });
  });

  it('displays runningActivityAt relative time in ThreadHoverCard only while running', () => {
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    const runningThread = makeThread({
      id: 'dev-1::s-long',
      sessionId: 's-long',
      running: true,
      updatedAt: NOW - 10 * HOUR,
      runningActivityAt: NOW - 15_000,
    });
    act(() => {
      root.render(
        <I18nProvider initialLocale="en">
          <ThreadHoverCard
            thread={runningThread}
            displayTitle="Long Run"
            anchor={{ top: 100, right: 260 }}
          />
        </I18nProvider>,
      );
    });
    expect(document.body.querySelector('.nara-thread-hover-time')?.textContent).toBe('just now');

    const idleThread = { ...runningThread, running: false };
    act(() => {
      root.render(
        <I18nProvider initialLocale="en">
          <ThreadHoverCard
            thread={idleThread}
            displayTitle="Long Run"
            anchor={{ top: 100, right: 260 }}
          />
        </I18nProvider>,
      );
    });
    expect(document.body.querySelector('.nara-thread-hover-time')?.textContent).toBe('10 hours ago');

    act(() => {
      root.unmount();
    });
  });

  it('applies presence online and offline updates synchronously before batched running activity pushes under real React state', async () => {
    let emitEvent: ((event: NaraRuntimeEvent) => void) | null = null;
    apiMocks.subscribeEvents.mockImplementation((listener) => {
      emitEvent = listener;
      return () => {
        emitEvent = null;
      };
    });

    const controller: ThreadControllerPort = {
      listDevices: vi.fn(async () => [RUNNER]),
      ensureLink: vi.fn(async () => undefined),
      subscribe: vi.fn(async () => undefined),
      invoke: vi.fn(async (_deviceId, channel) => {
        if (channel === 'local-db:sessions:list') {
          return [
            { id: 's-batch', title: 'Batched', status: 'active', updatedAt: NOW - 10 * HOUR, createdAt: NOW - 12 * HOUR },
          ];
        }
        return [];
      }),
    };
    const agg = new BrowserThreadAggregator(controller, () => Date.now());
    const initial = await agg.syncAll({ status: 'active' });
    agg.markExecutorOnline('dev-1', false);

    const storeApplyRemotePush = vi.fn();
    let latestThreads: UnifiedThread[] = [];

    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    function RealStateHarness() {
      const [threads, setThreads] = useState<UnifiedThread[]>(() =>
        initial.threads.map((t) => ({ ...t, executorOnline: false, running: false })),
      );
      const threadsRef = useRef<UnifiedThread[]>(threads);
      threadsRef.current = threads;
      latestThreads = threads;

      const [, setRunners] = useState<RunnerDevice[]>([RUNNER]);
      const [, setBuddies] = useState([]);
      const [, setSchedules] = useState([]);
      const [, setLiveOnlineDeviceIds] = useState<Set<string>>(() => new Set());
      const leaveDeletedThreadRef = useRef(vi.fn());
      const sharedRef = useRef({
        threadsRef,
        setThreads,
        buddiesRef: { current: [] },
        setBuddies,
        setRunners,
        runnersFreshRef: { current: true },
        setRunnersFreshTracked: vi.fn(),
        setRunnersDirectoryComplete: vi.fn(),
        setDeviceListState: vi.fn(),
        setScheduleListState: vi.fn(),
        directoryEvidenceEpochRef: { current: 0 },
        setSchedules,
        setSyncDiag: vi.fn(),
        setPresenceCheck: vi.fn(),
        setLiveOnlineDeviceIds,
        recentPresenceByDeviceRef: { current: new Map() },
        presenceEpochRef: { current: 0 },
        controllerStatusRef: { current: 'online' },
        diagSeqRef: { current: 1 },
        orcaRosterWorkerThreadIdsRef: { current: new Set<string>() },
        authScopeKeyRef: { current: 'global:u1:org1' },
        statusModeRef: { current: 'active' as const },
      });

      useRuntimeEvents({
        shared: sharedRef.current as never,
        store: {
          getTargetThreadId: () => null,
          applyRemotePush: storeApplyRemotePush,
        } as unknown as ThreadSessionStore,
        liveInteractionIds: new LiveInteractionIds(),
        unsentRetryTracker: {} as never,
        tRef: { current: (key) => key },
        threadTabsRef: { current: {} },
        setThreadTabsByThread: vi.fn(),
        session: {
          pendingSubscribeThreadIdRef: { current: null },
          applySessionModelFieldsToThread: vi.fn(),
        } as never,
        sync: {
          scheduleThreadsSync: vi.fn(),
          scheduleSchedulesSync: vi.fn(),
        } as never,
        notifications: {
          resolveThreadNotificationMeta: (id: string) => ({ title: id, url: `/threads/${id}` }),
          notificationTrackerRef: { current: new ThreadNotificationTracker(() => Date.now()) },
          getNotificationContext: () => ({
            enabled: false,
            permission: 'default' as const,
            tabLeadership: 'leader' as const,
            isVisible: true,
            hasFocus: true,
            viewedThreadId: null,
          }),
          handleOpenNotificationRef: { current: vi.fn() },
          notificationsEnabledRef: { current: false },
          readReceiptGateRef: { current: new ReadReceiptGate() },
          setReadReceiptTick: vi.fn(),
          activeAttentionThreadIdsRef: { current: new Set<string>() },
          setThreadActiveAttention: vi.fn(),
        } as never,
        pending: {} as never,
        leaveDeletedThreadRef,
      });
      return null;
    }

    let controllerListener: ((ev: BrowserControllerEvent) => void) | null = null;
    bindControllerEvents({
      controller: {
        onEvent: (listener: (ev: BrowserControllerEvent) => void) => {
          controllerListener = listener;
        },
      },
      aggregator: agg,
      applyRemotePushToLocalCache: vi.fn(),
      clearConfirmedSubscriptionsForDevice: vi.fn(),
      clearValidatedAnchorsForDevice: vi.fn(),
      dropLiveGenerations: vi.fn(),
      flushPendingOfflineRevalidationsForDevice: vi.fn(),
      prewarmedPrRefs: new Set(),
      inFlightPrRefsPrewarm: new Set(),
      cachedRunners: [RUNNER],
      deviceConfigs: { handleRemotePush: vi.fn(), handleDevicePresence: vi.fn(), handleLinkClosed: vi.fn() },
      invalidateUsageProviderList: vi.fn(),
      liveThreads: { applyRemotePushResult: () => ({ snapshot: null, stale: false }) },
      emitLocal: vi.fn(),
      emit: (ev: NaraRuntimeEvent) => {
        emitEvent?.(ev);
      },
    } as never);

    act(() => {
      root.render(<RealStateHarness />);
    });

    act(() => {
      controllerListener?.({
        type: 'presence',
        data: {
          deviceId: 'dev-1',
          online: true,
          remoteControlEnabled: true,
          becameConnectable: true,
        },
      });
      controllerListener?.({
        type: 'remote-push',
        data: {
          deviceId: 'dev-1',
          channel: 'local-db:sessions:activity',
          payload: {
            sessionId: 's-batch',
            phase: 'running',
            workingPhase: 'tool',
            compactDetail: 'Batched live run',
            lastActivityAtMs: NOW + 15_000,
            attention: false,
          },
        },
      });
    });

    expect(latestThreads.find((t) => t.sessionId === 's-batch')).toMatchObject({
      executorOnline: true,
      running: true,
      runningActivityAt: NOW + 15_000,
    });
    expect(storeApplyRemotePush).toHaveBeenCalledTimes(1);

    act(() => {
      controllerListener?.({
        type: 'remote-push',
        data: {
          deviceId: 'dev-1',
          channel: 'local-db:sessions:patched',
          payload: {
            sessionId: 's-batch',
            patch: { lastActivityAt: NOW - 1_000 },
          },
        },
      });
      controllerListener?.({
        type: 'presence',
        data: {
          deviceId: 'dev-1',
          online: false,
          remoteControlEnabled: true,
        },
      });
      controllerListener?.({
        type: 'remote-push',
        data: {
          deviceId: 'dev-1',
          channel: 'local-db:sessions:activity',
          payload: {
            sessionId: 's-batch',
            phase: 'running',
            workingPhase: 'tool',
            compactDetail: 'Batched stale run',
            lastActivityAtMs: NOW + 30_000,
            attention: false,
          },
        },
      });
    });

    expect(latestThreads.find((t) => t.sessionId === 's-batch')).toMatchObject({
      executorOnline: false,
      running: false,
      updatedAt: NOW - 1_000,
    });
    expect(latestThreads.find((t) => t.sessionId === 's-batch')?.runningActivityAt).toBeUndefined();
    expect(storeApplyRemotePush).toHaveBeenCalledTimes(2);

    act(() => {
      controllerListener?.({
        type: 'remote-push',
        data: {
          deviceId: 'dev-1',
          channel: 'local-db:sessions:patched',
          payload: {
            sessionId: 's-batch',
            patch: { lastActivityAt: NOW + 2_000 },
          },
        },
      });
      controllerListener?.({
        type: 'devices',
        data: {
          runners: [{ ...RUNNER, online: true, remoteControlEnabled: true }],
          directoryConfirmed: true,
          directoryComplete: true,
        },
      });
    });
    expect(latestThreads.find((t) => t.sessionId === 's-batch')).toMatchObject({
      executorOnline: true,
      running: false,
      updatedAt: NOW + 2_000,
    });

    act(() => {
      root.unmount();
    });
  });

  it('invalidates running progress baseline on link-closed and status disconnect and still re-renders React on in-place cache mutations', async () => {
    let emitEvent: ((event: NaraRuntimeEvent) => void) | null = null;
    apiMocks.subscribeEvents.mockImplementation((listener) => {
      emitEvent = listener;
      return () => {
        emitEvent = null;
      };
    });

    const controller: ThreadControllerPort = {
      listDevices: vi.fn(async () => [RUNNER]),
      ensureLink: vi.fn(async () => undefined),
      subscribe: vi.fn(async () => undefined),
      invoke: vi.fn(async (_deviceId, channel) => {
        if (channel === 'local-db:sessions:list') {
          return [
            { id: 's-link', title: 'Link Task', status: 'active', updatedAt: NOW - 10 * HOUR, createdAt: NOW - 12 * HOUR },
          ];
        }
        if (channel === 'maker:list-active') {
          return [
            {
              sessionId: 's-link',
              isTurnRunning: true,
              activityPhase: 'running',
              activityLastActivityAtMs: NOW - 10 * HOUR,
            },
          ];
        }
        return [];
      }),
    };
    const agg = new BrowserThreadAggregator(controller, () => Date.now());
    const initial = await agg.syncAll({ status: 'active' });

    let latestThreads: UnifiedThread[] = [];
    let renderCount = 0;

    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    function SharedCacheHarness() {
      renderCount += 1;
      const [threads, setThreads] = useState<UnifiedThread[]>(() => initial.threads);
      const threadsRef = useRef<UnifiedThread[]>(threads);
      threadsRef.current = threads;
      latestThreads = threads;

      const [, setRunners] = useState<RunnerDevice[]>([RUNNER]);
      const [, setBuddies] = useState([]);
      const [, setSchedules] = useState([]);
      const [, setLiveOnlineDeviceIds] = useState<Set<string>>(() => new Set());
      const leaveDeletedThreadRef = useRef(vi.fn());
      const sharedRef = useRef({
        threadsRef,
        setThreads,
        buddiesRef: { current: [] },
        setBuddies,
        setRunners,
        runnersFreshRef: { current: true },
        setRunnersFreshTracked: vi.fn(),
        setRunnersDirectoryComplete: vi.fn(),
        setDeviceListState: vi.fn(),
        setScheduleListState: vi.fn(),
        directoryEvidenceEpochRef: { current: 0 },
        setSchedules,
        setSyncDiag: vi.fn(),
        setPresenceCheck: vi.fn(),
        setLiveOnlineDeviceIds,
        recentPresenceByDeviceRef: { current: new Map() },
        presenceEpochRef: { current: 0 },
        controllerStatusRef: { current: 'online' },
        diagSeqRef: { current: 1 },
        orcaRosterWorkerThreadIdsRef: { current: new Set<string>() },
        authScopeKeyRef: { current: 'global:u1:org1' },
        statusModeRef: { current: 'active' as const },
      });

      useRuntimeEvents({
        shared: sharedRef.current as never,
        store: {
          getTargetThreadId: () => null,
          applyRemotePush: vi.fn(),
        } as unknown as ThreadSessionStore,
        liveInteractionIds: new LiveInteractionIds(),
        unsentRetryTracker: {} as never,
        tRef: { current: (key) => key },
        threadTabsRef: { current: {} },
        setThreadTabsByThread: vi.fn(),
        session: {
          pendingSubscribeThreadIdRef: { current: null },
          applySessionModelFieldsToThread: vi.fn(),
        } as never,
        sync: {
          scheduleThreadsSync: vi.fn(),
          scheduleSchedulesSync: vi.fn(),
        } as never,
        notifications: {
          resolveThreadNotificationMeta: (id: string) => ({ title: id, url: `/threads/${id}` }),
          notificationTrackerRef: { current: new ThreadNotificationTracker(() => Date.now()) },
          getNotificationContext: () => ({
            enabled: false,
            permission: 'default' as const,
            tabLeadership: 'leader' as const,
            isVisible: true,
            hasFocus: true,
            viewedThreadId: null,
          }),
          handleOpenNotificationRef: { current: vi.fn() },
          notificationsEnabledRef: { current: false },
          readReceiptGateRef: { current: new ReadReceiptGate() },
          setReadReceiptTick: vi.fn(),
          activeAttentionThreadIdsRef: { current: new Set<string>() },
          setThreadActiveAttention: vi.fn(),
        } as never,
        pending: {
          pendingCreationsRef: { current: {} },
          updatePendingCreations: vi.fn(),
        } as never,
        leaveDeletedThreadRef,
      });
      return null;
    }

    let controllerListener: ((ev: BrowserControllerEvent) => void) | null = null;
    bindControllerEvents({
      controller: {
        onEvent: (listener: (ev: BrowserControllerEvent) => void) => {
          controllerListener = listener;
        },
      },
      aggregator: agg,
      applyRemotePushToLocalCache: vi.fn(),
      clearConfirmedSubscriptionsForDevice: vi.fn(),
      clearValidatedAnchorsForDevice: vi.fn(),
      dropLiveGenerations: vi.fn(),
      flushPendingOfflineRevalidationsForDevice: vi.fn(),
      prewarmedPrRefs: new Set(),
      inFlightPrRefsPrewarm: new Set(),
      cachedRunners: [RUNNER],
      deviceConfigs: { handleRemotePush: vi.fn(), handleDevicePresence: vi.fn(), handleLinkClosed: vi.fn() },
      invalidateUsageProviderList: vi.fn(),
      liveThreads: { applyRemotePushResult: () => ({ snapshot: null, stale: false }) },
      emitLocal: vi.fn(),
      emit: (ev: NaraRuntimeEvent) => {
        emitEvent?.(ev);
      },
    } as never);

    act(() => {
      root.render(<SharedCacheHarness />);
    });

    act(() => {
      controllerListener?.({
        type: 'remote-push',
        data: {
          deviceId: 'dev-1',
          channel: 'local-db:sessions:activity',
          payload: {
            sessionId: 's-link',
            phase: 'running',
            workingPhase: 'thinking',
            compactDetail: 'Before link close',
            attention: false,
          },
        },
      });
    });
    expect(agg.getCachedThread('dev-1::s-link')?.runningActivityAt).toBe(NOW - 10 * HOUR);

    act(() => {
      controllerListener?.({
        type: 'link-closed',
        data: { deviceId: 'dev-1', payload: { reason: 'transport-timeout' } },
      });
    });

    vi.advanceTimersByTime(60_000);
    act(() => {
      controllerListener?.({
        type: 'remote-push',
        data: {
          deviceId: 'dev-1',
          channel: 'local-db:sessions:activity',
          payload: {
            sessionId: 's-link',
            phase: 'running',
            workingPhase: 'tool',
            compactDetail: 'Replay after transport reconnect',
            attention: false,
          },
        },
      });
    });
    expect(agg.getCachedThread('dev-1::s-link')?.runningActivityAt).toBe(NOW - 10 * HOUR);
    expect(latestThreads.find((t) => t.sessionId === 's-link')?.runningActivityAt).toBe(NOW - 10 * HOUR);

    const rendersBeforePatch = renderCount;
    const threadsBeforePatch = latestThreads;
    act(() => {
      controllerListener?.({
        type: 'remote-push',
        data: {
          deviceId: 'dev-1',
          channel: 'local-db:sessions:patched',
          payload: {
            sessionId: 's-link',
            patch: { lastActivityAt: NOW + 10_000 },
          },
        },
      });
    });
    expect(renderCount).toBeGreaterThan(rendersBeforePatch);
    expect(latestThreads).not.toBe(threadsBeforePatch);
    expect(latestThreads.find((t) => t.sessionId === 's-link')?.updatedAt).toBe(NOW + 10_000);

    const rendersBeforeMsg = renderCount;
    const threadsBeforeMsg = latestThreads;
    act(() => {
      controllerListener?.({
        type: 'remote-push',
        data: {
          deviceId: 'dev-1',
          channel: 'local-db:messages:created',
          payload: {
            sessionId: 's-link',
            message: { role: 'assistant', content: 'Fresh preview text' },
          },
        },
      });
    });
    expect(renderCount).toBeGreaterThan(rendersBeforeMsg);
    expect(latestThreads).not.toBe(threadsBeforeMsg);
    expect(latestThreads.find((t) => t.sessionId === 's-link')?.preview).toBe('Fresh preview text');

    act(() => {
      root.unmount();
    });
  });

  it('skips no-op and unknown historical completed pushes and coalesces rapid terminal activity bursts cleanly', async () => {
    let emitEvent: ((event: NaraRuntimeEvent) => void) | null = null;
    apiMocks.subscribeEvents.mockImplementation((listener) => {
      emitEvent = listener;
      return () => {
        emitEvent = null;
      };
    });

    const initialThreads = [
      makeThread({ id: 'dev-1::s-idle', sessionId: 's-idle', running: false }),
      makeThread({ id: 'dev-1::s-1', sessionId: 's-1', running: true }),
      makeThread({ id: 'dev-1::s-2', sessionId: 's-2', running: true }),
      makeThread({ id: 'dev-1::s-3', sessionId: 's-3', running: true }),
      makeThread({ id: 'dev-1::s-4', sessionId: 's-4', running: true }),
      makeThread({ id: 'dev-1::s-5', sessionId: 's-5', running: true }),
    ];
    const threadsRef = { current: initialThreads };
    const setThreads = vi.fn(
      (update: UnifiedThread[] | ((prev: UnifiedThread[]) => UnifiedThread[])) => {
        threadsRef.current = typeof update === 'function' ? update(threadsRef.current) : update;
      },
    );
    const setSyncDiag = vi.fn();
    const setThreadActiveAttention = vi.fn();
    const tracker = new ThreadNotificationTracker(() => Date.now());
    let renderCount = 0;
    let latestThreads: UnifiedThread[] = initialThreads;
    let rawSetThreads!: Dispatch<SetStateAction<UnifiedThread[]>>;
    const shared = {
      threadsRef,
      setThreads: null as unknown as Dispatch<SetStateAction<UnifiedThread[]>>,
      buddiesRef: { current: [] },
      setBuddies: vi.fn(),
      setRunners: vi.fn(),
      runnersFreshRef: { current: true },
      setRunnersFreshTracked: vi.fn(),
      setRunnersDirectoryComplete: vi.fn(),
      setDeviceListState: vi.fn(),
      setScheduleListState: vi.fn(),
      directoryEvidenceEpochRef: { current: 0 },
      setSchedules: vi.fn(),
      setSyncDiag,
      setPresenceCheck: vi.fn(),
      setLiveOnlineDeviceIds: vi.fn(),
      recentPresenceByDeviceRef: { current: new Map() },
      presenceEpochRef: { current: 0 },
      controllerStatusRef: { current: 'online' },
      diagSeqRef: { current: 1 },
      orcaRosterWorkerThreadIdsRef: { current: new Set<string>() },
      authScopeKeyRef: { current: 'global:u1:org1' },
      authRef: { current: { authenticated: true } },
      setAuth: vi.fn(),
      setAuthChecked: vi.fn(),
      setStatus: vi.fn(),
      setControllerStatus: vi.fn(),
      setAuthError: vi.fn(),
      setLastAuthTransition: vi.fn(),
      statusModeRef: { current: 'active' as const },
      deepLinkThreadRef: { current: null },
      setDeepLinkThread: vi.fn(),
      tabLeadershipRef: { current: 'leader' },
      setTabLeadership: vi.fn(),
      setLoadingStatusSwitch: vi.fn(),
    };

    const container = document.createElement('div');
    document.body.appendChild(container);
    const root: Root = createRoot(container);
    const storeApplyPush = vi.fn();

    function Harness() {
      const [threads, setThreadsState] = useState<UnifiedThread[]>(initialThreads);
      renderCount += 1;
      latestThreads = threads;
      rawSetThreads = setThreadsState;
      shared.setThreads = setThreads;
      setThreads.mockImplementation((update) => {
        setThreadsState(update);
      });
      const leaveDeletedThreadRef = useRef(vi.fn());
      useRuntimeEvents({
        shared: shared as never,
        store: {
          getTargetThreadId: () => null,
          applyRemotePush: storeApplyPush,
          reset: vi.fn(),
        } as unknown as ThreadSessionStore,
        liveInteractionIds: new LiveInteractionIds(),
        unsentRetryTracker: { clear: vi.fn() } as never,
        tRef: { current: (key) => key },
        threadTabsRef: { current: {} },
        setThreadTabsByThread: vi.fn(),
        session: {
          pendingSubscribeThreadIdRef: { current: null },
          applySessionModelFieldsToThread: vi.fn(),
          unsubscribeActiveThread: vi.fn(),
        } as never,
        sync: {
          scheduleThreadsSync: vi.fn(),
          scheduleSchedulesSync: vi.fn(),
          threadsSyncSeqRef: { current: 0 },
          liveSyncedStatusesRef: { current: new Set() },
          cleanSyncedStatusesRef: { current: new Set() },
          schedulesLiveSyncedRef: { current: true },
          resetScheduleSyncState: vi.fn(),
        } as never,
        notifications: {
          resolveThreadNotificationMeta: (id: string) => ({ title: id, url: `/threads/${id}` }),
          notificationTrackerRef: { current: tracker },
          getNotificationContext: () => ({
            enabled: false,
            permission: 'default' as const,
            tabLeadership: 'leader' as const,
            isVisible: true,
            hasFocus: true,
            viewedThreadId: null,
          }),
          handleOpenNotificationRef: { current: vi.fn() },
          notificationsEnabledRef: { current: false },
          readReceiptGateRef: { current: new ReadReceiptGate() },
          setReadReceiptTick: vi.fn(),
          activeAttentionThreadIdsRef: { current: new Set<string>() },
          setThreadActiveAttention,
        } as never,
        pending: { pendingCreationsRef: { current: {} }, clearAll: vi.fn() } as never,
        leaveDeletedThreadRef,
      });
      return null;
    }

    act(() => {
      root.render(<Harness />);
    });

    const idleRefBefore = latestThreads[0];
    const threadsArrayBefore = latestThreads;
    const rendersBeforeUnknown = renderCount;

    act(() => {
      emitEvent?.({
        type: 'remote-push',
        data: {
          deviceId: 'dev-1',
          channel: 'local-db:sessions:activity',
          payload: { sessionId: 's-unknown-historical', phase: 'completed', attention: false },
        },
      });
    });
    expect(tracker.trackedThreadCount).toBe(0);
    expect(setThreads).not.toHaveBeenCalled();
    expect(setSyncDiag).not.toHaveBeenCalled();
    expect(storeApplyPush).not.toHaveBeenCalled();
    expect(setThreadActiveAttention).toHaveBeenCalledWith('dev-1::s-unknown-historical', false);
    expect(renderCount).toBe(rendersBeforeUnknown);

    setThreadActiveAttention.mockClear();
    act(() => {
      emitEvent?.({
        type: 'remote-push',
        data: {
          deviceId: 'dev-1',
          channel: 'local-db:sessions:activity',
          payload: { sessionId: 's-unknown-no-attention', phase: 'completed' },
        },
      });
    });
    expect(tracker.trackedThreadCount).toBe(0);
    expect(setThreadActiveAttention).not.toHaveBeenCalled();

    const rendersBeforeIdleNoop = renderCount;
    act(() => {
      emitEvent?.({
        type: 'remote-push',
        data: {
          deviceId: 'dev-1',
          channel: 'local-db:sessions:activity',
          payload: { sessionId: 's-idle', phase: 'completed', attention: false },
        },
      });
    });
    expect(latestThreads).toBe(threadsArrayBefore);
    expect(latestThreads[0]).toBe(idleRefBefore);
    expect(renderCount).toBe(rendersBeforeIdleNoop);
    expect(setSyncDiag).not.toHaveBeenCalled();

    vi.advanceTimersByTime(60);
    act(() => {
      rawSetThreads((prev) =>
        prev.map((t) => (t.sessionId === 's-idle' ? { ...t, running: true } : t)),
      );
      emitEvent?.({
        type: 'remote-push',
        data: {
          deviceId: 'dev-1',
          channel: 'local-db:sessions:activity',
          payload: { sessionId: 's-idle', phase: 'completed', attention: false },
        },
      });
    });
    expect(latestThreads.find((t) => t.sessionId === 's-idle')?.running).toBe(false);
    threadsRef.current = latestThreads;

    vi.advanceTimersByTime(60);
    setThreads.mockClear();
    storeApplyPush.mockClear();

    act(() => {
      for (const sid of ['s-1', 's-2', 's-3', 's-4', 's-5']) {
        emitEvent?.({
          type: 'remote-push',
          data: {
            deviceId: 'dev-1',
            channel: 'local-db:sessions:activity',
            payload: { sessionId: sid, phase: 'completed', attention: false },
          },
        });
      }
    });
    expect(storeApplyPush).toHaveBeenCalledTimes(5);
    expect(setThreads).toHaveBeenCalledTimes(2);
    expect(latestThreads.find((t) => t.sessionId === 's-1')?.running).toBe(false);
    expect(latestThreads.find((t) => t.sessionId === 's-2')?.running).toBe(false);
    expect(latestThreads.find((t) => t.sessionId === 's-3')?.running).toBe(true);
    expect(latestThreads.find((t) => t.sessionId === 's-5')?.running).toBe(true);

    act(() => {
      vi.advanceTimersByTime(100);
    });
    expect(storeApplyPush).toHaveBeenCalledTimes(5);
    expect(setThreads).toHaveBeenCalledTimes(3);
    expect(latestThreads.find((t) => t.sessionId === 's-3')?.running).toBe(false);
    expect(latestThreads.find((t) => t.sessionId === 's-4')?.running).toBe(false);
    expect(latestThreads.find((t) => t.sessionId === 's-5')?.running).toBe(false);

    act(() => {
      for (const sid of ['s-1', 's-2', 's-3']) {
        emitEvent?.({
          type: 'remote-push',
          data: {
            deviceId: 'dev-1',
            channel: 'local-db:sessions:activity',
            payload: { sessionId: sid, phase: 'running', attention: false },
          },
        });
      }
    });
    expect(latestThreads.find((t) => t.sessionId === 's-3')?.running).toBe(true);

    act(() => {
      for (const sid of ['s-1', 's-2', 's-3']) {
        emitEvent?.({
          type: 'remote-push',
          data: {
            deviceId: 'dev-1',
            channel: 'local-db:sessions:activity',
            payload: { sessionId: sid, phase: 'completed', attention: false },
          },
        });
      }
      emitEvent?.({
        type: 'remote-push',
        data: {
          deviceId: 'dev-1',
          channel: 'local-db:sessions:activity',
          payload: { sessionId: 's-3', phase: 'running', attention: false },
        },
      });
    });
    expect(latestThreads.find((t) => t.sessionId === 's-3')?.running).toBe(true);

    act(() => {
      vi.advanceTimersByTime(200);
    });
    expect(latestThreads.find((t) => t.sessionId === 's-3')?.running).toBe(true);

    shared.authRef.current = {
      authenticated: true,
      region: 'global',
      user: { id: 'u1', orgId: 'org1' },
    } as never;
    shared.authScopeKeyRef.current = 'global:u1:org1';
    setThreadActiveAttention.mockClear();
    act(() => {
      for (const sid of ['s-1', 's-2', 's-3']) {
        emitEvent?.({
          type: 'remote-push',
          data: {
            deviceId: 'dev-1',
            channel: 'local-db:sessions:activity',
            payload: { sessionId: sid, phase: 'completed', attention: true },
          },
        });
      }
    });
    setThreadActiveAttention.mockClear();
    act(() => {
      emitEvent?.({
        type: 'auth',
        data: {
          authenticated: true,
          region: 'global',
          user: { id: 'u1', orgId: 'org2' },
        } as never,
      });
      vi.advanceTimersByTime(200);
    });
    expect(setThreadActiveAttention).not.toHaveBeenCalled();

    act(() => {
      root.unmount();
    });
  });
});
