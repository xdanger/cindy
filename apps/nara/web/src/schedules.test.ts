import { beforeAll, describe, expect, it } from 'vitest';
import { loadLocaleCatalog, translate, type MessageKey } from './i18n';
import type { SupportedLocale } from './i18n/core';
import {
  applyScheduleBindingsToThreads,
  buildThreadScheduleIndex,
  extractMessageAutomationOrigin,
  FAILURE_RECONCILE_RUN_LIMIT,
  formatRelativeScheduleTime,
  formatScheduleCadence,
  formatScheduleRunDuration,
  getSchedulesForThread,
  hasActiveScheduleRunFailure,
  isFailureReconcileConclusive,
  isScheduleInFailedState,
  needsFailureHistoryReconciliation,
  parseRemoteSchedule,
  parseScheduleRuns,
  parseScheduleSidebarIndex,
  resolveScheduleActiveFailure,
  schedulePendingReadCount,
  shouldRefreshSchedulesForEvent,
  sortUnifiedSchedules,
  stripScheduleTitlePrefix,
} from './schedules';
import type { UnifiedThread } from './types';

function makeT(locale: 'en' | 'zh-CN') {
  return (key: string, params?: Record<string, string | number>) =>
    translate(locale, key as MessageKey, params);
}

function makeThread(overrides: Partial<UnifiedThread> & { id: string; sessionId: string }): UnifiedThread {
  return {
    executorId: 'dev-1',
    executorName: 'Mac Studio',
    executorOnline: true,
    title: 'Thread',
    preview: null,
    workingDir: '/work/cindy',
    projectDir: '/work/cindy',
    projectName: 'cindy',
    agentKind: 'claude-code',
    model: 'claude-opus-5-5',
    status: 'active',
    pinned: false,
    running: false,
    needsYou: false,
    waitingOn: 'none',
    pendingInteractionCount: 0,
    createdAt: 1_000,
    updatedAt: 2_000,
    ...overrides,
  };
}

