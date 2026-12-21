import type { AuthRegion } from '@cindy/auth-client';
import type { HistoryWorkPatch } from '../../historyView';
import type { ModelNameInvalidationGenerations } from '../../modelNameCache';
import type { PendingThreadCreation } from '../../pendingThreadCreation';
import type { InFlightPrRefsPrewarm, PrewarmedPrRefsEntry } from './projects';
import type { InFlightUsageRead } from './runners';
import type { ProviderUsageDeviceRead } from '../providerUsageRead';
import type { UsageOverview } from '../../providerUsage';
import type {
  AppStateResponse,
  RawMessage,
  RunnerDevice,
  RunnerMetaResponse,
  SchedulesResponse,
  SyncProvenance,
  ThreadInputProjection,
  ThreadMessagesResponse,
  ThreadsResponse,
  UnifiedSchedule,
  UnifiedThread,
} from '../../types';
import type { DeviceConfigSnapshot, DeviceConfigSyncStore } from '../deviceConfigStore';
import type { CachedAvatarMedia } from '../avatarCache';
import type {
  CacheInvalidationSnapshot,
  CachedExecutorComposerPrefs,
  CachedScopePrefs,
  ThreadsSnapshotStatus,
} from '../localCache';
import type { DecodedRemotePush } from '../remoteEvents';
import type { NaraRpcMethod, NaraRpcSchema } from '../rpcContract';
import type {
  AnswerPluginCallOutcome,
  NaraRuntime,
  NaraRuntimeEvent,
  RejoinDeviceResult,
} from '../runtimeContract';
import type { TabConnectionLeader, TabLeadershipState } from '../tabLeader';
import type { RpcCallOptions, RpcHandlerContext, TabSyncHub } from '../tabSyncHub';
import type { ThreadLiveStateStore } from '../threadLiveState';
import type { BrowserThreadAggregator } from '../threads';
import type {
  BrowserAuthPort,
  BrowserControllerPort,
  BrowserLocalCachePort,
  FollowerThumbFlight,
  InFlightListThreadsEntry,
  InFlightThreadMessageReadEntry,
  LatestRemoteController,
  LatestRemoteIssue,
  LocalTranscriptRead,
  OlderAnchorRevalidationEntry,
  PendingCreationOp,
  PendingRunnerPatch,
  PendingScopeActivation,
} from './helpers';

export interface RuntimeStateDeps {
  facade: NaraRuntime;
  auth: BrowserAuthPort;
  controller: BrowserControllerPort;
  aggregator: BrowserThreadAggregator;
  tabLeader: TabConnectionLeader;
  liveThreads: ThreadLiveStateStore;
  localCache: BrowserLocalCachePort;
  deviceConfigs: DeviceConfigSyncStore;
}

