/**
 * Single-flight background sync coordinator + real-time diagnostics model.
 *
 * Keeps all refreshes completely silent in the main UI while preventing
 * overlapping `syncAll()` storms, stale overwrites, and silently swallowed
 * per-runner sync errors.
 */

import { getActiveLocale, translate } from './i18n';
import type { AuthState, RunnerSyncError, ThreadsResponse } from './types';

export interface AuthSyncDecisionInput {
  prev: Pick<AuthState, 'authenticated' | 'region' | 'user'> | null;
  next: Pick<AuthState, 'authenticated' | 'region' | 'user' | 'error'>;
  controllerOnline: boolean;
  hasLiveSynced: boolean;
}

/**
 * True when a full threads sync completed cleanly across every applicable directory source and
 * online runner—including accounts whose confirmed directory legitimately contains zero devices
 * (where `authoritative` stays `false` for cache-persistence safety).
 */
export function isCleanThreadsSyncResult(
  res: Pick<ThreadsResponse, 'authoritative' | 'directoryComplete' | 'runners' | 'errors' | 'unhealthyRunners'>,
): boolean {
  if (res.directoryComplete === false) return false;
  if (res.errors.length > 0 || (res.unhealthyRunners?.length ?? 0) > 0) return false;
  if (res.authoritative !== false) return true;
  return res.directoryComplete === true && res.runners.length === 0;
}

/**
 * Decides whether an inbound `auth` runtime event should trigger a forced sync for a given domain
 * (threads or schedules).
 *
 * Routine background access-token refreshes (and failed refresh attempts that keep the local
 * session authenticated while setting `next.error`) emit `auth` events for the exact same
 * authenticated identity; firing forced syncs on those wakes hidden/asleep tabs into half-open
 * connections and turns transient token-refresh failures into `SYNC_TIMEOUT`/`SYNC_OFFLINE` errors.
 */
export function shouldSyncOnAuthEvent(input: AuthSyncDecisionInput): boolean {
  const { prev, next, controllerOnline, hasLiveSynced } = input;
  if (!next.authenticated || !controllerOnline) return false;
  if (next.error) return false;
  const sameAuthenticatedIdentity = Boolean(
    prev?.authenticated &&
      prev.region === next.region &&
      (prev.user?.id ?? null) === (next.user?.id ?? null),
  );
  return !sameAuthenticatedIdentity || !hasLiveSynced;
}

export type SyncTarget = 'threads' | 'messages';
export type SyncOutcome = 'running' | 'ok' | 'coalesced' | 'stale-dropped' | 'error';

export interface SyncRunRecord {
  id: number;
  target: SyncTarget;
  reason: string;
  startedAt: number;
  finishedAt: number | null;
  durationMs: number | null;
  outcome: SyncOutcome;
  threadCount?: number;
  runnerCount?: number;
  onlineRunnerCount?: number;
  messageCount?: number;
  runnerErrors?: RunnerSyncError[];
  /** Current online runners still unhealthy (fresh errors + runners cooling down). */
  unhealthyRunners?: RunnerSyncError[];
  error?: string;
}

export interface PushTraceRecord {
  id: number;
  at: number;
  deviceId: string;
  channel: string;
  detail: string;
}

export interface SyncDiagnosticsState {
  inFlightThreads: boolean;
  queuedThreadsReason: string | null;
  inFlightMessages: boolean;
  lastThreadsSyncAt: number | null;
  lastThreadsDurationMs: number | null;
  lastThreadsReason: string | null;
  totalRuns: number;
  coalescedCount: number;
  staleDroppedCount: number;
  /** Historical cumulative count of failed sync runs (never drives active alert badges). */
  errorCount: number;
  /** Active top-level threads sync error, cleared automatically on next successful sync. */
  lastThreadsError: string | null;
  /** Currently unhealthy online runners, cleared automatically when runners recover or go offline. */
  lastRunnerErrors: RunnerSyncError[];
  runs: SyncRunRecord[];
  pushes: PushTraceRecord[];
}

export const INITIAL_SYNC_DIAGNOSTICS: SyncDiagnosticsState = {
  inFlightThreads: false,
  queuedThreadsReason: null,
  inFlightMessages: false,
  lastThreadsSyncAt: null,
  lastThreadsDurationMs: null,
  lastThreadsReason: null,
  totalRuns: 0,
  coalescedCount: 0,
  staleDroppedCount: 0,
  errorCount: 0,
  lastThreadsError: null,
  lastRunnerErrors: [],
  runs: [],
  pushes: [],
};

export function getActiveSyncErrorCount(state: SyncDiagnosticsState): number {
  return state.lastRunnerErrors.length + (state.lastThreadsError ? 1 : 0);
}

const MAX_RUN_HISTORY = 60;
const MAX_PUSH_HISTORY = 60;

