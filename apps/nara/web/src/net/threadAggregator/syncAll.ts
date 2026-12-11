import type { RunnerDevice, RunnerSyncError } from '../../types';
import { getDeviceListSnapshotMeta } from '../browserController';
import { computeThreadCounts, readSuspendWakeEpoch } from './normalize';
import {
  buildSupersededSyncResult,
  collectUnhealthyRunners,
  getCachedBuddies,
  getCachedSnapshot,
} from './state';
import {
  applyDirectoryToCache,
  applyPendingGlobalForce,
  buildSuspendInterruptedDirectoryResult,
  readLatestCachedDirectory,
  recordDirectorySnapshot,
  tryReadCachedDirectory,
} from './syncDirectory';
import { syncSingleRunner } from './syncRunner';
import type {
  RunnerSyncBatchContext,
  SyncAllDetailedResult,
  SyncAllOptions,
  ThreadAggregatorContext,
} from './types';

async function syncAllDetailedInternal(
  ctx: ThreadAggregatorContext,
  opts: SyncAllOptions,
  startGen: number,
  startScopeGen: number,
): Promise<SyncAllDetailedResult> {
  const status = opts.status === 'archived' ? 'archived' : 'active';
  const limitPerRunner = Math.min(Math.max(1, opts.limitPerRunner ?? 80), 200);
  const targetExecutorId = opts.executorId ?? null;
  const onlyRunnerSet =
    opts.onlyRunnerIds && opts.onlyRunnerIds.length > 0 ? new Set(opts.onlyRunnerIds) : null;
  const force = opts.force === true;
  const requestStartSeq = ++ctx.nextRunnerSyncSeq;
  const suspendEpochBeforeList = readSuspendWakeEpoch(ctx.controller);

  let runners: RunnerDevice[];
  let directoryConfirmed: boolean;
  let directoryComplete: boolean;
  let listPresenceEpoch: number;

  const cachedDirectory = readLatestCachedDirectory(ctx);
  const reusedDirectory = tryReadCachedDirectory(ctx, cachedDirectory, onlyRunnerSet);
  let directoryIsCurrent = true;
  if (reusedDirectory) {
    runners = reusedDirectory.runners;
    directoryConfirmed = reusedDirectory.directoryConfirmed;
    directoryComplete = reusedDirectory.directoryComplete;
    listPresenceEpoch = reusedDirectory.listPresenceEpoch;
  } else {
    const directorySeq = ++ctx.directorySnapshotSeq;
    try {
      runners = await ctx.controller.listDevices();
    } catch (error) {
      if (ctx.generation !== startGen) {
        return buildSupersededSyncResult(
          ctx,
          status,
          targetExecutorId,
          ctx.scopeGeneration === startScopeGen,
        );
      }
      throw error;
    }
    if (ctx.generation !== startGen) {
      return buildSupersededSyncResult(
        ctx,
        status,
        targetExecutorId,
        ctx.scopeGeneration === startScopeGen,
      );
    }
    const listMeta = getDeviceListSnapshotMeta(runners);
    directoryConfirmed = listMeta?.directoryConfirmed ?? true;
    directoryComplete = listMeta?.allDirectoriesConfirmed ?? directoryConfirmed;
    listPresenceEpoch = listMeta?.presenceEpoch ?? 0;
    const suspendEpochAfterList = readSuspendWakeEpoch(ctx.controller);
    if (suspendEpochAfterList !== suspendEpochBeforeList) {
      return buildSuspendInterruptedDirectoryResult(ctx, {
        cachedDirectory,
        directorySeq,
        listMetaSeq: listMeta?.seq,
        suspendEpochAfterList,
        status,
        targetExecutorId,
        onlyRunnerSet,
        force,
        requestStartSeq,
      });
    }
    const latestControllerDirectory = ctx.controller.getLatestDirectorySnapshot?.() ?? null;
    const supersededByControllerRead =
      latestControllerDirectory !== null &&
      latestControllerDirectory.directoryConfirmed &&
      latestControllerDirectory.seq !== undefined &&
      (listMeta?.seq !== undefined
        ? listMeta.seq < latestControllerDirectory.seq
        : cachedDirectory?.seq !== undefined &&
          latestControllerDirectory.seq > cachedDirectory.seq);
    if (supersededByControllerRead && latestControllerDirectory) {
      runners =
        ctx.controller.reconcileDevicesWithLivePresence?.(
          latestControllerDirectory.runners,
          latestControllerDirectory.presenceEpoch,
        ) ?? latestControllerDirectory.runners.map((r) => ({ ...r }));
      directoryConfirmed = latestControllerDirectory.directoryConfirmed;
      directoryComplete = latestControllerDirectory.directoryComplete;
      listPresenceEpoch = latestControllerDirectory.presenceEpoch;
    }
    const recorded = recordDirectorySnapshot(ctx, {
      startGen,
      directorySeq,
      runners,
      directoryConfirmed,
      directoryComplete,
      listPresenceEpoch,
      suspendEpochAfterList,
    });
    if (!recorded && !supersededByControllerRead && ctx.lastDirectorySnapshot) {
      runners =
        ctx.controller.reconcileDevicesWithLivePresence?.(
          ctx.lastDirectorySnapshot.runners,
          ctx.lastDirectorySnapshot.presenceEpoch,
        ) ?? ctx.lastDirectorySnapshot.runners.map((r) => ({ ...r }));
      directoryConfirmed = ctx.lastDirectorySnapshot.directoryConfirmed;
      directoryComplete = ctx.lastDirectorySnapshot.directoryComplete;
      listPresenceEpoch = ctx.lastDirectorySnapshot.presenceEpoch;
    }
    directoryIsCurrent = recorded || supersededByControllerRead || ctx.lastDirectorySnapshot !== null;
  }

  if (ctx.generation !== startGen) {
    return buildSupersededSyncResult(
      ctx,
      status,
      targetExecutorId,
      ctx.scopeGeneration === startScopeGen,
    );
  }

  if (!directoryIsCurrent) {
    return buildSupersededSyncResult(ctx, status, targetExecutorId, true);
  }
  const runnerById = applyDirectoryToCache(ctx, runners, directoryComplete);
  const eligibleRunners = runners.filter(
    (r) =>
      r.online && r.remoteControlEnabled && (!targetExecutorId || r.deviceId === targetExecutorId),
  );
  const activeRunners = onlyRunnerSet
    ? eligibleRunners.filter((r) => onlyRunnerSet.has(r.deviceId))
    : eligibleRunners;
  applyPendingGlobalForce(ctx, {
    status,
    activeRunners,
    onlyRunnerSet,
    targetExecutorId,
    directoryComplete,
  });

  const now = ctx.nowFn();
  const activeRunnerIds = new Set(activeRunners.map((r) => r.deviceId));
  const unhealthyRunners: RunnerSyncError[] =
    onlyRunnerSet || !directoryComplete
      ? collectUnhealthyRunners(ctx, {
          runnerById,
          targetExecutorId,
          now,
          excludeRunnerIds: activeRunnerIds,
        })
      : [];
  const batch: RunnerSyncBatchContext = {
    status,
    limitPerRunner,
    force,
    requestStartSeq,
    startGen,
    now,
    errors: [],
    unhealthyRunners,
    authoritativeRunnerIds: [],
    interruptedRunnerIds: [],
  };

  await Promise.all(activeRunners.map((runner) => syncSingleRunner(ctx, runner, batch)));

  if (ctx.generation !== startGen) {
    return buildSupersededSyncResult(
      ctx,
      status,
      targetExecutorId,
      ctx.scopeGeneration === startScopeGen,
    );
  }

  const threads = getCachedSnapshot(ctx, status, targetExecutorId);
  const buddies = getCachedBuddies(ctx, targetExecutorId);
  const hasAuthoritativeUpdate =
    batch.authoritativeRunnerIds.length > 0 ||
    (!onlyRunnerSet &&
      activeRunners.length === 0 &&
      runners.length > 0 &&
      batch.errors.length === 0 &&
      batch.unhealthyRunners.length === 0);
  const latestRunners =
    ctx.controller.reconcileDevicesWithLivePresence?.(runners, listPresenceEpoch) ?? runners;

  return {
    response: {
      threads,
      buddies,
      counts: computeThreadCounts(threads),
      runners: latestRunners,
      errors: batch.errors,
      unhealthyRunners: batch.unhealthyRunners,
      directoryConfirmed,
      directoryComplete,
      ...(batch.interruptedRunnerIds.length > 0
        ? { interruptedBySuspend: true, interruptedRunnerIds: batch.interruptedRunnerIds }
        : {}),
    },
    authoritativeRunnerIds: batch.authoritativeRunnerIds,
    hasAuthoritativeUpdate,
  };
}

