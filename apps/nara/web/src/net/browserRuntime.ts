import type { BrowserRuntimeContext } from './runtime/context';
import type {
  LocalTranscriptRead,
  BrowserNaraRuntimeOptions,
  OlderAnchorRevalidationEntry,
  PendingRunnerPatch,
  PendingCreationOp,
  InFlightListThreadsEntry,
  InFlightThreadMessageReadEntry,
  LatestRemoteIssue,
  LatestRemoteController,
  PendingScopeActivation,
  FollowerThumbFlight,
} from './runtime/helpers';
import type {
  SharedTaskHostCommand,
  DesktopVideoIceConfig,
  RemoteDesktopRequest,
  UnsentInputMutation,
} from '@cindy/device-link';
import type {
  PrDetailKind,
  PrDetails,
  PrIdentity,
  SessionDeleteTarget,
  TaskTagRequest,
  TaskTagResult,
} from '@cindy/maker-shared';
import type { OrcaCollaborationSettings, OrcaTeamWorker } from '@cindy/maker-shared/orca-team';
import type { AuthRegion, ProviderConfig, SocialProvider } from '@cindy/auth-client';
import type { NaraSerializedAttachment } from '../attachments';
import {
  QUEUE_MOVE_UNSUPPORTED_ERROR_CODE,
  resolveQueuedInputMoveTarget,
  type QueuedInputMoveDirection,
} from '../inputProjection';
import { BrowserAuth } from './browserAuth';
import {
  clearAllScopedModelNameCache,
  type ModelNameInvalidationGenerations,
} from '../modelNameCache';
import { clearAllScopedThreadProjectFilters } from '../threadFilters';
import { BrowserNaraController } from './browserController';
import {
  DeviceConfigSyncStore,
  extractVisibleWorkdirs,
  type ConfigDomain,
  type DeviceConfigSnapshot,
} from './deviceConfigStore';
import {
  NaraLocalCache,
  type CacheInvalidationSnapshot,
  type CachedComposerModelPref,
  type CachedExecutorComposerPrefs,
  type CachedLastViewedRoute,
  type CachedScopePrefs,
  type ExecutorComposerPrefsPatch,
  type ScopePrefsPatch,
  type ThreadsSnapshotStatus,
} from './localCache';
import { TabConnectionLeader, type TabLeadershipState } from './tabLeader';
import type { ProviderUsageDeviceRead } from './providerUsageRead';
import type { UsageOverview } from '../providerUsage';
import type { DeviceManageCommand, DeviceManageResult } from '../mcpSettings';
import type { TabSyncHub, RpcCallOptions, RpcHandlerContext } from './tabSyncHub';
import type { NaraRpcMethod, NaraRpcSchema } from './rpcContract';
import type {
  AnswerPluginCallOutcome,
  CloudAuthContext,
  NaraRuntime,
  NaraRuntimeEvent,
} from './runtimeContract';
import { getCurrentBuildVersion, getCurrentRuntimeVersion } from '../versionUpdate';
import { getOrCreateShellSingleton } from '../shellHost';
import { ThreadLiveStateStore, type ThreadLiveSnapshot } from './threadLiveState';
import { BrowserThreadAggregator } from './threads';
import type { ThreadPrEntry } from '../prStatus';
import type { RichCallRequest } from '@cindy/maker-shared/rich-answer';
import type { SettingsNavigationTarget } from '@cindy/maker-shared/settings-navigation';
import type { HistoryWorkPatch, HistoryWorkReference } from '../historyView';
import type { PendingThreadCreation } from '../pendingThreadCreation';
import type { ThreadModelRoute } from '../modelPickerPure';
import type {
  ListSlashCommandsParams,
  ListSlashCommandsResult,
  SlashCommandRange,
} from '../slashCommands';
import type {
  AppStateResponse,
  CreateThreadPayload,
  DeleteMessageResult,
  ForkThreadResult,
  MovedThreadProjectResult,
  OlderThreadMessagesResponse,
  OrcaCollabPolicyResult,
  OrcaCreateWorkerOptions,
  OrcaEnableTeamOptions,
  OrcaExecutionDeviceOption,
  OrcaTeamMutationResult,
  OrcaWorkerProjectContext,
  OrcaWorkerProjectInfo,
  OrcaWorkerProjectSupport,
  OrcaUpdateWorkerOptions,
  PendingSsoLogin,
  RawMessage,
  RunnerDevice,
  RunnerMetaResponse,
  RunnerProjectAliasesSnapshot,
  NaraProjectOrderSnapshot,
  RunnerDirectoryListing,
  RunnerProjectCatalog,
  RunnerProjectOption,
  SaveRunnerProjectInput,
  RunnerRemoteCatalogsResult,
  RunScheduleNowResult,
  ScheduleRunEntry,
  SchedulesResponse,
  SsoDiscovery,
  SwitchThreadModelPayload,
  SwitchThreadModelResult,
  ThreadInputProjection,
  ThreadMessagesResponse,
  ThreadMetaPatch,
  UnifiedSchedule,
  UnifiedThread,
  ThreadModelSwitchIntent,
  SyncProvenance,
  ThreadsResponse,
  WorktreeRemovalPreflight,
} from '../types';
import {
  bindAuthEvents,
  bindCacheInvalidation,
  bindControllerEvents,
  bindTabLeadershipEvents,
  bindWindowFlushAndAuthRetry,
  createRuntimeTabHub,
} from './runtime/wiring';
import * as leaderProxy from './runtime/leaderProxy';
import * as followerSync from './runtime/followerSync';
import * as rpcDispatch from './runtime/rpcDispatch';
import * as cacheSync from './runtime/cacheSync';
import * as authOps from './runtime/auth';
import * as threadOps from './runtime/threads';
import * as threadHistory from './runtime/threadHistory';
import * as threadFork from './runtime/threadFork';
import * as threadInput from './runtime/threadInput';
import * as mediaOps from './runtime/media';
import * as projectOps from './runtime/projects';
import * as scheduleOps from './runtime/schedules';
import * as runnerOps from './runtime/runners';
import * as modelSwitch from './runtime/modelSwitch';
import * as orcaOps from './runtime/orca';

export {
  extractVisibleWorkdirs,
  type CachedComposerModelPref,
  type CachedExecutorComposerPrefs,
  type CachedLastViewedRoute,
  type CachedScopePrefs,
  type ConfigDomain,
  type DeviceConfigSnapshot,
  type ExecutorComposerPrefsPatch,
  type ScopePrefsPatch,
  type ThreadLiveSnapshot,
};

export type { AnswerPluginCallOutcome, CloudAuthContext, NaraRuntime, NaraRuntimeEvent };

export {
  QUEUE_MOVE_UNSUPPORTED_ERROR_CODE,
  resolveQueuedInputMoveTarget,
  type QueuedInputMoveDirection,
};

export {
  attachmentInvokeTimeoutMs,
  buildQueuedMessagePayload,
  normalizeQueuedAgentKind,
  normalizeThreadModelSwitchIntent,
  shouldAcceptInputProjection,
  type BrowserNaraRuntimeOptions,
  type QueuedMessagePayload,
  type SupportedQueuedAgentKind,
} from './runtime/helpers';

