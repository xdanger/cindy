import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  CoalescedSyncScheduler,
  INITIAL_SYNC_DIAGNOSTICS,
  getActiveSyncErrorCount,
  isCleanThreadsSyncResult,
  pushSyncRun,
  shouldSyncOnAuthEvent,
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
  });
});
