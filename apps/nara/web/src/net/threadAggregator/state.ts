import type { BuddyProfile, RunnerDevice, RunnerSyncError, UnifiedThread } from '../../types';
import { mergeBuddiesAcrossRunners } from '../buddies';
import { computeThreadCounts, sortUnifiedThreads } from './normalize';
import type {
  BrowserThreadAggregatorOptions,
  SyncAllDetailedResult,
  ThreadAggregatorContext,
  ThreadControllerPort,
  ThreadStatus,
} from './types';

export function createThreadAggregatorContext(
  controller: ThreadControllerPort,
  nowFn: () => number,
  options?: BrowserThreadAggregatorOptions,
): ThreadAggregatorContext {
  return {
    controller,
    nowFn,
    options,
    cache: new Map(),
    buddyCache: new Map(),
    liveInteractions: new Map(),
    lastKnownInteractionIds: new Map(),
    recentDismissedInteractions: new Set(),
    pendingCountKind: new Map(),
    failedWorktreeThreads: new Set(),
    runnerBackoff: new Map(),
    runnerMetaBackoff: new Map(),
    runnerMetaFreshUntil: new Map(),
    runnerMetaVersion: new Map(),
    lastConnectable: new Map(),
    runnerAliasesCache: new Map(),
    runnerRecentWorkdirsCache: new Map(),
    liveSyncedStatuses: new Set(),
    liveSyncedAliasRunners: new Set(),
    liveSyncedWorkdirRunners: new Set(),
    liveSyncedBuddyRunners: new Set(),
    liveTouchedThreads: new Set(),
    liveSessionPatches: new Map(),
    inFlightThreadActivity: new Map(),
    inFlightRunnerSyncCounts: new Map(),
    runnerAppliedSeqByLimit: new Map(),
    inFlightRunnerLimits: new Map(),
    runnerMaxSyncedLimit: new Map(),
    threadWriteSeq: new Map(),
    pendingForceRefreshKeys: new Map(),
    pendingGlobalForceByStatus: new Map(),
    lastForcedRunnerAttemptSeq: new Map(),
    generationChangeWaiters: new Set(),
    nextRunnerSyncSeq: 0,
    runnerCooldownOverrideEpoch: 0,
    directorySnapshotSeq: 0,
    lastDirectorySnapshot: null,
    patchPushSeq: 0,
    activityPushSeq: 0,
    generation: 0,
    scopeGeneration: 0,
  };
}

export function invalidateRunnerMeta(ctx: ThreadAggregatorContext, deviceId: string): void {
  ctx.runnerMetaVersion.set(deviceId, (ctx.runnerMetaVersion.get(deviceId) ?? 0) + 1);
  ctx.runnerMetaFreshUntil.delete(deviceId);
  ctx.runnerMetaBackoff.delete(deviceId);
}

export function notifyGenerationChanged(ctx: ThreadAggregatorContext): void {
  for (const notify of [...ctx.generationChangeWaiters]) {
    notify();
  }
}

function executorIdOfThreadKey(key: string): string | null {
  const sep = key.indexOf('::');
  return sep > 0 ? key.slice(0, sep) : null;
}

export function clearInFlightThreadActivityForRunner(
  ctx: ThreadAggregatorContext,
  deviceId: string,
): void {
  for (const [key, entry] of ctx.inFlightThreadActivity.entries()) {
    if (entry.deviceId === deviceId) {
      ctx.inFlightThreadActivity.delete(key);
    }
  }
}

export function clearThreadCachedInteractionMeta(ctx: ThreadAggregatorContext, key: string): void {
  ctx.pendingCountKind.delete(key);
  ctx.failedWorktreeThreads.delete(key);
  ctx.lastKnownInteractionIds.delete(key);
  const dismissPrefix = `${key}\0`;
  for (const entry of ctx.recentDismissedInteractions) {
    if (entry.startsWith(dismissPrefix)) {
      ctx.recentDismissedInteractions.delete(entry);
    }
  }
}

export function clearThreadInteractionTracking(ctx: ThreadAggregatorContext, key: string): void {
  ctx.liveInteractions.delete(key);
  clearThreadCachedInteractionMeta(ctx, key);
}

