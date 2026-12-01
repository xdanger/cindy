import { beforeAll, describe, expect, it } from 'vitest';
import { loadLocaleCatalog, translate, type MessageKey } from './i18n';
import {
  applyScheduleBindingsToThreads,
  buildThreadScheduleIndex,
  extractMessageAutomationOrigin,
  formatRelativeScheduleTime,
  formatScheduleCadence,
  formatScheduleRunDuration,
  getSchedulesForThread,
  parseRemoteSchedule,
  parseScheduleRuns,
  parseScheduleSidebarIndex,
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
    // Only the unrecovered, non-quiet, non-skipped unread failure counts as unreadFailedCount.
    expect(sch2.unreadFailedCount).toBe(1);
    expect(sch2.unreadCount).toBe(3);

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
      ),
    ).toBe('Weekdays 09:00');
    expect(
      formatScheduleCadence(
        { manual: false, recurring: true, intervalMs: null, cronExpr: '0 9 * * 1-5', hasWebhook: false },
        tZh,
      ),
    ).toBe('周一至周五 09:00');
    expect(
      formatScheduleCadence(
        { manual: false, recurring: true, intervalMs: 30 * 60_000, cronExpr: '0 9 * * *', hasWebhook: false },
        tEn,
      ),
    ).toBe('Every 30m');
    expect(
      formatScheduleCadence(
        { manual: true, recurring: true, intervalMs: null, cronExpr: '0 9 * * *', hasWebhook: true },
        tZh,
      ),
    ).toBe('事件触发');
    expect(
      formatScheduleCadence(
        { manual: false, recurring: false, intervalMs: null, cronExpr: '0 9 * * *', hasWebhook: false },
        tEn,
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
});
