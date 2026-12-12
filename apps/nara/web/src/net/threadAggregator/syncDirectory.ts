import type { RunnerDevice } from '../../types';
import { computeThreadCounts } from './normalize';
import {
  clearOfflineRunnerState,
  collectUnhealthyRunners,
  getCachedBuddies,
  getCachedSnapshot,
  syncCachedEntitiesOnlineState,
  syncDirectoryRunnerConnectability,
} from './state';
import type {
  DirectorySnapshotInput,
  SyncAllDetailedResult,
  ThreadAggregatorContext,
  ThreadStatus,
} from './types';

export function readLatestCachedDirectory(
  ctx: ThreadAggregatorContext,
): DirectorySnapshotInput | null {
  return ctx.controller.getLatestDirectorySnapshot
    ? ctx.controller.getLatestDirectorySnapshot()
    : ctx.lastDirectorySnapshot;
}

export function tryReadCachedDirectory(
  ctx: ThreadAggregatorContext,
  cachedDirectory: DirectorySnapshotInput | null,
  onlyRunnerSet: ReadonlySet<string> | null,
): {
  runners: RunnerDevice[];
  directoryConfirmed: boolean;
  directoryComplete: boolean;
  listPresenceEpoch: number;
} | null {
  const cachedCoversAllTargets =
    onlyRunnerSet !== null &&
    cachedDirectory !== null &&
    cachedDirectory.directoryConfirmed &&
    cachedDirectory.directoryComplete &&
    cachedDirectory.runners.length > 0 &&
    [...onlyRunnerSet].every((id) => cachedDirectory.runners.some((r) => r.deviceId === id));
  if (!onlyRunnerSet || !cachedCoversAllTargets || !cachedDirectory) {
    return null;
  }
  const runners =
    ctx.controller.reconcileDevicesWithLivePresence?.(
      cachedDirectory.runners,
      cachedDirectory.presenceEpoch,
    ) ?? cachedDirectory.runners.map((r) => ({ ...r }));
  return {
    runners,
    directoryConfirmed: cachedDirectory.directoryConfirmed,
    directoryComplete: cachedDirectory.directoryComplete,
    listPresenceEpoch: cachedDirectory.presenceEpoch,
  };
}

function buildPreservedSourceRunners(
  ctx: ThreadAggregatorContext,
  preservedDirectory: DirectorySnapshotInput,
  cachedDirectory: DirectorySnapshotInput | null,
  supersededBySeparateRead: boolean,
): RunnerDevice[] {
  const base = preservedDirectory.runners.map((r) => ({ ...r }));
  if (supersededBySeparateRead && ctx.controller.hasNewerOnlinePresence) {
    const seen = new Set(base.map((r) => r.deviceId));
    for (const candidate of [
      ...(cachedDirectory?.runners ?? []),
      ...(ctx.lastDirectorySnapshot?.runners ?? []),
    ]) {
      if (seen.has(candidate.deviceId)) continue;
      if (
        ctx.controller.hasNewerOnlinePresence(candidate.deviceId, preservedDirectory.presenceEpoch)
      ) {
        seen.add(candidate.deviceId);
        base.push({ ...candidate, online: true, remoteControlEnabled: true });
      }
    }
  }
  return base;
}

function armForcedRefreshAfterSuspend(
  ctx: ThreadAggregatorContext,
  status: ThreadStatus,
  forceSeq: number,
  scopedOnlyRunnerIds: readonly string[] | null,
  targetExecutorId: string | null,
): void {
  const forceRunnerIds = new Set<string>();
  let armedGlobalForce = false;
  if (scopedOnlyRunnerIds) {
    for (const id of scopedOnlyRunnerIds) {
      if ((ctx.lastForcedRunnerAttemptSeq.get(`${id}::${status}`) ?? 0) > forceSeq) {
        continue;
      }
      forceRunnerIds.add(id);
    }
  } else if (targetExecutorId) {
    if ((ctx.lastForcedRunnerAttemptSeq.get(`${targetExecutorId}::${status}`) ?? 0) <= forceSeq) {
      forceRunnerIds.add(targetExecutorId);
    }
  } else {
    const existingGlobal = ctx.pendingGlobalForceByStatus.get(status);
    if (!existingGlobal || existingGlobal.seq < forceSeq) {
      const appliedRunnerIds = new Set<string>();
      const statusSuffix = `::${status}`;
      for (const [key, attemptedSeq] of ctx.lastForcedRunnerAttemptSeq.entries()) {
        if (attemptedSeq > forceSeq && key.endsWith(statusSuffix)) {
          appliedRunnerIds.add(key.slice(0, -statusSuffix.length));
        }
      }
      ctx.pendingGlobalForceByStatus.set(status, {
        seq: forceSeq,
        appliedRunnerIds,
      });
      armedGlobalForce = true;
    }
  }
  for (const id of forceRunnerIds) {
    const syncKey = `${id}::${status}`;
    ctx.pendingForceRefreshKeys.set(
      syncKey,
      Math.max(ctx.pendingForceRefreshKeys.get(syncKey) ?? 0, forceSeq),
    );
    ctx.runnerMetaFreshUntil.delete(id);
    ctx.runnerMetaBackoff.delete(id);
  }
  if (forceRunnerIds.size > 0 || armedGlobalForce) {
    ctx.runnerCooldownOverrideEpoch += 1;
  }
}