export class BrowserNaraRuntime implements NaraRuntime {
  readonly auth: BrowserAuth = new BrowserAuth();
  readonly controller: BrowserNaraController = new BrowserNaraController(this.auth);
  readonly aggregator: BrowserThreadAggregator;
  readonly tabLeader: TabConnectionLeader;
  readonly tabHub: TabSyncHub<NaraRuntimeEvent, NaraRpcSchema>;
  private readonly dispatchHubRpc: (method: string, args: unknown[], ctx: RpcHandlerContext) => Promise<unknown>;
  readonly liveThreads: ThreadLiveStateStore = new ThreadLiveStateStore();
  readonly localCache: NaraLocalCache;
  readonly deviceConfigs: DeviceConfigSyncStore;
  private listeners: Set<(event: NaraRuntimeEvent) => void> = new Set();
  private leadershipTerm: number = 0;
  private cachedRunners: RunnerDevice[] = [];
  private cachedRunnersVersion: number = 0;
  private cachedRunnersReplaceSeq: number = 0;
  private readonly cachedRunnersReplaceSeqByLeader: Map<string, number> = new Map();
  private readonly pendingRunnerPatches: Map<string, Map<string, PendingRunnerPatch>> = new Map();
  private mirroredAppState: AppStateResponse | null = null;
  private mirroredAppStateLeaderTabId: string | null = null;
  private readonly mirroredDeviceConfigs: Map<string, DeviceConfigSnapshot> = new Map();
  private mirroredPendingCreations: Record<string, PendingThreadCreation> = {};
  private pendingCreationsVersion: number = 0;
  private pendingCreationsSnapshotSeq: number = 0;
  private readonly pendingCreationsSnapshotSeqByLeader: Map<string, number> = new Map();
  private readonly pendingCreationOps: Map<string, Map<string, PendingCreationOp>> = new Map();
  private activeFullSyncCount: number = 0;
  private scopeMismatchSyncInFlight: Promise<AppStateResponse | null> | null = null;
  private pendingLeaderSyncTabId: string | null = null;
  private deferredLeaderConfirm: { leaderTabId: string; overflowed: boolean } | null = null;
  private overflowRecoveryLeaderTabId: string | null = null;
  private overflowRecoveryRetryTimer: ReturnType<typeof setTimeout> | null = null;
  private overflowRecoveryRetryAttempt: number = 0;
  private overflowRecoverySyncInFlight: boolean = false;
  private readonly leaderConfigRetainers: Map<string, () => void> = new Map();
  private promotionPromise: Promise<void> | null = null;
  private activeLeaderOps: number = 0;
  private leaderOpDrainWaiters: Array<() => void> = [];
  private remoteIssueSeq: number = 0;
  private latestRemoteIssue: LatestRemoteIssue | null = null;
  private remoteControllerSeq: number = 0;
  private latestRemoteController: LatestRemoteController | null = null;
  private activeScope: string | null = null;
  private activeScopeModelNameGens: { scope: string; gens: ModelNameInvalidationGenerations } | null = null;
  private scopeGeneration: number = 0;
  private scopeActivationSeq: number = 0;
  private pendingScopeActivation: PendingScopeActivation | null = null;
  private mediaScopeGeneration: number = 0;
  private activeMediaScope: string | null = null;
  private readonly followerThumbInFlight: Map<string, FollowerThumbFlight> = new Map();
  private hydrationPromise: Promise<void> | null = null;
  private readonly hydratedStatuses: Set<ThreadsSnapshotStatus> = new Set();
  private readonly schedulesCacheByDevice: Map<string, UnifiedSchedule[]> = new Map();
  private readonly inFlightListSchedules: Map<string, Promise<SchedulesResponse>> = new Map();
  private readonly answerPluginCalls: Map<string, Promise<AnswerPluginCallOutcome>> = new Map();
  private readonly runnerMetaMemCache: Map<string, RunnerMetaResponse> = new Map();
  private readonly usageProviderLists: Map<string, { providers: unknown[]; at: number }> = new Map();
  private readonly usageProviderListGen: Map<string, number> = new Map();
  private readonly runnerMetaLiveVersion: Map<string, number> = new Map();
  private readonly threadMessagesMemCache: Map<string, ThreadMessagesResponse> = new Map();
  private readonly threadMessagesLiveVersion: Map<string, number> = new Map();
  private readonly inFlightLocalTranscriptReads: Map<string, Promise<LocalTranscriptRead>> = new Map();
  private readonly queuedThreadPrefetches: Map<string, { promise: Promise<boolean>; resolve: (warm: boolean) => void }> = new Map();
  private activeThreadPrefetchReads: number = 0;
  private localTranscriptReadEpoch: number = 0;
  private readonly speculativeThreadKeys: Set<string> = new Set();
  private cancelRecentThreadWarmup: (() => void) | null = null;
  private readonly lastPersistedSnapshotFp: Map<string, string> = new Map();
  private readonly lastPersistedRunnerMetaFp: Map<string, string> = new Map();
  private readonly lastPersistedThreadMessagesFp: Map<string, string> = new Map();
  private cachedScopePrefs: CachedScopePrefs | null = null;
  private scopePrefsTouched: boolean = false;
  private readonly cachedExecutorPrefs: Map<string, CachedExecutorComposerPrefs> = new Map();
  private readonly executorPrefsTouched: Set<string> = new Set();
  private readonly inFlightThreadSubscribes: Map<string, Promise<void>> = new Map();
  private readonly confirmedThreadSubscriptions: Set<string> = new Set();
  private readonly creationOnlySubscriptions: Set<string> = new Set();
  private readonly inFlightListThreads: Map<string, InFlightListThreadsEntry> = new Map();
  private readonly inFlightThreadMessageReads: Map<string, InFlightThreadMessageReadEntry> = new Map();
  private renameEpoch: number = 0;
  private deleteEpoch: number = 0;
  private readonly recentDeletes: Map<string, number> = new Map();
  private readonly recentRenames: Map<string, { name: string; epoch: number }> = new Map();
  private readonly inFlightRenames: Set<string> = new Set();
  private readonly threadMessagesFetchSeq: Map<string, number> = new Map();
  private readonly threadHistoryGeneration: Map<string, number> = new Map();
  private readonly historyViewUnsupportedExecutors: Set<string> = new Set();
  private readonly workDetailsCache: Map<string, RawMessage[]> = new Map();
  private readonly generatedImageRecoveryAt: Map<string, number> = new Map();
  private readonly validatedOlderAnchors: Map<string, Map<string, OlderAnchorRevalidationEntry>> = new Map();
  private readonly inFlightOlderRevalidations: Set<string> = new Set();
  private readonly pendingOfflineRevalidations: Map<string, Map<string, OlderAnchorRevalidationEntry>> = new Map();
  private readonly activeThreadOps: Map<string, number> = new Map();
  private readonly inFlightFetchCount: Map<string, number> = new Map();
  private readonly inFlightPushedMessages: Map<string, RawMessage[]> = new Map();
  private readonly inFlightTurnCostPatches: Map<string, Map<string, Record<string, unknown>>> = new Map();
  private readonly inFlightHistoryWorkPatches: Map<string, HistoryWorkPatch[]> = new Map();
  private readonly sessionModelPatchVersion: Map<string, number> = new Map();
  private readonly sessionModelMutationSeq: Map<string, number> = new Map();
  private readonly sessionModelFieldVersions: Map<string, Map<string, { version: number; value: unknown }>> = new Map();
  private readonly threadStopGeneration: Map<string, number> = new Map();
  private readonly pendingEnqueueClientIds: Map<string, Set<string>> = new Map();
  private readonly cancelledEnqueueClientIds: Set<string> = new Set();
  private readonly pendingTimedOutSteers: Set<string> = new Set();
  private readonly inFlightProjectionFetches: Map<string, Promise<ThreadInputProjection | null>> = new Map();
  private initPromise: Promise<void> | null = null;
  private authInvalidationGen: number = 0;
  private hasCompletedInitialBootstrap: boolean = false;
  private isRestoringSession: boolean = false;
  private backgroundAuthRestorePromise: Promise<void> | null = null;
  private backgroundAuthRetryTimer: ReturnType<typeof setTimeout> | null = null;
  private backgroundAuthRetryAttempt: number = 0;
  private disposed: boolean = false;
  private restoreInvalidationSnapshot: CacheInvalidationSnapshot | null = null;
  private readonly invalidatedDuringRestore: Set<string> = new Set();
  private invalidatedAllDuringRestore: boolean = false;
  private flushListenersDispose: (() => void) | null = null;
  private cacheInvalidationUnsub: (() => void) | null = null;
  private readonly runtimeContext: BrowserRuntimeContext;

  constructor(opts: BrowserNaraRuntimeOptions = {}) {
    this.runtimeContext = this.createRuntimeContext();
    this.tabLeader =
      opts.tabLeader ??
      new TabConnectionLeader({
        buildVersion: getCurrentBuildVersion(),
        runtimeVersion: getCurrentRuntimeVersion(),
        beforeUpgradeYield: () => this.waitForActiveLeaderWorkToDrain(),
      });
    this.localCache = opts.localCache ?? new NaraLocalCache();
    this.deviceConfigs = new DeviceConfigSyncStore({
      invoke: (deviceId, channel, args) => this.controller.invoke(deviceId, channel, args),
      listRunners: () =>
        typeof this.controller.listDevices === 'function'
          ? this.controller.listDevices().catch(() => [])
          : Promise.resolve([]),
      getCachedRunners: () => this.cachedRunners,
      getScopeGeneration: () => this.scopeGeneration,
      recordLog: (level, message) => this.controller.recordLog(level, message),
      onMetaUpdated: (deviceId, meta, preserve) => {
        const startGen = this.scopeGeneration;
        const startScope = this.activeScope ?? this.getCurrentScope();
        this.persistRunnerMetaCache(startGen, startScope, deviceId, meta, preserve);
      },
      onChanged: (deviceId, domains) => {
        this.emit({
          type: 'device-config',
          data: { deviceId, domains, snapshot: this.deviceConfigs.getSnapshot(deviceId) },
        });
      },
      isDeviceVisible: (deviceId) => this.tabHub.isAnyConfigRetainerVisible(deviceId),
    });
    this.aggregator = new BrowserThreadAggregator(this.controller, undefined, {
      readProjectAliases: (deviceId, readOpts) =>
        this.deviceConfigs.fetchProjectAliasesForSync(deviceId, readOpts),
      peekProjectAliases: (deviceId) => this.deviceConfigs.peekProjectAliases(deviceId),
    });
    this.dispatchHubRpc = this.createHubRpcDispatcher();
    this.tabHub = createRuntimeTabHub(this.runtimeContext, opts);

    clearAllScopedThreadProjectFilters(undefined, { onlyIfStale: true });
    clearAllScopedModelNameCache(undefined, { onlyIfStale: true });
    this.cacheInvalidationUnsub = bindCacheInvalidation(this.runtimeContext);
    bindWindowFlushAndAuthRetry(this.runtimeContext);
    bindTabLeadershipEvents(this.runtimeContext);
    bindAuthEvents(this.runtimeContext);
    bindControllerEvents(this.runtimeContext);
  }

