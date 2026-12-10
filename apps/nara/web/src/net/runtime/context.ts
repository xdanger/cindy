import type {
  LocalTranscriptRead,
  OlderAnchorRevalidationEntry,
  PendingRunnerPatch,
  PendingCreationOp,
  InFlightListThreadsEntry,
  InFlightThreadMessageReadEntry,
  LatestRemoteIssue,
  LatestRemoteController,
  PendingScopeActivation,
  FollowerThumbFlight,
} from './helpers';
import type { AuthRegion } from '@cindy/auth-client';
import type { BrowserAuth } from '../browserAuth';
import type { ModelNameInvalidationGenerations } from '../../modelNameCache';
import type { BrowserNaraController } from '../browserController';
import type { DeviceConfigSyncStore, DeviceConfigSnapshot } from '../deviceConfigStore';
import type {
  NaraLocalCache,
  CacheInvalidationSnapshot,
  CachedExecutorComposerPrefs,
  CachedScopePrefs,
  ThreadsSnapshotStatus,
} from '../localCache';
import type { TabConnectionLeader, TabLeadershipState } from '../tabLeader';
import type { TabSyncHub, RpcCallOptions, RpcHandlerContext } from '../tabSyncHub';
import type { NaraRpcMethod, NaraRpcSchema } from '../rpcContract';
import type { AnswerPluginCallOutcome, NaraRuntime, NaraRuntimeEvent } from '../runtimeContract';
import type { DecodedRemotePush } from '../remoteEvents';
import type { ThreadLiveStateStore } from '../threadLiveState';
import type { BrowserThreadAggregator } from '../threads';
import type { SettingsNavigationTarget } from '@cindy/maker-shared/settings-navigation';
import type { HistoryWorkPatch } from '../../historyView';
import type { PendingThreadCreation } from '../../pendingThreadCreation';
import type {
  AppStateResponse,
  RawMessage,
  RunnerDevice,
  RunnerMetaResponse,
  SchedulesResponse,
  ThreadInputProjection,
  ThreadMessagesResponse,
  UnifiedSchedule,
  UnifiedThread,
  SyncProvenance,
  ThreadsResponse,
} from '../../types';

export interface RuntimeCollaborators {
  readonly facade: NaraRuntime;
  readonly auth: BrowserAuth;
  readonly controller: BrowserNaraController;
  readonly aggregator: BrowserThreadAggregator;
  readonly tabLeader: TabConnectionLeader;
  readonly tabHub: TabSyncHub<NaraRuntimeEvent, NaraRpcSchema>;
  readonly dispatchHubRpc: (method: string, args: unknown[], ctx: RpcHandlerContext) => Promise<unknown>;
  readonly liveThreads: ThreadLiveStateStore;
  readonly localCache: NaraLocalCache;
  readonly deviceConfigs: DeviceConfigSyncStore;
  readonly listeners: Set<(event: NaraRuntimeEvent) => void>;
}

export interface RuntimeSyncState {
  leadershipTerm: number;
  cachedRunners: RunnerDevice[];
  cachedRunnersVersion: number;
  cachedRunnersReplaceSeq: number;
  readonly cachedRunnersReplaceSeqByLeader: Map<string, number>;
  readonly pendingRunnerPatches: Map<string, Map<string, PendingRunnerPatch>>;
  mirroredAppState: AppStateResponse | null;
  mirroredAppStateLeaderTabId: string | null;
  readonly mirroredDeviceConfigs: Map<string, DeviceConfigSnapshot>;
  mirroredPendingCreations: Record<string, PendingThreadCreation>;
  pendingCreationsVersion: number;
  pendingCreationsSnapshotSeq: number;
  readonly pendingCreationsSnapshotSeqByLeader: Map<string, number>;
  readonly pendingCreationOps: Map<string, Map<string, PendingCreationOp>>;
  activeFullSyncCount: number;
  scopeMismatchSyncInFlight: Promise<AppStateResponse | null> | null;
  pendingLeaderSyncTabId: string | null;
  deferredLeaderConfirm: { leaderTabId: string; overflowed: boolean } | null;
  overflowRecoveryLeaderTabId: string | null;
  overflowRecoveryRetryTimer: ReturnType<typeof setTimeout> | null;
  overflowRecoveryRetryAttempt: number;
  overflowRecoverySyncInFlight: boolean;
  readonly leaderConfigRetainers: Map<string, () => void>;
  promotionPromise: Promise<void> | null;
  activeLeaderOps: number;
  leaderOpDrainWaiters: Array<() => void>;
  remoteIssueSeq: number;
  latestRemoteIssue: LatestRemoteIssue | null;
  remoteControllerSeq: number;
  latestRemoteController: LatestRemoteController | null;
}

