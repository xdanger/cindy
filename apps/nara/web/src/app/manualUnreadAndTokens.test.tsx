// @vitest-environment jsdom
import { act, useRef, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  ClearThreadAttentionResult,
  MarkThreadUnreadResult,
  NaraRuntimeEvent,
} from '../net/runtimeContract';
import {
  READ_RECEIPT_DWELL_MS,
  ReadReceiptGate,
  UNCONFIRMED_CLEAR_RECONCILE_MS,
} from '../readReceipt';
import { buildThreadScheduleIndex } from '../schedules';
import { canMarkThreadRead, canMarkThreadUnread } from '../threadMarkRead';
import { observeActivityReadReceipt } from '../threadSessionStore';
import type { RunnerDevice, UnifiedThread } from '../types';

const apiMocks = vi.hoisted(() => {
  const listeners = new Set<(event: NaraRuntimeEvent) => void>();
  return {
    listeners,
    clearThreadAttention: vi.fn<
      (
        threadId: string,
        stillViewing?: () => boolean,
        expectedCompletionToken?: string | null,
      ) => Promise<ClearThreadAttentionResult>
    >(),
    markThreadUnread: vi.fn<(threadId: string) => Promise<MarkThreadUnreadResult>>(),
    subscribeEvents: vi.fn((listener: (event: NaraRuntimeEvent) => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    }),
    emitEvent: (event: NaraRuntimeEvent) => {
      for (const listener of [...listeners]) listener(event);
    },
  };
});

vi.mock('../api', () => ({
  api: apiMocks,
}));

import { usePrimaryReadReceiptsAndBadge } from './useAppNotifications';
import { useThreadActions, type UseThreadActionsParams } from './useThreadActions';

function makeRunner(overrides: Partial<RunnerDevice> = {}): RunnerDevice {
  return {
    deviceId: 'dev-1',
    name: 'Mac Studio',
    online: true,
    remoteControlEnabled: true,
    busy: false,
    platform: 'darwin',
    appVersion: '0.22.0',
    lastSeenAt: 1_000,
    transport: 'agent-net',
    path: 'direct',
    rttMs: 10,
    linked: true,
    isSelf: false,
    ...overrides,
  };
}

function makeThread(overrides: Partial<UnifiedThread> = {}): UnifiedThread {
  return {
    id: 'dev-1::s1',
    sessionId: 's1',
    executorId: 'dev-1',
    executorName: 'Mac Studio',
    executorOnline: true,
    title: 'Investigate sync race',
    preview: 'Fixed',
    workingDir: '/repo',
    projectDir: '/repo',
    projectName: 'repo',
    agentKind: 'codex',
    model: 'gpt-5',
    source: 'desktop',
    status: 'active',
    pinned: false,
    running: false,
    needsYou: false,
    unreadAttention: false,
    activityCompletionToken: null,
    messageCount: 4,
    waitingOn: 'none',
    pendingInteractionCount: 0,
    createdAt: 1_000,
    updatedAt: 2_000,
    ...overrides,
  };
}