export function pushSyncRun(
  state: SyncDiagnosticsState,
  record: SyncRunRecord,
): SyncDiagnosticsState {
  const nextRuns = [record, ...state.runs.filter((r) => r.id !== record.id)].slice(0, MAX_RUN_HISTORY);
  const isError = record.outcome === 'error' || (record.runnerErrors?.length ?? 0) > 0;
  const nextLastThreadsError =
    record.target === 'threads'
      ? record.outcome === 'ok'
        ? null
        : record.outcome === 'error'
          ? (record.error ?? translate(getActiveLocale(), 'status.sync.unknownError'))
          : state.lastThreadsError
      : state.lastThreadsError;
  const nextLastRunnerErrors =
    record.target === 'threads' && record.outcome === 'ok'
      ? (record.unhealthyRunners ?? record.runnerErrors ?? [])
      : state.lastRunnerErrors;

  return {
    ...state,
    inFlightThreads:
      record.target === 'threads'
        ? record.outcome === 'running'
          ? true
          : state.runs.some((r) => r.id !== record.id && r.target === 'threads' && r.outcome === 'running')
        : state.inFlightThreads,
    inFlightMessages:
      record.target === 'messages'
        ? record.outcome === 'running'
          ? true
          : state.runs.some((r) => r.id !== record.id && r.target === 'messages' && r.outcome === 'running')
        : state.inFlightMessages,
    lastThreadsSyncAt:
      record.target === 'threads' && record.finishedAt != null ? record.finishedAt : state.lastThreadsSyncAt,
    lastThreadsDurationMs:
      record.target === 'threads' && record.durationMs != null ? record.durationMs : state.lastThreadsDurationMs,
    lastThreadsReason:
      record.target === 'threads' && record.outcome !== 'coalesced' ? record.reason : state.lastThreadsReason,
    totalRuns: record.outcome === 'running' ? state.totalRuns + 1 : state.totalRuns,
    coalescedCount: record.outcome === 'coalesced' ? state.coalescedCount + 1 : state.coalescedCount,
    staleDroppedCount: record.outcome === 'stale-dropped' ? state.staleDroppedCount + 1 : state.staleDroppedCount,
    errorCount: isError && record.outcome !== 'running' ? state.errorCount + 1 : state.errorCount,
    lastThreadsError: nextLastThreadsError,
    lastRunnerErrors: nextLastRunnerErrors,
    runs: nextRuns,
  };
}

export function pushTraceEvent(
  state: SyncDiagnosticsState,
  record: PushTraceRecord,
): SyncDiagnosticsState {
  return {
    ...state,
    pushes: [record, ...state.pushes].slice(0, MAX_PUSH_HISTORY),
  };
}

export interface CoalescedSyncSchedulerOptions {
  debounceMs: number;
  run: (reason: string) => Promise<void>;
  onCoalesced?: (reason: string) => void;
  onQueueChange?: (queuedReason: string | null) => void;
}

/**
 * Single-flight + debounced trailing coalescer for silent background thread syncs.
 *
 * Guarantees at most 1 in-flight `syncAll()` at a time; bursts of `presence` or
 * `local-db:sessions:*` events collapse into a single trailing follow-up pass.
 */
export class CoalescedSyncScheduler {
  private inFlight = false;
  private pendingReason: string | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private disposed = false;

  constructor(private readonly opts: CoalescedSyncSchedulerOptions) {}

  request(reason: string, immediate = false): void {
    if (this.disposed) return;

    if (this.inFlight) {
      if (this.pendingReason !== null) {
        this.opts.onCoalesced?.(reason);
      }
      this.pendingReason = reason;
      this.opts.onQueueChange?.(this.pendingReason);
      return;
    }

    if (immediate) {
      if (this.timer) {
        clearTimeout(this.timer);
        this.timer = null;
      }
      if (this.pendingReason !== null) {
        this.opts.onCoalesced?.(this.pendingReason);
        this.pendingReason = null;
        this.opts.onQueueChange?.(null);
      }
      void this.execute(reason);
      return;
    }

    if (this.timer) {
      this.opts.onCoalesced?.(reason);
      this.pendingReason = reason;
      this.opts.onQueueChange?.(this.pendingReason);
      return;
    }

    this.pendingReason = reason;
    this.opts.onQueueChange?.(this.pendingReason);
    this.timer = setTimeout(() => {
      this.timer = null;
      const next = this.pendingReason ?? reason;
      this.pendingReason = null;
      this.opts.onQueueChange?.(null);
      void this.execute(next);
    }, this.opts.debounceMs);
  }

  private async execute(reason: string): Promise<void> {
    if (this.disposed) return;
    this.inFlight = true;
    try {
      await this.opts.run(reason);
    } finally {
      this.inFlight = false;
      if (!this.disposed && this.pendingReason !== null) {
        const followUp = this.pendingReason;
        this.pendingReason = null;
        this.opts.onQueueChange?.(null);
        // Schedule trailing follow-up on next debounce window so rapid post-sync bursts also merge.
        this.request(followUp, false);
      }
    }
  }

  dispose(): void {
    this.disposed = true;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    this.pendingReason = null;
  }
}
