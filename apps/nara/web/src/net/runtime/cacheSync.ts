import type { BrowserRuntimeContext } from './context';
import {
  THREAD_PREFETCH_MAX_CONCURRENT,
  THREAD_PREFETCH_MAX_QUEUED,
  THREAD_PREFETCH_MAX_SPECULATIVE,
  THREAD_PREFETCH_WARMUP_COUNT,
  THREAD_PREFETCH_WARMUP_IDLE_TIMEOUT_MS,
  THREAD_PREFETCH_WARMUP_FALLBACK_DELAY_MS,
} from './constants';
import {
  computeThreadsSnapshotFingerprint,
  computeThreadMessagesFingerprint,
  hydrateOfflineRunner,
  type LocalTranscriptRead,
  type OlderAnchorRevalidationEntry,
} from './helpers';
import { remoteMediaCache, remoteVideoCache, sentMediaPreviewCache } from '../browserMedia';
import {
  readModelNameInvalidationGenerations,
  recordRunnerMetaModelNames,
} from '../../modelNameCache';
import {
  DEFAULT_MAX_MESSAGES_PER_THREAD,
  DEFAULT_MAX_THREAD_MESSAGES,
  boundThreadMessagesResponse,
  cloneExecutorComposerPrefs,
  mergeExecutorComposerPrefs,
  resolveAuthCacheScope,
  type CachedExecutorComposerPrefs,
  type CachedScopePrefs,
  type CachedThreadsSnapshotEntry,
  type ExecutorComposerPrefsPatch,
  type ScopePrefsPatch,
  type ThreadsSnapshotStatus,
} from '../localCache';
import { makeThreadKey } from '../../threadKey';
import { applyTurnCostPatchToMessages, buildTurnCostAgentMetaPatch } from '../../transcriptModel';
import {
  applyHistoryWorkPatchToMessages,
  HISTORY_VIEW_CHANGED_CHANNEL,
  HISTORY_WORK_PATCH_CHANNEL,
  HISTORY_WORK_ROLE,
  isHistoryWorkPatch,
  isMessageCoveredByHistoryWork,
} from '../../historyView';
import {
  extractDeletedMessageIds,
  extractSessionClearedAt,
  parseMessageTimestamp,
  removeDeletedMessages,
  unwrapMessages,
} from '../../messageOrder';
import { replaceWithSettledRow } from '../../pendingThreadCreation';
import type {
  RawMessage,
  RunnerMetaResponse,
  ThreadMessagesResponse,
  ThreadsResponse,
} from '../../types';
import { shouldRefreshSchedulesForEvent } from '../../schedules';

export function clearMediaCaches(runtime: BrowserRuntimeContext): void {
  runtime.mediaScopeGeneration += 1;
  for (const flight of runtime.followerThumbInFlight.values()) {
    flight.controller.abort(new DOMException('Scope cleared', 'AbortError'));
    if (flight.settledHandle) {
      const handle = flight.settledHandle;
      flight.settledHandle = null;
      handle.releaseBase();
    }
  }
  runtime.followerThumbInFlight.clear();
  remoteMediaCache.clear();
  remoteVideoCache.clear();
  sentMediaPreviewCache.clear();
}

export function clearMemoryCaches(runtime: BrowserRuntimeContext, opts?: { preserveMediaCaches?: boolean }): void {
  if (!opts?.preserveMediaCaches) {
    runtime.scopeActivationSeq += 1;
    runtime.pendingScopeActivation = null;
    runtime.activeMediaScope = null;
    runtime.clearMediaCaches();
  }
  runtime.usageProviderLists.clear();
  runtime.usageProviderListGen.clear();
  runtime.confirmedThreadSubscriptions.clear();
  runtime.creationOnlySubscriptions.clear();
  runtime.hydratedStatuses.clear();
  runtime.cachedRunners = [];
  runtime.cachedRunnersVersion += 1;
  runtime.pendingRunnerPatches.clear();
  runtime.mirroredDeviceConfigs.clear();
  runtime.mirroredPendingCreations = {};
  runtime.pendingCreationsVersion += 1;
  runtime.pendingCreationOps.clear();
  runtime.liveThreads.clear();
  runtime.recentRenames.clear();
  runtime.schedulesCacheByDevice.clear();
  runtime.inFlightListSchedules.clear();
  runtime.runnerMetaMemCache.clear();
  runtime.runnerMetaLiveVersion.clear();
  runtime.deviceConfigs.clear();
  runtime.threadMessagesMemCache.clear();
  runtime.threadMessagesLiveVersion.clear();
  runtime.resetThreadPrefetchState();
  runtime.threadMessagesFetchSeq.clear();
  runtime.threadHistoryGeneration.clear();
  runtime.historyViewUnsupportedExecutors.clear();
  runtime.workDetailsCache.clear();
  runtime.generatedImageRecoveryAt.clear();
  runtime.validatedOlderAnchors.clear();
  runtime.inFlightOlderRevalidations.clear();
  runtime.pendingOfflineRevalidations.clear();
  runtime.sessionModelPatchVersion.clear();
  runtime.sessionModelMutationSeq.clear();
  runtime.sessionModelFieldVersions.clear();
  runtime.activeThreadOps.clear();
  runtime.inFlightFetchCount.clear();
  runtime.inFlightPushedMessages.clear();
  runtime.inFlightTurnCostPatches.clear();
  runtime.inFlightHistoryWorkPatches.clear();
  runtime.lastPersistedSnapshotFp.clear();
  runtime.lastPersistedRunnerMetaFp.clear();
  runtime.lastPersistedThreadMessagesFp.clear();
  runtime.cachedScopePrefs = null;
  runtime.scopePrefsTouched = false;
  runtime.cachedExecutorPrefs.clear();
  runtime.executorPrefsTouched.clear();
}

export function wasRestoredScopeInvalidated(runtime: BrowserRuntimeContext, scope: string | null): boolean {
  if (runtime.invalidatedAllDuringRestore) return true;
  if (!scope) return false;
  if (runtime.invalidatedDuringRestore.has(scope)) return true;
  if (
    runtime.restoreInvalidationSnapshot &&
    runtime.localCache.wasScopeInvalidatedSince(scope, runtime.restoreInvalidationSnapshot)
  ) {
    return true;
  }
  return false;
}

export function getCurrentScope(runtime: BrowserRuntimeContext): string | null {
  if (runtime.mirroredAppState) {
    return resolveAuthCacheScope(runtime.mirroredAppState.auth);
  }
  return resolveAuthCacheScope(runtime.auth.getState());
}

export function beginThreadOp(runtime: BrowserRuntimeContext, threadId: string): void {
  runtime.activeThreadOps.set(threadId, (runtime.activeThreadOps.get(threadId) ?? 0) + 1);
}