describe('Nara schedules model & Amp-style formatting', () => {
  beforeAll(async () => {
    await loadLocaleCatalog('zh-CN');
  });

  // Basis: Remote schedule rows + sidebar index runs must map accurately into UnifiedSchedule
  // summaries (running via inflightRunIds, unread failure filtering excluding recovered/transientQuiet/skipped),
  // and bind back to target & generated threads without overriding `needsYou` priority.
  // Coverage gap: Nara previously had no schedule parser, sidebar index projection, or thread-binding enrichment.
  // Minimal failing input: a heartbeat schedule targeting `sess-1` and a sidebar index containing inflight + unread failed + skipped runs.
  // Tier: unit
  it('parses remote schedules, projects sidebar index runs, and enriches bound threads', () => {
    const { byScheduleId, scheduleIdBySessionId } = parseScheduleSidebarIndex(
      {
        runs: [
          {
            runId: 'run-live',
            scheduleId: 'sch-1',
            sessionId: 'sess-bound',
            status: 'running',
            firedAt: 5_000,
          },
          {
            runId: 'run-fail',
            scheduleId: 'sch-2',
            sessionId: 'sess-spawned',
            status: 'failed',
            firedAt: 4_000,
            finishedAt: 4_500,
          },
          {
            runId: 'run-recovered',
            scheduleId: 'sch-2',
            status: 'failed',
            firedAt: 3_000,
            failureRecovered: true,
          },
          {
            runId: 'run-quiet',
            scheduleId: 'sch-2',
            status: 'failed',
            firedAt: 2_500,
            preRunTransientQuiet: true,
          },
          {
            runId: 'run-skip',
            scheduleId: 'sch-2',
            status: 'skipped',
            firedAt: 2_000,
          },
        ],
        inflightRunIds: ['run-live'],
      },
      'dev-1',
    );

    expect(scheduleIdBySessionId.get('sess-spawned')).toBe('sch-2');

    const sch1 = parseRemoteSchedule(
      {
        id: 'sch-1',
        name: 'Morning PR review',
        prompt: 'Audit open PRs',
        status: 'active',
        cronExpr: '0 9 * * 1-5',
        timezone: 'Asia/Shanghai',
        recurring: true,
        manual: false,
        targetSessionId: 'sess-bound',
        persistentSession: true,
        workingDir: '/work/cindy/.worktrees/feature',
        nextFireAt: 10_000,
        createdAt: 1_000,
        updatedAt: 5_000,
      },
      { id: 'dev-1', name: 'Mac Studio', online: true },
      byScheduleId.get('sch-1'),
    )!;
    expect(sch1.id).toBe('dev-1::sch-1');
    expect(sch1.targetThreadId).toBe('dev-1::sess-bound');
    expect(sch1.projectName).toBe('cindy');
    expect(sch1.running).toBe(true);
    expect(sch1.unreadFailedCount).toBe(0);

    const sch2 = parseRemoteSchedule(
      {
        id: 'sch-2',
        name: 'CI watch',
        prompt: 'Watch CI',
        status: 'active',
        cronExpr: '*/30 * * * *',
        intervalMs: 30 * 60_000,
        nextFireAt: 20_000,
        createdAt: 1_000,
        updatedAt: 4_500,
      },
      { id: 'dev-1', name: 'Mac Studio', online: true },
      byScheduleId.get('sch-2'),
    )!;
    expect(sch2.unreadFailedCount).toBe(1);
    expect(sch2.unreadCount).toBe(1);
    expect(sch2.pendingReadCount).toBe(3);
    expect(schedulePendingReadCount(sch2)).toBe(3);
    expect(sch2.hasActiveFailure).toBe(true);

    const sch3Paused = parseRemoteSchedule(
      {
        id: 'sch-3',
        name: 'Paused check',
        prompt: 'Paused',
        status: 'paused',
        cronExpr: '0 8 * * *',
        targetSessionId: 'sess-paused',
        createdAt: 1_000,
        updatedAt: 9_000,
      },
      { id: 'dev-1', name: 'Mac Studio', online: true },
    )!;

    const sorted = sortUnifiedSchedules([sch3Paused, sch2, sch1]);
    expect(sorted.map((s) => s.scheduleId)).toEqual(['sch-1', 'sch-2', 'sch-3']);

    const index = buildThreadScheduleIndex(sorted);
    const enriched = applyScheduleBindingsToThreads(
      [
        makeThread({ id: 'dev-1::sess-bound', sessionId: 'sess-bound', waitingOn: 'none' }),
        makeThread({ id: 'dev-1::sess-needs', sessionId: 'sess-needs', needsYou: true, waitingOn: 'user' }),
        makeThread({ id: 'dev-1::sess-paused', sessionId: 'sess-paused', waitingOn: 'none' }),
        makeThread({ id: 'dev-1::sess-spawned', sessionId: 'sess-spawned', waitingOn: 'none' }),
      ],
      index,
    );

    expect(enriched[0]!.waitingOn).toBe('schedule');
    expect(enriched[1]!.waitingOn).toBe('user');
    // Paused-only schedule does NOT set waitingOn='schedule'
    expect(enriched[2]!.waitingOn).toBe('none');
    // Spawned thread gets mapped back to its schedule and marked as an automation thread
    expect(enriched[3]!.isAutomationThread).toBe(true);
    expect(getSchedulesForThread(enriched[3]!, index).map((s) => s.scheduleId)).toEqual(['sch-2']);
  });

  // Basis: Cadence, relative times, and run durations must render cleanly in both English and Chinese
  // without leaking raw cron strings for standard presets.
  // Coverage gap: Prior Nara codebase had no cadence or relative-time formatters for schedules.
  // Minimal failing input: weekdays cron `0 9 * * 1-5`, intervalMs 30m, manual webhook, or future nextFireAt.
  // Tier: unit
  it('formats schedule cadences, relative times, and run durations across locales', () => {
    const tEn = makeT('en');
    const tZh = makeT('zh-CN');

    expect(
      formatScheduleCadence(
        { manual: false, recurring: true, intervalMs: null, cronExpr: '0 9 * * 1-5', hasWebhook: false },
        tEn,
        'en',
      ),
    ).toBe('Weekdays 09:00');
    expect(
      formatScheduleCadence(
        { manual: false, recurring: true, intervalMs: null, cronExpr: '0 9 * * 1-5', hasWebhook: false },
        tZh,
        'zh-CN',
      ),
    ).toBe('周一至周五 09:00');
    expect(
      formatScheduleCadence(
        { manual: false, recurring: true, intervalMs: 30 * 60_000, cronExpr: '0 9 * * *', hasWebhook: false },
        tEn,
        'en',
      ),
    ).toBe('Every 30m');
    expect(
      formatScheduleCadence(
        { manual: true, recurring: true, intervalMs: null, cronExpr: '0 9 * * *', hasWebhook: true },
        tZh,
        'zh-CN',
      ),
    ).toBe('事件触发');
    expect(
      formatScheduleCadence(
        { manual: false, recurring: false, intervalMs: null, cronExpr: '0 9 * * *', hasWebhook: false },
        tEn,
        'en',
      ),
    ).toBe('One-time');

    const now = 1_000_000;
    expect(formatRelativeScheduleTime(now + 12 * 60_000, tEn, now)).toBe('in 12m');
    expect(formatRelativeScheduleTime(now - 2 * 3_600_000, tZh, now)).toBe('2 小时前');
    expect(formatScheduleRunDuration(now, now + 95_000, now + 100_000)).toBe('1m 35s');
    expect(formatScheduleRunDuration(now, now + 95_000, now + 100_000, 'zh-CN')).toBe('1 分 35 秒');
    expect(stripScheduleTitlePrefix('[Schedule] Nightly audit')).toBe('Nightly audit');
  });

  // Basis: Message automation origins must recognize scheduler runs while excluding Hook channel
  // messages (`hook:*`), and `parseScheduleRuns` must sort newest runs first.
  // Coverage gap: Prior Nara transcript parsing ignored `agentMeta.origin` and had no run-list parser.
  // Minimal failing input: `agentMeta.origin` with `scheduleId: 'hook:slack-1'` vs `scheduleId: 'sch-1'`.
  // Tier: unit
  it('filters hook origins out of scheduler message origins and parses schedule run history', () => {
    expect(
      extractMessageAutomationOrigin({
        origin: { kind: 'scheduler', scheduleId: 'sch-1', scheduleName: 'Daily check', runId: 'r1' },
      }),
    ).toEqual({
      kind: 'scheduler',
      scheduleId: 'sch-1',
      scheduleName: 'Daily check',
      runId: 'r1',
    });
    expect(
      extractMessageAutomationOrigin({
        origin: { kind: 'scheduler', scheduleId: 'hook:slack-1', scheduleName: 'Hook · Slack' },
      }),
    ).toBeNull();

    const runs = parseScheduleRuns(
      [
        { id: 'r1', scheduleId: 'sch-1', firedAt: 1_000, finishedAt: 2_000, status: 'success', sessionId: 's1' },
        { id: 'r2', scheduleId: 'sch-1', firedAt: 5_000, status: 'failed', errorMsg: 'boom', triggerSource: 'webhook' },
      ],
      'dev-1',
    );
    expect(runs.map((r) => r.id)).toEqual(['r2', 'r1']);
    expect(runs[0]!.triggerSource).toBe('webhook');
    expect(runs[1]!.threadId).toBe('dev-1::s1');
  });

  // Basis: Diagnostic-only `runtime-state` pushes must not trigger runner schedule refreshes, and
  // `summaryOnly` background rows must preserve already-hydrated prompts & latest failed statuses.
  // Coverage gap: Codex review caught diagnostic push amplification and summaryOnly clobbering full details.
  // Minimal failing input: `{ type: 'runtime-state' }` push and a summary row missing `prompt` after full hydration.
  // Tier: unit
  it('filters diagnostic-only schedule pushes and preserves hydrated details across summaryOnly refreshes', () => {
    expect(shouldRefreshSchedulesForEvent({ type: 'runtime-state', inFlight: 0 })).toBe(false);
    expect(shouldRefreshSchedulesForEvent({ type: 'completed', scheduleId: 'sch-1', runId: 'r1' })).toBe(true);
    expect(shouldRefreshSchedulesForEvent({ type: 'changed', scheduleId: 'sch-1' })).toBe(true);

    const hydrated = parseRemoteSchedule(
      {
        id: 'sch-1',
        name: 'Nightly audit',
        prompt: 'Full prompt body',
        status: 'active',
        source: 'project',
        projectConfigId: 'nightly.yaml',
        cronExpr: '0 9 * * *',
        model: 'claude-sonnet-4-5',
        webhookTrigger: { endpointId: 'ep-1' },
        updatedAt: 5_000,
      },
      { id: 'dev-1', name: 'Mac Studio', online: true },
    )!;
    hydrated.latestRunStatus = 'failed';
    hydrated.latestRunAt = 6_000;

    const refreshed = parseRemoteSchedule(
      {
        id: 'sch-1',
        name: 'Nightly audit',
        status: 'active',
        source: 'project',
        projectConfigId: 'nightly.yaml',
        cronExpr: '0 9 * * *',
        updatedAt: 5_000,
        lastFiredAt: 6_000,
      },
      { id: 'dev-1', name: 'Mac Studio', online: true },
      null,
      { summaryOnly: true, previous: hydrated },
    )!;

    expect(refreshed.prompt).toBe('Full prompt body');
    expect(refreshed.model).toBe('claude-sonnet-4-5');
    expect(refreshed.hasWebhook).toBe(true);
    expect(refreshed.summaryOnly).toBeUndefined();
    expect(refreshed.projectConfigId).toBe('nightly.yaml');
    expect(refreshed.latestRunStatus).toBe('failed');

    // Equal firedAt with a completed summary MUST replace a cached running status.
    const runningPrev = parseRemoteSchedule(
      {
        id: 'sch-2',
        name: 'Build check',
        status: 'active',
        cronExpr: '*/5 * * * *',
        updatedAt: 7_000,
        lastFiredAt: 7_000,
      },
      { id: 'dev-1', name: 'Mac Studio', online: true },
      {
        running: true,
        unreadCount: 0,
        unreadFailedCount: 0,
        latestRunStatus: 'running',
        latestRunAt: 7_000,
        latestRunSessionId: 's-run',
        sessionIds: new Set(['s-run']),
      },
    )!;
    const completedSummary = parseScheduleSidebarIndex(
      {
        runs: Array.from({ length: 10 }, (_, idx) => ({
          runId: `r-${idx}`,
          scheduleId: 'sch-2',
          sessionId: `sess-${idx}`,
          status: idx === 0 ? 'success' : 'success',
          firedAt: 7_000 - idx * 100,
          finishedAt: 7_050 - idx * 100,
        })),
        inflightRunIds: [],
      },
      'dev-1',
    ).byScheduleId.get('sch-2')!;
    const completedNext = parseRemoteSchedule(
      {
        id: 'sch-2',
        name: 'Build check',
        status: 'active',
        cronExpr: '*/5 * * * *',
        updatedAt: 7_050,
        lastFiredAt: 7_000,
      },
      { id: 'dev-1', name: 'Mac Studio', online: true },
      completedSummary,
      { summaryOnly: true, previous: runningPrev },
    )!;
    expect(completedNext.latestRunStatus).toBe('success');
    expect(completedNext.running).toBe(false);
    // Sidebar index is a sparse binding index, not a true history query, so `recentRuns` stays
    // empty until loaded from `maker:schedule:list-runs`, while all 10 generated threads stay linked.
    const idxMap = buildThreadScheduleIndex([completedNext]);
    expect(completedNext.recentRuns).toHaveLength(0);
    expect(idxMap.byRunThreadId.get('dev-1::sess-9')?.scheduleId).toBe('sch-2');
  });

  it('suppresses transient quiet precheck failures without masking earlier active failures', () => {
    const { byScheduleId } = parseScheduleSidebarIndex(
      {
        runs: [
          {
            runId: 'quiet-only',
            scheduleId: 'sch-quiet',
            status: 'failed',
            firedAt: 3_000,
            preRunBlocked: true,
            preRunTransientQuiet: true,
          },
          {
            runId: 'quiet-after-ok',
            scheduleId: 'sch-after-ok',
            status: 'failed',
            firedAt: 4_000,
            preRunHookResult: { decision: 'block', transientQuiet: true },
          },
          {
            runId: 'ok-before-quiet',
            scheduleId: 'sch-after-ok',
            status: 'success',
            firedAt: 3_000,
            readAt: 3_001,
          },
          {
            runId: 'quiet-after-real',
            scheduleId: 'sch-after-real',
            status: 'failed',
            firedAt: 5_000,
            readAt: 5_001,
            preRunTransientQuiet: true,
          },
          {
            runId: 'real-before-quiet',
            scheduleId: 'sch-after-real',
            status: 'failed',
            firedAt: 4_000,
            readAt: 4_001,
          },
          {
            runId: 'ok-unread',
            scheduleId: 'sch-ok-unread',
            status: 'success',
            firedAt: 6_000,
          },
          {
            runId: 'fail-recovered-by-ok',
            scheduleId: 'sch-ok-unread',
            status: 'failed',
            firedAt: 5_000,
          },
        ],
        inflightRunIds: [],
      },
      'dev-1',
    );

    const executor = { id: 'dev-1', name: 'Mac Studio', online: true };
    const quietOnly = parseRemoteSchedule(
      { id: 'sch-quiet', name: 'Quiet', status: 'active', cronExpr: '*/5 * * * *', updatedAt: 3_000 },
      executor,
      byScheduleId.get('sch-quiet'),
    )!;
    expect(quietOnly.unreadCount).toBe(0);
    expect(quietOnly.unreadFailedCount).toBe(0);
    expect(quietOnly.pendingReadCount).toBe(1);
    expect(schedulePendingReadCount(quietOnly)).toBe(1);
    expect(quietOnly.hasActiveFailure).toBe(false);
    expect(isScheduleInFailedState(quietOnly)).toBe(false);

    const afterOk = parseRemoteSchedule(
      { id: 'sch-after-ok', name: 'After OK', status: 'active', cronExpr: '*/5 * * * *', updatedAt: 4_000 },
      executor,
      byScheduleId.get('sch-after-ok'),
    )!;
    expect(afterOk.unreadCount).toBe(0);
    expect(afterOk.unreadFailedCount).toBe(0);
    expect(afterOk.hasActiveFailure).toBe(false);
    expect(isScheduleInFailedState(afterOk)).toBe(false);

    const afterReal = parseRemoteSchedule(
      { id: 'sch-after-real', name: 'After Real', status: 'active', cronExpr: '*/5 * * * *', updatedAt: 5_000 },
      executor,
      byScheduleId.get('sch-after-real'),
    )!;
    expect(afterReal.unreadCount).toBe(0);
    expect(afterReal.unreadFailedCount).toBe(0);
    expect(afterReal.hasActiveFailure).toBe(true);
    expect(isScheduleInFailedState(afterReal)).toBe(true);

    const okUnread = parseRemoteSchedule(
      { id: 'sch-ok-unread', name: 'Recovered', status: 'active', cronExpr: '*/5 * * * *', updatedAt: 6_000 },
      executor,
      byScheduleId.get('sch-ok-unread'),
    )!;
    expect(okUnread.unreadCount).toBe(1);
    expect(okUnread.unreadFailedCount).toBe(0);
    expect(okUnread.hasActiveFailure).toBe(false);
    expect(isScheduleInFailedState(okUnread)).toBe(false);

    const keptAfterSummaryOnly = parseRemoteSchedule(
      { id: 'sch-quiet', name: 'Quiet', status: 'active', cronExpr: '*/5 * * * *', updatedAt: 3_000, lastFiredAt: 3_000 },
      executor,
      null,
      { summaryOnly: true, previous: quietOnly },
    )!;
    expect(keptAfterSummaryOnly.hasActiveFailure).toBe(false);
    expect(isScheduleInFailedState(keptAfterSummaryOnly)).toBe(false);

    const discoveredFromHistory = {
      ...quietOnly,
      hasActiveFailure: true,
      activeFailures: { execution: { runId: 'older-read-fail', firedAt: 1_000 } },
    };
    const refreshedSparseEqual = parseRemoteSchedule(
      { id: 'sch-quiet', name: 'Quiet', status: 'active', cronExpr: '*/5 * * * *', updatedAt: 3_000, lastFiredAt: 3_000 },
      executor,
      byScheduleId.get('sch-quiet'),
      { summaryOnly: true, previous: discoveredFromHistory },
    )!;
    expect(refreshedSparseEqual.hasActiveFailure).toBe(true);
    expect(isScheduleInFailedState(refreshedSparseEqual)).toBe(true);

    const newerQuietSummary = parseScheduleSidebarIndex(
      {
        runs: [
          {
            runId: 'quiet-newer',
            scheduleId: 'sch-quiet',
            status: 'failed',
            firedAt: 4_000,
            preRunBlocked: true,
            preRunTransientQuiet: true,
          },
        ],
        inflightRunIds: [],
      },
      'dev-1',
    ).byScheduleId.get('sch-quiet')!;
    const refreshedNewerQuiet = parseRemoteSchedule(
      { id: 'sch-quiet', name: 'Quiet', status: 'active', cronExpr: '*/5 * * * *', updatedAt: 4_000, lastFiredAt: 4_000 },
      executor,
      newerQuietSummary,
      { summaryOnly: true, previous: discoveredFromHistory },
    )!;
    expect(refreshedNewerQuiet.hasActiveFailure).toBe(true);
    expect(refreshedNewerQuiet.activeFailures).toEqual({
      execution: { runId: 'older-read-fail', firedAt: 1_000 },
    });
    expect(isScheduleInFailedState(refreshedNewerQuiet)).toBe(true);

    for (const status of ['aborted', 'running', 'skipped'] as const) {
      const nonRecoveringSummary = parseScheduleSidebarIndex(
        {
          runs: [
            {
              runId: `newer-${status}`,
              scheduleId: 'sch-quiet',
              status,
              firedAt: 5_000,
            },
          ],
          inflightRunIds: status === 'running' ? ['newer-running'] : [],
        },
        'dev-1',
      ).byScheduleId.get('sch-quiet')!;
      const refreshedNonRecovering = parseRemoteSchedule(
        { id: 'sch-quiet', name: 'Quiet', status: 'active', cronExpr: '*/5 * * * *', updatedAt: 5_000, lastFiredAt: 5_000 },
        executor,
        nonRecoveringSummary,
        { summaryOnly: true, previous: discoveredFromHistory },
      )!;
      expect(refreshedNonRecovering.hasActiveFailure).toBe(true);
      expect(refreshedNonRecovering.activeFailures).toEqual({
        execution: { runId: 'older-read-fail', firedAt: 1_000 },
      });
      expect(isScheduleInFailedState(refreshedNonRecovering)).toBe(true);
    }

    const sidebarSessionlessExecSummary = parseScheduleSidebarIndex(
      {
        runs: [
          {
            runId: 'exec-sessionless',
            scheduleId: 'sch-sessionless',
            status: 'failed',
            firedAt: 1_000,
            errorMsg: 'script crashed',
          },
        ],
        inflightRunIds: [],
      },
      'dev-1',
    ).byScheduleId.get('sch-sessionless')!;
    const sidebarSessionlessExec = parseRemoteSchedule(
      { id: 'sch-sessionless', name: 'Sessionless', status: 'active', cronExpr: '*/5 * * * *', updatedAt: 1_000, lastFiredAt: 1_000 },
      executor,
      sidebarSessionlessExecSummary,
    )!;
    expect(sidebarSessionlessExec.hasActiveFailure).toBe(true);
    expect(sidebarSessionlessExec.activeFailures).toEqual({
      execution: { runId: 'exec-sessionless', firedAt: 1_000 },
    });

    const afterReadAndQuietSummary = parseScheduleSidebarIndex(
      {
        runs: [
          {
            runId: 'quiet-after-read',
            scheduleId: 'sch-sessionless',
            status: 'failed',
            firedAt: 2_000,
            preRunBlocked: true,
            preRunTransientQuiet: true,
          },
        ],
        inflightRunIds: [],
      },
      'dev-1',
    ).byScheduleId.get('sch-sessionless')!;
    const afterReadAndQuiet = parseRemoteSchedule(
      { id: 'sch-sessionless', name: 'Sessionless', status: 'active', cronExpr: '*/5 * * * *', updatedAt: 2_000, lastFiredAt: 2_000 },
      executor,
      afterReadAndQuietSummary,
      {
        summaryOnly: true,
        previous: {
          ...sidebarSessionlessExec,
          unreadCount: 0,
          unreadFailedCount: 0,
          pendingReadCount: 0,
        },
      },
    )!;
    expect(afterReadAndQuiet.hasActiveFailure).toBe(true);
    expect(afterReadAndQuiet.activeFailures).toEqual({
      execution: { runId: 'exec-sessionless', firedAt: 1_000 },
    });
    expect(isScheduleInFailedState(afterReadAndQuiet)).toBe(true);

    const newerPrecheckSummary = parseScheduleSidebarIndex(
      {
        runs: [
          {
            runId: 'precheck-newer',
            scheduleId: 'sch-sessionless',
            status: 'failed',
            firedAt: 3_000,
            preRunBlocked: true,
          },
        ],
        inflightRunIds: [],
      },
      'dev-1',
    ).byScheduleId.get('sch-sessionless')!;
    const withBothSlots = parseRemoteSchedule(
      { id: 'sch-sessionless', name: 'Sessionless', status: 'active', cronExpr: '*/5 * * * *', updatedAt: 3_000, lastFiredAt: 3_000 },
      executor,
      newerPrecheckSummary,
      { summaryOnly: true, previous: afterReadAndQuiet },
    )!;
    expect(withBothSlots.activeFailures).toEqual({
      execution: { runId: 'exec-sessionless', firedAt: 1_000 },
      precheck: { runId: 'precheck-newer', firedAt: 3_000 },
    });

    const healthyCheckAfterBoth = parseScheduleSidebarIndex(
      {
        runs: [
          {
            runId: 'healthy-skip',
            scheduleId: 'sch-sessionless',
            status: 'skipped',
            firedAt: 4_000,
            preRunHookResult: { decision: 'skip', checkSucceeded: true },
          },
        ],
        inflightRunIds: [],
      },
      'dev-1',
    ).byScheduleId.get('sch-sessionless')!;
    const afterHealthyCheck = parseRemoteSchedule(
      { id: 'sch-sessionless', name: 'Sessionless', status: 'active', cronExpr: '*/5 * * * *', updatedAt: 4_000, lastFiredAt: 4_000 },
      executor,
      healthyCheckAfterBoth,
      { summaryOnly: true, previous: withBothSlots },
    )!;
    expect(afterHealthyCheck.hasActiveFailure).toBe(true);
    expect(afterHealthyCheck.activeFailures).toEqual({
      execution: { runId: 'exec-sessionless', firedAt: 1_000 },
    });

    const successAfterExec = parseScheduleSidebarIndex(
      {
        runs: [
          {
            runId: 'ok-final',
            scheduleId: 'sch-sessionless',
            status: 'success',
            firedAt: 5_000,
          },
        ],
        inflightRunIds: [],
      },
      'dev-1',
    ).byScheduleId.get('sch-sessionless')!;
    const afterSuccess = parseRemoteSchedule(
      { id: 'sch-sessionless', name: 'Sessionless', status: 'active', cronExpr: '*/5 * * * *', updatedAt: 5_000, lastFiredAt: 5_000 },
      executor,
      successAfterExec,
      { summaryOnly: true, previous: afterHealthyCheck },
    )!;
    expect(afterSuccess.hasActiveFailure).toBe(false);
    expect(afterSuccess.activeFailures).toBeNull();
    expect(isScheduleInFailedState(afterSuccess)).toBe(false);

    const recoveredOlderFailureSummary = parseScheduleSidebarIndex(
      {
        runs: [
          {
            runId: 'aborted-latest',
            scheduleId: 'sch-aborted',
            status: 'aborted',
            firedAt: 5_000,
            readAt: 5_001,
          },
          {
            runId: 'older-precheck-fail',
            scheduleId: 'sch-aborted',
            status: 'failed',
            firedAt: 2_000,
            preRunBlocked: true,
            failureRecovered: true,
          },
        ],
        inflightRunIds: [],
      },
      'dev-1',
    ).byScheduleId.get('sch-aborted')!;
    const abortedPrevHistory = parseRemoteSchedule(
      { id: 'sch-aborted', name: 'Aborted', status: 'active', cronExpr: '*/5 * * * *', updatedAt: 5_000 },
      executor,
      {
        running: false,
        unreadCount: 0,
        unreadFailedCount: 0,
        hasActiveFailure: true,
        activeFailures: {
          precheck: { runId: 'older-precheck-fail', firedAt: 2_000 },
        },
        latestRunStatus: 'aborted',
        latestRunAt: 5_000,
        latestRunSessionId: null,
        sessionIds: new Set(),
      },
    )!;
    const refreshedRecoveredOlder = parseRemoteSchedule(
      { id: 'sch-aborted', name: 'Aborted', status: 'active', cronExpr: '*/5 * * * *', updatedAt: 5_000, lastFiredAt: 5_000 },
      executor,
      recoveredOlderFailureSummary,
      { summaryOnly: true, previous: abortedPrevHistory },
    )!;
    expect(refreshedRecoveredOlder.hasActiveFailure).toBe(false);
    expect(refreshedRecoveredOlder.activeFailures).toBeNull();
    expect(refreshedRecoveredOlder.unreadCount).toBe(0);
    expect(refreshedRecoveredOlder.pendingReadCount).toBe(1);
    expect(isScheduleInFailedState(refreshedRecoveredOlder)).toBe(false);

    const sidebarTopLevelBlockedRecovered = parseScheduleSidebarIndex(
      {
        runs: [
          {
            runId: 'healthy-skip',
            scheduleId: 'sch-blocked-top',
            status: 'skipped',
            firedAt: 4_000,
            preRunHookResult: { decision: 'skip', checkSucceeded: true },
          },
          {
            runId: 'top-blocked',
            scheduleId: 'sch-blocked-top',
            status: 'failed',
            firedAt: 3_000,
            preRunBlocked: true,
            errorMsg: 'custom message',
          },
        ],
        inflightRunIds: [],
      },
      'dev-1',
    ).byScheduleId.get('sch-blocked-top')!;
    expect(sidebarTopLevelBlockedRecovered.hasActiveFailure).toBe(false);
    expect(sidebarTopLevelBlockedRecovered.unreadFailedCount).toBe(0);

    const interruptedRunSummary = parseScheduleSidebarIndex(
      {
        runs: [
          {
            runId: 'run-settled',
            scheduleId: 'sch-settle',
            status: 'interrupted',
            firedAt: 7_000,
          },
        ],
        inflightRunIds: [],
      },
      'dev-1',
    ).byScheduleId.get('sch-settle')!;
    const interruptedSched = parseRemoteSchedule(
      { id: 'sch-settle', name: 'Settled', status: 'active', cronExpr: '*/5 * * * *', updatedAt: 7_000, lastFiredAt: 7_000 },
      executor,
      interruptedRunSummary,
    )!;
    expect(interruptedSched.hasActiveFailure).toBe(true);
    expect(interruptedSched.activeFailures).toEqual({
      execution: { runId: 'run-settled', firedAt: 7_000 },
    });

    const settledSuccessSummary = parseScheduleSidebarIndex(
      {
        runs: [
          {
            runId: 'run-settled',
            scheduleId: 'sch-settle',
            status: 'success',
            firedAt: 7_000,
            finishedAt: 7_500,
          },
        ],
        inflightRunIds: [],
      },
      'dev-1',
    ).byScheduleId.get('sch-settle')!;
    const settledSched = parseRemoteSchedule(
      { id: 'sch-settle', name: 'Settled', status: 'active', cronExpr: '*/5 * * * *', updatedAt: 7_500, lastFiredAt: 7_000 },
      executor,
      settledSuccessSummary,
      { summaryOnly: true, previous: interruptedSched },
    )!;
    expect(settledSched.hasActiveFailure).toBe(false);
    expect(settledSched.activeFailures).toBeNull();
    expect(isScheduleInFailedState(settledSched)).toBe(false);

    const abortedSameRunSummary = parseScheduleSidebarIndex(
      {
        runs: [
          {
            runId: 'run-settled',
            scheduleId: 'sch-settle',
            status: 'aborted',
            firedAt: 7_000,
            finishedAt: 7_400,
          },
        ],
        inflightRunIds: [],
      },
      'dev-1',
    ).byScheduleId.get('sch-settle')!;
    const abortedSameRunSched = parseRemoteSchedule(
      { id: 'sch-settle', name: 'Settled', status: 'active', cronExpr: '*/5 * * * *', updatedAt: 7_400, lastFiredAt: 7_000 },
      executor,
      abortedSameRunSummary,
      { summaryOnly: true, previous: interruptedSched },
    )!;
    expect(abortedSameRunSched.hasActiveFailure).toBe(false);
    expect(abortedSameRunSched.activeFailures).toBeNull();
    expect(isScheduleInFailedState(abortedSameRunSched)).toBe(false);

    const recoveredQuietSummary = parseScheduleSidebarIndex(
      {
        runs: [
          {
            runId: 'quiet-b',
            scheduleId: 'sch-quiet-rec',
            status: 'failed',
            firedAt: 3_000,
            preRunBlocked: true,
            preRunTransientQuiet: true,
            failureRecovered: true,
          },
        ],
        inflightRunIds: [],
      },
      'dev-1',
    ).byScheduleId.get('sch-quiet-rec')!;
    const prevPrecheckAndExec = parseRemoteSchedule(
      { id: 'sch-quiet-rec', name: 'Quiet rec', status: 'active', cronExpr: '*/5 * * * *', updatedAt: 2_000 },
      executor,
      {
        running: false,
        unreadCount: 0,
        unreadFailedCount: 0,
        hasActiveFailure: true,
        activeFailures: {
          execution: { runId: 'exec-e', firedAt: 500 },
          precheck: { runId: 'precheck-a', firedAt: 1_000 },
        },
        latestRunStatus: 'failed',
        latestRunAt: 2_000,
        latestRunSessionId: 'sess-1',
        sessionIds: new Set(['sess-1']),
      },
    )!;
    const afterRecoveredQuiet = parseRemoteSchedule(
      { id: 'sch-quiet-rec', name: 'Quiet rec', status: 'active', cronExpr: '*/5 * * * *', updatedAt: 3_000, lastFiredAt: 3_000 },
      executor,
      recoveredQuietSummary,
      { summaryOnly: true, previous: prevPrecheckAndExec },
    )!;
    expect(afterRecoveredQuiet.hasActiveFailure).toBe(true);
    expect(afterRecoveredQuiet.activeFailures).toEqual({
      execution: { runId: 'exec-e', firedAt: 500 },
    });

    const prevPrecheckOnly = {
      ...prevPrecheckAndExec,
      activeFailures: { precheck: { runId: 'precheck-a', firedAt: 1_000 } },
    };
    const afterRecoveredQuietPrecheckOnly = parseRemoteSchedule(
      { id: 'sch-quiet-rec', name: 'Quiet rec', status: 'active', cronExpr: '*/5 * * * *', updatedAt: 3_000, lastFiredAt: 3_000 },
      executor,
      recoveredQuietSummary,
      { summaryOnly: true, previous: prevPrecheckOnly },
    )!;
    expect(afterRecoveredQuietPrecheckOnly.hasActiveFailure).toBe(false);
    expect(afterRecoveredQuietPrecheckOnly.activeFailures).toBeNull();

    const quietOnlySummary = byScheduleId.get('sch-quiet')!;
    expect(quietOnlySummary.hasQuietFailure).toBe(true);
    expect(needsFailureHistoryReconciliation(null, quietOnly, quietOnlySummary)).toBe(true);
    expect(needsFailureHistoryReconciliation(quietOnly, quietOnly, quietOnlySummary)).toBe(false);
    expect(needsFailureHistoryReconciliation(null, okUnread, byScheduleId.get('sch-ok-unread'))).toBe(false);

    const abortedCoveringSummary = parseScheduleSidebarIndex(
      {
        runs: [
          {
            runId: 'aborted-2',
            scheduleId: 'sch-quiet',
            status: 'aborted',
            firedAt: 6_000,
          },
        ],
        inflightRunIds: [],
      },
      'dev-1',
    ).byScheduleId.get('sch-quiet')!;
    const carriedAfterAborted = parseRemoteSchedule(
      { id: 'sch-quiet', name: 'Quiet', status: 'active', cronExpr: '*/5 * * * *', updatedAt: 6_000, lastFiredAt: 6_000 },
      executor,
      abortedCoveringSummary,
      { summaryOnly: true, previous: discoveredFromHistory },
    )!;
    expect(needsFailureHistoryReconciliation(discoveredFromHistory, carriedAfterAborted, abortedCoveringSummary)).toBe(
      true,
    );
    expect(needsFailureHistoryReconciliation(carriedAfterAborted, carriedAfterAborted, abortedCoveringSummary)).toBe(
      false,
    );

    const plainSkippedSummary = parseScheduleSidebarIndex(
      {
        runs: [
          {
            runId: 'skip-2',
            scheduleId: 'sch-pre',
            status: 'skipped',
            firedAt: 4_000,
          },
        ],
        inflightRunIds: [],
      },
      'dev-1',
    ).byScheduleId.get('sch-pre')!;
    const prevPrecheck = {
      ...quietOnly,
      scheduleId: 'sch-pre',
      id: 'dev-1::sch-pre',
      hasActiveFailure: true,
      activeFailures: { precheck: { runId: 'pre-1', firedAt: 1_000 } },
      latestRunAt: 1_000,
    };
    const carriedAfterPlainSkip = parseRemoteSchedule(
      { id: 'sch-pre', name: 'Pre', status: 'active', cronExpr: '*/5 * * * *', updatedAt: 4_000, lastFiredAt: 4_000 },
      executor,
      plainSkippedSummary,
      { summaryOnly: true, previous: prevPrecheck },
    )!;
    expect(needsFailureHistoryReconciliation(prevPrecheck, carriedAfterPlainSkip, plainSkippedSummary)).toBe(true);
    expect(needsFailureHistoryReconciliation(afterSuccess, afterSuccess, successAfterExec)).toBe(false);
    expect(needsFailureHistoryReconciliation(sidebarSessionlessExec, sidebarSessionlessExec, sidebarSessionlessExecSummary)).toBe(
      false,
    );

    const coldMissingSummary = parseRemoteSchedule(
      { id: 'sch-miss', name: 'Missing', status: 'active', cronExpr: '*/5 * * * *', updatedAt: 2_000, lastFiredAt: 2_000 },
      executor,
      undefined,
    )!;
    const coldNeverFired = parseRemoteSchedule(
      { id: 'sch-never', name: 'Never', status: 'active', cronExpr: '*/5 * * * *', updatedAt: 2_000 },
      executor,
      undefined,
    )!;
    expect(needsFailureHistoryReconciliation(null, coldMissingSummary, undefined)).toBe(true);
    expect(needsFailureHistoryReconciliation(null, coldNeverFired, undefined)).toBe(false);
    const coldAbortedMatchingLatest = parseRemoteSchedule(
      { id: 'sch-quiet', name: 'Quiet', status: 'active', cronExpr: '*/5 * * * *', updatedAt: 6_000, lastFiredAt: 6_000 },
      executor,
      abortedCoveringSummary,
    )!;
    expect(needsFailureHistoryReconciliation(null, coldAbortedMatchingLatest, abortedCoveringSummary)).toBe(true);
    const warmHealthyPrev = parseRemoteSchedule(
      { id: 'sch-ok-unread', name: 'Recovered', status: 'active', cronExpr: '*/5 * * * *', updatedAt: 6_000, lastFiredAt: 6_000 },
      executor,
      byScheduleId.get('sch-ok-unread'),
    )!;
    const warmOmittedFailure = parseRemoteSchedule(
      { id: 'sch-ok-unread', name: 'Recovered', status: 'active', cronExpr: '*/5 * * * *', updatedAt: 7_000, lastFiredAt: 7_000 },
      executor,
      byScheduleId.get('sch-ok-unread'),
      { summaryOnly: true, previous: warmHealthyPrev },
    )!;
    expect(
      needsFailureHistoryReconciliation(warmHealthyPrev, warmOmittedFailure, byScheduleId.get('sch-ok-unread')),
    ).toBe(true);
    const prevReconciledWithOlderLatest = {
      ...coldMissingSummary,
      hasActiveFailure: true,
      activeFailures: { execution: { runId: 'exec-old', firedAt: 1_000 } },
      latestRunAt: 1_000,
    };
    expect(
      needsFailureHistoryReconciliation(
        prevReconciledWithOlderLatest,
        { ...prevReconciledWithOlderLatest, lastFiredAt: 2_000 },
        undefined,
      ),
    ).toBe(false);
  });

  it('parses preRunTransientQuiet, preRunBlocked, and precheckContext from schedule runs', () => {
    const runs = parseScheduleRuns(
      [
        {
          id: 'r-top',
          scheduleId: 'sch-1',
          firedAt: 4_000,
          status: 'failed',
          preRunBlocked: true,
          preRunTransientQuiet: true,
          precheckContext: { script: 'release-check.mjs', failures: 4, code: 'HTTP 404' },
        },
        {
          id: 'r-hook',
          scheduleId: 'sch-1',
          firedAt: 3_000,
          status: 'failed',
          preRunHookResult: {
            decision: 'block',
            transientQuiet: true,
            precheckContext: { script: 'pr-watch.mjs', failures: 2, code: 'exit 1' },
          },
        },
        {
          id: 'r-unblocked',
          scheduleId: 'sch-1',
          firedAt: 2_000,
          status: 'failed',
          precheckContext: { script: 'ignored.mjs', failures: 3, code: 'HTTP 500' },
        },
        {
          id: 'r-invalid',
          scheduleId: 'sch-1',
          firedAt: 1_000,
          status: 'failed',
          preRunBlocked: true,
          precheckContext: { script: '../bad/path', failures: -1, code: 'not valid code' },
        },
      ],
      'dev-1',
    );

    expect(runs[0]).toMatchObject({
      id: 'r-top',
      preRunBlocked: true,
      preRunTransientQuiet: true,
      precheckContext: { script: 'release-check.mjs', failures: 4, code: 'HTTP 404' },
    });
    expect(runs[1]).toMatchObject({
      id: 'r-hook',
      preRunBlocked: true,
      preRunTransientQuiet: true,
      precheckContext: { script: 'pr-watch.mjs', failures: 2, code: 'exit 1' },
    });
    expect(runs[2]?.preRunBlocked).toBeUndefined();
    expect(runs[2]?.precheckContext).toBeUndefined();
    expect(runs[3]?.preRunBlocked).toBe(true);
    expect(runs[3]?.precheckContext).toBeUndefined();

    expect(hasActiveScheduleRunFailure([runs[0]!, runs[1]!])).toBe(false);
    expect(hasActiveScheduleRunFailure([runs[0]!, runs[2]!])).toBe(true);
    expect(resolveScheduleActiveFailure([runs[0]!, runs[1]!], 8, { hasActiveFailure: true })).toEqual({
      hasActiveFailure: false,
      activeFailures: null,
    });
    expect(
      resolveScheduleActiveFailure([runs[0]!, runs[1]!], 2, {
        hasActiveFailure: true,
        activeFailures: { execution: { runId: 'older-exec', firedAt: 1_000 } },
      }),
    ).toEqual({
      hasActiveFailure: true,
      activeFailures: { execution: { runId: 'older-exec', firedAt: 1_000 } },
    });
    expect(resolveScheduleActiveFailure([runs[0]!, runs[1]!], 2, { hasActiveFailure: false })).toEqual({
      hasActiveFailure: false,
      activeFailures: null,
    });

    const withSuccess = parseScheduleRuns(
      [
        { id: 'r-q', scheduleId: 'sch-1', firedAt: 2_000, status: 'failed', preRunTransientQuiet: true },
        { id: 'r-ok', scheduleId: 'sch-1', firedAt: 1_000, status: 'success' },
      ],
      'dev-1',
    );
    expect(resolveScheduleActiveFailure(withSuccess, 2, { hasActiveFailure: true })).toEqual({
      hasActiveFailure: false,
      activeFailures: null,
    });

    const inWindowPrecheckOnly = parseScheduleRuns(
      [
        {
          id: 'r-precheck-in-window',
          scheduleId: 'sch-1',
          firedAt: 3_000,
          status: 'failed',
          preRunBlocked: true,
        },
        {
          id: 'r-skip-in-window',
          scheduleId: 'sch-1',
          firedAt: 2_000,
          status: 'skipped',
        },
      ],
      'dev-1',
    );
    const preservedWithNewerPrecheck = resolveScheduleActiveFailure(inWindowPrecheckOnly, 2, {
      hasActiveFailure: true,
      activeFailures: { execution: { runId: 'r-older-exec', firedAt: 500 } },
    });
    expect(preservedWithNewerPrecheck).toEqual({
      hasActiveFailure: true,
      activeFailures: {
        execution: { runId: 'r-older-exec', firedAt: 500 },
        precheck: { runId: 'r-precheck-in-window', firedAt: 3_000 },
      },
    });

    const fullWindowRecoveredPrecheck = parseScheduleRuns(
      [
        {
          id: 'r-healthy',
          scheduleId: 'sch-1',
          firedAt: 4_000,
          status: 'skipped',
          preRunHookResult: { decision: 'skip', checkSucceeded: true },
        },
        {
          id: 'r-precheck-in-window',
          scheduleId: 'sch-1',
          firedAt: 3_000,
          status: 'failed',
          preRunBlocked: true,
          errorMsg: 'custom blocked error',
        },
      ],
      'dev-1',
    );
    expect(fullWindowRecoveredPrecheck[1]?.failureKind).toBe('precheck');
    expect(hasActiveScheduleRunFailure(fullWindowRecoveredPrecheck)).toBe(false);
    expect(
      resolveScheduleActiveFailure(fullWindowRecoveredPrecheck, 2, preservedWithNewerPrecheck),
    ).toEqual({
      hasActiveFailure: true,
      activeFailures: {
        execution: { runId: 'r-older-exec', firedAt: 500 },
      },
    });
    expect(
      resolveScheduleActiveFailure(fullWindowRecoveredPrecheck, 2, {
        hasActiveFailure: true,
        activeFailures: {
          precheck: { runId: 'r-precheck-in-window', firedAt: 3_000 },
        },
      }),
    ).toEqual({
      hasActiveFailure: false,
      activeFailures: null,
    });
    expect(
      resolveScheduleActiveFailure(fullWindowRecoveredPrecheck, 2, {
        hasActiveFailure: true,
        activeFailures: {
          precheck: { runId: 'r-older-precheck', firedAt: 500 },
        },
      }),
    ).toEqual({
      hasActiveFailure: false,
      activeFailures: null,
    });
    expect(
      resolveScheduleActiveFailure(fullWindowRecoveredPrecheck, 2, {
        hasActiveFailure: true,
        activeFailures: {
          execution: { runId: 'r-older-exec', firedAt: 500 },
        },
      }),
    ).toEqual({
      hasActiveFailure: true,
      activeFailures: {
        execution: { runId: 'r-older-exec', firedAt: 500 },
      },
    });
    expect(
      resolveScheduleActiveFailure(fullWindowRecoveredPrecheck, 3, preservedWithNewerPrecheck),
    ).toEqual({
      hasActiveFailure: false,
      activeFailures: null,
    });

    const spoofedMergedSkip = parseScheduleRuns(
      [
        {
          id: 'r-skip-hook',
          scheduleId: 'sch-1',
          firedAt: 3_000,
          status: 'skipped',
          resultText: 'PR merged; follow-up ended: #42',
          preRunHookResult: { decision: 'skip' },
        },
        {
          id: 'r-precheck-fail',
          scheduleId: 'sch-1',
          firedAt: 2_000,
          status: 'failed',
          failureKind: 'precheck',
          preRunBlocked: true,
        },
      ],
      'dev-1',
    );
    expect(hasActiveScheduleRunFailure(spoofedMergedSkip)).toBe(true);

    const verifiedHostOnlySkip = parseScheduleRuns(
      [
        {
          id: 'r-skip-host-only',
          scheduleId: 'sch-1',
          firedAt: 3_000,
          status: 'skipped',
          resultText: 'PR merged; follow-up ended: #42',
          preRunHookResult: { decision: 'run', automationHost: { hostOnly: true } },
        },
        {
          id: 'r-precheck-fail',
          scheduleId: 'sch-1',
          firedAt: 2_000,
          status: 'failed',
          failureKind: 'precheck',
          preRunBlocked: true,
        },
      ],
      'dev-1',
    );
    expect(hasActiveScheduleRunFailure(verifiedHostOnlySkip)).toBe(false);

    const healthyCheckSkip = parseScheduleRuns(
      [
        {
          id: 'r-healthy-skip',
          scheduleId: 'sch-1',
          firedAt: 3_000,
          status: 'skipped',
          preRunHookResult: { decision: 'skip', checkSucceeded: true },
        },
        {
          id: 'r-precheck-fail',
          scheduleId: 'sch-1',
          firedAt: 2_000,
          status: 'failed',
          failureKind: 'precheck',
          preRunBlocked: true,
        },
      ],
      'dev-1',
    );
    expect(hasActiveScheduleRunFailure(healthyCheckSkip)).toBe(false);

    const eightSkips = parseScheduleRuns(
      Array.from({ length: 8 }, (_, idx) => ({
        id: `skip-${idx}`,
        scheduleId: 'sch-1',
        firedAt: 10_000 - idx * 100,
        status: 'skipped',
      })),
      'dev-1',
    );
    const eightWithSuccess = parseScheduleRuns(
      [
        ...Array.from({ length: 7 }, (_, idx) => ({
          id: `skip-${idx}`,
          scheduleId: 'sch-1',
          firedAt: 10_000 - idx * 100,
          status: 'skipped',
        })),
        { id: 'ok-tail', scheduleId: 'sch-1', firedAt: 1_000, status: 'success' },
      ],
      'dev-1',
    );
    expect(isFailureReconcileConclusive(eightSkips, 8, { hasActiveFailure: true })).toBe(false);
    expect(isFailureReconcileConclusive(eightSkips, 8, { hasActiveFailure: false })).toBe(false);
    expect(isFailureReconcileConclusive(eightWithSuccess, 8, { hasActiveFailure: false })).toBe(true);
    expect(isFailureReconcileConclusive(eightSkips.slice(0, 5), 8, { hasActiveFailure: true })).toBe(true);
    expect(
      isFailureReconcileConclusive(eightSkips, FAILURE_RECONCILE_RUN_LIMIT, { hasActiveFailure: true }),
    ).toBe(true);
  });
});

