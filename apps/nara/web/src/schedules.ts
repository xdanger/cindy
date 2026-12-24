/**
 * Schedule / Automation data normalization, Amp-style cadence formatting,
 * reverse thread binding index, and device-agnostic sorting for Nara.
 */
import { normalizeUsageCostMoney } from '@cindy/maker-shared/usage-cost-details';
import { projectScheduleEvent } from '@cindy/maker-shared/schedule-events';
import {
  activeScheduleFailures,
  classifyScheduleFailure,
  compareFailedScheduleRuns,
  isMergedPrFollowEndedRun,
  isUnreadFailedScheduleRun,
  isUnreadScheduleRun,
  readPrecheckContext,
  readPrCheckDiagnosis,
  scheduleRunMissingPlugin,
} from '@cindy/maker-shared/schedule-model';
import type { RemoteScheduleRun } from '@cindy/maker-shared/schedule-types';
import type {
  MessageAutomationOriginInfo,
  ScheduleActiveFailures,
  ScheduleFailureCursor,
  ScheduleRecentRun,
  ScheduleRunEntry,
  ScheduleRunStatus,
  ScheduleStatus,
  UnifiedSchedule,
  UnifiedThread,
} from './types';
import { modernLocaleOf, translate, type SupportedLocale } from './i18n/core';
import { readWeekdays } from './scheduleWhen';
import { foreignZoneNames } from './scheduleZone';
import { makeThreadKey } from './threadKey';
import { collapseWorktreeDir, extractProjectBasename } from './net/projectNaming';

export const SCHEDULE_TITLE_PREFIX = '[Schedule] ';

export function isLegacyScheduledTitle(title: unknown): boolean {
  return typeof title === 'string' && title.startsWith(SCHEDULE_TITLE_PREFIX);
}

export function stripScheduleTitlePrefix(title: string): string {
  if (title.startsWith(SCHEDULE_TITLE_PREFIX)) {
    const stripped = title.slice(SCHEDULE_TITLE_PREFIX.length).trim();
    return stripped || title;
  }
  return title;
}

export function isSchedulerSessionRow(row: Record<string, unknown>): boolean {
  const source = typeof row.source === 'string' ? row.source.toLowerCase().trim() : '';
  return (
    source === 'scheduler' ||
    source === 'schedule' ||
    source === 'routine' ||
    isLegacyScheduledTitle(row.title)
  );
}

/**
 * Filters `maker:schedule:event` pushes using the shared `@cindy/maker-shared/schedule-events`
 * projection so diagnostic-only `runtime-state` / no-op pushes never trigger redundant RPCs.
 */
export function shouldRefreshSchedulesForEvent(payload: unknown): boolean {
  const projection = projectScheduleEvent(payload);
  return !(
    projection.refresh.runRefresh.mode === 'none' &&
    !projection.refresh.scheduleList &&
    !projection.refresh.sessionIndex &&
    !projection.refresh.unreadSummary &&
    projection.unreadImpact === 'none' &&
    projection.runPatch.status === 'unknown'
  );
}

function asTimestamp(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) return value;
  if (typeof value === 'string' && value.trim()) {
    const num = Number(value);
    if (Number.isFinite(num) && num > 0) return num;
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
  }
  return null;
}

function asPositiveNumber(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) return value;
  return null;
}