export function endThreadOp(runtime: BrowserRuntimeContext, threadId: string): void {
  const next = (runtime.activeThreadOps.get(threadId) ?? 0) - 1;
  if (next <= 0) {
    runtime.activeThreadOps.delete(threadId);
    if (!runtime.threadMessagesMemCache.has(threadId)) {
      runtime.threadMessagesLiveVersion.delete(threadId);
      runtime.threadMessagesFetchSeq.delete(threadId);
      runtime.threadHistoryGeneration.delete(threadId);
      runtime.lastPersistedThreadMessagesFp.delete(threadId);
    }
  } else {
    runtime.activeThreadOps.set(threadId, next);
  }
}

export function setMemThreadMessages(runtime: BrowserRuntimeContext, threadId: string, data: ThreadMessagesResponse): void {
  const bounded = boundThreadMessagesResponse(data, DEFAULT_MAX_MESSAGES_PER_THREAD);
  if (runtime.threadMessagesMemCache.has(threadId)) {
    runtime.threadMessagesMemCache.delete(threadId);
  }
  runtime.threadMessagesMemCache.set(threadId, bounded);
  while (runtime.threadMessagesMemCache.size > DEFAULT_MAX_THREAD_MESSAGES) {
    const oldestKey = runtime.threadMessagesMemCache.keys().next().value;
    if (!oldestKey) break;
    evictMemThreadMessages(runtime, oldestKey);
  }
}

function evictMemThreadMessages(runtime: BrowserRuntimeContext, threadId: string): void {
  runtime.threadMessagesMemCache.delete(threadId);
  runtime.speculativeThreadKeys.delete(threadId);
  if (!runtime.activeThreadOps.has(threadId)) {
    runtime.threadMessagesLiveVersion.delete(threadId);
    runtime.threadMessagesFetchSeq.delete(threadId);
    runtime.threadHistoryGeneration.delete(threadId);
    runtime.lastPersistedThreadMessagesFp.delete(threadId);
  }
}

function setSpeculativeThreadMessages(runtime: BrowserRuntimeContext, threadId: string, data: ThreadMessagesResponse): boolean {
  for (const key of [...runtime.speculativeThreadKeys]) {
    if (!runtime.threadMessagesMemCache.has(key)) runtime.speculativeThreadKeys.delete(key);
  }
  while (
    runtime.speculativeThreadKeys.size >= THREAD_PREFETCH_MAX_SPECULATIVE ||
    (runtime.speculativeThreadKeys.size > 0 &&
      runtime.threadMessagesMemCache.size >= DEFAULT_MAX_THREAD_MESSAGES)
  ) {
    const oldestKey = runtime.speculativeThreadKeys.values().next().value;
    if (oldestKey === undefined) break;
    evictMemThreadMessages(runtime, oldestKey);
  }
  if (runtime.threadMessagesMemCache.size >= DEFAULT_MAX_THREAD_MESSAGES) return false;
  runtime.setMemThreadMessages(threadId, data);
  runtime.speculativeThreadKeys.add(threadId);
  return true;
}

export function discardUnopenedTranscripts(runtime: BrowserRuntimeContext): void {
  runtime.localTranscriptReadEpoch += 1;
  for (const key of [...runtime.speculativeThreadKeys]) {
    evictMemThreadMessages(runtime, key);
  }
}

export function discardUnopenedTranscriptOnHistoryRemoval(runtime: BrowserRuntimeContext, deviceId: string, channel: string, payload: unknown): void {
  if (!payload || typeof payload !== 'object') return;
  const p = payload as { sessionId?: unknown; patch?: unknown };
  if (typeof p.sessionId !== 'string') return;
  const removesHistory =
    channel === 'local-db:messages:deleted' ||
    (channel === 'local-db:sessions:patched' &&
      Boolean(p.patch) &&
      typeof p.patch === 'object' &&
      'clearedAt' in (p.patch as object));
  if (!removesHistory) return;
  const threadKey = makeThreadKey(deviceId, p.sessionId);
  if (runtime.speculativeThreadKeys.has(threadKey)) evictMemThreadMessages(runtime, threadKey);
  if (runtime.inFlightLocalTranscriptReads.has(threadKey)) {
    runtime.threadMessagesLiveVersion.set(
      threadKey,
      (runtime.threadMessagesLiveVersion.get(threadKey) ?? 0) + 1,
    );
  }
}

export function resetThreadPrefetchState(runtime: BrowserRuntimeContext): void {
  runtime.cancelRecentThreadWarmup?.();
  runtime.cancelRecentThreadWarmup = null;
  runtime.inFlightLocalTranscriptReads.clear();
  for (const waiter of runtime.queuedThreadPrefetches.values()) waiter.resolve(false);
  runtime.queuedThreadPrefetches.clear();
  runtime.speculativeThreadKeys.clear();
}

function scheduleRecentThreadWarmup(
  runtime: BrowserRuntimeContext,
  scope: string,
  gen: number,
  threads: ThreadsResponse['threads'],
): void {
  runtime.cancelRecentThreadWarmup?.();
  runtime.cancelRecentThreadWarmup = null;
  const recency = (t: ThreadsResponse['threads'][number]) => t.updatedAt || t.createdAt || 0;
  const targets = [...threads]
    .sort((a, b) => recency(b) - recency(a))
    .slice(0, THREAD_PREFETCH_WARMUP_COUNT)
    .map((t) => t.id);
  if (targets.length === 0) return;
  const run = () => {
    runtime.cancelRecentThreadWarmup = null;
    if (runtime.disposed || runtime.scopeGeneration !== gen || runtime.activeScope !== scope) return;
    if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
    for (const threadId of targets) void runtime.facade.prefetchThreadMessages(threadId);
  };
  if (typeof requestIdleCallback === 'function' && typeof cancelIdleCallback === 'function') {
    const handle = requestIdleCallback(run, { timeout: THREAD_PREFETCH_WARMUP_IDLE_TIMEOUT_MS });
    runtime.cancelRecentThreadWarmup = () => cancelIdleCallback(handle);
  } else {
    const timer = setTimeout(run, THREAD_PREFETCH_WARMUP_FALLBACK_DELAY_MS);
    runtime.cancelRecentThreadWarmup = () => clearTimeout(timer);
  }
}

