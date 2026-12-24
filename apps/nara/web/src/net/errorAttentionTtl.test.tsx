// @vitest-environment jsdom
import { act, useRef } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { SESSION_ERROR_ATTENTION_TTL_MS } from '@cindy/maker-shared/session-activity';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { RunnerDevice, UnifiedThread } from '../types';
import { BrowserThreadAggregator, type ThreadControllerPort } from './threads';
import { createThreadAggregatorContext } from './threadAggregator/state';
import { applyRemotePush } from './threadAggregator/remotePush';
import { decodeRemotePush } from './remoteEvents';
import { bindControllerEvents, bindTabLeadershipEvents } from './runtime/wiring';
import type { BrowserControllerEvent, NaraRuntimeEvent } from './runtimeContract';
import { LiveInteractionIds } from '../threadMarkRead';
import { ThreadNotificationTracker } from '../pwa';
import { ReadReceiptGate } from '../readReceipt';
import type { ThreadSessionStore } from '../threadSessionStore';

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

const RUNNER: RunnerDevice = {
  deviceId: 'dev-1',
  name: 'Mac',
  online: true,
  remoteControlEnabled: true,
  busy: false,
  platform: 'darwin',
  appVersion: '1.0.0',
  lastSeenAt: 0,
  transport: 'device-link',
  path: null,
  rttMs: 10,
  linked: true,
  isSelf: false,
};

function createHarness(opts?: {
  sessions?: Record<string, unknown>[];
  active?: Record<string, unknown>[];
  onListActive?: () => Promise<Record<string, unknown>[]>;
  onExpired?: (threadIds: string[]) => void;
}) {
  const state = {
    sessions: opts?.sessions ?? [{ id: 's1', title: 'Task 1', status: 'active', updatedAt: '2026-01-01T00:00:00.000Z' }],
    active: opts?.active ?? [],
    onListActive: opts?.onListActive,
  };
  const expiredCalls: string[][] = [];
  const controller: ThreadControllerPort = {
    listDevices: async () => [RUNNER],
    ensureLink: async () => undefined,
    subscribe: async () => undefined,
    invoke: async <T,>(_deviceId: string, channel: string): Promise<T> => {
      if (channel === 'local-db:sessions:list') return state.sessions as T;
      if (channel === 'maker:list-active') {
        return (state.onListActive ? await state.onListActive() : state.active) as T;
      }
      if (channel === 'local-db:bots:list') return [] as T;
      return [] as T;
    },
  };
  const agg = new BrowserThreadAggregator(controller, undefined, {
    onErrorAttentionExpired: (ids) => {
      expiredCalls.push(ids);
      opts?.onExpired?.(ids);
    },
  });
  return { agg, state, expiredCalls };
}

