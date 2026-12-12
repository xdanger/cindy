import type { BrowserRuntimeContext } from './context';
import {
  ANSWER_PLUGIN_CALL_RPC_TIMEOUT_MS,
  LIST_SCHEDULES_RPC_TIMEOUT_MS,
  ANSWER_PLUGIN_CALL_UNCONFIRMED,
} from './constants';
import { refusedBeforeRunning, isTimeoutInvokeError } from './helpers';
import { getDeviceListSnapshotMeta } from '../browserController';
import {
  isDeviceMissingChannelError as deviceLacksChannel,
  isUnsupportedChannelError as isUnsupportedScheduleChannelError,
} from '../channelErrors';
import type { AnswerPluginCallOutcome } from '../runtimeContract';
import { parseThreadKey } from '../../threadKey';
import {
  RICH_ANSWER_CALL_CHANNEL,
  type RichCallRequest,
  type RichPluginCallResult,
} from '@cindy/maker-shared/rich-answer';
import type {
  RunnerSyncError,
  RunScheduleNowResult,
  ScheduleRunEntry,
  SchedulesResponse,
  UnifiedSchedule,
} from '../../types';
import {
  needsFailureHistoryReconciliation,
  parseRemoteSchedule,
  parseScheduleRuns,
  parseScheduleSidebarIndex,
  resolveScheduleActiveFailure,
  sortUnifiedSchedules,
} from '../../schedules';

const MISSING_SUMMARY_RECONCILE_RUN_LIMIT = 30;

