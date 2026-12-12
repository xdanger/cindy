import { describe, expect, it, vi } from 'vitest';
import type { UnifiedSchedule } from '../../types';
import type { BrowserRuntimeContext } from './context';
import { listSchedules } from './schedules';

function createMockRuntime(
  invoke: (deviceId: string, channel: string, args: unknown[]) => Promise<unknown>,
  initialSchedules: UnifiedSchedule[] = [],
) {
  const schedulesCacheByDevice = new Map<string, UnifiedSchedule[]>();
  if (initialSchedules.length > 0) {
    schedulesCacheByDevice.set('dev-1', initialSchedules);
  }
  const runtime = {
    scopeGeneration: 1,
    inFlightListSchedules: new Map(),
    schedulesCacheByDevice,
    cachedRunners: [],
    runOrProxy: async <T,>(_method: string, _args: unknown[], work: () => Promise<T>) => work(),
    controller: {
      listDevices: vi.fn(async () => [
        {
          deviceId: 'dev-1',
          name: 'Build Box',
          online: true,
          remoteControlEnabled: true,
          isSelf: false,
        },
      ]),
      ensureLink: vi.fn(async () => {}),
      invoke: vi.fn(invoke),
    },
  } as unknown as BrowserRuntimeContext;
  return { runtime, invokeMock: runtime.controller.invoke as ReturnType<typeof vi.fn> };
}

function makeCachedSchedule(overrides: Partial<UnifiedSchedule>): UnifiedSchedule {
  return {
    id: 'dev-1::sch-1',
    scheduleId: 'sch-1',
    executorId: 'dev-1',
    executorName: 'Build Box',
    executorOnline: true,
    name: 'Sessionless check',
    prompt: 'Check status',
    status: 'active',
    source: 'user',
    projectConfigId: null,
    cronExpr: '*/5 * * * *',
    timezone: 'UTC',
    recurring: true,
    manual: false,
    intervalMs: 300_000,
    targetSessionId: null,
    targetThreadId: null,
    persistentSession: false,
    workingDir: '/repo',
    projectName: 'repo',
    agentKind: 'codex',
    model: 'gpt-5.4',
    executionMode: 'script',
    silentWhenIdle: true,
    hasWebhook: false,
    hasPreRunHook: true,
    nextFireAt: 10_000,
    lastFiredAt: 1_000,
    lastFinishedAt: 1_100,
    expireAt: null,
    createdAt: 500,
    updatedAt: 1_100,
    running: false,
    unreadCount: 0,
    unreadFailedCount: 0,
    pendingReadCount: 0,
    hasActiveFailure: true,
    activeFailures: { execution: { runId: 'exec-1', firedAt: 1_000 } },
    latestRunStatus: 'failed',
    latestRunAt: 1_000,
    latestRunSessionId: null,
    latestRunThreadId: null,
    recentRuns: [],
    ...overrides,
  };
}