export function createRuntimeState(deps: RuntimeStateDeps) {
  const listeners = new Set<(event: NaraRuntimeEvent) => void>();
  let stateRef!: {
    tabLeader: TabConnectionLeader;
    tabHub: TabSyncHub<NaraRuntimeEvent, NaraRpcSchema>;
  };

  const emitLocal = (event: NaraRuntimeEvent): void => {
    for (const listener of [...listeners]) {
      try {
        listener(event);
      } catch {
      }
    }
  };

  const emit = (event: NaraRuntimeEvent): void => {
    emitLocal(event);
    if (
      stateRef.tabLeader.getState() === 'leader' &&
      event.type !== 'tab-leadership' &&
      event.type !== 'cache-hydrated'
    ) {
      stateRef.tabHub.broadcastEvent(event);
    }
  };

  const state = {
    ...deps,
    tabHub: null as unknown as TabSyncHub<NaraRuntimeEvent, NaraRpcSchema>,
    dispatchHubRpc: null as unknown as (
      method: string,
      args: unknown[],
      ctx: RpcHandlerContext,
    ) => Promise<unknown>,
    listeners,
    emitLocal,
    emit,
    dropLiveGenerations(deviceId?: string): void {
      const threadIds = deps.liveThreads.dropGenerations(deviceId);
      if (threadIds.length > 0) emit({ type: 'thread-live-generation-cleared', data: { threadIds } });
    },
    dropLiveGeneration(threadId: string): void {
      if (deps.liveThreads.dropGeneration(threadId)) {
        emit({ type: 'thread-live-generation-cleared', data: { threadIds: [threadId] } });
      }
    },
    getTabLeadership(): TabLeadershipState {
      return stateRef.tabLeader.getState();
    },
    leadershipTerm: 0,
    cachedRunners: [] as RunnerDevice[],
    cachedRunnersVersion: 0,
    cachedRunnersReplaceSeq: 0,
    cachedRunnersReplaceSeqByLeader: new Map<string, number>(),
    pendingRunnerPatches: new Map<string, Map<string, PendingRunnerPatch>>(),
    mirroredAppState: null as AppStateResponse | null,
    mirroredAppStateLeaderTabId: null as string | null,
    mirroredDeviceConfigs: new Map<string, DeviceConfigSnapshot>(),
    mirroredPendingCreations: {} as Record<string, PendingThreadCreation>,
    pendingCreationsVersion: 0,
    pendingCreationsSnapshotSeq: 0,
    pendingCreationsSnapshotSeqByLeader: new Map<string, number>(),
    pendingCreationOps: new Map<string, Map<string, PendingCreationOp>>(),
    activeFullSyncCount: 0,
    scopeMismatchSyncInFlight: null as Promise<AppStateResponse | null> | null,
    pendingLeaderSyncTabId: null as string | null,
    deferredLeaderConfirm: null as { leaderTabId: string; overflowed: boolean } | null,
    overflowRecoveryLeaderTabId: null as string | null,
    overflowRecoveryRetryTimer: null as ReturnType<typeof setTimeout> | null,
    overflowRecoveryRetryAttempt: 0,
    overflowRecoverySyncInFlight: false,
    leaderConfigRetainers: new Map<string, () => void>(),
    promotionPromise: null as Promise<void> | null,
    activeLeaderOps: 0,
    leaderOpDrainWaiters: [] as Array<() => void>,
    remoteIssueSeq: 0,
    latestRemoteIssue: null as LatestRemoteIssue | null,
    remoteControllerSeq: 0,
    latestRemoteController: null as LatestRemoteController | null,
    activeScope: null as string | null,
    activeScopeModelNameGens: null as {
      scope: string;
      gens: ModelNameInvalidationGenerations;
    } | null,
    scopeGeneration: 0,
    scopeActivationSeq: 0,
    pendingScopeActivation: null as PendingScopeActivation | null,
    mediaScopeGeneration: 0,
    activeMediaScope: null as string | null,
    followerThumbInFlight: new Map<string, FollowerThumbFlight>(),
    inFlightAvatarCacheLoads: new Map<string, Promise<CachedAvatarMedia | null>>(),
    inFlightAvatarPersists: new Set<string>(),
    hydrationPromise: null as Promise<void> | null,
    hydratedStatuses: new Set<ThreadsSnapshotStatus>(),
    schedulesCacheByDevice: new Map<string, UnifiedSchedule[]>(),
    inFlightListSchedules: new Map<string, Promise<SchedulesResponse>>(),
    answerPluginCalls: new Map<string, Promise<AnswerPluginCallOutcome>>(),
    runnerMetaMemCache: new Map<string, RunnerMetaResponse>(),
    usageProviderLists: new Map<string, { providers: unknown[]; at: number }>(),
    usageProviderListGen: new Map<string, number>(),
    inFlightProviderUsageReads: new Map<string, InFlightUsageRead<ProviderUsageDeviceRead>>(),
    inFlightUsageOverviewReads: new Map<string, InFlightUsageRead<UsageOverview | null>>(),
    activeUsageReadControllers: new Set<AbortController>(),
    modelAutoRefreshGen: 0,
    modelAutoRefreshDeviceEpoch: new Map<string, number>(),
    modelAutoRefreshInFlight: new Map<string, Promise<void>>(),
    modelAutoRefreshNextAllowedAt: new Map<string, number>(),
    modelAutoRefreshObservedVersion: new Map<string, string>(),
    modelAutoRefreshObservedConnectable: new Map<string, boolean>(),
    modelAutoRefreshUnsupported: new Map<string, { epoch: number; appVersion: string | null }>(),
    prewarmedPrRefs: new Map<string, PrewarmedPrRefsEntry>(),
    inFlightPrRefsPrewarm: new Map<string, InFlightPrRefsPrewarm>(),
    runnerMetaLiveVersion: new Map<string, number>(),
    threadMessagesMemCache: new Map<string, ThreadMessagesResponse>(),
    threadMessagesLiveVersion: new Map<string, number>(),
    inFlightLocalTranscriptReads: new Map<string, Promise<LocalTranscriptRead>>(),
    queuedThreadPrefetches: new Map<
      string,
      { promise: Promise<boolean>; resolve: (warm: boolean) => void }
    >(),
    activeThreadPrefetchReads: 0,
    localTranscriptReadEpoch: 0,
    speculativeThreadKeys: new Set<string>(),
    cancelRecentThreadWarmup: null as (() => void) | null,
    lastPersistedSnapshotFp: new Map<string, string>(),
    lastPersistedRunnerMetaFp: new Map<string, string>(),
    lastPersistedThreadMessagesFp: new Map<string, string>(),
    cachedScopePrefs: null as CachedScopePrefs | null,
    scopePrefsTouched: false,
    cachedExecutorPrefs: new Map<string, CachedExecutorComposerPrefs>(),
    executorPrefsTouched: new Set<string>(),
    inFlightThreadSubscribes: new Map<string, Promise<void>>(),
    confirmedThreadSubscriptions: new Set<string>(),
    creationOnlySubscriptions: new Set<string>(),
    inFlightListThreads: new Map<string, InFlightListThreadsEntry>(),
    inFlightThreadMessageReads: new Map<string, InFlightThreadMessageReadEntry>(),
    renameEpoch: 0,
    deleteEpoch: 0,
    recentDeletes: new Map<string, number>(),
    recentRenames: new Map<string, { name: string; epoch: number }>(),
    inFlightRenames: new Set<string>(),
    threadMessagesFetchSeq: new Map<string, number>(),
    threadHistoryGeneration: new Map<string, number>(),
    historyViewUnsupportedExecutors: new Set<string>(),
    workDetailsCache: new Map<string, RawMessage[]>(),
    generatedImageRecoveryAt: new Map<string, number>(),
    validatedOlderAnchors: new Map<string, Map<string, OlderAnchorRevalidationEntry>>(),
    inFlightOlderRevalidations: new Set<string>(),
    pendingOfflineRevalidations: new Map<string, Map<string, OlderAnchorRevalidationEntry>>(),
    activeThreadOps: new Map<string, number>(),
    inFlightFetchCount: new Map<string, number>(),
    inFlightPushedMessages: new Map<string, RawMessage[]>(),
    inFlightTurnCostPatches: new Map<string, Map<string, Record<string, unknown>>>(),
    inFlightHistoryWorkPatches: new Map<string, HistoryWorkPatch[]>(),
    sessionModelPatchVersion: new Map<string, number>(),
    sessionModelHostFieldPatchVersion: new Map<string, Map<string, number>>(),
    sessionModelIntentPatchVersion: new Map<string, number>(),
    sessionModelMutationSeq: new Map<string, number>(),
    sessionModelFieldVersions: new Map<string, Map<string, { version: number; value: unknown }>>(),
    threadStopGeneration: new Map<string, number>(),
    pendingEnqueueClientIds: new Map<string, Set<string>>(),
    cancelledEnqueueClientIds: new Set<string>(),
    pendingTimedOutSteers: new Set<string>(),
    inFlightProjectionFetches: new Map<string, Promise<ThreadInputProjection | null>>(),
    initPromise: null as Promise<void> | null,
    authInvalidationGen: 0,
    hasCompletedInitialBootstrap: false,
    isRestoringSession: false,
    backgroundAuthRestorePromise: null as Promise<void> | null,
    backgroundAuthRetryTimer: null as ReturnType<typeof setTimeout> | null,
    backgroundAuthRetryAttempt: 0,
    disposed: false,
    restoreInvalidationSnapshot: null as CacheInvalidationSnapshot | null,
    invalidatedDuringRestore: new Set<string>(),
    invalidatedAllDuringRestore: false,
    flushListenersDispose: null as (() => void) | null,
    cacheInvalidationUnsub: null as (() => void) | null,
    prRefsInvalidationUnsub: null as (() => void) | null,
  };
  stateRef = state;
  return state;
}