export async function listSchedules(runtime: BrowserRuntimeContext, force = false, targetDeviceIds?: readonly string[] | null): Promise<SchedulesResponse> {
  const normalizedTargets =
    targetDeviceIds && targetDeviceIds.length > 0
      ? [...new Set(targetDeviceIds.filter((id): id is string => typeof id === 'string' && id.length > 0))].sort()
      : null;
  return runtime.runOrProxy(
    'listSchedules',
    [force, normalizedTargets],
    async () => {
      const flightKey = normalizedTargets ? normalizedTargets.join(',') : '__all__';
      if (!force) {
        const existingFlight = runtime.inFlightListSchedules.get(flightKey);
        if (existingFlight) return existingFlight;
        if (normalizedTargets) {
          const allFlight = runtime.inFlightListSchedules.get('__all__');
          if (allFlight) return allFlight;
        }
      }
      const targetSet = normalizedTargets ? new Set(normalizedTargets) : null;
      const startGen = runtime.scopeGeneration;
      const work = (async (): Promise<SchedulesResponse> => {
        const rawRunners = await runtime.controller.listDevices();
        const listMeta = getDeviceListSnapshotMeta(rawRunners);
        const directoryComplete =
          listMeta?.allDirectoriesConfirmed ?? listMeta?.directoryConfirmed ?? true;
        const runners = rawRunners.filter((r) => !r.isSelf);
        if (runtime.scopeGeneration !== startGen) {
          return { schedules: [], errors: [], directoryComplete: false };
        }
        if (listMeta?.interruptedBySuspend) {
          const fallbackRunners =
            runners.length > 0 ? runners : runtime.cachedRunners.filter((r) => !r.isSelf);
          const fallbackById = new Map(fallbackRunners.map((r) => [r.deviceId, r]));
          const merged: UnifiedSchedule[] = [];
          for (const [deviceId, list] of runtime.schedulesCacheByDevice.entries()) {
            const runner = fallbackById.get(deviceId);
            if (!runner) continue;
            const online = Boolean(runner.online && runner.remoteControlEnabled);
            for (const item of list) {
              merged.push({
                ...item,
                executorName: runner.name,
                executorOnline: online,
                running: online ? item.running : false,
              });
            }
          }
          return {
            schedules: sortUnifiedSchedules(merged),
            errors: [],
            directoryComplete: false,
            interruptedBySuspend: true,
          };
        }
        const runnerById = new Map(runners.map((r) => [r.deviceId, r]));
        const onlineRunners = runners.filter(
          (r) =>
            r.online &&
            r.remoteControlEnabled &&
            (!targetSet || targetSet.has(r.deviceId)),
        );
        const errors: RunnerSyncError[] = [];

        await Promise.all(
          onlineRunners.map(async (runner) => {
            try {
              await runtime.controller.ensureLink(runner.deviceId);
              const [rawSchedules, rawSidebarIndex] = await Promise.all([
                runtime.controller.invoke(runner.deviceId, 'maker:schedule:list', [
                  null,
                  { summaryOnly: true },
                ]),
                runtime.controller
                  .invoke(runner.deviceId, 'maker:schedule:list-sidebar-index-runs', [])
                  .catch((err) => {
                    if (isUnsupportedScheduleChannelError(err)) return null;
                    throw err;
                  }),
              ]);
              if (runtime.scopeGeneration !== startGen) return;
              const prevById = new Map(
                (runtime.schedulesCacheByDevice.get(runner.deviceId) ?? []).map((item) => [
                  item.scheduleId,
                  item,
                ]),
              );
              const { byScheduleId } = parseScheduleSidebarIndex(rawSidebarIndex, runner.deviceId);
              const rows = Array.isArray(rawSchedules) ? rawSchedules : [];
              const parsed: UnifiedSchedule[] = [];
              const needsHistoryReconcile: Array<{ index: number; item: UnifiedSchedule }> = [];
              for (const row of rows) {
                const rowId =
                  row && typeof row === 'object' && typeof (row as { id?: unknown }).id === 'string'
                    ? (row as { id: string }).id
                    : null;
                const previous = rowId ? prevById.get(rowId) ?? null : null;
                const summary = rowId ? byScheduleId.get(rowId) : undefined;
                const item = parseRemoteSchedule(
                  row,
                  { id: runner.deviceId, name: runner.name, online: true },
                  summary,
                  {
                    summaryOnly: true,
                    previous,
                  },
                );
                if (item) {
                  const index = parsed.push(item) - 1;
                  if (
                    rawSidebarIndex != null &&
                    needsFailureHistoryReconciliation(previous, item, summary)
                  ) {
                    needsHistoryReconcile.push({ index, item });
                  }
                }
              }
              if (needsHistoryReconcile.length > 0) {
                await Promise.all(
                  needsHistoryReconcile.map(async ({ index, item }) => {
                    try {
                      const rawRuns = await runtime.controller.invoke(
                        runner.deviceId,
                        'maker:schedule:list-runs',
                        [item.scheduleId, MISSING_SUMMARY_RECONCILE_RUN_LIMIT],
                      );
                      if (runtime.scopeGeneration !== startGen) return;
                      if (!Array.isArray(rawRuns)) {
                        parsed[index] = { ...item, pendingFailureReconcile: true };
                        return;
                      }
                      const runs = parseScheduleRuns(rawRuns, runner.deviceId);
                      const resolved = resolveScheduleActiveFailure(
                        runs,
                        MISSING_SUMMARY_RECONCILE_RUN_LIMIT,
                        item,
                      );
                      const latest = runs[0] ?? null;
                      const recentRuns = runs.slice(0, 8).map((r) => ({
                        id: r.id,
                        status: r.status,
                        firedAt: r.firedAt,
                        finishedAt: r.finishedAt,
                        sessionId: r.sessionId,
                        threadId: r.threadId,
                        readAt: r.readAt,
                        ...(r.failureRecovered ? { failureRecovered: true } : {}),
                        ...(r.preRunTransientQuiet ? { preRunTransientQuiet: true } : {}),
                      }));
                      const { pendingFailureReconcile: _cleared, ...base } = item;
                      parsed[index] = {
                        ...base,
                        ...resolved,
                        ...(latest
                          ? {
                              latestRunStatus: latest.status,
                              latestRunAt: latest.firedAt,
                              latestRunSessionId: latest.sessionId,
                              latestRunThreadId: latest.threadId,
                              recentRuns,
                            }
                          : {}),
                      };
                    } catch {
                      if (runtime.scopeGeneration !== startGen) return;
                      parsed[index] = { ...item, pendingFailureReconcile: true };
                    }
                  }),
                );
                if (runtime.scopeGeneration !== startGen) return;
              }
              runtime.schedulesCacheByDevice.set(runner.deviceId, parsed);
            } catch (err) {
              const message = err instanceof Error ? err.message : String(err ?? '');
              if (isUnsupportedScheduleChannelError(err)) {
                runtime.schedulesCacheByDevice.set(runner.deviceId, []);
                return;
              }
              errors.push({
                executorId: runner.deviceId,
                executorName: runner.name,
                error: message || 'Failed to sync automations',
              });
            }
          }),
        );

        if (runtime.scopeGeneration !== startGen) {
          return { schedules: [], errors: [], directoryComplete: false };
        }

        const merged: UnifiedSchedule[] = [];
        for (const [deviceId, list] of runtime.schedulesCacheByDevice.entries()) {
          const runner = runnerById.get(deviceId);
          if (!runner) continue;
          const online = Boolean(runner.online && runner.remoteControlEnabled);
          for (const item of list) {
            merged.push({
              ...item,
              executorName: runner.name,
              executorOnline: online,
              running: online ? item.running : false,
            });
          }
        }

        return {
          schedules: sortUnifiedSchedules(merged),
          errors,
          directoryComplete,
        };
      })();

      runtime.inFlightListSchedules.set(flightKey, work);
      try {
        return await work;
      } finally {
        if (runtime.inFlightListSchedules.get(flightKey) === work) {
          runtime.inFlightListSchedules.delete(flightKey);
        }
      }
    },
    { retryOnFailover: true, timeoutMs: LIST_SCHEDULES_RPC_TIMEOUT_MS },
  );
}

