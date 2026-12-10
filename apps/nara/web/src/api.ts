import type { RichCallRequest } from '@cindy/maker-shared/rich-answer';
import type {
  AnswerPluginCallOutcome,
  CloudAuthContext,
  NaraRuntime,
  NaraRuntimeEvent,
} from './net/runtimeContract';
import { draftCloudSocket } from './draftCloudSocket';
import type { AuthRegion, ProviderConfig, SocialProvider } from '@cindy/auth-client';
import type {
  DesktopVideoIceConfig,
  RemoteDesktopRequest,
  SharedTaskHostCommand,
  UnsentInputMutation,
} from '@cindy/device-link';
import type { PrDetailKind, PrDetails, PrIdentity, SessionDeleteTarget, TaskTagRequest, TaskTagResult } from '@cindy/maker-shared';
import type { OrcaCollaborationSettings, OrcaTeamWorker } from '@cindy/maker-shared/orca-team';
import type { SettingsNavigationTarget } from '@cindy/maker-shared/settings-navigation';
import type { NaraSerializedAttachment } from './attachments';
import {
  browserRuntime,
  type CachedExecutorComposerPrefs,
  type CachedScopePrefs,
  type DeviceConfigSnapshot,
  type ExecutorComposerPrefsPatch,
  type ScopePrefsPatch,
  type ThreadLiveSnapshot,
} from './net/browserRuntime';
import { createDemoRuntime, parseDemoScenario } from './dev/demoRuntime';
import type { PendingThreadCreation } from './pendingThreadCreation';
import type { ThreadPrEntry } from './prStatus';
import type { ProviderUsageDeviceRead } from './net/providerUsageRead';
import type { UsageOverview } from './providerUsage';
import type { DeviceManageCommand, DeviceManageResult } from './mcpSettings';
import type { HistoryWorkReference } from './historyView';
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
  OrcaWorkerProjectContext,
  OrcaWorkerProjectInfo,
  OrcaWorkerProjectSupport,
  OrcaTeamMutationResult,
  OrcaUpdateWorkerOptions,
  PendingSsoLogin,
  RawMessage,
  RunnerDevice,
  RunnerMetaResponse,
  RunnerDirectoryListing,
  RunnerProjectAliasesSnapshot,
  NaraProjectOrderSnapshot,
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
  ThreadModelSwitchIntent,
  ThreadsResponse,
  UnifiedSchedule,
  WorktreeRemovalPreflight,
} from './types';
import type { ThreadModelRoute } from './modelPickerPure';
import type {
  ListSlashCommandsParams,
  ListSlashCommandsResult,
  SlashCommandRange,
} from './slashCommandTypes';

export type { CloudAuthContext, NaraRuntime, NaraRuntimeEvent, ThreadLiveSnapshot };

const runtime: NaraRuntime = (() => {
  if (import.meta.env.DEV && typeof window !== 'undefined') {
    const scenario = parseDemoScenario(window.location.search);
    if (scenario) {
      const demo = createDemoRuntime(scenario);
      (window as unknown as { __naraDemo?: unknown }).__naraDemo = demo;
      return demo;
    }
  }
  return browserRuntime;
})();

