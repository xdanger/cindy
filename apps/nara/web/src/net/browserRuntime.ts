import type {
  BrowserAuthPort,
  BrowserControllerPort,
  BrowserLocalCachePort,
} from './runtime/helpers';
import {
  REMOTE_DESKTOP_INVOKE_MS,
  type RemoteDesktopRequest,
  type SharedTaskHostCommand,
} from '@cindy/device-link';
import {
  QUEUE_MOVE_UNSUPPORTED_ERROR_CODE,
  resolveQueuedInputMoveTarget,
  type QueuedInputMoveDirection,
} from '../inputProjection';
import type { PendingThreadCreation } from '../pendingThreadCreation';
import { invalidateAllAccountStores } from '../scopedStorage';
import { getOrCreateShellSingleton } from '../shellHost';
import { getCurrentBuildVersion, getCurrentRuntimeVersion } from '../versionUpdate';
import { BrowserAuth } from './browserAuth';
import { BrowserNaraController } from './browserController';
import {
  bindContextMethods,
  installContextMethods,
  type BoundContextMethods,
} from './contextBind';
import {
  DeviceConfigSyncStore,
  extractVisibleWorkdirs,
  type ConfigDomain,
  type DeviceConfigSnapshot,
} from './deviceConfigStore';
import {
  installHostEndpoints,
  type EndpointClient,
  type EndpointHost,
  type EndpointTimeoutTable,
  type HostEndpointMap,
} from './endpoints';
import {
  NaraLocalCache,
  type CachedComposerModelPref,
  type CachedExecutorComposerPrefs,
  type CachedLastViewedRoute,
  type CachedScopePrefs,
  type ExecutorComposerPrefsPatch,
  type ScopePrefsPatch,
} from './localCache';
import * as authOps from './runtime/auth';
import * as cacheSync from './runtime/cacheSync';
import * as rewindOps from './runtime/rewind';
import * as sessionReset from './runtime/sessionReset';
import {
  BOT_GROUP_SEND_RPC_TIMEOUT_MS,
  DISCOVER_SSO_RPC_TIMEOUT_MS,
  LIST_SCHEDULES_RPC_TIMEOUT_MS,
  MCP_APPS_OPEN_RPC_TIMEOUT_MS,
  ORCA_WORKER_ARCHIVE_INVOKE_TIMEOUT_MS,
  ORCA_WORKER_ARCHIVE_RPC_TIMEOUT_MS,
  PLUGIN_OAUTH_RPC_TIMEOUT_MS,
  REMOTE_DESKTOP_PROXY_MARGIN_MS,
  RUNNER_INVOKE_RPC_TIMEOUT_MS,
  TURN_CHANGE_APPLY_RPC_TIMEOUT_MS,
  REVIEW_START_RPC_TIMEOUT_MS,
  WORKTREE_RESTORE_RPC_TIMEOUT_MS,
} from './runtime/constants';
import {
  createRuntimeState,
  type BrowserRuntimeContext,
  type RunOrProxyOptions,
} from './runtime/context';
import * as followerSync from './runtime/followerSync';
import type { BrowserNaraRuntimeOptions } from './runtime/helpers';
import * as leaderProxy from './runtime/leaderProxy';
import * as mediaOps from './runtime/media';
import * as modelSwitch from './runtime/modelSwitch';
import * as orcaOps from './runtime/orca';
import * as projectOps from './runtime/projects';
import * as rpcDispatch from './runtime/rpcDispatch';
import * as runnerOps from './runtime/runners';
import * as scheduleOps from './runtime/schedules';
import * as threadFork from './runtime/threadFork';
import * as threadHistory from './runtime/threadHistory';
import * as threadInput from './runtime/threadInput';
import * as threadOps from './runtime/threads';
import {
  bindAuthEvents,
  bindCacheInvalidation,
  bindControllerEvents,
  bindTabLeadershipEvents,
  bindWindowFlushAndAuthRetry,
  createRuntimeTabHub,
} from './runtime/wiring';
import type { NaraRpcMethod, NaraRpcSchema } from './rpcContract';
import type {
  AnswerPluginCallOutcome,
  ClearThreadAttentionResult,
  CloudAuthContext,
  MarkThreadUnreadResult,
  NaraRuntime,
  NaraRuntimeEvent,
} from './runtimeContract';
import { TabConnectionLeader, type TabLeadershipState } from './tabLeader';
import type { TabSyncHub } from './tabSyncHub';
import { ThreadLiveStateStore, type ThreadLiveSnapshot } from './threadLiveState';
import { BrowserThreadAggregator } from './threads';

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