export async function getSchedule(runtime: BrowserRuntimeContext, scheduleKey: string): Promise<UnifiedSchedule | null> {
  return runtime.runOrProxy(
    'getSchedule',
    [scheduleKey],
    async () => {
      const parsed = parseThreadKey(scheduleKey);
      if (!parsed) throw new Error('Invalid schedule id');
      const startGen = runtime.scopeGeneration;
      await runtime.controller.ensureLink(parsed.executorId);
      const raw = await runtime.controller.invoke(parsed.executorId, 'maker:schedule:get', [
        parsed.sessionId,
      ]);
      if (runtime.scopeGeneration !== startGen) return null;
      if (!raw || typeof raw !== 'object') return null;
      const runners = await runtime.controller.listDevices().catch(() => []);
      if (runtime.scopeGeneration !== startGen) return null;
      const cachedList = runtime.schedulesCacheByDevice.get(parsed.executorId) ?? [];
      const existing = cachedList.find((item) => item.scheduleId === parsed.sessionId) ?? null;
      const runner = runners.find((r) => r.deviceId === parsed.executorId);
      const full = parseRemoteSchedule(
        raw,
        {
          id: parsed.executorId,
          name: runner?.name ?? existing?.executorName ?? parsed.executorId,
          online: runner ? Boolean(runner.online && runner.remoteControlEnabled) : true,
        },
        existing
          ? {
              running: existing.running,
              unreadCount: existing.unreadCount,
              unreadFailedCount: existing.unreadFailedCount,
              ...(typeof existing.pendingReadCount === 'number'
                ? { pendingReadCount: existing.pendingReadCount }
                : {}),
              ...(typeof existing.hasActiveFailure === 'boolean'
                ? { hasActiveFailure: existing.hasActiveFailure }
                : {}),
              ...(existing.activeFailures !== undefined ? { activeFailures: existing.activeFailures } : {}),
              latestRunStatus: existing.latestRunStatus,
              latestRunAt: existing.latestRunAt,
              latestRunSessionId: existing.latestRunSessionId,
              sessionIds: new Set<string>(),
            }
          : null,
        { summaryOnly: false, previous: existing },
      );
      if (!full) return null;
      if (existing) {
        runtime.schedulesCacheByDevice.set(
          parsed.executorId,
          cachedList.map((item) => (item.scheduleId === parsed.sessionId ? full : item)),
        );
      } else {
        runtime.schedulesCacheByDevice.set(parsed.executorId, [...cachedList, full]);
      }
      return full;
    },
    { retryOnFailover: true, timeoutMs: LIST_SCHEDULES_RPC_TIMEOUT_MS },
  );
}