export const api = {
  getState: (): Promise<AppStateResponse> => runtime.bootstrap(),

  setRegion: (
    region: AuthRegion,
    opts?: { skipSessionRestore?: boolean },
  ): Promise<AppStateResponse> => runtime.setRegion(region, opts),

  getProviders: (): Promise<ProviderConfig> => runtime.getProviders(),

  startSocial: (provider: SocialProvider): Promise<PendingSsoLogin> =>
    runtime.startSocial(provider),

  requestCode: (kind: 'email' | 'phone', identifier: string, captchaToken?: string): Promise<void> =>
    runtime.requestCode(kind, identifier, captchaToken),

  verifyCode: (kind: 'email' | 'phone', identifier: string, code: string): Promise<PendingSsoLogin> =>
    runtime.verifyCode(kind, identifier, code),

  discoverSso: (org: string): Promise<SsoDiscovery> => runtime.discoverSso(org),

  startSso: (
    org: string,
    connectionId?: string,
    discovery?: SsoDiscovery,
  ): Promise<PendingSsoLogin> => runtime.startSso(org, connectionId, discovery),

  getSsoStatus: async (loginId: string): Promise<PendingSsoLogin> => runtime.getSsoStatus(loginId),

  selectSsoAccount: (loginId: string, accountId: string): Promise<PendingSsoLogin> =>
    runtime.selectAccount(loginId, accountId),

  requestSsoCode: async (loginId: string): Promise<{ ok: boolean }> => {
    await runtime.requestSsoCode(loginId);
    return { ok: true };
  },

  verifySsoCode: (loginId: string, code: string): Promise<PendingSsoLogin> =>
    runtime.verifySsoCode(loginId, code),

  logout: async (): Promise<{ ok: boolean }> => {
    await runtime.logout();
    return { ok: true };
  },

  listThreads: (
    status: 'active' | 'archived' = 'active',
    limit = 80,
    executorId?: string | null,
    force = false,
    onlyRunnerIds?: readonly string[] | null,
  ): Promise<ThreadsResponse> => runtime.listThreads(status, limit, executorId, force, onlyRunnerIds),

  getCachedThreads: (status: 'active' | 'archived' = 'active'): ThreadsResponse | null =>
    runtime.getCachedThreads(status),

  getLastScopePrefs: (): CachedScopePrefs | null => runtime.getLastScopePrefs(),

  getLastExecutorComposerPrefs: (deviceId: string): CachedExecutorComposerPrefs | null =>
    runtime.getLastExecutorComposerPrefs(deviceId),

  saveScopePrefs: (patch: ScopePrefsPatch): Promise<void> => runtime.saveScopePrefs(patch),

  saveExecutorComposerPrefs: (
    deviceId: string,
    patch: ExecutorComposerPrefsPatch,
  ): Promise<void> => runtime.saveExecutorComposerPrefs(deviceId, patch),

  createThread: (
    payload: CreateThreadPayload,
  ): Promise<{ threadId: string | null; executorId: string; sessionId: string }> =>
    runtime.createThread(payload),

  getThreadMessages: (threadId: string, limit = 80): Promise<ThreadMessagesResponse> =>
    runtime.getThreadMessages(threadId, limit),

  loadOlderThreadMessages: (
    threadId: string,
    opts: {
      beforeId?: string;
      beforeTs?: number;
      beforeRowid?: number;
      limit?: number;
      clearedAt?: number | null;
      cacheOnly?: boolean;
    },
  ): Promise<OlderThreadMessagesResponse> => runtime.loadOlderThreadMessages(threadId, opts),

  loadThreadWorkDetails: (
    threadId: string,
    ref: HistoryWorkReference & { revision?: string },
    opts?: { signal?: AbortSignal; after?: string },
  ): Promise<{ messages: RawMessage[]; complete: boolean; nextCursor?: string | null }> =>
    runtime.loadThreadWorkDetails(threadId, ref, opts),

  getThreadInputProjection: (threadId: string): Promise<ThreadInputProjection | null> =>
    runtime.getThreadInputProjection(threadId),

  peekCachedThreadMessages: (threadId: string): ThreadMessagesResponse | null =>
    runtime.peekCachedThreadMessages(threadId),

  getCachedThreadMessages: (threadId: string): Promise<ThreadMessagesResponse | null> =>
    runtime.getCachedThreadMessages(threadId),

  /** Local-only warm-up of a thread the user may open next; never reaches the network. */
  prefetchThreadMessages: (threadId: string): Promise<boolean> =>
    runtime.prefetchThreadMessages(threadId),

  /** Ask before `peekCachedThreadMessages`: true when only a prefetch put the transcript in memory. */
  hasUnopenedThreadPrefetch: (threadId: string): boolean =>
    runtime.hasUnopenedThreadPrefetch(threadId),

  flushCache: (): Promise<void> => runtime.flushCache(),

  subscribeThread: async (threadId: string, previousThreadId?: string | null): Promise<{ ok: boolean }> => {
    await runtime.subscribeThread(threadId, previousThreadId);
    return { ok: true };
  },

  unsubscribeThread: async (threadId: string): Promise<{ ok: boolean }> => {
    await runtime.unsubscribeThread(threadId);
    return { ok: true };
  },

  sendMessage: async (
    threadId: string,
    text: string,
    mode: 'send' | 'steer' | 'enqueue' = 'send',
    attachments: readonly NaraSerializedAttachment[] = [],
    opts?: { clientId?: string; slashCommandRanges?: readonly SlashCommandRange[] },
  ): Promise<{ ok: boolean; inputProjection: ThreadInputProjection | null }> => {
    const inputProjection = await runtime.sendMessage(threadId, text, mode, attachments, opts);
    return { ok: true, inputProjection };
  },

  uploadAttachment: (
    deviceId: string,
    file: File,
    opts?: { signal?: AbortSignal; onProgress?: (loadedBytes: number, totalBytes: number) => void },
  ): Promise<NaraSerializedAttachment> => runtime.uploadAttachment(deviceId, file, opts),

  discardUploadedAttachment: (attachment: { path: string }): Promise<void> =>
    runtime.discardUploadedAttachment(attachment),

  fetchRemoteMedia: (
    deviceId: string,
    url: string,
    opts?: {
      thumbnail?: boolean;
      sha256?: string;
      cacheVersion?: string;
      maxBytes?: number;
      requireBoundedPreflight?: boolean;
      signal?: AbortSignal;
    },
  ): Promise<{ url: string; mimeType: string; size: number; revoke?: () => void; expiresAt?: number }> =>
    runtime.fetchRemoteMedia(deviceId, url, opts),

  abortThread: async (
    threadId: string,
  ): Promise<{ ok: boolean; inputProjection: ThreadInputProjection | null }> => {
    const inputProjection = await runtime.abortThread(threadId);
    return { ok: true, inputProjection };
  },

  resumeThreadQueue: (threadId: string): Promise<ThreadInputProjection | null> =>
    runtime.resumeThreadQueue(threadId),

  retryThreadInputError: (
    threadId: string,
    confirmedRecoveryClientId?: string | null,
  ): Promise<ThreadInputProjection | null> =>
    runtime.retryThreadInputError(threadId, confirmedRecoveryClientId),

  clearThreadInputError: (threadId: string): Promise<ThreadInputProjection | null> =>
    runtime.clearThreadInputError(threadId),

  cancelThreadAutoContinue: (threadId: string): Promise<ThreadInputProjection | null> =>
    runtime.cancelThreadAutoContinue(threadId),

  removeQueuedInput: (threadId: string, clientId: string): Promise<ThreadInputProjection | null> =>
    runtime.removeQueuedInput(threadId, clientId),

  moveQueuedInput: (
    threadId: string,
    clientId: string,
    anchorId: string,
    direction: 'up' | 'down',
  ): Promise<ThreadInputProjection | null> =>
    runtime.moveQueuedInput(threadId, clientId, anchorId, direction),

  mutateUnsentInput: (
    threadId: string,
    mutation: UnsentInputMutation,
  ): Promise<ThreadInputProjection | null> => runtime.mutateUnsentInput(threadId, mutation),

  withdrawQueuedInput: (
    threadId: string,
    clientId: string,
    opts?: { hadEditLock?: boolean },
  ): Promise<{ removed: boolean; inputProjection: ThreadInputProjection | null }> =>
    runtime.withdrawQueuedInput(threadId, clientId, opts),

  getQueuedInputReceipt: (
    threadId: string,
    clientId: string,
    opts?: { hadEditLock?: boolean; sinceTimestamp?: number },
  ): Promise<{
    state: 'removed' | 'accepted' | 'pending' | 'unknown';
    inputProjection: ThreadInputProjection | null;
  }> => runtime.getQueuedInputReceipt(threadId, clientId, opts),

  setQueuedInputEditLock: (
    threadId: string,
    clientId: string,
    locked: boolean,
  ): Promise<ThreadInputProjection | null> =>
    runtime.setQueuedInputEditLock(threadId, clientId, locked),

  steerQueuedInput: (
    threadId: string,
    item: {
      clientId: string;
      text: string;
      files?: readonly NaraSerializedAttachment[];
      slashCommandRanges?: readonly SlashCommandRange[];
    },
  ): Promise<{ steered: boolean; inputProjection: ThreadInputProjection | null }> =>
    runtime.steerQueuedInput(threadId, item),

  archiveThread: async (
    threadId: string,
    status: 'active' | 'archived' = 'archived',
    opts?: { discardWorktreeChanges?: true },
  ): Promise<{ ok: boolean }> => {
    await runtime.archiveThread(threadId, status, opts);
    return { ok: true };
  },

  patchThreadMeta: (
    threadId: string,
    patch: ThreadMetaPatch,
  ): Promise<Record<string, unknown> | null> => runtime.patchThreadMeta(threadId, patch),

  deleteThread: async (
    threadId: string,
    opts?: { deleteTarget?: SessionDeleteTarget },
  ): Promise<{ ok: boolean }> => {
    await runtime.deleteThread(threadId, opts);
    return { ok: true };
  },

  forkThread: (
    threadId: string,
    opts?: { messageClientId?: string; requestId?: string },
  ): Promise<ForkThreadResult> => runtime.forkThread(threadId, opts),

  deleteMessage: (threadId: string, messageClientId: string): Promise<DeleteMessageResult> =>
    runtime.deleteMessage(threadId, messageClientId),

  getMessagesAroundClientId: (
    threadId: string,
    messageClientId: string,
    radius = 20,
  ): Promise<RawMessage[]> => runtime.getMessagesAroundClientId(threadId, messageClientId, radius),

  regenerateThreadTitle: (threadId: string): Promise<{ title: string | null }> =>
    runtime.regenerateThreadTitle(threadId),

  getWorktreeRemovalPreview: (threadId: string): Promise<WorktreeRemovalPreflight> =>
    runtime.getWorktreeRemovalPreview(threadId),

  getThreadPrStatus: (
    threadId: string,
    skipStatusFor?: readonly string[],
    signal?: AbortSignal,
  ): Promise<ThreadPrEntry[]> => runtime.getThreadPrStatus(threadId, skipStatusFor, signal),

  getPrDetails: (
    threadId: string,
    ref: PrIdentity,
    kinds: readonly PrDetailKind[],
    refresh = false,
    headSha: string | null = null,
  ): Promise<PrDetails> => runtime.getPrDetails(threadId, ref, kinds, refresh, headSha),

  executeTaskTags: (executorId: string, request: TaskTagRequest): Promise<TaskTagResult> =>
    runtime.executeTaskTags(executorId, request),

  moveThreadToProject: (
    threadId: string,
    workingDir: string | null,
  ): Promise<MovedThreadProjectResult> => runtime.moveThreadToProject(threadId, workingDir),

  getRunnerProjects: (deviceId: string): Promise<RunnerProjectOption[]> =>
    runtime.getRunnerProjects(deviceId),

  invokeSharedTaskHost: <T = unknown>(
    executorId: string,
    command: SharedTaskHostCommand,
  ): Promise<T> => runtime.invokeSharedTaskHost<T>(executorId, command),

  remoteDesktopRequest: <T = unknown>(deviceId: string, request: RemoteDesktopRequest): Promise<T> =>
    runtime.remoteDesktopRequest<T>(deviceId, request),

  remoteDesktopIce: (deviceId: string): Promise<DesktopVideoIceConfig> =>
    runtime.remoteDesktopIce(deviceId),

  navigateDeviceSettings: (target: SettingsNavigationTarget): Promise<unknown> =>
    runtime.navigateDeviceSettings(target),

  listSchedules: (
    force = false,
    targetDeviceIds?: readonly string[] | null,
  ): Promise<SchedulesResponse> => runtime.listSchedules(force, targetDeviceIds),

  getSchedule: (scheduleKey: string): Promise<UnifiedSchedule | null> =>
    runtime.getSchedule(scheduleKey),

  getScheduleInflightCount: (scheduleKey: string): Promise<number> =>
    runtime.getScheduleInflightCount(scheduleKey),

  listScheduleRuns: (scheduleKey: string, limit = 30): Promise<ScheduleRunEntry[]> =>
    runtime.listScheduleRuns(scheduleKey, limit),

  callAnswerPlugin: (threadId: string, request: RichCallRequest, receiptKey: string): Promise<AnswerPluginCallOutcome> =>
    runtime.callAnswerPlugin(threadId, request, receiptKey),

  pauseSchedule: async (scheduleKey: string): Promise<{ ok: boolean }> => {
    await runtime.pauseSchedule(scheduleKey);
    return { ok: true };
  },

  resumeSchedule: async (scheduleKey: string): Promise<{ ok: boolean }> => {
    await runtime.resumeSchedule(scheduleKey);
    return { ok: true };
  },

  runScheduleNow: (scheduleKey: string): Promise<RunScheduleNowResult> =>
    runtime.runScheduleNow(scheduleKey),

  deleteSchedule: async (
    scheduleKey: string,
    target?: {
      source?: string | null;
      workingDir?: string | null;
      projectConfigId?: string | null;
    },
  ): Promise<{ ok: boolean }> => {
    await runtime.deleteSchedule(scheduleKey, target);
    return { ok: true };
  },

  markScheduleRunsRead: async (scheduleKey: string): Promise<{ ok: boolean }> => {
    await runtime.markScheduleRunsRead(scheduleKey);
    return { ok: true };
  },

  clearThreadAttention: (threadKey: string, stillViewing?: () => boolean): Promise<boolean> =>
    runtime.clearThreadAttention(threadKey, stillViewing),

  listRunners: (): Promise<{
    runners: RunnerDevice[];
    directoryConfirmed?: boolean;
    directoryComplete?: boolean;
    interruptedBySuspend?: boolean;
  }> => runtime.listRunners(),

  renameRunner: (deviceId: string, name: string): Promise<{ deviceId: string; name: string }> =>
    runtime.renameRunner(deviceId, name),

  deleteRunner: (
    deviceId: string,
    expectedScope: { region: AuthRegion; userId: string },
  ): Promise<{ deviceId: string; deleted: boolean }> => runtime.deleteRunner(deviceId, expectedScope),

  rejoinDevice: (expectedScope?: {
    region: AuthRegion;
    userId: string;
  }): Promise<{ agentNet: 'rejoined' | 'unavailable' }> => runtime.rejoinDevice(expectedScope),

  getRunnerMeta: (
    deviceId: string,
    opts?: { onlyStale?: boolean },
  ): Promise<RunnerMetaResponse> => runtime.getRunnerMeta(deviceId, opts),

  peekCachedRunnerMeta: (deviceId: string): RunnerMetaResponse | null =>
    runtime.peekCachedRunnerMeta(deviceId),

  getDeviceConfigSnapshot: (deviceId: string): DeviceConfigSnapshot | null =>
    runtime.getDeviceConfigSnapshot(deviceId),

  retainDeviceConfig: (deviceId: string): (() => void) =>
    runtime.retainDeviceConfig(deviceId),

  refreshRunnerPluginsForPicker: (deviceId: string): Promise<void> =>
    runtime.refreshRunnerPluginsForPicker(deviceId),

  refreshRunnerPluginsIfStale: (deviceId: string, maxAgeMs?: number): Promise<void> =>
    runtime.refreshRunnerPluginsIfStale(deviceId, maxAgeMs),

  getCachedRunnerMeta: (deviceId: string): Promise<RunnerMetaResponse | null> =>
    runtime.getCachedRunnerMeta(deviceId),

  peekCachedRunnerWorkdirs: (deviceId: string): string[] | null =>
    runtime.peekCachedRunnerWorkdirs(deviceId),

  getRunnerWorkdirs: (deviceId: string): Promise<string[]> =>
    runtime.getRunnerWorkdirs(deviceId),

  getRunnerProjectCatalog: (deviceId: string): Promise<RunnerProjectCatalog> =>
    runtime.getRunnerProjectCatalog(deviceId),

  saveRunnerProject: (deviceId: string, input: SaveRunnerProjectInput): Promise<{ dir: string }> =>
    runtime.saveRunnerProject(deviceId, input),

  removeRunnerProject: (deviceId: string, dir: string): Promise<void> =>
    runtime.removeRunnerProject(deviceId, dir),

  listRunnerDirectory: (deviceId: string, path: string): Promise<RunnerDirectoryListing> =>
    runtime.listRunnerDirectory(deviceId, path),

  createRunnerDirectory: (deviceId: string, path: string): Promise<string> =>
    runtime.createRunnerDirectory(deviceId, path),

  getRunnerProjectIconImage: (deviceId: string, dir: string): Promise<string | null> =>
    runtime.getRunnerProjectIconImage(deviceId, dir),

  peekCachedRunnerProjectAliases: (deviceId: string): RunnerProjectAliasesSnapshot | null =>
    runtime.peekCachedRunnerProjectAliases(deviceId),

  getRunnerProjectAliases: (deviceId: string): Promise<RunnerProjectAliasesSnapshot | null> =>
    runtime.getRunnerProjectAliases(deviceId),

  getRunnerProjectOrder: (deviceId: string): Promise<NaraProjectOrderSnapshot | null> =>
    runtime.getRunnerProjectOrder(deviceId),

  getRunnerRemoteCatalogs: (deviceId: string): Promise<RunnerRemoteCatalogsResult> =>
    runtime.getRunnerRemoteCatalogs(deviceId),

  readProviderUsage: (deviceId: string, signal?: AbortSignal): Promise<ProviderUsageDeviceRead> =>
    runtime.readProviderUsage(deviceId, signal),

  readUsageOverview: (deviceId: string, signal?: AbortSignal): Promise<UsageOverview | null> =>
    runtime.readUsageOverview(deviceId, signal),

  listSlashCommands: (params: ListSlashCommandsParams): Promise<ListSlashCommandsResult> =>
    runtime.listSlashCommands(params),

  resolveInteraction: async (
    executorId: string,
    requestId: string,
    decision: unknown,
  ): Promise<{ ok: boolean }> => {
    await runtime.resolveInteraction(executorId, requestId, decision);
    return { ok: true };
  },

  getThreadModelSwitchIntent: (threadId: string): Promise<ThreadModelSwitchIntent | null> =>
    runtime.getThreadModelSwitchIntent(threadId),

  switchThreadModel: (
    threadId: string,
    payload: SwitchThreadModelPayload,
    opts?: {
      current?: ThreadModelRoute;
      pendingIntent?: ThreadModelSwitchIntent | null;
    },
  ): Promise<SwitchThreadModelResult> => runtime.switchThreadModel(threadId, payload, opts),

  setThreadPermissionMode: (
    threadId: string,
    mode: string,
  ): Promise<{ hostPatchedDuringSwitch: boolean }> =>
    runtime.setThreadPermissionMode(threadId, mode),

  getTabLeadership: (): 'leader' | 'standby' => runtime.getTabLeadership(),

  getLeaderBuildVersion: (): string | null => runtime.getLeaderBuildVersion(),

  claimTabLeadership: (): void => runtime.claimTabLeadership(),

  getCloudAuthContext: (opts?: { forceRefresh?: boolean }): Promise<CloudAuthContext | null> =>
    runtime.getCloudAuthContext(opts),

  isDraftCloudSocketConnected: (accountScope: string): boolean =>
    draftCloudSocket.isConnected(accountScope),

  peekThreadLiveState: (threadId: string): ThreadLiveSnapshot | null =>
    runtime.peekThreadLiveState(threadId),

  peekPendingCreations: (): Record<string, PendingThreadCreation> =>
    runtime.peekPendingCreations(),

  publishPendingCreationsPatch: (patch: Record<string, PendingThreadCreation | null>): void =>
    runtime.publishPendingCreationsPatch(patch),

  subscribeEvents: (listener: (event: NaraRuntimeEvent) => void): (() => void) =>
    runtime.onEvent(listener),

  listOrcaWorkers: (leadThreadId: string): Promise<OrcaTeamWorker[]> =>
    runtime.listOrcaWorkers(leadThreadId),

  getOrcaLeadByWorkerThread: (workerThreadId: string): Promise<string | null> =>
    runtime.getOrcaLeadByWorkerThread(workerThreadId),

  manageDevice: (deviceId: string, command: DeviceManageCommand): Promise<DeviceManageResult> =>
    runtime.manageDevice(deviceId, command),

  getOrcaCollaborationSettings: (executorId: string): Promise<OrcaCollaborationSettings> =>
    runtime.getOrcaCollaborationSettings(executorId),

  getOrcaCollabPolicy: (
    executorId: string,
    workspaceKind: 'project' | 'dialogue',
    workingDir?: string | null,
  ): Promise<OrcaCollabPolicyResult> =>
    runtime.getOrcaCollabPolicy(executorId, workspaceKind, workingDir),

  listOrcaExecutionDevices: (executorId: string): Promise<OrcaExecutionDeviceOption[]> =>
    runtime.listOrcaExecutionDevices(executorId),

  readOrcaWorkerProjectSupport: (executorId: string): Promise<OrcaWorkerProjectSupport> =>
    runtime.readOrcaWorkerProjectSupport(executorId),

  getOrcaWorkerProjectContext: (leadThreadId: string): Promise<OrcaWorkerProjectContext> =>
    runtime.getOrcaWorkerProjectContext(leadThreadId),

  probeOrcaWorkerProject: (leadThreadId: string, directory: string): Promise<OrcaWorkerProjectInfo> =>
    runtime.probeOrcaWorkerProject(leadThreadId, directory),

  enableOrcaTeam: (
    leadThreadId: string,
    options: OrcaEnableTeamOptions,
  ): Promise<OrcaTeamMutationResult> => runtime.enableOrcaTeam(leadThreadId, options),

  disableOrcaTeam: (leadThreadId: string): Promise<void> => runtime.disableOrcaTeam(leadThreadId),

  createOrcaWorker: (
    leadThreadId: string,
    options: OrcaCreateWorkerOptions,
  ): Promise<OrcaTeamMutationResult> => runtime.createOrcaWorker(leadThreadId, options),

  switchOrcaWorkerFocus: (leadThreadId: string, workerIdOrLabel: string): Promise<void> =>
    runtime.switchOrcaWorkerFocus(leadThreadId, workerIdOrLabel),

  acknowledgeOrcaWorkerDone: (leadThreadId: string, workerId: string): Promise<void> =>
    runtime.acknowledgeOrcaWorkerDone(leadThreadId, workerId),

  updateOrcaWorker: (
    leadThreadId: string,
    workerId: string,
    patch: OrcaUpdateWorkerOptions,
  ): Promise<void> => runtime.updateOrcaWorker(leadThreadId, workerId, patch),

  archiveOrcaWorker: (leadThreadId: string, workerId: string): Promise<void> =>
    runtime.archiveOrcaWorker(leadThreadId, workerId),

  listBackgroundCommands: (threadId: string): Promise<unknown> =>
    runtime.listBackgroundCommands(threadId),

  readBackgroundCommandOutput: (threadId: string, taskId: string): Promise<unknown> =>
    runtime.readBackgroundCommandOutput(threadId, taskId),

  stopBackgroundCommand: (threadId: string, taskId: string): Promise<void> =>
    runtime.stopBackgroundCommand(threadId, taskId),
};
