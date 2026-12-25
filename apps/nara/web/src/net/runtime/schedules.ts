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
import type {
  AnswerPluginCallOutcome,
  ClearThreadAttentionResult,
  MarkThreadUnreadResult,
} from '../runtimeContract';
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
  FAILURE_RECONCILE_RUN_LIMIT,
  isFailureReconcileConclusive,
  isScheduleInFailedState,
  needsFailureHistoryReconciliation,
  parseRemoteSchedule,
  parseScheduleRuns,
  parseScheduleSidebarIndex,
  resolveScheduleActiveFailure,
  sortUnifiedSchedules,
} from '../../schedules';

const MAX_CONCURRENT_FAILURE_RECONCILES_PER_DEVICE = 1;

interface PendingReconcileTarget {
  scheduleId: string;
  startGen: number;
}

interface DeviceReconcileQueue {
  activeCount: number;
  inFlight: Set<string>;
  queued: Map<string, PendingReconcileTarget>;
}

const failureReconcileQueues = new WeakMap<BrowserRuntimeContext, Map<string, DeviceReconcileQueue>>();

function getDeviceReconcileQueue(runtime: BrowserRuntimeContext, deviceId: string): DeviceReconcileQueue {
  let byDevice = failureReconcileQueues.get(runtime);
  if (!byDevice) {
    byDevice = new Map<string, DeviceReconcileQueue>();
    failureReconcileQueues.set(runtime, byDevice);
  }
  let queue = byDevice.get(deviceId);
  if (!queue) {
    queue = { activeCount: 0, inFlight: new Set<string>(), queued: new Map<string, PendingReconcileTarget>() };
    byDevice.set(deviceId, queue);
  }
  return queue;
}

function cleanupDeviceReconcileQueue(runtime: BrowserRuntimeContext, deviceId: string, queue: DeviceReconcileQueue): void {
  if (queue.activeCount > 0 || queue.queued.size > 0) return;
  const byDevice = failureReconcileQueues.get(runtime);
  if (byDevice?.get(deviceId) === queue) {
    byDevice.delete(deviceId);
  }
}

function pumpDeviceReconcileQueue(
  runtime: BrowserRuntimeContext,
  deviceId: string,
  queue: DeviceReconcileQueue,
): void {
  while (queue.activeCount < MAX_CONCURRENT_FAILURE_RECONCILES_PER_DEVICE && queue.queued.size > 0) {
    const first = queue.queued.entries().next();
    if (first.done) break;
    const [scheduleId, target] = first.value;
    queue.queued.delete(scheduleId);
    if (runtime.scopeGeneration !== target.startGen) continue;
    const cachedBefore = runtime.schedulesCacheByDevice.get(deviceId);
    const currentBefore = cachedBefore?.find((s) => s.scheduleId === scheduleId);
    if (!currentBefore || currentBefore.pendingFailureReconcile !== true) continue;
    const startLastFiredAt = currentBefore.lastFiredAt;
    const startLastFinishedAt = currentBefore.lastFinishedAt;
    const startLatestRunAt = currentBefore.latestRunAt;
    const startLatestRunStatus = currentBefore.latestRunStatus;
    queue.activeCount += 1;
    queue.inFlight.add(scheduleId);
    let shouldRetry = false;
    void (async () => {
      try {
        const rawRuns = await runtime.controller.invoke(deviceId, 'maker:schedule:list-runs', [
          scheduleId,
          FAILURE_RECONCILE_RUN_LIMIT,
        ]);
        if (runtime.scopeGeneration !== target.startGen || !Array.isArray(rawRuns)) return;
        const runs = parseScheduleRuns(rawRuns, deviceId);
        const cached = runtime.schedulesCacheByDevice.get(deviceId);
        if (!cached) return;
        const current = cached.find((s) => s.scheduleId === scheduleId);
        if (!current || current.pendingFailureReconcile !== true) return;
        const latest = runs[0] ?? null;
        const watermarkAdvanced = Boolean(
          (current.lastFiredAt != null &&
            (startLastFiredAt == null || current.lastFiredAt > startLastFiredAt)) ||
            (current.lastFinishedAt != null && current.lastFinishedAt !== startLastFinishedAt) ||
            (current.latestRunAt != null &&
              (startLatestRunAt == null || current.latestRunAt > startLatestRunAt)),
        );
        const lagsBehindLatestRun = Boolean(
          current.latestRunStatus != null &&
            current.latestRunAt != null &&
            (latest == null || latest.firedAt < current.latestRunAt),
        );
        if (watermarkAdvanced || lagsBehindLatestRun) {
          const progressedDuringFetch =
            watermarkAdvanced || current.latestRunStatus !== startLatestRunStatus;
          if (progressedDuringFetch && !current.running) {
            shouldRetry = true;
          }
          return;
        }
        const resolved = resolveScheduleActiveFailure(runs, FAILURE_RECONCILE_RUN_LIMIT, current);
        const keepPending = Boolean(current.running && resolved.hasActiveFailure);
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
        const failureChanged = isScheduleInFailedState(current) !== resolved.hasActiveFailure;
        runtime.schedulesCacheByDevice.set(
          deviceId,
          cached.map((s) => {
            if (s.scheduleId !== scheduleId) return s;
            const { pendingFailureReconcile: _cleared, ...base } = s;
            return {
              ...base,
              ...resolved,
              ...(keepPending ? { pendingFailureReconcile: true as const } : {}),
              ...(latest && !current.running
                ? {
                    latestRunStatus: latest.status,
                    latestRunAt: latest.firedAt,
                    latestRunSessionId: latest.sessionId,
                    latestRunThreadId: latest.threadId,
                    recentRuns,
                  }
                : {}),
            };
          }),
        );
        if (failureChanged) {
          runtime.emit?.({
            type: 'schedules-changed',
            data: { reason: 'failure-reconciled', executorId: deviceId, scheduleId },
          });
        }
      } catch {
        return;
      } finally {
        queue.inFlight.delete(scheduleId);
        queue.activeCount -= 1;
        if (shouldRetry && runtime.scopeGeneration === target.startGen) {
          queue.queued.set(scheduleId, {
            scheduleId,
            startGen: target.startGen,
          });
        }
        if (queue.queued.size > 0) {
          pumpDeviceReconcileQueue(runtime, deviceId, queue);
        } else {
          cleanupDeviceReconcileQueue(runtime, deviceId, queue);
        }
      }
    })();
  }
  cleanupDeviceReconcileQueue(runtime, deviceId, queue);
}