export async function listScheduleRuns(runtime: BrowserRuntimeContext, scheduleKey: string, limit = 30): Promise<ScheduleRunEntry[]> {
  return runtime.runOrProxy(
    'listScheduleRuns',
    [scheduleKey, limit],
    async () => {
      const parsed = parseThreadKey(scheduleKey);
      if (!parsed) throw new Error('Invalid schedule id');
      const startGen = runtime.scopeGeneration;
      await runtime.controller.ensureLink(parsed.executorId);
      const raw = await runtime.controller.invoke(parsed.executorId, 'maker:schedule:list-runs', [
        parsed.sessionId,
        limit,
      ]);
      if (runtime.scopeGeneration !== startGen) return [];
      const runs = parseScheduleRuns(raw, parsed.executorId);
      const latest = runs[0] ?? null;
      if (latest) {
        const recentRuns = runs.slice(0, 8).map((r) => ({
          id: r.id,
          status: r.status,
          firedAt: r.firedAt,
          finishedAt: r.finishedAt,
          sessionId: r.sessionId,
          threadId: r.threadId,
          readAt: r.readAt,
          ...(r.failureRecovered ? { failureRecovered: true } : {}),
          ...(r.preRunTransientQuiet ? { preRunTransientQuiet: true } : {}),
        }));
        const cached = runtime.schedulesCacheByDevice.get(parsed.executorId);
        if (cached) {
          runtime.schedulesCacheByDevice.set(
            parsed.executorId,
            cached.map((s) => {
              if (s.scheduleId !== parsed.sessionId) return s;
              const { pendingFailureReconcile: _cleared, ...base } = s;
              return {
                ...base,
                ...resolveScheduleActiveFailure(runs, limit, s),
                latestRunStatus: latest.status,
                latestRunAt: latest.firedAt,
                latestRunSessionId: latest.sessionId,
                latestRunThreadId: latest.threadId,
                recentRuns,
              };
            }),
          );
        }
      }
      return runs;
    },
    { retryOnFailover: true },
  );
}

export async function callAnswerPlugin(
  runtime: BrowserRuntimeContext,
  threadId: string,
  request: RichCallRequest,
  receiptKey: string,
): Promise<AnswerPluginCallOutcome> {
  try {
    return await runtime.runOrProxy(
      'callAnswerPlugin',
      [threadId, request, receiptKey],
      () => callAnswerPluginOnce(runtime, threadId, request, receiptKey),
      { timeoutMs: ANSWER_PLUGIN_CALL_RPC_TIMEOUT_MS },
    );
  } catch (err) {
    const code = err && typeof err === 'object' ? (err as { code?: unknown }).code : undefined;
    if (code === 'RPC_TIMEOUT' || code === 'LEADER_CHANGED') return ANSWER_PLUGIN_CALL_UNCONFIRMED;
    throw err;
  }
}