export function persistThreadMessagesIfChanged(
  runtime: BrowserRuntimeContext,
  scope: string,
  startGen: number,
  threadId: string,
  bounded: ThreadMessagesResponse,
  opts?: { immediate?: boolean },
): void {
  const nextFp = computeThreadMessagesFingerprint(bounded);
  const scheduleWrite = () => {
    const onCommitted = (ok: boolean) => {
      if (
        ok &&
        runtime.scopeGeneration === startGen &&
        runtime.activeScope === scope &&
        runtime.threadMessagesMemCache.has(threadId)
      ) {
        runtime.lastPersistedThreadMessagesFp.set(threadId, nextFp);
      }
    };
    runtime.localCache.scheduleThreadMessagesWrite(
      scope,
      threadId,
      bounded,
      opts?.immediate ? 0 : undefined,
      onCommitted,
    );
  };

  if (runtime.lastPersistedThreadMessagesFp.get(threadId) === nextFp) {
    void runtime.localCache.touchThreadAccess(scope, threadId).then((exists) => {
      if (
        !exists &&
        runtime.scopeGeneration === startGen &&
        runtime.activeScope === scope &&
        runtime.threadMessagesMemCache.has(threadId)
      ) {
        runtime.lastPersistedThreadMessagesFp.delete(threadId);
        scheduleWrite();
      }
    });
    return;
  }
  scheduleWrite();
}

export function activateScope(runtime: BrowserRuntimeContext, scope: string | null): Promise<boolean> {
  if (
    runtime.pendingScopeActivation &&
    runtime.pendingScopeActivation.scope === scope &&
    runtime.pendingScopeActivation.seq === runtime.scopeActivationSeq &&
    runtime.activeMediaScope === scope
  ) {
    return runtime.pendingScopeActivation.promise;
  }
  const activationSeq = ++runtime.scopeActivationSeq;
  if (scope !== runtime.activeMediaScope) {
    runtime.activeMediaScope = scope;
    runtime.clearMediaCaches();
  }
  const prevScope = runtime.activeScope;
  const alreadyActiveWithHydration =
    scope === prevScope && (scope === null || runtime.hydrationPromise !== null);
  let gen = runtime.scopeGeneration;
  if (!alreadyActiveWithHydration) {
    const switchingFromPrev = Boolean(prevScope && prevScope !== scope);
    if (switchingFromPrev) {
      runtime.releaseAllLeaderConfigRetainers();
      runtime.inFlightListThreads.clear();
      runtime.aggregator.clear();
    }
    runtime.scopeGeneration += 1;
    gen = runtime.scopeGeneration;
    runtime.activeScope = scope;
    if (switchingFromPrev) {
      runtime.tabHub.clearAccountScopedSubscriptions();
    }
    runtime.activeScopeModelNameGens = scope
      ? { scope, gens: readModelNameInvalidationGenerations(scope) }
      : null;
    runtime.hydrationPromise = null;
    runtime.clearMemoryCaches({ preserveMediaCaches: true });
  }
  const startRunnersReplaceSeq = runtime.cachedRunnersReplaceSeq;
  const startDeleteEpoch = runtime.deleteEpoch;
  const run = (async (): Promise<boolean> => {
    try {
      if (alreadyActiveWithHydration) {
        await runtime.hydrationPromise;
        return runtime.scopeActivationSeq === activationSeq;
      }
      if (prevScope && prevScope !== scope) {
        await runtime.localCache.flushPendingWrites(prevScope);
        if (runtime.scopeActivationSeq !== activationSeq) {
          return false;
        }
      }
      if (!scope) {
        return true;
      }
      const promise = hydrateFromLocalCache(
        runtime,
        scope,
        gen,
        startRunnersReplaceSeq,
        startDeleteEpoch,
      );
      runtime.hydrationPromise = promise;
      await promise;
      return runtime.scopeActivationSeq === activationSeq;
    } finally {
      if (runtime.pendingScopeActivation?.seq === activationSeq) {
        runtime.pendingScopeActivation = null;
      }
    }
  })();
  runtime.pendingScopeActivation = { scope, seq: activationSeq, promise: run };
  return run;
}

