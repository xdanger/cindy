import type { AuthRegion } from '@cindy/auth-client';
import type {
  FilePeerVideoCompat,
  RemoteDesktopRequest,
  RemoteResourceRef,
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
import type { AskQuestion } from '@cindy/maker-shared/interaction';
import type { RichCallRequest, RichPluginCallResult } from '@cindy/maker-shared/rich-answer';
import type { UsageCostMoney, UsageCostRow } from '@cindy/maker-shared/usage-cost-details';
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
  CreateThreadResult,
  DeleteMessageResult,
  ForkThreadResult,
  MovedThreadProjectResult,
  OlderThreadMessagesResponse,
  OrcaCreateWorkerOptions,
  OrcaEnableTeamOptions,
  OrcaTeamMutationResult,
  OrcaWorkerProjectSupport,
  RawMessage,
  RunnerDevice,
  RunnerMetaResponse,
  RunnerProjectAliasesSnapshot,
  RunnerProjectCatalog,
  RunnerProjectOption,
  RunScheduleNowResult,
  SaveRunnerProjectInput,
  ScheduleRunEntry,
  SchedulesResponse,
  SwitchThreadModelPayload,
  SwitchThreadModelResult,
  ThreadInputProjection,
  ThreadMessagesResponse,
  ThreadMetaPatch,
  ThreadModelSwitchIntent,
  ThreadsResponse,
  UnifiedSchedule,
} from '../types';
import type { ConfigDomain, DeviceConfigSnapshot } from './deviceConfigStore';
import type { EndpointClient, HostEndpointMap } from './endpoints';
import type {
  CachedExecutorComposerPrefs,
  CachedScopePrefs,
  ExecutorComposerPrefsPatch,
  ScopePrefsPatch,
} from './localCache';
import type { ProviderUsageDeviceRead } from './providerUsageRead';
import type { TabLeadershipState } from './tabLeader';
import type { ThreadHostTurnState, ThreadLiveSnapshot } from './threadLiveState';