function callAnswerPluginOnce(
  runtime: BrowserRuntimeContext,
  threadId: string,
  request: RichCallRequest,
  receiptKey: string,
): Promise<AnswerPluginCallOutcome> {
  const key = `${threadId}\0${receiptKey}\0${JSON.stringify(request)}`;
  const running = runtime.answerPluginCalls.get(key);
  if (running) return running;
  const call = (async (): Promise<AnswerPluginCallOutcome> => {
    const parsed = runtime.requireThreadKey(threadId);
    let written = false;
    try {
      await runtime.controller.ensureLink(parsed.executorId);
      return await runtime.controller.invoke<RichPluginCallResult>(
        parsed.executorId,
        RICH_ANSWER_CALL_CHANNEL,
        [parsed.sessionId, request],
        { onRequestWritten: () => { written = true; }, noResultCache: true },
      );
    } catch (err) {
      if (!written || refusedBeforeRunning(err)) throw err;
      return ANSWER_PLUGIN_CALL_UNCONFIRMED;
    }
  })().finally(() => {
    runtime.answerPluginCalls.delete(key);
  });
  runtime.answerPluginCalls.set(key, call);
  return call;
}

function mutateSchedule(
  runtime: BrowserRuntimeContext,
  method: 'pauseSchedule' | 'resumeSchedule' | 'markScheduleRunsRead',
  scheduleKey: string,
  channel: string,
  reason: string,
  patch: Partial<UnifiedSchedule>,
): Promise<void> {
  return runtime.runOrProxy(method, [scheduleKey], async () => {
    const parsed = parseThreadKey(scheduleKey);
    if (!parsed) throw new Error('Invalid schedule id');
    const startGen = runtime.scopeGeneration;
    await runtime.controller.ensureLink(parsed.executorId);
    await runtime.controller.invoke(parsed.executorId, channel, [parsed.sessionId]);
    if (runtime.scopeGeneration !== startGen) return;
    const cached = runtime.schedulesCacheByDevice.get(parsed.executorId);
    if (cached) {
      runtime.schedulesCacheByDevice.set(
        parsed.executorId,
        cached.map((s) => (s.scheduleId === parsed.sessionId ? { ...s, ...patch } : s)),
      );
    }
    runtime.emit({
      type: 'schedules-changed',
      data: { reason, executorId: parsed.executorId, scheduleId: parsed.sessionId },
    });
  });
}

export function pauseSchedule(runtime: BrowserRuntimeContext, scheduleKey: string): Promise<void> {
  return mutateSchedule(runtime, 'pauseSchedule', scheduleKey, 'maker:schedule:pause', 'pause', {
    status: 'paused',
    running: false,
    unreadCount: 0,
    unreadFailedCount: 0,
    pendingReadCount: 0,
  });
}

export function resumeSchedule(runtime: BrowserRuntimeContext, scheduleKey: string): Promise<void> {
  return mutateSchedule(runtime, 'resumeSchedule', scheduleKey, 'maker:schedule:resume', 'resume', {
    status: 'active',
  });
}

export async function runScheduleNow(runtime: BrowserRuntimeContext, scheduleKey: string): Promise<RunScheduleNowResult> {
  try {
    return await runtime.runOrProxy(
      'runScheduleNow',
      [scheduleKey],
      async () => {
        const parsed = parseThreadKey(scheduleKey);
        if (!parsed) throw new Error('Invalid schedule id');
        const startGen = runtime.scopeGeneration;
        await runtime.controller.ensureLink(parsed.executorId);
        try {
          await runtime.controller.invoke(parsed.executorId, 'maker:schedule:run-now', [
            parsed.sessionId,
          ]);
          if (runtime.scopeGeneration !== startGen) return {};
          runtime.emit({
            type: 'schedules-changed',
            data: { reason: 'run-now', executorId: parsed.executorId, scheduleId: parsed.sessionId },
          });
          return {};
        } catch (err) {
          if (isTimeoutInvokeError(err)) {
            const inflight = await runtime.controller
              .invoke(parsed.executorId, 'maker:schedule:get-inflight-count', [parsed.sessionId])
              .then((n) => (typeof n === 'number' && Number.isFinite(n) ? n : 0))
              .catch(() => 1);
            if (runtime.scopeGeneration !== startGen) return { uncertainTimeout: true };
            const cached = runtime.schedulesCacheByDevice.get(parsed.executorId);
            if (cached && inflight > 0) {
              runtime.schedulesCacheByDevice.set(
                parsed.executorId,
                cached.map((s) =>
                  s.scheduleId === parsed.sessionId ? { ...s, running: true } : s,
                ),
              );
            }
            runtime.emit({
              type: 'schedules-changed',
              data: {
                reason: 'run-now-timeout',
                executorId: parsed.executorId,
                scheduleId: parsed.sessionId,
              },
            });
            return { uncertainTimeout: true };
          }
          throw err;
        }
      },
      { timeoutMs: 75_000 },
    );
  } catch (err) {
    const code = err && typeof err === 'object' ? (err as { code?: unknown }).code : undefined;
    if (code === 'RPC_TIMEOUT' || code === 'LEADER_CHANGED') {
      return { uncertainTimeout: true };
    }
    throw err;
  }
}

