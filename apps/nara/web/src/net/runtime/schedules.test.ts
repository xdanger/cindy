import { describe, expect, it, vi } from 'vitest';
import type { UnifiedSchedule } from '../../types';
import type { BrowserRuntimeContext } from './context';
import {
  deleteSchedule,
  getSchedule,
  listScheduleRuns,
  listSchedules,
  markScheduleRunsRead,
  pauseSchedule,
} from './schedules';

function flushBackgroundReconciles(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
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

function createMockRuntime(
  invoke: (deviceId: string, channel: string, args: unknown[]) => Promise<unknown>,
  initialSchedules: UnifiedSchedule[] = [],
) {
  const schedulesCacheByDevice = new Map<string, UnifiedSchedule[]>();
  if (initialSchedules.length > 0) {
    schedulesCacheByDevice.set('dev-1', initialSchedules);
  }
  const emit = vi.fn();
  const runtime = {
    scopeGeneration: 1,
    inFlightListSchedules: new Map(),
    schedulesCacheByDevice,
    cachedRunners: [],
    emit,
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
  return {
    runtime,
    emitMock: emit,
    invokeMock: runtime.controller.invoke as ReturnType<typeof vi.fn>,
  };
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

describe('listSchedules background failure reconciliation', () => {
  it('says when no device has ever been read instead of passing off an empty list', async () => {
    const { runtime, invokeMock } = createMockRuntime(async () => []);
    const listDevices = vi.mocked(runtime.controller.listDevices);
    const [device] = await runtime.controller.listDevices();
    listDevices.mockResolvedValue([{ ...device!, online: false }]);
    expect(await listSchedules(runtime)).toMatchObject({ schedules: [], errors: [], noDeviceRead: true });
    expect(invokeMock).not.toHaveBeenCalled();

    listDevices.mockResolvedValue([device!]);
    expect(await listSchedules(runtime)).toMatchObject({ schedules: [], noDeviceRead: false });
    listDevices.mockResolvedValue([{ ...device!, online: false }]);
    expect(await listSchedules(runtime)).toMatchObject({ schedules: [], noDeviceRead: false });
    listDevices.mockResolvedValue([]);
    expect(await listSchedules(runtime)).toMatchObject({ schedules: [], noDeviceRead: false });
  });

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
      const { runtime, emitMock, invokeMock } = createMockRuntime(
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
      await flushBackgroundReconciles();

      const cachedAfter = runtime.schedulesCacheByDevice.get('dev-1')?.[0];
      expect(cachedAfter?.hasActiveFailure).toBe(true);
      expect(cachedAfter?.activeFailures).toEqual({
        execution: { runId: 'exec-1', firedAt: 1_000 },
      });
      expect(cachedAfter?.pendingFailureReconcile).toBeUndefined();
      expect(emitMock).not.toHaveBeenCalled();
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
      const { runtime, emitMock, invokeMock } = createMockRuntime(
        async (_deviceId, channel) => {
          if (channel === 'maker:schedule:list') return [scheduleRow];
          if (channel === 'maker:schedule:list-sidebar-index-runs') return { runs: [], inflightRunIds: [] };
          if (channel === 'maker:schedule:list-runs') return historyRuns;
          return null;
        },
        [previous],
      );

      await listSchedules(runtime, true);
      await flushBackgroundReconciles();

      const res = await listSchedules(runtime, true);
      expect(res.schedules).toHaveLength(1);
      expect(res.schedules[0]?.hasActiveFailure).toBe(false);
      expect(res.schedules[0]?.activeFailures).toBeNull();
      expect(res.schedules[0]?.latestRunStatus).toBe('skipped');
      expect(emitMock).toHaveBeenCalledWith({
        type: 'schedules-changed',
        data: { reason: 'failure-reconciled', executorId: 'dev-1', scheduleId: 'sch-1' },
      });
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

    await listSchedules(runtime, true);
    await flushBackgroundReconciles();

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
    await flushBackgroundReconciles();
    expect(first.schedules[0]?.hasActiveFailure).toBe(true);
    expect(runtime.schedulesCacheByDevice.get('dev-1')?.[0]?.pendingFailureReconcile).toBe(true);

    await listSchedules(runtime, true);
    await flushBackgroundReconciles();
    const afterSecond = runtime.schedulesCacheByDevice.get('dev-1')?.[0];
    expect(afterSecond?.hasActiveFailure).toBe(false);
    expect(afterSecond?.activeFailures).toBeNull();
    expect(afterSecond?.pendingFailureReconcile).toBeUndefined();

    const third = await listSchedules(runtime, true);
    expect(third.schedules[0]?.hasActiveFailure).toBe(false);
    expect(
      invokeMock.mock.calls.filter(([, channel]) => channel === 'maker:schedule:list-runs'),
    ).toHaveLength(2);
  });

  it('reconciles a carried-forward execution failure when a newer aborted run hides an intervening read success in the sidebar index', async () => {
    const scheduleRow = {
      id: 'sch-1',
      name: 'Sessionless check',
      status: 'active',
      cronExpr: '*/5 * * * *',
      lastFiredAt: 3_000,
      lastFinishedAt: 3_050,
      updatedAt: 3_050,
    };
    const sidebarIndex = {
      runs: [
        {
          runId: 'aborted-3',
          scheduleId: 'sch-1',
          status: 'aborted',
          firedAt: 3_000,
          finishedAt: 3_050,
        },
      ],
      inflightRunIds: [],
    };
    const historyRuns = [
      {
        id: 'aborted-3',
        scheduleId: 'sch-1',
        status: 'aborted',
        firedAt: 3_000,
        finishedAt: 3_050,
      },
      {
        id: 'ok-2',
        scheduleId: 'sch-1',
        status: 'success',
        firedAt: 2_000,
        finishedAt: 2_050,
        readAt: 2_100,
      },
      {
        id: 'exec-1',
        scheduleId: 'sch-1',
        status: 'failed',
        firedAt: 1_000,
        finishedAt: 1_100,
        readAt: 1_200,
        failureRecovered: true,
        errorMsg: 'script crashed',
      },
    ];
    const { runtime, emitMock, invokeMock } = createMockRuntime(
      async (_deviceId, channel) => {
        if (channel === 'maker:schedule:list') return [scheduleRow];
        if (channel === 'maker:schedule:list-sidebar-index-runs') return sidebarIndex;
        if (channel === 'maker:schedule:list-runs') return historyRuns;
        return null;
      },
      [makeCachedSchedule({})],
    );

    await listSchedules(runtime, true);
    await flushBackgroundReconciles();

    const second = await listSchedules(runtime, true);
    expect(second.schedules[0]?.hasActiveFailure).toBe(false);
    expect(second.schedules[0]?.activeFailures).toBeNull();
    expect(second.schedules[0]?.latestRunStatus).toBe('aborted');
    expect(emitMock).toHaveBeenCalledWith({
      type: 'schedules-changed',
      data: { reason: 'failure-reconciled', executorId: 'dev-1', scheduleId: 'sch-1' },
    });
    expect(
      invokeMock.mock.calls.filter(([, channel]) => channel === 'maker:schedule:list-runs'),
    ).toHaveLength(1);
  });

  it('reconciles a read precheck failure when the host sidebar index emits a plain skipped run without hook metadata', async () => {
    const scheduleRow = {
      id: 'sch-1',
      name: 'Precheck watch',
      status: 'active',
      cronExpr: '*/5 * * * *',
      lastFiredAt: 2_000,
      lastFinishedAt: 2_050,
      updatedAt: 2_050,
    };
    const sidebarIndex = {
      runs: [
        {
          runId: 'skip-2',
          scheduleId: 'sch-1',
          sessionId: 'sess-1',
          status: 'skipped',
          firedAt: 2_000,
          finishedAt: 2_050,
        },
      ],
      inflightRunIds: [],
    };
    const historyRuns = [
      {
        id: 'skip-2',
        scheduleId: 'sch-1',
        sessionId: 'sess-1',
        status: 'skipped',
        firedAt: 2_000,
        finishedAt: 2_050,
        preRunHookResult: { decision: 'skip', checkSucceeded: true },
      },
      {
        id: 'pre-1',
        scheduleId: 'sch-1',
        sessionId: 'sess-1',
        status: 'failed',
        firedAt: 1_000,
        finishedAt: 1_100,
        readAt: 1_200,
        preRunBlocked: true,
        failureRecovered: true,
      },
    ];
    const { runtime, invokeMock } = createMockRuntime(
      async (_deviceId, channel) => {
        if (channel === 'maker:schedule:list') return [scheduleRow];
        if (channel === 'maker:schedule:list-sidebar-index-runs') return sidebarIndex;
        if (channel === 'maker:schedule:list-runs') return historyRuns;
        return null;
      },
      [
        makeCachedSchedule({
          activeFailures: { precheck: { runId: 'pre-1', firedAt: 1_000 } },
        }),
      ],
    );

    await listSchedules(runtime, true);
    await flushBackgroundReconciles();

    const res = await listSchedules(runtime, true);
    expect(res.schedules[0]?.hasActiveFailure).toBe(false);
    expect(res.schedules[0]?.activeFailures).toBeNull();
    expect(
      invokeMock.mock.calls.filter(([, channel]) => channel === 'maker:schedule:list-runs'),
    ).toHaveLength(1);
  });

  it('reconciles once on cold load when the sparse sidebar index only shows a quiet failure hiding an older read execution failure', async () => {
    const scheduleRows = [
      {
        id: 'sch-quiet',
        name: 'Quiet watch',
        status: 'active',
        cronExpr: '*/5 * * * *',
        lastFiredAt: 2_000,
        lastFinishedAt: 2_050,
        updatedAt: 2_050,
      },
      {
        id: 'sch-healthy',
        name: 'Healthy watch',
        status: 'active',
        cronExpr: '*/5 * * * *',
        lastFiredAt: 2_000,
        lastFinishedAt: 2_050,
        updatedAt: 2_050,
      },
    ];
    const sidebarIndex = {
      runs: [
        {
          runId: 'quiet-2',
          scheduleId: 'sch-quiet',
          status: 'failed',
          firedAt: 2_000,
          finishedAt: 2_050,
          preRunBlocked: true,
          preRunTransientQuiet: true,
        },
        {
          runId: 'ok-healthy',
          scheduleId: 'sch-healthy',
          status: 'success',
          firedAt: 2_000,
          finishedAt: 2_050,
          readAt: 2_060,
        },
      ],
      inflightRunIds: [],
    };
    const quietHistoryRuns = [
      {
        id: 'quiet-2',
        scheduleId: 'sch-quiet',
        status: 'failed',
        firedAt: 2_000,
        finishedAt: 2_050,
        preRunBlocked: true,
        preRunTransientQuiet: true,
      },
      {
        id: 'exec-1',
        scheduleId: 'sch-quiet',
        status: 'failed',
        firedAt: 1_000,
        finishedAt: 1_100,
        readAt: 1_200,
        errorMsg: 'script crashed',
      },
    ];
    const { runtime, emitMock, invokeMock } = createMockRuntime(async (_deviceId, channel, args) => {
      if (channel === 'maker:schedule:list') return scheduleRows;
      if (channel === 'maker:schedule:list-sidebar-index-runs') return sidebarIndex;
      if (channel === 'maker:schedule:list-runs' && args[0] === 'sch-quiet') return quietHistoryRuns;
      return null;
    });

    await listSchedules(runtime, true);
    await flushBackgroundReconciles();

    const second = await listSchedules(runtime, true);
    const quietAfter = second.schedules.find((s) => s.scheduleId === 'sch-quiet');
    const healthyAfter = second.schedules.find((s) => s.scheduleId === 'sch-healthy');
    expect(quietAfter?.hasActiveFailure).toBe(true);
    expect(quietAfter?.activeFailures).toEqual({
      execution: { runId: 'exec-1', firedAt: 1_000 },
    });
    expect(healthyAfter?.hasActiveFailure).toBe(false);
    expect(emitMock).toHaveBeenCalledTimes(1);
    expect(emitMock).toHaveBeenCalledWith({
      type: 'schedules-changed',
      data: { reason: 'failure-reconciled', executorId: 'dev-1', scheduleId: 'sch-quiet' },
    });
    expect(
      invokeMock.mock.calls.filter(([, channel]) => channel === 'maker:schedule:list-runs'),
    ).toEqual([['dev-1', 'maker:schedule:list-runs', ['sch-quiet', 30]]]);
  });

  it('reconciles once on cold load when the sidebar index is empty and restores hidden read sessionless failures without emitting for healthy schedules', async () => {
    const scheduleRows = [
      {
        id: 'sch-hidden-fail',
        name: 'Hidden fail',
        status: 'active',
        cronExpr: '*/5 * * * *',
        lastFiredAt: 2_000,
        lastFinishedAt: 2_050,
        updatedAt: 2_050,
      },
      {
        id: 'sch-sessionless-ok',
        name: 'Sessionless ok',
        status: 'active',
        cronExpr: '*/5 * * * *',
        lastFiredAt: 2_000,
        lastFinishedAt: 2_050,
        updatedAt: 2_050,
      },
    ];
    const { runtime, emitMock, invokeMock } = createMockRuntime(async (_deviceId, channel, args) => {
      if (channel === 'maker:schedule:list') return scheduleRows;
      if (channel === 'maker:schedule:list-sidebar-index-runs') return { runs: [], inflightRunIds: [] };
      if (channel === 'maker:schedule:list-runs' && args[0] === 'sch-hidden-fail') {
        return [
          {
            id: 'exec-1',
            scheduleId: 'sch-hidden-fail',
            status: 'failed',
            firedAt: 1_000,
            finishedAt: 1_100,
            readAt: 1_200,
            errorMsg: 'script crashed',
          },
        ];
      }
      if (channel === 'maker:schedule:list-runs' && args[0] === 'sch-sessionless-ok') {
        return [
          {
            id: 'ok-1',
            scheduleId: 'sch-sessionless-ok',
            status: 'success',
            firedAt: 2_000,
            finishedAt: 2_050,
            readAt: 2_060,
          },
        ];
      }
      return null;
    });

    await listSchedules(runtime, true);
    await flushBackgroundReconciles();

    expect(emitMock).toHaveBeenCalledTimes(1);
    expect(emitMock).toHaveBeenCalledWith({
      type: 'schedules-changed',
      data: { reason: 'failure-reconciled', executorId: 'dev-1', scheduleId: 'sch-hidden-fail' },
    });

    const second = await listSchedules(runtime, true);
    expect(second.schedules.find((s) => s.scheduleId === 'sch-hidden-fail')?.hasActiveFailure).toBe(true);
    expect(second.schedules.find((s) => s.scheduleId === 'sch-sessionless-ok')?.hasActiveFailure).toBe(false);
    expect(
      invokeMock.mock.calls.filter(([, channel]) => channel === 'maker:schedule:list-runs'),
    ).toHaveLength(2);
  });

  it('returns listSchedules without blocking on slow background history reconciliation', async () => {
    const deferredRuns = createDeferred<unknown[]>();
    const scheduleRow = {
      id: 'sch-1',
      name: 'Slow history',
      status: 'active',
      cronExpr: '*/5 * * * *',
      lastFiredAt: 2_000,
      lastFinishedAt: 2_050,
      updatedAt: 2_050,
    };
    const { runtime, emitMock } = createMockRuntime(
      async (_deviceId, channel) => {
        if (channel === 'maker:schedule:list') return [scheduleRow];
        if (channel === 'maker:schedule:list-sidebar-index-runs') return { runs: [], inflightRunIds: [] };
        if (channel === 'maker:schedule:list-runs') return deferredRuns.promise;
        return null;
      },
      [makeCachedSchedule({ activeFailures: { precheck: { runId: 'pre-1', firedAt: 1_000 } } })],
    );

    const first = await listSchedules(runtime, true);
    expect(first.schedules).toHaveLength(1);
    expect(first.schedules[0]?.pendingFailureReconcile).toBe(true);
    expect(emitMock).not.toHaveBeenCalled();

    deferredRuns.resolve([
      {
        id: 'skip-2',
        scheduleId: 'sch-1',
        status: 'skipped',
        firedAt: 2_000,
        finishedAt: 2_050,
        preRunHookResult: { decision: 'skip', checkSucceeded: true },
      },
    ]);
    await flushBackgroundReconciles();

    expect(runtime.schedulesCacheByDevice.get('dev-1')?.[0]?.hasActiveFailure).toBe(false);
    expect(emitMock).toHaveBeenCalledWith({
      type: 'schedules-changed',
      data: { reason: 'failure-reconciled', executorId: 'dev-1', scheduleId: 'sch-1' },
    });
  });

  it('does not overwrite concurrent delete, pause, mark-read, or newer recovery mutations while background reconciliation is in flight', async () => {
    const deferredDelete = createDeferred<unknown[]>();
    const scheduleRow = {
      id: 'sch-1',
      name: 'Mutated schedule',
      status: 'active',
      cronExpr: '*/5 * * * *',
      lastFiredAt: 2_000,
      lastFinishedAt: 2_050,
      updatedAt: 2_050,
    };
    const { runtime: deleteRuntime } = createMockRuntime(
      async (_deviceId, channel) => {
        if (channel === 'maker:schedule:list') return [scheduleRow];
        if (channel === 'maker:schedule:list-sidebar-index-runs') return { runs: [], inflightRunIds: [] };
        if (channel === 'maker:schedule:list-runs') return deferredDelete.promise;
        if (channel === 'maker:schedule:delete') return { ok: true };
        return null;
      },
      [makeCachedSchedule({})],
    );

    await listSchedules(deleteRuntime, true);
    await deleteSchedule(deleteRuntime, 'dev-1::sch-1');
    deferredDelete.resolve([
      {
        id: 'exec-1',
        scheduleId: 'sch-1',
        status: 'failed',
        firedAt: 1_000,
        finishedAt: 1_100,
        readAt: 1_200,
      },
    ]);
    await flushBackgroundReconciles();
    expect(deleteRuntime.schedulesCacheByDevice.get('dev-1')).toEqual([]);

    const deferredPause = createDeferred<unknown[]>();
    const { runtime: pauseRuntime } = createMockRuntime(
      async (_deviceId, channel) => {
        if (channel === 'maker:schedule:list') return [scheduleRow];
        if (channel === 'maker:schedule:list-sidebar-index-runs') return { runs: [], inflightRunIds: [] };
        if (channel === 'maker:schedule:list-runs') return deferredPause.promise;
        if (channel === 'maker:schedule:pause') return { ok: true };
        if (channel === 'maker:schedule:mark-schedule-runs-read') return { ok: true };
        return null;
      },
      [makeCachedSchedule({ unreadCount: 2, unreadFailedCount: 1, pendingReadCount: 2 })],
    );

    await listSchedules(pauseRuntime, true);
    await pauseSchedule(pauseRuntime, 'dev-1::sch-1');
    await markScheduleRunsRead(pauseRuntime, 'dev-1::sch-1');
    deferredPause.resolve([
      {
        id: 'ok-2',
        scheduleId: 'sch-1',
        status: 'success',
        firedAt: 2_000,
        finishedAt: 2_050,
      },
    ]);
    await flushBackgroundReconciles();

    const afterPause = pauseRuntime.schedulesCacheByDevice.get('dev-1')?.[0];
    expect(afterPause?.status).toBe('paused');
    expect(afterPause?.unreadCount).toBe(0);
    expect(afterPause?.unreadFailedCount).toBe(0);
    expect(afterPause?.hasActiveFailure).toBe(false);

    const deferredStale = createDeferred<unknown[]>();
    let listCall = 0;
    const { runtime: staleRuntime } = createMockRuntime(
      async (_deviceId, channel) => {
        if (channel === 'maker:schedule:list') {
          listCall += 1;
          return [
            {
              ...scheduleRow,
              lastFiredAt: listCall === 1 ? 2_000 : 3_000,
              lastFinishedAt: listCall === 1 ? 2_050 : 3_050,
            },
          ];
        }
        if (channel === 'maker:schedule:list-sidebar-index-runs') {
          if (listCall === 1) return { runs: [], inflightRunIds: [] };
          return {
            runs: [
              {
                runId: 'ok-3',
                scheduleId: 'sch-1',
                status: 'success',
                firedAt: 3_000,
                finishedAt: 3_050,
              },
            ],
            inflightRunIds: [],
          };
        }
        if (channel === 'maker:schedule:list-runs') return deferredStale.promise;
        return null;
      },
      [makeCachedSchedule({})],
    );

    await listSchedules(staleRuntime, true);
    await listSchedules(staleRuntime, true);
    expect(staleRuntime.schedulesCacheByDevice.get('dev-1')?.[0]?.hasActiveFailure).toBe(false);

    deferredStale.resolve([
      {
        id: 'exec-1',
        scheduleId: 'sch-1',
        status: 'failed',
        firedAt: 1_000,
        finishedAt: 1_100,
      },
    ]);
    await flushBackgroundReconciles();
    expect(staleRuntime.schedulesCacheByDevice.get('dev-1')?.[0]?.hasActiveFailure).toBe(false);

    const deferredAdvanceFirst = createDeferred<unknown[]>();
    let advanceListCall = 0;
    let advanceRunsCall = 0;
    const { runtime: advanceRuntime, invokeMock: advanceInvoke } = createMockRuntime(
      async (_deviceId, channel) => {
        if (channel === 'maker:schedule:list') {
          advanceListCall += 1;
          return [
            {
              ...scheduleRow,
              lastFiredAt: advanceListCall === 1 ? 2_000 : 3_000,
              lastFinishedAt: advanceListCall === 1 ? 2_050 : 3_050,
            },
          ];
        }
        if (channel === 'maker:schedule:list-sidebar-index-runs') return { runs: [], inflightRunIds: [] };
        if (channel === 'maker:schedule:list-runs') {
          advanceRunsCall += 1;
          if (advanceRunsCall === 1) return deferredAdvanceFirst.promise;
          return [
            {
              id: 'ok-3',
              scheduleId: 'sch-1',
              status: 'success',
              firedAt: 3_000,
              finishedAt: 3_050,
            },
          ];
        }
        return null;
      },
      [makeCachedSchedule({})],
    );

    await listSchedules(advanceRuntime, true);
    await listSchedules(advanceRuntime, true);
    deferredAdvanceFirst.resolve([
      {
        id: 'exec-1',
        scheduleId: 'sch-1',
        status: 'failed',
        firedAt: 1_000,
        finishedAt: 1_100,
      },
    ]);
    await flushBackgroundReconciles();

    expect(advanceRuntime.schedulesCacheByDevice.get('dev-1')?.[0]?.hasActiveFailure).toBe(false);
    expect(
      advanceInvoke.mock.calls.filter(([, channel]) => channel === 'maker:schedule:list-runs'),
    ).toHaveLength(2);
  });

  it('preserves pendingFailureReconcile after an inconclusive short listScheduleRuns read so the next listSchedules retries the 30-run reconciliation', async () => {
    const scheduleRow = {
      id: 'sch-1',
      name: 'Popover short read',
      status: 'active',
      cronExpr: '*/5 * * * *',
      lastFiredAt: 10_000,
      lastFinishedAt: 10_050,
      updatedAt: 10_050,
    };
    const eightQuietRuns = Array.from({ length: 8 }, (_, idx) => ({
      id: `quiet-${idx}`,
      scheduleId: 'sch-1',
      status: 'failed',
      firedAt: 10_000 - idx * 100,
      finishedAt: 10_050 - idx * 100,
      readAt: 10_060 - idx * 100,
      preRunBlocked: true,
      preRunTransientQuiet: true,
    }));
    const fullHistoryRuns = [
      ...eightQuietRuns,
      {
        id: 'ok-older',
        scheduleId: 'sch-1',
        status: 'success',
        firedAt: 2_000,
        finishedAt: 2_050,
      },
      {
        id: 'exec-1',
        scheduleId: 'sch-1',
        status: 'failed',
        firedAt: 1_000,
        finishedAt: 1_100,
        failureRecovered: true,
      },
    ];
    let thirtyRunAttempts = 0;
    const { runtime, invokeMock } = createMockRuntime(
      async (_deviceId, channel, args) => {
        if (channel === 'maker:schedule:list') return [scheduleRow];
        if (channel === 'maker:schedule:list-sidebar-index-runs') return { runs: [], inflightRunIds: [] };
        if (channel === 'maker:schedule:list-runs') {
          const limit = args[1] as number;
          if (limit === 8) return eightQuietRuns;
          thirtyRunAttempts += 1;
          if (thirtyRunAttempts === 1) throw new Error('INVOKE_TIMEOUT');
          return fullHistoryRuns;
        }
        return null;
      },
      [makeCachedSchedule({})],
    );

    await listSchedules(runtime, true);
    await flushBackgroundReconciles();
    expect(runtime.schedulesCacheByDevice.get('dev-1')?.[0]?.pendingFailureReconcile).toBe(true);

    await listScheduleRuns(runtime, 'dev-1::sch-1', 8);
    expect(runtime.schedulesCacheByDevice.get('dev-1')?.[0]?.hasActiveFailure).toBe(true);
    expect(runtime.schedulesCacheByDevice.get('dev-1')?.[0]?.pendingFailureReconcile).toBe(true);

    await listSchedules(runtime, true);
    await flushBackgroundReconciles();
    expect(runtime.schedulesCacheByDevice.get('dev-1')?.[0]?.hasActiveFailure).toBe(false);
    expect(runtime.schedulesCacheByDevice.get('dev-1')?.[0]?.pendingFailureReconcile).toBeUndefined();
    expect(
      invokeMock.mock.calls.filter(([, channel, args]) => channel === 'maker:schedule:list-runs' && args[1] === 30),
    ).toHaveLength(2);
  });

  it('reconciles a newly omitted read sessionless failure on warm refresh of a previously healthy schedule', async () => {
    const scheduleRow = {
      id: 'sch-1',
      name: 'Healthy then failed',
      status: 'active',
      cronExpr: '*/5 * * * *',
      lastFiredAt: 2_000,
      lastFinishedAt: 2_050,
      updatedAt: 2_050,
    };
    const staleSuccessIndex = {
      runs: [
        {
          runId: 'ok-1',
          scheduleId: 'sch-1',
          sessionId: 'sess-1',
          status: 'success',
          firedAt: 1_000,
          finishedAt: 1_050,
          readAt: 1_060,
        },
      ],
      inflightRunIds: [],
    };
    const { runtime, emitMock, invokeMock } = createMockRuntime(
      async (_deviceId, channel) => {
        if (channel === 'maker:schedule:list') return [scheduleRow];
        if (channel === 'maker:schedule:list-sidebar-index-runs') return staleSuccessIndex;
        if (channel === 'maker:schedule:list-runs') {
          return [
            {
              id: 'exec-2',
              scheduleId: 'sch-1',
              status: 'failed',
              firedAt: 2_000,
              finishedAt: 2_050,
              readAt: 2_060,
              errorMsg: 'read elsewhere',
            },
            {
              id: 'ok-1',
              scheduleId: 'sch-1',
              sessionId: 'sess-1',
              status: 'success',
              firedAt: 1_000,
              finishedAt: 1_050,
              readAt: 1_060,
            },
          ];
        }
        return null;
      },
      [
        makeCachedSchedule({
          hasActiveFailure: false,
          activeFailures: null,
          latestRunStatus: 'success',
          latestRunAt: 1_000,
          lastFiredAt: 1_000,
          lastFinishedAt: 1_050,
        }),
      ],
    );

    await listSchedules(runtime, true);
    await flushBackgroundReconciles();

    const after = runtime.schedulesCacheByDevice.get('dev-1')?.[0];
    expect(after?.hasActiveFailure).toBe(true);
    expect(after?.activeFailures).toEqual({ execution: { runId: 'exec-2', firedAt: 2_000 } });
    expect(emitMock).toHaveBeenCalledWith({
      type: 'schedules-changed',
      data: { reason: 'failure-reconciled', executorId: 'dev-1', scheduleId: 'sch-1' },
    });

    await listSchedules(runtime, true);
    expect(
      invokeMock.mock.calls.filter(([, channel]) => channel === 'maker:schedule:list-runs'),
    ).toHaveLength(1);
  });

  it('reconciles on cold load when the sidebar index only holds a non-recovering aborted run at lastFiredAt', async () => {
    const scheduleRow = {
      id: 'sch-1',
      name: 'Aborted latest',
      status: 'active',
      cronExpr: '*/5 * * * *',
      lastFiredAt: 2_000,
      lastFinishedAt: 2_050,
      updatedAt: 2_050,
    };
    const { runtime, emitMock, invokeMock } = createMockRuntime(async (_deviceId, channel) => {
      if (channel === 'maker:schedule:list') return [scheduleRow];
      if (channel === 'maker:schedule:list-sidebar-index-runs') {
        return {
          runs: [
            {
              runId: 'aborted-2',
              scheduleId: 'sch-1',
              status: 'aborted',
              firedAt: 2_000,
              finishedAt: 2_050,
            },
          ],
          inflightRunIds: [],
        };
      }
      if (channel === 'maker:schedule:list-runs') {
        return [
          {
            id: 'aborted-2',
            scheduleId: 'sch-1',
            status: 'aborted',
            firedAt: 2_000,
            finishedAt: 2_050,
          },
          {
            id: 'exec-1',
            scheduleId: 'sch-1',
            status: 'failed',
            firedAt: 1_000,
            finishedAt: 1_100,
            readAt: 1_200,
            errorMsg: 'older failure',
          },
        ];
      }
      return null;
    });

    await listSchedules(runtime, true);
    await flushBackgroundReconciles();

    const after = runtime.schedulesCacheByDevice.get('dev-1')?.[0];
    expect(after?.hasActiveFailure).toBe(true);
    expect(after?.activeFailures).toEqual({ execution: { runId: 'exec-1', firedAt: 1_000 } });
    expect(emitMock).toHaveBeenCalledTimes(1);

    await listSchedules(runtime, true);
    expect(
      invokeMock.mock.calls.filter(([, channel]) => channel === 'maker:schedule:list-runs'),
    ).toHaveLength(1);
  });

  it('preserves pendingFailureReconcile during getSchedule hydration so in-flight background reconciliation still commits', async () => {
    const deferredRuns = createDeferred<unknown[]>();
    const scheduleRow = {
      id: 'sch-1',
      name: 'Hydrated schedule',
      status: 'active',
      cronExpr: '*/5 * * * *',
      lastFiredAt: 2_000,
      lastFinishedAt: 2_050,
      updatedAt: 2_050,
    };
    const { runtime, emitMock } = createMockRuntime(
      async (_deviceId, channel) => {
        if (channel === 'maker:schedule:list') return [scheduleRow];
        if (channel === 'maker:schedule:list-sidebar-index-runs') return { runs: [], inflightRunIds: [] };
        if (channel === 'maker:schedule:get') return { ...scheduleRow, prompt: 'Full prompt text' };
        if (channel === 'maker:schedule:list-runs') return deferredRuns.promise;
        return null;
      },
      [makeCachedSchedule({ activeFailures: { precheck: { runId: 'pre-1', firedAt: 1_000 } } })],
    );

    await listSchedules(runtime, true);
    const hydrated = await getSchedule(runtime, 'dev-1::sch-1');
    expect(hydrated?.prompt).toBe('Full prompt text');
    expect(hydrated?.pendingFailureReconcile).toBe(true);

    deferredRuns.resolve([
      {
        id: 'skip-2',
        scheduleId: 'sch-1',
        status: 'skipped',
        firedAt: 2_000,
        finishedAt: 2_050,
        preRunHookResult: { decision: 'skip', checkSucceeded: true },
      },
    ]);
    await flushBackgroundReconciles();

    const after = runtime.schedulesCacheByDevice.get('dev-1')?.[0];
    expect(after?.prompt).toBe('Full prompt text');
    expect(after?.hasActiveFailure).toBe(false);
    expect(after?.pendingFailureReconcile).toBeUndefined();
    expect(emitMock).toHaveBeenCalledWith({
      type: 'schedules-changed',
      data: { reason: 'failure-reconciled', executorId: 'dev-1', scheduleId: 'sch-1' },
    });
  });

  it('rejects stale foreground listScheduleRuns responses after a newer recovery has updated the cache', async () => {
    const deferredSlowPopover = createDeferred<unknown[]>();
    const scheduleRow = {
      id: 'sch-1',
      name: 'Race check',
      status: 'active',
      cronExpr: '*/5 * * * *',
      lastFiredAt: 2_000,
      lastFinishedAt: 2_050,
      updatedAt: 2_050,
    };
    const { runtime } = createMockRuntime(
      async (_deviceId, channel, args) => {
        if (channel === 'maker:schedule:list') return [scheduleRow];
        if (channel === 'maker:schedule:list-sidebar-index-runs') return { runs: [], inflightRunIds: [] };
        if (channel === 'maker:schedule:list-runs') {
          if (args[1] === 8) return deferredSlowPopover.promise;
          return [
            {
              id: 'ok-2',
              scheduleId: 'sch-1',
              status: 'success',
              firedAt: 2_000,
              finishedAt: 2_050,
              readAt: 2_060,
            },
            {
              id: 'exec-1',
              scheduleId: 'sch-1',
              status: 'failed',
              firedAt: 1_000,
              finishedAt: 1_100,
              failureRecovered: true,
            },
          ];
        }
        return null;
      },
      [makeCachedSchedule({})],
    );

    const slowPopoverPromise = listScheduleRuns(runtime, 'dev-1::sch-1', 8);

    await listSchedules(runtime, true);
    await flushBackgroundReconciles();
    expect(runtime.schedulesCacheByDevice.get('dev-1')?.[0]?.hasActiveFailure).toBe(false);
    expect(runtime.schedulesCacheByDevice.get('dev-1')?.[0]?.latestRunAt).toBe(2_000);

    deferredSlowPopover.resolve([
      {
        id: 'exec-1',
        scheduleId: 'sch-1',
        status: 'failed',
        firedAt: 1_000,
        finishedAt: 1_100,
      },
    ]);
    await slowPopoverPromise;

    const after = runtime.schedulesCacheByDevice.get('dev-1')?.[0];
    expect(after?.hasActiveFailure).toBe(false);
    expect(after?.activeFailures).toBeNull();
    expect(after?.latestRunAt).toBe(2_000);
  });

  it('bounds concurrent background failure reconciliations to one in-flight list-runs RPC per device', async () => {
    const deferredBySchedule = new Map<string, ReturnType<typeof createDeferred<unknown[]>>>([
      ['sch-1', createDeferred<unknown[]>()],
      ['sch-2', createDeferred<unknown[]>()],
      ['sch-3', createDeferred<unknown[]>()],
    ]);
    let inFlightCount = 0;
    let maxInFlightCount = 0;
    const dispatched: string[] = [];
    const scheduleRows = ['sch-1', 'sch-2', 'sch-3'].map((id) => ({
      id,
      name: id,
      status: 'active',
      cronExpr: '*/5 * * * *',
      lastFiredAt: 2_000,
      lastFinishedAt: 2_050,
      updatedAt: 2_050,
    }));
    const { runtime } = createMockRuntime(async (_deviceId, channel, args) => {
      if (channel === 'maker:schedule:list') return scheduleRows;
      if (channel === 'maker:schedule:list-sidebar-index-runs') return { runs: [], inflightRunIds: [] };
      if (channel === 'maker:schedule:list-runs') {
        const scheduleId = args[0] as string;
        dispatched.push(scheduleId);
        inFlightCount += 1;
        maxInFlightCount = Math.max(maxInFlightCount, inFlightCount);
        try {
          return await deferredBySchedule.get(scheduleId)!.promise;
        } finally {
          inFlightCount -= 1;
        }
      }
      return null;
    });

    await listSchedules(runtime, true);
    expect(dispatched).toEqual(['sch-1']);
    expect(maxInFlightCount).toBe(1);

    deferredBySchedule.get('sch-1')!.resolve([
      { id: 'ok-1', scheduleId: 'sch-1', status: 'success', firedAt: 2_000, finishedAt: 2_050 },
    ]);
    await flushBackgroundReconciles();
    expect(dispatched).toEqual(['sch-1', 'sch-2']);
    expect(maxInFlightCount).toBe(1);

    deferredBySchedule.get('sch-2')!.resolve([
      { id: 'fail-2', scheduleId: 'sch-2', status: 'failed', firedAt: 2_000, finishedAt: 2_050 },
    ]);
    await flushBackgroundReconciles();
    expect(dispatched).toEqual(['sch-1', 'sch-2', 'sch-3']);
    expect(maxInFlightCount).toBe(1);

    deferredBySchedule.get('sch-3')!.resolve([
      { id: 'ok-3', scheduleId: 'sch-3', status: 'success', firedAt: 2_000, finishedAt: 2_050 },
    ]);
    await flushBackgroundReconciles();

    expect(maxInFlightCount).toBe(1);
    const cached = runtime.schedulesCacheByDevice.get('dev-1') ?? [];
    expect(cached.find((s) => s.scheduleId === 'sch-1')?.hasActiveFailure).toBe(false);
    expect(cached.find((s) => s.scheduleId === 'sch-2')?.hasActiveFailure).toBe(true);
    expect(cached.find((s) => s.scheduleId === 'sch-3')?.hasActiveFailure).toBe(false);
  });

  it('rejects a lagging background reconciliation response after a foreground short listScheduleRuns advances latestRunAt with a newer failure', async () => {
    const deferredBgFirst = createDeferred<unknown[]>();
    const deferredBgRetry = createDeferred<unknown[]>();
    const scheduleRow = {
      id: 'sch-1',
      name: 'Short read ahead of bg',
      status: 'active',
      cronExpr: '*/5 * * * *',
      lastFiredAt: 2_000,
      lastFinishedAt: 2_050,
      updatedAt: 2_050,
    };
    const newerEightRuns = [
      {
        id: 'fail-3',
        scheduleId: 'sch-1',
        status: 'failed',
        firedAt: 3_000,
        finishedAt: 3_050,
        errorMsg: 'newer failure',
      },
      ...Array.from({ length: 7 }, (_, idx) => ({
        id: `skip-${idx}`,
        scheduleId: 'sch-1',
        status: 'skipped',
        firedAt: 2_900 - idx * 50,
        finishedAt: 2_910 - idx * 50,
      })),
    ];
    let bgCalls = 0;
    const { runtime, emitMock, invokeMock } = createMockRuntime(
      async (_deviceId, channel, args) => {
        if (channel === 'maker:schedule:list') return [scheduleRow];
        if (channel === 'maker:schedule:list-sidebar-index-runs') return { runs: [], inflightRunIds: [] };
        if (channel === 'maker:schedule:list-runs') {
          if (args[1] === 8) return newerEightRuns;
          bgCalls += 1;
          return bgCalls === 1 ? deferredBgFirst.promise : deferredBgRetry.promise;
        }
        return null;
      },
      [makeCachedSchedule({})],
    );

    await listSchedules(runtime, true);

    await listScheduleRuns(runtime, 'dev-1::sch-1', 8);
    const afterShortRead = runtime.schedulesCacheByDevice.get('dev-1')?.[0];
    expect(afterShortRead?.hasActiveFailure).toBe(true);
    expect(afterShortRead?.activeFailures).toEqual({
      execution: { runId: 'fail-3', firedAt: 3_000 },
    });
    expect(afterShortRead?.latestRunAt).toBe(3_000);
    expect(afterShortRead?.pendingFailureReconcile).toBe(true);

    deferredBgFirst.resolve([
      {
        id: 'ok-2',
        scheduleId: 'sch-1',
        status: 'success',
        firedAt: 2_000,
        finishedAt: 2_050,
      },
      {
        id: 'exec-1',
        scheduleId: 'sch-1',
        status: 'failed',
        firedAt: 1_000,
        finishedAt: 1_100,
        failureRecovered: true,
      },
    ]);
    await flushBackgroundReconciles();

    const afterStaleBg = runtime.schedulesCacheByDevice.get('dev-1')?.[0];
    expect(afterStaleBg?.hasActiveFailure).toBe(true);
    expect(afterStaleBg?.activeFailures).toEqual({
      execution: { runId: 'fail-3', firedAt: 3_000 },
    });
    expect(afterStaleBg?.latestRunAt).toBe(3_000);
    expect(afterStaleBg?.pendingFailureReconcile).toBe(true);
    expect(emitMock).not.toHaveBeenCalled();

    deferredBgRetry.resolve([
      ...newerEightRuns,
      {
        id: 'ok-2',
        scheduleId: 'sch-1',
        status: 'success',
        firedAt: 2_000,
        finishedAt: 2_050,
      },
    ]);
    await flushBackgroundReconciles();

    const afterRetryBg = runtime.schedulesCacheByDevice.get('dev-1')?.[0];
    expect(afterRetryBg?.hasActiveFailure).toBe(true);
    expect(afterRetryBg?.activeFailures).toEqual({
      execution: { runId: 'fail-3', firedAt: 3_000 },
    });
    expect(afterRetryBg?.latestRunAt).toBe(3_000);
    expect(afterRetryBg?.pendingFailureReconcile).toBeUndefined();
    expect(
      invokeMock.mock.calls.filter(([, channel, args]) => channel === 'maker:schedule:list-runs' && args[1] === 30),
    ).toHaveLength(2);
  });
});
