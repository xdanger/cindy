import type { RunnerDevice, RunnerSyncError } from '../../types';
import { extractErrorCode } from '../channelErrors';
import { hasPendingPatchForRunner } from './livePatches';
import {
  computeBackoffDelayMs,
  extractSessionId,
  isLocalControllerNotReadyError,
  isSuspendInterruptibleSyncError,
  readSuspendWakeEpoch,
  unwrapArray,
} from './normalize';
import {
  buildBotSessionIndex,
  collectCachedBotSessions,
  mergeUniqueBuddyRows,
  reconcileRunnerBuddies,
} from './runnerBuddies';
import {
  fetchBuddySessionBatches,
  fetchRunnerAliases,
  fetchRunnerBots,
  fetchRunnerRecentWorkdirs,
  updateRunnerMetaFreshness,
} from './runnerMetaFetch';
import { indexActiveSessions, reconcileRunnerThreads } from './runnerProjection';
import { clearInFlightThreadActivityForRunner } from './state';
import type { RunnerSyncBatchContext, ThreadAggregatorContext } from './types';

function registerRunnerInFlightLimit(
  ctx: ThreadAggregatorContext,
  syncKey: string,
  effectiveLimit: number,
  startGen: number,
  myRunnerSyncSeq: number,
): { isSuperseded: () => boolean; hasWiderConcurrentRead: () => boolean } {
  let activeLimits = ctx.inFlightRunnerLimits.get(syncKey);
  if (!activeLimits) {
    activeLimits = new Map();
    ctx.inFlightRunnerLimits.set(syncKey, activeLimits);
  }
  const hadWiderInFlightAtStart = [...activeLimits.values()].some(
    (otherLimit) => otherLimit > effectiveLimit,
  );
  activeLimits.set(myRunnerSyncSeq, effectiveLimit);
  const isSuperseded = (): boolean => {
    if (ctx.generation !== startGen) return true;
    const appliedLimits = ctx.runnerAppliedSeqByLimit.get(syncKey);
    if (appliedLimits) {
      for (const [otherLimit, otherAppliedSeq] of appliedLimits.entries()) {
        if (otherLimit >= effectiveLimit && otherAppliedSeq > myRunnerSyncSeq) {
          return true;
        }
      }
    }
    return false;
  };
  const hasWiderConcurrentRead = (): boolean => {
    if (hadWiderInFlightAtStart) return true;
    const inFlight = ctx.inFlightRunnerLimits.get(syncKey);
    if (inFlight) {
      for (const [otherSeq, otherLimit] of inFlight.entries()) {
        if (otherSeq !== myRunnerSyncSeq && otherLimit > effectiveLimit) {
          return true;
        }
      }
    }
    return false;
  };
  return { isSuperseded, hasWiderConcurrentRead };
}