  private createRuntimeContext(): BrowserRuntimeContext {
    const self = this;
    return {
      facade: self,
      get auth() { return self.auth; },
      get controller() { return self.controller; },
      get aggregator() { return self.aggregator; },
      get tabLeader() { return self.tabLeader; },
      get tabHub() { return self.tabHub; },
      get dispatchHubRpc() { return self.dispatchHubRpc; },
      get liveThreads() { return self.liveThreads; },
      get localCache() { return self.localCache; },
      get deviceConfigs() { return self.deviceConfigs; },
      get listeners() { return self.listeners; },
      get leadershipTerm() { return self.leadershipTerm; },
      set leadershipTerm(value) { self.leadershipTerm = value; },
      get cachedRunners() { return self.cachedRunners; },
      set cachedRunners(value) { self.cachedRunners = value; },
      get cachedRunnersVersion() { return self.cachedRunnersVersion; },
      set cachedRunnersVersion(value) { self.cachedRunnersVersion = value; },
      get cachedRunnersReplaceSeq() { return self.cachedRunnersReplaceSeq; },
      set cachedRunnersReplaceSeq(value) { self.cachedRunnersReplaceSeq = value; },
      get cachedRunnersReplaceSeqByLeader() { return self.cachedRunnersReplaceSeqByLeader; },
      get pendingRunnerPatches() { return self.pendingRunnerPatches; },
      get mirroredAppState() { return self.mirroredAppState; },
      set mirroredAppState(value) { self.mirroredAppState = value; },
      get mirroredAppStateLeaderTabId() { return self.mirroredAppStateLeaderTabId; },
      set mirroredAppStateLeaderTabId(value) { self.mirroredAppStateLeaderTabId = value; },
      get mirroredDeviceConfigs() { return self.mirroredDeviceConfigs; },
      get mirroredPendingCreations() { return self.mirroredPendingCreations; },
      set mirroredPendingCreations(value) { self.mirroredPendingCreations = value; },
      get pendingCreationsVersion() { return self.pendingCreationsVersion; },
      set pendingCreationsVersion(value) { self.pendingCreationsVersion = value; },
      get pendingCreationsSnapshotSeq() { return self.pendingCreationsSnapshotSeq; },
      set pendingCreationsSnapshotSeq(value) { self.pendingCreationsSnapshotSeq = value; },
      get pendingCreationsSnapshotSeqByLeader() { return self.pendingCreationsSnapshotSeqByLeader; },
      get pendingCreationOps() { return self.pendingCreationOps; },
      get activeFullSyncCount() { return self.activeFullSyncCount; },
      set activeFullSyncCount(value) { self.activeFullSyncCount = value; },
      get scopeMismatchSyncInFlight() { return self.scopeMismatchSyncInFlight; },
      set scopeMismatchSyncInFlight(value) { self.scopeMismatchSyncInFlight = value; },
      get pendingLeaderSyncTabId() { return self.pendingLeaderSyncTabId; },
      set pendingLeaderSyncTabId(value) { self.pendingLeaderSyncTabId = value; },
      get deferredLeaderConfirm() { return self.deferredLeaderConfirm; },
      set deferredLeaderConfirm(value) { self.deferredLeaderConfirm = value; },
      get overflowRecoveryLeaderTabId() { return self.overflowRecoveryLeaderTabId; },
      set overflowRecoveryLeaderTabId(value) { self.overflowRecoveryLeaderTabId = value; },
      get overflowRecoveryRetryTimer() { return self.overflowRecoveryRetryTimer; },
      set overflowRecoveryRetryTimer(value) { self.overflowRecoveryRetryTimer = value; },
      get overflowRecoveryRetryAttempt() { return self.overflowRecoveryRetryAttempt; },
      set overflowRecoveryRetryAttempt(value) { self.overflowRecoveryRetryAttempt = value; },
      get overflowRecoverySyncInFlight() { return self.overflowRecoverySyncInFlight; },
      set overflowRecoverySyncInFlight(value) { self.overflowRecoverySyncInFlight = value; },
      get leaderConfigRetainers() { return self.leaderConfigRetainers; },
      get promotionPromise() { return self.promotionPromise; },
      set promotionPromise(value) { self.promotionPromise = value; },
      get activeLeaderOps() { return self.activeLeaderOps; },
      set activeLeaderOps(value) { self.activeLeaderOps = value; },
      get leaderOpDrainWaiters() { return self.leaderOpDrainWaiters; },
      set leaderOpDrainWaiters(value) { self.leaderOpDrainWaiters = value; },
      get remoteIssueSeq() { return self.remoteIssueSeq; },
      set remoteIssueSeq(value) { self.remoteIssueSeq = value; },
      get latestRemoteIssue() { return self.latestRemoteIssue; },
      set latestRemoteIssue(value) { self.latestRemoteIssue = value; },
      get remoteControllerSeq() { return self.remoteControllerSeq; },
      set remoteControllerSeq(value) { self.remoteControllerSeq = value; },
      get latestRemoteController() { return self.latestRemoteController; },
      set latestRemoteController(value) { self.latestRemoteController = value; },
      get activeScope() { return self.activeScope; },
      set activeScope(value) { self.activeScope = value; },
      get activeScopeModelNameGens() { return self.activeScopeModelNameGens; },
      set activeScopeModelNameGens(value) { self.activeScopeModelNameGens = value; },
      get scopeGeneration() { return self.scopeGeneration; },
      set scopeGeneration(value) { self.scopeGeneration = value; },
      get scopeActivationSeq() { return self.scopeActivationSeq; },
      set scopeActivationSeq(value) { self.scopeActivationSeq = value; },
      get pendingScopeActivation() { return self.pendingScopeActivation; },
      set pendingScopeActivation(value) { self.pendingScopeActivation = value; },
      get mediaScopeGeneration() { return self.mediaScopeGeneration; },
      set mediaScopeGeneration(value) { self.mediaScopeGeneration = value; },
      get activeMediaScope() { return self.activeMediaScope; },
      set activeMediaScope(value) { self.activeMediaScope = value; },
      get followerThumbInFlight() { return self.followerThumbInFlight; },
      get hydrationPromise() { return self.hydrationPromise; },
      set hydrationPromise(value) { self.hydrationPromise = value; },
      get hydratedStatuses() { return self.hydratedStatuses; },
      get schedulesCacheByDevice() { return self.schedulesCacheByDevice; },
      get inFlightListSchedules() { return self.inFlightListSchedules; },
      get answerPluginCalls() { return self.answerPluginCalls; },
      get runnerMetaMemCache() { return self.runnerMetaMemCache; },
      get usageProviderLists() { return self.usageProviderLists; },
      get usageProviderListGen() { return self.usageProviderListGen; },
      get runnerMetaLiveVersion() { return self.runnerMetaLiveVersion; },
      get threadMessagesMemCache() { return self.threadMessagesMemCache; },
      get threadMessagesLiveVersion() { return self.threadMessagesLiveVersion; },
      get inFlightLocalTranscriptReads() { return self.inFlightLocalTranscriptReads; },
      get queuedThreadPrefetches() { return self.queuedThreadPrefetches; },
      get activeThreadPrefetchReads() { return self.activeThreadPrefetchReads; },
      set activeThreadPrefetchReads(value) { self.activeThreadPrefetchReads = value; },
      get localTranscriptReadEpoch() { return self.localTranscriptReadEpoch; },
      set localTranscriptReadEpoch(value) { self.localTranscriptReadEpoch = value; },
      get speculativeThreadKeys() { return self.speculativeThreadKeys; },
      get cancelRecentThreadWarmup() { return self.cancelRecentThreadWarmup; },
      set cancelRecentThreadWarmup(value) { self.cancelRecentThreadWarmup = value; },
      get lastPersistedSnapshotFp() { return self.lastPersistedSnapshotFp; },
      get lastPersistedRunnerMetaFp() { return self.lastPersistedRunnerMetaFp; },
      get lastPersistedThreadMessagesFp() { return self.lastPersistedThreadMessagesFp; },
      get cachedScopePrefs() { return self.cachedScopePrefs; },
      set cachedScopePrefs(value) { self.cachedScopePrefs = value; },
      get scopePrefsTouched() { return self.scopePrefsTouched; },
      set scopePrefsTouched(value) { self.scopePrefsTouched = value; },
      get cachedExecutorPrefs() { return self.cachedExecutorPrefs; },
      get executorPrefsTouched() { return self.executorPrefsTouched; },
      get inFlightThreadSubscribes() { return self.inFlightThreadSubscribes; },
      get confirmedThreadSubscriptions() { return self.confirmedThreadSubscriptions; },
      get creationOnlySubscriptions() { return self.creationOnlySubscriptions; },
      get inFlightListThreads() { return self.inFlightListThreads; },
      get inFlightThreadMessageReads() { return self.inFlightThreadMessageReads; },
      get renameEpoch() { return self.renameEpoch; },
      set renameEpoch(value) { self.renameEpoch = value; },
      get deleteEpoch() { return self.deleteEpoch; },
      set deleteEpoch(value) { self.deleteEpoch = value; },
      get recentDeletes() { return self.recentDeletes; },
      get recentRenames() { return self.recentRenames; },
      get inFlightRenames() { return self.inFlightRenames; },
      get threadMessagesFetchSeq() { return self.threadMessagesFetchSeq; },
      get threadHistoryGeneration() { return self.threadHistoryGeneration; },
      get historyViewUnsupportedExecutors() { return self.historyViewUnsupportedExecutors; },
      get workDetailsCache() { return self.workDetailsCache; },
      get generatedImageRecoveryAt() { return self.generatedImageRecoveryAt; },
      get validatedOlderAnchors() { return self.validatedOlderAnchors; },
      get inFlightOlderRevalidations() { return self.inFlightOlderRevalidations; },
      get pendingOfflineRevalidations() { return self.pendingOfflineRevalidations; },
      get activeThreadOps() { return self.activeThreadOps; },
      get inFlightFetchCount() { return self.inFlightFetchCount; },
      get inFlightPushedMessages() { return self.inFlightPushedMessages; },
      get inFlightTurnCostPatches() { return self.inFlightTurnCostPatches; },
      get inFlightHistoryWorkPatches() { return self.inFlightHistoryWorkPatches; },
      get sessionModelPatchVersion() { return self.sessionModelPatchVersion; },
      get sessionModelMutationSeq() { return self.sessionModelMutationSeq; },
      get sessionModelFieldVersions() { return self.sessionModelFieldVersions; },
      get threadStopGeneration() { return self.threadStopGeneration; },
      get pendingEnqueueClientIds() { return self.pendingEnqueueClientIds; },
      get cancelledEnqueueClientIds() { return self.cancelledEnqueueClientIds; },
      get pendingTimedOutSteers() { return self.pendingTimedOutSteers; },
      get inFlightProjectionFetches() { return self.inFlightProjectionFetches; },
      get initPromise() { return self.initPromise; },
      set initPromise(value) { self.initPromise = value; },
      get authInvalidationGen() { return self.authInvalidationGen; },
      set authInvalidationGen(value) { self.authInvalidationGen = value; },
      get hasCompletedInitialBootstrap() { return self.hasCompletedInitialBootstrap; },
      set hasCompletedInitialBootstrap(value) { self.hasCompletedInitialBootstrap = value; },
      get isRestoringSession() { return self.isRestoringSession; },
      set isRestoringSession(value) { self.isRestoringSession = value; },
      get backgroundAuthRestorePromise() { return self.backgroundAuthRestorePromise; },
      set backgroundAuthRestorePromise(value) { self.backgroundAuthRestorePromise = value; },
      get backgroundAuthRetryTimer() { return self.backgroundAuthRetryTimer; },
      set backgroundAuthRetryTimer(value) { self.backgroundAuthRetryTimer = value; },
      get backgroundAuthRetryAttempt() { return self.backgroundAuthRetryAttempt; },
      set backgroundAuthRetryAttempt(value) { self.backgroundAuthRetryAttempt = value; },
      get disposed() { return self.disposed; },
      set disposed(value) { self.disposed = value; },
      get restoreInvalidationSnapshot() { return self.restoreInvalidationSnapshot; },
      set restoreInvalidationSnapshot(value) { self.restoreInvalidationSnapshot = value; },
      get invalidatedDuringRestore() { return self.invalidatedDuringRestore; },
      get invalidatedAllDuringRestore() { return self.invalidatedAllDuringRestore; },
      set invalidatedAllDuringRestore(value) { self.invalidatedAllDuringRestore = value; },
      get flushListenersDispose() { return self.flushListenersDispose; },
      set flushListenersDispose(value) { self.flushListenersDispose = value; },
      get cacheInvalidationUnsub() { return self.cacheInvalidationUnsub; },
      set cacheInvalidationUnsub(value) { self.cacheInvalidationUnsub = value; },
      trackPendingEnqueue: (threadId: string, clientId: string) => self.trackPendingEnqueue(threadId, clientId),
      clearValidatedAnchorsForDevice: (deviceId: string) => self.clearValidatedAnchorsForDevice(deviceId),
      flushPendingOfflineRevalidationsForDevice: (deviceId: string) => self.flushPendingOfflineRevalidationsForDevice(deviceId),
      clearConfirmedSubscriptionsForDevice: (deviceId: string) => self.clearConfirmedSubscriptionsForDevice(deviceId),
      releaseAllLeaderConfigRetainers: () => self.releaseAllLeaderConfigRetainers(),
      subscribeThreadRemoteDeduped: (threadId: string, opts?: { force?: boolean }) => self.subscribeThreadRemoteDeduped(threadId, opts),
      resubscribeAllHubPeers: () => self.resubscribeAllHubPeers(),
      handlePromotedToLeader: () => self.handlePromotedToLeader(),
      isFollowerProxy: () => self.isFollowerProxy(),
      runTrackedLeaderOp: <T>(fn: () => Promise<T>) => self.runTrackedLeaderOp<T>(fn),
      waitForActiveLeaderWorkToDrain: (timeoutMs?: number) => self.waitForActiveLeaderWorkToDrain(timeoutMs),
      requireThreadKey: (threadId: string) => self.requireThreadKey(threadId),
      invokeOnThread: <K extends NaraRpcMethod>(method: K, args: NaraRpcSchema[K]['args'], threadId: string, channel: string, buildPayload: (sessionId: string) => unknown[], opts?: {
      timeoutMs?: number;
      invokeTimeoutMs?: number;
      retryOnFailover?: boolean;
    }) => self.invokeOnThread<K>(method, args, threadId, channel, buildPayload, opts),
      runOrProxy: <K extends NaraRpcMethod>(method: K, args: NaraRpcSchema[K]['args'], localFn: () => Promise<NaraRpcSchema[K]['result']>, opts?: Omit<RpcCallOptions, 'onLeaderResolved'> & {
      retryOnFailover?: boolean;
      shouldRetry?: () => boolean;
      onAttempt?: (provenance: SyncProvenance) => void;
      onLeaderId?: (leaderTabId: string | null) => void;
    }) => self.runOrProxy<K>(method, args, localFn, opts),
      syncFromLeader: (reason: string, expectedLeaderTabId?: string | null) => self.syncFromLeader(reason, expectedLeaderTabId),
      triggerScopeMismatchSync: () => self.triggerScopeMismatchSync(),
      clearOverflowRecoveryRetry: (resetAttempt?: boolean) => self.clearOverflowRecoveryRetry(resetAttempt),
      runOverflowRecoverySync: (leaderTabId: string) => self.runOverflowRecoverySync(leaderTabId),
      verifyPreUpgradeLeaderScope: (startGen: number, startScope: string | null, expectedLeaderTabId: string | null, preRpcMirroredLeaderId: string | null, preRpcMirroredScope: string | null, hasLeaderChanged: () => boolean) => self.verifyPreUpgradeLeaderScope(startGen, startScope, expectedLeaderTabId, preRpcMirroredLeaderId, preRpcMirroredScope, hasLeaderChanged),
      getPendingRunnerPatchesForLeader: (leaderTabId: string | null) => self.getPendingRunnerPatchesForLeader(leaderTabId),
      handleRemoteHubEvent: (ev: NaraRuntimeEvent, meta?: | string
      | {
          fromLeaderTabId: string;
          hasAccountScope?: boolean;
          accountScope?: string | null;
          isReplay?: boolean;
        }) => self.handleRemoteHubEvent(ev, meta),
      createHubRpcDispatcher: () => self.createHubRpcDispatcher(),
      handleHubRpc: (method: string, args: unknown[], ctx: RpcHandlerContext) => self.handleHubRpc(method, args, ctx),
      clearMediaCaches: () => self.clearMediaCaches(),
      clearMemoryCaches: (opts?: { preserveMediaCaches?: boolean }) => self.clearMemoryCaches(opts),
      wasRestoredScopeInvalidated: (scope: string | null) => self.wasRestoredScopeInvalidated(scope),
      getCurrentScope: () => self.getCurrentScope(),
      beginThreadOp: (threadId: string) => self.beginThreadOp(threadId),
      endThreadOp: (threadId: string) => self.endThreadOp(threadId),
      setMemThreadMessages: (threadId: string, data: ThreadMessagesResponse) => self.setMemThreadMessages(threadId, data),
      discardUnopenedTranscripts: () => self.discardUnopenedTranscripts(),
      discardUnopenedTranscriptOnHistoryRemoval: (deviceId: string, channel: string, payload: unknown) => self.discardUnopenedTranscriptOnHistoryRemoval(deviceId, channel, payload),
      resetThreadPrefetchState: () => self.resetThreadPrefetchState(),
      persistThreadMessagesIfChanged: (scope: string, startGen: number, threadId: string, bounded: ThreadMessagesResponse, opts?: { immediate?: boolean }) => self.persistThreadMessagesIfChanged(scope, startGen, threadId, bounded, opts),
      activateScope: (scope: string | null) => self.activateScope(scope),
      applyRemotePushToLocalCache: (deviceId: string, channel: string, payload: unknown, aggregatorChanged: boolean) => self.applyRemotePushToLocalCache(deviceId, channel, payload, aggregatorChanged),
      buildCachedThreadsSnapshot: (status: ThreadsSnapshotStatus) => self.buildCachedThreadsSnapshot(status),
      emitLocal: (event: NaraRuntimeEvent) => self.emitLocal(event),
      emit: (event: NaraRuntimeEvent) => self.emit(event),
      dropLiveGenerations: (deviceId?: string) => self.dropLiveGenerations(deviceId),
      dropLiveGeneration: (threadId: string) => self.dropLiveGeneration(threadId),
      applyPendingCreationPatchOnLeader: (patch: Record<string, PendingThreadCreation | null>, senderTabId: string) => self.applyPendingCreationPatchOnLeader(patch, senderTabId),
      clearBackgroundAuthRetry: (resetAttempt?: boolean) => self.clearBackgroundAuthRetry(resetAttempt),
      scheduleBackgroundAuthRetry: () => self.scheduleBackgroundAuthRetry(),
      startBackgroundAuthRestore: (expectedScope: string | null, snapshot: CacheInvalidationSnapshot | null) => self.startBackgroundAuthRestore(expectedScope, snapshot),
      syncDraftCloudSocket: () => self.syncDraftCloudSocket(),
      getTabLeadership: () => self.getTabLeadership(),
      getStateSnapshot: () => self.getStateSnapshot(),
      logout: () => self.logout(),
      getRunnerWorkdirs: (deviceId: string) => self.getRunnerWorkdirs(deviceId),
      collectRenameOverrides: (sinceEpoch: number) => self.collectRenameOverrides(sinceEpoch),
      listThreadsForCaller: (status: 'active' | 'archived' | undefined, limit: number | undefined, executorId: string | null | undefined, force: boolean | undefined, callerTabId: string, onlyRunnerIds?: readonly string[] | null) => self.listThreadsForCaller(status, limit, executorId, force, callerTabId, onlyRunnerIds),
      getThreadMessagesForCaller: (threadId: string, limit: number | undefined, callerTabId: string) => self.getThreadMessagesForCaller(threadId, limit, callerTabId),
      clearWorkDetailsCacheForThread: (threadId: string) => self.clearWorkDetailsCacheForThread(threadId),
      wasMessageAccepted: (executorId: string, sessionId: string, clientId: string, opts?: { steer?: boolean }) => self.wasMessageAccepted(executorId, sessionId, clientId, opts),
      purgeRunnerThreadCaches: (deviceId: string, scopeOverride?: string | null) => self.purgeRunnerThreadCaches(deviceId, scopeOverride),
      purgeDeletedThreadCache: (threadId: string, scopeOverride?: string | null) => self.purgeDeletedThreadCache(threadId, scopeOverride),
      navigateDeviceSettings: (target: SettingsNavigationTarget) => self.navigateDeviceSettings(target),
      rejoinDevice: (expectedScope?: {
      region: AuthRegion;
      userId: string;
    }, opts?: { signal?: AbortSignal }) => self.rejoinDevice(expectedScope, opts),
      deleteRunner: (deviceId: string, expectedScope?: { region: AuthRegion; userId: string }) => self.deleteRunner(deviceId, expectedScope),
      persistRunnerMetaCache: (startGen: number, startScope: string | null, deviceId: string, result: RunnerMetaResponse, preserve: {
      workdirs: boolean;
      projectAliases: boolean;
      agents: boolean;
      providers: boolean;
      favorites: boolean;
      pluginEngines: boolean;
      remoteCatalogs: boolean;
    }) => self.persistRunnerMetaCache(startGen, startScope, deviceId, result, preserve),
      recordSessionModelFields: (threadId: string, patch: Record<string, unknown>, opts?: { fromHost?: boolean }) => self.recordSessionModelFields(threadId, patch, opts),
      syncSessionModelFieldsFromRead: (threadId: string, snapshot: Record<string, unknown> | null, startModelMutationSeq: number) => self.syncSessionModelFieldsFromRead(threadId, snapshot, startModelMutationSeq),
      mergeNewerModelFieldsIntoThread: (thread: UnifiedThread, startModelMutationSeq: number) => self.mergeNewerModelFieldsIntoThread(thread, startModelMutationSeq),
      mergeNewerModelFieldsIntoSession: (threadId: string, session: Record<string, unknown> | null, startModelMutationSeq: number) => self.mergeNewerModelFieldsIntoSession(threadId, session, startModelMutationSeq),
      usageInvoke: (signal?: AbortSignal) => self.usageInvoke(signal),
      invalidateUsageProviderList: (deviceId: string) => self.invalidateUsageProviderList(deviceId),
    };
  }