function scheduleBackgroundFailureReconcile(
  runtime: BrowserRuntimeContext,
  deviceId: string,
  scheduleId: string,
  startGen: number,
): void {
  const queue = getDeviceReconcileQueue(runtime, deviceId);
  if (queue.inFlight.has(scheduleId)) return;
  queue.queued.set(scheduleId, {
    scheduleId,
    startGen,
  });
  pumpDeviceReconcileQueue(runtime, deviceId, queue);
}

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
              const reconcileIds: string[] = [];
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
                  if (
                    rawSidebarIndex != null &&
                    needsFailureHistoryReconciliation(previous, item, summary)
                  ) {
                    parsed.push({ ...item, pendingFailureReconcile: true });
                    reconcileIds.push(item.scheduleId);
                  } else {
                    parsed.push(item);
                  }
                }
              }
              runtime.schedulesCacheByDevice.set(runner.deviceId, parsed);
              for (const scheduleId of reconcileIds) {
                scheduleBackgroundFailureReconcile(runtime, runner.deviceId, scheduleId, startGen);
              }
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
          noDeviceRead:
            runners.length > 0 &&
            !runners.some((runner) => runtime.schedulesCacheByDevice.has(runner.deviceId)),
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
      const hydrated: UnifiedSchedule = existing?.pendingFailureReconcile
        ? { ...full, pendingFailureReconcile: true }
        : full;
      if (existing) {
        runtime.schedulesCacheByDevice.set(
          parsed.executorId,
          cachedList.map((item) => (item.scheduleId === parsed.sessionId ? hydrated : item)),
        );
      } else {
        runtime.schedulesCacheByDevice.set(parsed.executorId, [...cachedList, hydrated]);
      }
      return hydrated;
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
      const beforeEntry = runtime.schedulesCacheByDevice
        .get(parsed.executorId)
        ?.find((s) => s.scheduleId === parsed.sessionId);
      const startLastFiredAt = beforeEntry?.lastFiredAt ?? null;
      const startLastFinishedAt = beforeEntry?.lastFinishedAt ?? null;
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
              const staleForCache = Boolean(
                (s.latestRunStatus != null && s.latestRunAt != null && s.latestRunAt > latest.firedAt) ||
                  (s.lastFiredAt != null &&
                    s.lastFiredAt > latest.firedAt &&
                    (startLastFiredAt == null || s.lastFiredAt > startLastFiredAt)) ||
                  (s.lastFinishedAt != null &&
                    s.lastFinishedAt !== startLastFinishedAt &&
                    (latest.finishedAt == null || s.lastFinishedAt > latest.finishedAt)),
              );
              if (staleForCache) return s;
              const resolved = resolveScheduleActiveFailure(runs, limit, s);
              const clearPending = isFailureReconcileConclusive(runs, limit, resolved);
              const { pendingFailureReconcile: _cleared, ...base } = s;
              return {
                ...base,
                ...resolved,
                ...(!clearPending && s.pendingFailureReconcile ? { pendingFailureReconcile: true as const } : {}),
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

function isStaleClearAttentionResult(raw: unknown): boolean {
  if (raw === 'stale-token') return true;
  if (!raw || typeof raw !== 'object') return false;
  const record = raw as { cleared?: unknown; status?: unknown; reason?: unknown };
  return (
    record.cleared === false ||
    record.status === 'stale-token' ||
    record.reason === 'stale-token'
  );
}

function isConfirmedClearAttentionResult(raw: unknown): boolean {
  if (raw === true) return true;
  if (!raw || typeof raw !== 'object') return false;
  const record = raw as { cleared?: unknown; status?: unknown };
  return record.cleared === true || record.status === 'cleared';
}

export async function clearThreadAttention(
  runtime: BrowserRuntimeContext,
  threadKey: string,
  stillViewing?: () => boolean,
  expectedCompletionToken?: string | null,
): Promise<ClearThreadAttentionResult> {
  const assertStillViewing = () => {
    if (stillViewing && !stillViewing()) throw new Error('Read receipt superseded');
  };
  assertStillViewing();
  const token =
    typeof expectedCompletionToken === 'string' && expectedCompletionToken.trim()
      ? expectedCompletionToken.trim()
      : undefined;
  const execute = async (): Promise<ClearThreadAttentionResult> => {
    const parsed = parseThreadKey(threadKey);
    if (!parsed) return true;
    await runtime.controller.ensureLink(parsed.executorId);
    try {
      const raw = await runtime.controller.invoke(
        parsed.executorId,
        'notification:clear-session-attention',
        token ? [parsed.sessionId, 'explicit', token] : [parsed.sessionId, 'explicit'],
        { beforeDispatch: assertStillViewing },
      );
      if (isStaleClearAttentionResult(raw)) return 'stale-token';
      const confirmed = isConfirmedClearAttentionResult(raw);
      if (confirmed || (!token && !runtime.aggregator.getConfirmedManualUnreadToken(threadKey))) {
        runtime.aggregator.clearManualUnread(threadKey, token);
        return true;
      }
      return 'unconfirmed';
    } catch (err) {
      if (!isUnsupportedScheduleChannelError(err) && !deviceLacksChannel(err)) throw err;
      return false;
    }
  };
  return token
    ? runtime.runOrProxy('clearThreadAttentionGuarded', [threadKey, token], execute)
    : runtime.runOrProxy('clearThreadAttention', [threadKey], execute);
}

export async function markThreadUnread(
  runtime: BrowserRuntimeContext,
  threadKey: string,
): Promise<MarkThreadUnreadResult> {
  return runtime.runOrProxy('markThreadUnread', [threadKey], async (): Promise<MarkThreadUnreadResult> => {
    const parsed = parseThreadKey(threadKey);
    if (!parsed) return { marked: false };
    await runtime.controller.ensureLink(parsed.executorId);
    try {
      const seqBefore = runtime.aggregator.getActivityPushSeq();
      const raw = await runtime.controller.invoke(
        parsed.executorId,
        'notification:mark-session-unread',
        [parsed.sessionId],
      );
      const record =
        raw && typeof raw === 'object'
          ? (raw as { marked?: unknown; completionToken?: unknown })
          : null;
      if (record?.marked !== true) {
        return { marked: false };
      }
      const completionToken =
        typeof record.completionToken === 'string' && record.completionToken.trim()
          ? record.completionToken.trim()
          : undefined;
      runtime.aggregator.recordManualUnread(threadKey, completionToken, seqBefore);
      return {
        marked: true,
        ...(completionToken ? { completionToken } : {}),
      };
    } catch (err) {
      if (!isUnsupportedScheduleChannelError(err) && !deviceLacksChannel(err)) throw err;
      return { marked: false, unsupported: true };
    }
  });
}