export function buildSuspendInterruptedDirectoryResult(
  ctx: ThreadAggregatorContext,
  params: {
    cachedDirectory: DirectorySnapshotInput | null;
    directorySeq: number;
    listMetaSeq: number | undefined;
    suspendEpochAfterList: number;
    status: ThreadStatus;
    targetExecutorId: string | null;
    onlyRunnerSet: ReadonlySet<string> | null;
    force: boolean;
    requestStartSeq: number;
  },
): SyncAllDetailedResult {
  const latestCachedDirectory = readLatestCachedDirectory(ctx);
  const currentReadSeq = ctx.controller.getLatestDirectorySnapshot
    ? params.listMetaSeq
    : params.directorySeq;
  const supersededBySeparateRead =
    latestCachedDirectory !== null &&
    latestCachedDirectory.directoryConfirmed &&
    latestCachedDirectory.seq !== undefined &&
    latestCachedDirectory.seq !== currentReadSeq &&
    (params.cachedDirectory?.seq === undefined ||
      latestCachedDirectory.seq > params.cachedDirectory.seq);
  const preservedDirectory = supersededBySeparateRead
    ? latestCachedDirectory
    : params.cachedDirectory &&
        (params.cachedDirectory.runners.length > 0 || params.cachedDirectory.directoryConfirmed)
      ? params.cachedDirectory
      : null;
  const preservedSourceRunners = preservedDirectory
    ? buildPreservedSourceRunners(
        ctx,
        preservedDirectory,
        params.cachedDirectory,
        supersededBySeparateRead,
      )
    : null;
  const preservedRunners =
    preservedDirectory && preservedSourceRunners
      ? (ctx.controller.reconcileDevicesWithLivePresence?.(
          preservedSourceRunners,
          preservedDirectory.presenceEpoch,
        ) ?? preservedSourceRunners)
      : [];
  const preservedById = new Map(preservedRunners.map((r) => [r.deviceId, r]));
  const confirmedInCurrentSuspendEpoch =
    supersededBySeparateRead &&
    preservedDirectory !== null &&
    preservedDirectory.directoryConfirmed &&
    (preservedDirectory.suspendWakeEpoch === undefined ||
      preservedDirectory.suspendWakeEpoch === params.suspendEpochAfterList);
  if (preservedDirectory && preservedDirectory.directoryConfirmed) {
    const missingMeansOffline =
      confirmedInCurrentSuspendEpoch && preservedDirectory.directoryComplete;
    const isAbsentOffline = (id: string): boolean =>
      missingMeansOffline &&
      !ctx.controller.hasNewerOnlinePresence?.(id, preservedDirectory.presenceEpoch);
    syncDirectoryRunnerConnectability(ctx, preservedById, isAbsentOffline);
    clearOfflineRunnerState(ctx, preservedById, isAbsentOffline);
    syncCachedEntitiesOnlineState(ctx, preservedById, isAbsentOffline);
  }
  const now = ctx.nowFn();
  const scopedOnlyRunnerIds = params.onlyRunnerSet
    ? [...params.onlyRunnerSet].filter(
        (id) => !params.targetExecutorId || id === params.targetExecutorId,
      )
    : null;
  const retryScopeRunnerIds =
    scopedOnlyRunnerIds ?? (params.targetExecutorId ? [params.targetExecutorId] : null);
  if (params.force) {
    armForcedRefreshAfterSuspend(
      ctx,
      params.status,
      params.requestStartSeq,
      scopedOnlyRunnerIds,
      params.targetExecutorId,
    );
  }
  const unhealthyRunners = collectUnhealthyRunners(ctx, {
    runnerById: preservedById,
    targetExecutorId: params.targetExecutorId,
    now,
  });
  const threads = getCachedSnapshot(ctx, params.status, params.targetExecutorId);
  const buddies = getCachedBuddies(ctx, params.targetExecutorId);
  return {
    response: {
      threads,
      buddies,
      counts: computeThreadCounts(threads),
      runners: preservedRunners,
      errors: [],
      unhealthyRunners,
      directoryConfirmed:
        confirmedInCurrentSuspendEpoch && preservedDirectory
          ? preservedDirectory.directoryConfirmed
          : false,
      directoryComplete:
        confirmedInCurrentSuspendEpoch && preservedDirectory
          ? preservedDirectory.directoryComplete
          : false,
      ...(scopedOnlyRunnerIds === null || scopedOnlyRunnerIds.length > 0
        ? { interruptedBySuspend: true }
        : {}),
      ...(preservedDirectory === null ? { runnersUnresolved: true } : {}),
      ...(retryScopeRunnerIds && retryScopeRunnerIds.length > 0
        ? { interruptedRunnerIds: retryScopeRunnerIds }
        : {}),
    },
    authoritativeRunnerIds: [],
    hasAuthoritativeUpdate: false,
  };
}