  private trackPendingEnqueue(threadId: string, clientId: string): () => void {
    return threadInput.trackPendingEnqueue(this.runtimeContext, threadId, clientId);
  }

  private clearValidatedAnchorsForDevice(deviceId: string): void {
    threadHistory.clearValidatedAnchorsForDevice(this.runtimeContext, deviceId);
  }

  private flushPendingOfflineRevalidationsForDevice(deviceId: string): void {
    threadHistory.flushPendingOfflineRevalidationsForDevice(this.runtimeContext, deviceId);
  }

  private clearConfirmedSubscriptionsForDevice(deviceId: string): void {
    leaderProxy.clearConfirmedSubscriptionsForDevice(this.runtimeContext, deviceId);
  }

  private releaseAllLeaderConfigRetainers(): void {
    leaderProxy.releaseAllLeaderConfigRetainers(this.runtimeContext);
  }

  private subscribeThreadRemoteDeduped(threadId: string, opts?: { force?: boolean }): Promise<void> {
    return leaderProxy.subscribeThreadRemoteDeduped(this.runtimeContext, threadId, opts);
  }

  private resubscribeAllHubPeers(): void {
    leaderProxy.resubscribeAllHubPeers(this.runtimeContext);
  }

  private handlePromotedToLeader(): Promise<void> {
    return leaderProxy.handlePromotedToLeader(this.runtimeContext);
  }