export async function hydrateFromLocalCache(
  runtime: BrowserRuntimeContext,
  scope: string,
  gen: number,
  startRunnersReplaceSeq = runtime.cachedRunnersReplaceSeq,
  startDeleteEpoch = runtime.deleteEpoch,
): Promise<void> {
  try {
    const [activeSnap, archivedSnap, allRunnerMeta, allUserPrefs] = await Promise.all([
      runtime.localCache.getThreadsSnapshot(scope, 'active'),
      runtime.localCache.getThreadsSnapshot(scope, 'archived'),
      runtime.localCache.getAllRunnerMeta(scope),
      runtime.localCache.getAllUserPrefs(scope),
    ]);
    if (runtime.scopeGeneration !== gen || runtime.activeScope !== scope) return;

    let hydratedAny = false;

    for (const pref of allUserPrefs) {
      if (pref.kind === 'scope' && pref.scopePrefs && !runtime.scopePrefsTouched) {
        runtime.cachedScopePrefs = { ...pref.scopePrefs };
        hydratedAny = true;
      } else if (
        pref.kind === 'executor' &&
        pref.deviceId &&
        pref.executorPrefs &&
        !runtime.executorPrefsTouched.has(pref.deviceId)
      ) {
        runtime.cachedExecutorPrefs.set(pref.deviceId, cloneExecutorComposerPrefs(pref.executorPrefs));
        hydratedAny = true;
      }
    }

    if (activeSnap) {
      runtime.hydratedStatuses.add('active');
      runtime.lastPersistedSnapshotFp.set(
        `${scope}::active`,
        computeThreadsSnapshotFingerprint(activeSnap.data),
      );
    }
    if (archivedSnap) {
      runtime.hydratedStatuses.add('archived');
      runtime.lastPersistedSnapshotFp.set(
        `${scope}::archived`,
        computeThreadsSnapshotFingerprint(archivedSnap.data),
      );
    }

    const isRecentlyDeletedDevice = (deviceId: string | null | undefined): boolean =>
      Boolean(deviceId && (runtime.recentDeletes.get(deviceId) ?? 0) > startDeleteEpoch);

    for (const entry of allRunnerMeta) {
      if (isRecentlyDeletedDevice(entry.deviceId)) continue;
      const persistedAliases = entry.projectAliases ?? entry.meta?.projectAliases;
      if (persistedAliases) {
        runtime.lastPersistedRunnerMetaFp.set(
          `${scope}::${entry.deviceId}::projectAliases`,
          JSON.stringify(persistedAliases),
        );
      }
      if (entry.recentWorkdirs || entry.buddies) {
        runtime.lastPersistedRunnerMetaFp.set(
          `${scope}::${entry.deviceId}::agg`,
          JSON.stringify({
            recentWorkdirs: entry.recentWorkdirs ?? null,
            buddies: entry.buddies ?? [],
          }),
        );
      }
      if (entry.meta && !entry.meta.agentsLoadError) {
        const { projectAliases: _legacyMetaAliases, ...baseMeta } = entry.meta;
        const hydratedMeta: RunnerMetaResponse = {
          ...baseMeta,
          ...(persistedAliases ? { projectAliases: persistedAliases } : {}),
          ...(entry.projectOrder ? { projectOrder: entry.projectOrder } : {}),
        };
        runtime.lastPersistedRunnerMetaFp.set(
          `${scope}::${entry.deviceId}::modal`,
          JSON.stringify({
            result: baseMeta,
            preserveMetaWorkdirs: false,
            preserveMetaAgents: false,
            preserveMetaProviders: false,
            preserveMetaFavorites: false,
            preserveMetaPluginEngines: false,
            preserveMetaRemoteCatalogs: false,
          }),
        );
        if (
          !runtime.runnerMetaMemCache.has(entry.deviceId) &&
          (runtime.runnerMetaLiveVersion.get(entry.deviceId) ?? 0) === 0
        ) {
          runtime.runnerMetaMemCache.set(entry.deviceId, hydratedMeta);
          runtime.deviceConfigs.hydrateFromCache(entry.deviceId, hydratedMeta);
          if (runtime.activeScopeModelNameGens?.scope === scope) {
            recordRunnerMetaModelNames(scope, hydratedMeta, {
              deviceId: entry.deviceId,
              expectedGenerations: runtime.activeScopeModelNameGens.gens,
              fromCacheHydration: true,
            });
          }
          hydratedAny = true;
        }
      } else if (persistedAliases) {
        runtime.deviceConfigs.seedProjectAliases(entry.deviceId, persistedAliases, {
          live: false,
        });
        hydratedAny = true;
      }
      if (entry.projectOrder) {
        runtime.lastPersistedRunnerMetaFp.set(
          `${scope}::${entry.deviceId}::projectOrder`,
          JSON.stringify(entry.projectOrder),
        );
        runtime.deviceConfigs.seedProjectOrder(entry.deviceId, entry.projectOrder);
      }
    }

    const snapshotsNewestFirst: CachedThreadsSnapshotEntry[] = [activeSnap, archivedSnap]
      .filter((s): s is CachedThreadsSnapshotEntry => Boolean(s))
      .sort((a, b) => b.savedAt - a.savedAt);

    const mergedThreadsById = new Map<string, ThreadsResponse['threads'][number]>();
    for (const snap of snapshotsNewestFirst) {
      for (const thread of snap.data.threads) {
        if (isRecentlyDeletedDevice(thread.executorId)) continue;
        const existing = mergedThreadsById.get(thread.id);
        if (!existing || (snap.savedAt === snapshotsNewestFirst[0]!.savedAt && thread.updatedAt > existing.updatedAt)) {
          mergedThreadsById.set(thread.id, thread);
        }
      }
    }
    const combinedThreads = [...mergedThreadsById.values()];
    const combinedBuddies = snapshotsNewestFirst
      .flatMap((s) => s.data.buddies ?? [])
      .filter((b) => !isRecentlyDeletedDevice(b.executorId));
    const newestWithRunners = snapshotsNewestFirst.find((s) => s.data.runners.length > 0);
    const hydratedRunnerNames = new Map<string, string>();
    for (const r of newestWithRunners?.data.runners ?? []) {
      if (r?.deviceId && r.name && !isRecentlyDeletedDevice(r.deviceId)) {
        hydratedRunnerNames.set(r.deviceId, r.name);
      }
    }

    if (
      runtime.aggregator.hydrateFromCache({
        threads: combinedThreads,
        buddies: combinedBuddies,
        runnerNames: hydratedRunnerNames,
        runnerMeta: allRunnerMeta
          .filter((rm) => !isRecentlyDeletedDevice(rm.deviceId))
          .map((rm) => ({
            deviceId: rm.deviceId,
            projectAliases: rm.projectAliases,
            recentWorkdirs: rm.recentWorkdirs,
            buddies: rm.buddies,
          })),
      })
    ) {
      hydratedAny = true;
    }

    if (
      runtime.cachedRunners.length === 0 &&
      runtime.cachedRunnersReplaceSeq === startRunnersReplaceSeq &&
      newestWithRunners
    ) {
      const survivingRunners = newestWithRunners.data.runners
        .filter((r) => !isRecentlyDeletedDevice(r.deviceId))
        .map(hydrateOfflineRunner);
      if (survivingRunners.length > 0) {
        runtime.cachedRunners = survivingRunners;
        hydratedAny = true;
      }
    }

    if (hydratedAny || runtime.hydratedStatuses.size > 0) {
      runtime.emit({ type: 'cache-hydrated', data: { scope } });
    }
    if (activeSnap) {
      scheduleRecentThreadWarmup(
        runtime,
        scope,
        gen,
        activeSnap.data.threads.filter((t) => !isRecentlyDeletedDevice(t.executorId)),
      );
    }
  } catch {
  }
}