export function clearRunnerCachedInteractionMeta(
  ctx: ThreadAggregatorContext,
  deviceId: string,
): void {
  const keyPrefix = `${deviceId}::`;
  for (const key of ctx.pendingCountKind.keys()) {
    if (key.startsWith(keyPrefix)) {
      ctx.pendingCountKind.delete(key);
    }
  }
  for (const key of ctx.failedWorktreeThreads) {
    if (key.startsWith(keyPrefix)) {
      ctx.failedWorktreeThreads.delete(key);
    }
  }
  for (const key of ctx.lastKnownInteractionIds.keys()) {
    if (key.startsWith(keyPrefix)) {
      ctx.lastKnownInteractionIds.delete(key);
    }
  }
  for (const entry of ctx.recentDismissedInteractions) {
    if (entry.startsWith(keyPrefix)) {
      ctx.recentDismissedInteractions.delete(entry);
    }
  }
}

export function clearLiveInteractionsForRunner(
  ctx: ThreadAggregatorContext,
  deviceId: string,
): void {
  const keyPrefix = `${deviceId}::`;
  for (const key of ctx.liveInteractions.keys()) {
    if (key.startsWith(keyPrefix)) {
      ctx.liveInteractions.delete(key);
    }
  }
}

export function cancelInFlightSyncs(ctx: ThreadAggregatorContext): void {
  ctx.generation += 1;
  ctx.inFlightThreadActivity.clear();
  ctx.inFlightRunnerSyncCounts.clear();
  ctx.inFlightRunnerLimits.clear();
  notifyGenerationChanged(ctx);
}

export function clearThreadAggregatorContext(ctx: ThreadAggregatorContext): void {
  ctx.generation += 1;
  ctx.scopeGeneration += 1;
  ctx.cache.clear();
  ctx.buddyCache.clear();
  ctx.liveInteractions.clear();
  ctx.lastKnownInteractionIds.clear();
  ctx.recentDismissedInteractions.clear();
  ctx.pendingCountKind.clear();
  ctx.failedWorktreeThreads.clear();
  ctx.runnerBackoff.clear();
  ctx.runnerMetaBackoff.clear();
  ctx.runnerMetaFreshUntil.clear();
  ctx.runnerMetaVersion.clear();
  ctx.lastConnectable.clear();
  ctx.runnerAliasesCache.clear();
  ctx.runnerRecentWorkdirsCache.clear();
  ctx.liveSyncedStatuses.clear();
  ctx.liveSyncedAliasRunners.clear();
  ctx.liveSyncedWorkdirRunners.clear();
  ctx.liveSyncedBuddyRunners.clear();
  ctx.liveTouchedThreads.clear();
  ctx.liveSessionPatches.clear();
  ctx.inFlightThreadActivity.clear();
  ctx.inFlightRunnerSyncCounts.clear();
  ctx.nextRunnerSyncSeq = 0;
  ctx.runnerCooldownOverrideEpoch = 0;
  ctx.runnerAppliedSeqByLimit.clear();
  ctx.inFlightRunnerLimits.clear();
  ctx.runnerMaxSyncedLimit.clear();
  ctx.threadWriteSeq.clear();
  ctx.pendingForceRefreshKeys.clear();
  ctx.pendingGlobalForceByStatus.clear();
  ctx.lastForcedRunnerAttemptSeq.clear();
  ctx.directorySnapshotSeq = 0;
  ctx.lastDirectorySnapshot = null;
  ctx.patchPushSeq = 0;
  ctx.activityPushSeq = 0;
  notifyGenerationChanged(ctx);
}

export function getCachedBuddies(
  ctx: ThreadAggregatorContext,
  executorId?: string | null,
): BuddyProfile[] {
  return mergeBuddiesAcrossRunners(
    [...ctx.buddyCache.values()].filter((b) => !executorId || b.executorId === executorId),
  );
}

export function getCachedSnapshot(
  ctx: ThreadAggregatorContext,
  status: ThreadStatus = 'active',
  executorId?: string | null,
): UnifiedThread[] {
  return sortUnifiedThreads(
    [...ctx.cache.values()].filter(
      (t) =>
        (t.status === status || t.isBuddyThread) && (!executorId || t.executorId === executorId),
    ),
  );
}

export function buildSupersededSyncResult(
  ctx: ThreadAggregatorContext,
  status: ThreadStatus,
  targetExecutorId: string | null,
  preserveSameScopeCache: boolean,
): SyncAllDetailedResult {
  const threads = preserveSameScopeCache ? getCachedSnapshot(ctx, status, targetExecutorId) : [];
  const buddies = preserveSameScopeCache ? getCachedBuddies(ctx, targetExecutorId) : [];
  const runners = preserveSameScopeCache
    ? (ctx.lastDirectorySnapshot?.runners
        .filter((r) => !targetExecutorId || r.deviceId === targetExecutorId)
        .map((r) => ({ ...r })) ?? [])
    : [];
  return {
    response: {
      threads,
      buddies,
      counts: computeThreadCounts(threads),
      runners,
      errors: [],
      unhealthyRunners: [],
      directoryConfirmed: false,
      directoryComplete: false,
      runnersUnresolved: true,
      cancelled: true,
      ...(!preserveSameScopeCache ? { cancelledByScopeReset: true } : {}),
    },
    authoritativeRunnerIds: [],
    hasAuthoritativeUpdate: false,
  };
}