export function syncAllDetailed(
  ctx: ThreadAggregatorContext,
  opts: SyncAllOptions = {},
): Promise<SyncAllDetailedResult> {
  const status = opts.status === 'archived' ? 'archived' : 'active';
  const targetExecutorId = opts.executorId ?? null;
  const startGen = ctx.generation;
  const startScopeGen = ctx.scopeGeneration;
  return new Promise<SyncAllDetailedResult>((resolve, reject) => {
    let settled = false;
    const onGenerationChanged = () => {
      if (settled || ctx.generation === startGen) return;
      settled = true;
      ctx.generationChangeWaiters.delete(onGenerationChanged);
      resolve(
        buildSupersededSyncResult(
          ctx,
          status,
          targetExecutorId,
          ctx.scopeGeneration === startScopeGen,
        ),
      );
    };
    ctx.generationChangeWaiters.add(onGenerationChanged);
    syncAllDetailedInternal(ctx, opts, startGen, startScopeGen).then(
      (result) => {
        if (settled) return;
        settled = true;
        ctx.generationChangeWaiters.delete(onGenerationChanged);
        resolve(result);
      },
      (error) => {
        if (settled) return;
        settled = true;
        ctx.generationChangeWaiters.delete(onGenerationChanged);
        reject(error);
      },
    );
  });
}