export function applyRemotePushToLocalCache(
  runtime: BrowserRuntimeContext,
  deviceId: string,
  channel: string,
  payload: unknown,
  aggregatorChanged: boolean,
): void {
  if (!payload || typeof payload !== 'object') return;
  const p = payload as Record<string, unknown>;
  const sessionId = typeof p.sessionId === 'string' ? p.sessionId : null;
  const threadKey = sessionId ? makeThreadKey(deviceId, sessionId) : null;

  if (channel === 'local-db:sessions:patched' && threadKey && p.patch && typeof p.patch === 'object') {
    const patch = p.patch as Record<string, unknown>;
    runtime.recordSessionModelFields(threadKey, patch, { fromHost: true });
    const existing = runtime.threadMessagesMemCache.get(threadKey);
    if (existing?.session && typeof existing.session === 'object') {
      let sessionChanged = false;
      const nextSession: Record<string, unknown> = { ...existing.session };
      for (const field of ['agentKind', 'model', 'providerId', 'agentDeviceId', 'effort', 'fastMode', 'permissionMode'] as const) {
        if (field in patch && nextSession[field] !== patch[field]) {
          nextSession[field] = patch[field];
          sessionChanged = true;
        }
      }
      if (sessionChanged) {
        const updated = { ...existing, session: nextSession };
        runtime.setMemThreadMessages(threadKey, updated);
        const activeScope = runtime.activeScope;
        if (activeScope) {
          runtime.persistThreadMessagesIfChanged(activeScope, runtime.scopeGeneration, threadKey, updated);
        }
      }
    }
  }

  if (channel === 'maker:orca:worker-changed') {
    const leadSessionId =
      typeof p.leadSessionId === 'string' && p.leadSessionId.trim()
        ? p.leadSessionId.trim()
        : sessionId;
    if (leadSessionId) {
      runtime.emit({
        type: 'orca-workers-changed',
        data: {
          executorId: deviceId,
          leadSessionId,
          leadThreadId: makeThreadKey(deviceId, leadSessionId),
        },
      });
    }
    return;
  }

  if (channel === 'maker:schedule:event') {
    if (!shouldRefreshSchedulesForEvent(p)) return;
    const scheduleId = typeof p.scheduleId === 'string' ? p.scheduleId : undefined;
    runtime.emit({
      type: 'schedules-changed',
      data: { reason: `push:${typeof p.type === 'string' ? p.type : 'event'}`, executorId: deviceId, scheduleId },
    });
    return;
  }

  const scope = runtime.activeScope;
  if (!scope) return;

  if (
    threadKey &&
    runtime.activeThreadOps.has(threadKey) &&
    (channel === 'local-db:messages:created' ||
      channel === 'local-db:messages:deleted' ||
      channel === 'local-db:sessions:activity' ||
      channel === HISTORY_WORK_PATCH_CHANNEL ||
      channel === HISTORY_VIEW_CHANGED_CHANNEL ||
      channel === 'maker:interaction-request' ||
      channel === 'maker:interaction-dismissed')
  ) {
    runtime.threadMessagesLiveVersion.set(
      threadKey,
      (runtime.threadMessagesLiveVersion.get(threadKey) ?? 0) + 1,
    );
  }

  if (channel === HISTORY_WORK_PATCH_CHANNEL && threadKey && isHistoryWorkPatch(payload)) {
    const inFlightPatches = runtime.inFlightHistoryWorkPatches.get(threadKey);
    if (inFlightPatches) {
      inFlightPatches.push(payload);
      if (inFlightPatches.length > 32) {
        inFlightPatches.splice(0, inFlightPatches.length - 32);
      }
      return;
    }
    const existing = runtime.threadMessagesMemCache.get(threadKey);
    if (existing) {
      const prevList = unwrapMessages(existing.messages);
      const applied = applyHistoryWorkPatchToMessages(prevList, payload);
      if (applied.matched) {
        const updated = boundThreadMessagesResponse(
          {
            ...existing,
            messages: applied.messages,
          },
          DEFAULT_MAX_MESSAGES_PER_THREAD,
        );
        runtime.setMemThreadMessages(threadKey, updated);
        runtime.persistThreadMessagesIfChanged(scope, runtime.scopeGeneration, threadKey, updated);
      }
    }
    return;
  }

  if (channel === 'local-db:messages:deleted' && threadKey) {
    runtime.clearWorkDetailsCacheForThread(threadKey);
    if (runtime.activeThreadOps.has(threadKey) || runtime.threadMessagesMemCache.has(threadKey)) {
      runtime.threadHistoryGeneration.set(
        threadKey,
        (runtime.threadHistoryGeneration.get(threadKey) ?? 0) + 1,
      );
    }
    void runtime.localCache.clearThreadHistoryPages(scope, threadKey);
    const deletedIds = extractDeletedMessageIds(p);
    if (deletedIds.size > 0) {
      const pruneTracked = (map: Map<string, OlderAnchorRevalidationEntry> | undefined) => {
        if (!map) return;
        for (const [anchorId, entry] of map.entries()) {
          if (entry.cachedMessages.some((m) => m.role === HISTORY_WORK_ROLE)) {
            map.delete(anchorId);
            continue;
          }
          const nextMsgs = removeDeletedMessages(entry.cachedMessages, deletedIds);
          if (nextMsgs !== entry.cachedMessages) {
            map.set(anchorId, { ...entry, cachedMessages: nextMsgs });
          }
        }
      };
      pruneTracked(runtime.validatedOlderAnchors.get(threadKey));
      pruneTracked(runtime.pendingOfflineRevalidations.get(threadKey));
    } else {
      runtime.validatedOlderAnchors.delete(threadKey);
      runtime.pendingOfflineRevalidations.delete(threadKey);
    }
    const inFlightBuf = runtime.inFlightPushedMessages.get(threadKey);
    if (inFlightBuf && deletedIds.size > 0) {
      const filteredBuf = removeDeletedMessages(inFlightBuf, deletedIds);
      if (filteredBuf !== inFlightBuf) {
        inFlightBuf.splice(0, inFlightBuf.length, ...filteredBuf);
      }
    }
    const existing = runtime.threadMessagesMemCache.get(threadKey);
    if (existing) {
      if (deletedIds.size > 0) {
        const prevList = unwrapMessages(existing.messages);
        const nextList = removeDeletedMessages(prevList, deletedIds);
        if (nextList !== prevList) {
          const updated = boundThreadMessagesResponse(
            { ...existing, messages: nextList },
            DEFAULT_MAX_MESSAGES_PER_THREAD,
          );
          runtime.setMemThreadMessages(threadKey, updated);
          runtime.persistThreadMessagesIfChanged(scope, runtime.scopeGeneration, threadKey, updated);
        }
      } else {
        runtime.threadMessagesMemCache.delete(threadKey);
        runtime.lastPersistedThreadMessagesFp.delete(threadKey);
      }
    }
  }

  if (channel === 'local-db:sessions:patched' && threadKey && p.patch && typeof p.patch === 'object') {
    const patch = p.patch as Record<string, unknown>;
    if (patch.status === 'deleted') {
      runtime.purgeDeletedThreadCache(threadKey, scope);
      return;
    }
    if ('clearedAt' in patch) {
      const nextClearedAt = parseMessageTimestamp(patch.clearedAt);
      const existing = runtime.threadMessagesMemCache.get(threadKey);
      const prevClearedAt = extractSessionClearedAt(existing?.session);
      if (!existing || nextClearedAt !== prevClearedAt) {
        if (runtime.activeThreadOps.has(threadKey) || existing) {
          runtime.threadHistoryGeneration.set(
            threadKey,
            (runtime.threadHistoryGeneration.get(threadKey) ?? 0) + 1,
          );
        }
        runtime.validatedOlderAnchors.delete(threadKey);
        runtime.pendingOfflineRevalidations.delete(threadKey);
        void runtime.localCache.clearThreadHistoryPages(scope, threadKey);
        if (existing) {
          const prevList = unwrapMessages(existing.messages);
          const surviving =
            nextClearedAt !== null
              ? prevList.filter((m) => {
                  const ts = parseMessageTimestamp(m.createdAt);
                  return ts !== null && ts > nextClearedAt;
                })
              : prevList;
          const nextSession = {
            ...(existing.session ?? {}),
            clearedAt: patch.clearedAt ?? null,
          };
          const updated = boundThreadMessagesResponse(
            {
              ...existing,
              session: nextSession,
              messages: surviving,
              hasMoreOlder: false,
            },
            DEFAULT_MAX_MESSAGES_PER_THREAD,
          );
          runtime.setMemThreadMessages(threadKey, updated);
          runtime.persistThreadMessagesIfChanged(scope, runtime.scopeGeneration, threadKey, updated);
        }
      }
    }
  }

  if (channel === 'local-db:messages:created' && threadKey && p.message && typeof p.message === 'object') {
    const msg = p.message as RawMessage;
    const inFlightBuf = runtime.inFlightPushedMessages.get(threadKey);
    if (inFlightBuf) {
      const dupInBuf = inFlightBuf.some(
        (m) => (m.id && m.id === msg.id) || (m.clientId && m.clientId === msg.clientId),
      );
      const closedBuf = replaceWithSettledRow(inFlightBuf, msg);
      if (closedBuf) {
        inFlightBuf.splice(0, inFlightBuf.length, ...closedBuf);
      } else if (!dupInBuf) {
        inFlightBuf.push(msg);
        if (inFlightBuf.length > DEFAULT_MAX_MESSAGES_PER_THREAD) {
          inFlightBuf.splice(0, inFlightBuf.length - DEFAULT_MAX_MESSAGES_PER_THREAD);
        }
      }
    }

    const existing = runtime.threadMessagesMemCache.get(threadKey);
    if (existing) {
      const prevList = unwrapMessages(existing.messages);
      const dup =
        prevList.some(
          (m) => (m.id && m.id === msg.id) || (m.clientId && m.clientId === msg.clientId),
        ) || isMessageCoveredByHistoryWork(msg, prevList);
      const closed = replaceWithSettledRow(prevList, msg);
      if (closed) {
        const updated = { ...existing, messages: closed };
        runtime.setMemThreadMessages(threadKey, updated);
        runtime.persistThreadMessagesIfChanged(scope, runtime.scopeGeneration, threadKey, updated);
      } else if (!dup) {
        const prevOldestId = prevList[0]?.id?.trim() || null;
        const sorted = unwrapMessages([...prevList, msg]);
        const updated = boundThreadMessagesResponse(
          {
            ...existing,
            messages: sorted,
          },
          DEFAULT_MAX_MESSAGES_PER_THREAD,
        );
        const boundedList = unwrapMessages(updated.messages);
        if (sorted.length > boundedList.length) {
          const anchorId = boundedList[0]?.id?.trim();
          const overflow = sorted.slice(0, sorted.length - boundedList.length);
          const incomingWasDropped = overflow.some(
            (m) => (msg.id && m.id === msg.id) || (msg.clientId && m.clientId === msg.clientId),
          );
          if (incomingWasDropped || !anchorId || anchorId === prevOldestId) {
            runtime.validatedOlderAnchors.delete(threadKey);
            runtime.pendingOfflineRevalidations.delete(threadKey);
            void runtime.localCache.clearThreadHistoryPages(scope, threadKey);
          } else if (overflow.length > 0) {
            void runtime.localCache.putOlderThreadHistoryPage(scope, threadKey, {
              anchorId,
              messages: overflow,
              reachedStart: existing.hasMoreOlder === false,
              clearedAt: extractSessionClearedAt(existing.session),
            });
          }
        }
        runtime.setMemThreadMessages(threadKey, updated);
        runtime.persistThreadMessagesIfChanged(scope, runtime.scopeGeneration, threadKey, updated);
      }
    }
  }

  if (channel === 'usage:message-turn-cost') {
    const parsed = buildTurnCostAgentMetaPatch(payload);
    if (parsed) {
      const costThreadKey = makeThreadKey(deviceId, parsed.sessionId);
      const inFlightPatches = runtime.inFlightTurnCostPatches.get(costThreadKey);
      if (inFlightPatches) {
        const prev = inFlightPatches.get(parsed.clientId);
        inFlightPatches.set(parsed.clientId, { ...(prev ?? {}), ...parsed.patch });
      }
      const inFlightBuf = runtime.inFlightPushedMessages.get(costThreadKey);
      if (inFlightBuf) {
        const patchedBuf = applyTurnCostPatchToMessages(
          inFlightBuf,
          parsed.clientId,
          parsed.patch,
        );
        if (patchedBuf) {
          inFlightBuf.splice(0, inFlightBuf.length, ...patchedBuf);
        }
      }
      const existing = runtime.threadMessagesMemCache.get(costThreadKey);
      if (existing) {
        const patchedList = applyTurnCostPatchToMessages(
          unwrapMessages(existing.messages),
          parsed.clientId,
          parsed.patch,
        );
        if (patchedList) {
          const updated = boundThreadMessagesResponse(
            { ...existing, messages: patchedList },
            DEFAULT_MAX_MESSAGES_PER_THREAD,
          );
          runtime.setMemThreadMessages(costThreadKey, updated);
          runtime.persistThreadMessagesIfChanged(scope, runtime.scopeGeneration, costThreadKey, updated);
        }
      }
    }
  }

  if (aggregatorChanged && runtime.cachedRunners.length > 0 && runtime.hydratedStatuses.has('active')) {
    const snap = runtime.buildCachedThreadsSnapshot('active');
    if (snap) {
      const fpKey = `${scope}::active`;
      const nextFp = computeThreadsSnapshotFingerprint(snap);
      if (runtime.lastPersistedSnapshotFp.get(fpKey) !== nextFp) {
        const startGen = runtime.scopeGeneration;
        runtime.localCache.scheduleThreadsSnapshotWrite(scope, 'active', snap, undefined, (ok) => {
          if (ok && runtime.scopeGeneration === startGen && runtime.activeScope === scope) {
            runtime.lastPersistedSnapshotFp.set(fpKey, nextFp);
          }
        });
      }
    }
  }
}

