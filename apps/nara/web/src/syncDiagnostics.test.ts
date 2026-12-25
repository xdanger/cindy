import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  CoalescedSyncScheduler,
  HEARTBEAT_BACKOFF_MAX_SKIPS,
  INITIAL_SYNC_DIAGNOSTICS,
  advanceHeartbeatTick,
  createHeartbeatBackoffState,
  getActiveSyncErrorCount,
  isBackgroundPushSyncReason,
  isCleanThreadsSyncResult,
  pushSyncRun,
  recordHeartbeatDirectoryOutcome,
  resolveDeviceDirectoryState,
  resolveThreadsSyncOutcome,
  shouldSkipScheduledThreadsSync,
  shouldSyncOnAuthEvent,
  shouldSyncOnLinkClosed,
} from './syncDiagnostics';

describe('CoalescedSyncScheduler & SyncDiagnostics', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('coalesces bursty background refresh triggers into a single run and trails in-flight requests', async () => {
    const started: string[] = [];
    const coalesced: string[] = [];
    let releaseFirst: (() => void) | null = null;

    const scheduler = new CoalescedSyncScheduler({
      debounceMs: 150,
      run: (reason) => {
        started.push(reason);
        if (started.length === 1) {
          return new Promise<void>((resolve) => {
            releaseFirst = resolve;
          });
        }
        return Promise.resolve();
      },
      onCoalesced: (reason) => coalesced.push(reason),
    });

    // Immediate bootstrap starts right away
    scheduler.request('bootstrap', true);
    expect(started).toEqual(['bootstrap']);

    // Multiple events arriving while in-flight collapse into one trailing pass
    scheduler.request('presence');
    scheduler.request('push:sessions:patched');
    scheduler.request('push:project-aliases:changed');
    expect(started).toEqual(['bootstrap']);
    expect(coalesced).toEqual(['push:sessions:patched', 'push:project-aliases:changed']);

    // Finish first sync, advance debounce timer -> runs single trailing pass with latest reason
    releaseFirst!();
    await Promise.resolve();
    await vi.advanceTimersByTimeAsync(160);
    expect(started).toEqual(['bootstrap', 'push:project-aliases:changed']);

    scheduler.dispose();
  });

  it('tracks runner errors and durations in diagnostics state', () => {
    let state = pushSyncRun(INITIAL_SYNC_DIAGNOSTICS, {
      id: 1,
      target: 'threads',
      reason: 'bootstrap',
      startedAt: 1000,
      finishedAt: null,
      durationMs: null,
      outcome: 'running',
    });
    expect(state.inFlightThreads).toBe(true);
    expect(state.totalRuns).toBe(1);

    state = pushSyncRun(state, {
      id: 1,
      target: 'threads',
      reason: 'bootstrap',
      startedAt: 1000,
      finishedAt: 1180,
      durationMs: 180,
      outcome: 'ok',
      threadCount: 12,
      runnerCount: 2,
      onlineRunnerCount: 1,
      runnerErrors: [{ executorId: 'dev-2', executorName: 'Mini', error: 'timeout' }],
    });
    expect(state.inFlightThreads).toBe(false);
    expect(state.lastThreadsDurationMs).toBe(180);
    expect(state.errorCount).toBe(1);
    expect(state.lastRunnerErrors).toHaveLength(1);
    expect(getActiveSyncErrorCount(state)).toBe(1);

    // Top-level threads sync error increments active + historical error count
    state = pushSyncRun(state, {
      id: 2,
      target: 'threads',
      reason: 'heartbeat:30s',
      startedAt: 2000,
      finishedAt: 2200,
      durationMs: 200,
      outcome: 'error',
      error: 'network offline',
    });
    expect(state.errorCount).toBe(2);
    expect(state.lastThreadsError).toBe('network offline');
    expect(getActiveSyncErrorCount(state)).toBe(2);

    // Once a subsequent threads sync succeeds cleanly, active error count clears to 0
    // while historical errorCount remains preserved for debugging.
    state = pushSyncRun(state, {
      id: 3,
      target: 'threads',
      reason: 'network:online',
      startedAt: 3000,
      finishedAt: 3120,
      durationMs: 120,
      outcome: 'ok',
      threadCount: 12,
      runnerCount: 2,
      onlineRunnerCount: 2,
      runnerErrors: [],
      unhealthyRunners: [],
    });
    expect(state.lastThreadsError).toBeNull();
    expect(state.lastRunnerErrors).toEqual([]);
    expect(getActiveSyncErrorCount(state)).toBe(0);
    expect(state.errorCount).toBe(2);
  });

  // Basis: Production 2026-12-02T22:04:28Z (`f0a45e986d`, `SYNC_OFFLINE`, `reason: "event:auth"`)
  // and 2026-12-02T23:14:07Z (`4eeb1768fc`, `SYNC_TIMEOUT`, `reason: "event:auth"`,
  // `durationMs: 270613`): `App.tsx` unconditionally scheduled a forced threads/schedules sync on
  // every `auth` event with `authenticated: true`, including routine background token refreshes and
  // failed `refreshAccessToken()` attempts that kept the local session authenticated with `error`.
  // Coverage gap: no test verified gating of `event:auth` syncs across routine token refresh,
  // failed token refresh, initial sign-in, account/region switches, and cached-only catch-up.
  // Minimal failing input: already-authenticated & live-synced user receiving a routine refresh
  // (`error: null`) or failed refresh (`error: "Failed to fetch"`) -> returns `false`; initial
  // login, user/region change, or not-yet-live-synced session (`error: null`) -> returns `true`.
  // Tier: unit
  it('gates event:auth forced syncs to identity transitions or initial live catch-up without auth errors', () => {
    const userA = {
      id: 'user-a',
      displayName: 'Alice',
      kind: 'personal',
      role: 'owner',
      email: 'a@example.com',
      orgId: null,
      orgName: null,
    };
    const userB = { ...userA, id: 'user-b', displayName: 'Bob' };

    // Routine background token refresh for an already live-synced session must NOT force a sync.
    expect(
      shouldSyncOnAuthEvent({
        prev: { authenticated: true, region: 'cn', user: userA },
        next: { authenticated: true, region: 'cn', user: userA, error: null },
        controllerOnline: true,
        hasLiveSynced: true,
      }),
    ).toBe(false);

    // Failed background token refresh (e.g. during OS sleep/offline) keeps authenticated=true with
    // error set and must NEVER force a sync, even if the domain has not synced live yet.
    expect(
      shouldSyncOnAuthEvent({
        prev: { authenticated: true, region: 'cn', user: userA },
        next: { authenticated: true, region: 'cn', user: userA, error: 'Failed to fetch' },
        controllerOnline: true,
        hasLiveSynced: false,
      }),
    ).toBe(false);

    // Offline controller or logged-out state must not trigger event:auth sync.
    expect(
      shouldSyncOnAuthEvent({
        prev: { authenticated: false, region: 'cn', user: null },
        next: { authenticated: true, region: 'cn', user: userA, error: null },
        controllerOnline: false,
        hasLiveSynced: false,
      }),
    ).toBe(false);
    expect(
      shouldSyncOnAuthEvent({
        prev: { authenticated: true, region: 'cn', user: userA },
        next: { authenticated: false, region: 'cn', user: null, error: null },
        controllerOnline: true,
        hasLiveSynced: false,
      }),
    ).toBe(false);

    // Initial login, account switch, region switch, and per-domain live catch-up (e.g. schedules
    // still unsynced after threads succeeded) all sync.
    expect(
      shouldSyncOnAuthEvent({
        prev: { authenticated: false, region: 'cn', user: null },
        next: { authenticated: true, region: 'cn', user: userA, error: null },
        controllerOnline: true,
        hasLiveSynced: true,
      }),
    ).toBe(true);
    expect(
      shouldSyncOnAuthEvent({
        prev: { authenticated: true, region: 'cn', user: userA },
        next: { authenticated: true, region: 'cn', user: userB, error: null },
        controllerOnline: true,
        hasLiveSynced: true,
      }),
    ).toBe(true);
    expect(
      shouldSyncOnAuthEvent({
        prev: { authenticated: true, region: 'cn', user: userA },
        next: { authenticated: true, region: 'global', user: userA, error: null },
        controllerOnline: true,
        hasLiveSynced: true,
      }),
    ).toBe(true);
    expect(
      shouldSyncOnAuthEvent({
        prev: { authenticated: true, region: 'cn', user: userA },
        next: { authenticated: true, region: 'cn', user: userA, error: null },
        controllerOnline: true,
        hasLiveSynced: false,
      }),
    ).toBe(true);

    // Confirmed empty directory counts as clean for auth catch-up suppression, while partial
    // directories, stale-generation aborts, runner errors, or unhealthy runners stay dirty.
    expect(
      isCleanThreadsSyncResult({
        authoritative: false,
        directoryComplete: true,
        runners: [],
        errors: [],
        unhealthyRunners: [],
      }),
    ).toBe(true);
    expect(
      isCleanThreadsSyncResult({
        authoritative: false,
        directoryComplete: false,
        runners: [],
        errors: [],
        unhealthyRunners: [],
      }),
    ).toBe(false);
    expect(
      isCleanThreadsSyncResult({
        authoritative: true,
        directoryComplete: true,
        runners: [],
        errors: [{ executorId: 'dev-1', executorName: 'Mini', error: 'timeout' }],
        unhealthyRunners: [],
      }),
    ).toBe(false);
    expect(
      isCleanThreadsSyncResult({
        authoritative: true,
        directoryComplete: true,
        runners: [],
        errors: [],
        unhealthyRunners: [{ executorId: 'dev-1', executorName: 'Mini', error: 'cooldown' }],
      }),
    ).toBe(false);
    expect(
      isCleanThreadsSyncResult({
        authoritative: true,
        directoryComplete: true,
        interruptedBySuspend: true,
        runners: [],
        errors: [],
        unhealthyRunners: [],
      }),
    ).toBe(false);
  });

  // Basis: suspend-interrupted sync runs must neither clear unresolved active errors nor swallow
  // genuine sibling-runner errors from the same run, and CoalescedSyncScheduler must carry targeted
  // runner IDs monotonically (unioning targeted retries while letting any global sync widen scope).
  // Coverage gap: prior tests did not cover `outcome: 'interrupted'` in `pushSyncRun` or targeted
  // `runnerIds` coalescing in `CoalescedSyncScheduler`.
  // Minimal failing input: seed `lastThreadsError` + `lastRunnerErrors`, push an `'interrupted'`
  // run (first empty errors, then with a sibling failure), then confirm recovery on `'ok'`; and
  // schedule targeted vs global requests on `CoalescedSyncScheduler`.
  // Tier: unit
  it('preserves unresolved errors on interrupted outcomes and coalesces targeted runner retries monotonically', async () => {
    let diag = pushSyncRun(INITIAL_SYNC_DIAGNOSTICS, {
      id: 1,
      target: 'threads',
      reason: 'init',
      startedAt: 100,
      finishedAt: 200,
      durationMs: 100,
      outcome: 'ok',
      runnerErrors: [{ executorId: 'dev-a', executorName: 'Mac A', error: 'timeout' }],
      unhealthyRunners: [{ executorId: 'dev-a', executorName: 'Mac A', error: 'timeout' }],
    });
    diag = pushSyncRun(diag, {
      id: 2,
      target: 'threads',
      reason: 'heartbeat:30s',
      startedAt: 300,
      finishedAt: 400,
      durationMs: 100,
      outcome: 'error',
      error: 'directory offline',
    });
    expect(diag.lastThreadsError).toBe('directory offline');
    expect(diag.lastRunnerErrors.map((e) => e.executorId)).toEqual(['dev-a']);
    expect(diag.errorCount).toBe(2);

    // Interrupted run where dev-a itself was interrupted preserves dev-a's prior error and
    // does not increment errorCount.
    diag = pushSyncRun(diag, {
      id: 3,
      target: 'threads',
      reason: 'heartbeat:30s',
      startedAt: 500,
      finishedAt: 900,
      durationMs: 400,
      outcome: 'interrupted',
      runnerErrors: [],
      unhealthyRunners: [],
      interruptedRunnerIds: ['dev-a'],
    });
    expect(diag.lastThreadsError).toBe('directory offline');
    expect(diag.lastRunnerErrors.map((e) => e.executorId)).toEqual(['dev-a']);
    expect(diag.errorCount).toBe(2);

    // Interrupted run where dev-a was interrupted and dev-c genuinely failed surfaces dev-c
    // while preserving dev-a's undetermined error.
    diag = pushSyncRun(diag, {
      id: 4,
      target: 'threads',
      reason: 'heartbeat:30s',
      startedAt: 1000,
      finishedAt: 1400,
      durationMs: 400,
      outcome: 'interrupted',
      runnerErrors: [{ executorId: 'dev-c', executorName: 'Mac C', error: 'disabled' }],
      unhealthyRunners: [{ executorId: 'dev-c', executorName: 'Mac C', error: 'disabled' }],
      interruptedRunnerIds: ['dev-a'],
    });
    expect(diag.lastThreadsError).toBe('directory offline');
    expect(diag.lastRunnerErrors.map((e) => e.executorId)).toEqual(['dev-a', 'dev-c']);
    expect(diag.errorCount).toBe(3);

    // Interrupted run where ONLY dev-b was interrupted clears dev-a (which proved healthy/offline)
    // while retaining dev-c which was still reported in unhealthyRunners.
    diag = pushSyncRun(diag, {
      id: 5,
      target: 'threads',
      reason: 'heartbeat:30s',
      startedAt: 1450,
      finishedAt: 1490,
      durationMs: 40,
      outcome: 'interrupted',
      runnerErrors: [],
      unhealthyRunners: [{ executorId: 'dev-c', executorName: 'Mac C', error: 'disabled' }],
      interruptedRunnerIds: ['dev-b'],
    });
    expect(diag.lastThreadsError).toBe('directory offline');
    expect(diag.lastRunnerErrors.map((e) => e.executorId)).toEqual(['dev-c']);
    expect(diag.errorCount).toBe(3);

    // Subsequent clean 'ok' run clears top-level error and replaces active runner errors.
    diag = pushSyncRun(diag, {
      id: 6,
      target: 'threads',
      reason: 'suspend-wake',
      startedAt: 1500,
      finishedAt: 1600,
      durationMs: 100,
      outcome: 'ok',
      runnerErrors: [],
      unhealthyRunners: [],
    });
    expect(diag.lastThreadsError).toBeNull();
    expect(diag.lastRunnerErrors).toEqual([]);

    vi.useFakeTimers();
    try {
      const calls: Array<{ reason: string; runnerIds: string[] | null | undefined }> = [];
      let releaseFirst: (() => void) | null = null;
      const scheduler = new CoalescedSyncScheduler({
        debounceMs: 100,
        run: async (reason, runnerIds) => {
          calls.push({ reason, runnerIds });
          if (calls.length === 1) {
            await new Promise<void>((resolve) => {
              releaseFirst = resolve;
            });
          }
        },
      });

      // 1. Targeted + targeted during debounce window merges into union.
      scheduler.request('suspend-wake', false, ['dev-b']);
      scheduler.request('suspend-wake', false, ['dev-c']);
      await vi.advanceTimersByTimeAsync(100);
      expect(calls).toEqual([{ reason: 'suspend-wake', runnerIds: ['dev-b', 'dev-c'] }]);

      // 2. While in flight, a global request followed by a targeted request MUST stay global (`null`).
      scheduler.request('presence', false);
      scheduler.request('suspend-wake', false, ['dev-b']);
      releaseFirst!();
      await Promise.resolve();
      await vi.advanceTimersByTimeAsync(100);
      expect(calls[1]).toEqual({ reason: 'suspend-wake', runnerIds: null });

      // 3. A targeted request followed by a global request during debounce widens to global (`null`).
      scheduler.request('suspend-wake', false, ['dev-b']);
      scheduler.request('status:online', false);
      await vi.advanceTimersByTimeAsync(100);
      expect(calls[2]).toEqual({ reason: 'status:online', runnerIds: null });

      // 4. Direct full sync (`absorbPendingTargeted`) cancels a queued targeted retry so it cannot
      // supersede Show Older, while leaving a queued global sync intact.
      scheduler.request('suspend-wake', false, ['dev-b']);
      expect(scheduler.absorbPendingTargeted()).toBe(true);
      await vi.advanceTimersByTimeAsync(100);
      expect(calls).toHaveLength(3);

      scheduler.request('presence', false);
      expect(scheduler.absorbPendingTargeted()).toBe(false);
      await vi.advanceTimersByTimeAsync(100);
      expect(calls[3]).toEqual({ reason: 'presence', runnerIds: null });

      scheduler.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  // Basis: Production 2026-12-04T05:09:42.496Z (`5acbed3f6c`, iPhone Safari SG->CN): a single
  //   `push:local-db:sessions:patched` triggered a global 5-runner fan-out sync (including when
  //   hidden/suspending) and timed out all 5 runners at 12,588ms.
  // Coverage gap: prior tests did not cover visibility gating for background push syncs or
  //   preserving higher-priority pending reasons when background pushes coalesce into a queue.
  // Minimal failing input: (1) `push:local-db:sessions:patched` with `visibilityState: 'hidden'`,
  //   (2) queued `status:online` / `archive-toggle` followed by `push:local-db:sessions:patched`.
  // Tier: unit
  it('skips hidden background push syncs without dropping user actions and preserves non-push reasons when coalescing', async () => {
    expect(isBackgroundPushSyncReason('push:local-db:sessions:patched')).toBe(true);
    expect(isBackgroundPushSyncReason('pending-reconciled-push')).toBe(true);
    expect(isBackgroundPushSyncReason('event:link-closed')).toBe(true);
    expect(isBackgroundPushSyncReason('archive-toggle')).toBe(false);

    // Background push triggers skip while hidden, run while visible (even when primary is
    // reconnecting so compatibility-relay runners stay responsive).
    expect(
      shouldSkipScheduledThreadsSync({
        reason: 'push:local-db:sessions:patched',
        runnerIds: ['dev-a'],
        visibilityState: 'hidden',
        controllerOnline: true,
      }),
    ).toBe(true);
    expect(
      shouldSkipScheduledThreadsSync({
        reason: 'push:local-db:sessions:patched',
        runnerIds: ['dev-a'],
        visibilityState: 'visible',
        controllerOnline: false,
      }),
    ).toBe(false);
    expect(
      shouldSkipScheduledThreadsSync({
        reason: 'event:link-closed',
        runnerIds: ['dev-a'],
        visibilityState: 'hidden',
        controllerOnline: true,
      }),
    ).toBe(true);

    // Standalone suspend-wake retries (both targeted and global) skip when hidden or primary offline.
    expect(
      shouldSkipScheduledThreadsSync({
        reason: 'suspend-wake',
        runnerIds: ['dev-a'],
        visibilityState: 'visible',
        controllerOnline: false,
      }),
    ).toBe(true);
    expect(
      shouldSkipScheduledThreadsSync({
        reason: 'suspend-wake',
        runnerIds: null,
        visibilityState: 'visible',
        controllerOnline: false,
      }),
    ).toBe(true);
    expect(
      shouldSkipScheduledThreadsSync({
        reason: 'suspend-wake',
        runnerIds: null,
        visibilityState: 'hidden',
        controllerOnline: true,
      }),
    ).toBe(true);
    expect(
      shouldSkipScheduledThreadsSync({
        reason: 'suspend-wake',
        runnerIds: null,
        visibleOnly: false,
        requirePrimaryOnline: false,
        visibilityState: 'hidden',
        controllerOnline: false,
      }),
    ).toBe(false);

    // Explicit user mutations and global recovery syncs are never skipped by background guards.
    expect(
      shouldSkipScheduledThreadsSync({
        reason: 'archive-toggle',
        runnerIds: ['dev-a'],
        visibilityState: 'hidden',
        controllerOnline: false,
      }),
    ).toBe(false);
    expect(
      shouldSkipScheduledThreadsSync({
        reason: 'status:online',
        runnerIds: null,
        visibilityState: 'hidden',
        controllerOnline: true,
      }),
    ).toBe(false);

    vi.useFakeTimers();
    try {
      const calls: Array<{
        reason: string;
        runnerIds: string[] | null | undefined;
        visibleOnly: boolean | undefined;
        requirePrimaryOnline: boolean | undefined;
      }> = [];
      let releaseFirst: (() => void) | null = null;
      const scheduler = new CoalescedSyncScheduler({
        debounceMs: 100,
        run: async (reason, runnerIds, meta) => {
          calls.push({
            reason,
            runnerIds,
            visibleOnly: meta?.visibleOnly,
            requirePrimaryOnline: meta?.requirePrimaryOnline,
          });
          if (calls.length === 1) {
            await new Promise<void>((resolve) => {
              releaseFirst = resolve;
            });
          }
        },
      });

      // Two distinct targeted pushes coalesce into their union without fanning out globally.
      scheduler.request('push:local-db:sessions:patched', false, ['dev-a']);
      scheduler.request('push:local-db:sessions:created', false, ['dev-b']);
      await vi.advanceTimersByTimeAsync(100);
      expect(calls[0]).toEqual({
        reason: 'push:local-db:sessions:created',
        runnerIds: ['dev-a', 'dev-b'],
        visibleOnly: true,
        requirePrimaryOnline: false,
      });

      // While in flight, a global `status:online` followed by a targeted background push clears
      // `visibleOnly` (so hiding the tab cannot skip the coalesced global sync).
      scheduler.request('status:online', false);
      scheduler.request('push:local-db:sessions:patched', false, ['dev-a']);
      releaseFirst!();
      await Promise.resolve();
      await vi.advanceTimersByTimeAsync(100);
      expect(calls[1]).toEqual({
        reason: 'push:local-db:sessions:patched',
        runnerIds: null,
        visibleOnly: false,
        requirePrimaryOnline: false,
      });
      expect(
        shouldSkipScheduledThreadsSync({
          reason: calls[1]!.reason,
          runnerIds: calls[1]!.runnerIds,
          visibleOnly: calls[1]!.visibleOnly,
          requirePrimaryOnline: calls[1]!.requirePrimaryOnline,
          visibilityState: 'hidden',
          controllerOnline: true,
        }),
      ).toBe(false);

      // During debounce, a targeted user mutation (`archive-toggle`) followed by a background push
      // on another runner clears `visibleOnly` while unioning both runner IDs.
      scheduler.request('archive-toggle', false, ['dev-a']);
      scheduler.request('push:local-db:sessions:patched', false, ['dev-c']);
      await vi.advanceTimersByTimeAsync(100);
      expect(calls[2]).toEqual({
        reason: 'push:local-db:sessions:patched',
        runnerIds: ['dev-a', 'dev-c'],
        visibleOnly: false,
        requirePrimaryOnline: false,
      });
      expect(
        shouldSkipScheduledThreadsSync({
          reason: calls[2]!.reason,
          runnerIds: calls[2]!.runnerIds,
          visibleOnly: calls[2]!.visibleOnly,
          requirePrimaryOnline: calls[2]!.requirePrimaryOnline,
          visibilityState: 'hidden',
          controllerOnline: false,
        }),
      ).toBe(false);

      // Merging an explicit targeted refresh (`interaction-resolved`) with `suspend-wake` clears
      // `requirePrimaryOnline` so primary disconnect cannot drop the explicit refresh.
      scheduler.request('interaction-resolved', false, ['dev-a']);
      scheduler.request('suspend-wake', false, ['dev-b']);
      await vi.advanceTimersByTimeAsync(100);
      expect(calls[3]).toEqual({
        reason: 'suspend-wake',
        runnerIds: ['dev-a', 'dev-b'],
        visibleOnly: false,
        requirePrimaryOnline: false,
      });
      expect(
        shouldSkipScheduledThreadsSync({
          reason: calls[3]!.reason,
          runnerIds: calls[3]!.runnerIds,
          visibleOnly: calls[3]!.visibleOnly,
          requirePrimaryOnline: calls[3]!.requirePrimaryOnline,
          visibilityState: 'visible',
          controllerOnline: false,
        }),
      ).toBe(false);

      // Mixed background batch (`suspend-wake` + `push:*`) keeps `visibleOnly: true` so hiding the
      // tab before debounce fires still skips the entire background batch.
      scheduler.request('suspend-wake', false, ['dev-a']);
      scheduler.request('push:local-db:sessions:patched', false, ['dev-b']);
      await vi.advanceTimersByTimeAsync(100);
      expect(calls[4]).toEqual({
        reason: 'push:local-db:sessions:patched',
        runnerIds: ['dev-a', 'dev-b'],
        visibleOnly: true,
        requirePrimaryOnline: false,
      });
      expect(
        shouldSkipScheduledThreadsSync({
          reason: calls[4]!.reason,
          runnerIds: calls[4]!.runnerIds,
          visibleOnly: calls[4]!.visibleOnly,
          requirePrimaryOnline: calls[4]!.requirePrimaryOnline,
          visibilityState: 'hidden',
          controllerOnline: true,
        }),
      ).toBe(true);

      // Direct external runs (e.g. Show Older) tracked via `trackExternal()` defer both incoming
      // pushes AND same-mode targeted mutations (`archive-toggle`) until the wider read finishes,
      // while a mode switch (`status-mode:archived`) supersedes the obsolete external read right
      // away and retires it so subsequent Archived refreshes are never blocked behind it.
      let releaseExternal!: () => void;
      const externalRun = scheduler.trackExternal(
        () =>
          new Promise<void>((resolve) => {
            releaseExternal = resolve;
          }),
      );
      scheduler.request('push:local-db:sessions:patched', false, ['dev-a']);
      scheduler.request('archive-toggle', true, ['dev-a']);
      await vi.advanceTimersByTimeAsync(500);
      expect(calls).toHaveLength(5);

      scheduler.request('status-mode:archived', true);
      expect(calls).toHaveLength(6);
      expect(calls[5]).toEqual({
        reason: 'status-mode:archived',
        runnerIds: null,
        visibleOnly: false,
        requirePrimaryOnline: false,
      });

      // Because `status-mode:archived` retired the obsolete Active external read, a subsequent
      // Archived push runs after normal debounce without waiting for `releaseExternal()`.
      await Promise.resolve();
      scheduler.request('push:local-db:sessions:patched', false, ['dev-b']);
      await vi.advanceTimersByTimeAsync(100);
      expect(calls).toHaveLength(7);
      expect(calls[6]).toEqual({
        reason: 'push:local-db:sessions:patched',
        runnerIds: ['dev-b'],
        visibleOnly: true,
        requirePrimaryOnline: false,
      });

      releaseExternal();
      await externalRun;
      await vi.advanceTimersByTimeAsync(200);
      expect(calls).toHaveLength(7);

      // Standalone global `suspend-wake` keeps both guards (`visibleOnly` & `requirePrimaryOnline`)
      // so hiding the tab or disconnecting during debounce skips it.
      scheduler.request('suspend-wake', false, null);
      await vi.advanceTimersByTimeAsync(100);
      expect(calls[7]).toEqual({
        reason: 'suspend-wake',
        runnerIds: null,
        visibleOnly: true,
        requirePrimaryOnline: true,
      });
      expect(
        shouldSkipScheduledThreadsSync({
          reason: calls[7]!.reason,
          runnerIds: calls[7]!.runnerIds,
          visibleOnly: calls[7]!.visibleOnly,
          requirePrimaryOnline: calls[7]!.requirePrimaryOnline,
          visibilityState: 'hidden',
          controllerOnline: true,
        }),
      ).toBe(true);
      expect(
        shouldSkipScheduledThreadsSync({
          reason: calls[7]!.reason,
          runnerIds: calls[7]!.runnerIds,
          visibleOnly: calls[7]!.visibleOnly,
          requirePrimaryOnline: calls[7]!.requirePrimaryOnline,
          visibilityState: 'visible',
          controllerOnline: false,
        }),
      ).toBe(true);

      // Coalescing a global `suspend-wake` with an independently runnable global request (`presence`)
      // clears both guards so the merged global sync still executes.
      scheduler.request('suspend-wake', false, null);
      scheduler.request('presence', false);
      await vi.advanceTimersByTimeAsync(100);
      expect(calls[8]).toEqual({
        reason: 'presence',
        runnerIds: null,
        visibleOnly: false,
        requirePrimaryOnline: false,
      });
      expect(
        shouldSkipScheduledThreadsSync({
          reason: calls[8]!.reason,
          runnerIds: calls[8]!.runnerIds,
          visibleOnly: calls[8]!.visibleOnly,
          requirePrimaryOnline: calls[8]!.requirePrimaryOnline,
          visibilityState: 'hidden',
          controllerOnline: false,
        }),
      ).toBe(false);

      scheduler.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  // Basis: Under weak networks where directory fetches time out, marking the run `degraded`
  // surfaces honest diagnostics instead of a green `Done` badge without inflating errorCount.
  // Coverage gap: Prior tests did not cover `resolveThreadsSyncOutcome`, `'degraded'` in
  // `pushSyncRun`, or adaptive heartbeat backoff on consecutive unconfirmed directories.
  // Minimal failing input: directoryConfirmed=false sync run followed by heartbeat ticks.
  // Tier: unit
  it('classifies partial/unconfirmed directory syncs as degraded and preserves top-level error on total directory failure', () => {
    expect(
      resolveThreadsSyncOutcome({
        interruptedBySuspend: true,
        directoryConfirmed: false,
        directoryComplete: false,
      }),
    ).toBe('interrupted');
    expect(
      resolveThreadsSyncOutcome({
        directoryConfirmed: false,
        directoryComplete: false,
      }),
    ).toBe('degraded');
    expect(
      resolveThreadsSyncOutcome({
        directoryConfirmed: true,
        directoryComplete: false,
      }),
    ).toBe('degraded');
    expect(
      resolveThreadsSyncOutcome({
        directoryConfirmed: true,
        directoryComplete: true,
      }),
    ).toBe('ok');

    let diag = INITIAL_SYNC_DIAGNOSTICS;
    diag = pushSyncRun(diag, {
      id: 1,
      target: 'threads',
      reason: 'heartbeat:30s',
      startedAt: 1000,
      finishedAt: 1100,
      durationMs: 100,
      outcome: 'error',
      error: 'RPC failed',
    });
    expect(diag.errorCount).toBe(1);
    expect(diag.lastThreadsError).toBe('RPC failed');

    // Total directory failure (`directoryConfirmed: false`) does not clear prior top-level error
    // and does not inflate errorCount when there are no per-runner errors.
    diag = pushSyncRun(diag, {
      id: 2,
      target: 'threads',
      reason: 'heartbeat:30s',
      startedAt: 2000,
      finishedAt: 14005,
      durationMs: 12005,
      outcome: 'degraded',
      directoryConfirmed: false,
      directoryComplete: false,
      runnerErrors: [],
      unhealthyRunners: [
        { executorId: 'dev-a', executorName: 'Mac', error: 'DEVICE_OFFLINE' },
      ],
    });
    expect(diag.errorCount).toBe(1);
    expect(diag.lastThreadsError).toBe('RPC failed');
    expect(diag.lastRunnerErrors.map((e) => e.executorId)).toEqual(['dev-a']);

    // Partial directory (`directoryConfirmed: true`, `directoryComplete: false`) clears top-level
    // error while still keeping unresolved unhealthy runners.
    diag = pushSyncRun(diag, {
      id: 3,
      target: 'threads',
      reason: 'heartbeat:30s',
      startedAt: 3000,
      finishedAt: 3500,
      durationMs: 500,
      outcome: 'degraded',
      directoryConfirmed: true,
      directoryComplete: false,
      runnerErrors: [],
      unhealthyRunners: [
        { executorId: 'dev-a', executorName: 'Mac', error: 'DEVICE_OFFLINE' },
      ],
    });
    expect(diag.lastThreadsError).toBeNull();
    expect(diag.lastRunnerErrors.map((e) => e.executorId)).toEqual(['dev-a']);
  });

  it('backs off heartbeat ticks on consecutive unconfirmed directories, skips offline, and resets on recovery', () => {
    let state = createHeartbeatBackoffState();

    // Offline ticks are always skipped without mutating failure count.
    const offlineTick = advanceHeartbeatTick(state, false);
    expect(offlineTick.shouldRun).toBe(false);
    expect(offlineTick.nextState).toEqual(state);

    // Healthy state runs immediately.
    expect(advanceHeartbeatTick(state, true).shouldRun).toBe(true);

    // First failure -> skip 1 tick (60s effective cadence).
    state = recordHeartbeatDirectoryOutcome(state, false);
    let step = advanceHeartbeatTick(state, true);
    expect(step.shouldRun).toBe(false);
    state = step.nextState;
    step = advanceHeartbeatTick(state, true);
    expect(step.shouldRun).toBe(true);
    state = step.nextState;

    // Repeated failures cap at HEARTBEAT_BACKOFF_MAX_SKIPS (3 skips -> 120s effective cadence).
    state = recordHeartbeatDirectoryOutcome(state, false);
    state = recordHeartbeatDirectoryOutcome(state, false);
    state = recordHeartbeatDirectoryOutcome(state, false);
    expect(state.consecutiveFailures).toBe(HEARTBEAT_BACKOFF_MAX_SKIPS);
    expect(state.remainingSkips).toBe(HEARTBEAT_BACKOFF_MAX_SKIPS);
    for (let i = 0; i < HEARTBEAT_BACKOFF_MAX_SKIPS; i += 1) {
      step = advanceHeartbeatTick(state, true);
      expect(step.shouldRun).toBe(false);
      state = step.nextState;
    }
    expect(advanceHeartbeatTick(state, true).shouldRun).toBe(true);

    // Confirmed directory immediately resets backoff to normal 30s cadence.
    state = recordHeartbeatDirectoryOutcome(state, false);
    expect(state.remainingSkips).toBeGreaterThan(0);
    state = recordHeartbeatDirectoryOutcome(state, true);
    expect(state).toEqual({ consecutiveFailures: 0, remainingSkips: 0 });
    expect(advanceHeartbeatTick(state, true).shouldRun).toBe(true);
  });

  it('marks queued heartbeat-only runs with heartbeatOnly=true and clears it when non-heartbeat triggers coalesce', async () => {
    const dispatches: Array<{ reason: string; heartbeatOnly: boolean }> = [];
    let releaseFirst: (() => void) | null = null;
    const scheduler = new CoalescedSyncScheduler({
      debounceMs: 100,
      run: async (reason, _runnerIds, meta) => {
        dispatches.push({ reason, heartbeatOnly: Boolean(meta?.heartbeatOnly) });
        if (dispatches.length === 1) {
          await new Promise<void>((resolve) => {
            releaseFirst = resolve;
          });
        }
      },
    });

    scheduler.request('bootstrap', true);
    expect(scheduler.isBusy()).toBe(true);
    expect(scheduler.isFullSyncBusy()).toBe(true);
    // Queue a heartbeat behind the active sync -> trailing dispatch keeps heartbeatOnly=true.
    scheduler.request('heartbeat:30s');
    releaseFirst!();
    await Promise.resolve();
    await vi.advanceTimersByTimeAsync(100);
    expect(dispatches).toEqual([
      { reason: 'bootstrap', heartbeatOnly: false },
      { reason: 'heartbeat:30s', heartbeatOnly: true },
    ]);

    // Targeted runner sync marks isBusy()=true but isFullSyncBusy()=false so full heartbeats can queue behind it.
    let releaseTargeted: (() => void) | null = null;
    const targetedScheduler = new CoalescedSyncScheduler({
      debounceMs: 100,
      run: async () => {
        await new Promise<void>((resolve) => {
          releaseTargeted = resolve;
        });
      },
    });
    targetedScheduler.request('push:session', true, ['dev-a']);
    expect(targetedScheduler.isBusy()).toBe(true);
    expect(targetedScheduler.isFullSyncBusy()).toBe(false);
    releaseTargeted!();
    await Promise.resolve();
    targetedScheduler.dispose();

    // When visibility:visible coalesces with heartbeat:30s, heartbeatOnly becomes false so recovery runs.
    scheduler.request('heartbeat:30s');
    scheduler.request('visibility:visible');
    await vi.advanceTimersByTimeAsync(100);
    expect(dispatches[2]).toEqual({ reason: 'visibility:visible', heartbeatOnly: false });

    // Order reversed (visibility:visible then heartbeat:30s) still clears heartbeatOnly.
    scheduler.request('visibility:visible');
    scheduler.request('heartbeat:30s');
    await vi.advanceTimersByTimeAsync(100);
    expect(dispatches[3]).toEqual({ reason: 'heartbeat:30s', heartbeatOnly: false });

    scheduler.dispose();
  });

  // Basis: Production 2026-12-07T06:13:44.837Z (`735a021d66`, `SYNC_TIMEOUT`, `durationMs=30004`,
  //   `reason="event:link-closed"`): Desktop sent `link-close({ reason: 'shutdown' })` during app
  //   quit and `App.tsx` unconditionally scheduled `event:link-closed`, dialing back into the
  //   shutting-down Desktop.
  // Coverage gap: prior tests did not gate `event:link-closed` re-sync on `transport-timeout`
  //   per the canonical `packages/device-link/src/protocol.ts` permanent-vs-transient contract.
  // Minimal failing input: `link-closed` payloads with `reason` in `'shutdown' | 'toggle-off' |
  //   'revoked' | 'user' | 'unknown' | undefined` vs `'transport-timeout'`.
  // Tier: unit
  it('only triggers link-closed re-sync for recoverable transport-timeout resets', async () => {
    expect(shouldSyncOnLinkClosed({ reason: 'transport-timeout' })).toBe(true);

    for (const payload of [
      { reason: 'shutdown' },
      { reason: 'toggle-off' },
      { reason: 'revoked' },
      { reason: 'user' },
      { reason: 'future-unknown-reason' },
      {},
      undefined,
      null,
      'transport-timeout',
    ]) {
      expect(shouldSyncOnLinkClosed(payload)).toBe(false);
    }

    // Permanent close arriving during the debounce window (or while queued behind an in-flight
    // sync) must cancel a pending `event:link-closed` target for that runner without dropping
    // other runners or non-link-closed work, and must recompute reason and dispatch guards.
    const runs: Array<{
      reason: string;
      runnerIds?: string[] | null;
      meta?: { visibleOnly: boolean; requirePrimaryOnline: boolean; heartbeatOnly: boolean };
    }> = [];
    const queueEvents: Array<string | null> = [];
    const scheduler = new CoalescedSyncScheduler({
      debounceMs: 180,
      run: async (reason, runnerIds, meta) => {
        runs.push({ reason, runnerIds, meta });
      },
      onQueueChange: (q) => queueEvents.push(q),
    });

    // 1. Single debounced `event:link-closed` cancelled by permanent close -> never runs.
    scheduler.request('event:link-closed', false, ['dev-a']);
    expect(scheduler.cancelPendingLinkClosedForRunner('dev-a')).toBe(true);
    await vi.advanceTimersByTimeAsync(200);
    expect(runs).toEqual([]);
    expect(queueEvents.at(-1)).toBeNull();

    // 2. Coalesced `event:link-closed` for dev-a + push for dev-b -> cancelling dev-a leaves dev-b.
    scheduler.request('event:link-closed', false, ['dev-a']);
    scheduler.request('push:local-db:sessions:patched', false, ['dev-b']);
    expect(scheduler.cancelPendingLinkClosedForRunner('dev-a')).toBe(true);
    expect(scheduler.cancelPendingLinkClosedForRunner('dev-b')).toBe(false);
    await vi.advanceTimersByTimeAsync(200);
    expect(runs).toEqual([
      {
        reason: 'push:local-db:sessions:patched',
        runnerIds: ['dev-b'],
        meta: { visibleOnly: true, requirePrimaryOnline: false, heartbeatOnly: false },
      },
    ]);

    // 2b. Reverse ordering: push for dev-b followed by `event:link-closed` for dev-a, then
    //     permanent close for dev-a -> restores the surviving push reason in queue and run history.
    runs.length = 0;
    queueEvents.length = 0;
    scheduler.request('push:local-db:sessions:patched', false, ['dev-b']);
    scheduler.request('event:link-closed', false, ['dev-a']);
    expect(queueEvents.at(-1)).toBe('event:link-closed');
    expect(scheduler.cancelPendingLinkClosedForRunner('dev-a')).toBe(true);
    expect(queueEvents.at(-1)).toBe('push:local-db:sessions:patched');
    await vi.advanceTimersByTimeAsync(200);
    expect(runs).toEqual([
      {
        reason: 'push:local-db:sessions:patched',
        runnerIds: ['dev-b'],
        meta: { visibleOnly: true, requirePrimaryOnline: false, heartbeatOnly: false },
      },
    ]);

    // 2c. Guard restoration: `suspend-wake` for dev-b + `event:link-closed` for dev-a, then
    //     cancel dev-a -> restores `requirePrimaryOnline: true` on the surviving `suspend-wake`.
    runs.length = 0;
    queueEvents.length = 0;
    scheduler.request('suspend-wake', false, ['dev-b']);
    scheduler.request('event:link-closed', false, ['dev-a']);
    expect(scheduler.cancelPendingLinkClosedForRunner('dev-a')).toBe(true);
    expect(queueEvents.at(-1)).toBe('suspend-wake');
    await vi.advanceTimersByTimeAsync(200);
    expect(runs).toEqual([
      {
        reason: 'suspend-wake',
        runnerIds: ['dev-b'],
        meta: { visibleOnly: true, requirePrimaryOnline: true, heartbeatOnly: false },
      },
    ]);

    // 2d. Global heartbeat preservation: global `heartbeat:30s` + `event:link-closed` for dev-a,
    //     then cancel dev-a -> keeps the global heartbeat with `heartbeatOnly: true`.
    runs.length = 0;
    queueEvents.length = 0;
    scheduler.request('heartbeat:30s');
    scheduler.request('event:link-closed', false, ['dev-a']);
    expect(queueEvents.at(-1)).toBe('event:link-closed');
    expect(scheduler.cancelPendingLinkClosedForRunner('dev-a')).toBe(true);
    expect(queueEvents.at(-1)).toBe('heartbeat:30s');
    await vi.advanceTimersByTimeAsync(200);
    expect(runs).toEqual([
      {
        reason: 'heartbeat:30s',
        runnerIds: null,
        meta: { visibleOnly: false, requirePrimaryOnline: false, heartbeatOnly: true },
      },
    ]);

    // 3. Queued behind an in-flight sync: cancelling before flush prevents trailing reconnect.
    let releaseBusy!: () => void;
    const busyRuns: Array<{ reason: string; runnerIds?: string[] | null }> = [];
    const busyScheduler = new CoalescedSyncScheduler({
      debounceMs: 180,
      run: async (reason, runnerIds) => {
        busyRuns.push({ reason, runnerIds });
        if (busyRuns.length === 1) {
          await new Promise<void>((resolve) => {
            releaseBusy = resolve;
          });
        }
      },
    });
    busyScheduler.request('heartbeat:30s', true);
    busyScheduler.request('event:link-closed', false, ['dev-a']);
    busyScheduler.request('event:link-closed', false, ['dev-b']);
    expect(busyScheduler.cancelPendingLinkClosedForRunner('dev-a')).toBe(true);
    releaseBusy();
    await Promise.resolve();
    await vi.advanceTimersByTimeAsync(200);
    expect(busyRuns).toEqual([
      { reason: 'heartbeat:30s', runnerIds: null },
      { reason: 'event:link-closed', runnerIds: ['dev-b'] },
    ]);

    scheduler.dispose();
    busyScheduler.dispose();
  });

  it('treats cancelled thread sync responses as not clean', () => {
    expect(
      isCleanThreadsSyncResult({
        authoritative: true,
        directoryComplete: true,
        cancelled: true,
        runners: [],
        errors: [],
        unhealthyRunners: [],
      }),
    ).toBe(false);
  });

  it('tells an unread device list from a failed one and an empty one', () => {
    type Run = Parameters<typeof pushSyncRun>[1];
    let state = INITIAL_SYNC_DIAGNOSTICS;
    let id = 0;
    const run = (outcome: Run['outcome'], target: Run['target'] = 'threads') => {
      id += 1;
      const record = { id, target, reason: 'test', startedAt: id } as Run;
      state = pushSyncRun(state, { ...record, outcome: 'running' });
      if (outcome !== 'running') state = pushSyncRun(state, { ...record, outcome, finishedAt: id });
      return resolveDeviceDirectoryState(state);
    };
    expect(resolveDeviceDirectoryState(state)).toBe('loading');
    expect(run('ok', 'messages')).toBe('loading');
    expect(run('interrupted')).toBe('loading');
    expect(run('degraded')).toBe('failed');
    expect(run('running')).toBe('failed');
    expect(run('ok')).toBe('loaded');
    expect(run('stale-dropped')).toBe('loaded');
    expect(run('error')).toBe('failed');
  });

  it('does not mark threads as loaded when a sync finishes as stale-dropped', () => {
    let diag = pushSyncRun(INITIAL_SYNC_DIAGNOSTICS, {
      id: 1,
      target: 'threads',
      reason: 'status:online',
      startedAt: 1000,
      finishedAt: null,
      durationMs: null,
      outcome: 'running',
    });
    expect(diag.inFlightThreads).toBe(true);

    diag = pushSyncRun(diag, {
      id: 1,
      target: 'threads',
      reason: 'status:online',
      startedAt: 1000,
      finishedAt: 1200,
      durationMs: 200,
      outcome: 'stale-dropped',
      threadCount: 0,
      runnerCount: 0,
      onlineRunnerCount: 0,
    });
    expect(diag.inFlightThreads).toBe(false);
    expect(diag.lastThreadsSyncAt).toBeNull();
    expect(diag.lastThreadsDurationMs).toBeNull();
    expect(diag.staleDroppedCount).toBe(1);
    expect(diag.runs[0]?.outcome).toBe('stale-dropped');

    diag = pushSyncRun(diag, {
      id: 2,
      target: 'threads',
      reason: 'status:online',
      startedAt: 1300,
      finishedAt: 1550,
      durationMs: 250,
      outcome: 'ok',
      threadCount: 3,
      runnerCount: 1,
      onlineRunnerCount: 1,
    });
    expect(diag.lastThreadsSyncAt).toBe(1550);
    expect(diag.lastThreadsDurationMs).toBe(250);
    expect(diag.lastThreadsReason).toBe('status:online');

    diag = pushSyncRun(diag, {
      id: 3,
      target: 'threads',
      reason: 'heartbeat:30s',
      startedAt: 2000,
      finishedAt: null,
      durationMs: null,
      outcome: 'running',
    });
    expect(diag.lastThreadsReason).toBe('status:online');

    diag = pushSyncRun(diag, {
      id: 3,
      target: 'threads',
      reason: 'heartbeat:30s',
      startedAt: 2000,
      finishedAt: 2090,
      durationMs: 90,
      outcome: 'stale-dropped',
    });
    expect(diag.lastThreadsSyncAt).toBe(1550);
    expect(diag.lastThreadsDurationMs).toBe(250);
    expect(diag.lastThreadsReason).toBe('status:online');
    expect(diag.staleDroppedCount).toBe(2);
  });
});