function makeThread(overrides: Partial<UnifiedThread> = {}): UnifiedThread {
  return {
    id: 'dev-1::s1',
    sessionId: 's1',
    executorId: 'dev-1',
    executorName: 'Mac',
    executorOnline: true,
    title: 'Task 1',
    preview: null,
    workingDir: '/repo',
    projectDir: '/repo',
    projectName: 'repo',
    agentKind: 'codex',
    model: null,
    source: 'desktop',
    status: 'active',
    pinned: false,
    running: false,
    needsYou: false,
    waitingOn: 'none',
    pendingInteractionCount: 0,
    createdAt: Date.parse('2026-01-01T00:00:00.000Z'),
    updatedAt: Date.parse('2026-01-01T00:00:00.000Z'),
    ...overrides,
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

describe('ordinary task error attention 4-hour TTL', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-06-01T12:00:00.000Z'));
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    apiMocks.subscribeEvents.mockReset();
  });

  afterEach(() => {
    vi.useRealTimers();
    document.body.innerHTML = '';
  });

  it('ignores expired activityLastActivityAtMs on sync and preserves schedule waitingOn for snoozed threads', async () => {
    const now = Date.now();
    const h = createHarness({
      sessions: [
        { id: 's-expired', title: 'Expired', status: 'active', updatedAt: new Date(now).toISOString() },
        {
          id: 's-snoozed',
          title: 'Snoozed',
          status: 'active',
          snoozedUntil: new Date(now + 8 * 60 * 60 * 1_000).toISOString(),
          snoozedAt: new Date(now - 1_000).toISOString(),
          updatedAt: new Date(now).toISOString(),
        },
        { id: 's-fresh', title: 'Fresh', status: 'active', updatedAt: new Date(now).toISOString() },
      ],
      active: [
        {
          sessionId: 's-expired',
          isTurnRunning: false,
          activityPhase: 'error',
          activityAttention: true,
          activityLastActivityAtMs: now - SESSION_ERROR_ATTENTION_TTL_MS,
        },
        {
          sessionId: 's-snoozed',
          isTurnRunning: false,
          activityPhase: 'error',
          activityAttention: true,
          activityLastActivityAtMs: now - SESSION_ERROR_ATTENTION_TTL_MS - 60_000,
        },
        {
          sessionId: 's-fresh',
          isTurnRunning: false,
          activityPhase: 'error',
          activityAttention: true,
          activityLastActivityAtMs: now - SESSION_ERROR_ATTENTION_TTL_MS + 30_000,
        },
      ],
    });

    await h.agg.syncAll();

    expect(h.agg.getCachedThread('dev-1::s-expired')).toMatchObject({
      needsYou: false,
      unreadAttention: false,
      pendingInteractionCount: 0,
      waitingOn: 'none',
    });
    expect(h.agg.getCachedThread('dev-1::s-snoozed')).toMatchObject({
      needsYou: false,
      unreadAttention: false,
      pendingInteractionCount: 0,
      waitingOn: 'schedule',
    });
    expect(h.agg.getCachedThread('dev-1::s-fresh')).toMatchObject({
      needsYou: true,
      unreadAttention: true,
      pendingInteractionCount: 1,
      waitingOn: 'user',
    });

    vi.advanceTimersByTime(30_000);
    expect(h.agg.getCachedThread('dev-1::s-fresh')).toMatchObject({
      needsYou: false,
      unreadAttention: false,
      pendingInteractionCount: 0,
      waitingOn: 'none',
    });
    expect(h.expiredCalls).toEqual([['dev-1::s-fresh']]);
  });

  it('expires an active lastActivityAtMs push past 4 hours, clamps future timestamps, and refreshes on newer error push', async () => {
    const now = Date.now();
    const h = createHarness({
      sessions: [
        { id: 's1', title: 'One', status: 'active', updatedAt: new Date(now).toISOString() },
        { id: 's-future', title: 'Future', status: 'active', updatedAt: new Date(now).toISOString() },
      ],
    });
    await h.agg.syncAll();

    const firstOccurredAt = now - SESSION_ERROR_ATTENTION_TTL_MS + 60_000;
    h.agg.applyRemotePush('dev-1', 'local-db:sessions:activity', {
      sessionId: 's1',
      phase: 'error',
      attention: true,
      lastActivityAtMs: firstOccurredAt,
    });
    h.agg.applyRemotePush('dev-1', 'local-db:sessions:activity', {
      sessionId: 's-future',
      phase: 'error',
      attention: true,
      lastActivityAtMs: now + 5 * 60 * 60 * 1_000,
    });

    vi.advanceTimersByTime(30_000);
    const refreshedOccurredAt = Date.now();
    h.agg.applyRemotePush('dev-1', 'local-db:sessions:activity', {
      sessionId: 's1',
      phase: 'error',
      attention: true,
      lastActivityAtMs: refreshedOccurredAt,
    });

    vi.advanceTimersByTime(60_000);
    expect(h.agg.getCachedThread('dev-1::s1')).toMatchObject({
      needsYou: true,
      unreadAttention: true,
      pendingInteractionCount: 1,
    });

    vi.advanceTimersByTime(SESSION_ERROR_ATTENTION_TTL_MS - 90_000 - 1);
    expect(h.agg.getCachedThread('dev-1::s-future')?.needsYou).toBe(true);

    vi.advanceTimersByTime(1);
    expect(h.agg.getCachedThread('dev-1::s-future')).toMatchObject({
      needsYou: false,
      unreadAttention: false,
      pendingInteractionCount: 0,
    });
    expect(h.agg.getCachedThread('dev-1::s1')?.needsYou).toBe(true);

    vi.advanceTimersByTime(30_000);
    expect(h.agg.getCachedThread('dev-1::s1')).toMatchObject({
      needsYou: false,
      unreadAttention: false,
      pendingInteractionCount: 0,
    });
    expect(h.expiredCalls).toEqual([['dev-1::s-future'], ['dev-1::s1']]);

    h.agg.applyRemotePush('dev-1', 'local-db:sessions:activity', {
      sessionId: 's1',
      phase: 'error',
      attention: true,
      lastActivityAtMs: refreshedOccurredAt,
    });
    expect(h.agg.getCachedThread('dev-1::s1')).toMatchObject({
      needsYou: false,
      unreadAttention: false,
      pendingInteractionCount: 0,
    });
  });

  it('reconciles legacy hosts omitting lastActivityAtMs and resists replay after expiry', async () => {
    const start = Date.now();
    const h = createHarness({
      sessions: [
        {
          id: 's-legacy',
          title: 'Legacy',
          status: 'active',
          activeTurnStartedAt: start - 1_000,
          lastTurnEndedAt: start,
          updatedAt: new Date(start).toISOString(),
        },
      ],
      active: [
        {
          sessionId: 's-legacy',
          isTurnRunning: false,
          activityPhase: 'error',
          activityAttention: true,
        },
      ],
    });
    await h.agg.syncAll();
    expect(h.agg.getCachedThread('dev-1::s-legacy')?.needsYou).toBe(true);

    vi.advanceTimersByTime(SESSION_ERROR_ATTENTION_TTL_MS - 1);
    await h.agg.syncAll();
    expect(h.agg.getCachedThread('dev-1::s-legacy')?.needsYou).toBe(true);

    vi.advanceTimersByTime(1);
    expect(h.agg.getCachedThread('dev-1::s-legacy')).toMatchObject({
      needsYou: false,
      unreadAttention: false,
      pendingInteractionCount: 0,
    });
    expect(h.agg.isErrorAttentionExpired('dev-1::s-legacy')).toBe(true);

    await h.agg.syncAll();
    h.agg.applyRemotePush('dev-1', 'local-db:sessions:activity', {
      sessionId: 's-legacy',
      phase: 'error',
      attention: true,
    });
    expect(h.agg.getCachedThread('dev-1::s-legacy')).toMatchObject({
      needsYou: false,
      unreadAttention: false,
      pendingInteractionCount: 0,
    });

    const newTurnEnd = Date.now();
    const newTurnStart = newTurnEnd - 500;
    h.agg.applyRemotePush('dev-1', 'local-db:sessions:patched', {
      sessionId: 's-legacy',
      patch: {
        activeTurnStartedAt: newTurnStart,
        lastTurnEndedAt: newTurnEnd,
      },
    });
    expect(h.agg.getCachedThread('dev-1::s-legacy')).toMatchObject({
      needsYou: true,
      unreadAttention: true,
      pendingInteractionCount: 1,
      waitingOn: 'user',
    });

    vi.advanceTimersByTime(SESSION_ERROR_ATTENTION_TTL_MS);
    expect(h.agg.getCachedThread('dev-1::s-legacy')?.needsYou).toBe(false);

    const thirdReceipt = Date.now() + 5_000;
    vi.setSystemTime(thirdReceipt);
    h.agg.applyRemotePush('dev-1', 'local-db:sessions:activity', {
      sessionId: 's-legacy',
      phase: 'error',
      attention: true,
    });
    expect(h.agg.getCachedThread('dev-1::s-legacy')?.needsYou).toBe(false);

    h.state.sessions = [
      {
        id: 's-legacy',
        title: 'Legacy',
        status: 'active',
        activeTurnStartedAt: thirdReceipt - 200,
        lastTurnEndedAt: thirdReceipt,
        updatedAt: new Date(thirdReceipt).toISOString(),
      },
    ];
    await h.agg.syncAll();
    expect(h.agg.getCachedThread('dev-1::s-legacy')).toMatchObject({
      needsYou: true,
      unreadAttention: true,
      pendingInteractionCount: 1,
    });
  });

  it('exempts pending interactions, failed worktrees, Buddy threads, and completed unread attention', async () => {
    const now = Date.now();
    const expiredAt = now - SESSION_ERROR_ATTENTION_TTL_MS - 1_000;
    const h = createHarness({
      sessions: [
        { id: 's-live-int', title: 'Live interaction', status: 'active', updatedAt: new Date(now).toISOString() },
        { id: 's-synth-int', title: 'Synth interaction', status: 'active', updatedAt: new Date(now).toISOString() },
        { id: 's-approval', title: 'Approval count', status: 'active', updatedAt: new Date(now).toISOString() },
        { id: 's-worktree', title: 'Failed worktree', status: 'active', updatedAt: new Date(now).toISOString() },
        { id: 's-bot-source', title: 'Buddy source', source: 'bot', status: 'active', updatedAt: new Date(now).toISOString() },
        {
          id: 's-bot-companion',
          title: 'Buddy companion',
          companion: { id: 'cindy' },
          status: 'active',
          updatedAt: new Date(now).toISOString(),
        },
        { id: 's-done', title: 'Completed', status: 'active', updatedAt: new Date(now).toISOString() },
      ],
      active: [
        {
          sessionId: 's-approval',
          isTurnRunning: false,
          activityPhase: 'error',
          activityAttention: true,
          pendingInteractionCount: 1,
          activityLastActivityAtMs: expiredAt,
        },
        {
          sessionId: 's-worktree',
          isTurnRunning: false,
          activityPhase: 'error',
          activityAttention: true,
          worktreeProvisioningStatus: 'failed',
          activityLastActivityAtMs: expiredAt,
        },
        {
          sessionId: 's-bot-source',
          isTurnRunning: false,
          activityPhase: 'error',
          activityAttention: true,
          activityLastActivityAtMs: expiredAt,
        },
        {
          sessionId: 's-bot-companion',
          isTurnRunning: false,
          activityPhase: 'error',
          activityAttention: true,
          activityLastActivityAtMs: expiredAt,
        },
        {
          sessionId: 's-done',
          isTurnRunning: false,
          activityPhase: 'completed',
          activityAttention: true,
          activityLastActivityAtMs: expiredAt,
        },
      ],
    });
    await h.agg.syncAll();
    expect(h.agg.getCachedThread('dev-1::s-worktree')?.unreadAttention).toBeUndefined();

    h.agg.applyRemotePush('dev-1', 'maker:interaction-request', {
      sessionId: 's-live-int',
      request: { requestId: 'req-1' },
    });
    h.agg.applyRemotePush('dev-1', 'local-db:sessions:activity', {
      sessionId: 's-live-int',
      phase: 'error',
      attention: true,
      lastActivityAtMs: expiredAt,
    });
    h.agg.applyRemotePush('dev-1', 'local-db:sessions:activity', {
      sessionId: 's-synth-int',
      phase: 'needs-interaction',
      attention: true,
    });
    h.agg.applyRemotePush('dev-1', 'local-db:sessions:activity', {
      sessionId: 's-synth-int',
      phase: 'error',
      attention: true,
      lastActivityAtMs: expiredAt,
    });
    h.agg.applyRemotePush('dev-1', 'local-db:sessions:activity', {
      sessionId: 's-worktree',
      phase: 'error',
      attention: true,
      lastActivityAtMs: expiredAt,
    });
    h.agg.applyRemotePush('dev-1', 'local-db:sessions:activity', {
      sessionId: 's-bot-source',
      phase: 'error',
      attention: true,
      lastActivityAtMs: now - 1_000,
    });

    vi.advanceTimersByTime(SESSION_ERROR_ATTENTION_TTL_MS * 2);

    for (const id of [
      'dev-1::s-live-int',
      'dev-1::s-synth-int',
      'dev-1::s-approval',
      'dev-1::s-worktree',
      'dev-1::s-bot-source',
      'dev-1::s-bot-companion',
      'dev-1::s-done',
    ]) {
      expect(h.agg.getCachedThread(id)?.needsYou, id).toBe(true);
    }
    expect(h.expiredCalls).toEqual([]);
  });

  it('reverts snoozed waitingOn to schedule when live error push timer expires', async () => {
    const now = Date.now();
    const h = createHarness({
      sessions: [
        {
          id: 's-snooze',
          title: 'Snoozed',
          status: 'active',
          snoozedUntil: new Date(now + 10 * 60 * 60 * 1_000).toISOString(),
          snoozedAt: new Date(now - 5_000).toISOString(),
          updatedAt: new Date(now).toISOString(),
        },
      ],
    });
    await h.agg.syncAll();
    expect(h.agg.getCachedThread('dev-1::s-snooze')?.waitingOn).toBe('schedule');

    h.agg.applyRemotePush('dev-1', 'local-db:sessions:activity', {
      sessionId: 's-snooze',
      phase: 'error',
      attention: true,
      lastActivityAtMs: now,
    });
    expect(h.agg.getCachedThread('dev-1::s-snooze')).toMatchObject({
      needsYou: true,
      unreadAttention: true,
      waitingOn: 'user',
    });

    vi.advanceTimersByTime(SESSION_ERROR_ATTENTION_TTL_MS);
    expect(h.agg.getCachedThread('dev-1::s-snooze')).toMatchObject({
      needsYou: false,
      unreadAttention: false,
      pendingInteractionCount: 0,
      waitingOn: 'schedule',
    });
  });

  it('preserves PR 391 in-flight list-active sequencing across ordinary and buddy error pushes', async () => {
    const now = Date.now();
    const listActive = deferred<Record<string, unknown>[]>();
    const h = createHarness({
      sessions: [
        { id: 's-ord-expired', title: 'Ord expired', status: 'active', updatedAt: new Date(now).toISOString() },
        { id: 's-ord-fresh', title: 'Ord fresh', status: 'active', updatedAt: new Date(now).toISOString() },
        { id: 's-buddy-old', title: 'Buddy', source: 'bot', status: 'active', updatedAt: new Date(now).toISOString() },
      ],
      onListActive: () => listActive.promise,
    });

    const syncPromise = h.agg.syncAll();
    await Promise.resolve();
    await Promise.resolve();

    h.agg.applyRemotePush('dev-1', 'local-db:sessions:activity', {
      sessionId: 's-ord-expired',
      phase: 'error',
      attention: true,
      lastActivityAtMs: now - SESSION_ERROR_ATTENTION_TTL_MS - 10_000,
    });
    h.agg.applyRemotePush('dev-1', 'local-db:sessions:activity', {
      sessionId: 's-ord-fresh',
      phase: 'error',
      attention: true,
      lastActivityAtMs: now - SESSION_ERROR_ATTENTION_TTL_MS + 15_000,
    });
    h.agg.applyRemotePush('dev-1', 'local-db:sessions:activity', {
      sessionId: 's-buddy-old',
      phase: 'error',
      attention: true,
      lastActivityAtMs: now - SESSION_ERROR_ATTENTION_TTL_MS - 10_000,
    });

    listActive.resolve([]);
    await syncPromise;

    expect(h.agg.getCachedThread('dev-1::s-ord-expired')).toMatchObject({
      needsYou: false,
      unreadAttention: false,
      pendingInteractionCount: 0,
    });
    expect(h.agg.getCachedThread('dev-1::s-ord-fresh')).toMatchObject({
      needsYou: true,
      unreadAttention: true,
      pendingInteractionCount: 1,
    });
    expect(h.agg.getCachedThread('dev-1::s-buddy-old')).toMatchObject({
      needsYou: true,
      unreadAttention: true,
      pendingInteractionCount: 1,
    });

    vi.advanceTimersByTime(15_000);
    expect(h.agg.getCachedThread('dev-1::s-ord-fresh')?.needsYou).toBe(false);
    expect(h.agg.getCachedThread('dev-1::s-buddy-old')?.needsYou).toBe(true);
  });

  it('cleans up pending expiry timers on clear push, prune, delete, removeRunner, clear, and dispose', async () => {
    const cases: Array<(h: ReturnType<typeof createHarness>) => Promise<void> | void> = [
      (h) => {
        h.agg.applyRemotePush('dev-1', 'local-db:sessions:activity', {
          sessionId: 's1',
          phase: 'error',
          attention: false,
        });
      },
      async (h) => {
        h.state.sessions = [];
        h.state.active = [];
        await h.agg.syncAll();
      },
      (h) => {
        h.agg.applyRemotePush('dev-1', 'local-db:sessions:patched', {
          sessionId: 's1',
          patch: { status: 'deleted' },
        });
      },
      (h) => {
        h.agg.removeRunner('dev-1');
      },
      (h) => {
        h.agg.clear();
      },
      (h) => {
        h.agg.dispose();
      },
    ];

    for (const cleanup of cases) {
      const h = createHarness();
      await h.agg.syncAll();
      h.agg.applyRemotePush('dev-1', 'local-db:sessions:activity', {
        sessionId: 's1',
        phase: 'error',
        attention: true,
        lastActivityAtMs: Date.now(),
      });
      expect(vi.getTimerCount()).toBe(1);
      await cleanup(h);
      expect(vi.getTimerCount()).toBe(0);
      vi.advanceTimersByTime(SESSION_ERROR_ATTENTION_TTL_MS);
      expect(h.expiredCalls).toEqual([]);
    }
  });

  it('clears thread state and active notification attention in useRuntimeEvents on expiry and expired push', async () => {
    const now = Date.now();
    let emitEvent: ((event: NaraRuntimeEvent) => void) | null = null;
    apiMocks.subscribeEvents.mockImplementation((listener) => {
      emitEvent = listener;
      return () => {
        emitEvent = null;
      };
    });
    const setThreadActiveAttention = vi.fn();
    const threadsRef = {
      current: [
        makeThread({
          id: 'dev-1::s1',
          sessionId: 's1',
          snoozedUntil: new Date(now + 10 * 60 * 60 * 1_000).toISOString(),
          snoozedAt: new Date(now - 5_000).toISOString(),
          waitingOn: 'schedule',
        }),
        makeThread({
          id: 'dev-1::s-buddy',
          sessionId: 's-buddy',
          isBuddyThread: true,
          source: 'bot',
        }),
      ],
    };
    const setThreads = vi.fn((update: UnifiedThread[] | ((prev: UnifiedThread[]) => UnifiedThread[])) => {
      threadsRef.current = typeof update === 'function' ? update(threadsRef.current) : update;
    });
    const shared = {
      threadsRef,
      setThreads,
      buddiesRef: { current: [] },
      setBuddies: vi.fn(),
      setSyncDiag: vi.fn(),
      diagSeqRef: { current: 1 },
      orcaRosterWorkerThreadIdsRef: { current: new Set<string>() },
      authScopeKeyRef: { current: 'global:u1:org1' },
      statusModeRef: { current: 'active' as const },
    };
    const notificationTracker = new ThreadNotificationTracker(() => Date.now());
    const readReceiptGate = new ReadReceiptGate();
    const liveInteractionIds = new LiveInteractionIds();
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
        liveInteractionIds,
        unsentRetryTracker: {} as never,
        tRef: { current: (key) => key },
        threadTabsRef: { current: {} },
        setThreadTabsByThread: vi.fn(),
        session: {} as never,
        sync: { scheduleThreadsSync: vi.fn() } as never,
        notifications: {
          resolveThreadNotificationMeta: (id: string) => ({ title: id, url: `/threads/${id}` }),
          notificationTrackerRef: { current: notificationTracker },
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
          readReceiptGateRef: { current: readReceiptGate },
          setReadReceiptTick: vi.fn(),
          activeAttentionThreadIdsRef: { current: new Set<string>() },
          setThreadActiveAttention,
        } as never,
        pending: {} as never,
        leaveDeletedThreadRef,
      });
      return null;
    }

    const h = createHarness({
      sessions: [
        {
          id: 's1',
          title: 'Task 1',
          status: 'active',
          snoozedUntil: new Date(now + 10 * 60 * 60 * 1_000).toISOString(),
          snoozedAt: new Date(now - 5_000).toISOString(),
          updatedAt: new Date(now).toISOString(),
        },
        {
          id: 's-buddy',
          title: 'Buddy',
          source: 'bot',
          status: 'active',
          updatedAt: new Date(now).toISOString(),
        },
      ],
      onExpired: (threadIds) => {
        act(() => {
          emitEvent?.({ type: 'thread-error-attention-expired', data: { threadIds } });
        });
      },
    });
    await h.agg.syncAll();

    let controllerListener: ((ev: BrowserControllerEvent) => void) | null = null;
    bindControllerEvents({
      controller: {
        onEvent: (listener: (ev: BrowserControllerEvent) => void) => {
          controllerListener = listener;
        },
      },
      aggregator: h.agg,
      applyRemotePushToLocalCache: vi.fn(),
      deviceConfigs: { handleRemotePush: vi.fn() },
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

    const occurredAt = now - SESSION_ERROR_ATTENTION_TTL_MS + 60_000;
    act(() => {
      controllerListener?.({
        type: 'remote-push',
        data: {
          deviceId: 'dev-1',
          channel: 'local-db:sessions:activity',
          payload: { sessionId: 's1', phase: 'error', attention: true, lastActivityAtMs: occurredAt },
        },
      });
      controllerListener?.({
        type: 'remote-push',
        data: {
          deviceId: 'dev-1',
          channel: 'local-db:sessions:activity',
          payload: {
            sessionId: 's-buddy',
            phase: 'error',
            attention: true,
            lastActivityAtMs: now - SESSION_ERROR_ATTENTION_TTL_MS - 10_000,
          },
        },
      });
    });

    expect(threadsRef.current.find((t) => t.id === 'dev-1::s1')).toMatchObject({
      needsYou: true,
      hasError: true,
      unreadAttention: true,
      waitingOn: 'user',
    });
    expect(threadsRef.current.find((t) => t.id === 'dev-1::s-buddy')).toMatchObject({
      needsYou: true,
      hasError: true,
      unreadAttention: true,
    });
    expect(setThreadActiveAttention).toHaveBeenCalledWith('dev-1::s1', true);

    setThreadActiveAttention.mockClear();
    vi.advanceTimersByTime(60_000);

    expect(threadsRef.current.find((t) => t.id === 'dev-1::s1')).toMatchObject({
      needsYou: false,
      unreadAttention: false,
      pendingInteractionCount: 0,
      waitingOn: 'schedule',
    });
    expect(threadsRef.current.find((t) => t.id === 'dev-1::s1')?.hasError).toBeUndefined();
    expect(setThreadActiveAttention).toHaveBeenCalledWith('dev-1::s1', false);

    setThreadActiveAttention.mockClear();
    act(() => {
      controllerListener?.({
        type: 'remote-push',
        data: {
          deviceId: 'dev-1',
          channel: 'local-db:sessions:activity',
          payload: { sessionId: 's1', phase: 'error', attention: true, lastActivityAtMs: occurredAt },
        },
      });
    });

    expect(threadsRef.current.find((t) => t.id === 'dev-1::s1')).toMatchObject({
      needsYou: false,
      unreadAttention: false,
      waitingOn: 'schedule',
    });
    expect(threadsRef.current.find((t) => t.id === 'dev-1::s1')?.hasError).toBeUndefined();
    expect(setThreadActiveAttention).not.toHaveBeenCalledWith('dev-1::s1', true);
    expect(setThreadActiveAttention).toHaveBeenCalledWith('dev-1::s1', false);

    act(() => {
      root!.unmount();
      root = null;
    });
  });

  it('replaces cached thread objects on expiry so shared listThreads references trigger setThreads', async () => {
    const now = Date.now();
    const h = createHarness({
      active: [
        {
          sessionId: 's1',
          isTurnRunning: false,
          activityPhase: 'error',
          activityAttention: true,
          activityLastActivityAtMs: now - SESSION_ERROR_ATTENTION_TTL_MS + 10_000,
        },
      ],
    });
    const res = await h.agg.syncAll();
    const syncedThread = res.threads[0]!;
    expect(syncedThread).toBe(h.agg.getCachedThread('dev-1::s1'));

    vi.advanceTimersByTime(10_000);

    expect(syncedThread.needsYou).toBe(true);
    expect(h.agg.getCachedThread('dev-1::s1')).not.toBe(syncedThread);
    expect(h.agg.getCachedThread('dev-1::s1')).toMatchObject({
      needsYou: false,
      unreadAttention: false,
      pendingInteractionCount: 0,
    });
  });

  it('drains overdue thread expiry when another thread updates its deadline', async () => {
    let clock = Date.parse('2026-06-01T12:00:00.000Z');
    const expiredCalls: string[][] = [];
    const controller: ThreadControllerPort = {
      listDevices: async () => [RUNNER],
      ensureLink: async () => undefined,
      subscribe: async () => undefined,
      invoke: async <T,>(_deviceId: string, channel: string): Promise<T> => {
        if (channel === 'local-db:sessions:list') {
          return [
            { id: 's-a', title: 'A', status: 'active', updatedAt: new Date(clock).toISOString() },
            { id: 's-b', title: 'B', status: 'active', updatedAt: new Date(clock).toISOString() },
          ] as T;
        }
        return [] as T;
      },
    };
    const agg = new BrowserThreadAggregator(controller, () => clock, {
      onErrorAttentionExpired: (ids) => expiredCalls.push(ids),
    });
    await agg.syncAll();

    agg.applyRemotePush('dev-1', 'local-db:sessions:activity', {
      sessionId: 's-a',
      phase: 'error',
      attention: true,
      lastActivityAtMs: clock,
    });

    clock += SESSION_ERROR_ATTENTION_TTL_MS + 5_000;
    agg.applyRemotePush('dev-1', 'local-db:sessions:activity', {
      sessionId: 's-b',
      phase: 'error',
      attention: true,
      lastActivityAtMs: clock,
    });

    vi.advanceTimersByTime(0);
    expect(agg.getCachedThread('dev-1::s-a')?.needsYou).toBe(false);
    expect(agg.getCachedThread('dev-1::s-b')?.needsYou).toBe(true);
    expect(expiredCalls).toEqual([['dev-1::s-a']]);
  });

  it('tracks expiry for uncached ordinary error badges and stops expiry after yielding leadership', () => {
    const now = Date.now();
    const h = createHarness();
    let onLeadershipChange: ((state: 'leader' | 'standby') => void) | null = null;
    bindTabLeadershipEvents({
      tabLeader: {
        onChange: (cb: (state: 'leader' | 'standby') => void) => {
          onLeadershipChange = cb;
        },
      },
      leadershipTerm: 0,
      hasCompletedInitialBootstrap: true,
      controller: {
        getStatusSnapshot: () => ({ status: 'online' }),
        stop: vi.fn().mockResolvedValue(undefined),
      },
      emitLocal: vi.fn(),
      clearBackgroundAuthRetry: vi.fn(),
      confirmedThreadSubscriptions: new Set(),
      inFlightThreadSubscribes: new Map(),
      releaseAllLeaderConfigRetainers: vi.fn(),
      inFlightListThreads: new Map(),
      prewarmedPrRefs: new Map(),
      inFlightPrRefsPrewarm: new Map(),
      inFlightProviderUsageReads: new Map(),
      inFlightUsageOverviewReads: new Map(),
      activeUsageReadControllers: new Set(),
      aggregator: h.agg,
    } as never);

    h.agg.applyRemotePush('dev-1', 'local-db:sessions:activity', {
      sessionId: 's-unlisted',
      phase: 'error',
      attention: true,
      lastActivityAtMs: now - SESSION_ERROR_ATTENTION_TTL_MS + 20_000,
    });
    vi.advanceTimersByTime(20_000);
    expect(h.expiredCalls).toEqual([['dev-1::s-unlisted']]);

    h.agg.applyRemotePush('dev-1', 'local-db:sessions:activity', {
      sessionId: 's-unlisted-2',
      phase: 'error',
      attention: true,
      lastActivityAtMs: Date.now(),
    });
    expect(vi.getTimerCount()).toBe(1);
    onLeadershipChange?.('standby');
    expect(vi.getTimerCount()).toBe(0);
    vi.advanceTimersByTime(SESSION_ERROR_ATTENTION_TTL_MS);
    expect(h.expiredCalls).toEqual([['dev-1::s-unlisted']]);
  });

  it('preserves legacy deadline across failed list-active reads and keeps newer patched turn times', async () => {
    const start = Date.now();
    let failActive = false;
    const listActive = deferred<Record<string, unknown>[]>();
    let holdActive = false;
    const h = createHarness({
      sessions: [
        {
          id: 's-legacy',
          title: 'Legacy',
          status: 'active',
          activeTurnStartedAt: start - 1_000,
          lastTurnEndedAt: start,
          updatedAt: new Date(start).toISOString(),
        },
      ],
      onListActive: async () => {
        if (failActive) throw new Error('timeout');
        if (holdActive) return listActive.promise;
        return [
          {
            sessionId: 's-legacy',
            isTurnRunning: false,
            activityPhase: 'error',
            activityAttention: true,
          },
        ];
      },
    });
    await h.agg.syncAll();
    vi.advanceTimersByTime(SESSION_ERROR_ATTENTION_TTL_MS);
    expect(h.agg.getCachedThread('dev-1::s-legacy')?.needsYou).toBe(false);

    failActive = true;
    await h.agg.syncAll();
    failActive = false;
    await h.agg.syncAll();
    expect(h.agg.getCachedThread('dev-1::s-legacy')?.needsYou).toBe(false);

    holdActive = true;
    const inFlight = h.agg.syncAll();
    await Promise.resolve();
    await Promise.resolve();
    const patchedTurnStart = Date.now() - 100;
    const patchedTurnEnd = Date.now();
    h.agg.applyRemotePush('dev-1', 'local-db:sessions:patched', {
      sessionId: 's-legacy',
      patch: { activeTurnStartedAt: patchedTurnStart, lastTurnEndedAt: patchedTurnEnd },
    });
    listActive.resolve([
      {
        sessionId: 's-legacy',
        isTurnRunning: false,
        activityPhase: 'error',
        activityAttention: true,
      },
    ]);
    await inFlight;
    expect(h.agg.getCachedThread('dev-1::s-legacy')?.needsYou).toBe(true);
  });

  it('strips lastActivityAtMs for exempt snapshot approvals, restores waitingOn on idle attention clear, and prevents timers after dispose', async () => {
    const now = Date.now();
    const expiredAt = now - SESSION_ERROR_ATTENTION_TTL_MS - 10_000;
    let emitEvent: ((event: NaraRuntimeEvent) => void) | null = null;
    apiMocks.subscribeEvents.mockImplementation((listener) => {
      emitEvent = listener;
      return () => {
        emitEvent = null;
      };
    });
    const h = createHarness({
      sessions: [
        { id: 's-approval', title: 'Approval', status: 'active', updatedAt: new Date(now).toISOString() },
        {
          id: 's-snooze',
          title: 'Snooze',
          status: 'active',
          snoozedUntil: new Date(now + 10 * 60 * 60 * 1_000).toISOString(),
          snoozedAt: new Date(now - 1_000).toISOString(),
          updatedAt: new Date(now).toISOString(),
        },
      ],
      active: [
        {
          sessionId: 's-approval',
          isTurnRunning: false,
          activityPhase: 'error',
          activityAttention: true,
          pendingInteractionCount: 1,
        },
      ],
    });
    const synced = await h.agg.syncAll();
    const threadsRef = { current: synced.threads };
    const setThreads = vi.fn((update: UnifiedThread[] | ((prev: UnifiedThread[]) => UnifiedThread[])) => {
      threadsRef.current = typeof update === 'function' ? update(threadsRef.current) : update;
    });
    const setThreadActiveAttention = vi.fn();
    let controllerListener: ((ev: BrowserControllerEvent) => void) | null = null;
    bindControllerEvents({
      controller: {
        onEvent: (listener: (ev: BrowserControllerEvent) => void) => {
          controllerListener = listener;
        },
      },
      aggregator: h.agg,
      applyRemotePushToLocalCache: vi.fn(),
      deviceConfigs: { handleRemotePush: vi.fn() },
      invalidateUsageProviderList: vi.fn(),
      liveThreads: { applyRemotePushResult: () => ({ snapshot: null, stale: false }) },
      emitLocal: vi.fn(),
      emit: (ev: NaraRuntimeEvent) => {
        emitEvent?.(ev);
      },
    } as never);

    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    function Harness() {
      const leaveDeletedThreadRef = useRef(vi.fn());
      useRuntimeEvents({
        shared: {
          threadsRef,
          setThreads,
          buddiesRef: { current: [] },
          setBuddies: vi.fn(),
          setSyncDiag: vi.fn(),
          diagSeqRef: { current: 1 },
          orcaRosterWorkerThreadIdsRef: { current: new Set<string>() },
          authScopeKeyRef: { current: 'global:u1:org1' },
          statusModeRef: { current: 'active' as const },
        } as never,
        store: { getTargetThreadId: () => null, applyRemotePush: vi.fn() } as unknown as ThreadSessionStore,
        liveInteractionIds: new LiveInteractionIds(),
        unsentRetryTracker: {} as never,
        tRef: { current: (key) => key },
        threadTabsRef: { current: {} },
        setThreadTabsByThread: vi.fn(),
        session: {} as never,
        sync: { scheduleThreadsSync: vi.fn() } as never,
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
          setThreadActiveAttention,
        } as never,
        pending: {} as never,
        leaveDeletedThreadRef,
      });
      return null;
    }

    act(() => {
      root.render(<Harness />);
    });
    act(() => {
      controllerListener?.({
        type: 'remote-push',
        data: {
          deviceId: 'dev-1',
          channel: 'local-db:sessions:activity',
          payload: { sessionId: 's-approval', phase: 'error', attention: true, lastActivityAtMs: now },
        },
      });
      controllerListener?.({
        type: 'remote-push',
        data: {
          deviceId: 'dev-1',
          channel: 'local-db:sessions:activity',
          payload: { sessionId: 's-approval', phase: 'error', attention: true, lastActivityAtMs: expiredAt },
        },
      });
      controllerListener?.({
        type: 'remote-push',
        data: {
          deviceId: 'dev-1',
          channel: 'local-db:sessions:activity',
          payload: { sessionId: 's-snooze', phase: 'error', attention: true, lastActivityAtMs: now },
        },
      });
      controllerListener?.({
        type: 'remote-push',
        data: {
          deviceId: 'dev-1',
          channel: 'local-db:sessions:activity',
          payload: { sessionId: 's-snooze', phase: 'idle', attention: false },
        },
      });
    });

    expect(threadsRef.current.find((t) => t.id === 'dev-1::s-approval')).toMatchObject({
      needsYou: true,
      pendingInteractionCount: 1,
    });
    expect(threadsRef.current.find((t) => t.id === 'dev-1::s-snooze')).toMatchObject({
      needsYou: false,
      waitingOn: 'schedule',
    });
    expect(setThreadActiveAttention).not.toHaveBeenCalledWith('dev-1::s-approval', false);

    act(() => {
      root.unmount();
    });

    const pendingActive = deferred<Record<string, unknown>[]>();
    const disposable = createHarness({ onListActive: () => pendingActive.promise });
    const pendingSync = disposable.agg.syncAll();
    await Promise.resolve();
    await Promise.resolve();
    disposable.agg.dispose();
    pendingActive.resolve([
      {
        sessionId: 's1',
        isTurnRunning: false,
        activityPhase: 'error',
        activityAttention: true,
        activityLastActivityAtMs: Date.now(),
      },
    ]);
    await pendingSync;
    expect(vi.getTimerCount()).toBe(0);
  });

  it('ignores older error replays, broadcasts expirations consumed on sync, retains legacy expiry across demotion, and reconciles unlisted legacy turn patches', async () => {
    let clock = Date.parse('2026-06-01T12:00:00.000Z');
    const expiredCalls: string[][] = [];
    const activeRows: Record<string, unknown>[] = [];
    const controller: ThreadControllerPort = {
      listDevices: async () => [RUNNER],
      ensureLink: async () => undefined,
      subscribe: async () => undefined,
      invoke: async <T,>(_deviceId: string, channel: string): Promise<T> => {
        if (channel === 'local-db:sessions:list') {
          return [{ id: 's1', title: 'Task', status: 'active', updatedAt: new Date(clock).toISOString() }] as T;
        }
        if (channel === 'maker:list-active') return activeRows as T;
        return [] as T;
      },
    };
    const agg = new BrowserThreadAggregator(controller, () => clock, {
      onErrorAttentionExpired: (ids) => expiredCalls.push(ids),
    });
    await agg.syncAll();

    agg.applyRemotePush('dev-1', 'local-db:sessions:activity', {
      sessionId: 's1',
      phase: 'error',
      attention: true,
      lastActivityAtMs: clock,
    });
    agg.applyRemotePush('dev-1', 'local-db:sessions:activity', {
      sessionId: 's1',
      phase: 'error',
      attention: true,
      lastActivityAtMs: clock - SESSION_ERROR_ATTENTION_TTL_MS - 1_000,
    });
    expect(agg.getCachedThread('dev-1::s1')?.needsYou).toBe(true);

    activeRows.push({
      sessionId: 's1',
      isTurnRunning: false,
      activityPhase: 'error',
      activityAttention: true,
      activityLastActivityAtMs: clock,
    });
    clock += SESSION_ERROR_ATTENTION_TTL_MS;
    await agg.syncAll();
    expect(agg.getCachedThread('dev-1::s1')?.needsYou).toBe(false);
    expect(expiredCalls).toEqual([['dev-1::s1']]);

    agg.applyRemotePush('dev-1', 'local-db:sessions:activity', {
      sessionId: 's-unlisted-legacy',
      phase: 'error',
      attention: true,
    });
    agg.suspendErrorAttentionExpiry();
    expect(vi.getTimerCount()).toBe(0);
    clock += SESSION_ERROR_ATTENTION_TTL_MS;
    expect(agg.isErrorAttentionExpired('dev-1::s-unlisted-legacy')).toBe(true);
    agg.applyRemotePush('dev-1', 'local-db:sessions:activity', {
      sessionId: 's-unlisted-legacy',
      phase: 'error',
      attention: true,
    });
    agg.applyRemotePush('dev-1', 'local-db:sessions:patched', {
      sessionId: 's-unlisted-legacy',
      patch: { activeTurnStartedAt: clock - 500, lastTurnEndedAt: clock },
    });
    expect(agg.isErrorAttentionExpired('dev-1::s-unlisted-legacy')).toBe(false);
  });

  it('resumes overdue and remaining pending expirations on leader re-election for offline runners while staying silent when demoted', async () => {
    const start = Date.now();
    const h = createHarness({
      sessions: [
        { id: 's-soon', title: 'Soon', status: 'active', updatedAt: new Date(start).toISOString() },
        { id: 's-later', title: 'Later', status: 'active', updatedAt: new Date(start).toISOString() },
      ],
    });
    await h.agg.syncAll();

    let onLeadershipChange: ((state: 'leader' | 'standby') => void) | null = null;
    bindTabLeadershipEvents({
      tabLeader: {
        onChange: (cb: (state: 'leader' | 'standby') => void) => {
          onLeadershipChange = cb;
        },
      },
      leadershipTerm: 0,
      hasCompletedInitialBootstrap: true,
      pendingLeaderSyncTabId: null,
      deferredLeaderConfirm: null,
      overflowRecoveryLeaderTabId: null,
      clearOverflowRecoveryRetry: vi.fn(),
      handlePromotedToLeader: vi.fn().mockResolvedValue(undefined),
      controller: {
        getStatusSnapshot: () => ({ status: 'online' }),
        stop: vi.fn().mockResolvedValue(undefined),
      },
      emitLocal: vi.fn(),
      clearBackgroundAuthRetry: vi.fn(),
      confirmedThreadSubscriptions: new Set(),
      inFlightThreadSubscribes: new Map(),
      releaseAllLeaderConfigRetainers: vi.fn(),
      inFlightListThreads: new Map(),
      prewarmedPrRefs: new Map(),
      inFlightPrRefsPrewarm: new Map(),
      inFlightProviderUsageReads: new Map(),
      inFlightUsageOverviewReads: new Map(),
      activeUsageReadControllers: new Set(),
      aggregator: h.agg,
    } as never);

    h.agg.applyRemotePush('dev-1', 'local-db:sessions:activity', {
      sessionId: 's-soon',
      phase: 'error',
      attention: true,
      lastActivityAtMs: start - SESSION_ERROR_ATTENTION_TTL_MS + 60_000,
    });
    h.agg.applyRemotePush('dev-1', 'local-db:sessions:activity', {
      sessionId: 's-later',
      phase: 'error',
      attention: true,
      lastActivityAtMs: start - SESSION_ERROR_ATTENTION_TTL_MS + 180_000,
    });
    h.agg.markExecutorOnline('dev-1', false);

    onLeadershipChange?.('standby');
    expect(vi.getTimerCount()).toBe(0);
    vi.advanceTimersByTime(90_000);
    expect(h.agg.expireStaleErrorAttention()).toEqual([]);
    expect(h.agg.getCachedThread('dev-1::s-soon')?.needsYou).toBe(true);
    expect(h.expiredCalls).toEqual([]);

    onLeadershipChange?.('leader');
    expect(h.agg.getCachedThread('dev-1::s-soon')?.needsYou).toBe(false);
    expect(h.agg.getCachedThread('dev-1::s-later')?.needsYou).toBe(true);
    expect(h.expiredCalls).toEqual([['dev-1::s-soon']]);
    expect(vi.getTimerCount()).toBe(1);

    vi.advanceTimersByTime(90_000);
    expect(h.agg.getCachedThread('dev-1::s-later')?.needsYou).toBe(false);
    expect(h.expiredCalls).toEqual([['dev-1::s-soon'], ['dev-1::s-later']]);
  });

  it('deletes threadTurnTimes for uncached threads when clearing their error deadline without dropping cached thread turn times', () => {
    const now = Date.now();
    const ctx = createThreadAggregatorContext(
      {
        listDevices: async () => [RUNNER],
        ensureLink: async () => undefined,
        subscribe: async () => undefined,
        invoke: async <T,>(): Promise<T> => [] as T,
      },
      () => now,
    );
    ctx.cache.set('dev-1::s-cached', makeThread({ id: 'dev-1::s-cached', sessionId: 's-cached' }));

    for (const sid of ['s-uncached', 's-cached']) {
      applyRemotePush(
        ctx,
        decodeRemotePush('dev-1', 'local-db:sessions:activity', {
          sessionId: sid,
          phase: 'error',
          attention: true,
        }),
      );
      applyRemotePush(
        ctx,
        decodeRemotePush('dev-1', 'local-db:sessions:patched', {
          sessionId: sid,
          patch: { activeTurnStartedAt: now - 1_000, lastTurnEndedAt: now },
        }),
      );
    }

    expect(ctx.threadTurnTimes.has('dev-1::s-uncached')).toBe(true);
    expect(ctx.threadTurnTimes.has('dev-1::s-cached')).toBe(true);

    applyRemotePush(
      ctx,
      decodeRemotePush('dev-1', 'local-db:sessions:activity', {
        sessionId: 's-uncached',
        phase: 'running',
      }),
    );
    applyRemotePush(
      ctx,
      decodeRemotePush('dev-1', 'local-db:sessions:activity', {
        sessionId: 's-cached',
        phase: 'running',
      }),
    );

    expect(ctx.errorAttentionDeadlines.has('dev-1::s-uncached')).toBe(false);
    expect(ctx.threadTurnTimes.has('dev-1::s-uncached')).toBe(false);
    expect(ctx.errorAttentionDeadlines.has('dev-1::s-cached')).toBe(false);
    expect(ctx.threadTurnTimes.has('dev-1::s-cached')).toBe(true);
  });

  it('retains expired legacy replay evidence across list-window eviction while wiping it on true deletion and runner removal', async () => {
    const start = Date.now();
    let sessions: Record<string, unknown>[] = [
      {
        id: 's-old',
        title: 'Old',
        status: 'active',
        activeTurnStartedAt: start - 1_000,
        lastTurnEndedAt: start,
        updatedAt: new Date(start).toISOString(),
      },
    ];
    let active: Record<string, unknown>[] = [
      {
        sessionId: 's-old',
        isTurnRunning: false,
        activityPhase: 'error',
        activityAttention: true,
      },
    ];
    const controller: ThreadControllerPort = {
      listDevices: async () => [RUNNER],
      ensureLink: async () => undefined,
      subscribe: async () => undefined,
      invoke: async <T,>(_deviceId: string, channel: string): Promise<T> => {
        if (channel === 'local-db:sessions:list') return sessions as T;
        if (channel === 'maker:list-active') return active as T;
        return [] as T;
      },
    };
    const agg = new BrowserThreadAggregator(controller);

    await agg.syncAll({ limitPerRunner: 1 });
    expect(agg.getCachedThread('dev-1::s-old')?.needsYou).toBe(true);

    vi.advanceTimersByTime(SESSION_ERROR_ATTENTION_TTL_MS);
    expect(agg.getCachedThread('dev-1::s-old')?.needsYou).toBe(false);

    sessions = [
      {
        id: 's-new',
        title: 'New',
        status: 'active',
        updatedAt: new Date(Date.now()).toISOString(),
      },
    ];
    await agg.syncAll({ limitPerRunner: 1 });
    expect(agg.getCachedThread('dev-1::s-old')).toBeUndefined();
    expect(agg.isErrorAttentionExpired('dev-1::s-old')).toBe(true);

    agg.applyRemotePush('dev-1', 'local-db:sessions:activity', {
      sessionId: 's-old',
      phase: 'error',
      attention: true,
    });
    expect(agg.isErrorAttentionExpired('dev-1::s-old')).toBe(true);

    sessions = [
      {
        id: 's-new',
        title: 'New',
        status: 'active',
        updatedAt: new Date(Date.now()).toISOString(),
      },
      {
        id: 's-old',
        title: 'Old',
        status: 'active',
        activeTurnStartedAt: start - 1_000,
        lastTurnEndedAt: start,
        updatedAt: new Date(start).toISOString(),
      },
    ];
    await agg.syncAll({ limitPerRunner: 2 });
    expect(agg.getCachedThread('dev-1::s-old')).toMatchObject({
      needsYou: false,
      unreadAttention: false,
      pendingInteractionCount: 0,
    });

    agg.applyRemotePush('dev-1', 'local-db:sessions:patched', {
      sessionId: 's-old',
      patch: { status: 'deleted' },
    });
    expect(agg.isErrorAttentionExpired('dev-1::s-old')).toBe(false);

    active = [
      {
        sessionId: 's-new',
        isTurnRunning: false,
        activityPhase: 'error',
        activityAttention: true,
      },
    ];
    sessions = [
      {
        id: 's-new',
        title: 'New',
        status: 'active',
        updatedAt: new Date(Date.now()).toISOString(),
      },
    ];
    await agg.syncAll({ limitPerRunner: 2 });
    vi.advanceTimersByTime(SESSION_ERROR_ATTENTION_TTL_MS);
    expect(agg.isErrorAttentionExpired('dev-1::s-new')).toBe(true);
    agg.removeRunner('dev-1');
    expect(agg.isErrorAttentionExpired('dev-1::s-new')).toBe(false);
  });
});