export function buildCachedThreadsSnapshot(runtime: BrowserRuntimeContext, status: ThreadsSnapshotStatus): ThreadsResponse | null {
  if (!runtime.hydratedStatuses.has(status)) return null;
  const threads = runtime.aggregator.getCachedSnapshot(status);
  const buddies = runtime.aggregator.getCachedBuddies();
  const counts = {
    total: threads.length,
    running: threads.filter((t) => t.running).length,
    needsYou: threads.filter((t) => t.needsYou).length,
  };
  return {
    threads,
    buddies,
    counts,
    runners: runtime.cachedRunners.map((r) => ({ ...r })),
    errors: [],
    unhealthyRunners: [],
  };
}

export function getCachedThreads(runtime: BrowserRuntimeContext, status: ThreadsSnapshotStatus = 'active'): ThreadsResponse | null {
  return runtime.buildCachedThreadsSnapshot(status);
}

export function getLastScopePrefs(runtime: BrowserRuntimeContext): CachedScopePrefs | null {
  return runtime.cachedScopePrefs ? { ...runtime.cachedScopePrefs } : null;
}

export function getLastExecutorComposerPrefs(runtime: BrowserRuntimeContext, deviceId: string): CachedExecutorComposerPrefs | null {
  const trimmed = deviceId.trim();
  if (!trimmed) return null;
  const entry = runtime.cachedExecutorPrefs.get(trimmed);
  return entry ? cloneExecutorComposerPrefs(entry) : null;
}

