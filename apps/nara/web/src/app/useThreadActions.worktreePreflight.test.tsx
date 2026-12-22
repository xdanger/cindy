// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { parseWorktreeRemovalPreview } from '../net/endpoints';
import { buildThreadScheduleIndex } from '../schedules';
import type {
  SchedulesResponse,
  UnifiedSchedule,
  UnifiedThread,
  WorktreeRemovalPreflight,
} from '../types';
import { useThreadActions, type UseThreadActionsParams } from './useThreadActions';

const apiMocks = vi.hoisted(() => ({
  getWorktreeRemovalPreview: vi.fn<() => Promise<WorktreeRemovalPreflight>>(),
  archiveThread: vi.fn<() => Promise<void>>(),
  listOrcaWorkers: vi.fn<() => Promise<[]>>(),
  listSchedules: vi.fn<() => Promise<SchedulesResponse>>(),
}));

vi.mock('../api', () => ({
  api: apiMocks,
  isRemoteSessionDeletionUnknown: () => false,
}));

const THREAD: UnifiedThread = {
  id: 'dev-1::s1',
  sessionId: 's1',
  executorId: 'dev-1',
  executorName: 'Mac',
  executorOnline: true,
  title: 'Large monorepo task',
  preview: null,
  workingDir: '/repo',
  projectDir: '/repo',
  projectName: 'repo',
  agentKind: 'cc',
  model: null,
  status: 'active',
  pinned: false,
  running: false,
  needsYou: false,
  waitingOn: null,
  pendingInteractionCount: 0,
  createdAt: 0,
  updatedAt: 0,
};

const BOUND_SCHEDULE: UnifiedSchedule = {
  id: 'dev-1::sched-1',
  scheduleId: 'sched-1',
  executorId: 'dev-1',
  executorName: 'Mac',
  executorOnline: true,
  name: 'Nightly sync',
  prompt: 'sync',
  status: 'active',
  source: 'user',
  projectConfigId: null,
  cronExpr: '0 0 * * *',
  timezone: 'UTC',
  recurring: true,
  manual: false,
  intervalMs: null,
  targetSessionId: 's1',
  targetThreadId: 'dev-1::s1',
  persistentSession: true,
  workingDir: '/repo',
  projectName: 'repo',
  agentKind: 'cc',
  model: null,
  executionMode: 'agent',
  silentWhenIdle: false,
  hasWebhook: false,
  hasPreRunHook: false,
  nextFireAt: null,
  lastFiredAt: null,
  lastFinishedAt: null,
  expireAt: null,
  createdAt: 0,
  updatedAt: 0,
  running: false,
  unreadCount: 0,
  unreadFailedCount: 0,
  latestRunStatus: null,
  latestRunAt: null,
  latestRunSessionId: null,
  latestRunThreadId: null,
  recentRuns: [],
};

function makeParams(schedules: UnifiedSchedule[]): UseThreadActionsParams {
  let threads = [THREAD];
  return {
    shared: {
      authScopeKeyRef: { current: 'scope-1' },
      authSessionGenRef: { current: 1 },
      statusModeRef: { current: 'active' },
      threadsRef: { current: threads },
      buddiesRef: { current: [] },
      setThreads: vi.fn((updater) => {
        threads = typeof updater === 'function' ? updater(threads) : updater;
      }),
      setDeepLinkThread: vi.fn(),
      setBuddies: vi.fn(),
    },
    store: {
      getTargetThreadId: () => null,
    },
    prefs: {
      isMobile: false,
      setMobileDrawerOpen: vi.fn(),
    },
    routing: {
      routeRef: { current: { kind: 'threads' } },
      threadTabsRef: { current: {} },
      fragmentScrollCleanupRef: { current: null },
      updateThreadTabs: vi.fn(),
      navigate: vi.fn(),
    },
    routeActions: {
      leaveActiveThread: vi.fn(),
    },
    session: {
      openThread: vi.fn(),
      handleLoadOlderMessages: vi.fn(),
    },
    sync: {
      scheduleThreadsSync: vi.fn(),
      scheduleSchedulesSync: vi.fn(),
    },
    pendingState: {
      pendingCreationsRef: { current: {} },
      setNewThreadOpen: vi.fn(),
      setNewThreadExecutorId: vi.fn(),
      setNewThreadWorkingDir: vi.fn(),
    },
    pendingActions: {
      handleThreadCreated: vi.fn(),
    },
    orca: {
      activeLeadWorkerThreads: [],
      sidebarThreads: [THREAD],
      orcaTeam: { workers: [] },
    },
    authScopeKey: 'scope-1',
    threadDraftScope: 'scope-1',
    threads: [THREAD],
    deepLinkThread: null,
    activeBuddy: null,
    activeThread: null,
    threadById: new Map([[THREAD.id, THREAD]]),
    runners: [],
    scheduleIndex: buildThreadScheduleIndex(schedules),
    setActiveAnnouncementSlug: vi.fn(),
    t: (key) => key,
    tp: (_count, one) => one,
  } as unknown as UseThreadActionsParams;
}