export type {
  AnswerPluginCallOutcome,
  ClearThreadAttentionResult,
  CloudAuthContext,
  MarkThreadUnreadResult,
  NaraRuntime,
  NaraRuntimeEvent,
};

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
  resolveSessionPatchModelSwitchIntent,
  shouldAcceptInputProjection,
  type BrowserAuthPort,
  type BrowserControllerPort,
  type BrowserLocalCachePort,
  type BrowserNaraRuntimeOptions,
  type QueuedMessagePayload,
  type SupportedQueuedAgentKind,
} from './runtime/helpers';

const HOST_ENDPOINT_TIMEOUTS: EndpointTimeoutTable = {
  runnerInvoke: RUNNER_INVOKE_RPC_TIMEOUT_MS,
  listSchedules: LIST_SCHEDULES_RPC_TIMEOUT_MS,
  discoverSso: DISCOVER_SSO_RPC_TIMEOUT_MS,
  orcaWorkerArchiveRpc: ORCA_WORKER_ARCHIVE_RPC_TIMEOUT_MS,
  orcaWorkerArchiveInvoke: ORCA_WORKER_ARCHIVE_INVOKE_TIMEOUT_MS,
  remoteDesktopRpc: REMOTE_DESKTOP_INVOKE_MS + REMOTE_DESKTOP_PROXY_MARGIN_MS,
  mcpAppsOpenRpc: MCP_APPS_OPEN_RPC_TIMEOUT_MS,
  pluginOauthRpc: PLUGIN_OAUTH_RPC_TIMEOUT_MS,
  turnChangeApplyRpc: TURN_CHANGE_APPLY_RPC_TIMEOUT_MS,
  reviewStartRpc: REVIEW_START_RPC_TIMEOUT_MS,
  worktreeRestoreRpc: WORKTREE_RESTORE_RPC_TIMEOUT_MS,
  botGroupSendRpc: BOT_GROUP_SEND_RPC_TIMEOUT_MS,
};