describe('weekday cadences', () => {
  beforeAll(async () => {
    await Promise.all([loadLocaleCatalog('zh-CN'), loadLocaleCatalog('zh-Hans-x-lzh')]);
  });

  const label = (weekdays: string, locale: SupportedLocale = 'en') =>
    formatScheduleCadence(
      { manual: false, recurring: true, intervalMs: null, cronExpr: `0 9 * * ${weekdays}`, hasWebhook: false },
      (key, params) => translate(locale, key as MessageKey, params),
      locale,
    );

  it.each([
    ['1,3,5', 'Mon, Wed, Fri 09:00'],
    ['0,2-3', 'Tue, Wed, Sun 09:00'],
    ['7', 'Sun 09:00'],
    ['01', 'Mon 09:00'],
    ['1,2,3,4,5', 'Weekdays 09:00'],
    ['1-3,4-5', 'Weekdays 09:00'],
    ['6,7', 'Weekends 09:00'],
    ['6-7', 'Weekends 09:00'],
    ['6,0', 'Weekends 09:00'],
    ['0-6', 'Daily 09:00'],
    ['1-7', 'Daily 09:00'],
    ['1-5/2', '0 9 * * 1-5/2'],
    ['5-1', '0 9 * * 5-1'],
    ['9', '0 9 * * 9'],
  ])('says %s as %s', (weekdays, expected) => {
    expect(label(weekdays)).toBe(expected);
  });

  it('joins the days the way each language does', () => {
    expect(label('1,3,5', 'zh-CN')).toMatch(/^每周一、周三(、|和)周五 09:00$/);
    expect(label('1,3', 'zh-Hans-x-lzh')).toMatch(/^每周一(、|和)周三 09:00$/);
  });
});