export interface BrowserControllerEvent {
  type:
    | 'status'
    | 'issue'
    | 'presence'
    | 'devices'
    | 'remote-push'
    | 'link-accept'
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
      type: 'remote-resources-changed';
      data: {
        deviceId: string;
        collectionId: string;
        revision?: string;
        resourceRefs?: readonly RemoteResourceRef[];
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
  | { type: 'thread-error-attention-expired'; data: { threadIds: string[] } }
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
  hostTurns?: Array<[string, ThreadHostTurnState]>;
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

export type ThreadWorkDetailRef = HistoryWorkReference & { revision?: string; contentRevision?: string };

export interface ThreadWorkDetailsResult {
  messages: RawMessage[];
  complete: boolean;
  nextCursor?: string | null;
}

export interface SendMessageOptions {
  clientId?: string;
  slashCommandRanges?: readonly SlashCommandRange[];
  uiLanguage?: string | null;
  planMode?: boolean;
}

export interface QuestionSupplement {
  requestId: string;
  persistId?: string;
  questions: AskQuestion[];
  answers: Record<string, string>;
}

export interface UploadAttachmentOptions {
  signal?: AbortSignal;
  onProgress?: (loadedBytes: number, totalBytes: number) => void;
  preserveOriginal?: boolean;
}

export interface RemoteMediaRpcOptions {
  thumbnail?: boolean;
  sha256?: string;
  cacheVersion?: string;
  maxBytes?: number;
  requireBoundedPreflight?: boolean;
  videoCompat?: FilePeerVideoCompat;
}

export interface RemoteMediaFetchOptions extends RemoteMediaRpcOptions {
  persistAvatar?: boolean;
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

export type ClaudeSessionRoute = 'gateway' | 'subscription' | null;

export type CompactThreadChannel = 'claude-input' | 'compact-session';

export type CompactThreadResult =
  | {
      kind: 'started';
      error: string | null;
      inputProjection: ThreadInputProjection | null;
    }
  | {
      kind: 'completed';
      noop: boolean;
      tokensBefore?: number;
      estimatedTokensAfter?: number;
    };

export interface SessionEstimatedValueResult {
  totalValueMoney: UsageCostMoney | null;
  totalValueAmounts: UsageCostMoney[];
  totalValueUsd: number;
  recordedTaskTokens?: number;
  costBreakdown: UsageCostRow[];
}

export interface ModelContextLimitResult {
  limit: number | null;
  compactionPct: number | null;
  codexContext?: {
    contextWindow: number;
    usableContextWindow: number;
    autoCompactTokenLimit: number;
    pendingApply?: boolean;
  };
}

export type ThreadContextUsageResult =
  | { status: 'ok'; usage: Record<string, unknown> }
  | { status: 'idle' }
  | { status: 'unsupported' };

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

export interface RejoinDeviceResult {
  agentNet: 'rejoined' | 'requires-approval' | 'unavailable';
}

export type ClearThreadAttentionResult = boolean | 'stale-token' | 'unconfirmed';

export type MarkThreadUnreadResult =
  | { marked: true; completionToken?: string }
  | { marked: false; unsupported?: true };

export interface NaraRuntime extends Omit<EndpointClient<HostEndpointMap>, 'remoteDesktopRequest'> {
  remoteDesktopRequest<T = unknown>(deviceId: string, request: RemoteDesktopRequest): Promise<T>;
  bootstrap(): Promise<AppStateResponse>;
  getStateSnapshot(): AppStateResponse;
  setRegion(region: AuthRegion, opts?: { skipSessionRestore?: boolean }): Promise<AppStateResponse>;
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
  createThread(payload: CreateThreadPayload): Promise<CreateThreadResult>;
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
  sendQuestionSupplement(threadId: string, supplement: QuestionSupplement): Promise<void>;
  uploadAttachment(
    deviceId: string,
    file: File,
    opts?: UploadAttachmentOptions,
  ): Promise<NaraSerializedAttachment>;
  fetchRemoteMedia(
    deviceId: string,
    url: string,
    opts?: RemoteMediaFetchOptions,
  ): Promise<RemoteMediaResult>;
  loadCachedAvatar(
    deviceId: string,
    url: string,
  ): Promise<{ url: string; mimeType: string; size: number } | null>;
  invalidateCachedAvatar(deviceId: string, url: string): Promise<void>;
  touchCachedAvatar(deviceId: string, url: string): Promise<void>;
  abortThread(threadId: string): Promise<ThreadInputProjection | null>;
  compactThread(threadId: string, channel: CompactThreadChannel): Promise<CompactThreadResult>;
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
  clearThreadContext(threadId: string): Promise<ThreadInputProjection | null>;
  commitRewind(
    threadId: string,
    messageClientId: string,
    opts: import('../rewind/rewindModel').RewindCommitOptions,
    rewoundClientIds?: readonly string[],
  ): Promise<void>;
  getThreadPrStatus(
    threadId: string,
    skipStatusFor?: readonly string[],
    signal?: AbortSignal,
    options?: { bypassPrewarm?: boolean },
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
  listSchedules(
    force?: boolean,
    targetDeviceIds?: readonly string[] | null,
  ): Promise<SchedulesResponse>;
  getSchedule(scheduleKey: string): Promise<UnifiedSchedule | null>;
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
  clearThreadAttention(
    threadKey: string,
    stillViewing?: () => boolean,
    expectedCompletionToken?: string | null,
  ): Promise<ClearThreadAttentionResult>;
  markThreadUnread(threadKey: string): Promise<MarkThreadUnreadResult>;
  listRunners(): Promise<RunnersListResponse>;
  autoRefreshRunnerModels(executorId: string, reason?: 'model-selector-open'): Promise<void>;
  renameRunner(deviceId: string, name: string): Promise<{ deviceId: string; name: string }>;
  deleteRunner(
    deviceId: string,
    expectedScope: AccountScopeTarget,
  ): Promise<{ deviceId: string; deleted: boolean }>;
  rejoinDevice(
    expectedScope?: AccountScopeTarget,
    opts?: { signal?: AbortSignal },
  ): Promise<RejoinDeviceResult>;
  peekCachedRunnerMeta(deviceId: string): RunnerMetaResponse | null;
  getDeviceConfigSnapshot(deviceId: string): DeviceConfigSnapshot | null;
  retainDeviceConfig(deviceId: string): () => void;
  retainBotGroupView(deviceId: string, groupId?: string): () => void;
  getCachedRunnerMeta(deviceId: string): Promise<RunnerMetaResponse | null>;
  peekCachedRunnerWorkdirs(deviceId: string): string[] | null;
  getRunnerProjectCatalog(deviceId: string): Promise<RunnerProjectCatalog>;
  saveRunnerProject(deviceId: string, input: SaveRunnerProjectInput): Promise<{ dir: string }>;
  createRunnerDirectory(deviceId: string, path: string): Promise<string>;
  peekCachedRunnerProjectAliases(deviceId: string): RunnerProjectAliasesSnapshot | null;
  readProviderUsage(deviceId: string, signal?: AbortSignal): Promise<ProviderUsageDeviceRead>;
  readUsageOverview(deviceId: string, signal?: AbortSignal): Promise<UsageOverview | null>;
  listSlashCommands(params: ListSlashCommandsParams): Promise<ListSlashCommandsResult>;
  resolveInteraction(executorId: string, requestId: string, decision: unknown): Promise<void>;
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
  manageDevice(deviceId: string, command: DeviceManageCommand): Promise<DeviceManageResult>;
  readOrcaWorkerProjectSupport(executorId: string): Promise<OrcaWorkerProjectSupport>;
  enableOrcaTeam(
    leadThreadId: string,
    options: OrcaEnableTeamOptions,
  ): Promise<OrcaTeamMutationResult>;
  createOrcaWorker(
    leadThreadId: string,
    options: OrcaCreateWorkerOptions,
  ): Promise<OrcaTeamMutationResult>;
}
