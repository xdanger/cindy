// @vitest-environment jsdom
import { act, useRef } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { NaraRuntimeEvent } from '../net/runtimeContract';
import { LiveInteractionIds } from '../threadMarkRead';
import type { UnifiedThread } from '../types';

const apiMocks = vi.hoisted(() => ({
  subscribeEvents: vi.fn<(listener: (event: NaraRuntimeEvent) => void) => () => void>(),
  listThreads: vi.fn<(...args: unknown[]) => Promise<unknown>>(),
  getCachedThreads: vi.fn<() => { threads: UnifiedThread[] } | null>(() => null),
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
        setSyncDiag: vi.fn(),
        diagSeqRef: { current: 1 },
        orcaRosterWorkerThreadIdsRef: rosterRef,
        authScopeKeyRef: scopeRef,
        statusModeRef,
        limitPerRunnerRef: { current: 80 },
      } as never,
      store: { getTargetThreadId: () => null, applyRemotePush: vi.fn() } as never,
      liveInteractionIds,
      unsentRetryTracker: {} as never,
      tRef: { current: (key) => key },
      threadTabsRef: { current: {} },
      setThreadTabsByThread: vi.fn(),
      session: {} as never,
      sync: { scheduleThreadsSync } as never,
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

  it('forgets a dismissed question before a roster-only Worker fails and completes', () => {
    vi.useFakeTimers();
    start([], ['dev-1::w']);
    push('w', QUESTION);
    act(() => notifications.setThreadActiveAttention('dev-1::w', false));
    push('w', { phase: 'error', attention: true, lastActivityAtMs: Date.now() });
    expect(count()).toBe(1);
    settle();
    push('w', COMPLETED);
    expect(count()).toBe(0);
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