describe('manual unread hold-while-viewed, completion tokens, and unsupported fallback', () => {
  let host: HTMLDivElement;
  let scroller: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.useFakeTimers();
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    apiMocks.listeners.clear();
    apiMocks.clearThreadAttention.mockReset();
    apiMocks.markThreadUnread.mockReset();
    Object.defineProperty(document, 'visibilityState', {
      value: 'visible',
      configurable: true,
    });
    vi.spyOn(document, 'hasFocus').mockReturnValue(true);
    host = document.createElement('div');
    scroller = document.createElement('div');
    scroller.className = 'nara-thread-scroll';
    Object.defineProperty(scroller, 'clientHeight', { value: 600, configurable: true });
    Object.defineProperty(scroller, 'scrollHeight', { value: 600, configurable: true });
    Object.defineProperty(scroller, 'scrollTop', { value: 0, configurable: true });
    document.body.appendChild(scroller);
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => root.unmount());
    scroller.remove();
    host.remove();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  function mountHarness(initial: {
    threads: UnifiedThread[];
    runners?: RunnerDevice[];
    viewedThreadId?: string | null;
    authScopeKey?: string;
  }) {
    const primaryGate = new ReadReceiptGate();
    const workerGate = new ReadReceiptGate();
    const scheduleThreadsSync = vi.fn();
    const setThreadActiveAttention = vi.fn();
    const onStaleReceipt = vi.fn();
    let latestActions!: ReturnType<typeof useThreadActions>;
    let latestThreads = initial.threads;
    let setThreadsExternal!: (
      updater: UnifiedThread[] | ((prev: UnifiedThread[]) => UnifiedThread[]),
    ) => void;
    let setViewedIdExternal!: (id: string | null) => void;
    let setRunnersExternal!: (next: RunnerDevice[]) => void;
    let setAuthScopeExternal!: (scope: string) => void;
    let bumpReadReceiptTickExternal!: () => void;

    function Harness() {
      const [threads, setThreadsState] = useState<UnifiedThread[]>(initial.threads);
      const [runners, setRunners] = useState<RunnerDevice[]>(initial.runners ?? [makeRunner()]);
      const [viewedThreadId, setViewedThreadId] = useState<string | null>(
        initial.viewedThreadId ?? initial.threads[0]?.id ?? null,
      );
      const [authScopeKey, setAuthScopeKey] = useState(initial.authScopeKey ?? 'scope-1');
      const [readReceiptTick, setReadReceiptTick] = useState(0);

      const authScopeKeyRef = useRef(authScopeKey);
      authScopeKeyRef.current = authScopeKey;
      const threadsRef = useRef(threads);
      threadsRef.current = threads;
      latestThreads = threads;
      const deepLinkThreadRef = useRef<UnifiedThread | null>(null);
      const leadPaneHiddenByCollabRef = useRef(false);
      const chatCoveredRef = useRef(false);
      const readReceiptGateRef = useRef(primaryGate);
      const workerReadReceiptGateRef = useRef(workerGate);
      const setThreads = (updater: UnifiedThread[] | ((prev: UnifiedThread[]) => UnifiedThread[])) => {
        setThreadsState((prev) => {
          const next = typeof updater === 'function' ? updater(prev) : updater;
          threadsRef.current = next;
          latestThreads = next;
          return next;
        });
      };

      setThreadsExternal = setThreads;
      setViewedIdExternal = setViewedThreadId;
      setRunnersExternal = setRunners;
      setAuthScopeExternal = setAuthScopeKey;
      bumpReadReceiptTickExternal = () => setReadReceiptTick((n) => n + 1);

      const shared = {
        authScopeKeyRef,
        authSessionGenRef: { current: 1 },
        statusModeRef: { current: 'active' as const },
        threadsRef,
        deepLinkThreadRef,
        leadPaneHiddenByCollabRef,
        buddiesRef: { current: [] },
        setThreads,
        setDeepLinkThread: vi.fn(),
        setBuddies: vi.fn(),
      };

      const notifications = {
        notificationsEnabled: false,
        notificationCapability: 'denied' as const,
        activeAttentionCount: 0,
        readReceiptGateRef,
        workerReadReceiptGateRef,
        readReceiptTick,
        setReadReceiptTick,
        getRouteChatThreadId: () => viewedThreadId,
        getViewedThreadId: () => viewedThreadId,
        setThreadActiveAttention,
      };

      usePrimaryReadReceiptsAndBadge({
        shared: shared as never,
        store: { historyLoadsInFlight: new Set<string>() } as never,
        routing: {
          route: viewedThreadId
            ? { kind: 'threads', statusMode: 'active', threadId: viewedThreadId }
            : { kind: 'threads', statusMode: 'active' },
          threadTabsByThread: {},
        } as never,
        session: {
          hasRenderedMessages: true,
          snapshot: {
            threadId: viewedThreadId,
            loadingMessages: false,
            historyLoadsRev: 0,
            freshHistoryThreadId: viewedThreadId,
            freshHistoryRev: 1,
          },
        } as never,
        notifications: notifications as never,
        bootstrapped: true,
        tabLeadership: 'leader',
        authenticated: true,
        chatCovered: false,
        chatCoveredRef,
        onStaleReceipt,
      });

      latestActions = useThreadActions({
        shared: shared as never,
        store: { getTargetThreadId: () => viewedThreadId } as never,
        prefs: { isMobile: false, setMobileDrawerOpen: vi.fn() } as never,
        routing: {
          routeRef: { current: { kind: 'threads', statusMode: 'active', threadId: viewedThreadId ?? undefined } },
          threadTabsRef: { current: {} },
          fragmentScrollCleanupRef: { current: null },
          updateThreadTabs: vi.fn(),
          navigate: vi.fn(),
        } as never,
        routeActions: { leaveActiveThread: vi.fn() } as never,
        session: { openThread: vi.fn(), handleLoadOlderMessages: vi.fn() } as never,
        sync: { scheduleThreadsSync, scheduleSchedulesSync: vi.fn() } as never,
        pendingState: {
          pendingCreationsRef: { current: {} },
          setNewThreadOpen: vi.fn(),
          setNewThreadExecutorId: vi.fn(),
          setNewThreadWorkingDir: vi.fn(),
        } as never,
        pendingActions: { handleThreadCreated: vi.fn() } as never,
        orca: {
          activeLeadWorkerThreads: [],
          sidebarThreads: threads,
          orcaTeam: { workers: [] },
        } as never,
        notifications,
        authScopeKey,
        threadDraftScope: authScopeKey,
        threads,
        deepLinkThread: null,
        activeBuddy: null,
        activeThread: threads.find((th) => th.id === viewedThreadId) ?? null,
        threadById: new Map(threads.map((th) => [th.id, th])),
        runners,
        scheduleIndex: buildThreadScheduleIndex([]),
        setActiveAnnouncementSlug: vi.fn(),
        t: (key) => key,
        tp: (_count, one) => one,
      } as unknown as UseThreadActionsParams);

      return null;
    }

    act(() => root.render(<Harness />));
    return {
      primaryGate,
      workerGate,
      scheduleThreadsSync,
      setThreadActiveAttention,
      onStaleReceipt,
      getActions: () => latestActions,
      getThreads: () => latestThreads,
      setThreads: (updater: UnifiedThread[] | ((prev: UnifiedThread[]) => UnifiedThread[])) =>
        act(() => setThreadsExternal(updater)),
      setViewedId: (id: string | null) => act(() => setViewedIdExternal(id)),
      setRunners: (next: RunnerDevice[]) => act(() => setRunnersExternal(next)),
      setAuthScope: (scope: string) => act(() => setAuthScopeExternal(scope)),
      bumpTick: () => act(() => bumpReadReceiptTickExternal()),
    };
  }

  it('holds manual unread while viewing the open thread and clears with its completion token on revisit', async () => {
    const threadA = makeThread({ id: 'dev-1::s1', sessionId: 's1' });
    const threadB = makeThread({ id: 'dev-1::s2', sessionId: 's2', title: 'Second task' });
    apiMocks.clearThreadAttention.mockResolvedValue(true);
    apiMocks.markThreadUnread.mockResolvedValue({
      marked: true,
      completionToken: 'manual:visit-1',
    });

    const h = mountHarness({ threads: [threadA, threadB], viewedThreadId: threadA.id });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(READ_RECEIPT_DWELL_MS + 50);
    });
    expect(apiMocks.clearThreadAttention).toHaveBeenCalledTimes(1);
    apiMocks.clearThreadAttention.mockClear();

    await act(async () => {
      await h.getActions().handleMarkThreadUnread(threadA);
    });

    expect(h.getThreads()[0]?.unreadAttention).toBe(true);
    expect(h.getThreads()[0]?.needsYou).toBe(true);
    expect(h.getThreads()[0]?.activityCompletionToken).toBe('manual:visit-1');
    expect(h.primaryGate.isManualUnreadHeld(threadA.id)).toBe(true);

    expect(
      observeActivityReadReceipt(
        h.primaryGate,
        threadA.id,
        'completed',
        true,
        'manual:visit-1',
      ),
    ).toBe(false);
    h.bumpTick();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(READ_RECEIPT_DWELL_MS + 200);
    });
    expect(apiMocks.clearThreadAttention).not.toHaveBeenCalled();

    h.setViewedId(threadB.id);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(READ_RECEIPT_DWELL_MS + 50);
    });
    expect(apiMocks.clearThreadAttention).toHaveBeenCalledWith(
      threadB.id,
      expect.any(Function),
      undefined,
    );
    apiMocks.clearThreadAttention.mockClear();

    h.setViewedId(threadA.id);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(READ_RECEIPT_DWELL_MS + 50);
    });
    expect(apiMocks.clearThreadAttention).toHaveBeenCalledTimes(1);
    expect(apiMocks.clearThreadAttention).toHaveBeenCalledWith(
      threadA.id,
      expect.any(Function),
      'manual:visit-1',
    );
  });

  it('clears a held manual unread when Mark as read is clicked or when send releases the hold', async () => {
    const threadA = makeThread({ id: 'dev-1::s1', sessionId: 's1' });
    apiMocks.clearThreadAttention.mockResolvedValue(true);
    apiMocks.markThreadUnread.mockResolvedValueOnce({
      marked: true,
      completionToken: 'manual:clear-me',
    });

    const h = mountHarness({ threads: [threadA], viewedThreadId: threadA.id });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(READ_RECEIPT_DWELL_MS + 50);
    });
    apiMocks.clearThreadAttention.mockClear();

    await act(async () => {
      await h.getActions().handleMarkThreadUnread(threadA);
    });
    expect(h.primaryGate.isManualUnreadHeld(threadA.id)).toBe(true);

    await act(async () => {
      await h.getActions().handleMarkThreadRead(h.getThreads()[0]!);
    });
    expect(apiMocks.clearThreadAttention).toHaveBeenCalledWith(
      threadA.id,
      undefined,
      'manual:clear-me',
    );
    expect(h.primaryGate.isManualUnreadHeld(threadA.id)).toBe(false);
    expect(h.getThreads()[0]?.unreadAttention).toBe(false);
    expect(h.getThreads()[0]?.needsYou).toBe(false);
    expect(h.getThreads()[0]?.activityCompletionToken).toBeNull();

    apiMocks.clearThreadAttention.mockClear();
    apiMocks.markThreadUnread.mockResolvedValueOnce({
      marked: true,
      completionToken: 'manual:send-release',
    });
    await act(async () => {
      await h.getActions().handleMarkThreadUnread(h.getThreads()[0]!);
    });
    expect(h.primaryGate.isManualUnreadHeld(threadA.id)).toBe(true);

    expect(h.primaryGate.releaseManualUnreadHold(threadA.id, { oweIfAttention: true })).toBe(true);
    h.bumpTick();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(READ_RECEIPT_DWELL_MS + 50);
    });
    expect(apiMocks.clearThreadAttention).toHaveBeenCalledWith(
      threadA.id,
      expect.any(Function),
      'manual:send-release',
    );
  });

  it('preserves local unread dot without marking host unsupported on stale-token and serializes mark-unread then mark-read', async () => {
    const threadA = makeThread({
      id: 'dev-1::s1',
      sessionId: 's1',
      unreadAttention: true,
      needsYou: true,
      waitingOn: 'user',
      activityCompletionToken: 'manual:old-tok',
    });
    apiMocks.clearThreadAttention.mockResolvedValueOnce('stale-token');

    const h = mountHarness({ threads: [threadA], viewedThreadId: null });
    await act(async () => {
      await h.getActions().handleMarkThreadRead(threadA);
    });

    expect(apiMocks.clearThreadAttention).toHaveBeenCalledWith(
      threadA.id,
      undefined,
      'manual:old-tok',
    );
    expect(h.getThreads()[0]?.unreadAttention).toBe(true);
    expect(h.getThreads()[0]?.needsYou).toBe(true);
    expect(h.getActions().markReadUnsupportedKeys.size).toBe(0);
    expect(h.scheduleThreadsSync).toHaveBeenCalledWith('mark-read', true, ['dev-1']);

    let resolveMark!: (res: MarkThreadUnreadResult) => void;
    apiMocks.markThreadUnread.mockImplementationOnce(
      () =>
        new Promise<MarkThreadUnreadResult>((resolve) => {
          resolveMark = resolve;
        }),
    );
    apiMocks.clearThreadAttention.mockResolvedValueOnce(true);

    const markPromise = h.getActions().handleMarkThreadUnread(makeThread({ id: 'dev-1::s1' }));
    const clearPromise = h.getActions().handleMarkThreadRead(makeThread({ id: 'dev-1::s1', unreadAttention: true, needsYou: true }));

    expect(apiMocks.clearThreadAttention).toHaveBeenCalledTimes(1);
    await act(async () => {
      resolveMark({ marked: true, completionToken: 'manual:raced-tok' });
      await Promise.all([markPromise, clearPromise]);
    });
    expect(apiMocks.clearThreadAttention).toHaveBeenLastCalledWith(
      threadA.id,
      undefined,
      'manual:raced-tok',
    );
  });

  it('caches unsupported old host separately from mark-read and resets on reconnect or version upgrade without re-poisoning', async () => {
    const runnerV1 = makeRunner({ deviceId: 'dev-1', appVersion: '0.20.0', online: true });
    const threadA = makeThread({ id: 'dev-1::s1', sessionId: 's1' });
    apiMocks.markThreadUnread.mockResolvedValueOnce({ marked: false, unsupported: true });

    const h = mountHarness({ threads: [threadA], runners: [runnerV1], viewedThreadId: null });
    apiMocks.emitEvent({
      type: 'link-accept',
      data: { deviceId: 'dev-1', appVersion: '0.20.0', allowlistHash: 'old' },
    });

    await act(async () => {
      await h.getActions().handleMarkThreadUnread(threadA);
    });
    expect(canMarkThreadUnread(threadA, [runnerV1], h.getActions().markUnreadUnsupportedKeys)).toBe(
      false,
    );
    expect(
      canMarkThreadRead(
        { executorId: 'dev-1', unreadAttention: true },
        [runnerV1],
        h.getActions().markReadUnsupportedKeys,
      ),
    ).toBe(true);
    expect(h.getActions().toastNotice).toMatchObject({
      kind: 'error',
      message: 'threadMenu.toast.markUnreadUnsupported',
    });

    h.setRunners([makeRunner({ deviceId: 'dev-1', appVersion: '0.20.0', online: false })]);
    h.setRunners([makeRunner({ deviceId: 'dev-1', appVersion: '0.20.0', online: true })]);
    expect(canMarkThreadUnread(threadA, [runnerV1], h.getActions().markUnreadUnsupportedKeys)).toBe(
      true,
    );

    let resolveStaleUnsupported!: (res: MarkThreadUnreadResult) => void;
    apiMocks.markThreadUnread.mockImplementationOnce(
      () =>
        new Promise<MarkThreadUnreadResult>((resolve) => {
          resolveStaleUnsupported = resolve;
        }),
    );
    const staleAttempt = h.getActions().handleMarkThreadUnread(threadA);
    act(() => {
      apiMocks.emitEvent({ type: 'link-closed', data: { deviceId: 'dev-1' } });
    });
    await act(async () => {
      resolveStaleUnsupported({ marked: false, unsupported: true });
      await staleAttempt;
    });
    expect(h.getActions().markUnreadUnsupportedKeys.size).toBe(0);

    apiMocks.markThreadUnread.mockResolvedValueOnce({ marked: false, unsupported: true });
    await act(async () => {
      await h.getActions().handleMarkThreadUnread(threadA);
    });
    expect(h.getActions().markUnreadUnsupportedKeys.size).toBe(1);
    act(() => {
      apiMocks.emitEvent({
        type: 'link-accept',
        data: { deviceId: 'dev-1', appVersion: '0.20.0', allowlistHash: 'old' },
      });
    });
    expect(h.getActions().markUnreadUnsupportedKeys.size).toBe(1);
    act(() => {
      apiMocks.emitEvent({
        type: 'link-accept',
        data: { deviceId: 'dev-1', appVersion: '0.22.0', allowlistHash: 'new' },
      });
    });
    expect(h.getActions().markUnreadUnsupportedKeys.size).toBe(0);

    apiMocks.markThreadUnread.mockResolvedValueOnce({ marked: false, unsupported: true });
    await act(async () => {
      await h.getActions().handleMarkThreadUnread(threadA);
    });
    expect(h.getActions().markUnreadUnsupportedKeys.size).toBe(1);
    h.setAuthScope('scope-2');
    expect(h.getActions().markUnreadUnsupportedKeys.size).toBe(0);
  });

  it('preserves newer error or versioned completion when an in-flight clear resolves and ignores superseded delayed mark-unread', async () => {
    const threadA = makeThread({
      id: 'dev-1::s1',
      sessionId: 's1',
      unreadAttention: true,
      needsYou: true,
      waitingOn: 'user',
      activityCompletionToken: 'tok-a',
    });
    let resolveClear!: (res: ClearThreadAttentionResult) => void;
    apiMocks.clearThreadAttention.mockImplementationOnce(
      () =>
        new Promise<ClearThreadAttentionResult>((resolve) => {
          resolveClear = resolve;
        }),
    );

    const h = mountHarness({ threads: [threadA], viewedThreadId: null });
    const clearPromise = h.getActions().handleMarkThreadRead(threadA);
    h.setThreads((prev) =>
      prev.map((t) =>
        t.id === threadA.id
          ? { ...t, unreadAttention: true, needsYou: true, activityCompletionToken: null }
          : t,
      ),
    );
    await act(async () => {
      resolveClear(true);
      await clearPromise;
    });
    expect(h.getThreads()[0]?.unreadAttention).toBe(true);
    expect(h.getThreads()[0]?.needsYou).toBe(true);
    expect(h.setThreadActiveAttention).not.toHaveBeenCalledWith(threadA.id, false);

    let resolveTokenlessClear!: (res: ClearThreadAttentionResult) => void;
    apiMocks.clearThreadAttention.mockImplementationOnce(
      () =>
        new Promise<ClearThreadAttentionResult>((resolve) => {
          resolveTokenlessClear = resolve;
        }),
    );
    const tokenlessClear = h.getActions().handleMarkThreadRead(h.getThreads()[0]!);
    h.setThreads((prev) =>
      prev.map((t) =>
        t.id === threadA.id
          ? { ...t, unreadAttention: true, needsYou: true, activityCompletionToken: 'tok-b' }
          : t,
      ),
    );
    await act(async () => {
      resolveTokenlessClear(true);
      await tokenlessClear;
    });
    expect(h.getThreads()[0]?.activityCompletionToken).toBe('tok-b');
    expect(h.getThreads()[0]?.unreadAttention).toBe(true);

    h.setThreads([makeThread({ id: 'dev-1::s1', sessionId: 's1' })]);
    h.setViewedId(threadA.id);
    apiMocks.clearThreadAttention.mockResolvedValue(true);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(READ_RECEIPT_DWELL_MS + 50);
    });
    apiMocks.clearThreadAttention.mockClear();

    let resolveDelayedMark!: (res: MarkThreadUnreadResult) => void;
    apiMocks.markThreadUnread.mockImplementationOnce(
      () =>
        new Promise<MarkThreadUnreadResult>((resolve) => {
          resolveDelayedMark = resolve;
        }),
    );
    const delayedMark = h.getActions().handleMarkThreadUnread(h.getThreads()[0]!);
    expect(h.primaryGate.isManualUnreadHeld(threadA.id)).toBe(true);
    act(() => {
      apiMocks.emitEvent({
        type: 'remote-push',
        data: {
          deviceId: 'dev-1',
          channel: 'local-db:sessions:activity',
          payload: {
            sessionId: 's1',
            phase: 'completed',
            attention: true,
            completionToken: 'manual:late-1',
            completionNotification: 'silent',
          },
        },
      });
      apiMocks.emitEvent({
        type: 'remote-push',
        data: {
          deviceId: 'dev-1',
          channel: 'local-db:sessions:activity',
          payload: {
            sessionId: 's1',
            phase: 'completed',
            attention: false,
          },
        },
      });
    });
    await act(async () => {
      resolveDelayedMark({ marked: true, completionToken: 'manual:late-1' });
      await delayedMark;
    });
    expect(h.getThreads()[0]?.unreadAttention).toBe(false);
    expect(h.getThreads()[0]?.activityCompletionToken).toBeNull();
    expect(h.primaryGate.isManualUnreadHeld(threadA.id)).toBe(false);
  });

  it('reconciles a stale automatic primary read receipt when a list refresh supplies a newer completion token', async () => {
    const threadA = makeThread({
      id: 'dev-1::s1',
      sessionId: 's1',
      unreadAttention: true,
      needsYou: true,
      waitingOn: 'user',
      activityCompletionToken: 'tok-stale',
    });
    apiMocks.clearThreadAttention
      .mockResolvedValueOnce('stale-token')
      .mockResolvedValueOnce(true);

    const h = mountHarness({ threads: [threadA], viewedThreadId: threadA.id });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(READ_RECEIPT_DWELL_MS + 50);
    });
    expect(apiMocks.clearThreadAttention).toHaveBeenCalledTimes(1);
    expect(apiMocks.clearThreadAttention).toHaveBeenLastCalledWith(
      threadA.id,
      expect.any(Function),
      'tok-stale',
    );
    expect(h.onStaleReceipt).toHaveBeenCalledWith('dev-1');

    h.setThreads((prev) =>
      prev.map((t) =>
        t.id === threadA.id ? { ...t, activityCompletionToken: 'tok-fresh' } : t,
      ),
    );
    await act(async () => {
      await vi.advanceTimersByTimeAsync(READ_RECEIPT_DWELL_MS + 50);
    });
    expect(apiMocks.clearThreadAttention).toHaveBeenCalledTimes(2);
    expect(apiMocks.clearThreadAttention).toHaveBeenLastCalledWith(
      threadA.id,
      expect.any(Function),
      'tok-fresh',
    );
  });

  it('reconciles silent void stale-token rejection from production hosts, clears synthesized pending count on mark-read, and handles ordered pushes plus error-expiry arrays', async () => {
    const syncedUnread = makeThread({
      id: 'dev-1::s1',
      sessionId: 's1',
      unreadAttention: true,
      needsYou: true,
      waitingOn: 'user',
      pendingInteractionCount: 1,
      activityCompletionToken: 'tok-silent-stale',
    });
    apiMocks.clearThreadAttention.mockResolvedValue(true);

    const h = mountHarness({ threads: [syncedUnread], viewedThreadId: syncedUnread.id });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(READ_RECEIPT_DWELL_MS + 50);
    });
    expect(apiMocks.clearThreadAttention).toHaveBeenCalledTimes(1);
    expect(h.onStaleReceipt).not.toHaveBeenCalled();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(UNCONFIRMED_CLEAR_RECONCILE_MS + 50);
    });
    expect(h.onStaleReceipt).toHaveBeenCalledWith('dev-1');

    h.setThreads((prev) =>
      prev.map((t) =>
        t.id === syncedUnread.id ? { ...t, activityCompletionToken: 'manual:host-2' } : t,
      ),
    );
    await act(async () => {
      await vi.advanceTimersByTimeAsync(READ_RECEIPT_DWELL_MS + 50);
    });
    expect(apiMocks.clearThreadAttention).toHaveBeenCalledTimes(2);
    expect(apiMocks.clearThreadAttention).toHaveBeenLastCalledWith(
      syncedUnread.id,
      expect.any(Function),
      'manual:host-2',
    );

    await act(async () => {
      await h.getActions().handleMarkThreadRead(h.getThreads()[0]!);
    });
    expect(h.getThreads()[0]?.unreadAttention).toBe(false);
    expect(h.getThreads()[0]?.pendingInteractionCount).toBe(0);
    expect(h.getThreads()[0]?.needsYou).toBe(false);
    expect(h.getThreads()[0]?.waitingOn).toBe('none');
    expect(h.setThreadActiveAttention).toHaveBeenCalledWith(syncedUnread.id, false);

    let resolveOrderedMark!: (res: MarkThreadUnreadResult) => void;
    apiMocks.markThreadUnread.mockImplementationOnce(
      () =>
        new Promise<MarkThreadUnreadResult>((resolve) => {
          resolveOrderedMark = resolve;
        }),
    );
    const orderedMark = h.getActions().handleMarkThreadUnread(h.getThreads()[0]!);
    act(() => {
      apiMocks.emitEvent({
        type: 'remote-push',
        data: {
          deviceId: 'dev-1',
          channel: 'local-db:sessions:activity',
          payload: { sessionId: 's1', phase: 'completed', attention: false },
        },
      });
      apiMocks.emitEvent({
        type: 'remote-push',
        data: {
          deviceId: 'dev-1',
          channel: 'local-db:sessions:activity',
          payload: {
            sessionId: 's1',
            phase: 'completed',
            attention: true,
            completionToken: 'manual:ordered-1',
            completionNotification: 'silent',
          },
        },
      });
    });
    await act(async () => {
      resolveOrderedMark({ marked: true, completionToken: 'manual:ordered-1' });
      await orderedMark;
    });
    expect(h.primaryGate.isManualUnreadHeld(syncedUnread.id)).toBe(true);
    expect(h.getThreads()[0]?.unreadAttention).toBe(true);
    expect(h.getThreads()[0]?.activityCompletionToken).toBe('manual:ordered-1');

    h.setThreads([makeThread({ id: 'dev-1::s1', sessionId: 's1' })]);
    let resolveExpiredMark!: (res: MarkThreadUnreadResult) => void;
    apiMocks.markThreadUnread.mockImplementationOnce(
      () =>
        new Promise<MarkThreadUnreadResult>((resolve) => {
          resolveExpiredMark = resolve;
        }),
    );
    const expiredMark = h.getActions().handleMarkThreadUnread(h.getThreads()[0]!);
    act(() => {
      apiMocks.emitEvent({
        type: 'thread-error-attention-expired',
        data: { threadIds: [syncedUnread.id] },
      });
    });
    await act(async () => {
      resolveExpiredMark({ marked: true, completionToken: 'manual:after-expiry' });
      await expiredMark;
    });
    expect(h.getThreads()[0]?.unreadAttention).toBe(false);
    expect(h.getThreads()[0]?.activityCompletionToken).toBeNull();
  });
});