describe('listSchedules missing sidebar summary reconciliation', () => {
  it('preserves a read execution failure after a subsequent read quiet precheck regardless of whether running was observed', async () => {
    const scheduleRow = {
      id: 'sch-1',
      name: 'Sessionless check',
      status: 'active',
      cronExpr: '*/5 * * * *',
      lastFiredAt: 2_000,
      lastFinishedAt: 2_050,
      updatedAt: 2_050,
    };
    const historyRuns = [
      {
        id: 'quiet-2',
        scheduleId: 'sch-1',
        status: 'failed',
        firedAt: 2_000,
        finishedAt: 2_050,
        readAt: 2_050,
        preRunBlocked: true,
        preRunTransientQuiet: true,
      },
      {
        id: 'exec-1',
        scheduleId: 'sch-1',
        status: 'failed',
        firedAt: 1_000,
        finishedAt: 1_100,
        readAt: 1_200,
        errorMsg: 'script crashed',
      },
    ];

    for (const previous of [
      makeCachedSchedule({}),
      makeCachedSchedule({
        running: true,
        latestRunStatus: 'running',
        latestRunAt: 2_000,
        lastFiredAt: 2_000,
      }),
    ]) {
      const { runtime, invokeMock } = createMockRuntime(
        async (_deviceId, channel) => {
          if (channel === 'maker:schedule:list') return [scheduleRow];
          if (channel === 'maker:schedule:list-sidebar-index-runs') return { runs: [], inflightRunIds: [] };
          if (channel === 'maker:schedule:list-runs') return historyRuns;
          return null;
        },
        [previous],
      );

      const first = await listSchedules(runtime, true);
      expect(first.schedules).toHaveLength(1);
      expect(first.schedules[0]?.hasActiveFailure).toBe(true);
      expect(first.schedules[0]?.activeFailures).toEqual({
        execution: { runId: 'exec-1', firedAt: 1_000 },
      });
      expect(
        invokeMock.mock.calls.filter(([, channel]) => channel === 'maker:schedule:list-runs'),
      ).toHaveLength(1);

      const second = await listSchedules(runtime, true);
      expect(second.schedules[0]?.hasActiveFailure).toBe(true);
      expect(
        invokeMock.mock.calls.filter(([, channel]) => channel === 'maker:schedule:list-runs'),
      ).toHaveLength(1);
    }
  });

  it('clears a read precheck failure after a healthy sessionless skip regardless of whether running was observed', async () => {
    const scheduleRow = {
      id: 'sch-1',
      name: 'Sessionless check',
      status: 'active',
      cronExpr: '*/5 * * * *',
      lastFiredAt: 2_000,
      lastFinishedAt: 2_050,
      updatedAt: 2_050,
    };
    const historyRuns = [
      {
        id: 'skip-2',
        scheduleId: 'sch-1',
        status: 'skipped',
        firedAt: 2_000,
        finishedAt: 2_050,
        preRunHookResult: { decision: 'skip', checkSucceeded: true },
      },
      {
        id: 'pre-1',
        scheduleId: 'sch-1',
        status: 'failed',
        firedAt: 1_000,
        finishedAt: 1_100,
        readAt: 1_200,
        preRunBlocked: true,
        failureRecovered: true,
      },
    ];

    for (const previous of [
      makeCachedSchedule({
        activeFailures: { precheck: { runId: 'pre-1', firedAt: 1_000 } },
      }),
      makeCachedSchedule({
        running: true,
        latestRunStatus: 'running',
        latestRunAt: 2_000,
        lastFiredAt: 2_000,
        activeFailures: { precheck: { runId: 'pre-1', firedAt: 1_000 } },
      }),
    ]) {
      const { runtime, invokeMock } = createMockRuntime(
        async (_deviceId, channel) => {
          if (channel === 'maker:schedule:list') return [scheduleRow];
          if (channel === 'maker:schedule:list-sidebar-index-runs') return { runs: [], inflightRunIds: [] };
          if (channel === 'maker:schedule:list-runs') return historyRuns;
          return null;
        },
        [previous],
      );

      const res = await listSchedules(runtime, true);
      expect(res.schedules).toHaveLength(1);
      expect(res.schedules[0]?.hasActiveFailure).toBe(false);
      expect(res.schedules[0]?.activeFailures).toBeNull();
      expect(res.schedules[0]?.latestRunStatus).toBe('skipped');
      expect(
        invokeMock.mock.calls.filter(([, channel]) => channel === 'maker:schedule:list-runs'),
      ).toHaveLength(1);
    }
  });

  it('reconciles a stale sidebar summary holding an older session-bound success after a healthy sessionless skip', async () => {
    const scheduleRow = {
      id: 'sch-1',
      name: 'Sessionless check',
      status: 'active',
      cronExpr: '*/5 * * * *',
      lastFiredAt: 2_000,
      lastFinishedAt: 2_050,
      updatedAt: 2_050,
    };
    const staleSidebarIndex = {
      runs: [
        {
          runId: 'old-session-ok',
          scheduleId: 'sch-1',
          sessionId: 'sess-old',
          status: 'success',
          firedAt: 500,
          finishedAt: 550,
          readAt: 560,
        },
      ],
      inflightRunIds: [],
    };
    const historyRuns = [
      {
        id: 'skip-2',
        scheduleId: 'sch-1',
        status: 'skipped',
        firedAt: 2_000,
        finishedAt: 2_050,
        preRunHookResult: { decision: 'skip', checkSucceeded: true },
      },
      {
        id: 'pre-1',
        scheduleId: 'sch-1',
        status: 'failed',
        firedAt: 1_000,
        finishedAt: 1_100,
        readAt: 1_200,
        preRunBlocked: true,
        failureRecovered: true,
      },
      {
        id: 'old-session-ok',
        scheduleId: 'sch-1',
        sessionId: 'sess-old',
        status: 'success',
        firedAt: 500,
        finishedAt: 550,
        readAt: 560,
      },
    ];
    const { runtime, invokeMock } = createMockRuntime(
      async (_deviceId, channel) => {
        if (channel === 'maker:schedule:list') return [scheduleRow];
        if (channel === 'maker:schedule:list-sidebar-index-runs') return staleSidebarIndex;
        if (channel === 'maker:schedule:list-runs') return historyRuns;
        return null;
      },
      [
        makeCachedSchedule({
          activeFailures: { precheck: { runId: 'pre-1', firedAt: 1_000 } },
        }),
      ],
    );

    const res = await listSchedules(runtime, true);
    expect(res.schedules[0]?.hasActiveFailure).toBe(false);
    expect(res.schedules[0]?.activeFailures).toBeNull();
    expect(res.schedules[0]?.latestRunStatus).toBe('skipped');
    expect(
      invokeMock.mock.calls.filter(([, channel]) => channel === 'maker:schedule:list-runs'),
    ).toHaveLength(1);
  });

  it('retries failed history reconciliation on subsequent refreshes until history succeeds', async () => {
    const scheduleRow = {
      id: 'sch-1',
      name: 'Sessionless check',
      status: 'active',
      cronExpr: '*/5 * * * *',
      lastFiredAt: 2_000,
      lastFinishedAt: 2_050,
      updatedAt: 2_050,
    };
    let listRunsAttempts = 0;
    const { runtime, invokeMock } = createMockRuntime(
      async (_deviceId, channel) => {
        if (channel === 'maker:schedule:list') return [scheduleRow];
        if (channel === 'maker:schedule:list-sidebar-index-runs') return { runs: [], inflightRunIds: [] };
        if (channel === 'maker:schedule:list-runs') {
          listRunsAttempts += 1;
          if (listRunsAttempts === 1) throw new Error('INVOKE_TIMEOUT');
          return [
            {
              id: 'skip-2',
              scheduleId: 'sch-1',
              status: 'skipped',
              firedAt: 2_000,
              finishedAt: 2_050,
              preRunHookResult: { decision: 'skip', checkSucceeded: true },
            },
            {
              id: 'pre-1',
              scheduleId: 'sch-1',
              status: 'failed',
              firedAt: 1_000,
              finishedAt: 1_100,
              readAt: 1_200,
              preRunBlocked: true,
              failureRecovered: true,
            },
          ];
        }
        return null;
      },
      [
        makeCachedSchedule({
          activeFailures: { precheck: { runId: 'pre-1', firedAt: 1_000 } },
        }),
      ],
    );

    const first = await listSchedules(runtime, true);
    expect(first.schedules[0]?.hasActiveFailure).toBe(true);
    expect(first.schedules[0]?.pendingFailureReconcile).toBe(true);

    const second = await listSchedules(runtime, true);
    expect(second.schedules[0]?.hasActiveFailure).toBe(false);
    expect(second.schedules[0]?.activeFailures).toBeNull();
    expect(second.schedules[0]?.pendingFailureReconcile).toBeUndefined();

    const third = await listSchedules(runtime, true);
    expect(third.schedules[0]?.hasActiveFailure).toBe(false);
    expect(
      invokeMock.mock.calls.filter(([, channel]) => channel === 'maker:schedule:list-runs'),
    ).toHaveLength(2);
  });
});