  private isFollowerProxy(): boolean {
    return leaderProxy.isFollowerProxy(this.runtimeContext);
  }

  private runTrackedLeaderOp<T>(fn: () => Promise<T>): Promise<T> {
    return leaderProxy.runTrackedLeaderOp<T>(this.runtimeContext, fn);
  }

  private waitForActiveLeaderWorkToDrain(timeoutMs = 15_000): Promise<boolean> {
    return leaderProxy.waitForActiveLeaderWorkToDrain(this.runtimeContext, timeoutMs);
  }

  private requireThreadKey(threadId: string): { executorId: string; sessionId: string } {
    return leaderProxy.requireThreadKey(this.runtimeContext, threadId);
  }

  private invokeOnThread<K extends NaraRpcMethod>(method: K, args: NaraRpcSchema[K]['args'], threadId: string, channel: string, buildPayload: (sessionId: string) => unknown[], opts?: {
      timeoutMs?: number;
      invokeTimeoutMs?: number;
      retryOnFailover?: boolean;
    }): Promise<NaraRpcSchema[K]['result']> {
    return leaderProxy.invokeOnThread<K>(this.runtimeContext, method, args, threadId, channel, buildPayload, opts);
  }

  private runOrProxy<K extends NaraRpcMethod>(method: K, args: NaraRpcSchema[K]['args'], localFn: () => Promise<NaraRpcSchema[K]['result']>, opts?: Omit<RpcCallOptions, 'onLeaderResolved'> & {
      retryOnFailover?: boolean;
      shouldRetry?: () => boolean;
      onAttempt?: (provenance: SyncProvenance) => void;
      onLeaderId?: (leaderTabId: string | null) => void;
    }): Promise<NaraRpcSchema[K]['result']> {
    return leaderProxy.runOrProxy<K>(this.runtimeContext, method, args, localFn, opts);
  }

  private syncFromLeader(reason: string, expectedLeaderTabId?: string | null): Promise<AppStateResponse | null> {
    return followerSync.syncFromLeader(this.runtimeContext, reason, expectedLeaderTabId);
  }

  private triggerScopeMismatchSync(): void {
    followerSync.triggerScopeMismatchSync(this.runtimeContext);
  }

  private clearOverflowRecoveryRetry(resetAttempt = false): void {
    followerSync.clearOverflowRecoveryRetry(this.runtimeContext, resetAttempt);
  }

  private runOverflowRecoverySync(leaderTabId: string): Promise<void> {
    return followerSync.runOverflowRecoverySync(this.runtimeContext, leaderTabId);
  }

  private verifyPreUpgradeLeaderScope(startGen: number, startScope: string | null, expectedLeaderTabId: string | null, preRpcMirroredLeaderId: string | null, preRpcMirroredScope: string | null, hasLeaderChanged: () => boolean): Promise<boolean> {
    return followerSync.verifyPreUpgradeLeaderScope(this.runtimeContext, startGen, startScope, expectedLeaderTabId, preRpcMirroredLeaderId, preRpcMirroredScope, hasLeaderChanged);
  }

  private getPendingRunnerPatchesForLeader(leaderTabId: string | null) {
    return followerSync.getPendingRunnerPatchesForLeader(this.runtimeContext, leaderTabId);
  }

  private handleRemoteHubEvent(ev: NaraRuntimeEvent, meta?:
      | string
      | {
          fromLeaderTabId: string;
          hasAccountScope?: boolean;
          accountScope?: string | null;
          isReplay?: boolean;
        }): void {
    followerSync.handleRemoteHubEvent(this.runtimeContext, ev, meta);
  }

  private createHubRpcDispatcher(): (
    method: string,
    args: unknown[],
    ctx: RpcHandlerContext,
  ) => Promise<unknown> {
    return rpcDispatch.createHubRpcDispatcher(this.runtimeContext);
  }

  private handleHubRpc(method: string, args: unknown[], ctx: RpcHandlerContext): Promise<unknown> {
    return rpcDispatch.handleHubRpc(this.runtimeContext, method, args, ctx);
  }

  private clearMediaCaches(): void {
    cacheSync.clearMediaCaches(this.runtimeContext);
  }

  private clearMemoryCaches(opts?: { preserveMediaCaches?: boolean }): void {
    cacheSync.clearMemoryCaches(this.runtimeContext, opts);
  }

  private wasRestoredScopeInvalidated(scope: string | null): boolean {
    return cacheSync.wasRestoredScopeInvalidated(this.runtimeContext, scope);
  }

  private getCurrentScope(): string | null {
    return cacheSync.getCurrentScope(this.runtimeContext);
  }

  private beginThreadOp(threadId: string): void {
    cacheSync.beginThreadOp(this.runtimeContext, threadId);
  }

  private endThreadOp(threadId: string): void {
    cacheSync.endThreadOp(this.runtimeContext, threadId);
  }

  private setMemThreadMessages(threadId: string, data: ThreadMessagesResponse): void {
    cacheSync.setMemThreadMessages(this.runtimeContext, threadId, data);
  }

  private discardUnopenedTranscripts(): void {
    cacheSync.discardUnopenedTranscripts(this.runtimeContext);
  }

  private discardUnopenedTranscriptOnHistoryRemoval(deviceId: string, channel: string, payload: unknown): void {
    cacheSync.discardUnopenedTranscriptOnHistoryRemoval(this.runtimeContext, deviceId, channel, payload);
  }

  private resetThreadPrefetchState(): void {
    cacheSync.resetThreadPrefetchState(this.runtimeContext);
  }

  private persistThreadMessagesIfChanged(scope: string, startGen: number, threadId: string, bounded: ThreadMessagesResponse, opts?: { immediate?: boolean }): void {
    cacheSync.persistThreadMessagesIfChanged(this.runtimeContext, scope, startGen, threadId, bounded, opts);
  }

  private activateScope(scope: string | null): Promise<boolean> {
    return cacheSync.activateScope(this.runtimeContext, scope);
  }

  private hydrateFromLocalCache(
    scope: string,
    gen: number,
    startRunnersReplaceSeq = this.cachedRunnersReplaceSeq,
    startDeleteEpoch = this.deleteEpoch,
  ): Promise<void> {
    return cacheSync.hydrateFromLocalCache(
      this.runtimeContext,
      scope,
      gen,
      startRunnersReplaceSeq,
      startDeleteEpoch,
    );
  }

  private applyRemotePushToLocalCache(deviceId: string, channel: string, payload: unknown, aggregatorChanged: boolean): void {
    cacheSync.applyRemotePushToLocalCache(this.runtimeContext, deviceId, channel, payload, aggregatorChanged);
  }

  private buildCachedThreadsSnapshot(status: ThreadsSnapshotStatus): ThreadsResponse | null {
    return cacheSync.buildCachedThreadsSnapshot(this.runtimeContext, status);
  }

  dispose(): void {
    this.disposed = true;
    this.resetThreadPrefetchState();
    this.clearBackgroundAuthRetry(true);
    this.releaseAllLeaderConfigRetainers();
    this.cacheInvalidationUnsub?.();
    this.cacheInvalidationUnsub = null;
    this.pendingLeaderSyncTabId = null;
    this.deferredLeaderConfirm = null;
    this.overflowRecoveryLeaderTabId = null;
    this.clearOverflowRecoveryRetry(true);
    this.mirroredAppStateLeaderTabId = null;
    this.flushListenersDispose?.();
    this.flushListenersDispose = null;
    this.tabHub.dispose();
    this.tabLeader.dispose();
    this.localCache.dispose();
  }