export function clearOfflineRunnerState(
  ctx: ThreadAggregatorContext,
  runnerById: ReadonlyMap<string, RunnerDevice>,
  isAbsentOffline: (deviceId: string) => boolean,
): void {
  const isOfflineOrRemoved = (id: string): boolean => {
    const runner = runnerById.get(id);
    return (!runner && isAbsentOffline(id)) || Boolean(runner && (!runner.online || !runner.remoteControlEnabled));
  };
  for (const id of [...ctx.runnerBackoff.keys()]) {
    if (isOfflineOrRemoved(id)) {
      ctx.runnerBackoff.delete(id);
    }
  }
  for (const id of [...ctx.runnerMetaBackoff.keys()]) {
    if (isOfflineOrRemoved(id)) {
      ctx.runnerMetaBackoff.delete(id);
    }
  }
  for (const id of [...ctx.runnerMetaFreshUntil.keys()]) {
    if (isOfflineOrRemoved(id)) {
      ctx.runnerMetaFreshUntil.delete(id);
    }
  }
  for (const key of [...ctx.pendingForceRefreshKeys.keys()]) {
    const sep = key.lastIndexOf('::');
    const id = sep > 0 ? key.slice(0, sep) : key;
    if (isOfflineOrRemoved(id)) {
      ctx.pendingForceRefreshKeys.delete(key);
    }
  }
  for (const key of [...ctx.liveInteractions.keys()]) {
    const id = executorIdOfThreadKey(key);
    if (id && isOfflineOrRemoved(id)) {
      ctx.liveInteractions.delete(key);
    }
  }
  for (const [key, entry] of [...ctx.inFlightThreadActivity.entries()]) {
    if (isOfflineOrRemoved(entry.deviceId)) {
      ctx.inFlightThreadActivity.delete(key);
    }
  }
}

export function syncCachedEntitiesOnlineState(
  ctx: ThreadAggregatorContext,
  runnerById: ReadonlyMap<string, RunnerDevice>,
  isAbsentOffline: (deviceId: string) => boolean,
): void {
  for (const thread of ctx.cache.values()) {
    const runner = runnerById.get(thread.executorId);
    if (runner) {
      thread.executorName = runner.name;
      thread.executorOnline = runner.online && runner.remoteControlEnabled;
      if (!thread.executorOnline) thread.running = false;
    } else if (isAbsentOffline(thread.executorId)) {
      thread.executorOnline = false;
      thread.running = false;
    }
  }
  for (const buddy of ctx.buddyCache.values()) {
    const runner = runnerById.get(buddy.executorId);
    if (runner) {
      buddy.executorName = runner.name;
      buddy.executorOnline = runner.online && runner.remoteControlEnabled;
      if (!buddy.executorOnline) buddy.running = false;
    } else if (isAbsentOffline(buddy.executorId)) {
      buddy.executorOnline = false;
      buddy.running = false;
    }
  }
}

export function collectUnhealthyRunners(
  ctx: ThreadAggregatorContext,
  params: {
    runnerById: ReadonlyMap<string, RunnerDevice>;
    targetExecutorId: string | null;
    now: number;
    excludeRunnerIds?: ReadonlySet<string>;
  },
): RunnerSyncError[] {
  const unhealthyRunners: RunnerSyncError[] = [];
  for (const [id, existingBackoff] of ctx.runnerBackoff.entries()) {
    if (params.excludeRunnerIds?.has(id)) continue;
    if (params.targetExecutorId && id !== params.targetExecutorId) continue;
    const runner = params.runnerById.get(id);
    unhealthyRunners.push({
      executorId: id,
      executorName: runner?.name ?? existingBackoff.executorName,
      error: existingBackoff.lastError,
      ...(existingBackoff.lastErrorCode ? { errorCode: existingBackoff.lastErrorCode } : {}),
      ...(params.now < existingBackoff.nextRetryAt ? { retryAt: existingBackoff.nextRetryAt } : {}),
    });
  }
  return unhealthyRunners;
}