function readNonEmptyString(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

function parseScheduleStatus(value: unknown): ScheduleStatus {
  if (value === 'paused' || value === 'expired') return value;
  return 'active';
}

function parseRunStatus(value: unknown): ScheduleRunStatus {
  switch (value) {
    case 'running':
    case 'success':
    case 'failed':
    case 'aborted':
    case 'interrupted':
    case 'skipped':
      return value;
    default:
      return 'success';
  }
}

function parseScheduleSource(value: unknown): 'user' | 'project' | 'bot' | null {
  if (value === 'user' || value === 'project' || value === 'bot') return value;
  return null;
}

/**
 * Live-status and session-binding summary derived from `maker:schedule:list-sidebar-index-runs`.
 * Note: Desktop's sidebar index only keeps the latest run per session plus running, unread, and
 * selected failed runs — it is intentionally NOT a recent execution history query.
 */
export interface ScheduleSidebarSummary {
  running: boolean;
  unreadCount: number;
  unreadFailedCount: number;
  pendingReadCount?: number;
  hasActiveFailure?: boolean;
  hasQuietFailure?: true;
  activeFailures?: ScheduleActiveFailures | null;
  recoveredRunIds?: ReadonlySet<string>;
  nonActiveRunIds?: ReadonlySet<string>;
  latestRecoveredExecution?: ScheduleFailureCursor | null;
  latestRecoveredPrecheck?: ScheduleFailureCursor | null;
  latestRunRecovered?: boolean;
  latestSuccess?: ScheduleFailureCursor | null;
  latestHealthyCheck?: ScheduleFailureCursor | null;
  latestRunStatus: ScheduleRunStatus | null;
  latestRunAt: number | null;
  latestRunSessionId: string | null;
  sessionIds: Set<string>;
}

function hasAnyActiveFailure(failures?: ScheduleActiveFailures | null): boolean {
  return Boolean(failures?.execution || failures?.precheck);
}

function normalizeActiveFailures(
  failures?: ScheduleActiveFailures | null,
): ScheduleActiveFailures | null {
  if (!failures) return null;
  const normalized: ScheduleActiveFailures = {
    ...(failures.execution ? { execution: failures.execution } : {}),
    ...(failures.precheck ? { precheck: failures.precheck } : {}),
  };
  return hasAnyActiveFailure(normalized) ? normalized : null;
}

function pickNewerCursor(
  a?: ScheduleFailureCursor | null,
  b?: ScheduleFailureCursor | null,
): ScheduleFailureCursor | undefined {
  if (!a) return b ?? undefined;
  if (!b) return a;
  return compareFailedScheduleRuns(a, b) >= 0 ? a : b;
}

function extractActiveFailures(
  remoteRuns: readonly RemoteScheduleRun[],
  activeIds = activeScheduleFailures(remoteRuns),
): ScheduleActiveFailures | null {
  let execution: ScheduleFailureCursor | undefined;
  let precheck: ScheduleFailureCursor | undefined;
  for (const remote of remoteRuns) {
    if (!activeIds.has(remote.id)) continue;
    const candidate: ScheduleFailureCursor = {
      runId: remote.id,
      firedAt: typeof remote.firedAt === 'number' ? remote.firedAt : 0,
    };
    if (isRecoverableByHealthyCheck(remote)) {
      precheck = pickNewerCursor(precheck, candidate);
    } else {
      execution = pickNewerCursor(execution, candidate);
    }
  }
  return normalizeActiveFailures({ execution, precheck });
}

function isCursorRecoveredBySuccess(
  cursor: ScheduleFailureCursor,
  summary: ScheduleSidebarSummary,
): boolean {
  if (summary.recoveredRunIds?.has(cursor.runId)) return true;
  if (summary.nonActiveRunIds?.has(cursor.runId)) return true;
  if (
    summary.latestRecoveredExecution &&
    compareFailedScheduleRuns(summary.latestRecoveredExecution, cursor) >= 0
  ) {
    return true;
  }
  if (summary.latestSuccess) {
    return compareFailedScheduleRuns(summary.latestSuccess, cursor) >= 0;
  }
  return (
    summary.latestRunStatus === 'success' &&
    (summary.latestRunAt == null || summary.latestRunAt >= cursor.firedAt)
  );
}

function isPrecheckCursorRecoveredBySummary(
  cursor: ScheduleFailureCursor,
  summary: ScheduleSidebarSummary,
): boolean {
  if (isCursorRecoveredBySuccess(cursor, summary)) return true;
  if (
    summary.latestRecoveredPrecheck &&
    compareFailedScheduleRuns(summary.latestRecoveredPrecheck, cursor) >= 0
  ) {
    return true;
  }
  return Boolean(
    summary.latestHealthyCheck &&
      compareFailedScheduleRuns(summary.latestHealthyCheck, cursor) > 0,
  );
}

function reconcileSummaryActiveFailures(
  prev: UnifiedSchedule | null,
  summary: ScheduleSidebarSummary,
): { hasActiveFailure: boolean; activeFailures: ScheduleActiveFailures | null } {
  const prevExec = prev?.activeFailures?.execution;
  const prevPrecheck = prev?.activeFailures?.precheck;
  const keptExec =
    prevExec && !isCursorRecoveredBySuccess(prevExec, summary) ? prevExec : undefined;
  const keptPrecheck =
    prevPrecheck && !isPrecheckCursorRecoveredBySummary(prevPrecheck, summary)
      ? prevPrecheck
      : undefined;
  const merged = normalizeActiveFailures({
    execution: pickNewerCursor(summary.activeFailures?.execution, keptExec),
    precheck: pickNewerCursor(summary.activeFailures?.precheck, keptPrecheck),
  });
  if (merged) {
    return { hasActiveFailure: true, activeFailures: merged };
  }
  if (summary.hasActiveFailure === true) {
    return { hasActiveFailure: true, activeFailures: null };
  }
  if (prev?.hasActiveFailure === true && !hasAnyActiveFailure(prev.activeFailures)) {
    const legacyRecovered = Boolean(
      summary.latestRunStatus === 'success' ||
        summary.latestRunRecovered === true ||
        (summary.latestSuccess != null &&
          (prev.latestRunAt == null || summary.latestSuccess.firedAt >= prev.latestRunAt)),
    );
    if (!legacyRecovered) {
      return { hasActiveFailure: true, activeFailures: null };
    }
  }
  return { hasActiveFailure: false, activeFailures: null };
}

function inferFailureKind(
  explicit: unknown,
  preRunBlocked: boolean,
  hookStderr: unknown,
): 'precheck' | 'rate-limit' | 'execution' | undefined {
  if (explicit === 'precheck' || explicit === 'rate-limit' || explicit === 'execution') {
    return explicit;
  }
  if (preRunBlocked) {
    return typeof hookStderr === 'string' && /rate limit/i.test(hookStderr) ? 'rate-limit' : 'precheck';
  }
  return undefined;
}

function isHealthyCheckRecovery(run: RemoteScheduleRun): boolean {
  return (
    ((run.status === 'success' || run.status === 'failed' || run.status === 'skipped') &&
      run.preRunHookResult?.checkSucceeded === true) ||
    isMergedPrFollowEndedRun(run)
  );
}

function isRecoverableByHealthyCheck(run: RemoteScheduleRun): boolean {
  if (classifyScheduleFailure(run) !== 'execution') return true;
  return (
    run.status === 'interrupted' &&
    run.errorMsg === 'app restarted' &&
    !run.sessionId?.trim() &&
    !run.preRunHookResult &&
    run.costAttribution === 'unavailable'
  );
}

/**
 * Parses `maker:schedule:list-sidebar-index-runs` snapshot into per-schedule summaries
 * and a `sessionId -> scheduleId` lookup map for generated sessions.
 */
export function parseScheduleSidebarIndex(
  raw: unknown,
  executorId: string,
): {
  byScheduleId: Map<string, ScheduleSidebarSummary>;
  scheduleIdBySessionId: Map<string, string>;
} {
  const byScheduleId = new Map<string, ScheduleSidebarSummary>();
  const scheduleIdBySessionId = new Map<string, string>();
  if (!raw || typeof raw !== 'object') return { byScheduleId, scheduleIdBySessionId };

  const obj = raw as Record<string, unknown>;
  const runs = Array.isArray(obj.runs) ? obj.runs : [];
  const inflightRunIds = new Set<string>(
    Array.isArray(obj.inflightRunIds)
      ? obj.inflightRunIds.filter((id): id is string => typeof id === 'string' && id.length > 0)
      : [],
  );

  const grouped = new Map<string, ScheduleRecentRun[]>();
  const remoteRuns: RemoteScheduleRun[] = [];
  const remoteByRunId = new Map<string, RemoteScheduleRun>();
  for (const item of runs) {
    if (!item || typeof item !== 'object') continue;
    const row = item as Record<string, unknown>;
    const runId = readNonEmptyString(row.runId) ?? readNonEmptyString(row.id);
    const scheduleId = readNonEmptyString(row.scheduleId);
    if (!runId || !scheduleId) continue;
    const status = parseRunStatus(row.status);
    const effectiveStatus = inflightRunIds.has(runId) ? 'running' : status;
    const firedAt = asTimestamp(row.firedAt) ?? 0;
    const finishedAt = asTimestamp(row.finishedAt);
    const sessionId = readNonEmptyString(row.sessionId);
    const readAt = asTimestamp(row.readAt);
    const failureRecovered = row.failureRecovered === true;
    const hook =
      row.preRunHookResult && typeof row.preRunHookResult === 'object'
        ? (row.preRunHookResult as Record<string, unknown>)
        : undefined;
    const preRunBlocked =
      effectiveStatus === 'failed' && (row.preRunBlocked === true || hook?.decision === 'block');
    const preRunTransientQuiet =
      effectiveStatus === 'failed' &&
      (row.preRunTransientQuiet === true || hook?.transientQuiet === true);
    const errorMsg = readNonEmptyString(row.errorMsg);
    const resultText =
      typeof row.resultText === 'string' && row.resultText.trim() ? row.resultText.trim() : undefined;
    const failureKind = inferFailureKind(row.failureKind, preRunBlocked, hook?.stderr);
    const automationHost =
      hook?.automationHost && typeof hook.automationHost === 'object'
        ? (hook.automationHost as Record<string, unknown>)
        : undefined;

    const remoteRun: RemoteScheduleRun = {
      id: runId,
      scheduleId,
      status: effectiveStatus,
      firedAt,
      ...(finishedAt != null ? { finishedAt } : {}),
      ...(sessionId ? { sessionId } : {}),
      ...(readAt != null ? { readAt } : {}),
      ...(errorMsg ? { errorMsg } : {}),
      ...(resultText ? { resultText } : {}),
      ...(row.costAttribution === 'unavailable' ? { costAttribution: 'unavailable' as const } : {}),
      ...(failureKind ? { failureKind } : {}),
      ...(failureRecovered ? { failureRecovered: true } : {}),
      ...(preRunBlocked ? { preRunBlocked: true as const } : {}),
      ...(preRunTransientQuiet ? { preRunTransientQuiet: true as const } : {}),
      ...(hook
        ? {
            preRunHookResult: {
              ...(typeof hook.decision === 'string' ? { decision: hook.decision } : {}),
              ...(typeof hook.checkSucceeded === 'boolean' ? { checkSucceeded: hook.checkSucceeded } : {}),
              ...(typeof hook.transientQuiet === 'boolean' ? { transientQuiet: hook.transientQuiet } : {}),
              ...(typeof hook.stderr === 'string' ? { stderr: hook.stderr } : {}),
              ...(automationHost?.hostOnly === true ? { automationHost: { hostOnly: true } } : {}),
            },
          }
        : {}),
    };
    remoteRuns.push(remoteRun);
    remoteByRunId.set(runId, remoteRun);

    const entry: ScheduleRecentRun = {
      id: runId,
      status: effectiveStatus,
      firedAt,
      finishedAt,
      sessionId,
      threadId: sessionId ? makeThreadKey(executorId, sessionId) : null,
      readAt,
      ...(failureRecovered ? { failureRecovered: true } : {}),
      ...(preRunTransientQuiet ? { preRunTransientQuiet: true } : {}),
    };
    const list = grouped.get(scheduleId);
    if (list) list.push(entry);
    else grouped.set(scheduleId, [entry]);

    if (sessionId && !scheduleIdBySessionId.has(sessionId)) {
      scheduleIdBySessionId.set(sessionId, scheduleId);
    }
  }

  const activeFailures = activeScheduleFailures(remoteRuns);

  for (const [scheduleId, list] of grouped) {
    list.sort((a, b) => b.firedAt - a.firedAt || (b.id > a.id ? 1 : b.id < a.id ? -1 : 0));
    let running = false;
    let unreadCount = 0;
    let unreadFailedCount = 0;
    let pendingReadCount = 0;
    let hasQuietFailure = false;
    let executionFailure: ScheduleFailureCursor | undefined;
    let precheckFailure: ScheduleFailureCursor | undefined;
    let latestRecoveredExecution: ScheduleFailureCursor | null = null;
    let latestRecoveredPrecheck: ScheduleFailureCursor | null = null;
    let latestSuccess: ScheduleFailureCursor | null = null;
    let latestHealthyCheck: ScheduleFailureCursor | null = null;
    const recoveredRunIds = new Set<string>();
    const nonActiveRunIds = new Set<string>();
    const sessionIds = new Set<string>();
    for (const run of list) {
      if (run.sessionId) sessionIds.add(run.sessionId);
      if (run.status === 'running' || inflightRunIds.has(run.id)) {
        running = true;
      }
      const remote = remoteByRunId.get(run.id);
      const marker: ScheduleFailureCursor = { runId: run.id, firedAt: run.firedAt };
      if (run.failureRecovered) {
        recoveredRunIds.add(run.id);
        if (remote && isRecoverableByHealthyCheck(remote)) {
          latestRecoveredPrecheck = pickNewerCursor(latestRecoveredPrecheck, marker) ?? null;
        } else {
          latestRecoveredExecution = pickNewerCursor(latestRecoveredExecution, marker) ?? null;
        }
      }
      if (run.status === 'success' && (!latestSuccess || compareFailedScheduleRuns(marker, latestSuccess) > 0)) {
        latestSuccess = marker;
      }
      if (
        remote &&
        isHealthyCheckRecovery(remote) &&
        (!latestHealthyCheck || compareFailedScheduleRuns(marker, latestHealthyCheck) > 0)
      ) {
        latestHealthyCheck = marker;
      }
      if (run.preRunTransientQuiet) {
        hasQuietFailure = true;
      }
      if (run.status !== 'running' && run.status !== 'skipped' && !run.readAt) {
        pendingReadCount += 1;
      }
      const isActiveFailure = activeFailures.has(run.id);
      if (isActiveFailure) {
        if (remote && isRecoverableByHealthyCheck(remote)) {
          precheckFailure = pickNewerCursor(precheckFailure, marker);
        } else {
          executionFailure = pickNewerCursor(executionFailure, marker);
        }
      } else {
        nonActiveRunIds.add(run.id);
      }
      const isUnreadFailure = isActiveFailure && isUnreadFailedScheduleRun(run);
      const isRunUnread = isUnreadScheduleRun(run) && (run.status === 'success' || isUnreadFailure);
      if (isRunUnread) {
        unreadCount += 1;
      }
      if (isUnreadFailure) {
        unreadFailedCount += 1;
      }
    }
    const scheduleActiveFailures = normalizeActiveFailures({
      execution: executionFailure,
      precheck: precheckFailure,
    });
    const latest = list[0] ?? null;
    byScheduleId.set(scheduleId, {
      running,
      unreadCount,
      unreadFailedCount,
      pendingReadCount,
      hasActiveFailure: hasAnyActiveFailure(scheduleActiveFailures),
      ...(hasQuietFailure ? { hasQuietFailure: true as const } : {}),
      activeFailures: scheduleActiveFailures,
      ...(recoveredRunIds.size > 0 ? { recoveredRunIds } : {}),
      ...(nonActiveRunIds.size > 0 ? { nonActiveRunIds } : {}),
      latestRecoveredExecution,
      latestRecoveredPrecheck,
      ...(latest?.failureRecovered ? { latestRunRecovered: true } : {}),
      latestSuccess,
      latestHealthyCheck,
      latestRunStatus: latest?.status ?? null,
      latestRunAt: latest?.firedAt ?? null,
      latestRunSessionId: latest?.sessionId ?? null,
      sessionIds,
    });
  }

  return { byScheduleId, scheduleIdBySessionId };
}

export function parseRemoteSchedule(
  raw: unknown,
  executor: { id: string; name: string; online: boolean },
  summary?: ScheduleSidebarSummary | null,
  opts?: { summaryOnly?: boolean; previous?: UnifiedSchedule | null },
): UnifiedSchedule | null {
  if (!raw || typeof raw !== 'object') return null;
  const row = raw as Record<string, unknown>;
  const scheduleId = readNonEmptyString(row.id);
  if (!scheduleId) return null;

  const prev = opts?.previous ?? null;
  const isSummaryRow = opts?.summaryOnly === true && typeof row.prompt !== 'string';
  const targetSessionId = readNonEmptyString(row.targetSessionId);
  const workingDir = readNonEmptyString(row.workingDir);
  const inheritedProjectDir = readNonEmptyString(row.inheritedProjectDir);
  const projectDir = collapseWorktreeDir(inheritedProjectDir ?? workingDir);
  const projectName = extractProjectBasename(projectDir);
  const latestRunSessionId = summary?.latestRunSessionId ?? prev?.latestRunSessionId ?? null;
  const createdAt = asTimestamp(row.createdAt) ?? prev?.createdAt ?? 0;
  const updatedAt = asTimestamp(row.updatedAt) ?? createdAt;
  const keepPrevFullDetail = Boolean(
    isSummaryRow && prev && !prev.summaryOnly && prev.updatedAt === updatedAt,
  );
  const lastFiredAt = asTimestamp(row.lastFiredAt);
  const summaryLatestAt = summary?.latestRunAt ?? null;
  // Prefer incoming summary at equal `firedAt` so a finished run replaces a cached `running` state,
  // and only carry forward a previously loaded terminal status when the sidebar index omitted it.
  const keepPrevLatestStatus = Boolean(
    prev?.latestRunStatus &&
      prev.latestRunStatus !== 'running' &&
      prev.latestRunAt != null &&
      (summaryLatestAt == null || prev.latestRunAt > summaryLatestAt) &&
      (lastFiredAt == null || prev.latestRunAt >= lastFiredAt),
  );
  const linkedThreadIds = summary?.sessionIds.size
    ? [...summary.sessionIds].map((sid) => makeThreadKey(executor.id, sid))
    : prev?.linkedThreadIds;
  const effectiveLatestAt = keepPrevLatestStatus
    ? prev!.latestRunAt
    : summaryLatestAt ?? lastFiredAt;
  const effectiveLatestStatus = keepPrevLatestStatus
    ? prev!.latestRunStatus
    : summary?.latestRunStatus ?? null;
  const reconciledSummaryFailures =
    summary &&
    (typeof summary.hasActiveFailure === 'boolean' ||
      summary.activeFailures !== undefined ||
      prev?.hasActiveFailure === true ||
      hasAnyActiveFailure(prev?.activeFailures))
      ? reconcileSummaryActiveFailures(prev, summary)
      : null;
  const keepPrevActiveFailureWithoutSummary = Boolean(
    !summary &&
      prev &&
      (prev.hasActiveFailure === true || hasAnyActiveFailure(prev.activeFailures)),
  );
  const effectiveHasActiveFailure = keepPrevLatestStatus
    ? prev!.hasActiveFailure
    : reconciledSummaryFailures
      ? reconciledSummaryFailures.hasActiveFailure
      : keepPrevActiveFailureWithoutSummary
        ? true
        : summary?.hasActiveFailure;
  const effectiveActiveFailures = keepPrevLatestStatus
    ? prev!.activeFailures
    : reconciledSummaryFailures
      ? reconciledSummaryFailures.activeFailures
      : keepPrevActiveFailureWithoutSummary
        ? prev!.activeFailures ?? null
        : summary?.activeFailures;
  // Carry forward bounded `recentRuns` only when already fetched from `maker:schedule:list-runs`
  // and still aligned with the latest known execution.
  const effectiveFiredAt = lastFiredAt ?? summaryLatestAt;
  const summaryHasCoveringSuccess = Boolean(
    summary?.latestSuccess &&
      (effectiveFiredAt == null || summary.latestSuccess.firedAt >= effectiveFiredAt),
  );
  const hasUnconfirmedCarriedFailure = hasCarriedForwardFailure(
    prev,
    { hasActiveFailure: effectiveHasActiveFailure, activeFailures: effectiveActiveFailures },
    summary,
  );
  const summaryConfirmedAllFailures = Boolean(
    effectiveHasActiveFailure === true && !hasUnconfirmedCarriedFailure,
  );
  const keepPendingFailureReconcile = Boolean(
    prev?.pendingFailureReconcile &&
      !summaryHasCoveringSuccess &&
      !summaryConfirmedAllFailures &&
      !(prev.hasActiveFailure === true && effectiveHasActiveFailure === false),
  );
  const keepPrevRecentRuns = Boolean(
    prev &&
      prev.recentRuns.length > 0 &&
      (effectiveLatestAt == null || prev.recentRuns[0]!.firedAt >= effectiveLatestAt) &&
      (effectiveLatestStatus == null || prev.recentRuns[0]!.status === effectiveLatestStatus),
  );

  return {
    id: makeThreadKey(executor.id, scheduleId),
    scheduleId,
    executorId: executor.id,
    executorName: executor.name,
    executorOnline: executor.online,
    name: readNonEmptyString(row.name) ?? '',
    prompt:
      typeof row.prompt === 'string'
        ? row.prompt
        : keepPrevFullDetail && prev
          ? prev.prompt
          : '',
    status: parseScheduleStatus(row.status),
    source: parseScheduleSource(row.source),
    projectConfigId: readNonEmptyString(row.projectConfigId),
    ...(isSummaryRow && !keepPrevFullDetail ? { summaryOnly: true } : {}),
    cronExpr: typeof row.cronExpr === 'string' ? row.cronExpr.trim() : '',
    timezone: readNonEmptyString(row.timezone) ?? '',
    recurring: row.recurring !== false,
    manual: row.manual === true,
    intervalMs: asPositiveNumber(row.intervalMs),
    targetSessionId,
    targetThreadId: targetSessionId ? makeThreadKey(executor.id, targetSessionId) : null,
    persistentSession: row.persistentSession === true,
    workingDir,
    projectName,
    agentKind: readNonEmptyString(row.agentKind),
    model:
      readNonEmptyString(row.model) ??
      (keepPrevFullDetail && prev && row.model === undefined ? prev.model : null),
    executionMode: row.executionMode === 'script' ? 'script' : 'agent',
    silentWhenIdle: row.silentWhenIdle === true,
    hasWebhook:
      row.webhookTrigger !== undefined
        ? Boolean(row.webhookTrigger && typeof row.webhookTrigger === 'object')
        : keepPrevFullDetail && prev
          ? prev.hasWebhook
          : false,
    hasPreRunHook:
      row.preRunHook !== undefined || row.preRunPlugin !== undefined
        ? Boolean(
            (row.preRunHook && typeof row.preRunHook === 'object') ||
              (row.preRunPlugin && typeof row.preRunPlugin === 'object'),
          )
        : keepPrevFullDetail && prev
          ? prev.hasPreRunHook
          : false,
    nextFireAt: asTimestamp(row.nextFireAt),
    lastFiredAt,
    lastFinishedAt: asTimestamp(row.lastFinishedAt),
    expireAt: asTimestamp(row.expireAt),
    createdAt,
    updatedAt,
    running: summary?.running ?? false,
    unreadCount: summary?.unreadCount ?? 0,
    unreadFailedCount: summary?.unreadFailedCount ?? 0,
    ...(typeof summary?.pendingReadCount === 'number'
      ? { pendingReadCount: summary.pendingReadCount }
      : {}),
    ...(typeof effectiveHasActiveFailure === 'boolean'
      ? { hasActiveFailure: effectiveHasActiveFailure }
      : {}),
    ...(effectiveActiveFailures !== undefined ? { activeFailures: effectiveActiveFailures } : {}),
    ...(keepPendingFailureReconcile ? { pendingFailureReconcile: true as const } : {}),
    latestRunStatus: effectiveLatestStatus,
    latestRunAt: effectiveLatestAt,
    latestRunSessionId,
    latestRunThreadId: latestRunSessionId ? makeThreadKey(executor.id, latestRunSessionId) : null,
    ...(linkedThreadIds && linkedThreadIds.length > 0 ? { linkedThreadIds } : {}),
    recentRuns: keepPrevRecentRuns ? prev!.recentRuns : [],
  };
}

export function schedulePendingReadCount(
  schedule: Pick<UnifiedSchedule, 'unreadCount' | 'pendingReadCount'>,
): number {
  return Math.max(schedule.unreadCount, schedule.pendingReadCount ?? 0);
}

export function isScheduleInFailedState(
  schedule: Pick<UnifiedSchedule, 'unreadFailedCount' | 'hasActiveFailure' | 'latestRunStatus'>,
): boolean {
  if (schedule.unreadFailedCount > 0) return true;
  if (typeof schedule.hasActiveFailure === 'boolean') return schedule.hasActiveFailure;
  return schedule.latestRunStatus === 'failed' || schedule.latestRunStatus === 'interrupted';
}

export function toActiveFailureRemoteRun(run: ScheduleRunEntry): RemoteScheduleRun {
  const preRunHookResult = run.preRunHookMeta
    ? {
        ...run.preRunHookMeta,
        ...(run.preRunTransientQuiet ? { transientQuiet: true } : {}),
      }
    : undefined;
  const failureKind =
    run.failureKind ?? (run.status === 'failed' && run.preRunBlocked ? 'precheck' : undefined);
  return {
    id: run.id,
    scheduleId: run.scheduleId,
    status: run.status,
    firedAt: run.firedAt,
    ...(run.sessionId ? { sessionId: run.sessionId } : {}),
    ...(run.errorMsg ? { errorMsg: run.errorMsg } : {}),
    ...(run.resultText ? { resultText: run.resultText } : {}),
    ...(run.costAttribution ? { costAttribution: run.costAttribution } : {}),
    ...(failureKind ? { failureKind } : {}),
    ...(run.failureRecovered ? { failureRecovered: true } : {}),
    ...(run.preRunBlocked ? { preRunBlocked: true as const } : {}),
    ...(run.preRunTransientQuiet ? { preRunTransientQuiet: true as const } : {}),
    ...(preRunHookResult ? { preRunHookResult } : {}),
  };
}

export function hasActiveScheduleRunFailure(runs: readonly ScheduleRunEntry[]): boolean {
  return activeScheduleFailures(runs.map(toActiveFailureRemoteRun)).size > 0;
}

function hasCarriedForwardFailure(
  previous: Pick<UnifiedSchedule, 'hasActiveFailure' | 'activeFailures'> | null | undefined,
  current: Pick<UnifiedSchedule, 'hasActiveFailure' | 'activeFailures'>,
  summary?: Pick<ScheduleSidebarSummary, 'hasActiveFailure' | 'activeFailures'> | null,
): boolean {
  if (current.hasActiveFailure !== true) return false;
  const carriedExec = Boolean(
    current.activeFailures?.execution &&
      current.activeFailures.execution.runId !== summary?.activeFailures?.execution?.runId,
  );
  const carriedPrecheck = Boolean(
    current.activeFailures?.precheck &&
      current.activeFailures.precheck.runId !== summary?.activeFailures?.precheck?.runId,
  );
  const carriedLegacy = Boolean(
    previous?.hasActiveFailure === true &&
      !hasAnyActiveFailure(current.activeFailures) &&
      summary?.hasActiveFailure !== true,
  );
  return carriedExec || carriedPrecheck || carriedLegacy;
}

export const FAILURE_RECONCILE_RUN_LIMIT = 30;

export function isFailureReconcileConclusive(
  runs: readonly ScheduleRunEntry[],
  limit: number,
  resolved: { hasActiveFailure: boolean },
): boolean {
  if (limit >= FAILURE_RECONCILE_RUN_LIMIT || runs.length < limit) return true;
  return !resolved.hasActiveFailure && runs.some((run) => run.status === 'success');
}

export function needsFailureHistoryReconciliation(
  previous:
    | Pick<
        UnifiedSchedule,
        | 'hasActiveFailure'
        | 'activeFailures'
        | 'pendingFailureReconcile'
        | 'running'
        | 'latestRunStatus'
        | 'latestRunAt'
        | 'lastFiredAt'
        | 'lastFinishedAt'
      >
    | null
    | undefined,
  current: Pick<
    UnifiedSchedule,
    'hasActiveFailure' | 'activeFailures' | 'pendingFailureReconcile' | 'lastFiredAt' | 'lastFinishedAt'
  >,
  summary?: Pick<
    ScheduleSidebarSummary,
    'hasActiveFailure' | 'activeFailures' | 'hasQuietFailure' | 'latestRunAt' | 'latestSuccess'
  > | null,
): boolean {
  const currentFiredAt = current.lastFiredAt ?? summary?.latestRunAt ?? null;
  const summaryHasCoveringSuccess = Boolean(
    summary?.latestSuccess &&
      (currentFiredAt == null || summary.latestSuccess.firedAt >= currentFiredAt),
  );
  const prevFiredWatermark =
    previous?.lastFiredAt != null && previous?.latestRunAt != null
      ? Math.max(previous.lastFiredAt, previous.latestRunAt)
      : previous?.lastFiredAt ?? previous?.latestRunAt ?? null;
  const runAdvanced = Boolean(
    previous &&
      (previous.running ||
        previous.latestRunStatus === 'running' ||
        (current.lastFiredAt != null &&
          (prevFiredWatermark == null || current.lastFiredAt > prevFiredWatermark)) ||
        (current.lastFinishedAt != null && current.lastFinishedAt !== previous.lastFinishedAt) ||
        (summary?.latestRunAt != null &&
          (prevFiredWatermark == null || summary.latestRunAt > prevFiredWatermark))),
  );

  if (current.hasActiveFailure !== true) {
    if (currentFiredAt == null || summaryHasCoveringSuccess) return false;
    return !previous || previous.pendingFailureReconcile === true || runAdvanced;
  }

  if (!previous) return false;
  if (!hasCarriedForwardFailure(previous, current, summary)) return false;

  return previous.pendingFailureReconcile === true || runAdvanced;
}

export function resolveScheduleActiveFailure(
  runs: readonly ScheduleRunEntry[],
  limit: number,
  previous?: Pick<UnifiedSchedule, 'hasActiveFailure' | 'activeFailures'> | null,
): { hasActiveFailure: boolean; activeFailures: ScheduleActiveFailures | null } {
  if (runs.length === 0) {
    return { hasActiveFailure: false, activeFailures: null };
  }
  const remoteRuns = runs.map(toActiveFailureRemoteRun);
  const inWindow = extractActiveFailures(remoteRuns);
  if (runs.length < limit) {
    return {
      hasActiveFailure: hasAnyActiveFailure(inWindow),
      activeFailures: inWindow,
    };
  }

  let oldest: ScheduleFailureCursor = { runId: runs[0]!.id, firedAt: runs[0]!.firedAt };
  let latestSuccess: ScheduleFailureCursor | null = null;
  let latestHealthyCheck: ScheduleFailureCursor | null = null;
  let latestRecoveredExecution: ScheduleFailureCursor | null = null;
  let latestRecoveredPrecheck: ScheduleFailureCursor | null = null;
  const runIds = new Set<string>();
  for (let i = 0; i < runs.length; i += 1) {
    const run = runs[i]!;
    const remote = remoteRuns[i]!;
    runIds.add(run.id);
    const marker: ScheduleFailureCursor = { runId: run.id, firedAt: run.firedAt };
    if (compareFailedScheduleRuns(marker, oldest) < 0) {
      oldest = marker;
    }
    if (run.status === 'success' && (!latestSuccess || compareFailedScheduleRuns(marker, latestSuccess) > 0)) {
      latestSuccess = marker;
    }
    if (
      isHealthyCheckRecovery(remote) &&
      (!latestHealthyCheck || compareFailedScheduleRuns(marker, latestHealthyCheck) > 0)
    ) {
      latestHealthyCheck = marker;
    }
    if (run.failureRecovered) {
      if (isRecoverableByHealthyCheck(remote)) {
        latestRecoveredPrecheck = pickNewerCursor(latestRecoveredPrecheck, marker) ?? null;
      } else {
        latestRecoveredExecution = pickNewerCursor(latestRecoveredExecution, marker) ?? null;
      }
    }
  }

  const isCoveredByWindow = (cursor: ScheduleFailureCursor): boolean =>
    runIds.has(cursor.runId) || compareFailedScheduleRuns(cursor, oldest) > 0;

  const prevExec = previous?.activeFailures?.execution;
  const execution =
    inWindow?.execution ??
    (prevExec &&
    !isCoveredByWindow(prevExec) &&
    (!latestSuccess || compareFailedScheduleRuns(latestSuccess, prevExec) < 0) &&
    (!latestRecoveredExecution || compareFailedScheduleRuns(latestRecoveredExecution, prevExec) < 0)
      ? prevExec
      : undefined);

  const prevPrecheck = previous?.activeFailures?.precheck;
  const precheck =
    inWindow?.precheck ??
    (prevPrecheck &&
    !isCoveredByWindow(prevPrecheck) &&
    (!latestSuccess || compareFailedScheduleRuns(latestSuccess, prevPrecheck) < 0) &&
    (!latestRecoveredExecution || compareFailedScheduleRuns(latestRecoveredExecution, prevPrecheck) < 0) &&
    (!latestRecoveredPrecheck || compareFailedScheduleRuns(latestRecoveredPrecheck, prevPrecheck) < 0) &&
    (!latestHealthyCheck || compareFailedScheduleRuns(latestHealthyCheck, prevPrecheck) <= 0)
      ? prevPrecheck
      : undefined);

  const merged = normalizeActiveFailures({ execution, precheck });
  if (merged) {
    return { hasActiveFailure: true, activeFailures: merged };
  }
  if (previous?.hasActiveFailure === true && !hasAnyActiveFailure(previous.activeFailures) && !latestSuccess) {
    return { hasActiveFailure: true, activeFailures: null };
  }
  return { hasActiveFailure: false, activeFailures: null };
}

function toRemoteFailureFields(row: Record<string, unknown>, errorMsg: string | null): RemoteScheduleRun {
  const hook =
    row.preRunHookResult && typeof row.preRunHookResult === 'object'
      ? (row.preRunHookResult as Record<string, unknown>)
      : undefined;
  const preRunBlocked = row.preRunBlocked === true || hook?.decision === 'block';
  const failureKind = inferFailureKind(row.failureKind, preRunBlocked, hook?.stderr);
  return {
    id: '',
    scheduleId: '',
    status: 'failed',
    ...(errorMsg ? { errorMsg } : {}),
    ...(failureKind ? { failureKind } : {}),
    ...(row.preRunBlocked === true ? { preRunBlocked: true as const } : {}),
    ...(row.preRunTransientQuiet === true ? { preRunTransientQuiet: true as const } : {}),
    ...(row.precheckContext !== undefined ? { precheckContext: row.precheckContext } : {}),
    ...(row.missingPlugin !== undefined ? { missingPlugin: row.missingPlugin } : {}),
    ...(row.prCheckDiagnosis !== undefined ? { prCheckDiagnosis: row.prCheckDiagnosis } : {}),
    ...(hook
      ? {
          preRunHookResult: {
            ...(typeof hook.decision === 'string' ? { decision: hook.decision } : {}),
            ...(typeof hook.transientQuiet === 'boolean' ? { transientQuiet: hook.transientQuiet } : {}),
            ...(typeof hook.stderr === 'string' ? { stderr: hook.stderr } : {}),
            ...(hook.precheckContext !== undefined ? { precheckContext: hook.precheckContext } : {}),
            ...(hook.missingPlugin !== undefined ? { missingPlugin: hook.missingPlugin } : {}),
            ...(hook.prCheckDiagnosis !== undefined ? { prCheckDiagnosis: hook.prCheckDiagnosis } : {}),
          },
        }
      : {}),
  };
}

export function parseScheduleRuns(raw: unknown, executorId: string): ScheduleRunEntry[] {
  if (!Array.isArray(raw)) return [];
  const out: ScheduleRunEntry[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const row = item as Record<string, unknown>;
    const id = readNonEmptyString(row.id);
    const scheduleId = readNonEmptyString(row.scheduleId);
    if (!id || !scheduleId) continue;
    const sessionId = readNonEmptyString(row.sessionId);
    const triggerRaw = row.triggerSource;
    const triggerSource =
      triggerRaw === 'webhook' || triggerRaw === 'pr-status' || triggerRaw === 'pr-check'
        ? triggerRaw
        : null;
    const status = parseRunStatus(row.status);
    const errorMsg = readNonEmptyString(row.errorMsg);
    const hook =
      row.preRunHookResult && typeof row.preRunHookResult === 'object'
        ? (row.preRunHookResult as Record<string, unknown>)
        : undefined;
    const automationHost =
      hook?.automationHost && typeof hook.automationHost === 'object'
        ? (hook.automationHost as Record<string, unknown>)
        : undefined;
    const preRunHookMeta = hook
      ? {
          ...(typeof hook.decision === 'string' ? { decision: hook.decision } : {}),
          ...(typeof hook.checkSucceeded === 'boolean' ? { checkSucceeded: hook.checkSucceeded } : {}),
          ...(automationHost?.hostOnly === true ? { automationHost: { hostOnly: true } } : {}),
        }
      : undefined;
    const remote = toRemoteFailureFields(row, errorMsg);
    const costMoney = normalizeUsageCostMoney(row.costMoney);
    const preRunBlocked =
      status === 'failed' &&
      (remote.preRunBlocked === true || remote.preRunHookResult?.decision === 'block');
    const preRunTransientQuiet =
      status === 'failed' &&
      (remote.preRunTransientQuiet === true || remote.preRunHookResult?.transientQuiet === true);
    const precheckContext = preRunBlocked
      ? readPrecheckContext(remote.precheckContext ?? remote.preRunHookResult?.precheckContext)
      : undefined;
    const missingPlugin = status === 'failed' ? scheduleRunMissingPlugin(remote) : undefined;
    const prCheckDiagnosis =
      status === 'failed'
        ? readPrCheckDiagnosis(remote.prCheckDiagnosis ?? remote.preRunHookResult?.prCheckDiagnosis)
        : undefined;
    out.push({
      id,
      scheduleId,
      executorId,
      sessionId,
      threadId: sessionId ? makeThreadKey(executorId, sessionId) : null,
      firedAt: asTimestamp(row.firedAt) ?? 0,
      finishedAt: asTimestamp(row.finishedAt),
      status,
      errorMsg,
      resultText: typeof row.resultText === 'string' && row.resultText.trim() ? row.resultText.trim() : null,
      triggerSource,
      readAt: asTimestamp(row.readAt),
      ...(row.failureRecovered === true ? { failureRecovered: true } : {}),
      totalTokens: asPositiveNumber(row.totalTokens),
      ...(costMoney ? { costMoney } : {}),
      ...(status === 'failed' ? { failureKind: classifyScheduleFailure(remote) } : {}),
      ...(preRunBlocked ? { preRunBlocked: true as const } : {}),
      ...(preRunTransientQuiet ? { preRunTransientQuiet: true as const } : {}),
      ...(precheckContext ? { precheckContext } : {}),
      ...(preRunHookMeta ? { preRunHookMeta } : {}),
      ...(row.costAttribution === 'unavailable' ? { costAttribution: 'unavailable' as const } : {}),
      ...(missingPlugin ? { missingPlugin } : {}),
      ...(prCheckDiagnosis ? { prCheckDiagnosis } : {}),
    });
  }
  out.sort((a, b) => b.firedAt - a.firedAt || (b.id > a.id ? 1 : b.id < a.id ? -1 : 0));
  return out;
}

/**
 * Extracts a true scheduler automation origin from a persisted `agentMeta.origin` payload.
 * Excludes Hook channel origins (`scheduleId.startsWith('hook:')`), matching Desktop semantics.
 */
export function extractMessageAutomationOrigin(
  agentMeta: Record<string, unknown> | null | undefined,
): MessageAutomationOriginInfo | null {
  if (!agentMeta || typeof agentMeta !== 'object') return null;
  const origin = agentMeta.origin;
  if (!origin || typeof origin !== 'object') return null;
  const obj = origin as Record<string, unknown>;
  if (obj.kind !== 'scheduler') return null;
  const scheduleId = readNonEmptyString(obj.scheduleId) ?? undefined;
  if (scheduleId && scheduleId.startsWith('hook:')) return null;
  const scheduleName = readNonEmptyString(obj.scheduleName) ?? undefined;
  const runId = readNonEmptyString(obj.runId) ?? undefined;
  return {
    kind: 'scheduler',
    ...(scheduleId ? { scheduleId } : {}),
    ...(scheduleName ? { scheduleName } : {}),
    ...(runId ? { runId } : {}),
  };
}

/**
 * Device-agnostic ordering for the unified Automations list:
 * 1. Currently running
 * 2. Active with unread failures
 * 3. Active (earliest upcoming `nextFireAt`, then most recently updated)
 * 4. Paused (most recently updated)
 * 5. Expired (most recently updated)
 */
export function sortUnifiedSchedules(schedules: readonly UnifiedSchedule[]): UnifiedSchedule[] {
  const rank = (s: UnifiedSchedule): number => {
    if (s.running) return 0;
    if (s.status === 'active' && s.unreadFailedCount > 0) return 1;
    if (s.status === 'active') return 2;
    if (s.status === 'paused') return 3;
    return 4;
  };
  return [...schedules].sort((a, b) => {
    const ra = rank(a);
    const rb = rank(b);
    if (ra !== rb) return ra - rb;
    if (a.status === 'active' && b.status === 'active') {
      const na = a.nextFireAt ?? Number.POSITIVE_INFINITY;
      const nb = b.nextFireAt ?? Number.POSITIVE_INFINITY;
      if (na !== nb) return na - nb;
    }
    const ta = Math.max(a.lastFiredAt ?? 0, a.updatedAt);
    const tb = Math.max(b.lastFiredAt ?? 0, b.updatedAt);
    if (ta !== tb) return tb - ta;
    return a.name.localeCompare(b.name);
  });
}

export interface ThreadScheduleIndex {
  /** Active or paused schedules bound directly to a thread (`targetThreadId`). */
  byTargetThreadId: ReadonlyMap<string, UnifiedSchedule[]>;
  /** Lookup by composite schedule key `${executorId}::${scheduleId}`. */
  byScheduleKey: ReadonlyMap<string, UnifiedSchedule>;
  /** Generated threads mapped back to the schedule that spawned them (via recent runs). */
  byRunThreadId: ReadonlyMap<string, UnifiedSchedule>;
}

export function buildThreadScheduleIndex(
  schedules: readonly UnifiedSchedule[],
): ThreadScheduleIndex {
  const byTargetThreadId = new Map<string, UnifiedSchedule[]>();
  const byScheduleKey = new Map<string, UnifiedSchedule>();
  const byRunThreadId = new Map<string, UnifiedSchedule>();

  for (const schedule of schedules) {
    byScheduleKey.set(schedule.id, schedule);
    if (schedule.targetThreadId && schedule.status !== 'expired') {
      const list = byTargetThreadId.get(schedule.targetThreadId);
      if (list) list.push(schedule);
      else byTargetThreadId.set(schedule.targetThreadId, [schedule]);
    }
    for (const threadId of schedule.linkedThreadIds ?? []) {
      if (threadId && !byRunThreadId.has(threadId)) {
        byRunThreadId.set(threadId, schedule);
      }
    }
    for (const run of schedule.recentRuns) {
      if (run.threadId && !byRunThreadId.has(run.threadId)) {
        byRunThreadId.set(run.threadId, schedule);
      }
    }
    if (schedule.latestRunThreadId && !byRunThreadId.has(schedule.latestRunThreadId)) {
      byRunThreadId.set(schedule.latestRunThreadId, schedule);
    }
  }

  for (const list of byTargetThreadId.values()) {
    list.sort((a, b) => {
      if (a.status !== b.status) return a.status === 'active' ? -1 : 1;
      const na = a.nextFireAt ?? Number.POSITIVE_INFINITY;
      const nb = b.nextFireAt ?? Number.POSITIVE_INFINITY;
      if (na !== nb) return na - nb;
      return a.name.localeCompare(b.name);
    });
  }

  return { byTargetThreadId, byScheduleKey, byRunThreadId };
}

/**
 * Returns schedules associated with a thread: directly bound schedules first,
 * or the spawning schedule for a generated automation thread.
 */
export function getSchedulesForThread(
  thread: Pick<UnifiedThread, 'id'>,
  index: ThreadScheduleIndex,
): UnifiedSchedule[] {
  const bound = index.byTargetThreadId.get(thread.id);
  if (bound && bound.length > 0) return bound;
  const spawnedBy = index.byRunThreadId.get(thread.id);
  return spawnedBy ? [spawnedBy] : [];
}

/**
 * Enriches threads with accurate `waitingOn: 'schedule'` when an active schedule
 * is bound to the thread (while preserving `needsYou` -> `'user'` priority).
 */
export function applyScheduleBindingsToThreads(
  threads: readonly UnifiedThread[],
  index: ThreadScheduleIndex,
): UnifiedThread[] {
  let changed = false;
  const out = threads.map((thread) => {
    const bound = index.byTargetThreadId.get(thread.id);
    const hasActiveBound = Boolean(bound?.some((s) => s.status === 'active'));
    const spawnedBy = index.byRunThreadId.get(thread.id);
    const nextIsAutomation = Boolean(thread.isAutomationThread || spawnedBy);
    const nextWaitingOn = thread.needsYou
      ? 'user'
      : hasActiveBound
        ? 'schedule'
        : thread.waitingOn;
    if (
      nextWaitingOn === thread.waitingOn &&
      nextIsAutomation === Boolean(thread.isAutomationThread) &&
      hasActiveBound === Boolean(thread.hasActiveBoundSchedule)
    ) {
      return thread;
    }
    changed = true;
    const { hasActiveBoundSchedule: _prevBound, ...rest } = thread;
    return {
      ...rest,
      waitingOn: nextWaitingOn,
      ...(nextIsAutomation ? { isAutomationThread: true } : {}),
      ...(hasActiveBound ? { hasActiveBoundSchedule: true } : {}),
    };
  });
  return changed ? out : (threads as UnifiedThread[]);
}

// ─── Localized Human-Readable Cadence & Time Formatters ──────────────────────

type TranslateFn = (key: string, params?: Record<string, string | number>) => string;

function pad2(n: number): string {
  return String(Math.max(0, Math.floor(n))).padStart(2, '0');
}

const WEEKDAY_KEYS = [
  'automations.weekday.sun',
  'automations.weekday.mon',
  'automations.weekday.tue',
  'automations.weekday.wed',
  'automations.weekday.thu',
  'automations.weekday.fri',
  'automations.weekday.sat',
] as const;

const NUM_RE = /^\d+$/;

type CadenceSource = Pick<UnifiedSchedule, 'manual' | 'recurring' | 'intervalMs' | 'cronExpr' | 'hasWebhook'>;

export function formatScheduleCadence(
  schedule: CadenceSource & { timezone?: string | null },
  t: TranslateFn,
  locale: SupportedLocale,
): string {
  const { text, dependsOnZone } = formatCadence(schedule, t, locale);
  const names = dependsOnZone ? foreignZoneNames(schedule.timezone, locale) : null;
  return names ? t('automations.cadence.inZone', { cadence: text, zone: names.zone }) : text;
}

function formatCadence(
  schedule: CadenceSource,
  t: TranslateFn,
  locale: SupportedLocale,
): { text: string; dependsOnZone: boolean } {
  if (schedule.manual) {
    return {
      text: schedule.hasWebhook
        ? t('automations.cadence.webhook')
        : t('automations.cadence.manual'),
      dependsOnZone: false,
    };
  }
  if (schedule.recurring === false) {
    return { text: t('automations.cadence.once'), dependsOnZone: false };
  }
  if (schedule.intervalMs != null && schedule.intervalMs > 0) {
    const minutes = Math.round(schedule.intervalMs / 60_000);
    if (minutes < 60) {
      return {
        text:
          minutes <= 1
            ? t('automations.cadence.everyMinute')
            : t('automations.cadence.everyMinutes', { n: minutes }),
        dependsOnZone: false,
      };
    }
    if (minutes % 1440 === 0) {
      const days = minutes / 1440;
      return {
        text:
          days === 1
            ? t('automations.cadence.everyDay')
            : t('automations.cadence.everyDays', { n: days }),
        dependsOnZone: false,
      };
    }
    if (minutes % 60 === 0) {
      const hours = minutes / 60;
      return {
        text:
          hours === 1
            ? t('automations.cadence.hourly')
            : t('automations.cadence.everyHours', { n: hours }),
        dependsOnZone: false,
      };
    }
    return { text: t('automations.cadence.everyMinutes', { n: minutes }), dependsOnZone: false };
  }

  const expr = schedule.cronExpr.trim();
  if (!expr) return { text: t('automations.cadence.manual'), dependsOnZone: false };
  const parts = expr.split(/\s+/);
  if (parts.length !== 5) return { text: expr, dependsOnZone: true };
  const [mm, hh, dom, mon, dow] = parts as [string, string, string, string, string];

  if (dom === '*' && mon === '*' && dow === '*') {
    if (hh === '*' && mm === '*') {
      return { text: t('automations.cadence.everyMinute'), dependsOnZone: false };
    }
    if (hh === '*' && mm === '0') {
      return { text: t('automations.cadence.hourly'), dependsOnZone: false };
    }
    const everyMin = /^\*\/(\d+)$/.exec(mm);
    if (everyMin && hh === '*') {
      const n = Number(everyMin[1]);
      return {
        text:
          n <= 1
            ? t('automations.cadence.everyMinute')
            : t('automations.cadence.everyMinutes', { n }),
        dependsOnZone: false,
      };
    }
    const everyHour = /^\*\/(\d+)$/.exec(hh);
    if (everyHour && mm === '0') {
      const n = Number(everyHour[1]);
      return {
        text:
          n <= 1
            ? t('automations.cadence.hourly')
            : t('automations.cadence.everyHours', { n }),
        dependsOnZone: false,
      };
    }
  }

  if (NUM_RE.test(mm) && NUM_RE.test(hh)) {
    const time = `${pad2(Number(hh))}:${pad2(Number(mm))}`;
    if (dom === '*' && mon === '*') {
      if (dow === '*') return { text: t('automations.cadence.dailyAt', { time }), dependsOnZone: true };
      const weekdays = readWeekdays(dow);
      if (weekdays) {
        const set = weekdays.join('');
        if (set === '0123456') return { text: t('automations.cadence.dailyAt', { time }), dependsOnZone: true };
        if (set === '12345') return { text: t('automations.cadence.weekdaysAt', { time }), dependsOnZone: true };
        if (set === '06') return { text: t('automations.cadence.weekendsAt', { time }), dependsOnZone: true };
        const fromMonday = [...weekdays.filter((day) => day > 0), ...weekdays.filter((day) => day === 0)];
        const day = new Intl.ListFormat(modernLocaleOf(locale), { type: 'conjunction', style: 'narrow' }).format(
          fromMonday.map((weekday) => t(WEEKDAY_KEYS[weekday]!)),
        );
        return { text: t('automations.cadence.weeklyAt', { day, time }), dependsOnZone: true };
      }
    }
    if (NUM_RE.test(dom) && mon === '*' && dow === '*') {
      return { text: t('automations.cadence.monthlyAt', { day: Number(dom), time }), dependsOnZone: true };
    }
  }

  return { text: expr, dependsOnZone: true };
}

export function formatRelativeScheduleTime(
  timestampMs: number | null | undefined,
  t: TranslateFn,
  nowMs = Date.now(),
): string | null {
  if (!timestampMs || !Number.isFinite(timestampMs)) return null;
  const diffMs = timestampMs - nowMs;
  const absMs = Math.abs(diffMs);
  const isFuture = diffMs > 0;

  if (absMs < 60_000) {
    return isFuture ? t('automations.time.inLessThanMin') : t('automations.time.justNow');
  }
  const mins = Math.round(absMs / 60_000);
  if (mins < 60) {
    return isFuture
      ? t('automations.time.inMinutes', { n: mins })
      : t('automations.time.minutesAgo', { n: mins });
  }
  const hours = Math.round(mins / 60);
  if (hours < 24) {
    return isFuture
      ? t('automations.time.inHours', { n: hours })
      : t('automations.time.hoursAgo', { n: hours });
  }
  const days = Math.round(hours / 24);
  return isFuture
    ? t('automations.time.inDays', { n: days })
    : t('automations.time.daysAgo', { n: days });
}

export function formatAbsoluteScheduleTime(
  timestampMs: number | null | undefined,
  locale: SupportedLocale,
): string | null {
  if (!timestampMs || !Number.isFinite(timestampMs)) return null;
  const date = new Date(timestampMs);
  const now = new Date();
  const sameDay =
    date.getFullYear() === now.getFullYear() &&
    date.getMonth() === now.getMonth() &&
    date.getDate() === now.getDate();
  const intlLocale = modernLocaleOf(locale);
  try {
    if (sameDay) {
      return new Intl.DateTimeFormat(intlLocale, {
        hour: '2-digit',
        minute: '2-digit',
        hour12: false,
      }).format(date);
    }
    return new Intl.DateTimeFormat(intlLocale, {
      month: 'short',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    }).format(date);
  } catch {
    return `${pad2(date.getHours())}:${pad2(date.getMinutes())}`;
  }
}

export function formatScheduleRunDuration(
  firedAt: number,
  finishedAt: number | null | undefined,
  nowMs = Date.now(),
  locale: SupportedLocale = 'en',
): string {
  const end = finishedAt && finishedAt >= firedAt ? finishedAt : nowMs;
  const totalSec = Math.max(1, Math.round((end - firedAt) / 1000));
  if (totalSec < 60) {
    return translate(locale, 'thread.activity.duration.seconds', { seconds: totalSec });
  }
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  if (mins < 60) {
    return secs > 0
      ? translate(locale, 'thread.activity.duration.minutesSeconds', { minutes: mins, seconds: secs })
      : translate(locale, 'thread.activity.duration.minutes', { minutes: mins });
  }
  const hours = Math.floor(mins / 60);
  const remMins = mins % 60;
  return remMins > 0
    ? translate(locale, 'thread.activity.duration.hoursMinutes', { hours, minutes: remMins })
    : translate(locale, 'thread.activity.duration.hours', { hours });
}

export const HIGH_SCHEDULE_RUN_COUNT_THRESHOLD = 10;

export interface ScheduleRunsSummary {
  executed: number;
  skipped: number;
  totalTokens: number;
  tokenRunCount: number;
  skippedWithTokens: number;
  highRounds: boolean;
}

export function summarizeScheduleRuns(runs: readonly ScheduleRunEntry[]): ScheduleRunsSummary {
  let executed = 0;
  let totalTokens = 0;
  let tokenRunCount = 0;
  let skippedWithTokens = 0;
  for (const run of runs) {
    const isSkipped = run.status === 'skipped';
    if (!isSkipped) executed += 1;
    if (typeof run.totalTokens === 'number' && Number.isFinite(run.totalTokens) && run.totalTokens > 0) {
      totalTokens += run.totalTokens;
      tokenRunCount += 1;
      if (isSkipped) skippedWithTokens += 1;
    }
  }
  const roundedTokens = Math.round(totalTokens);
  return {
    executed,
    skipped: runs.length - executed,
    totalTokens: roundedTokens,
    tokenRunCount: roundedTokens > 0 ? tokenRunCount : 0,
    skippedWithTokens: roundedTokens > 0 ? skippedWithTokens : 0,
    highRounds: executed >= HIGH_SCHEDULE_RUN_COUNT_THRESHOLD,
  };
}
