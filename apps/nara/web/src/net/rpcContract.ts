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
import type { RichCallRequest } from '@cindy/maker-shared/rich-answer';
import type { SettingsNavigationTarget } from '@cindy/maker-shared/settings-navigation';
import type { NaraSerializedAttachment } from '../attachments';
import type { QueuedInputMoveDirection } from '../inputProjection';
import type { DeviceManageCommand, DeviceManageResult } from '../mcpSettings';
import type { PendingThreadCreation } from '../pendingThreadCreation';
import type { ThreadPrEntry } from '../prStatus';
import type { UsageOverview } from '../providerUsage';
import type { ListSlashCommandsParams, ListSlashCommandsResult } from '../slashCommandTypes';
import type {
  AppStateResponse,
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
import type { ExecutorComposerPrefsPatch, ScopePrefsPatch } from './localCache';
import type { ProviderUsageDeviceRead } from './providerUsageRead';
import type {
  AccountScopeTarget,
  AnswerPluginCallOutcome,
  CloudAuthContext,
  FullSyncStatePayload,
  LoadOlderThreadMessagesOptions,
  NaraRuntime,
  PeerThreadSubscriptionResult,
  QueuedInputReceiptResult,
  QueuedInputSteerItem,
  RemoteMediaBlobResult,
  RemoteMediaRpcOptions,
  RunnersListResponse,
  SaveExecutorComposerPrefsResult,
  ScheduleDeleteTarget,
  SendMessageOptions,
  SwitchThreadModelOptions,
  ThreadWorkDetailRef,
  ThreadWorkDetailsResult,
} from './runtimeContract';
import type { RpcEndpoint, RpcHandlerContext, RpcHandlerMap, RpcSchema } from './tabSyncHub';

export type { RpcEndpoint, RpcHandlerContext, RpcHandlerMap, RpcSchema };

export type NaraRpcSchema<TFullSync = FullSyncStatePayload> = {
  getFullSyncState: RpcEndpoint<[], TFullSync>;
  setRegion: RpcEndpoint<
    [region: AuthRegion, opts?: { skipSessionRestore?: boolean }],
    AppStateResponse
  >;
  getDiagnosticsAuthContext: RpcEndpoint<
    [opts?: { forceRefresh?: boolean }],
    CloudAuthContext | null
  >;
  getProviders: RpcEndpoint<[], ProviderConfig>;
  startSocial: RpcEndpoint<[provider: SocialProvider], PendingSsoLogin>;
  discoverSso: RpcEndpoint<[org: string], SsoDiscovery>;
  startSso: RpcEndpoint<
    [org: string, connectionId?: string, discovery?: SsoDiscovery],
    PendingSsoLogin
  >;
  getSsoStatus: RpcEndpoint<[loginId: string], PendingSsoLogin>;
  requestCode: RpcEndpoint<
    [kind: 'email' | 'phone', identifier: string, captchaToken?: string],
    void
  >;
  verifyCode: RpcEndpoint<
    [kind: 'email' | 'phone', identifier: string, code: string],
    PendingSsoLogin
  >;
  selectAccount: RpcEndpoint<[loginId: string, accountId: string], PendingSsoLogin>;
  requestSsoCode: RpcEndpoint<[loginId: string], void>;
  verifySsoCode: RpcEndpoint<[loginId: string, code: string], PendingSsoLogin>;
  logoutScoped: RpcEndpoint<[expectedScope: string | null, expectedInvalidationSig?: string | null], void>;
  logout: RpcEndpoint<[], void>;
  listThreads: RpcEndpoint<
    [
      status?: 'active' | 'archived',
      limit?: number,
      executorId?: string | null,
      force?: boolean,
      onlyRunnerIds?: readonly string[] | null,
      expectedScope?: string | null,
    ],
    ThreadsResponse & { accountScope?: string | null }
  >;
  createThread: RpcEndpoint<
    [payload: CreateThreadPayload],
    { threadId: string | null; executorId: string; sessionId: string }
  >;
  getThreadMessages: RpcEndpoint<[threadId: string, limit?: number], ThreadMessagesResponse>;
  loadOlderThreadMessages: RpcEndpoint<
    [threadId: string, opts?: LoadOlderThreadMessagesOptions],
    OlderThreadMessagesResponse
  >;
  loadThreadWorkDetails: RpcEndpoint<
    [threadId: string, ref: ThreadWorkDetailRef, opts?: { after?: string }],
    ThreadWorkDetailsResult
  >;
  getThreadInputProjection: RpcEndpoint<[threadId: string], ThreadInputProjection | null>;
  getThreadModelSwitchIntent: RpcEndpoint<[threadId: string], ThreadModelSwitchIntent | null>;
  switchThreadModel: RpcEndpoint<
    [threadId: string, payload: SwitchThreadModelPayload, opts?: SwitchThreadModelOptions],
    SwitchThreadModelResult
  >;
  setThreadPermissionMode: RpcEndpoint<
    [threadId: string, mode: string],
    { hostPatchedDuringSwitch: boolean }
  >;
  subscribeThreadForPeer: RpcEndpoint<
    [threadId: string, expectedScope?: string | null],
    PeerThreadSubscriptionResult
  >;
  unsubscribeOrphanThread: RpcEndpoint<[threadId: string], null>;
  sendMessage: RpcEndpoint<
    [
      threadId: string,
      text: string,
      mode?: 'send' | 'steer' | 'enqueue',
      attachments?: readonly NaraSerializedAttachment[],
      opts?: SendMessageOptions,
    ],
    ThreadInputProjection | null
  >;
  uploadAttachment: RpcEndpoint<[deviceId: string, file: File], NaraSerializedAttachment>;
  discardUploadedAttachment: RpcEndpoint<[attachment: { path: string }], void>;
  fetchRemoteMediaBlob: RpcEndpoint<
    [deviceId: string, url: string, opts?: RemoteMediaRpcOptions],
    RemoteMediaBlobResult
  >;
  fetchRemoteMediaBlobBounded: RpcEndpoint<
    [deviceId: string, url: string, opts?: RemoteMediaRpcOptions],
    RemoteMediaBlobResult
  >;
  abortThread: RpcEndpoint<[threadId: string], ThreadInputProjection | null>;
  resumeThreadQueue: RpcEndpoint<[threadId: string], ThreadInputProjection | null>;
  retryThreadInputError: RpcEndpoint<
    [threadId: string, confirmedRecoveryClientId?: string | null],
    ThreadInputProjection | null
  >;
  clearThreadInputError: RpcEndpoint<[threadId: string], ThreadInputProjection | null>;
  cancelThreadAutoContinue: RpcEndpoint<[threadId: string], ThreadInputProjection | null>;
  removeQueuedInput: RpcEndpoint<
    [threadId: string, clientId: string],
    ThreadInputProjection | null
  >;
  moveQueuedInput: RpcEndpoint<
    [threadId: string, clientId: string, anchorId: string, direction: QueuedInputMoveDirection],
    ThreadInputProjection | null
  >;
  mutateUnsentInput: RpcEndpoint<
    [threadId: string, mutation: UnsentInputMutation],
    ThreadInputProjection | null
  >;
  withdrawQueuedInput: RpcEndpoint<
    [threadId: string, clientId: string, opts?: { hadEditLock?: boolean }],
    { removed: boolean; inputProjection: ThreadInputProjection | null }
  >;
  getQueuedInputReceipt: RpcEndpoint<
    [threadId: string, clientId: string, opts?: { hadEditLock?: boolean; sinceTimestamp?: number }],
    QueuedInputReceiptResult
  >;
  setQueuedInputEditLock: RpcEndpoint<
    [threadId: string, clientId: string, locked: boolean],
    ThreadInputProjection | null
  >;
  steerQueuedInput: RpcEndpoint<
    [threadId: string, item: QueuedInputSteerItem],
    { steered: boolean; inputProjection: ThreadInputProjection | null }
  >;
  archiveThread: RpcEndpoint<
    [threadId: string, status?: 'active' | 'archived', opts?: { discardWorktreeChanges?: true }],
    void
  >;
  patchThreadMeta: RpcEndpoint<
    [threadId: string, patch: ThreadMetaPatch],
    Record<string, unknown> | null
  >;
  deleteThread: RpcEndpoint<
    [threadId: string, opts?: { deleteTarget?: SessionDeleteTarget }],
    void
  >;
  forkThread: RpcEndpoint<
    [threadId: string, opts?: { messageClientId?: string; requestId?: string }],
    ForkThreadResult
  >;
  deleteMessage: RpcEndpoint<[threadId: string, messageClientId: string], DeleteMessageResult>;
  listOrcaWorkers: RpcEndpoint<[leadThreadId: string], OrcaTeamWorker[]>;
  getOrcaLeadByWorkerThread: RpcEndpoint<[workerThreadId: string], string | null>;
  readProviderUsage: RpcEndpoint<[deviceId: string], ProviderUsageDeviceRead>;
  readUsageOverview: RpcEndpoint<[deviceId: string], UsageOverview | null>;
  manageDevice: RpcEndpoint<[deviceId: string, command: DeviceManageCommand], DeviceManageResult>;
  getOrcaCollaborationSettings: RpcEndpoint<[executorId: string], OrcaCollaborationSettings>;
  getOrcaCollabPolicy: RpcEndpoint<
    [executorId: string, workspaceKind: 'project' | 'dialogue', workingDir?: string | null],
    OrcaCollabPolicyResult
  >;
  listOrcaExecutionDevices: RpcEndpoint<[executorId: string], OrcaExecutionDeviceOption[]>;
  readOrcaWorkerProjectSupport: RpcEndpoint<[executorId: string], OrcaWorkerProjectSupport>;
  getOrcaWorkerProjectContext: RpcEndpoint<[leadThreadId: string], OrcaWorkerProjectContext>;
  probeOrcaWorkerProject: RpcEndpoint<
    [leadThreadId: string, directory: string],
    OrcaWorkerProjectInfo
  >;
  enableOrcaTeam: RpcEndpoint<
    [leadThreadId: string, options: OrcaEnableTeamOptions],
    OrcaTeamMutationResult
  >;
  disableOrcaTeam: RpcEndpoint<[leadThreadId: string], void>;
  createOrcaWorker: RpcEndpoint<
    [leadThreadId: string, options: OrcaCreateWorkerOptions],
    OrcaTeamMutationResult
  >;
  switchOrcaWorkerFocus: RpcEndpoint<[leadThreadId: string, workerIdOrLabel: string], void>;
  acknowledgeOrcaWorkerDone: RpcEndpoint<[leadThreadId: string, workerId: string], void>;
  updateOrcaWorker: RpcEndpoint<
    [leadThreadId: string, workerId: string, patch: OrcaUpdateWorkerOptions],
    void
  >;
  archiveOrcaWorker: RpcEndpoint<[leadThreadId: string, workerId: string], void>;
  listBackgroundCommands: RpcEndpoint<[threadId: string], unknown>;
  readBackgroundCommandOutput: RpcEndpoint<[threadId: string, taskId: string], unknown>;
  stopBackgroundCommand: RpcEndpoint<[threadId: string, taskId: string], void>;
  getMessagesAroundClientId: RpcEndpoint<
    [threadId: string, messageClientId: string, radius?: number],
    RawMessage[]
  >;
  regenerateThreadTitle: RpcEndpoint<[threadId: string], { title: string | null }>;
  getWorktreeRemovalPreview: RpcEndpoint<[threadId: string], WorktreeRemovalPreflight>;
  getThreadPrStatus: RpcEndpoint<
    [threadId: string, skipStatusFor?: readonly string[]],
    ThreadPrEntry[]
  >;
  getPrDetails: RpcEndpoint<
    [
      threadId: string,
      ref: PrIdentity,
      kinds: readonly PrDetailKind[],
      refresh?: boolean,
      headSha?: string | null,
    ],
    PrDetails
  >;
  executeTaskTags: RpcEndpoint<[executorId: string, request: TaskTagRequest], TaskTagResult>;
  moveThreadToProject: RpcEndpoint<
    [threadId: string, workingDir: string | null],
    MovedThreadProjectResult
  >;
  getRunnerProjects: RpcEndpoint<[deviceId: string], RunnerProjectOption[]>;
  invokeSharedTaskHost: RpcEndpoint<[executorId: string, command: SharedTaskHostCommand], unknown>;
  remoteDesktopRequest: RpcEndpoint<[deviceId: string, request: RemoteDesktopRequest], unknown>;
  remoteDesktopIce: RpcEndpoint<[deviceId: string], DesktopVideoIceConfig>;
  navigateDeviceSettings: RpcEndpoint<[target: SettingsNavigationTarget], unknown>;
  listSchedules: RpcEndpoint<
    [force?: boolean, targetDeviceIds?: readonly string[] | null],
    SchedulesResponse
  >;
  getSchedule: RpcEndpoint<[scheduleKey: string], UnifiedSchedule | null>;
  getScheduleInflightCount: RpcEndpoint<[scheduleKey: string], number>;
  listScheduleRuns: RpcEndpoint<[scheduleKey: string, limit?: number], ScheduleRunEntry[]>;
  pauseSchedule: RpcEndpoint<[scheduleKey: string], void>;
  callAnswerPlugin: RpcEndpoint<
    [threadId: string, request: RichCallRequest, receiptKey: string],
    AnswerPluginCallOutcome
  >;
  resumeSchedule: RpcEndpoint<[scheduleKey: string], void>;
  runScheduleNow: RpcEndpoint<[scheduleKey: string], RunScheduleNowResult>;
  deleteSchedule: RpcEndpoint<[scheduleKey: string, target?: ScheduleDeleteTarget], void>;
  markScheduleRunsRead: RpcEndpoint<[scheduleKey: string], void>;
  clearThreadAttention: RpcEndpoint<[threadKey: string], boolean>;
  listRunners: RpcEndpoint<[], RunnersListResponse>;
  renameRunner: RpcEndpoint<
    [deviceId: string, name: string],
    { deviceId: string; name: string }
  >;
  deleteRunner: RpcEndpoint<
    [deviceId: string, expectedScope: AccountScopeTarget],
    { deviceId: string; deleted: boolean }
  >;
  rejoinDevice: RpcEndpoint<
    [expectedScope?: AccountScopeTarget],
    { agentNet: 'rejoined' | 'unavailable' }
  >;
  getRunnerMeta: RpcEndpoint<
    [deviceId: string, opts?: { onlyStale?: boolean }],
    RunnerMetaResponse
  >;
  getRunnerWorkdirs: RpcEndpoint<[deviceId: string], string[]>;
  getRunnerProjectAliases: RpcEndpoint<[deviceId: string], RunnerProjectAliasesSnapshot | null>;
  getRunnerProjectCatalog: RpcEndpoint<[deviceId: string], RunnerProjectCatalog>;
  saveRunnerProject: RpcEndpoint<
    [deviceId: string, input: SaveRunnerProjectInput],
    { dir: string }
  >;
  removeRunnerProject: RpcEndpoint<[deviceId: string, dir: string], void>;
  listRunnerDirectory: RpcEndpoint<[deviceId: string, path: string], RunnerDirectoryListing>;
  createRunnerDirectory: RpcEndpoint<[deviceId: string, path: string], string>;
  getRunnerProjectIconImage: RpcEndpoint<[deviceId: string, dir: string], string | null>;
  getRunnerProjectOrder: RpcEndpoint<[deviceId: string], NaraProjectOrderSnapshot | null>;
  getRunnerRemoteCatalogs: RpcEndpoint<[deviceId: string], RunnerRemoteCatalogsResult>;
  listSlashCommands: RpcEndpoint<[params: ListSlashCommandsParams], ListSlashCommandsResult>;
  refreshRunnerPluginsForPicker: RpcEndpoint<[deviceId: string], void>;
  refreshRunnerPluginsIfStale: RpcEndpoint<[deviceId: string, maxAgeMs?: number], void>;
  resolveInteraction: RpcEndpoint<[executorId: string, requestId: string, decision: unknown], void>;
  publishPendingCreationsPatch: RpcEndpoint<
    [patch: Record<string, PendingThreadCreation | null>, senderTabId?: string],
    { ok: true }
  >;
  saveScopePrefs: RpcEndpoint<
    [patch: ScopePrefsPatch, expectedScope?: string | null],
    { ok: boolean } | void
  >;
  saveExecutorComposerPrefs: RpcEndpoint<
    [deviceId: string, patch: ExecutorComposerPrefsPatch, expectedScope?: string | null],
    SaveExecutorComposerPrefsResult | void
  >;
};

export type NaraRpcMethod = keyof NaraRpcSchema;

const UNSCOPED_AUTH_RPC_METHOD_LIST: readonly NaraRpcMethod[] = [
  'getFullSyncState',
  'setRegion',
  'getDiagnosticsAuthContext',
  'getProviders',
  'startSocial',
  'discoverSso',
  'startSso',
  'getSsoStatus',
  'requestCode',
  'verifyCode',
  'selectAccount',
  'requestSsoCode',
  'verifySsoCode',
];

const UNSCOPED_AUTH_RPC_METHODS: ReadonlySet<string> = new Set(UNSCOPED_AUTH_RPC_METHOD_LIST);

export function isUnscopedAuthRpcMethod(method: string): boolean {
  return UNSCOPED_AUTH_RPC_METHODS.has(method);
}

export function createRpcDispatcher<TSchema extends RpcSchema>(
  handlers: RpcHandlerMap<TSchema>,
): (method: string, args: unknown[], ctx: RpcHandlerContext) => Promise<unknown> {
  return async (method, args, ctx) => {
    if (!Object.prototype.hasOwnProperty.call(handlers, method)) {
      throw Object.assign(new Error(`Unknown cross-tab RPC method: ${method}`), {
        code: 'UNKNOWN_RPC',
      });
    }
    const handler = handlers[method as keyof TSchema];
    return await handler(args as TSchema[keyof TSchema]['args'], ctx);
  };
}

export async function fetchMediaAsBlob(
  fetchRemoteMedia: NaraRuntime['fetchRemoteMedia'],
  deviceId: string,
  url: string,
  opts: RemoteMediaRpcOptions | undefined,
  signal?: AbortSignal,
): Promise<RemoteMediaBlobResult> {
  const res = await fetchRemoteMedia(deviceId, url, { ...opts, signal });
  try {
    const fetched = await fetch(res.url, { signal });
    if (!fetched.ok) {
      throw new Error(`Failed to fetch remote media (${fetched.status})`);
    }
    const blob = await fetched.blob();
    return { blob, mimeType: res.mimeType, size: res.size };
  } finally {
    res.revoke?.();
  }
}

export type SharedNaraRpcMethod = Exclude<
  NaraRpcMethod,
  'getFullSyncState' | 'subscribeThreadForPeer' | 'publishPendingCreationsPatch'
>;

export function createSharedNaraRpcHandlers(
  runtime: NaraRuntime,
): Pick<RpcHandlerMap<NaraRpcSchema>, SharedNaraRpcMethod> {
  const fetchBlob = (
    [deviceId, url, opts]: NaraRpcSchema['fetchRemoteMediaBlob']['args'],
    ctx: RpcHandlerContext,
  ) =>
    fetchMediaAsBlob(
      runtime.fetchRemoteMedia.bind(runtime),
      deviceId,
      url,
      opts,
      ctx?.signal,
    );

  return {
    setRegion: ([region, opts]) => runtime.setRegion(region, opts),
    getDiagnosticsAuthContext: ([opts]) => runtime.getCloudAuthContext(opts),
    getProviders: () => runtime.getProviders(),
    startSocial: ([provider]) => runtime.startSocial(provider),
    discoverSso: ([org]) => runtime.discoverSso(org),
    startSso: ([org, connectionId, discovery]) => runtime.startSso(org, connectionId, discovery),
    getSsoStatus: ([loginId]) => runtime.getSsoStatus(loginId),
    requestCode: ([kind, identifier, captchaToken]) =>
      runtime.requestCode(kind, identifier, captchaToken),
    verifyCode: ([kind, identifier, code]) => runtime.verifyCode(kind, identifier, code),
    selectAccount: ([loginId, accountId]) => runtime.selectAccount(loginId, accountId),
    requestSsoCode: ([loginId]) => runtime.requestSsoCode(loginId),
    verifySsoCode: ([loginId, code]) => runtime.verifySsoCode(loginId, code),
    logoutScoped: () => runtime.logout(),
    logout: () => runtime.logout(),
    listThreads: ([status, limit, executorId, force, onlyRunnerIds]) =>
      runtime.listThreads(status, limit, executorId, force, onlyRunnerIds),
    createThread: ([payload]) => runtime.createThread(payload),
    getThreadMessages: ([threadId, limit]) => runtime.getThreadMessages(threadId, limit),
    loadOlderThreadMessages: ([threadId, opts]) =>
      runtime.loadOlderThreadMessages(threadId, opts ?? {}),
    loadThreadWorkDetails: ([threadId, ref, rpcOpts], ctx) =>
      runtime.loadThreadWorkDetails(threadId, ref, {
        signal: ctx?.signal,
        ...(rpcOpts?.after ? { after: rpcOpts.after } : {}),
      }),
    getThreadInputProjection: ([threadId]) => runtime.getThreadInputProjection(threadId),
    getThreadModelSwitchIntent: ([threadId]) => runtime.getThreadModelSwitchIntent(threadId),
    switchThreadModel: ([threadId, payload, opts]) =>
      runtime.switchThreadModel(threadId, payload, opts),
    setThreadPermissionMode: ([threadId, mode]) => runtime.setThreadPermissionMode(threadId, mode),
    unsubscribeOrphanThread: async () => null,
    sendMessage: ([threadId, text, mode, attachments, opts]) =>
      runtime.sendMessage(threadId, text, mode, attachments, opts),
    uploadAttachment: ([deviceId, file], ctx) =>
      runtime.uploadAttachment(deviceId, file, {
        signal: ctx?.signal,
        onProgress: ctx?.onProgress,
      }),
    discardUploadedAttachment: ([attachment]) => runtime.discardUploadedAttachment(attachment),
    fetchRemoteMediaBlob: fetchBlob,
    fetchRemoteMediaBlobBounded: fetchBlob,
    abortThread: ([threadId]) => runtime.abortThread(threadId),
    resumeThreadQueue: ([threadId]) => runtime.resumeThreadQueue(threadId),
    retryThreadInputError: ([threadId, confirmedRecoveryClientId]) =>
      runtime.retryThreadInputError(threadId, confirmedRecoveryClientId),
    clearThreadInputError: ([threadId]) => runtime.clearThreadInputError(threadId),
    cancelThreadAutoContinue: ([threadId]) => runtime.cancelThreadAutoContinue(threadId),
    removeQueuedInput: ([threadId, clientId]) => runtime.removeQueuedInput(threadId, clientId),
    moveQueuedInput: ([threadId, clientId, anchorId, direction]) =>
      runtime.moveQueuedInput(threadId, clientId, anchorId, direction),
    mutateUnsentInput: ([threadId, mutation]) => runtime.mutateUnsentInput(threadId, mutation),
    withdrawQueuedInput: ([threadId, clientId, opts]) =>
      runtime.withdrawQueuedInput(threadId, clientId, opts),
    getQueuedInputReceipt: ([threadId, clientId, opts]) =>
      runtime.getQueuedInputReceipt(threadId, clientId, opts),
    setQueuedInputEditLock: ([threadId, clientId, locked]) =>
      runtime.setQueuedInputEditLock(threadId, clientId, locked),
    steerQueuedInput: ([threadId, item]) => runtime.steerQueuedInput(threadId, item),
    archiveThread: ([threadId, status, opts]) => runtime.archiveThread(threadId, status, opts),
    patchThreadMeta: ([threadId, patch]) => runtime.patchThreadMeta(threadId, patch),
    deleteThread: ([threadId, opts]) => runtime.deleteThread(threadId, opts),
    forkThread: ([threadId, opts]) => runtime.forkThread(threadId, opts),
    deleteMessage: ([threadId, messageClientId]) => runtime.deleteMessage(threadId, messageClientId),
    listOrcaWorkers: ([leadThreadId]) => runtime.listOrcaWorkers(leadThreadId),
    getOrcaLeadByWorkerThread: ([workerThreadId]) =>
      runtime.getOrcaLeadByWorkerThread(workerThreadId),
    readProviderUsage: ([deviceId], ctx) => runtime.readProviderUsage(deviceId, ctx?.signal),
    readUsageOverview: ([deviceId], ctx) => runtime.readUsageOverview(deviceId, ctx?.signal),
    manageDevice: ([deviceId, command]) => runtime.manageDevice(deviceId, command),
    getOrcaCollaborationSettings: ([executorId]) =>
      runtime.getOrcaCollaborationSettings(executorId),
    getOrcaCollabPolicy: ([executorId, workspaceKind, workingDir]) =>
      runtime.getOrcaCollabPolicy(executorId, workspaceKind, workingDir),
    listOrcaExecutionDevices: ([executorId]) => runtime.listOrcaExecutionDevices(executorId),
    readOrcaWorkerProjectSupport: ([executorId]) =>
      runtime.readOrcaWorkerProjectSupport(executorId),
    getOrcaWorkerProjectContext: ([leadThreadId]) =>
      runtime.getOrcaWorkerProjectContext(leadThreadId),
    probeOrcaWorkerProject: ([leadThreadId, directory]) =>
      runtime.probeOrcaWorkerProject(leadThreadId, directory),
    enableOrcaTeam: ([leadThreadId, options]) => runtime.enableOrcaTeam(leadThreadId, options),
    disableOrcaTeam: ([leadThreadId]) => runtime.disableOrcaTeam(leadThreadId),
    createOrcaWorker: ([leadThreadId, options]) => runtime.createOrcaWorker(leadThreadId, options),
    switchOrcaWorkerFocus: ([leadThreadId, workerIdOrLabel]) =>
      runtime.switchOrcaWorkerFocus(leadThreadId, workerIdOrLabel),
    acknowledgeOrcaWorkerDone: ([leadThreadId, workerId]) =>
      runtime.acknowledgeOrcaWorkerDone(leadThreadId, workerId),
    updateOrcaWorker: ([leadThreadId, workerId, patch]) =>
      runtime.updateOrcaWorker(leadThreadId, workerId, patch),
    archiveOrcaWorker: ([leadThreadId, workerId]) =>
      runtime.archiveOrcaWorker(leadThreadId, workerId),
    listBackgroundCommands: ([threadId]) => runtime.listBackgroundCommands(threadId),
    readBackgroundCommandOutput: ([threadId, taskId]) =>
      runtime.readBackgroundCommandOutput(threadId, taskId),
    stopBackgroundCommand: ([threadId, taskId]) => runtime.stopBackgroundCommand(threadId, taskId),
    getMessagesAroundClientId: ([threadId, messageClientId, radius]) =>
      runtime.getMessagesAroundClientId(threadId, messageClientId, radius),
    regenerateThreadTitle: ([threadId]) => runtime.regenerateThreadTitle(threadId),
    getWorktreeRemovalPreview: ([threadId]) => runtime.getWorktreeRemovalPreview(threadId),
    getThreadPrStatus: ([threadId, skipStatusFor], ctx) =>
      runtime.getThreadPrStatus(threadId, Array.isArray(skipStatusFor) ? skipStatusFor : [], ctx?.signal),
    getPrDetails: ([threadId, ref, kinds, refresh, headSha]) =>
      runtime.getPrDetails(
        threadId,
        ref,
        Array.isArray(kinds) ? kinds : [],
        refresh === true,
        typeof headSha === 'string' ? headSha : null,
      ),
    executeTaskTags: ([executorId, request]) => runtime.executeTaskTags(executorId, request),
    moveThreadToProject: ([threadId, workingDir]) =>
      runtime.moveThreadToProject(threadId, workingDir),
    getRunnerProjects: ([deviceId]) => runtime.getRunnerProjects(deviceId),
    invokeSharedTaskHost: ([executorId, command]) =>
      runtime.invokeSharedTaskHost(executorId, command),
    remoteDesktopRequest: ([deviceId, request]) => runtime.remoteDesktopRequest(deviceId, request),
    remoteDesktopIce: ([deviceId]) => runtime.remoteDesktopIce(deviceId),
    navigateDeviceSettings: ([target]) => runtime.navigateDeviceSettings(target),
    listSchedules: ([force, targetDeviceIds]) => runtime.listSchedules(force, targetDeviceIds),
    getSchedule: ([scheduleKey]) => runtime.getSchedule(scheduleKey),
    getScheduleInflightCount: ([scheduleKey]) => runtime.getScheduleInflightCount(scheduleKey),
    listScheduleRuns: ([scheduleKey, limit]) => runtime.listScheduleRuns(scheduleKey, limit),
    pauseSchedule: ([scheduleKey]) => runtime.pauseSchedule(scheduleKey),
    callAnswerPlugin: ([threadId, request, receiptKey]) =>
      runtime.callAnswerPlugin(threadId, request, receiptKey),
    resumeSchedule: ([scheduleKey]) => runtime.resumeSchedule(scheduleKey),
    runScheduleNow: ([scheduleKey]) => runtime.runScheduleNow(scheduleKey),
    deleteSchedule: ([scheduleKey, target]) => runtime.deleteSchedule(scheduleKey, target),
    markScheduleRunsRead: ([scheduleKey]) => runtime.markScheduleRunsRead(scheduleKey),
    clearThreadAttention: ([threadKey]) => runtime.clearThreadAttention(threadKey),
    listRunners: () => runtime.listRunners(),
    renameRunner: ([deviceId, name]) => runtime.renameRunner(deviceId, name),
    deleteRunner: ([deviceId, expectedScope]) => runtime.deleteRunner(deviceId, expectedScope),
    rejoinDevice: ([expectedScope], ctx) =>
      runtime.rejoinDevice(expectedScope, { signal: ctx?.signal }),
    getRunnerMeta: ([deviceId, opts]) => runtime.getRunnerMeta(deviceId, opts),
    getRunnerWorkdirs: ([deviceId]) => runtime.getRunnerWorkdirs(deviceId),
    getRunnerProjectAliases: ([deviceId]) => runtime.getRunnerProjectAliases(deviceId),
    getRunnerProjectCatalog: ([deviceId]) => runtime.getRunnerProjectCatalog(deviceId),
    saveRunnerProject: ([deviceId, input]) => runtime.saveRunnerProject(deviceId, input),
    removeRunnerProject: ([deviceId, dir]) => runtime.removeRunnerProject(deviceId, dir),
    listRunnerDirectory: ([deviceId, path]) => runtime.listRunnerDirectory(deviceId, path),
    createRunnerDirectory: ([deviceId, path]) => runtime.createRunnerDirectory(deviceId, path),
    getRunnerProjectIconImage: ([deviceId, dir]) => runtime.getRunnerProjectIconImage(deviceId, dir),
    getRunnerProjectOrder: ([deviceId]) => runtime.getRunnerProjectOrder(deviceId),
    getRunnerRemoteCatalogs: ([deviceId]) => runtime.getRunnerRemoteCatalogs(deviceId),
    listSlashCommands: ([params]) => runtime.listSlashCommands(params),
    refreshRunnerPluginsForPicker: ([deviceId]) => runtime.refreshRunnerPluginsForPicker(deviceId),
    refreshRunnerPluginsIfStale: ([deviceId, maxAgeMs]) =>
      runtime.refreshRunnerPluginsIfStale(deviceId, maxAgeMs),
    resolveInteraction: ([executorId, requestId, decision]) =>
      runtime.resolveInteraction(executorId, requestId, decision),
    saveScopePrefs: async ([patch, expectedScope]) => {
      await runtime.saveScopePrefs(patch, expectedScope);
      return { ok: true };
    },
    saveExecutorComposerPrefs: async ([deviceId, patch, expectedScope]) => {
      await runtime.saveExecutorComposerPrefs(deviceId, patch, expectedScope);
      return { ok: true, supportsDirModel: true, supportsDirPermission: true };
    },
  };
}