  onEvent(listener: (event: NaraRuntimeEvent) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private emitLocal(event: NaraRuntimeEvent): void {
    for (const listener of [...this.listeners]) {
      try {
        listener(event);
      } catch {
      }
    }
  }

  private emit(event: NaraRuntimeEvent): void {
    this.emitLocal(event);
    if (
      this.tabLeader.getState() === 'leader' &&
      event.type !== 'tab-leadership' &&
      event.type !== 'cache-hydrated'
    ) {
      this.tabHub.broadcastEvent(event);
    }
  }

  private dropLiveGenerations(deviceId?: string): void {
    const threadIds = this.liveThreads.dropGenerations(deviceId);
    if (threadIds.length > 0) this.emit({ type: 'thread-live-generation-cleared', data: { threadIds } });
  }

  private dropLiveGeneration(threadId: string): void {
    if (this.liveThreads.dropGeneration(threadId)) {
      this.emit({ type: 'thread-live-generation-cleared', data: { threadIds: [threadId] } });
    }
  }

  peekThreadLiveState(threadId: string): ThreadLiveSnapshot | null {
    return this.liveThreads.getSnapshot(threadId);
  }

  peekPendingCreations(): Record<string, PendingThreadCreation> {
    return { ...this.mirroredPendingCreations };
  }

  private applyPendingCreationPatchOnLeader(patch: Record<string, PendingThreadCreation | null>, senderTabId: string): void {
    followerSync.applyPendingCreationPatchOnLeader(this.runtimeContext, patch, senderTabId);
  }

  publishPendingCreationsPatch(patch: Record<string, PendingThreadCreation | null>): void {
    followerSync.publishPendingCreationsPatch(this.runtimeContext, patch);
  }

  private clearBackgroundAuthRetry(resetAttempt = false): void {
    authOps.clearBackgroundAuthRetry(this.runtimeContext, resetAttempt);
  }

  private scheduleBackgroundAuthRetry(): void {
    authOps.scheduleBackgroundAuthRetry(this.runtimeContext);
  }

  private startBackgroundAuthRestore(expectedScope: string | null, snapshot: CacheInvalidationSnapshot | null): void {
    authOps.startBackgroundAuthRestore(this.runtimeContext, expectedScope, snapshot);
  }

  bootstrap(): Promise<AppStateResponse> {
    return authOps.bootstrap(this.runtimeContext);
  }

  private syncDraftCloudSocket(): void {
    authOps.syncDraftCloudSocket(this.runtimeContext);
  }

  getTabLeadership(): TabLeadershipState {
    return this.tabLeader.getState();
  }

  getLeaderBuildVersion(): string | null {
    return this.tabLeader.getLeaderBuildVersion();
  }

  claimTabLeadership(): void {
    this.tabLeader.start();
    this.tabLeader.claim();
  }

  getCloudAuthContext(opts?: {
    forceRefresh?: boolean;
  }): Promise<CloudAuthContext | null> {
    return authOps.getCloudAuthContext(this.runtimeContext, opts);
  }

  getStateSnapshot(): AppStateResponse {
    return authOps.getStateSnapshot(this.runtimeContext);
  }

  setRegion(region: AuthRegion, opts?: { skipSessionRestore?: boolean }): Promise<AppStateResponse> {
    return authOps.setRegion(this.runtimeContext, region, opts);
  }

  getProviders(): Promise<ProviderConfig> {
    return authOps.getProviders(this.runtimeContext);
  }

  startSocial(provider: SocialProvider): Promise<PendingSsoLogin> {
    return authOps.startSocial(this.runtimeContext, provider);
  }

  discoverSso(org: string): Promise<SsoDiscovery> {
    return authOps.discoverSso(this.runtimeContext, org);
  }

  startSso(org: string, connectionId?: string, discovery?: SsoDiscovery): Promise<PendingSsoLogin> {
    return authOps.startSso(this.runtimeContext, org, connectionId, discovery);
  }

  getSsoStatus(loginId: string): Promise<PendingSsoLogin> {
    return authOps.getSsoStatus(this.runtimeContext, loginId);
  }

  requestCode(kind: 'email' | 'phone', identifier: string, captchaToken?: string): Promise<void> {
    return authOps.requestCode(this.runtimeContext, kind, identifier, captchaToken);
  }

  verifyCode(kind: 'email' | 'phone', identifier: string, code: string): Promise<PendingSsoLogin> {
    return authOps.verifyCode(this.runtimeContext, kind, identifier, code);
  }

  selectAccount(loginId: string, accountId: string): Promise<PendingSsoLogin> {
    return authOps.selectAccount(this.runtimeContext, loginId, accountId);
  }

  requestSsoCode(loginId: string): Promise<void> {
    return authOps.requestSsoCode(this.runtimeContext, loginId);
  }

  verifySsoCode(loginId: string, code: string): Promise<PendingSsoLogin> {
    return authOps.verifySsoCode(this.runtimeContext, loginId, code);
  }

  logout(): Promise<void> {
    return authOps.logout(this.runtimeContext);
  }

  getCachedThreads(status: ThreadsSnapshotStatus = 'active'): ThreadsResponse | null {
    return cacheSync.getCachedThreads(this.runtimeContext, status);
  }

  getLastScopePrefs(): CachedScopePrefs | null {
    return cacheSync.getLastScopePrefs(this.runtimeContext);
  }

  getLastExecutorComposerPrefs(deviceId: string): CachedExecutorComposerPrefs | null {
    return cacheSync.getLastExecutorComposerPrefs(this.runtimeContext, deviceId);
  }

  saveScopePrefs(patch: ScopePrefsPatch, expectedScope?: string | null): Promise<void> {
    return cacheSync.saveScopePrefs(this.runtimeContext, patch, expectedScope);
  }

  saveExecutorComposerPrefs(deviceId: string, patch: ExecutorComposerPrefsPatch, expectedScope?: string | null): Promise<void> {
    return cacheSync.saveExecutorComposerPrefs(this.runtimeContext, deviceId, patch, expectedScope);
  }

  peekCachedThreadMessages(threadId: string): ThreadMessagesResponse | null {
    return cacheSync.peekCachedThreadMessages(this.runtimeContext, threadId);
  }

  getCachedThreadMessages(threadId: string): Promise<ThreadMessagesResponse | null> {
    return cacheSync.getCachedThreadMessages(this.runtimeContext, threadId);
  }

  hasUnopenedThreadPrefetch(threadId: string): boolean {
    return cacheSync.hasUnopenedThreadPrefetch(this.runtimeContext, threadId);
  }

  prefetchThreadMessages(threadId: string): Promise<boolean> {
    return cacheSync.prefetchThreadMessages(this.runtimeContext, threadId);
  }

  peekCachedRunnerMeta(deviceId: string): RunnerMetaResponse | null {
    return runnerOps.peekCachedRunnerMeta(this.runtimeContext, deviceId);
  }

  getDeviceConfigSnapshot(deviceId: string): DeviceConfigSnapshot | null {
    return runnerOps.getDeviceConfigSnapshot(this.runtimeContext, deviceId);
  }

  retainDeviceConfig(deviceId: string): () => void {
    return runnerOps.retainDeviceConfig(this.runtimeContext, deviceId);
  }

  refreshRunnerPluginsForPicker(deviceId: string): Promise<void> {
    return runnerOps.refreshRunnerPluginsForPicker(this.runtimeContext, deviceId);
  }

  refreshRunnerPluginsIfStale(deviceId: string, maxAgeMs?: number): Promise<void> {
    return runnerOps.refreshRunnerPluginsIfStale(this.runtimeContext, deviceId, maxAgeMs);
  }

  peekCachedRunnerWorkdirs(deviceId: string): string[] | null {
    return runnerOps.peekCachedRunnerWorkdirs(this.runtimeContext, deviceId);
  }

  getRunnerWorkdirs(deviceId: string): Promise<string[]> {
    return runnerOps.getRunnerWorkdirs(this.runtimeContext, deviceId);
  }

  peekCachedRunnerProjectAliases(deviceId: string): RunnerProjectAliasesSnapshot | null {
    return runnerOps.peekCachedRunnerProjectAliases(this.runtimeContext, deviceId);
  }

  getRunnerProjectOrder(deviceId: string): Promise<NaraProjectOrderSnapshot | null> {
    return runnerOps.getRunnerProjectOrder(this.runtimeContext, deviceId);
  }

  getRunnerProjectAliases(deviceId: string): Promise<RunnerProjectAliasesSnapshot | null> {
    return runnerOps.getRunnerProjectAliases(this.runtimeContext, deviceId);
  }

  getCachedRunnerMeta(deviceId: string): Promise<RunnerMetaResponse | null> {
    return runnerOps.getCachedRunnerMeta(this.runtimeContext, deviceId);
  }

  flushCache(): Promise<void> {
    return cacheSync.flushCache(this.runtimeContext);
  }

  private collectRenameOverrides(sinceEpoch: number): Map<string, string> {
    return threadOps.collectRenameOverrides(this.runtimeContext, sinceEpoch);
  }

  listThreads(status: 'active' | 'archived' = 'active', limit = 80, executorId?: string | null, force = false, onlyRunnerIds?: readonly string[] | null): Promise<ThreadsResponse> {
    return threadOps.listThreads(this.runtimeContext, status, limit, executorId, force, onlyRunnerIds);
  }

  private listThreadsForCaller(status: 'active' | 'archived' = 'active', limit = 80, executorId: string | null | undefined, force = false, callerTabId: string, onlyRunnerIds?: readonly string[] | null): Promise<ThreadsResponse> {
    return threadOps.listThreadsForCaller(this.runtimeContext, status, limit, executorId, force, callerTabId, onlyRunnerIds);
  }

  createThread(payload: CreateThreadPayload): Promise<{ threadId: string | null; executorId: string; sessionId: string }> {
    return threadOps.createThread(this.runtimeContext, payload);
  }

  getThreadMessages(threadId: string, limit = 80): Promise<ThreadMessagesResponse> {
    return threadHistory.getThreadMessages(this.runtimeContext, threadId, limit);
  }

  private getThreadMessagesForCaller(threadId: string, limit = 80, callerTabId: string): Promise<ThreadMessagesResponse> {
    return threadHistory.getThreadMessagesForCaller(this.runtimeContext, threadId, limit, callerTabId);
  }

  loadOlderThreadMessages(threadId: string, opts: {
      beforeId?: string;
      beforeTs?: number;
      beforeRowid?: number;
      limit?: number;
      clearedAt?: number | null;
      cacheOnly?: boolean;
    }): Promise<OlderThreadMessagesResponse> {
    return threadHistory.loadOlderThreadMessages(this.runtimeContext, threadId, opts);
  }

  private clearWorkDetailsCacheForThread(threadId: string): void {
    threadHistory.clearWorkDetailsCacheForThread(this.runtimeContext, threadId);
  }

  loadThreadWorkDetails(threadId: string, ref: HistoryWorkReference & { revision?: string }, opts?: { signal?: AbortSignal; after?: string }): Promise<{ messages: RawMessage[]; complete: boolean; nextCursor?: string | null }> {
    return threadHistory.loadThreadWorkDetails(this.runtimeContext, threadId, ref, opts);
  }

  unsubscribeThread(threadId: string): Promise<void> {
    return threadOps.unsubscribeThread(this.runtimeContext, threadId);
  }

  subscribeThread(threadId: string, previousThreadId?: string | null): Promise<void> {
    return threadOps.subscribeThread(this.runtimeContext, threadId, previousThreadId);
  }

  private wasMessageAccepted(executorId: string, sessionId: string, clientId: string, opts?: { steer?: boolean }): Promise<boolean | 'retained'> {
    return threadInput.wasMessageAccepted(this.runtimeContext, executorId, sessionId, clientId, opts);
  }

  getThreadInputProjection(threadId: string): Promise<ThreadInputProjection | null> {
    return threadInput.getThreadInputProjection(this.runtimeContext, threadId);
  }

  sendMessage(threadId: string, text: string, mode: 'send' | 'steer' | 'enqueue' = 'send', attachments: readonly NaraSerializedAttachment[] = [], opts?: {
      clientId?: string;
      slashCommandRanges?: readonly SlashCommandRange[];
      uiLanguage?: string | null;
    }): Promise<ThreadInputProjection | null> {
    return threadInput.sendMessage(this.runtimeContext, threadId, text, mode, attachments, opts);
  }

  uploadAttachment(deviceId: string, file: File, opts?: { signal?: AbortSignal; onProgress?: (loadedBytes: number, totalBytes: number) => void }): Promise<NaraSerializedAttachment> {
    return mediaOps.uploadAttachment(this.runtimeContext, deviceId, file, opts);
  }

  discardUploadedAttachment(attachment: { path: string }): Promise<void> {
    return mediaOps.discardUploadedAttachment(this.runtimeContext, attachment);
  }

  fetchRemoteMedia(deviceId: string, url: string, opts?: {
      thumbnail?: boolean;
      sha256?: string;
      cacheVersion?: string;
      maxBytes?: number;
      requireBoundedPreflight?: boolean;
      signal?: AbortSignal;
    }): Promise<{ url: string; mimeType: string; size: number; revoke?: () => void; expiresAt?: number }> {
    return mediaOps.fetchRemoteMedia(this.runtimeContext, deviceId, url, opts);
  }

  abortThread(threadId: string): Promise<ThreadInputProjection | null> {
    return threadInput.abortThread(this.runtimeContext, threadId);
  }

  resumeThreadQueue(threadId: string): Promise<ThreadInputProjection | null> {
    return threadInput.resumeThreadQueue(this.runtimeContext, threadId);
  }

  retryThreadInputError(threadId: string, confirmedRecoveryClientId?: string | null): Promise<ThreadInputProjection | null> {
    return threadInput.retryThreadInputError(this.runtimeContext, threadId, confirmedRecoveryClientId);
  }

  clearThreadInputError(threadId: string): Promise<ThreadInputProjection | null> {
    return threadInput.clearThreadInputError(this.runtimeContext, threadId);
  }

  cancelThreadAutoContinue(threadId: string): Promise<ThreadInputProjection | null> {
    return threadInput.cancelThreadAutoContinue(this.runtimeContext, threadId);
  }

  removeQueuedInput(threadId: string, clientId: string): Promise<ThreadInputProjection | null> {
    return threadInput.removeQueuedInput(this.runtimeContext, threadId, clientId);
  }

  moveQueuedInput(threadId: string, clientId: string, anchorId: string, direction: QueuedInputMoveDirection): Promise<ThreadInputProjection | null> {
    return threadInput.moveQueuedInput(this.runtimeContext, threadId, clientId, anchorId, direction);
  }

  mutateUnsentInput(threadId: string, mutation: UnsentInputMutation): Promise<ThreadInputProjection | null> {
    return threadInput.mutateUnsentInput(this.runtimeContext, threadId, mutation);
  }

  setQueuedInputEditLock(threadId: string, clientId: string, locked: boolean): Promise<ThreadInputProjection | null> {
    return threadInput.setQueuedInputEditLock(this.runtimeContext, threadId, clientId, locked);
  }

  getQueuedInputReceipt(threadId: string, clientId: string, opts?: { hadEditLock?: boolean; sinceTimestamp?: number }): Promise<{
    state: 'removed' | 'accepted' | 'pending' | 'unknown';
    inputProjection: ThreadInputProjection | null;
  }> {
    return threadInput.getQueuedInputReceipt(this.runtimeContext, threadId, clientId, opts);
  }

  withdrawQueuedInput(threadId: string, clientId: string, opts?: { hadEditLock?: boolean }): Promise<{ removed: boolean; inputProjection: ThreadInputProjection | null }> {
    return threadInput.withdrawQueuedInput(this.runtimeContext, threadId, clientId, opts);
  }

  steerQueuedInput(threadId: string, item: {
      clientId: string;
      text: string;
      files?: readonly NaraSerializedAttachment[];
      slashCommandRanges?: readonly SlashCommandRange[];
      uiLanguage?: string | null;
    }): Promise<{ steered: boolean; inputProjection: ThreadInputProjection | null }> {
    return threadInput.steerQueuedInput(this.runtimeContext, threadId, item);
  }

  private purgeRunnerThreadCaches(deviceId: string, scopeOverride?: string | null): void {
    threadOps.purgeRunnerThreadCaches(this.runtimeContext, deviceId, scopeOverride);
  }

  private purgeDeletedThreadCache(threadId: string, scopeOverride?: string | null): void {
    threadOps.purgeDeletedThreadCache(this.runtimeContext, threadId, scopeOverride);
  }

  archiveThread(threadId: string, status: 'active' | 'archived' = 'archived', opts?: { discardWorktreeChanges?: true }): Promise<void> {
    return threadOps.archiveThread(this.runtimeContext, threadId, status, opts);
  }

  patchThreadMeta(threadId: string, patch: ThreadMetaPatch): Promise<Record<string, unknown> | null> {
    return threadOps.patchThreadMeta(this.runtimeContext, threadId, patch);
  }

  deleteThread(threadId: string, opts?: { deleteTarget?: SessionDeleteTarget }): Promise<void> {
    return threadOps.deleteThread(this.runtimeContext, threadId, opts);
  }

  forkThread(threadId: string, opts?: { messageClientId?: string; requestId?: string }): Promise<ForkThreadResult> {
    return threadFork.forkThread(this.runtimeContext, threadId, opts);
  }

  getMessagesAroundClientId(threadId: string, messageClientId: string, radius = 20): Promise<RawMessage[]> {
    return threadOps.getMessagesAroundClientId(this.runtimeContext, threadId, messageClientId, radius);
  }

  deleteMessage(threadId: string, messageClientId: string): Promise<DeleteMessageResult> {
    return threadOps.deleteMessage(this.runtimeContext, threadId, messageClientId);
  }

  regenerateThreadTitle(threadId: string): Promise<{ title: string | null }> {
    return threadOps.regenerateThreadTitle(this.runtimeContext, threadId);
  }

  getWorktreeRemovalPreview(threadId: string): Promise<WorktreeRemovalPreflight> {
    return threadOps.getWorktreeRemovalPreview(this.runtimeContext, threadId);
  }

  getThreadPrStatus(threadId: string, skipStatusFor: readonly string[] = [], signal?: AbortSignal): Promise<ThreadPrEntry[]> {
    return projectOps.getThreadPrStatus(this.runtimeContext, threadId, skipStatusFor, signal);
  }

  getPrDetails(threadId: string, ref: PrIdentity, kinds: readonly PrDetailKind[], refresh = false, headSha: string | null = null): Promise<PrDetails> {
    return projectOps.getPrDetails(this.runtimeContext, threadId, ref, kinds, refresh, headSha);
  }

  executeTaskTags(executorId: string, request: TaskTagRequest): Promise<TaskTagResult> {
    return projectOps.executeTaskTags(this.runtimeContext, executorId, request);
  }

  moveThreadToProject(threadId: string, workingDir: string | null): Promise<MovedThreadProjectResult> {
    return projectOps.moveThreadToProject(this.runtimeContext, threadId, workingDir);
  }

  getRunnerProjects(deviceId: string): Promise<RunnerProjectOption[]> {
    return projectOps.getRunnerProjects(this.runtimeContext, deviceId);
  }

  getRunnerProjectCatalog(deviceId: string): Promise<RunnerProjectCatalog> {
    return projectOps.getRunnerProjectCatalog(this.runtimeContext, deviceId);
  }

  saveRunnerProject(deviceId: string, input: SaveRunnerProjectInput): Promise<{ dir: string }> {
    return projectOps.saveRunnerProject(this.runtimeContext, deviceId, input);
  }

  removeRunnerProject(deviceId: string, dir: string): Promise<void> {
    return projectOps.removeRunnerProject(this.runtimeContext, deviceId, dir);
  }

  listRunnerDirectory(deviceId: string, path: string): Promise<RunnerDirectoryListing> {
    return projectOps.listRunnerDirectory(this.runtimeContext, deviceId, path);
  }

  createRunnerDirectory(deviceId: string, path: string): Promise<string> {
    return projectOps.createRunnerDirectory(this.runtimeContext, deviceId, path);
  }

  getRunnerProjectIconImage(deviceId: string, dir: string): Promise<string | null> {
    return projectOps.getRunnerProjectIconImage(this.runtimeContext, deviceId, dir);
  }

  invokeSharedTaskHost<T = unknown>(executorId: string, command: SharedTaskHostCommand): Promise<T> {
    return projectOps.invokeSharedTaskHost<T>(this.runtimeContext, executorId, command);
  }

  remoteDesktopRequest<T = unknown>(deviceId: string, request: RemoteDesktopRequest): Promise<T> {
    return projectOps.remoteDesktopRequest<T>(this.runtimeContext, deviceId, request);
  }

  remoteDesktopIce(deviceId: string): Promise<DesktopVideoIceConfig> {
    return projectOps.remoteDesktopIce(this.runtimeContext, deviceId);
  }

  navigateDeviceSettings(target: SettingsNavigationTarget): Promise<unknown> {
    return projectOps.navigateDeviceSettings(this.runtimeContext, target);
  }

  listSchedules(force = false, targetDeviceIds?: readonly string[] | null): Promise<SchedulesResponse> {
    return scheduleOps.listSchedules(this.runtimeContext, force, targetDeviceIds);
  }

  getSchedule(scheduleKey: string): Promise<UnifiedSchedule | null> {
    return scheduleOps.getSchedule(this.runtimeContext, scheduleKey);
  }

  getScheduleInflightCount(scheduleKey: string): Promise<number> {
    return scheduleOps.getScheduleInflightCount(this.runtimeContext, scheduleKey);
  }

  listScheduleRuns(scheduleKey: string, limit = 30): Promise<ScheduleRunEntry[]> {
    return scheduleOps.listScheduleRuns(this.runtimeContext, scheduleKey, limit);
  }

  callAnswerPlugin(threadId: string, request: RichCallRequest, receiptKey: string): Promise<AnswerPluginCallOutcome> {
    return scheduleOps.callAnswerPlugin(this.runtimeContext, threadId, request, receiptKey);
  }

  pauseSchedule(scheduleKey: string): Promise<void> {
    return scheduleOps.pauseSchedule(this.runtimeContext, scheduleKey);
  }

  resumeSchedule(scheduleKey: string): Promise<void> {
    return scheduleOps.resumeSchedule(this.runtimeContext, scheduleKey);
  }

  runScheduleNow(scheduleKey: string): Promise<RunScheduleNowResult> {
    return scheduleOps.runScheduleNow(this.runtimeContext, scheduleKey);
  }

  deleteSchedule(scheduleKey: string, target?: {
      source?: string | null;
      workingDir?: string | null;
      projectConfigId?: string | null;
    }): Promise<void> {
    return scheduleOps.deleteSchedule(this.runtimeContext, scheduleKey, target);
  }

  markScheduleRunsRead(scheduleKey: string): Promise<void> {
    return scheduleOps.markScheduleRunsRead(this.runtimeContext, scheduleKey);
  }

  clearThreadAttention(threadKey: string, stillViewing?: () => boolean): Promise<boolean> {
    return scheduleOps.clearThreadAttention(this.runtimeContext, threadKey, stillViewing);
  }

  listRunners(): Promise<{
    runners: RunnerDevice[];
    directoryConfirmed?: boolean;
    directoryComplete?: boolean;
    interruptedBySuspend?: boolean;
  }> {
    return runnerOps.listRunners(this.runtimeContext);
  }

  rejoinDevice(expectedScope?: {
      region: AuthRegion;
      userId: string;
    }, opts?: { signal?: AbortSignal }): Promise<{ agentNet: 'rejoined' | 'unavailable' }> {
    return runnerOps.rejoinDevice(this.runtimeContext, expectedScope, opts);
  }

  renameRunner(deviceId: string, name: string): Promise<{ deviceId: string; name: string }> {
    return runnerOps.renameRunner(this.runtimeContext, deviceId, name);
  }

  deleteRunner(deviceId: string, expectedScope?: { region: AuthRegion; userId: string }): Promise<{ deviceId: string; deleted: boolean }> {
    return runnerOps.deleteRunner(this.runtimeContext, deviceId, expectedScope);
  }

  private persistRunnerMetaCache(startGen: number, startScope: string | null, deviceId: string, result: RunnerMetaResponse, preserve: {
      workdirs: boolean;
      projectAliases: boolean;
      agents: boolean;
      providers: boolean;
      favorites: boolean;
      pluginEngines: boolean;
      remoteCatalogs: boolean;
    }): void {
    runnerOps.persistRunnerMetaCache(this.runtimeContext, startGen, startScope, deviceId, result, preserve);
  }

  getRunnerMeta(deviceId: string, opts?: { onlyStale?: boolean }): Promise<RunnerMetaResponse> {
    return runnerOps.getRunnerMeta(this.runtimeContext, deviceId, opts);
  }

  getRunnerRemoteCatalogs(deviceId: string): Promise<RunnerRemoteCatalogsResult> {
    return runnerOps.getRunnerRemoteCatalogs(this.runtimeContext, deviceId);
  }

  listSlashCommands(params: ListSlashCommandsParams): Promise<ListSlashCommandsResult> {
    return runnerOps.listSlashCommands(this.runtimeContext, params);
  }

  resolveInteraction(executorId: string, requestId: string, decision: unknown): Promise<void> {
    return runnerOps.resolveInteraction(this.runtimeContext, executorId, requestId, decision);
  }

  getThreadModelSwitchIntent(threadId: string): Promise<ThreadModelSwitchIntent | null> {
    return modelSwitch.getThreadModelSwitchIntent(this.runtimeContext, threadId);
  }

  private recordSessionModelFields(threadId: string, patch: Record<string, unknown>, opts?: { fromHost?: boolean }): void {
    modelSwitch.recordSessionModelFields(this.runtimeContext, threadId, patch, opts);
  }

  private syncSessionModelFieldsFromRead(threadId: string, snapshot: Record<string, unknown> | null, startModelMutationSeq: number): void {
    modelSwitch.syncSessionModelFieldsFromRead(this.runtimeContext, threadId, snapshot, startModelMutationSeq);
  }

  private mergeNewerModelFieldsIntoThread(thread: UnifiedThread, startModelMutationSeq: number): UnifiedThread {
    return modelSwitch.mergeNewerModelFieldsIntoThread(this.runtimeContext, thread, startModelMutationSeq);
  }

  private mergeNewerModelFieldsIntoSession(threadId: string, session: Record<string, unknown> | null, startModelMutationSeq: number): Record<string, unknown> | null {
    return modelSwitch.mergeNewerModelFieldsIntoSession(this.runtimeContext, threadId, session, startModelMutationSeq);
  }

  setThreadPermissionMode(threadId: string, mode: string): Promise<{ hostPatchedDuringSwitch: boolean }> {
    return modelSwitch.setThreadPermissionMode(this.runtimeContext, threadId, mode);
  }

  switchThreadModel(threadId: string, payload: SwitchThreadModelPayload, opts?: {
      current?: ThreadModelRoute;
      pendingIntent?: ThreadModelSwitchIntent | null;
    }): Promise<SwitchThreadModelResult> {
    return modelSwitch.switchThreadModel(this.runtimeContext, threadId, payload, opts);
  }

  listOrcaWorkers(leadThreadId: string): Promise<OrcaTeamWorker[]> {
    return orcaOps.listOrcaWorkers(this.runtimeContext, leadThreadId);
  }

  getOrcaLeadByWorkerThread(workerThreadId: string): Promise<string | null> {
    return orcaOps.getOrcaLeadByWorkerThread(this.runtimeContext, workerThreadId);
  }

  readProviderUsage(deviceId: string, signal?: AbortSignal): Promise<ProviderUsageDeviceRead> {
    return runnerOps.readProviderUsage(this.runtimeContext, deviceId, signal);
  }

  private usageInvoke(signal?: AbortSignal): (deviceId: string, channel: string, args: unknown[]) => Promise<unknown> {
    return runnerOps.usageInvoke(this.runtimeContext, signal);
  }

  private invalidateUsageProviderList(deviceId: string): void {
    runnerOps.invalidateUsageProviderList(this.runtimeContext, deviceId);
  }

  readUsageOverview(deviceId: string, signal?: AbortSignal): Promise<UsageOverview | null> {
    return runnerOps.readUsageOverview(this.runtimeContext, deviceId, signal);
  }

  manageDevice(deviceId: string, command: DeviceManageCommand): Promise<DeviceManageResult> {
    return orcaOps.manageDevice(this.runtimeContext, deviceId, command);
  }

  getOrcaCollaborationSettings(executorId: string): Promise<OrcaCollaborationSettings> {
    return orcaOps.getOrcaCollaborationSettings(this.runtimeContext, executorId);
  }

  getOrcaCollabPolicy(executorId: string, workspaceKind: 'project' | 'dialogue', workingDir?: string | null): Promise<OrcaCollabPolicyResult> {
    return orcaOps.getOrcaCollabPolicy(this.runtimeContext, executorId, workspaceKind, workingDir);
  }

  listOrcaExecutionDevices(executorId: string): Promise<OrcaExecutionDeviceOption[]> {
    return orcaOps.listOrcaExecutionDevices(this.runtimeContext, executorId);
  }

  readOrcaWorkerProjectSupport(executorId: string): Promise<OrcaWorkerProjectSupport> {
    return orcaOps.readOrcaWorkerProjectSupport(this.runtimeContext, executorId);
  }

  getOrcaWorkerProjectContext(leadThreadId: string): Promise<OrcaWorkerProjectContext> {
    return orcaOps.getOrcaWorkerProjectContext(this.runtimeContext, leadThreadId);
  }

  probeOrcaWorkerProject(leadThreadId: string, directory: string): Promise<OrcaWorkerProjectInfo> {
    return orcaOps.probeOrcaWorkerProject(this.runtimeContext, leadThreadId, directory);
  }

  enableOrcaTeam(leadThreadId: string, options: OrcaEnableTeamOptions): Promise<OrcaTeamMutationResult> {
    return orcaOps.enableOrcaTeam(this.runtimeContext, leadThreadId, options);
  }

  disableOrcaTeam(leadThreadId: string): Promise<void> {
    return orcaOps.disableOrcaTeam(this.runtimeContext, leadThreadId);
  }

  createOrcaWorker(leadThreadId: string, options: OrcaCreateWorkerOptions): Promise<OrcaTeamMutationResult> {
    return orcaOps.createOrcaWorker(this.runtimeContext, leadThreadId, options);
  }

  switchOrcaWorkerFocus(leadThreadId: string, workerIdOrLabel: string): Promise<void> {
    return orcaOps.switchOrcaWorkerFocus(this.runtimeContext, leadThreadId, workerIdOrLabel);
  }

  acknowledgeOrcaWorkerDone(leadThreadId: string, workerId: string): Promise<void> {
    return orcaOps.acknowledgeOrcaWorkerDone(this.runtimeContext, leadThreadId, workerId);
  }

  updateOrcaWorker(leadThreadId: string, workerId: string, patch: OrcaUpdateWorkerOptions): Promise<void> {
    return orcaOps.updateOrcaWorker(this.runtimeContext, leadThreadId, workerId, patch);
  }

  archiveOrcaWorker(leadThreadId: string, workerId: string): Promise<void> {
    return orcaOps.archiveOrcaWorker(this.runtimeContext, leadThreadId, workerId);
  }

  listBackgroundCommands(threadId: string): Promise<unknown> {
    return orcaOps.listBackgroundCommands(this.runtimeContext, threadId);
  }

  readBackgroundCommandOutput(threadId: string, taskId: string): Promise<unknown> {
    return orcaOps.readBackgroundCommandOutput(this.runtimeContext, threadId, taskId);
  }

  stopBackgroundCommand(threadId: string, taskId: string): Promise<void> {
    return orcaOps.stopBackgroundCommand(this.runtimeContext, threadId, taskId);
  }
}

const hotGlobal = globalThis as { __naraBrowserRuntime?: BrowserNaraRuntime };
if (import.meta.hot && hotGlobal.__naraBrowserRuntime) {
  hotGlobal.__naraBrowserRuntime.dispose();
  hotGlobal.__naraBrowserRuntime.tabLeader.dispose();
  void hotGlobal.__naraBrowserRuntime.controller.stop();
}

export const browserRuntime = getOrCreateShellSingleton(
  'browserRuntime',
  () => new BrowserNaraRuntime(),
);

if (import.meta.hot) {
  hotGlobal.__naraBrowserRuntime = browserRuntime;
  import.meta.hot.dispose(() => {
    browserRuntime.dispose();
    browserRuntime.tabLeader.dispose();
    void browserRuntime.controller.stop();
  });
}
