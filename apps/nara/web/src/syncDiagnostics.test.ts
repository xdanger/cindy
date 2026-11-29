import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  CoalescedSyncScheduler,
  INITIAL_SYNC_DIAGNOSTICS,
  getActiveSyncErrorCount,
  pushSyncRun,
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
});