function handleRunnerSyncError(
  ctx: ThreadAggregatorContext,
  params: {
    runner: RunnerDevice;
    syncKey: string;
    effectiveForce: boolean;
    myRunnerSyncSeq: number;
    suspendEpochBeforeOp: number;
    hiddenSuspendSeqBeforeOp: number;
    controlDisabledEpochBeforeSync: number;
    error: unknown;
    batch: RunnerSyncBatchContext;
  },
): void {
  const { runner, syncKey, effectiveForce, myRunnerSyncSeq, error, batch } = params;
  const message = error instanceof Error ? error.message : String(error);
  const errorCode = extractErrorCode(error);
  if (isSuspendInterruptibleSyncError(errorCode, message)) {
    const suspendEpochAfter = readSuspendWakeEpoch(ctx.controller);
    const hiddenSuspendSeqAfter = ctx.controller.getHiddenSuspendSeq?.() ?? 0;
    if (
      suspendEpochAfter !== params.suspendEpochBeforeOp ||
      (hiddenSuspendSeqAfter !== params.hiddenSuspendSeqBeforeOp &&
        ctx.controller.getStatusSnapshot?.().status === 'online')
    ) {
      if (effectiveForce) {
        ctx.pendingForceRefreshKeys.set(
          syncKey,
          Math.max(ctx.pendingForceRefreshKeys.get(syncKey) ?? 0, myRunnerSyncSeq),
        );
        const priorBackoff = ctx.runnerBackoff.get(runner.deviceId);
        if (priorBackoff) {
          priorBackoff.nextRetryAt = 0;
        }
        ctx.runnerMetaFreshUntil.delete(runner.deviceId);
        ctx.runnerMetaBackoff.delete(runner.deviceId);
        ctx.runnerCooldownOverrideEpoch += 1;
      }
      batch.interruptedRunnerIds.push(runner.deviceId);
      return;
    }
  }
  if (effectiveForce && (ctx.pendingForceRefreshKeys.get(syncKey) ?? 0) <= myRunnerSyncSeq) {
    ctx.pendingForceRefreshKeys.delete(syncKey);
  }
  const isLocalPrimaryNotOnline =
    errorCode === 'CONTROLLER_NOT_STARTED' ||
    ctx.controller.getStatusSnapshot?.().status !== 'online';
  if (
    (isLocalControllerNotReadyError(error) && isLocalPrimaryNotOnline) ||
    (ctx.runnerControlDisabledEpoch.get(runner.deviceId) ?? 0) !==
      params.controlDisabledEpochBeforeSync
  ) {
    batch.errors.push({
      executorId: runner.deviceId,
      executorName: runner.name,
      error: message,
      ...(errorCode ? { errorCode } : {}),
    });
    return;
  }
  const failedAt = ctx.nowFn();
  const prevFailures = ctx.runnerBackoff.get(runner.deviceId)?.failures ?? 0;
  const failures = prevFailures + 1;
  const retryAt = failedAt + computeBackoffDelayMs(failures);
  ctx.runnerBackoff.set(runner.deviceId, {
    executorName: runner.name,
    failures,
    nextRetryAt: retryAt,
    lastFailedAt: failedAt,
    lastError: message,
    ...(errorCode ? { lastErrorCode: errorCode } : {}),
  });
  const entry: RunnerSyncError = {
    executorId: runner.deviceId,
    executorName: runner.name,
    error: message,
    ...(errorCode ? { errorCode } : {}),
    retryAt,
  };
  batch.errors.push(entry);
  batch.unhealthyRunners.push(entry);
}

function releaseRunnerInFlightTracking(
  ctx: ThreadAggregatorContext,
  params: {
    deviceId: string;
    syncKey: string;
    startGen: number;
    myRunnerSyncSeq: number;
    syncRegistered: boolean;
  },
): void {
  if (ctx.generation !== params.startGen) return;
  const active = ctx.inFlightRunnerLimits.get(params.syncKey);
  if (active) {
    active.delete(params.myRunnerSyncSeq);
    if (active.size === 0) {
      ctx.inFlightRunnerLimits.delete(params.syncKey);
      const hasAnyRunnerReadInFlight =
        ctx.inFlightRunnerLimits.has(`${params.deviceId}::active`) ||
        ctx.inFlightRunnerLimits.has(`${params.deviceId}::archived`);
      if (!hasAnyRunnerReadInFlight) {
        const keyPrefix = `${params.deviceId}::`;
        for (const seqKey of ctx.threadWriteSeq.keys()) {
          if (seqKey.startsWith(keyPrefix) && !ctx.cache.has(seqKey)) {
            ctx.threadWriteSeq.delete(seqKey);
          }
        }
      }
    }
  }
  if (params.syncRegistered) {
    const nextCount = (ctx.inFlightRunnerSyncCounts.get(params.deviceId) ?? 1) - 1;
    if (nextCount <= 0) {
      ctx.inFlightRunnerSyncCounts.delete(params.deviceId);
      clearInFlightThreadActivityForRunner(ctx, params.deviceId);
    } else {
      ctx.inFlightRunnerSyncCounts.set(params.deviceId, nextCount);
    }
  }
}

