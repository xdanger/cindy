/**
 * Single-flight background sync coordinator + real-time diagnostics model.
 *
 * Keeps all refreshes completely silent in the main UI while preventing
 * overlapping `syncAll()` storms, stale overwrites, and silently swallowed
 * per-runner sync errors.
 */

import { getActiveLocale, translate } from './i18n';
import type { AuthState, RunnerDevice, RunnerSyncError, ThreadsResponse } from './types';

/**
 * Merges a partial directory snapshot (`directoryComplete === false`) into the previously known
 * runner list so a single failed directory source never drops healthy runners from another source.
 */
export function mergePartialRunners(
  prev: readonly RunnerDevice[],
  incoming: readonly RunnerDevice[],
): RunnerDevice[] {
  if (prev.length === 0) return [...incoming];
  const incomingById = new Map(incoming.map((r) => [r.deviceId, r]));
  const merged: RunnerDevice[] = [...incoming];
  for (const runner of prev) {
    if (!incomingById.has(runner.deviceId)) {
      merged.push(runner);
    }
  }
  return merged.sort(
    (a, b) =>
      Number(b.online) - Number(a.online) ||
      Number(b.remoteControlEnabled) - Number(a.remoteControlEnabled) ||
      b.lastSeenAt - a.lastSeenAt,
  );
}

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
  res: Pick<
    ThreadsResponse,
    'authoritative' | 'directoryComplete' | 'interruptedBySuspend' | 'cancelled' | 'runners' | 'errors' | 'unhealthyRunners'
  >,
): boolean {
  if (res.interruptedBySuspend || res.cancelled) return false;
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

/**
 * Matches the canonical `link-close` wire contract (`packages/device-link/src/protocol.ts`):
 * only `'transport-timeout'` is a recoverable transient reset that warrants automatic re-sync;
 * `'shutdown'`, `'toggle-off'`, `'revoked'`, `'user'`, and any unknown or missing reason are
 * permanent closes and must not trigger an automatic reconnect/sync loop.
 */
export function shouldSyncOnLinkClosed(payload: unknown): boolean {
  if (!payload || typeof payload !== 'object') return false;
  return (payload as { reason?: unknown }).reason === 'transport-timeout';
}

export function isBackgroundPushSyncReason(reason: string): boolean {
  return (
    reason.startsWith('push:') ||
    reason === 'pending-reconciled-push' ||
    reason === 'event:link-closed'
  );
}

/**
 * Decides whether a scheduled threads sync should be skipped before touching the network.
 *
 * - `suspend-wake` targeted retries only run while the tab is visible and the primary relay is
 *   online (`visibility:visible` / `status:online` will run a full sync otherwise).
 * - Background push triggers (`push:*`, `pending-reconciled-push`, `event:link-closed`) already
 *   patch local UI state in-memory; firing remote RPCs while a tab is hidden/backgrounded (e.g.
 *   mobile Safari suspending) leads to doomed 12s timeouts, while returning to the tab always
 *   triggers `visibility:visible`.
 */
export function shouldSkipScheduledThreadsSync(input: {
  reason: string;
  runnerIds?: readonly string[] | null;
  visibleOnly?: boolean;
  requirePrimaryOnline?: boolean;
  visibilityState: DocumentVisibilityState | undefined;
  controllerOnline: boolean;
}): boolean {
  const { reason, visibleOnly, requirePrimaryOnline, visibilityState, controllerOnline } = input;
  const isSuspendWake = reason === 'suspend-wake';
  const needsPrimaryOnline = requirePrimaryOnline ?? isSuspendWake;
  if (needsPrimaryOnline && !controllerOnline) {
    return true;
  }
  const needsVisible =
    visibleOnly ?? (isBackgroundPushSyncReason(reason) || isSuspendWake);
  if (needsVisible && visibilityState !== 'visible') {
    return true;
  }
  return false;
}

export type SyncTarget = 'threads' | 'messages';
export type SyncOutcome =
  | 'running'
  | 'ok'
  | 'degraded'
  | 'interrupted'
  | 'coalesced'
  | 'stale-dropped'
  | 'error';

export function resolveThreadsSyncOutcome(
  res: Pick<ThreadsResponse, 'interruptedBySuspend' | 'directoryConfirmed' | 'directoryComplete'>,
): 'interrupted' | 'degraded' | 'ok' {
  if (res.interruptedBySuspend) return 'interrupted';
  if (res.directoryConfirmed === false || res.directoryComplete === false) return 'degraded';
  return 'ok';
}

export const HEARTBEAT_BACKOFF_MAX_SKIPS = 3;

export interface HeartbeatBackoffState {
  consecutiveFailures: number;
  remainingSkips: number;
}

export function createHeartbeatBackoffState(): HeartbeatBackoffState {
  return { consecutiveFailures: 0, remainingSkips: 0 };
}

export function recordHeartbeatDirectoryOutcome(
  state: HeartbeatBackoffState,
  directoryConfirmed: boolean,
): HeartbeatBackoffState {
  if (directoryConfirmed) {
    return state.consecutiveFailures === 0 && state.remainingSkips === 0
      ? state
      : { consecutiveFailures: 0, remainingSkips: 0 };
  }
  const consecutiveFailures = Math.min(state.consecutiveFailures + 1, HEARTBEAT_BACKOFF_MAX_SKIPS);
  return {
    consecutiveFailures,
    remainingSkips: consecutiveFailures,
  };
}

export function advanceHeartbeatTick(
  state: HeartbeatBackoffState,
  navigatorOnline: boolean,
): { shouldRun: boolean; nextState: HeartbeatBackoffState } {
  if (!navigatorOnline) {
    return { shouldRun: false, nextState: state };
  }
  if (state.remainingSkips > 0) {
    return {
      shouldRun: false,
      nextState: {
        consecutiveFailures: state.consecutiveFailures,
        remainingSkips: state.remainingSkips - 1,
      },
    };
  }
  return { shouldRun: true, nextState: state };
}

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
  directoryConfirmed?: boolean;
  directoryComplete?: boolean;
  runnerErrors?: RunnerSyncError[];
  /** Current online runners still unhealthy (fresh errors + runners cooling down). */
  unhealthyRunners?: RunnerSyncError[];
  /** Runners whose reads were interrupted by suspend in this run (health undetermined). */
  interruptedRunnerIds?: string[];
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

export type DeviceDirectoryState = 'loading' | 'failed' | 'loaded';

export function resolveDeviceDirectoryState(
  state: Pick<SyncDiagnosticsState, 'runs'>,
): DeviceDirectoryState {
  const latest = state.runs.find(
    (run) =>
      run.target === 'threads' &&
      (run.outcome === 'ok' || run.outcome === 'degraded' || run.outcome === 'error'),
  );
  if (!latest) return 'loading';
  return latest.outcome === 'ok' ? 'loaded' : 'failed';
}

const MAX_RUN_HISTORY = 60;
const MAX_PUSH_HISTORY = 60;

function mergeInterruptedRunnerErrors(
  prev: readonly RunnerSyncError[],
  incoming: readonly RunnerSyncError[],
  interruptedRunnerIds?: readonly string[],
): RunnerSyncError[] {
  const interruptedSet =
    interruptedRunnerIds && interruptedRunnerIds.length > 0 ? new Set(interruptedRunnerIds) : null;
  const byId = new Map<string, RunnerSyncError>();
  for (const err of prev) {
    // Keep prior active errors only for runners whose health this interrupted pass could not determine.
    if (!interruptedSet || interruptedSet.has(err.executorId)) {
      byId.set(err.executorId, err);
    }
  }
  for (const err of incoming) {
    byId.set(err.executorId, err);
  }
  return [...byId.values()];
}

export function pushSyncRun(
  state: SyncDiagnosticsState,
  record: SyncRunRecord,
): SyncDiagnosticsState {
  const nextRuns = [record, ...state.runs.filter((r) => r.id !== record.id)].slice(0, MAX_RUN_HISTORY);
  const isError = record.outcome === 'error' || (record.runnerErrors?.length ?? 0) > 0;
  const nextLastThreadsError =
    record.target === 'threads'
      ? record.outcome === 'ok' || (record.outcome === 'degraded' && record.directoryConfirmed !== false)
        ? null
        : record.outcome === 'error'
          ? (record.error ?? translate(getActiveLocale(), 'status.sync.unknownError'))
          : state.lastThreadsError
      : state.lastThreadsError;
  const nextLastRunnerErrors =
    record.target === 'threads'
      ? record.outcome === 'ok' || record.outcome === 'degraded'
        ? (record.unhealthyRunners ?? record.runnerErrors ?? [])
        : record.outcome === 'interrupted'
          ? mergeInterruptedRunnerErrors(
              state.lastRunnerErrors,
              record.unhealthyRunners ?? record.runnerErrors ?? [],
              record.interruptedRunnerIds,
            )
          : state.lastRunnerErrors
      : state.lastRunnerErrors;

  const isCompletedThreadsSync =
    record.target === 'threads' &&
    record.finishedAt != null &&
    record.outcome !== 'stale-dropped' &&
    record.outcome !== 'coalesced';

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
    lastThreadsSyncAt: isCompletedThreadsSync ? record.finishedAt : state.lastThreadsSyncAt,
    lastThreadsDurationMs:
      isCompletedThreadsSync && record.durationMs != null
        ? record.durationMs
        : state.lastThreadsDurationMs,
    lastThreadsReason: isCompletedThreadsSync ? record.reason : state.lastThreadsReason,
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

export interface CoalescedSyncRunMeta {
  /** True only when every request coalesced into this run requires a visible tab. */
  visibleOnly: boolean;
  /** True only when every request coalesced into this run requires the primary relay to be online. */
  requirePrimaryOnline: boolean;
  /** True only when every request coalesced into this run was a periodic `heartbeat:30s` tick. */
  heartbeatOnly: boolean;
}

export interface CoalescedSyncSchedulerOptions {
  debounceMs: number;
  run: (reason: string, runnerIds?: string[] | null, meta?: CoalescedSyncRunMeta) => Promise<void>;
  onCoalesced?: (reason: string) => void;
  onQueueChange?: (queuedReason: string | null) => void;
}

interface PendingSyncEntry {
  reason: string;
  runnerIds: string[] | null;
}

/**
 * Single-flight + debounced trailing coalescer for silent background thread syncs.
 *
 * Guarantees at most 1 in-flight `syncAll()` at a time; bursts of `presence` or
 * `local-db:sessions:*` events collapse into a single trailing follow-up pass.
 * Targeted runner retries (`runnerIds`) coalesce monotonically: targeted + targeted
 * merges into their union, while any global request widens the pending pass to global.
 */
export class CoalescedSyncScheduler {
  private inFlight = false;
  private inFlightTargeted = false;
  private externalInFlightCount = 0;
  private externalGeneration = 0;
  private pendingEntries: PendingSyncEntry[] = [];
  private timer: ReturnType<typeof setTimeout> | null = null;
  private disposed = false;

  constructor(private readonly opts: CoalescedSyncSchedulerOptions) {}

  isBusy(): boolean {
    return this.inFlight || this.externalInFlightCount > 0;
  }

  /** True when a full (non-targeted) sync is already running. */
  isFullSyncBusy(): boolean {
    return this.externalInFlightCount > 0 || (this.inFlight && !this.inFlightTargeted);
  }

  private requestGuards(
    reason: string,
    _runnerIds?: readonly string[] | null,
  ): CoalescedSyncRunMeta {
    const isSuspendWake = reason === 'suspend-wake';
    return {
      visibleOnly: isBackgroundPushSyncReason(reason) || isSuspendWake,
      requirePrimaryOnline: isSuspendWake,
      heartbeatOnly: reason === 'heartbeat:30s',
    };
  }

  private appendPendingEntry(reason: string, runnerIds?: readonly string[] | null): void {
    const normalized = runnerIds && runnerIds.length > 0 ? [...new Set(runnerIds)] : null;
    const key = `${reason}\0${normalized ? normalized.join(',') : '*'}`;
    const existingIdx = this.pendingEntries.findIndex(
      (entry) => `${entry.reason}\0${entry.runnerIds ? entry.runnerIds.join(',') : '*'}` === key,
    );
    if (existingIdx >= 0) {
      this.pendingEntries.splice(existingIdx, 1);
    }
    this.pendingEntries.push({ reason, runnerIds: normalized });
  }

  private derivePendingDispatch(): {
    reason: string;
    runnerIds: string[] | null;
    meta: CoalescedSyncRunMeta;
  } {
    const reason = this.pendingEntries[this.pendingEntries.length - 1]!.reason;
    let runnerIds: string[] | null = [];
    let visibleOnly = true;
    let requirePrimaryOnline = true;
    let heartbeatOnly = true;
    for (const entry of this.pendingEntries) {
      const guards = this.requestGuards(entry.reason, entry.runnerIds);
      visibleOnly = visibleOnly && guards.visibleOnly;
      requirePrimaryOnline = requirePrimaryOnline && guards.requirePrimaryOnline;
      heartbeatOnly = heartbeatOnly && guards.heartbeatOnly;
      if (runnerIds !== null) {
        if (entry.runnerIds === null) {
          runnerIds = null;
        } else {
          for (const id of entry.runnerIds) {
            if (!runnerIds.includes(id)) runnerIds.push(id);
          }
        }
      }
    }
    return {
      reason,
      runnerIds,
      meta: { visibleOnly, requirePrimaryOnline, heartbeatOnly },
    };
  }

  private armDebounceTimer(): void {
    if (this.timer || this.disposed) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      if (this.disposed || this.isBusy() || this.pendingEntries.length === 0) return;
      const { reason, runnerIds, meta } = this.derivePendingDispatch();
      this.pendingEntries = [];
      this.opts.onQueueChange?.(null);
      void this.execute(reason, runnerIds, meta);
    }, this.opts.debounceMs);
  }

  private flushPendingIfIdle(): void {
    if (this.disposed || this.isBusy() || this.pendingEntries.length === 0 || this.timer !== null) {
      return;
    }
    // Schedule trailing follow-up on next debounce window so rapid post-sync bursts also merge,
    // preserving individual queued entries and their dispatch guards intact.
    this.armDebounceTimer();
  }

  /**
   * Tracks a direct caller-driven sync (e.g. Show Older or manual force refresh) as in-flight so
   * scheduled background refreshes queue behind it instead of running concurrently and superseding
   * its result, while immediate foreground actions (e.g. switching Active <-> Archived) can still
   * supersede the obsolete external read right away.
   */
  async trackExternal<T>(work: () => Promise<T>): Promise<T> {
    const gen = this.externalGeneration;
    this.externalInFlightCount += 1;
    try {
      return await work();
    } finally {
      if (this.externalGeneration === gen) {
        this.externalInFlightCount = Math.max(0, this.externalInFlightCount - 1);
      }
      this.flushPendingIfIdle();
    }
  }

  request(reason: string, immediate = false, runnerIds?: readonly string[] | null): void {
    if (this.disposed) return;

    const supersedesExternalMode = immediate && reason.startsWith('status-mode:');
    if (supersedesExternalMode && this.externalInFlightCount > 0) {
      // A mode switch (`Active <-> Archived`) obsoletes any in-flight external read (e.g. Active
      // Show Older), so retire its generation immediately and stop it from blocking new-mode syncs.
      this.externalGeneration += 1;
      this.externalInFlightCount = 0;
    }

    const deferBehindBusy = this.inFlight || (this.externalInFlightCount > 0 && !supersedesExternalMode);
    if (deferBehindBusy) {
      if (this.pendingEntries.length > 0) {
        this.opts.onCoalesced?.(reason);
      }
      this.appendPendingEntry(reason, runnerIds);
      this.opts.onQueueChange?.(this.pendingEntries[this.pendingEntries.length - 1]!.reason);
      return;
    }

    if (immediate) {
      if (this.timer) {
        clearTimeout(this.timer);
        this.timer = null;
      }
      const hadPending = this.pendingEntries.length > 0;
      if (hadPending) {
        this.opts.onCoalesced?.(this.pendingEntries[this.pendingEntries.length - 1]!.reason);
      }
      this.appendPendingEntry(reason, runnerIds);
      const { runnerIds: effectiveRunnerIds, meta } = this.derivePendingDispatch();
      this.pendingEntries = [];
      if (hadPending) {
        this.opts.onQueueChange?.(null);
      }
      void this.execute(reason, effectiveRunnerIds, meta);
      return;
    }

    if (this.timer) {
      this.opts.onCoalesced?.(reason);
      this.appendPendingEntry(reason, runnerIds);
      this.opts.onQueueChange?.(this.pendingEntries[this.pendingEntries.length - 1]!.reason);
      return;
    }

    this.appendPendingEntry(reason, runnerIds);
    this.opts.onQueueChange?.(this.pendingEntries[this.pendingEntries.length - 1]!.reason);
    this.armDebounceTimer();
  }

  private async execute(
    reason: string,
    runnerIds: string[] | null,
    meta: CoalescedSyncRunMeta,
  ): Promise<void> {
    if (this.disposed) return;
    this.inFlight = true;
    this.inFlightTargeted = Boolean(runnerIds && runnerIds.length > 0);
    try {
      await this.opts.run(reason, runnerIds, meta);
    } finally {
      this.inFlight = false;
      this.inFlightTargeted = false;
      this.flushPendingIfIdle();
    }
  }

  /**
   * Cancels a queued targeted-runner retry (leaving any queued global sync intact) when a
   * broader direct sync (such as Show Older or manual force refresh) starts outside the scheduler.
   */
  absorbPendingTargeted(): boolean {
    if (
      this.disposed ||
      this.pendingEntries.length === 0 ||
      this.pendingEntries.some((entry) => entry.runnerIds === null)
    ) {
      return false;
    }
    const absorbed = this.pendingEntries[this.pendingEntries.length - 1]!.reason;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    this.pendingEntries = [];
    this.opts.onCoalesced?.(absorbed);
    this.opts.onQueueChange?.(null);
    return true;
  }

  /**
   * Removes any pending `event:link-closed` reconnect target for `deviceId` when a permanent
   * `link-close` arrives before dispatch, recomputing reason, runner scope, and dispatch guards
   * from the surviving pending entries.
   */
  cancelPendingLinkClosedForRunner(deviceId: string): boolean {
    if (this.disposed || this.pendingEntries.length === 0) {
      return false;
    }
    const prevReason = this.pendingEntries[this.pendingEntries.length - 1]!.reason;
    let removed = false;
    const nextEntries: PendingSyncEntry[] = [];
    for (const entry of this.pendingEntries) {
      if (entry.reason === 'event:link-closed' && entry.runnerIds !== null) {
        const filtered = entry.runnerIds.filter((id) => id !== deviceId);
        if (filtered.length !== entry.runnerIds.length) {
          removed = true;
          if (filtered.length > 0) {
            nextEntries.push({ reason: entry.reason, runnerIds: filtered });
          }
          continue;
        }
      }
      nextEntries.push(entry);
    }
    if (!removed) return false;
    this.pendingEntries = nextEntries;
    if (this.pendingEntries.length === 0) {
      if (this.timer) {
        clearTimeout(this.timer);
        this.timer = null;
      }
      this.opts.onQueueChange?.(null);
    } else {
      const nextReason = this.pendingEntries[this.pendingEntries.length - 1]!.reason;
      if (nextReason !== prevReason) {
        this.opts.onQueueChange?.(nextReason);
      }
    }
    return true;
  }

  dispose(): void {
    this.disposed = true;
    this.pendingEntries = [];
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }
}