const PUBLIC_RUNTIME_METHODS = {
  publishPendingCreationsPatch: followerSync.publishPendingCreationsPatch,
  bootstrap: authOps.bootstrap,
  getCloudAuthContext: authOps.getCloudAuthContext,
  getStateSnapshot: authOps.getStateSnapshot,
  setRegion: authOps.setRegion,
  logout: authOps.logout,
  getCachedThreads: cacheSync.getCachedThreads,
  getLastScopePrefs: cacheSync.getLastScopePrefs,
  getLastExecutorComposerPrefs: cacheSync.getLastExecutorComposerPrefs,
  saveScopePrefs: cacheSync.saveScopePrefs,
  saveExecutorComposerPrefs: cacheSync.saveExecutorComposerPrefs,
  peekCachedThreadMessages: cacheSync.peekCachedThreadMessages,
  getCachedThreadMessages: cacheSync.getCachedThreadMessages,
  hasUnopenedThreadPrefetch: cacheSync.hasUnopenedThreadPrefetch,
  prefetchThreadMessages: cacheSync.prefetchThreadMessages,
  flushCache: cacheSync.flushCache,
  peekCachedRunnerMeta: runnerOps.peekCachedRunnerMeta,
  getDeviceConfigSnapshot: runnerOps.getDeviceConfigSnapshot,
  retainDeviceConfig: runnerOps.retainDeviceConfig,
  retainBotGroupView: runnerOps.retainBotGroupView,
  peekCachedRunnerWorkdirs: runnerOps.peekCachedRunnerWorkdirs,
  peekCachedRunnerProjectAliases: runnerOps.peekCachedRunnerProjectAliases,
  getCachedRunnerMeta: runnerOps.getCachedRunnerMeta,
  listThreads: threadOps.listThreads,
  createThread: threadOps.createThread,
  unsubscribeThread: threadOps.unsubscribeThread,
  subscribeThread: threadOps.subscribeThread,
  archiveThread: threadOps.archiveThread,
  patchThreadMeta: threadOps.patchThreadMeta,
  deleteThread: threadOps.deleteThread,
  deleteMessage: threadOps.deleteMessage,
  commitRewind: rewindOps.commitRewind,
  clearThreadContext: sessionReset.clearThreadContext,
  getThreadMessages: threadHistory.getThreadMessages,
  loadOlderThreadMessages: threadHistory.loadOlderThreadMessages,
  loadThreadWorkDetails: threadHistory.loadThreadWorkDetails,
  forkThread: threadFork.forkThread,
  getThreadInputProjection: threadInput.getThreadInputProjection,
  sendMessage: threadInput.sendMessage,
  sendQuestionSupplement: threadInput.sendQuestionSupplement,
  abortThread: threadInput.abortThread,
  compactThread: threadInput.compactThread,
  moveQueuedInput: threadInput.moveQueuedInput,
  mutateUnsentInput: threadInput.mutateUnsentInput,
  getQueuedInputReceipt: threadInput.getQueuedInputReceipt,
  withdrawQueuedInput: threadInput.withdrawQueuedInput,
  steerQueuedInput: threadInput.steerQueuedInput,
  uploadAttachment: mediaOps.uploadAttachment,
  fetchRemoteMedia: mediaOps.fetchRemoteMedia,
  loadCachedAvatar: mediaOps.loadCachedAvatar,
  invalidateCachedAvatar: mediaOps.invalidateCachedAvatar,
  touchCachedAvatar: mediaOps.touchCachedAvatar,
  getThreadPrStatus: projectOps.getThreadPrStatus,
  getPrDetails: projectOps.getPrDetails,
  executeTaskTags: projectOps.executeTaskTags,
  moveThreadToProject: projectOps.moveThreadToProject,
  getRunnerProjects: projectOps.getRunnerProjects,
  getRunnerProjectCatalog: projectOps.getRunnerProjectCatalog,
  saveRunnerProject: projectOps.saveRunnerProject,
  createRunnerDirectory: projectOps.createRunnerDirectory,
  listSchedules: scheduleOps.listSchedules,
  getSchedule: scheduleOps.getSchedule,
  listScheduleRuns: scheduleOps.listScheduleRuns,
  callAnswerPlugin: scheduleOps.callAnswerPlugin,
  pauseSchedule: scheduleOps.pauseSchedule,
  resumeSchedule: scheduleOps.resumeSchedule,
  runScheduleNow: scheduleOps.runScheduleNow,
  deleteSchedule: scheduleOps.deleteSchedule,
  markScheduleRunsRead: scheduleOps.markScheduleRunsRead,
  clearThreadAttention: scheduleOps.clearThreadAttention,
  markThreadUnread: scheduleOps.markThreadUnread,
  listRunners: runnerOps.listRunners,
  autoRefreshRunnerModels: runnerOps.autoRefreshRunnerModels,
  rejoinDevice: runnerOps.rejoinDevice,
  renameRunner: runnerOps.renameRunner,
  deleteRunner: runnerOps.deleteRunner,
  listSlashCommands: runnerOps.listSlashCommands,
  resolveInteraction: runnerOps.resolveInteraction,
  readProviderUsage: runnerOps.readProviderUsage,
  readUsageOverview: runnerOps.readUsageOverview,
  setThreadPermissionMode: modelSwitch.setThreadPermissionMode,
  switchThreadModel: modelSwitch.switchThreadModel,
  manageDevice: orcaOps.manageDevice,
  readOrcaWorkerProjectSupport: orcaOps.readOrcaWorkerProjectSupport,
  enableOrcaTeam: orcaOps.enableOrcaTeam,
  createOrcaWorker: orcaOps.createOrcaWorker,
};