export interface RuntimeCacheState {
  activeScope: string | null;
  activeScopeModelNameGens: { scope: string; gens: ModelNameInvalidationGenerations } | null;
  scopeGeneration: number;
  scopeActivationSeq: number;
  pendingScopeActivation: PendingScopeActivation | null;
  mediaScopeGeneration: number;
  activeMediaScope: string | null;
  readonly followerThumbInFlight: Map<string, FollowerThumbFlight>;
  hydrationPromise: Promise<void> | null;
  readonly hydratedStatuses: Set<ThreadsSnapshotStatus>;
  readonly schedulesCacheByDevice: Map<string, UnifiedSchedule[]>;
  readonly inFlightListSchedules: Map<string, Promise<SchedulesResponse>>;
  readonly answerPluginCalls: Map<string, Promise<AnswerPluginCallOutcome>>;
  readonly runnerMetaMemCache: Map<string, RunnerMetaResponse>;
  readonly usageProviderLists: Map<string, { providers: unknown[]; at: number }>;
  readonly usageProviderListGen: Map<string, number>;
  readonly runnerMetaLiveVersion: Map<string, number>;
  readonly threadMessagesMemCache: Map<string, ThreadMessagesResponse>;
  readonly threadMessagesLiveVersion: Map<string, number>;
  readonly inFlightLocalTranscriptReads: Map<string, Promise<LocalTranscriptRead>>;
  readonly queuedThreadPrefetches: Map<string, { promise: Promise<boolean>; resolve: (warm: boolean) => void }>;
  activeThreadPrefetchReads: number;
  localTranscriptReadEpoch: number;
  readonly speculativeThreadKeys: Set<string>;
  cancelRecentThreadWarmup: (() => void) | null;
  readonly lastPersistedSnapshotFp: Map<string, string>;
  readonly lastPersistedRunnerMetaFp: Map<string, string>;
  readonly lastPersistedThreadMessagesFp: Map<string, string>;
  cachedScopePrefs: CachedScopePrefs | null;
  scopePrefsTouched: boolean;
  readonly cachedExecutorPrefs: Map<string, CachedExecutorComposerPrefs>;
  readonly executorPrefsTouched: Set<string>;
}

export interface RuntimeThreadState {
  readonly inFlightThreadSubscribes: Map<string, Promise<void>>;
  readonly confirmedThreadSubscriptions: Set<string>;
  readonly creationOnlySubscriptions: Set<string>;
  readonly inFlightListThreads: Map<string, InFlightListThreadsEntry>;
  readonly inFlightThreadMessageReads: Map<string, InFlightThreadMessageReadEntry>;
  renameEpoch: number;
  deleteEpoch: number;
  readonly recentDeletes: Map<string, number>;
  readonly recentRenames: Map<string, { name: string; epoch: number }>;
  readonly inFlightRenames: Set<string>;
  readonly threadMessagesFetchSeq: Map<string, number>;
  readonly threadHistoryGeneration: Map<string, number>;
  readonly historyViewUnsupportedExecutors: Set<string>;
  readonly workDetailsCache: Map<string, RawMessage[]>;
  readonly generatedImageRecoveryAt: Map<string, number>;
  readonly validatedOlderAnchors: Map<string, Map<string, OlderAnchorRevalidationEntry>>;
  readonly inFlightOlderRevalidations: Set<string>;
  readonly pendingOfflineRevalidations: Map<string, Map<string, OlderAnchorRevalidationEntry>>;
  readonly activeThreadOps: Map<string, number>;
  readonly inFlightFetchCount: Map<string, number>;
  readonly inFlightPushedMessages: Map<string, RawMessage[]>;
  readonly inFlightTurnCostPatches: Map<string, Map<string, Record<string, unknown>>>;
  readonly inFlightHistoryWorkPatches: Map<string, HistoryWorkPatch[]>;
}