export async function saveScopePrefs(runtime: BrowserRuntimeContext, patch: ScopePrefsPatch, expectedScope?: string | null): Promise<void> {
  const originScope = expectedScope ?? runtime.activeScope ?? runtime.getCurrentScope();
  const currentScopeBefore = runtime.activeScope ?? runtime.getCurrentScope();
  if (!originScope || !currentScopeBefore || currentScopeBefore !== originScope) {
    return;
  }
  const buildNextScopePrefs = (): CachedScopePrefs => {
    const next: CachedScopePrefs = {
      ...(runtime.cachedScopePrefs ?? {}),
      updatedAt: Date.now(),
    };
    if (patch.lastExecutorId !== undefined) {
      const trimmed = patch.lastExecutorId.trim();
      if (trimmed) next.lastExecutorId = trimmed;
    }
    if (patch.lastViewedRoute === null) {
      delete next.lastViewedRoute;
    } else if (patch.lastViewedRoute !== undefined) {
      next.lastViewedRoute = { ...patch.lastViewedRoute };
    }
    return next;
  };

  if (runtime.isFollowerProxy()) {
    runtime.scopePrefsTouched = true;
    runtime.cachedScopePrefs = buildNextScopePrefs();
  }

  const persistOnLeader = async () => {
    const startGen = runtime.scopeGeneration;
    const activeScope = runtime.activeScope ?? runtime.getCurrentScope();
    if (!activeScope || activeScope !== originScope) return;
    const next = buildNextScopePrefs();
    runtime.scopePrefsTouched = true;
    runtime.cachedScopePrefs = next;
    await runtime.localCache.putScopePrefs(originScope, patch);
    if (
      runtime.scopeGeneration !== startGen ||
      (runtime.activeScope ?? runtime.getCurrentScope()) !== originScope
    ) {
      return;
    }
    runtime.emit({ type: 'user-prefs', data: { scope: originScope, scopePrefs: { ...next } } });
  };

  try {
    await runtime.runOrProxy('saveScopePrefs', [patch, originScope], persistOnLeader, {
      retryOnFailover: true,
    });
  } catch (err) {
    const code = err && typeof err === 'object' ? (err as { code?: unknown }).code : undefined;
    if (code === 'UNKNOWN_RPC') {
      const activeScope = runtime.activeScope ?? runtime.getCurrentScope();
      if (activeScope === originScope) {
        await runtime.localCache.putScopePrefs(originScope, patch);
      }
    }
  }
}

export async function saveExecutorComposerPrefs(
  runtime: BrowserRuntimeContext,
  deviceId: string,
  patch: ExecutorComposerPrefsPatch,
  expectedScope?: string | null,
): Promise<void> {
  const trimmed = deviceId.trim();
  if (!trimmed) return;
  const originScope = expectedScope ?? runtime.activeScope ?? runtime.getCurrentScope();
  const currentScopeBefore = runtime.activeScope ?? runtime.getCurrentScope();
  if (!originScope || !currentScopeBefore || currentScopeBefore !== originScope) {
    return;
  }
  const buildNextExecutorPrefs = (): CachedExecutorComposerPrefs =>
    mergeExecutorComposerPrefs(runtime.cachedExecutorPrefs.get(trimmed), patch, Date.now());

  if (runtime.isFollowerProxy()) {
    runtime.executorPrefsTouched.add(trimmed);
    runtime.cachedExecutorPrefs.set(trimmed, buildNextExecutorPrefs());
  }

  const persistOnLeader = async (): Promise<{
    ok: true;
    supportsDirModel: true;
    supportsDirPermission: true;
  }> => {
    const startGen = runtime.scopeGeneration;
    const activeScope = runtime.activeScope ?? runtime.getCurrentScope();
    if (!activeScope || activeScope !== originScope) {
      return { ok: true, supportsDirModel: true, supportsDirPermission: true };
    }
    const next = buildNextExecutorPrefs();
    runtime.executorPrefsTouched.add(trimmed);
    runtime.cachedExecutorPrefs.set(trimmed, next);
    await runtime.localCache.putExecutorComposerPrefs(originScope, trimmed, patch);
    if (
      runtime.scopeGeneration !== startGen ||
      (runtime.activeScope ?? runtime.getCurrentScope()) !== originScope
    ) {
      return { ok: true, supportsDirModel: true, supportsDirPermission: true };
    }
    runtime.emit({
      type: 'user-prefs',
      data: {
        scope: originScope,
        executorPrefs: {
          deviceId: trimmed,
          prefs: cloneExecutorComposerPrefs(next),
          supportsDirModel: true,
          supportsDirPermission: true,
        },
      },
    });
    return { ok: true, supportsDirModel: true, supportsDirPermission: true };
  };

  try {
    const result = await runtime.runOrProxy(
      'saveExecutorComposerPrefs',
      [trimmed, patch, originScope],
      persistOnLeader,
      { retryOnFailover: true },
    );
    const needsLocalDirModelFallback =
      patch.lastModelForDir !== undefined &&
      !(result && typeof result === 'object' && result.supportsDirModel === true);
    const needsLocalDirPermissionFallback =
      (patch.lastPermissionMode !== undefined || patch.lastPermissionModeForDir !== undefined) &&
      !(result && typeof result === 'object' && result.supportsDirPermission === true);
    if (needsLocalDirModelFallback || needsLocalDirPermissionFallback) {
      const activeScope = runtime.activeScope ?? runtime.getCurrentScope();
      if (activeScope === originScope) {
        const fallbackPatch: ExecutorComposerPrefsPatch = {
          ...(needsLocalDirModelFallback ? { lastModelForDir: patch.lastModelForDir } : {}),
          ...(needsLocalDirPermissionFallback && patch.lastPermissionMode !== undefined
            ? { lastPermissionMode: patch.lastPermissionMode }
            : {}),
          ...(needsLocalDirPermissionFallback && patch.lastPermissionModeForDir !== undefined
            ? { lastPermissionModeForDir: patch.lastPermissionModeForDir }
            : {}),
        };
        runtime.executorPrefsTouched.add(trimmed);
        runtime.cachedExecutorPrefs.set(
          trimmed,
          mergeExecutorComposerPrefs(runtime.cachedExecutorPrefs.get(trimmed), fallbackPatch, Date.now()),
        );
        await runtime.localCache.putExecutorComposerPrefs(originScope, trimmed, fallbackPatch);
      }
    }
  } catch (err) {
    const code = err && typeof err === 'object' ? (err as { code?: unknown }).code : undefined;
    if (code === 'UNKNOWN_RPC') {
      const activeScope = runtime.activeScope ?? runtime.getCurrentScope();
      if (activeScope === originScope) {
        await runtime.localCache.putExecutorComposerPrefs(originScope, trimmed, patch);
      }
    }
  }
}