export async function deleteSchedule(
  runtime: BrowserRuntimeContext,
  scheduleKey: string,
  target?: {
        source?: string | null;
        workingDir?: string | null;
        projectConfigId?: string | null;
      },
): Promise<void> {
  return runtime.runOrProxy('deleteSchedule', [scheduleKey, target], async () => {
    const parsed = parseThreadKey(scheduleKey);
    if (!parsed) throw new Error('Invalid schedule id');
    const startGen = runtime.scopeGeneration;
    await runtime.controller.ensureLink(parsed.executorId);
    const cachedBefore = runtime.schedulesCacheByDevice.get(parsed.executorId);
    const existing = cachedBefore?.find((s) => s.scheduleId === parsed.sessionId);
    const source = target?.source ?? existing?.source ?? null;
    const workingDir = target?.workingDir ?? existing?.workingDir ?? null;
    const projectConfigId = target?.projectConfigId ?? existing?.projectConfigId ?? null;
    if (source === 'project' && workingDir && projectConfigId) {
      await runtime.controller.invoke(
        parsed.executorId,
        'maker:project-automation:remove-schedule',
        [{ workingDir, id: projectConfigId }],
      );
    } else {
      await runtime.controller.invoke(parsed.executorId, 'maker:schedule:delete', [parsed.sessionId]);
    }
    if (runtime.scopeGeneration !== startGen) return;
    const cached = runtime.schedulesCacheByDevice.get(parsed.executorId);
    if (cached) {
      runtime.schedulesCacheByDevice.set(
        parsed.executorId,
        cached.filter((s) => s.scheduleId !== parsed.sessionId),
      );
    }
    runtime.emit({
      type: 'schedules-changed',
      data: { reason: 'delete', executorId: parsed.executorId, scheduleId: parsed.sessionId },
    });
  });
}

export function markScheduleRunsRead(runtime: BrowserRuntimeContext, scheduleKey: string): Promise<void> {
  return mutateSchedule(
    runtime,
    'markScheduleRunsRead',
    scheduleKey,
    'maker:schedule:mark-schedule-runs-read',
    'mark-read',
    { unreadCount: 0, unreadFailedCount: 0, pendingReadCount: 0 },
  );
}

export async function clearThreadAttention(runtime: BrowserRuntimeContext, threadKey: string, stillViewing?: () => boolean): Promise<boolean> {
  const assertStillViewing = () => {
    if (stillViewing && !stillViewing()) throw new Error('Read receipt superseded');
  };
  assertStillViewing();
  return runtime.runOrProxy('clearThreadAttention', [threadKey], async () => {
    const parsed = parseThreadKey(threadKey);
    if (!parsed) return true;
    await runtime.controller.ensureLink(parsed.executorId);
    try {
      await runtime.controller.invoke(
        parsed.executorId,
        'notification:clear-session-attention',
        [parsed.sessionId, 'explicit'],
        { beforeDispatch: assertStillViewing },
      );
      return true;
    } catch (err) {
      if (!isUnsupportedScheduleChannelError(err) && !deviceLacksChannel(err)) throw err;
      return false;
    }
  });
}