const RUNTIME_COORDINATORS = {
  trackPendingEnqueue: threadInput.trackPendingEnqueue,
  wasMessageAccepted: threadInput.wasMessageAccepted,
  clearValidatedAnchorsForDevice: threadHistory.clearValidatedAnchorsForDevice,
  flushPendingOfflineRevalidationsForDevice: threadHistory.flushPendingOfflineRevalidationsForDevice,
  getThreadMessagesForCaller: threadHistory.getThreadMessagesForCaller,
  clearWorkDetailsCacheForThread: threadHistory.clearWorkDetailsCacheForThread,
  clearConfirmedSubscriptionsForDevice: leaderProxy.clearConfirmedSubscriptionsForDevice,
  releaseAllLeaderConfigRetainers: leaderProxy.releaseAllLeaderConfigRetainers,
  subscribeThreadRemoteDeduped: leaderProxy.subscribeThreadRemoteDeduped,
  resubscribeAllHubPeers: leaderProxy.resubscribeAllHubPeers,
  handlePromotedToLeader: leaderProxy.handlePromotedToLeader,
  isFollowerProxy: leaderProxy.isFollowerProxy,
  waitForActiveLeaderWorkToDrain: leaderProxy.waitForActiveLeaderWorkToDrain,
  requireThreadKey: leaderProxy.requireThreadKey,
  syncFromLeader: followerSync.syncFromLeader,
  triggerScopeMismatchSync: followerSync.triggerScopeMismatchSync,
  clearOverflowRecoveryRetry: followerSync.clearOverflowRecoveryRetry,
  runOverflowRecoverySync: followerSync.runOverflowRecoverySync,
  verifyPreUpgradeLeaderScope: followerSync.verifyPreUpgradeLeaderScope,
  getPendingRunnerPatchesForLeader: followerSync.getPendingRunnerPatchesForLeader,
  handleRemoteHubEvent: followerSync.handleRemoteHubEvent,
  applyPendingCreationPatchOnLeader: followerSync.applyPendingCreationPatchOnLeader,
  handleHubRpc: rpcDispatch.handleHubRpc,
  clearMediaCaches: cacheSync.clearMediaCaches,
  clearMemoryCaches: cacheSync.clearMemoryCaches,
  wasRestoredScopeInvalidated: cacheSync.wasRestoredScopeInvalidated,
  getCurrentScope: cacheSync.getCurrentScope,
  beginThreadOp: cacheSync.beginThreadOp,
  endThreadOp: cacheSync.endThreadOp,
  setMemThreadMessages: cacheSync.setMemThreadMessages,
  discardUnopenedTranscripts: cacheSync.discardUnopenedTranscripts,
  discardUnopenedTranscriptOnHistoryRemoval: cacheSync.discardUnopenedTranscriptOnHistoryRemoval,
  resetThreadPrefetchState: cacheSync.resetThreadPrefetchState,
  persistThreadMessagesIfChanged: cacheSync.persistThreadMessagesIfChanged,
  activateScope: cacheSync.activateScope,
  applyRemotePushToLocalCache: cacheSync.applyRemotePushToLocalCache,
  buildCachedThreadsSnapshot: cacheSync.buildCachedThreadsSnapshot,
  clearBackgroundAuthRetry: authOps.clearBackgroundAuthRetry,
  scheduleBackgroundAuthRetry: authOps.scheduleBackgroundAuthRetry,
  startBackgroundAuthRestore: authOps.startBackgroundAuthRestore,
  syncDraftCloudSocket: authOps.syncDraftCloudSocket,
  collectRenameOverrides: threadOps.collectRenameOverrides,
  listThreadsForCaller: threadOps.listThreadsForCaller,
  purgeRunnerThreadCaches: threadOps.purgeRunnerThreadCaches,
  purgeDeletedThreadCache: threadOps.purgeDeletedThreadCache,
  evictUnavailableThread: threadHistory.evictUnavailableThreadFromLookup,
  reconcileActiveThread: threadHistory.reconcileActiveThreadFromLookup,
  recordSessionModelFields: modelSwitch.recordSessionModelFields,
  syncSessionModelFieldsFromRead: modelSwitch.syncSessionModelFieldsFromRead,
  mergeNewerModelFieldsIntoThread: modelSwitch.mergeNewerModelFieldsIntoThread,
  mergeNewerModelFieldsIntoSession: modelSwitch.mergeNewerModelFieldsIntoSession,
  usageInvoke: runnerOps.usageInvoke,
  invalidateUsageProviderList: runnerOps.invalidateUsageProviderList,
};

function asEndpointHost(ctx: BrowserRuntimeContext): EndpointHost {
  const checked: Omit<EndpointHost, 'runOrProxy'> = ctx;
  return checked as EndpointHost;
}

export interface BrowserNaraRuntime
  extends Omit<EndpointClient<HostEndpointMap>, 'remoteDesktopRequest'>,
    BoundContextMethods<BrowserRuntimeContext, typeof PUBLIC_RUNTIME_METHODS> {
  remoteDesktopRequest<T = unknown>(deviceId: string, request: RemoteDesktopRequest): Promise<T>;
}

