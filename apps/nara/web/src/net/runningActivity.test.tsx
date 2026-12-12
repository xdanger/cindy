// @vitest-environment jsdom
import { act, useRef } from 'react';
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
        session: {} as never,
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
      prewarmedPrRefs: new Set(),
      inFlightPrRefsPrewarm: new Set(),
      cachedRunners: [RUNNER],
      deviceConfigs: { handleRemotePush: vi.fn(), handleDevicePresence: vi.fn() },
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
});