export interface RuntimeInputAndModelState {
  readonly sessionModelPatchVersion: Map<string, number>;
  readonly sessionModelMutationSeq: Map<string, number>;
  readonly sessionModelFieldVersions: Map<string, Map<string, { version: number; value: unknown }>>;
  readonly threadStopGeneration: Map<string, number>;
  readonly pendingEnqueueClientIds: Map<string, Set<string>>;
  readonly cancelledEnqueueClientIds: Set<string>;
  readonly pendingTimedOutSteers: Set<string>;
  readonly inFlightProjectionFetches: Map<string, Promise<ThreadInputProjection | null>>;
}

export interface RuntimeAuthAndLifecycleState {
  initPromise: Promise<void> | null;
  authInvalidationGen: number;
  hasCompletedInitialBootstrap: boolean;
  isRestoringSession: boolean;
  backgroundAuthRestorePromise: Promise<void> | null;
  backgroundAuthRetryTimer: ReturnType<typeof setTimeout> | null;
  backgroundAuthRetryAttempt: number;
  disposed: boolean;
  restoreInvalidationSnapshot: CacheInvalidationSnapshot | null;
  readonly invalidatedDuringRestore: Set<string>;
  invalidatedAllDuringRestore: boolean;
  flushListenersDispose: (() => void) | null;
  cacheInvalidationUnsub: (() => void) | null;
}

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
  invokeOnThread<K extends NaraRpcMethod>(method: K, args: NaraRpcSchema[K]['args'], threadId: string, channel: string, buildPayload: (sessionId: string) => unknown[], opts?: {
      timeoutMs?: number;
      invokeTimeoutMs?: number;
      retryOnFailover?: boolean;
    }): Promise<NaraRpcSchema[K]['result']>;
  runOrProxy<K extends NaraRpcMethod>(method: K, args: NaraRpcSchema[K]['args'], localFn: () => Promise<NaraRpcSchema[K]['result']>, opts?: Omit<RpcCallOptions, 'onLeaderResolved'> & {
      retryOnFailover?: boolean;
      shouldRetry?: () => boolean;
      onAttempt?: (provenance: SyncProvenance) => void;
      onLeaderId?: (leaderTabId: string | null) => void;
    }): Promise<NaraRpcSchema[K]['result']>;
  syncFromLeader(reason: string, expectedLeaderTabId?: string | null): Promise<AppStateResponse | null>;
  triggerScopeMismatchSync(): void;
  clearOverflowRecoveryRetry(resetAttempt?: boolean): void;
  runOverflowRecoverySync(leaderTabId: string): Promise<void>;
  verifyPreUpgradeLeaderScope(startGen: number, startScope: string | null, expectedLeaderTabId: string | null, preRpcMirroredLeaderId: string | null, preRpcMirroredScope: string | null, hasLeaderChanged: () => boolean): Promise<boolean>;
  getPendingRunnerPatchesForLeader(leaderTabId: string | null): Map<string, PendingRunnerPatch>;
  handleRemoteHubEvent(ev: NaraRuntimeEvent, meta?: | string
      | {
          fromLeaderTabId: string;
          hasAccountScope?: boolean;
          accountScope?: string | null;
          isReplay?: boolean;
        }): void;
  createHubRpcDispatcher(): (
    method: string,
    args: unknown[],
    ctx: RpcHandlerContext,
  ) => Promise<unknown>;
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
  persistThreadMessagesIfChanged(scope: string, startGen: number, threadId: string, bounded: ThreadMessagesResponse, opts?: { immediate?: boolean }): void;
  activateScope(scope: string | null): Promise<boolean>;
  applyRemotePushToLocalCache(push: DecodedRemotePush, aggregatorChanged: boolean): void;
  buildCachedThreadsSnapshot(status: ThreadsSnapshotStatus): ThreadsResponse | null;
  emitLocal(event: NaraRuntimeEvent): void;
  emit(event: NaraRuntimeEvent): void;
  dropLiveGenerations(deviceId?: string): void;
  dropLiveGeneration(threadId: string): void;
  applyPendingCreationPatchOnLeader(patch: Record<string, PendingThreadCreation | null>, senderTabId: string): void;
  clearBackgroundAuthRetry(resetAttempt?: boolean): void;
  scheduleBackgroundAuthRetry(): void;
  startBackgroundAuthRestore(expectedScope: string | null, snapshot: CacheInvalidationSnapshot | null): void;
  syncDraftCloudSocket(): void;
  getTabLeadership(): TabLeadershipState;
  getStateSnapshot(): AppStateResponse;
  logout(): Promise<void>;
  getRunnerWorkdirs(deviceId: string): Promise<string[]>;
  collectRenameOverrides(sinceEpoch: number): Map<string, string>;
  listThreadsForCaller(status: 'active' | 'archived' | undefined, limit: number | undefined, executorId: string | null | undefined, force: boolean | undefined, callerTabId: string, onlyRunnerIds?: readonly string[] | null): Promise<ThreadsResponse>;
  getThreadMessagesForCaller(threadId: string, limit: number | undefined, callerTabId: string): Promise<ThreadMessagesResponse>;
  clearWorkDetailsCacheForThread(threadId: string): void;
  wasMessageAccepted(executorId: string, sessionId: string, clientId: string, opts?: { steer?: boolean }): Promise<boolean | 'retained'>;
  purgeRunnerThreadCaches(deviceId: string, scopeOverride?: string | null): void;
  purgeDeletedThreadCache(threadId: string, scopeOverride?: string | null): void;
  navigateDeviceSettings(target: SettingsNavigationTarget): Promise<unknown>;
  rejoinDevice(expectedScope?: {
      region: AuthRegion;
      userId: string;
    }, opts?: { signal?: AbortSignal }): Promise<{ agentNet: 'rejoined' | 'unavailable' }>;
  deleteRunner(deviceId: string, expectedScope?: { region: AuthRegion; userId: string }): Promise<{ deviceId: string; deleted: boolean }>;
  persistRunnerMetaCache(startGen: number, startScope: string | null, deviceId: string, result: RunnerMetaResponse, preserve: {
      workdirs: boolean;
      projectAliases: boolean;
      agents: boolean;
      providers: boolean;
      favorites: boolean;
      pluginEngines: boolean;
      remoteCatalogs: boolean;
    }): void;
  recordSessionModelFields(threadId: string, patch: Record<string, unknown>, opts?: { fromHost?: boolean }): void;
  syncSessionModelFieldsFromRead(threadId: string, snapshot: Record<string, unknown> | null, startModelMutationSeq: number): void;
  mergeNewerModelFieldsIntoThread(thread: UnifiedThread, startModelMutationSeq: number): UnifiedThread;
  mergeNewerModelFieldsIntoSession(threadId: string, session: Record<string, unknown> | null, startModelMutationSeq: number): Record<string, unknown> | null;
  usageInvoke(signal?: AbortSignal): (deviceId: string, channel: string, args: unknown[]) => Promise<unknown>;
  invalidateUsageProviderList(deviceId: string): void;
}

export type BrowserRuntimeContext = RuntimeCollaborators &
  RuntimeSyncState &
  RuntimeCacheState &
  RuntimeThreadState &
  RuntimeInputAndModelState &
  RuntimeAuthAndLifecycleState &
  RuntimeCoordinators;