export class BrowserNaraRuntime implements NaraRuntime {
  static {
    installHostEndpoints(
      BrowserNaraRuntime.prototype,
      (instance: BrowserNaraRuntime) => asEndpointHost(instance.state),
      HOST_ENDPOINT_TIMEOUTS,
    );
    installContextMethods(
      BrowserNaraRuntime.prototype,
      (instance: BrowserNaraRuntime) => instance.state,
      PUBLIC_RUNTIME_METHODS,
    );
  }

  readonly auth: BrowserAuthPort;
  readonly controller: BrowserControllerPort;
  readonly aggregator: BrowserThreadAggregator;
  readonly tabLeader: TabConnectionLeader;
  readonly tabHub: TabSyncHub<NaraRuntimeEvent, NaraRpcSchema>;
  readonly liveThreads: ThreadLiveStateStore = new ThreadLiveStateStore();
  readonly localCache: BrowserLocalCachePort;
  readonly deviceConfigs: DeviceConfigSyncStore;
  readonly state: BrowserRuntimeContext;

  constructor(opts: BrowserNaraRuntimeOptions = {}) {
    if (opts.auth && !opts.controller) {
      throw new Error('controller option is required when supplying a custom auth port');
    }
    if (opts.auth && opts.controller) {
      this.auth = opts.auth;
      this.controller = opts.controller;
    } else {
      const defaultAuth = new BrowserAuth();
      this.auth = defaultAuth;
      this.controller = opts.controller ?? new BrowserNaraController(defaultAuth);
    }
    let state!: BrowserRuntimeContext;
    this.tabLeader =
      opts.tabLeader ??
      new TabConnectionLeader({
        buildVersion: getCurrentBuildVersion(),
        runtimeVersion: getCurrentRuntimeVersion(),
        beforeUpgradeYield: () => leaderProxy.waitForActiveLeaderWorkToDrain(state),
      });
    this.localCache = opts.localCache ?? new NaraLocalCache();
    this.deviceConfigs = new DeviceConfigSyncStore({
      invoke: (deviceId, channel, args) => this.controller.invoke(deviceId, channel, args),
      listRunners: () =>
        typeof this.controller.listDevices === 'function'
          ? this.controller.listDevices().catch(() => [])
          : Promise.resolve([]),
      getCachedRunners: () => state.cachedRunners,
      getScopeGeneration: () => state.scopeGeneration,
      recordLog: (level, message) => this.controller.recordLog(level, message),
      onMetaUpdated: (deviceId, meta, preserve) => {
        const startScope = state.activeScope ?? cacheSync.getCurrentScope(state);
        runnerOps.persistRunnerMetaCache(state, state.scopeGeneration, startScope, deviceId, meta, preserve);
      },
      onChanged: (deviceId, domains) => {
        state.emit({
          type: 'device-config',
          data: { deviceId, domains, snapshot: this.deviceConfigs.getSnapshot(deviceId) },
        });
      },
      isDeviceVisible: (deviceId) => state.tabHub.isAnyConfigRetainerVisible(deviceId),
    });
    this.aggregator = new BrowserThreadAggregator(this.controller, undefined, {
      readProjectAliases: (deviceId, readOpts) =>
        this.deviceConfigs.fetchProjectAliasesForSync(deviceId, readOpts),
      peekProjectAliases: (deviceId) => this.deviceConfigs.peekProjectAliases(deviceId),
      onErrorAttentionExpired: (threadIds) => {
        if (
          !state ||
          state.disposed ||
          state.tabLeader.getState() !== 'leader' ||
          threadIds.length === 0
        ) {
          return;
        }
        state.emit({ type: 'thread-error-attention-expired', data: { threadIds } });
      },
    });
    const baseState = createRuntimeState({
      facade: this,
      auth: this.auth,
      controller: this.controller,
      aggregator: this.aggregator,
      tabLeader: this.tabLeader,
      liveThreads: this.liveThreads,
      localCache: this.localCache,
      deviceConfigs: this.deviceConfigs,
    });
    state = Object.assign(baseState, bindContextMethods(baseState as BrowserRuntimeContext, RUNTIME_COORDINATORS), {
      runTrackedLeaderOp: <T>(fn: () => Promise<T>) => leaderProxy.runTrackedLeaderOp(state, fn),
      runOrProxy: <K extends NaraRpcMethod>(
        method: K,
        args: NaraRpcSchema[K]['args'],
        localFn: () => Promise<NaraRpcSchema[K]['result']>,
        proxyOpts?: RunOrProxyOptions,
      ) => leaderProxy.runOrProxy(state, method, args, localFn, proxyOpts),
      getTabLeadership: () => this.getTabLeadership(),
      getStateSnapshot: () => this.getStateSnapshot(),
      logout: () => this.logout(),
      rejoinDevice: (...rest: Parameters<NaraRuntime['rejoinDevice']>) => this.rejoinDevice(...rest),
      deleteRunner: (...rest: Parameters<NaraRuntime['deleteRunner']>) => this.deleteRunner(...rest),
    });
    state.dispatchHubRpc = rpcDispatch.createHubRpcDispatcher(state);
    this.tabHub = createRuntimeTabHub(state, opts);
    state.tabHub = this.tabHub;
    this.state = state;

    invalidateAllAccountStores({ onlyIfStale: true });
    state.cacheInvalidationUnsub = bindCacheInvalidation(state);
    bindWindowFlushAndAuthRetry(state);
    bindTabLeadershipEvents(state);
    bindAuthEvents(state);
    state.prRefsInvalidationUnsub = bindControllerEvents(state);
  }

