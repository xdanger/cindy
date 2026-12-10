import type { AuthRegion, ProviderConfig, SocialProvider } from '@cindy/auth-client';
import type {
  DesktopVideoIceConfig,
  RemoteDesktopRequest,
  SharedTaskHostCommand,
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
import type { RichCallRequest, RichPluginCallResult } from '@cindy/maker-shared/rich-answer';
import type { SettingsNavigationTarget } from '@cindy/maker-shared/settings-navigation';
import type { NaraSerializedAttachment } from '../attachments';
import type { HistoryWorkReference } from '../historyView';
import type { QueuedInputMoveDirection } from '../inputProjection';
import type { DeviceManageCommand, DeviceManageResult } from '../mcpSettings';
import type { ThreadModelRoute } from '../modelPickerPure';
import type { PendingThreadCreation } from '../pendingThreadCreation';
import type { ThreadPrEntry } from '../prStatus';
import type { UsageOverview } from '../providerUsage';
import type {
  ListSlashCommandsParams,
  ListSlashCommandsResult,
  SlashCommandRange,
} from '../slashCommandTypes';
import type {
  AppStateResponse,
  AuthState,
  CreateThreadPayload,
  DeleteMessageResult,
  ForkThreadResult,
  MovedThreadProjectResult,
  NaraProjectOrderSnapshot,
  OlderThreadMessagesResponse,
  OrcaCollabPolicyResult,
  OrcaCreateWorkerOptions,
  OrcaEnableTeamOptions,
  OrcaExecutionDeviceOption,
  OrcaTeamMutationResult,
  OrcaUpdateWorkerOptions,
  OrcaWorkerProjectContext,
  OrcaWorkerProjectInfo,
  OrcaWorkerProjectSupport,
  PendingSsoLogin,
  RawMessage,
  RunnerDevice,
  RunnerDirectoryListing,
  RunnerMetaResponse,
  RunnerProjectAliasesSnapshot,
  RunnerProjectCatalog,
  RunnerProjectOption,
  RunnerRemoteCatalogsResult,
  RunScheduleNowResult,
  SaveRunnerProjectInput,
  ScheduleRunEntry,
  SchedulesResponse,
  SsoDiscovery,
  SwitchThreadModelPayload,
  SwitchThreadModelResult,
  ThreadInputProjection,
  ThreadMessagesResponse,
  ThreadMetaPatch,
  ThreadModelSwitchIntent,
  ThreadsResponse,
  UnifiedSchedule,
  WorktreeRemovalPreflight,
} from '../types';
import type { ConfigDomain, DeviceConfigSnapshot } from './deviceConfigStore';
import type {
  CachedExecutorComposerPrefs,
  CachedScopePrefs,
  ExecutorComposerPrefsPatch,
  ScopePrefsPatch,
} from './localCache';
import type { ProviderUsageDeviceRead } from './providerUsageRead';
import type { TabLeadershipState } from './tabLeader';
import type { ThreadLiveSnapshot } from './threadLiveState';

export interface BrowserControllerEvent {
  type:
    | 'status'
    | 'issue'
    | 'presence'
    | 'devices'
    | 'remote-push'
    | 'link-closed'
    | 'log'
    | 'compat-legacy-online';
  data: unknown;
}

export type NaraRuntimeEvent =
  | { type: 'auth'; data: AuthState }
  | { type: 'tab-leadership'; data: TabLeadershipState }
  | { type: 'cache-hydrated'; data: { scope: string } }
  | {
      type: 'user-prefs';
      data: {
        scope: string;
        scopePrefs?: CachedScopePrefs | null;
        executorPrefs?: {
          deviceId: string;
          prefs: CachedExecutorComposerPrefs;
          supportsDirModel?: boolean;
          supportsDirPermission?: boolean;
        };
      };
    }
  | {
      type: 'device-config';
      data: {
        deviceId: string;
        domains: readonly ConfigDomain[];
        snapshot?: DeviceConfigSnapshot | null;
      };
    }
  | {
      type: 'thread-history-revalidated';
      data: {
        threadId: string;
        anchorId: string;
        previousIds: string[];
        messages: RawMessage[];
        hasMoreOlder: boolean;
      };
    }
  | { type: 'thread-live-state'; data: ThreadLiveSnapshot }
  | { type: 'thread-live-generation-cleared'; data: { threadIds: string[] } }
  | { type: 'threads-changed'; data: { reason: string; threadId?: string } }
  | {
      type: 'orca-workers-changed';
      data: { executorId: string; leadSessionId: string; leadThreadId: string };
    }
  | {
      type: 'schedules-changed';
      data: { reason: string; executorId?: string; scheduleId?: string };
    }
  | {
      type: 'pending-creations';
      data: {
        senderTabId: string;
        patch?: Record<string, PendingThreadCreation | null>;
        snapshot?: Record<string, PendingThreadCreation>;
      };
    }
  | { type: 'runner-renamed'; data: { deviceId: string; name: string } }
  | { type: 'runner-removed'; data: { deviceId: string } }
  | BrowserControllerEvent;

export type AnswerPluginCallOutcome =
  | RichPluginCallResult
  | { ok: false; message: ''; unconfirmed: true };

export interface CloudAuthContext {
  token: string;
  region: AuthRegion;
  accountScope: string | null;
}

export interface AccountScopeTarget {
  region: AuthRegion;
  userId: string;
}

export function isAccountScopeTarget(value: unknown): value is AccountScopeTarget {
  if (!value || typeof value !== 'object') return false;
  const candidate = value as { region?: unknown; userId?: unknown };
  return (
    (candidate.region === 'cn' || candidate.region === 'global') &&
    typeof candidate.userId === 'string'
  );
}

export interface FullSyncStatePayload {
  state: AppStateResponse;
  liveSnapshots: ThreadLiveSnapshot[];
  deviceConfigs: Array<[string, DeviceConfigSnapshot]>;
  pendingCreations: Record<string, PendingThreadCreation>;
  cachedRunners: RunnerDevice[];
  scopePrefs: CachedScopePrefs | null;
  executorPrefs: Array<[string, CachedExecutorComposerPrefs]>;
}

export interface LoadOlderThreadMessagesOptions {
  beforeId?: string;
  beforeTs?: number;
  beforeRowid?: number;
  limit?: number;
  clearedAt?: number | null;
  cacheOnly?: boolean;
}

export type ThreadWorkDetailRef = HistoryWorkReference & { revision?: string };

export interface ThreadWorkDetailsResult {
  messages: RawMessage[];
  complete: boolean;
  nextCursor?: string | null;
}

export interface SendMessageOptions {
  clientId?: string;
  slashCommandRanges?: readonly SlashCommandRange[];
  uiLanguage?: string | null;
}

export interface UploadAttachmentOptions {
  signal?: AbortSignal;
  onProgress?: (loadedBytes: number, totalBytes: number) => void;
}

export interface RemoteMediaRpcOptions {
  thumbnail?: boolean;
  sha256?: string;
  cacheVersion?: string;
  maxBytes?: number;
  requireBoundedPreflight?: boolean;
}

export interface RemoteMediaFetchOptions extends RemoteMediaRpcOptions {
  signal?: AbortSignal;
}

export interface RemoteMediaResult {
  url: string;
  mimeType: string;
  size: number;
  revoke?: () => void;
  expiresAt?: number;
}

export interface RemoteMediaBlobResult {
  blob: Blob;
  mimeType: string;
  size: number;
}

export interface QueuedInputSteerItem {
  clientId: string;
  text: string;
  files?: readonly NaraSerializedAttachment[];
  slashCommandRanges?: readonly SlashCommandRange[];
  uiLanguage?: string | null;
}

export interface QueuedInputReceiptResult {
  state: 'removed' | 'accepted' | 'pending' | 'unknown';
  inputProjection: ThreadInputProjection | null;
}

export interface ScheduleDeleteTarget {
  source?: string | null;
  workingDir?: string | null;
  projectConfigId?: string | null;
}

export interface RunnersListResponse {
  runners: RunnerDevice[];
  directoryConfirmed?: boolean;
  directoryComplete?: boolean;
  interruptedBySuspend?: boolean;
}

export interface SwitchThreadModelOptions {
  current?: ThreadModelRoute;
  pendingIntent?: ThreadModelSwitchIntent | null;
}

export interface SaveExecutorComposerPrefsResult {
  ok?: boolean;
  supportsDirModel?: boolean;
  supportsDirPermission?: boolean;
}

export interface PeerThreadSubscriptionResult {
  liveSnapshot: ThreadLiveSnapshot | null;
  accountScope?: string | null;
}

export interface NaraRuntime {
  bootstrap(): Promise<AppStateResponse>;
  setRegion(region: AuthRegion, opts?: { skipSessionRestore?: boolean }): Promise<AppStateResponse>;
  getProviders(): Promise<ProviderConfig>;
  startSocial(provider: SocialProvider): Promise<PendingSsoLogin>;
  requestCode(kind: 'email' | 'phone', identifier: string, captchaToken?: string): Promise<void>;
  verifyCode(kind: 'email' | 'phone', identifier: string, code: string): Promise<PendingSsoLogin>;
  discoverSso(org: string): Promise<SsoDiscovery>;
  startSso(org: string, connectionId?: string, discovery?: SsoDiscovery): Promise<PendingSsoLogin>;
  getSsoStatus(loginId: string): Promise<PendingSsoLogin>;
  selectAccount(loginId: string, accountId: string): Promise<PendingSsoLogin>;
  requestSsoCode(loginId: string): Promise<void>;
  verifySsoCode(loginId: string, code: string): Promise<PendingSsoLogin>;
  logout(): Promise<void>;
  listThreads(
    status?: 'active' | 'archived',
    limit?: number,
    executorId?: string | null,
    force?: boolean,
    onlyRunnerIds?: readonly string[] | null,
  ): Promise<ThreadsResponse>;
  getCachedThreads(status?: 'active' | 'archived'): ThreadsResponse | null;
  getLastScopePrefs(): CachedScopePrefs | null;
  getLastExecutorComposerPrefs(deviceId: string): CachedExecutorComposerPrefs | null;
  saveScopePrefs(patch: ScopePrefsPatch, expectedScope?: string | null): Promise<void>;
  saveExecutorComposerPrefs(
    deviceId: string,
    patch: ExecutorComposerPrefsPatch,
    expectedScope?: string | null,
  ): Promise<void>;
  createThread(
    payload: CreateThreadPayload,
  ): Promise<{ threadId: string | null; executorId: string; sessionId: string }>;
  getThreadMessages(threadId: string, limit?: number): Promise<ThreadMessagesResponse>;
  loadOlderThreadMessages(
    threadId: string,
    opts: LoadOlderThreadMessagesOptions,
  ): Promise<OlderThreadMessagesResponse>;
  loadThreadWorkDetails(
    threadId: string,
    ref: ThreadWorkDetailRef,
    opts?: { signal?: AbortSignal; after?: string },
  ): Promise<ThreadWorkDetailsResult>;
  getThreadInputProjection(threadId: string): Promise<ThreadInputProjection | null>;
  peekCachedThreadMessages(threadId: string): ThreadMessagesResponse | null;
  getCachedThreadMessages(threadId: string): Promise<ThreadMessagesResponse | null>;
  prefetchThreadMessages(threadId: string): Promise<boolean>;
  hasUnopenedThreadPrefetch(threadId: string): boolean;
  flushCache(): Promise<void>;
  subscribeThread(threadId: string, previousThreadId?: string | null): Promise<void>;
  unsubscribeThread(threadId: string): Promise<void>;
  sendMessage(
    threadId: string,
    text: string,
    mode?: 'send' | 'steer' | 'enqueue',
    attachments?: readonly NaraSerializedAttachment[],
    opts?: SendMessageOptions,
  ): Promise<ThreadInputProjection | null>;
  uploadAttachment(
    deviceId: string,
    file: File,
    opts?: UploadAttachmentOptions,
  ): Promise<NaraSerializedAttachment>;
  discardUploadedAttachment(attachment: { path: string }): Promise<void>;
  fetchRemoteMedia(
    deviceId: string,
    url: string,
    opts?: RemoteMediaFetchOptions,
  ): Promise<RemoteMediaResult>;
  abortThread(threadId: string): Promise<ThreadInputProjection | null>;
  resumeThreadQueue(threadId: string): Promise<ThreadInputProjection | null>;
  retryThreadInputError(
    threadId: string,
    confirmedRecoveryClientId?: string | null,
  ): Promise<ThreadInputProjection | null>;
  clearThreadInputError(threadId: string): Promise<ThreadInputProjection | null>;
  cancelThreadAutoContinue(threadId: string): Promise<ThreadInputProjection | null>;
  removeQueuedInput(threadId: string, clientId: string): Promise<ThreadInputProjection | null>;
  moveQueuedInput(
    threadId: string,
    clientId: string,
    anchorId: string,
    direction: QueuedInputMoveDirection,
  ): Promise<ThreadInputProjection | null>;
  mutateUnsentInput(
    threadId: string,
    mutation: UnsentInputMutation,
  ): Promise<ThreadInputProjection | null>;
  withdrawQueuedInput(
    threadId: string,
    clientId: string,
    opts?: { hadEditLock?: boolean },
  ): Promise<{ removed: boolean; inputProjection: ThreadInputProjection | null }>;
  getQueuedInputReceipt(
    threadId: string,
    clientId: string,
    opts?: { hadEditLock?: boolean; sinceTimestamp?: number },
  ): Promise<QueuedInputReceiptResult>;
  setQueuedInputEditLock(
    threadId: string,
    clientId: string,
    locked: boolean,
  ): Promise<ThreadInputProjection | null>;
  steerQueuedInput(
    threadId: string,
    item: QueuedInputSteerItem,
  ): Promise<{ steered: boolean; inputProjection: ThreadInputProjection | null }>;
  archiveThread(
    threadId: string,
    status?: 'active' | 'archived',
    opts?: { discardWorktreeChanges?: true },
  ): Promise<void>;
  patchThreadMeta(
    threadId: string,
    patch: ThreadMetaPatch,
  ): Promise<Record<string, unknown> | null>;
  deleteThread(threadId: string, opts?: { deleteTarget?: SessionDeleteTarget }): Promise<void>;
  forkThread(
    threadId: string,
    opts?: { messageClientId?: string; requestId?: string },
  ): Promise<ForkThreadResult>;
  deleteMessage(threadId: string, messageClientId: string): Promise<DeleteMessageResult>;
  getMessagesAroundClientId(
    threadId: string,
    messageClientId: string,
    radius?: number,
  ): Promise<RawMessage[]>;
  regenerateThreadTitle(threadId: string): Promise<{ title: string | null }>;
  getWorktreeRemovalPreview(threadId: string): Promise<WorktreeRemovalPreflight>;
  getThreadPrStatus(
    threadId: string,
    skipStatusFor?: readonly string[],
    signal?: AbortSignal,
  ): Promise<ThreadPrEntry[]>;
  getPrDetails(
    threadId: string,
    ref: PrIdentity,
    kinds: readonly PrDetailKind[],
    refresh?: boolean,
    headSha?: string | null,
  ): Promise<PrDetails>;
  executeTaskTags(executorId: string, request: TaskTagRequest): Promise<TaskTagResult>;
  moveThreadToProject(
    threadId: string,
    workingDir: string | null,
  ): Promise<MovedThreadProjectResult>;
  getRunnerProjects(deviceId: string): Promise<RunnerProjectOption[]>;
  invokeSharedTaskHost<T = unknown>(
    executorId: string,
    command: SharedTaskHostCommand,
  ): Promise<T>;
  remoteDesktopRequest<T = unknown>(deviceId: string, request: RemoteDesktopRequest): Promise<T>;
  remoteDesktopIce(deviceId: string): Promise<DesktopVideoIceConfig>;
  navigateDeviceSettings(target: SettingsNavigationTarget): Promise<unknown>;
  listSchedules(
    force?: boolean,
    targetDeviceIds?: readonly string[] | null,
  ): Promise<SchedulesResponse>;
  getSchedule(scheduleKey: string): Promise<UnifiedSchedule | null>;
  getScheduleInflightCount(scheduleKey: string): Promise<number>;
  listScheduleRuns(scheduleKey: string, limit?: number): Promise<ScheduleRunEntry[]>;
  callAnswerPlugin(
    threadId: string,
    request: RichCallRequest,
    receiptKey: string,
  ): Promise<AnswerPluginCallOutcome>;
  pauseSchedule(scheduleKey: string): Promise<void>;
  resumeSchedule(scheduleKey: string): Promise<void>;
  runScheduleNow(scheduleKey: string): Promise<RunScheduleNowResult>;
  deleteSchedule(scheduleKey: string, target?: ScheduleDeleteTarget): Promise<void>;
  markScheduleRunsRead(scheduleKey: string): Promise<void>;
  clearThreadAttention(threadKey: string, stillViewing?: () => boolean): Promise<boolean>;
  listRunners(): Promise<RunnersListResponse>;
  renameRunner(deviceId: string, name: string): Promise<{ deviceId: string; name: string }>;
  deleteRunner(
    deviceId: string,
    expectedScope: AccountScopeTarget,
  ): Promise<{ deviceId: string; deleted: boolean }>;
  rejoinDevice(
    expectedScope?: AccountScopeTarget,
    opts?: { signal?: AbortSignal },
  ): Promise<{ agentNet: 'rejoined' | 'unavailable' }>;
  getRunnerMeta(deviceId: string, opts?: { onlyStale?: boolean }): Promise<RunnerMetaResponse>;
  peekCachedRunnerMeta(deviceId: string): RunnerMetaResponse | null;
  getDeviceConfigSnapshot(deviceId: string): DeviceConfigSnapshot | null;
  retainDeviceConfig(deviceId: string): () => void;
  refreshRunnerPluginsForPicker(deviceId: string): Promise<void>;
  refreshRunnerPluginsIfStale(deviceId: string, maxAgeMs?: number): Promise<void>;
  getCachedRunnerMeta(deviceId: string): Promise<RunnerMetaResponse | null>;
  peekCachedRunnerWorkdirs(deviceId: string): string[] | null;
  getRunnerWorkdirs(deviceId: string): Promise<string[]>;
  getRunnerProjectCatalog(deviceId: string): Promise<RunnerProjectCatalog>;
  saveRunnerProject(deviceId: string, input: SaveRunnerProjectInput): Promise<{ dir: string }>;
  removeRunnerProject(deviceId: string, dir: string): Promise<void>;
  listRunnerDirectory(deviceId: string, path: string): Promise<RunnerDirectoryListing>;
  createRunnerDirectory(deviceId: string, path: string): Promise<string>;
  getRunnerProjectIconImage(deviceId: string, dir: string): Promise<string | null>;
  peekCachedRunnerProjectAliases(deviceId: string): RunnerProjectAliasesSnapshot | null;
  getRunnerProjectAliases(deviceId: string): Promise<RunnerProjectAliasesSnapshot | null>;
  getRunnerProjectOrder(deviceId: string): Promise<NaraProjectOrderSnapshot | null>;
  getRunnerRemoteCatalogs(deviceId: string): Promise<RunnerRemoteCatalogsResult>;
  readProviderUsage(deviceId: string, signal?: AbortSignal): Promise<ProviderUsageDeviceRead>;
  readUsageOverview(deviceId: string, signal?: AbortSignal): Promise<UsageOverview | null>;
  listSlashCommands(params: ListSlashCommandsParams): Promise<ListSlashCommandsResult>;
  resolveInteraction(executorId: string, requestId: string, decision: unknown): Promise<void>;
  getThreadModelSwitchIntent(threadId: string): Promise<ThreadModelSwitchIntent | null>;
  switchThreadModel(
    threadId: string,
    payload: SwitchThreadModelPayload,
    opts?: SwitchThreadModelOptions,
  ): Promise<SwitchThreadModelResult>;
  setThreadPermissionMode(
    threadId: string,
    mode: string,
  ): Promise<{ hostPatchedDuringSwitch: boolean }>;
  getTabLeadership(): 'leader' | 'standby';
  getLeaderBuildVersion(): string | null;
  claimTabLeadership(): void;
  getCloudAuthContext(opts?: { forceRefresh?: boolean }): Promise<CloudAuthContext | null>;
  peekThreadLiveState(threadId: string): ThreadLiveSnapshot | null;
  peekPendingCreations(): Record<string, PendingThreadCreation>;
  publishPendingCreationsPatch(patch: Record<string, PendingThreadCreation | null>): void;
  onEvent(listener: (event: NaraRuntimeEvent) => void): () => void;
  listOrcaWorkers(leadThreadId: string): Promise<OrcaTeamWorker[]>;
  getOrcaLeadByWorkerThread(workerThreadId: string): Promise<string | null>;
  manageDevice(deviceId: string, command: DeviceManageCommand): Promise<DeviceManageResult>;
  getOrcaCollaborationSettings(executorId: string): Promise<OrcaCollaborationSettings>;
  getOrcaCollabPolicy(
    executorId: string,
    workspaceKind: 'project' | 'dialogue',
    workingDir?: string | null,
  ): Promise<OrcaCollabPolicyResult>;
  listOrcaExecutionDevices(executorId: string): Promise<OrcaExecutionDeviceOption[]>;
  readOrcaWorkerProjectSupport(executorId: string): Promise<OrcaWorkerProjectSupport>;
  getOrcaWorkerProjectContext(leadThreadId: string): Promise<OrcaWorkerProjectContext>;
  probeOrcaWorkerProject(leadThreadId: string, directory: string): Promise<OrcaWorkerProjectInfo>;
  enableOrcaTeam(
    leadThreadId: string,
    options: OrcaEnableTeamOptions,
  ): Promise<OrcaTeamMutationResult>;
  disableOrcaTeam(leadThreadId: string): Promise<void>;
  createOrcaWorker(
    leadThreadId: string,
    options: OrcaCreateWorkerOptions,
  ): Promise<OrcaTeamMutationResult>;
  switchOrcaWorkerFocus(leadThreadId: string, workerIdOrLabel: string): Promise<void>;
  acknowledgeOrcaWorkerDone(leadThreadId: string, workerId: string): Promise<void>;
  updateOrcaWorker(
    leadThreadId: string,
    workerId: string,
    patch: OrcaUpdateWorkerOptions,
  ): Promise<void>;
  archiveOrcaWorker(leadThreadId: string, workerId: string): Promise<void>;
  listBackgroundCommands(threadId: string): Promise<unknown>;
  readBackgroundCommandOutput(threadId: string, taskId: string): Promise<unknown>;
  stopBackgroundCommand(threadId: string, taskId: string): Promise<void>;
}
