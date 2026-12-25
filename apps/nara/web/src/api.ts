import type { PrDetailKind, PrIdentity, SessionDeleteTarget } from '@cindy/maker-shared';
import type { NaraSerializedAttachment } from './attachments';
import { createDemoRuntime, parseDemoScenario } from './dev/demoRuntime';
import { draftCloudSocket } from './draftCloudSocket';
import {
  browserRuntime,
  type ExecutorComposerPrefsPatch,
  type ScopePrefsPatch,
} from './net/browserRuntime';
import type {
  CloudAuthContext,
  NaraRuntime,
  NaraRuntimeEvent,
  QuestionSupplement,
  ScheduleDeleteTarget,
  SendMessageOptions,
} from './net/runtimeContract';
import type { ThreadLiveSnapshot } from './net/threadLiveState';
import type { ThreadInputProjection } from './types';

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

const wrapOk =
  <TArgs extends readonly unknown[]>(fn: (...args: TArgs) => Promise<void>) =>
  async (...args: TArgs): Promise<{ ok: boolean }> => {
    await fn(...args);
    return { ok: true };
  };

const inFlightLocalThreadDeletes = new Map<string, Promise<void>>();

const apiOverrides = {
  getState: () => runtime.bootstrap(),
  selectSsoAccount: (loginId: string, accountId: string) => runtime.selectAccount(loginId, accountId),
  subscribeEvents: (listener: (event: NaraRuntimeEvent) => void) => runtime.onEvent(listener),
  requestSsoCode: wrapOk((loginId: string) => runtime.requestSsoCode(loginId)),
  logout: wrapOk(() => runtime.logout()),
  subscribeThread: wrapOk((threadId: string, previousThreadId?: string | null) =>
    runtime.subscribeThread(threadId, previousThreadId),
  ),
  unsubscribeThread: wrapOk((threadId: string) => runtime.unsubscribeThread(threadId)),
  sendMessage: async (
    threadId: string,
    text: string,
    mode: 'send' | 'steer' | 'enqueue' = 'send',
    attachments: readonly NaraSerializedAttachment[] = [],
    opts?: SendMessageOptions,
  ): Promise<{ ok: boolean; inputProjection: ThreadInputProjection | null }> => ({
    ok: true,
    inputProjection: await runtime.sendMessage(threadId, text, mode, attachments, opts),
  }),
  sendQuestionSupplement: (threadId: string, supplement: QuestionSupplement) =>
    runtime.sendQuestionSupplement(threadId, supplement),
  abortThread: async (
    threadId: string,
  ): Promise<{ ok: boolean; inputProjection: ThreadInputProjection | null }> => ({
    ok: true,
    inputProjection: await runtime.abortThread(threadId),
  }),
  archiveThread: wrapOk(
    (
      threadId: string,
      status: 'active' | 'archived' = 'archived',
      opts?: { discardWorktreeChanges?: true },
    ) => runtime.archiveThread(threadId, status, opts),
  ),
  deleteThread: async (
    threadId: string,
    opts?: { deleteTarget?: SessionDeleteTarget },
  ): Promise<{ ok: boolean }> => {
    const request = runtime.deleteThread(threadId, opts);
    const settled = request.then(
      () => undefined,
      () => undefined,
    );
    inFlightLocalThreadDeletes.set(threadId, settled);
    try {
      await request;
      return { ok: true };
    } finally {
      if (inFlightLocalThreadDeletes.get(threadId) === settled) {
        inFlightLocalThreadDeletes.delete(threadId);
      }
    }
  },
  getInFlightLocalThreadDelete: (threadId: string): Promise<void> | null =>
    inFlightLocalThreadDeletes.get(threadId) ?? null,
  pauseSchedule: wrapOk((scheduleKey: string) => runtime.pauseSchedule(scheduleKey)),
  resumeSchedule: wrapOk((scheduleKey: string) => runtime.resumeSchedule(scheduleKey)),
  deleteSchedule: wrapOk((scheduleKey: string, target?: ScheduleDeleteTarget) =>
    runtime.deleteSchedule(scheduleKey, target),
  ),
  markScheduleRunsRead: wrapOk((scheduleKey: string) => runtime.markScheduleRunsRead(scheduleKey)),
  resolveInteraction: wrapOk((executorId: string, requestId: string, decision: unknown) =>
    runtime.resolveInteraction(executorId, requestId, decision),
  ),
  listThreads: (
    status: 'active' | 'archived' = 'active',
    limit = 80,
    executorId?: string | null,
    force = false,
    onlyRunnerIds?: readonly string[] | null,
  ) => runtime.listThreads(status, limit, executorId, force, onlyRunnerIds),
  getCachedThreads: (status: 'active' | 'archived' = 'active') => runtime.getCachedThreads(status),
  getThreadMessages: (threadId: string, limit = 80) => runtime.getThreadMessages(threadId, limit),
  getMessagesAroundClientId: (threadId: string, messageClientId: string, radius = 20) =>
    runtime.getMessagesAroundClientId(threadId, messageClientId, radius),
  getPrDetails: (
    threadId: string,
    ref: PrIdentity,
    kinds: readonly PrDetailKind[],
    refresh = false,
    headSha: string | null = null,
  ) => runtime.getPrDetails(threadId, ref, kinds, refresh, headSha),
  listSchedules: (force = false, targetDeviceIds?: readonly string[] | null) =>
    runtime.listSchedules(force, targetDeviceIds),
  listScheduleRuns: (scheduleKey: string, limit = 30) => runtime.listScheduleRuns(scheduleKey, limit),
  saveScopePrefs: (patch: ScopePrefsPatch) => runtime.saveScopePrefs(patch),
  saveExecutorComposerPrefs: (
    deviceId: string,
    patch: ExecutorComposerPrefsPatch,
    expectedScope?: string | null,
  ) => runtime.saveExecutorComposerPrefs(deviceId, patch, expectedScope),
  isDraftCloudSocketConnected: (accountScope: string): boolean =>
    draftCloudSocket.isConnected(accountScope),
};