export function recordDirectorySnapshot(
  ctx: ThreadAggregatorContext,
  params: {
    startGen: number;
    directorySeq: number;
    runners: readonly RunnerDevice[];
    directoryConfirmed: boolean;
    directoryComplete: boolean;
    listPresenceEpoch: number;
    suspendEpochAfterList: number;
  },
): boolean {
  if (
    ctx.generation !== params.startGen ||
    (ctx.lastDirectorySnapshot !== null && params.directorySeq < ctx.lastDirectorySnapshot.seq)
  ) {
    return false;
  }
  if (params.directoryConfirmed) {
    ctx.lastDirectorySnapshot = {
      seq: params.directorySeq,
      runners: params.runners.map((r) => ({ ...r })),
      directoryConfirmed: params.directoryConfirmed,
      directoryComplete: params.directoryComplete,
      presenceEpoch: params.listPresenceEpoch,
      suspendWakeEpoch: params.suspendEpochAfterList,
    };
  } else if (ctx.lastDirectorySnapshot) {
    ctx.lastDirectorySnapshot = {
      ...ctx.lastDirectorySnapshot,
      seq: params.directorySeq,
      directoryConfirmed: false,
      directoryComplete: false,
    };
  }
  return true;
}

export function applyDirectoryToCache(
  ctx: ThreadAggregatorContext,
  runners: readonly RunnerDevice[],
  directoryComplete: boolean,
): Map<string, RunnerDevice> {
  const runnerById = new Map(runners.map((r) => [r.deviceId, r]));
  const isAbsentOffline = (): boolean => directoryComplete;
  syncDirectoryRunnerConnectability(ctx, runnerById, isAbsentOffline);
  clearOfflineRunnerState(ctx, runnerById, isAbsentOffline);
  syncCachedEntitiesOnlineState(ctx, runnerById, isAbsentOffline);
  return runnerById;
}

export function applyPendingGlobalForce(
  ctx: ThreadAggregatorContext,
  params: {
    status: ThreadStatus;
    activeRunners: readonly RunnerDevice[];
    onlyRunnerSet: ReadonlySet<string> | null;
    targetExecutorId: string | null;
    directoryComplete: boolean;
  },
): void {
  const pendingGlobalForce = ctx.pendingGlobalForceByStatus.get(params.status);
  if (!pendingGlobalForce) return;
  for (const runner of params.activeRunners) {
    const syncKey = `${runner.deviceId}::${params.status}`;
    if (
      pendingGlobalForce.appliedRunnerIds.has(runner.deviceId) ||
      (ctx.lastForcedRunnerAttemptSeq.get(syncKey) ?? 0) > pendingGlobalForce.seq
    ) {
      pendingGlobalForce.appliedRunnerIds.add(runner.deviceId);
      continue;
    }
    pendingGlobalForce.appliedRunnerIds.add(runner.deviceId);
    ctx.pendingForceRefreshKeys.set(
      syncKey,
      Math.max(ctx.pendingForceRefreshKeys.get(syncKey) ?? 0, pendingGlobalForce.seq),
    );
    ctx.runnerMetaFreshUntil.delete(runner.deviceId);
    ctx.runnerMetaBackoff.delete(runner.deviceId);
  }
  if (!params.onlyRunnerSet && !params.targetExecutorId && params.directoryComplete) {
    ctx.pendingGlobalForceByStatus.delete(params.status);
  }
}