export function peekCachedThreadMessages(runtime: BrowserRuntimeContext, threadId: string): ThreadMessagesResponse | null {
  const cached = runtime.threadMessagesMemCache.get(threadId);
  if (!cached) return null;
  runtime.speculativeThreadKeys.delete(threadId);
  runtime.setMemThreadMessages(threadId, cached);
  if (runtime.activeScope) {
    void runtime.localCache.touchThreadAccess(runtime.activeScope, threadId);
  }
  return cached;
}

export async function getCachedThreadMessages(runtime: BrowserRuntimeContext, threadId: string): Promise<ThreadMessagesResponse | null> {
  const mem = runtime.facade.peekCachedThreadMessages(threadId);
  if (mem) return mem;

  const inFlight = runtime.inFlightLocalTranscriptReads.get(threadId);
  if (inFlight) {
    const startGen = runtime.scopeGeneration;
    const joined = await inFlight.catch(() => null);
    if (runtime.scopeGeneration !== startGen) return null;
    const warmed = runtime.facade.peekCachedThreadMessages(threadId);
    if (warmed) return warmed;
    if (joined?.missing) return null;
  }
  return (await readLocalTranscript(runtime, threadId, { speculative: false })).data;
}

export function hasUnopenedThreadPrefetch(runtime: BrowserRuntimeContext, threadId: string): boolean {
  return runtime.speculativeThreadKeys.has(threadId) && runtime.threadMessagesMemCache.has(threadId);
}

export function prefetchThreadMessages(runtime: BrowserRuntimeContext, threadId: string): Promise<boolean> {
  if (runtime.disposed || !threadId) return Promise.resolve(false);
  if (runtime.threadMessagesMemCache.has(threadId)) return Promise.resolve(true);
  const isWarm = () => runtime.threadMessagesMemCache.has(threadId);
  const reading = runtime.inFlightLocalTranscriptReads.get(threadId);
  if (reading) return reading.then(isWarm, () => false);
  const queued = runtime.queuedThreadPrefetches.get(threadId);
  if (queued) return queued.promise;
  if (!(runtime.activeScope ?? runtime.getCurrentScope())) return Promise.resolve(false);

  let resolve!: (warm: boolean) => void;
  const promise = new Promise<boolean>((r) => {
    resolve = r;
  });
  runtime.queuedThreadPrefetches.set(threadId, { promise, resolve });
  pumpThreadPrefetchQueue(runtime);
  while (runtime.queuedThreadPrefetches.size > THREAD_PREFETCH_MAX_QUEUED) {
    const oldest = runtime.queuedThreadPrefetches.entries().next().value;
    if (!oldest) break;
    runtime.queuedThreadPrefetches.delete(oldest[0]);
    oldest[1].resolve(false);
  }
  return promise;
}

function pumpThreadPrefetchQueue(runtime: BrowserRuntimeContext): void {
  while (runtime.activeThreadPrefetchReads < THREAD_PREFETCH_MAX_CONCURRENT) {
    const next = runtime.queuedThreadPrefetches.entries().next().value;
    if (!next) return;
    const [threadId, waiter] = next;
    runtime.queuedThreadPrefetches.delete(threadId);
    if (runtime.threadMessagesMemCache.has(threadId)) {
      waiter.resolve(true);
      continue;
    }
    runtime.activeThreadPrefetchReads += 1;
    void readLocalTranscript(runtime, threadId, { speculative: true })
      .then(
        () => runtime.threadMessagesMemCache.has(threadId),
        () => false,
      )
      .then((warm) => {
        runtime.activeThreadPrefetchReads -= 1;
        waiter.resolve(warm);
        pumpThreadPrefetchQueue(runtime);
      });
  }
}

function readLocalTranscript(runtime: BrowserRuntimeContext, threadId: string, opts: { speculative: boolean }): Promise<LocalTranscriptRead> {
  const inFlight = runtime.inFlightLocalTranscriptReads.get(threadId);
  if (inFlight) return inFlight;

  const scope = runtime.activeScope ?? runtime.getCurrentScope();
  if (!scope) return Promise.resolve({ data: null });
  const startGen = runtime.scopeGeneration;
  const startEpoch = runtime.localTranscriptReadEpoch;
  runtime.beginThreadOp(threadId);
  const startVer = runtime.threadMessagesLiveVersion.get(threadId) ?? 0;

  const discarded: LocalTranscriptRead = { data: null };
  let work: Promise<LocalTranscriptRead> | null = null;
  work = (async () => {
    try {
      const entry = await runtime.localCache.getThreadMessages(scope, threadId, {
        touchAccess: !opts.speculative,
      });
      if (runtime.scopeGeneration !== startGen || runtime.activeScope !== scope) return discarded;
      if (!entry) return { data: null, missing: true };
      if (runtime.localTranscriptReadEpoch !== startEpoch) return discarded;
      if ((runtime.threadMessagesLiveVersion.get(threadId) ?? 0) !== startVer) return discarded;
      if (runtime.threadMessagesMemCache.has(threadId)) {
        return { data: runtime.threadMessagesMemCache.get(threadId) ?? null };
      }
      const sanitized = boundThreadMessagesResponse(entry.data, DEFAULT_MAX_MESSAGES_PER_THREAD);
      if (opts.speculative) {
        if (!setSpeculativeThreadMessages(runtime, threadId, sanitized)) return discarded;
      } else {
        runtime.speculativeThreadKeys.delete(threadId);
        runtime.setMemThreadMessages(threadId, sanitized);
      }
      runtime.lastPersistedThreadMessagesFp.set(
        threadId,
        computeThreadMessagesFingerprint(sanitized),
      );
      return { data: sanitized };
    } finally {
      if (runtime.inFlightLocalTranscriptReads.get(threadId) === work) {
        runtime.inFlightLocalTranscriptReads.delete(threadId);
      }
      if (runtime.scopeGeneration === startGen) {
        runtime.endThreadOp(threadId);
      }
    }
  })();
  runtime.inFlightLocalTranscriptReads.set(threadId, work);
  return work;
}

export async function flushCache(runtime: BrowserRuntimeContext): Promise<void> {
  await runtime.localCache.flushPendingWrites(runtime.activeScope ?? undefined);
}