type DirectApiKey = Exclude<
  keyof NaraRuntime,
  'bootstrap' | 'selectAccount' | 'onEvent' | keyof typeof apiOverrides
>;

const DIRECT_API_KEYS: readonly DirectApiKey[] = Object.keys({
  setRegion: 1,
  getProviders: 1,
  startSocial: 1,
  requestCode: 1,
  verifyCode: 1,
  discoverSso: 1,
  startSso: 1,
  getSsoStatus: 1,
  verifySsoCode: 1,
  getLastScopePrefs: 1,
  getLastExecutorComposerPrefs: 1,
  createThread: 1,
  loadOlderThreadMessages: 1,
  loadThreadWorkDetails: 1,
  getThreadSession: 1,
  getThreadInputProjection: 1,
  peekCachedThreadMessages: 1,
  getCachedThreadMessages: 1,
  prefetchThreadMessages: 1,
  hasUnopenedThreadPrefetch: 1,
  flushCache: 1,
  uploadAttachment: 1,
  discardUploadedAttachment: 1,
  fetchRemoteMedia: 1,
  loadCachedAvatar: 1,
  invalidateCachedAvatar: 1,
  touchCachedAvatar: 1,
  setThreadPlanMode: 1,
  getThreadGoal: 1,
  setThreadGoal: 1,
  updateThreadGoal: 1,
  pauseThreadGoal: 1,
  resumeThreadGoal: 1,
  clearThreadGoal: 1,
  setQueuedInputHold: 1,
  clearThreadContext: 1,
  startSessionReview: 1,
  scanAtResources: 1,
  resumeThreadQueue: 1,
  retryThreadInputError: 1,
  clearThreadInputError: 1,
  cancelThreadAutoContinue: 1,
  removeQueuedInput: 1,
  moveQueuedInput: 1,
  mutateUnsentInput: 1,
  withdrawQueuedInput: 1,
  getQueuedInputReceipt: 1,
  setQueuedInputEditLock: 1,
  steerQueuedInput: 1,
  patchThreadMeta: 1,
  forkThread: 1,
  deleteMessage: 1,
  commitRewind: 1,
  previewRewind: 1,
  readMessageNavIndex: 1,
  retryImageDelivery: 1,
  listSubagentRuns: 1,
  readSubagentRun: 1,
  readSubagentTranscript: 1,
  readWorkflowProgress: 1,
  regenerateThreadTitle: 1,
  getWorktreeRemovalPreview: 1,
  getThreadPrStatus: 1,
  executeTaskTags: 1,
  moveThreadToProject: 1,
  getRunnerProjects: 1,
  invokeSharedTaskHost: 1,
  remoteDesktopRequest: 1,
  remoteDesktopIce: 1,
  remoteResourceManifest: 1,
  remoteResourceList: 1,
  remoteResourceGet: 1,
  remoteResourceInvoke: 1,
  pluginOauthRequest: 1,
  readScheduleRecord: 1,
  createSchedule: 1,
  updateSchedule: 1,
  listScheduleTemplates: 1,
  getScheduleWriteSupport: 1,
  getScheduleRuntimeState: 1,
  deleteScheduleRun: 1,
  markAllScheduleRunsRead: 1,
  listPendingAutomationImports: 1,
  approveAutomationImport: 1,
  gitReviewRemoteOp: 1,
  fileBrowserRemoteOp: 1,
  applyTurnChangeSet: 1,
  getWorktreeRestoreState: 1,
  restoreThreadWorktree: 1,
  detectWorktreeRepo: 1,
  listWorktreeBranches: 1,
  previewProjectArchive: 1,
  applyProjectArchive: 1,
  readMachineStatus: 1,
  readDesktopUpdateStatus: 1,
  mcpAppsInvoke: 1,
  peerSupportsViewPackage: 1,
  navigateDeviceSettings: 1,
  getSchedule: 1,
  getScheduleInflightCount: 1,
  callAnswerPlugin: 1,
  runScheduleNow: 1,
  clearThreadAttention: 1,
  markThreadUnread: 1,
  listRunners: 1,
  autoRefreshRunnerModels: 1,
  renameRunner: 1,
  deleteRunner: 1,
  rejoinDevice: 1,
  getRunnerMeta: 1,
  peekCachedRunnerMeta: 1,
  getDeviceConfigSnapshot: 1,
  retainDeviceConfig: 1,
  retainBotGroupView: 1,
  refreshRunnerPluginsForPicker: 1,
  refreshRunnerPluginsIfStale: 1,
  getCachedRunnerMeta: 1,
  peekCachedRunnerWorkdirs: 1,
  getRunnerWorkdirs: 1,
  getRunnerProjectCatalog: 1,
  searchRunnerConversations: 1,
  saveRunnerProject: 1,
  removeRunnerProject: 1,
  listRunnerDirectory: 1,
  createRunnerDirectory: 1,
  getRunnerProjectIconImage: 1,
  peekCachedRunnerProjectAliases: 1,
  getRunnerProjectAliases: 1,
  getRunnerProjectOrder: 1,
  getRunnerRemoteCatalogs: 1,
  readProviderUsage: 1,
  readUsageOverview: 1,
  listSlashCommands: 1,
  getThreadModelSwitchIntent: 1,
  switchThreadModel: 1,
  setThreadPermissionMode: 1,
  getTabLeadership: 1,
  getLeaderBuildVersion: 1,
  getStateSnapshot: 1,
  claimTabLeadership: 1,
  getCloudAuthContext: 1,
  peekThreadLiveState: 1,
  peekPendingCreations: 1,
  publishPendingCreationsPatch: 1,
  listOrcaWorkers: 1,
  getOrcaLeadByWorkerThread: 1,
  manageDevice: 1,
  getOrcaCollaborationSettings: 1,
  getOrcaCollabPolicy: 1,
  listOrcaExecutionDevices: 1,
  readOrcaWorkerProjectSupport: 1,
  getOrcaWorkerProjectContext: 1,
  probeOrcaWorkerProject: 1,
  enableOrcaTeam: 1,
  disableOrcaTeam: 1,
  createOrcaWorker: 1,
  switchOrcaWorkerFocus: 1,
  acknowledgeOrcaWorkerDone: 1,
  updateOrcaWorker: 1,
  archiveOrcaWorker: 1,
  listBackgroundCommands: 1,
  readBackgroundCommandOutput: 1,
  stopBackgroundCommand: 1,
  compactThread: 1,
  getSessionEstimatedValue: 1,
  getThreadContextUsage: 1,
  getClaudeSessionRoute: 1,
  getModelContextLimit: 1,
} satisfies Record<DirectApiKey, 1>) as DirectApiKey[];

function bindDirectRuntimeMethods(target: NaraRuntime): Pick<NaraRuntime, DirectApiKey> {
  const out: Record<string, unknown> = {};
  const record = target as unknown as Record<string, (...args: unknown[]) => unknown>;
  for (const key of DIRECT_API_KEYS) {
    out[key] = (...args: unknown[]) => record[key](...args);
  }
  return out as Pick<NaraRuntime, DirectApiKey>;
}

export type NaraApi = Pick<NaraRuntime, DirectApiKey> & typeof apiOverrides;

export const api: NaraApi = {
  ...bindDirectRuntimeMethods(runtime),
  ...apiOverrides,
};