describe('useThreadActions worktree removal preflight', () => {
  let container: HTMLDivElement;
  let root: Root;
  let latest: ReturnType<typeof useThreadActions>;

  beforeEach(() => {
    (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
    apiMocks.getWorktreeRemovalPreview.mockReset();
    apiMocks.archiveThread.mockReset().mockResolvedValue(undefined);
    apiMocks.listOrcaWorkers.mockReset().mockResolvedValue([]);
    apiMocks.listSchedules.mockReset().mockResolvedValue({ schedules: [], errors: [] });
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => {
      root.unmount();
    });
    container.remove();
  });

  function mount(schedules: UnifiedSchedule[] = []) {
    apiMocks.listSchedules.mockResolvedValue({ schedules, errors: [] });
    const params = makeParams(schedules);
    function Harness() {
      latest = useThreadActions(params);
      return null;
    }
    act(() => {
      root.render(<Harness />);
    });
  }

  it('archives immediately when preview times out and no schedules are bound', async () => {
    mount();
    apiMocks.getWorktreeRemovalPreview.mockResolvedValueOnce(
      parseWorktreeRemovalPreview({ hasWorktree: true, dirty: true, state: 'timed-out' }),
    );
    await act(async () => {
      await latest.handleRequestArchiveToggle(THREAD);
    });
    expect(apiMocks.archiveThread).toHaveBeenCalledWith('dev-1::s1', 'archived', undefined);
    expect(latest.threadModal).toBeNull();
  });

  it('lets a guarded write decide, and keeps the task listed when it is refused', async () => {
    mount();
    const write = vi.fn().mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    let results: boolean[] = [];
    await act(async () => {
      results = [
        await latest.executeArchiveThread(THREAD, 'archived', { quiet: true, write }),
        await latest.executeArchiveThread(THREAD, 'archived', { quiet: true, write }),
      ];
    });
    expect(results).toEqual([false, true]);
    expect(write).toHaveBeenCalledTimes(2);
    expect(apiMocks.archiveThread).not.toHaveBeenCalled();
  });

  it('opens archive confirmation with timed-out preflight when schedules are bound', async () => {
    mount([BOUND_SCHEDULE]);
    apiMocks.getWorktreeRemovalPreview.mockResolvedValueOnce(
      parseWorktreeRemovalPreview({ hasWorktree: true, dirty: true, state: 'timed-out' }),
    );
    await act(async () => {
      await latest.handleRequestArchiveToggle(THREAD);
    });
    expect(apiMocks.archiveThread).not.toHaveBeenCalled();
    expect(latest.threadModal).toMatchObject({
      kind: 'archive',
      threadId: 'dev-1::s1',
      preflight: 'timed-out',
    });
    if (latest.threadModal?.kind === 'archive') {
      expect(latest.threadModal.schedules).toHaveLength(1);
    }
  });

  it.each<[unknown, WorktreeRemovalPreflight]>([
    [{ hasWorktree: true, dirty: true, state: 'check-failed' }, 'unknown'],
    [{ hasWorktree: true, dirty: true, state: 'git-operation' }, 'git-operation'],
    [{ hasWorktree: true, dirty: true, state: 'dirty' }, 'dirty'],
    [null, 'unknown'],
  ])('requires archive confirmation for %o mapped to %s', async (rawPreview, expected) => {
    mount();
    apiMocks.getWorktreeRemovalPreview.mockResolvedValueOnce(
      parseWorktreeRemovalPreview(rawPreview),
    );
    await act(async () => {
      await latest.handleRequestArchiveToggle(THREAD);
    });
    expect(apiMocks.archiveThread).not.toHaveBeenCalled();
    expect(latest.threadModal).toMatchObject({
      kind: 'archive',
      threadId: 'dev-1::s1',
      preflight: expected,
    });
  });

  it('refreshes timed-out preflight hints and reuses git-operation hints on archive', async () => {
    mount();
    apiMocks.getWorktreeRemovalPreview.mockResolvedValueOnce('dirty');
    await act(async () => {
      await latest.handleRequestArchiveToggle(THREAD, 'timed-out');
    });
    expect(apiMocks.getWorktreeRemovalPreview).toHaveBeenCalledTimes(1);
    expect(latest.threadModal).toMatchObject({ kind: 'archive', preflight: 'dirty' });

    act(() => {
      latest.setThreadModal(null);
    });
    await act(async () => {
      await latest.handleRequestArchiveToggle(THREAD, 'git-operation');
    });
    expect(apiMocks.getWorktreeRemovalPreview).toHaveBeenCalledTimes(1);
    expect(latest.threadModal).toMatchObject({ kind: 'archive', preflight: 'git-operation' });
  });

  it.each<[unknown, WorktreeRemovalPreflight]>([
    [{ hasWorktree: true, dirty: true, state: 'timed-out' }, 'timed-out'],
    [{ hasWorktree: true, dirty: true, state: 'check-failed' }, 'unknown'],
    [{ hasWorktree: true, dirty: true, state: 'git-operation' }, 'git-operation'],
    [null, 'unknown'],
  ])('keeps delete confirmation strict for %o mapped to %s', async (rawPreview, expected) => {
    mount();
    apiMocks.getWorktreeRemovalPreview.mockResolvedValueOnce(
      parseWorktreeRemovalPreview(rawPreview),
    );
    await act(async () => {
      await latest.handleRequestDeleteThread(THREAD);
    });
    expect(latest.threadModal).toEqual({
      kind: 'delete',
      threadId: 'dev-1::s1',
      preflight: expected,
    });
  });
});