export type RemoteHubEventMeta =
  | string
  | {
      fromLeaderTabId: string;
      hasAccountScope?: boolean;
      accountScope?: string | null;
      isReplay?: boolean;
    };

export type RunOrProxyOptions = Omit<RpcCallOptions, 'onLeaderResolved'> & {
  retryOnFailover?: boolean;
  shouldRetry?: () => boolean;
  onAttempt?: (provenance: SyncProvenance) => void;
  onLeaderId?: (leaderTabId: string | null) => void;
};

export interface RuntimeCoordinators {
  trackPendingEnqueue(threadId: string, clientId: string): () => void;
  clearValidatedAnchorsForDevice(deviceId: string): void;
  flushPendingOfflineRevalidationsForDevice(deviceId: string): void;
  clearConfirmedSubscriptionsForDevice(deviceId: string): void;
  releaseAllLeaderConfigRetainers(): void;
  subscribeThreadRemoteDeduped(threadId: string, opts?: { force?: boolean }): Promise<void>;
  resubscribeAllHubPeers(): void;
  handlePromotedToLeader(): Promise<void>;
  isFollowerProxy(): boolean;
  runTrackedLeaderOp<T>(fn: () => Promise<T>): Promise<T>;
  waitForActiveLeaderWorkToDrain(timeoutMs?: number): Promise<boolean>;
  requireThreadKey(threadId: string): { executorId: string; sessionId: string };
  runOrProxy<K extends NaraRpcMethod>(
    method: K,
    args: NaraRpcSchema[K]['args'],
    localFn: () => Promise<NaraRpcSchema[K]['result']>,
    opts?: RunOrProxyOptions,
  ): Promise<NaraRpcSchema[K]['result']>;
  syncFromLeader(reason: string, expectedLeaderTabId?: string | null): Promise<AppStateResponse | null>;
  triggerScopeMismatchSync(): void;
  clearOverflowRecoveryRetry(resetAttempt?: boolean): void;
  runOverflowRecoverySync(leaderTabId: string): Promise<void>;
  verifyPreUpgradeLeaderScope(
    startGen: number,
    startScope: string | null,
    expectedLeaderTabId: string | null,
    preRpcMirroredLeaderId: string | null,
    preRpcMirroredScope: string | null,
    hasLeaderChanged: () => boolean,
  ): Promise<boolean>;
  getPendingRunnerPatchesForLeader(leaderTabId: string | null): Map<string, PendingRunnerPatch>;
  handleRemoteHubEvent(ev: NaraRuntimeEvent, meta?: RemoteHubEventMeta): void;
  handleHubRpc(method: string, args: unknown[], ctx: RpcHandlerContext): Promise<unknown>;
  clearMediaCaches(): void;
  clearMemoryCaches(opts?: { preserveMediaCaches?: boolean }): void;
  wasRestoredScopeInvalidated(scope: string | null): boolean;
  getCurrentScope(): string | null;
  beginThreadOp(threadId: string): void;
  endThreadOp(threadId: string): void;
  setMemThreadMessages(threadId: string, data: ThreadMessagesResponse): void;
  discardUnopenedTranscripts(): void;
  discardUnopenedTranscriptOnHistoryRemoval(push: DecodedRemotePush): void;
  resetThreadPrefetchState(): void;
  persistThreadMessagesIfChanged(
    scope: string,
    startGen: number,
    threadId: string,
    bounded: ThreadMessagesResponse,
    opts?: { immediate?: boolean },
  ): void;
  activateScope(scope: string | null): Promise<boolean>;
  applyRemotePushToLocalCache(push: DecodedRemotePush, aggregatorChanged: boolean): void;
  buildCachedThreadsSnapshot(status: ThreadsSnapshotStatus): ThreadsResponse | null;
  applyPendingCreationPatchOnLeader(
    patch: Record<string, PendingThreadCreation | null>,
    senderTabId: string,
  ): void;
  clearBackgroundAuthRetry(resetAttempt?: boolean): void;
  scheduleBackgroundAuthRetry(): void;
  startBackgroundAuthRestore(
    expectedScope: string | null,
    snapshot: CacheInvalidationSnapshot | null,
  ): void;
  syncDraftCloudSocket(): void;
  getStateSnapshot(): AppStateResponse;
  logout(): Promise<void>;
  collectRenameOverrides(sinceEpoch: number): Map<string, string>;
  listThreadsForCaller(
    status: 'active' | 'archived' | undefined,
    limit: number | undefined,
    executorId: string | null | undefined,
    force: boolean | undefined,
    callerTabId: string,
    onlyRunnerIds?: readonly string[] | null,
  ): Promise<ThreadsResponse>;
  getThreadMessagesForCaller(
    threadId: string,
    limit: number | undefined,
    callerTabId: string,
  ): Promise<ThreadMessagesResponse>;
  clearWorkDetailsCacheForThread(threadId: string): void;
  wasMessageAccepted(
    executorId: string,
    sessionId: string,
    clientId: string,
    opts?: { steer?: boolean },
  ): Promise<boolean | 'retained'>;
  purgeRunnerThreadCaches(deviceId: string, scopeOverride?: string | null): void;
  purgeDeletedThreadCache(threadId: string, scopeOverride?: string | null): void;
  evictUnavailableThread(
    threadId: string,
    executorId: string,
    startScope?: string | null,
    startGen?: number,
  ): void;
  reconcileActiveThread(
    threadId: string,
    patch: { status: 'active'; archivedAt?: string | null; updatedAt?: number },
    startScope?: string | null,
    startGen?: number,
  ): void;
  rejoinDevice(
    expectedScope?: { region: AuthRegion; userId: string },
    opts?: { signal?: AbortSignal },
  ): Promise<RejoinDeviceResult>;
  deleteRunner(
    deviceId: string,
    expectedScope?: { region: AuthRegion; userId: string },
  ): Promise<{ deviceId: string; deleted: boolean }>;
  recordSessionModelFields(
    threadId: string,
    patch: Record<string, unknown>,
    opts?: { fromHost?: boolean },
  ): void;
  syncSessionModelFieldsFromRead(
    threadId: string,
    snapshot: Record<string, unknown> | null,
    startModelMutationSeq: number,
  ): void;
  mergeNewerModelFieldsIntoThread(
    thread: UnifiedThread,
    startModelMutationSeq: number,
  ): UnifiedThread;
  mergeNewerModelFieldsIntoSession(
    threadId: string,
    session: Record<string, unknown> | null,
    startModelMutationSeq: number,
  ): Record<string, unknown> | null;
  usageInvoke(signal?: AbortSignal): (deviceId: string, channel: string, args: unknown[]) => Promise<unknown>;
  invalidateUsageProviderList(deviceId: string): void;
}

export type BrowserRuntimeContext = ReturnType<typeof createRuntimeState> & RuntimeCoordinators;