  dispose(): void {
    const s = this.state;
    s.disposed = true;
    this.aggregator.dispose();
    cacheSync.resetThreadPrefetchState(s);
    authOps.clearBackgroundAuthRetry(s, true);
    leaderProxy.releaseAllLeaderConfigRetainers(s);
    s.cacheInvalidationUnsub?.();
    s.cacheInvalidationUnsub = null;
    s.prRefsInvalidationUnsub?.();
    s.prRefsInvalidationUnsub = null;
    s.pendingLeaderSyncTabId = null;
    s.deferredLeaderConfirm = null;
    s.overflowRecoveryLeaderTabId = null;
    followerSync.clearOverflowRecoveryRetry(s, true);
    s.mirroredAppStateLeaderTabId = null;
    s.flushListenersDispose?.();
    s.flushListenersDispose = null;
    this.tabHub.dispose();
    this.tabLeader.dispose();
    this.localCache.dispose();
  }

  onEvent(listener: (event: NaraRuntimeEvent) => void): () => void {
    this.state.listeners.add(listener);
    return () => {
      this.state.listeners.delete(listener);
    };
  }

  peekThreadLiveState(threadId: string): ThreadLiveSnapshot | null {
    return this.liveThreads.getSnapshot(threadId);
  }

  peekPendingCreations(): Record<string, PendingThreadCreation> {
    return { ...this.state.mirroredPendingCreations };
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

  invokeSharedTaskHost<T = unknown>(executorId: string, command: SharedTaskHostCommand): Promise<T> {
    return projectOps.invokeSharedTaskHost<T>(this.state, executorId, command);
  }
}

const hotGlobal = globalThis as { __naraBrowserRuntime?: BrowserNaraRuntime };
if (import.meta.hot && hotGlobal.__naraBrowserRuntime) {
  hotGlobal.__naraBrowserRuntime.dispose();
  hotGlobal.__naraBrowserRuntime.tabLeader.dispose();
  void hotGlobal.__naraBrowserRuntime.controller.stop();
}

const hasBrowserStorage =
  typeof window !== 'undefined' &&
  typeof localStorage !== 'undefined' &&
  typeof localStorage.getItem === 'function';

let cachedDefaultRuntime: BrowserNaraRuntime | undefined;

const resolveDefaultRuntime = (): BrowserNaraRuntime => {
  cachedDefaultRuntime ??= getOrCreateShellSingleton('browserRuntime', () => new BrowserNaraRuntime());
  return cachedDefaultRuntime;
};

export const browserRuntime: BrowserNaraRuntime = hasBrowserStorage
  ? resolveDefaultRuntime()
  : new Proxy({} as BrowserNaraRuntime, {
      get(_target, prop) {
        const instance = resolveDefaultRuntime();
        const value = Reflect.get(instance, prop, instance);
        return typeof value === 'function' ? value.bind(instance) : value;
      },
    });

if (import.meta.hot) {
  hotGlobal.__naraBrowserRuntime = browserRuntime;
  import.meta.hot.dispose(() => {
    browserRuntime.dispose();
    browserRuntime.tabLeader.dispose();
    void browserRuntime.controller.stop();
  });
}