export async function syncSingleRunner(
  ctx: ThreadAggregatorContext,
  runner: RunnerDevice,
  batch: RunnerSyncBatchContext,
): Promise<void> {
  const { status, limitPerRunner, force, requestStartSeq, startGen, now } = batch;
  const syncKey = `${runner.deviceId}::${status}`;
  const effectiveForce = force || ctx.pendingForceRefreshKeys.has(syncKey);
  const existingBackoff = ctx.runnerBackoff.get(runner.deviceId);
  if (!effectiveForce && existingBackoff && now < existingBackoff.nextRetryAt) {
    batch.unhealthyRunners.push({
      executorId: runner.deviceId,
      executorName: runner.name,
      error: existingBackoff.lastError,
      ...(existingBackoff.lastErrorCode ? { errorCode: existingBackoff.lastErrorCode } : {}),
      retryAt: existingBackoff.nextRetryAt,
    });
    return;
  }
  if (effectiveForce) {
    ctx.lastForcedRunnerAttemptSeq.set(
      syncKey,
      Math.max(ctx.lastForcedRunnerAttemptSeq.get(syncKey) ?? 0, requestStartSeq),
    );
  }
  let syncRegistered = false;
  let hadPriorInFlightSync = false;
  let patchSeqBeforeFetch = 0;
  const myRunnerSyncSeq = ++ctx.nextRunnerSyncSeq;
  const effectiveLimit = Math.max(limitPerRunner, ctx.runnerMaxSyncedLimit.get(syncKey) ?? 0);
  const presenceEpochBeforeLink = ctx.runnerPresenceEpoch.get(runner.deviceId) ?? 0;
  const controlDisabledEpochBeforeSync = ctx.runnerControlDisabledEpoch.get(runner.deviceId) ?? 0;
  const { isSuperseded, hasWiderConcurrentRead } = registerRunnerInFlightLimit(
    ctx,
    syncKey,
    effectiveLimit,
    startGen,
    myRunnerSyncSeq,
  );
  let suspendEpochBeforeOp = readSuspendWakeEpoch(ctx.controller);
  let hiddenSuspendSeqBeforeOp = ctx.controller.getHiddenSuspendSeq?.() ?? 0;
  try {
    await ctx.controller.ensureLink(runner.deviceId);
    if (isSuperseded()) {
      return;
    }
    const presenceEpochBeforeFetch = ctx.runnerPresenceEpoch.get(runner.deviceId) ?? 0;
    const runnerBaselineEpochBeforeFetch = ctx.runnerBaselineEpoch.get(runner.deviceId) ?? 0;
    const globalBaselineEpochBeforeFetch = ctx.globalRunningBaselineEpoch;
    const disconnectedDuringLink =
      presenceEpochBeforeFetch !== presenceEpochBeforeLink &&
      ctx.lastConnectable.get(runner.deviceId) === false;
    suspendEpochBeforeOp = readSuspendWakeEpoch(ctx.controller);
    hiddenSuspendSeqBeforeOp = ctx.controller.getHiddenSuspendSeq?.() ?? 0;
    const priorInFlight = ctx.inFlightRunnerSyncCounts.get(runner.deviceId) ?? 0;
    hadPriorInFlightSync = priorInFlight > 0;
    patchSeqBeforeFetch = ctx.patchPushSeq;
    const activitySeqBeforeFetch = ctx.activityPushSeq;
    const needsFreshList = effectiveForce || hasPendingPatchForRunner(ctx, runner.deviceId, now);
    ctx.inFlightRunnerSyncCounts.set(runner.deviceId, priorInFlight + 1);
    syncRegistered = true;

    const metaVersionBeforeFetch = ctx.runnerMetaVersion.get(runner.deviceId) ?? 0;
    const existingMetaBackoff = ctx.runnerMetaBackoff.get(runner.deviceId);
    const metaInCooldown =
      !effectiveForce && Boolean(existingMetaBackoff && now < existingMetaBackoff.nextRetryAt);
    const metaStillFresh =
      !effectiveForce && (ctx.runnerMetaFreshUntil.get(runner.deviceId) ?? 0) > now;
    const skipMeta = metaInCooldown || metaStillFresh;
    const cachedBotIdBySession = collectCachedBotSessions(ctx, runner.deviceId);
    const prefetchCachedBuddyIds = metaStillFresh ? [...cachedBotIdBySession.keys()] : [];
    const listOptions = needsFreshList
      ? { includePinned: true, fresh: true }
      : { includePinned: true };
    let activeFetchOk = status === 'active';
    const [
      ,
      rawSessions,
      rawActive,
      aliasesResult,
      workdirsResult,
      botsResult,
      prefetchedBuddySessions,
    ] = await Promise.all([
      ctx.controller.subscribe(runner.deviceId, ['sessions']).catch(() => undefined),
      ctx.controller.invoke(runner.deviceId, 'local-db:sessions:list', [
        effectiveLimit,
        status,
        listOptions,
      ]),
      status === 'active'
        ? ctx.controller
            .invoke(runner.deviceId, 'maker:list-active', [{ summary: true, snapshotVersion: 2 }])
            .catch(() => {
              activeFetchOk = false;
              return [];
            })
        : Promise.resolve([]),
      fetchRunnerAliases(ctx, runner, skipMeta, effectiveForce, startGen),
      fetchRunnerRecentWorkdirs(ctx, runner.deviceId, skipMeta, startGen),
      fetchRunnerBots(ctx, runner.deviceId, skipMeta),
      prefetchCachedBuddyIds.length > 0
        ? fetchBuddySessionBatches(ctx, runner.deviceId, prefetchCachedBuddyIds)
        : Promise.resolve(null),
    ]);

    if (isSuperseded()) {
      return;
    }

    const activeBySession = indexActiveSessions(rawActive);
    const botsFetchOk = botsResult.ok;
    const botsRosterComplete = botsResult.ok && botsResult.complete;
    const remoteBots = botsResult.bots;
    const botIdBySession = buildBotSessionIndex(
      botsRosterComplete,
      remoteBots,
      cachedBotIdBySession,
    );
    const sessionRows = unwrapArray(rawSessions);
    const rawSessionCount = sessionRows.length;
    const existingSessionIds = new Set<string>();
    for (const row of sessionRows) {
      const sid = extractSessionId(row);
      if (sid) existingSessionIds.add(sid);
    }

    let fetchedBuddyRows = false;
    let buddySessionHydrationFailed = false;
    if (prefetchedBuddySessions) {
      fetchedBuddyRows = prefetchedBuddySessions.ok;
      if (!fetchedBuddyRows) {
        buddySessionHydrationFailed = true;
      }
      mergeUniqueBuddyRows(sessionRows, existingSessionIds, prefetchedBuddySessions.rows);
    } else {
      const missingBuddySessionIds = [...botIdBySession.keys()].filter(
        (sid) => !existingSessionIds.has(sid),
      );
      fetchedBuddyRows = botsFetchOk && missingBuddySessionIds.length === 0;
      if (missingBuddySessionIds.length > 0) {
        const hydrated = await fetchBuddySessionBatches(
          ctx,
          runner.deviceId,
          missingBuddySessionIds,
        );
        if (isSuperseded()) {
          return;
        }
        fetchedBuddyRows = botsFetchOk && hydrated.ok;
        if (!fetchedBuddyRows) {
          buddySessionHydrationFailed = true;
        }
        mergeUniqueBuddyRows(sessionRows, existingSessionIds, hydrated.rows);
      }
    }

    updateRunnerMetaFreshness(ctx, runner.deviceId, {
      skipMeta,
      metaVersionBeforeFetch,
      metaTransientError:
        aliasesResult.transientError || workdirsResult.transientError || botsResult.transientError,
      buddySessionHydrationFailed,
    });

    const reconcileNow = ctx.nowFn();
    const presenceInvalidated =
      disconnectedDuringLink ||
      (ctx.runnerPresenceEpoch.get(runner.deviceId) ?? 0) !== presenceEpochBeforeFetch;
    const baselineInvalidated =
      (ctx.runnerBaselineEpoch.get(runner.deviceId) ?? 0) !== runnerBaselineEpochBeforeFetch ||
      ctx.globalRunningBaselineEpoch !== globalBaselineEpochBeforeFetch;
    const executorOnline = !(presenceInvalidated && ctx.lastConnectable.get(runner.deviceId) === false);
    const isSoleRunnerSync = (ctx.inFlightRunnerSyncCounts.get(runner.deviceId) ?? 0) <= 1;
    reconcileRunnerThreads(ctx, {
      runner,
      status,
      syncKey,
      sessionRows,
      rawSessionCount,
      activeBySession,
      activeFetchOk,
      parsedAliases: aliasesResult.aliases,
      persistentDirs: workdirsResult.dirs,
      botIdBySession,
      fetchedBuddyRows,
      myRunnerSyncSeq,
      effectiveLimit,
      hasWiderConcurrentRead: hasWiderConcurrentRead(),
      patchSeqBeforeFetch,
      activitySeqBeforeFetch,
      hadPriorInFlightSync,
      reconcileNow,
      isSoleRunnerSync,
      presenceInvalidated,
      baselineInvalidated,
      executorOnline,
    });
    const aliasUpdatedRunnerIds = reconcileRunnerBuddies(
      ctx,
      runner,
      botsRosterComplete,
      remoteBots,
      botIdBySession,
    );
    for (const updatedRunnerId of aliasUpdatedRunnerIds) {
      if (!batch.authoritativeRunnerIds.includes(updatedRunnerId)) {
        batch.authoritativeRunnerIds.push(updatedRunnerId);
      }
    }

    ctx.runnerBackoff.delete(runner.deviceId);
    if (effectiveForce && (ctx.pendingForceRefreshKeys.get(syncKey) ?? 0) <= myRunnerSyncSeq) {
      ctx.pendingForceRefreshKeys.delete(syncKey);
    }
    ctx.liveSyncedStatuses.add(syncKey);
    if (
      status === 'active' &&
      (ctx.runnerBaselineWriteSeq.get(runner.deviceId) ?? 0) <= myRunnerSyncSeq
    ) {
      ctx.runnerBaselineWriteSeq.set(runner.deviceId, myRunnerSyncSeq);
      if (activeFetchOk && !presenceInvalidated && !baselineInvalidated) {
        ctx.runnerSyncedPresenceEpoch.set(runner.deviceId, presenceEpochBeforeFetch);
      } else {
        ctx.runnerSyncedPresenceEpoch.delete(runner.deviceId);
      }
    }
    if (aliasesResult.fetchOk) ctx.liveSyncedAliasRunners.add(runner.deviceId);
    if (workdirsResult.fetchOk) ctx.liveSyncedWorkdirRunners.add(runner.deviceId);
    if (botsFetchOk) ctx.liveSyncedBuddyRunners.add(runner.deviceId);
    batch.authoritativeRunnerIds.push(runner.deviceId);
  } catch (error) {
    if (isSuperseded()) {
      return;
    }
    handleRunnerSyncError(ctx, {
      runner,
      syncKey,
      effectiveForce,
      myRunnerSyncSeq,
      suspendEpochBeforeOp,
      hiddenSuspendSeqBeforeOp,
      controlDisabledEpochBeforeSync,
      error,
      batch,
    });
  } finally {
    releaseRunnerInFlightTracking(ctx, {
      deviceId: runner.deviceId,
      syncKey,
      startGen,
      myRunnerSyncSeq,
      syncRegistered,
    });
  }
}
