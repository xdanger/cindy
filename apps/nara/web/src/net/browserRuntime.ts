/**
 * Unified browser-direct runtime wiring `BrowserAuth`, `BrowserNaraController`,
 * and `BrowserThreadAggregator` into one event-emitting facade for the React UI.
 */
import { readRuntimeLocale, translateRuntime } from '../i18n/runtimeBridge';
import {
  defaultClassicalReplyStyleFor,
  replyStyleFamilyOf,
} from '@cindy/maker-shared/classical-reply';
import {
  buildRemoteThumbCacheKey,
  createMediaExceedsMaxBytesError,
  createMediaPreflightUnsupportedError,
  remoteMediaCache,
  remoteVideoCache,
  sentMediaPreviewCache,
  type AcquiredRemoteMediaEntry,
} from './browserMedia';
import {
  buildSharedTaskInvitationLink,
  confirmRemoteSessionDeletion,
  DEVICE_LINK_CAPABILITY_HISTORY_VIEW_V1,
  DEVICE_REMOTE_SETTINGS_CHANNEL,
  ORCA_EXECUTION_DEVICES_CHANNEL,
  projectionContainsInput,
  resolveRemoteInvokeTimeoutMs,
  SESSION_DELETE_STATUS_CHANNEL,
  SHARED_TASK_HOST_CHANNEL,
  TASK_MIGRATION_CHANNEL,
  type SharedTaskHostCommand,
  type TaskMigrationView,
  type Topic,
  REMOTE_DESKTOP_CHANNEL,
  type DesktopVideoIceConfig,
  type RemoteDesktopRequest,
  REMOTE_DESKTOP_HEARTBEAT_TIMEOUT_MS,
  REMOTE_DESKTOP_INVOKE_MS,
  type UnsentInputMutation,
} from '@cindy/device-link';
import {
  isAnsweredAsyncQuestionClientId,
  isAsyncQuestionReplyClientId,
  isAutoSentQueueItem,
  isOrcaQueueItem,
  isRemoteExecBackgroundWakeupClientId,
  hasBlockingQueueInteractionLock,
  isSyntheticTriggerText,
  mapVisibleQueueTargetIndex,
  normalizeTaskTags,
  patchSessionWithDeleteTarget,
  prStatusKey,
  prStatusQuery,
  queueItemVisibleText,
  readPrDetails,
  remotePrStatuses,
  EMPTY_PR_DETAILS,
  type PrDetailKind,
  type PrDetails,
  type PrIdentity,
  type PrStatusResult,
  type SessionDeleteTarget,
  type TaskTagRequest,
  type TaskTagResult,
} from '@cindy/maker-shared';
import {
  DEFAULT_ORCA_COLLABORATION_SETTINGS,
  parseOrcaCollaborationSettings,
  parseOrcaTeamWorkers,
  readOrcaCollabPolicy,
  readOrcaTeamLeadSessionId,
  type OrcaCollaborationSettings,
  type OrcaTeamWorker,
} from '@cindy/maker-shared/orca-team';
import { normalizeMobileAgentCapabilities } from '@cindy/maker-shared/agent-capabilities';
import {
  hasOrcaWorkerProjectFields,
  ORCA_WORKER_PROJECT_CONTEXT_CHANNEL,
  orcaWorkerProjectAllowed,
  orcaWorkerProjectUnsupportedError,
  parseOrcaWorkerProjectContext,
  parseOrcaWorkerProjectInfo,
  readOrcaWorkerProjectSupport,
} from '../orcaWorkerProject';
import {
  createForkRequestId,
  recoverForkRequest,
  shouldForgetForkRequest,
  type ForkOutcome,
  type ForkReceipt,
  type ForkRequest,
} from '@cindy/maker-shared/fork-request';
import type { AuthRegion, ProviderConfig, SocialProvider } from '@cindy/auth-client';
import {
  buildPersistFileRefs,
  buildPersistImageRefs,
  categorizeAttachment,
  getManagedDesktopAttachmentUrl,
  MAX_ATTACHMENTS,
  stringifyPersistedUserContent,
  type NaraPersistFileRef,
  type NaraPersistImageRef,
  type NaraSerializedAttachment,
} from '../attachments';
import { AUTH_REQUEST_TIMEOUT_MS, BrowserAuth, REGION_PUBLIC_ENDPOINTS } from './browserAuth';
import {
  beginModelNameCacheSignOut,
  clearAllScopedModelNameCache,
  clearScopedModelNameCache,
  endModelNameCacheSignOut,
  readModelNameInvalidationGenerations,
  recordRunnerMetaModelNames,
  type ModelNameInvalidationGenerations,
} from '../modelNameCache';
import {
  beginThreadProjectFilterSignOut,
  clearAllScopedThreadProjectFilters,
  clearScopedThreadProjectFilters,
  endThreadProjectFilterSignOut,
} from '../threadFilters';
import { randomUuid } from './browserCrypto';
import {
  BrowserNaraController,
  getDeviceListSnapshotMeta,
  type BrowserControllerEvent,
} from './browserController';
import {
  DeviceConfigSyncStore,
  extractVisibleWorkdirs,
  type ConfigDomain,
  type DeviceConfigSnapshot,
} from './deviceConfigStore';
import {
  DEFAULT_MAX_MESSAGES_PER_THREAD,
  DEFAULT_MAX_THREAD_MESSAGES,
  NaraLocalCache,
  boundThreadMessagesResponse,
  cloneExecutorComposerPrefs,
  mergeExecutorComposerPrefs,
  resolveAuthCacheScope,
  type CacheInvalidationSnapshot,
  type CachedComposerModelPref,
  type CachedExecutorComposerPrefs,
  type CachedLastViewedRoute,
  type CachedScopePrefs,
  type CachedThreadsSnapshotEntry,
  type ExecutorComposerPrefsPatch,
  type ScopePrefsPatch,
  type ThreadsSnapshotStatus,
} from './localCache';
import { TabConnectionLeader, type TabLeadershipState } from './tabLeader';
import {
  readDeviceProviderUsage,
  readDeviceUsageOverview,
  type ProviderUsageDeviceRead,
} from './providerUsageRead';
import type { UsageOverview } from '../providerUsage';
import {
  DEVICE_MANAGE_INSECURE,
  DEVICE_MANAGE_OUTDATED,
  deviceManageError,
  parseDeviceManageReply,
  type DeviceManageCommand,
  type DeviceManageResult,
} from '../mcpSettings';
import { TabSyncHub, type RpcHandlerContext } from './tabSyncHub';
import { getCurrentBuildVersion, getCurrentRuntimeVersion } from '../versionUpdate';
import { getOrCreateShellSingleton } from '../shellHost';
import { ThreadLiveStateStore, type ThreadLiveSnapshot } from './threadLiveState';
import { readAutoResumeRecovery } from '../modelRetry';
import { readNetworkRecoveryWait, readUsageLimitWait } from '../autoContinueWait';
import { BrowserThreadAggregator, makeThreadKey, parseThreadKey } from './threads';
import { threadDraftSync } from '../draftSync';
import { newThreadDraftStore } from '../newThreadDraftStore';
import { clearRichAnswerViewState } from '../richAnswerStore';
import { isPrReadUnsupportedError, selectSessionPrRefs, type ThreadPrEntry } from '../prStatus';
import { clearThreadPrStatusCache } from '../threadPrStatusCache';
import {
  RICH_ANSWER_CALL_CHANNEL,
  type RichCallRequest,
  type RichPluginCallResult,
} from '@cindy/maker-shared/rich-answer';
import {
  PROJECT_ALIASES_GET_CHANNEL,
  PROJECT_SETTINGS_SET_CHANNEL,
  parseHostProjectAliasesSnapshot,
  type HostProjectAliasesSnapshot,
} from '@cindy/maker-shared/project-alias-sync';
import { isTeammateProjectPath } from '@cindy/maker-shared/teammate-project';
import {
  SETTINGS_NAVIGATE_CHANNEL,
  parseSettingsNavigationTarget,
  type SettingsNavigationTarget,
} from '@cindy/maker-shared/settings-navigation';
import { draftCloudSocket, makeDraftScopeFromAuth } from '../draftCloudSocket';
import {
  applyTurnCostPatchToMessages,
  buildTurnCostAgentMetaPatch,
} from '../transcriptModel';
import {
  applyHistoryWorkPatchToMessages,
  flattenHistoryViewPage,
  HISTORY_VIEW_CHANGED_CHANNEL,
  HISTORY_WORK_PATCH_CHANNEL,
  HISTORY_WORK_ROLE,
  isBufferedPushCoveredByHistoryWork,
  isHistoryDetailPage,
  isHistoryViewPage,
  isHistoryViewPermanentlyUnsupported,
  isHistoryViewUnavailable,
  isHistoryWorkPatch,
  isMessageCoveredByHistoryWork,
  type HistoryWorkPatch,
  type HistoryWorkReference,
} from '../historyView';
import {
  applyRevalidatedOlderPage,
  extractDeletedMessageIds,
  extractSessionClearedAt,
  filterStrictlyOlderMessages,
  hasRemoteRowsTrimmed,
  mergeFreshLatestPage,
  parseMessageTimestamp,
  removeDeletedMessages,
  resolvePagedMessages,
  unwrapMessages,
} from '../messageOrder';
import { replaceWithSettledRow, type PendingThreadCreation } from '../pendingThreadCreation';
import {
  normalizeAgentKindToHarness,
  normalizeModelSpeed,
  planThreadModelSwitch,
  type ThreadModelRoute,
} from '../modelPickerPure';
import {
  mergeSlashCommands,
  normalizeAgentBuiltinCommands,
  normalizeAgentSkillCommands,
  normalizePiRuntimeStatus,
  resetSlashCommandCache,
  type ListSlashCommandsParams,
  type ListSlashCommandsResult,
  type SlashCommandRange,
} from '../slashCommands';
import type {
  AppStateResponse,
  AuthState,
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
  RunnerSyncError,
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
  UnsentQueuedInput,
  QueuedInputItem,
  ThreadModelSwitchIntent,
  SyncProvenance,
  ThreadsResponse,
  WorktreeRemovalPreflight,
} from '../types';
import {
  parseRemoteSchedule,
  parseScheduleRuns,
  parseScheduleSidebarIndex,
  shouldRefreshSchedulesForEvent,
  sortUnifiedSchedules,
} from '../schedules';
import { PROJECT_DEVICE_OUTDATED } from '../projects';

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
  | { type: 'orca-workers-changed'; data: { executorId: string; leadSessionId: string; leadThreadId: string } }
  | { type: 'schedules-changed'; data: { reason: string; executorId?: string; scheduleId?: string } }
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

const USAGE_PROVIDER_LIST_TTL_MS = 10 * 60_000;
const USAGE_PROVIDER_LIST_PUSH_CHANNELS: ReadonlySet<string> = new Set([
  'maker:provider:changed',
  'provider-group:changed',
  'subscription-accounts:changed',
]);

/**
 * Transcript prefetch (sidebar hover/focus/press and the post-startup warm-up) reads IndexedDB
 * only. These bounds keep a pointer sweep over a long list from turning into a burst of
 * transcript deserialization or from flushing transcripts the user actually opened.
 */
/** Opening the link (up to 30s) and carrying the answer back to the asking tab. */
const REMOTE_DESKTOP_PROXY_MARGIN_MS = 35_000;
const THREAD_PREFETCH_MAX_CONCURRENT = 2;
const THREAD_PREFETCH_MAX_QUEUED = 6;
/** Never-opened prefetched transcripts may hold at most this many of the in-memory LRU slots. */
const THREAD_PREFETCH_MAX_SPECULATIVE = 8;
const THREAD_PREFETCH_WARMUP_COUNT = 4;
const THREAD_PREFETCH_WARMUP_IDLE_TIMEOUT_MS = 2_000;
const THREAD_PREFETCH_WARMUP_FALLBACK_DELAY_MS = 300;

const ANSWER_PLUGIN_CALL_RPC_TIMEOUT_MS =
  (resolveRemoteInvokeTimeoutMs(RICH_ANSWER_CALL_CHANNEL) ?? 330_000) + 15_000;
const ORCA_WORKER_ARCHIVE_INVOKE_TIMEOUT_MS = 65_000;
const ORCA_WORKER_ARCHIVE_RPC_TIMEOUT_MS = ORCA_WORKER_ARCHIVE_INVOKE_TIMEOUT_MS + 30_000 + 10_000 + 5_000;
/**
 * Standby-tab RPC budgets sized above the leader's sequential weak-network deadlines so follower
 * tabs do not discard valid in-flight leader work at TabSyncHub's 35s default.
 */
const DISCOVER_SSO_RPC_TIMEOUT_MS = AUTH_REQUEST_TIMEOUT_MS * 2 + 5_000;
// `BrowserAuth.refreshAccessToken()` may retry once if another tab rotates the stored token.
const REFRESH_WITH_ROTATION_RETRY_MS = AUTH_REQUEST_TIMEOUT_MS * 2;
const OFFICIAL_FETCH_WITH_REFRESH_MS = 18_000 * 2 + REFRESH_WITH_ROTATION_RETRY_MS;
const LIST_RUNNERS_RPC_TIMEOUT_MS = OFFICIAL_FETCH_WITH_REFRESH_MS + 5_000;
// `DeviceLinkClient` allows up to 10s send-admission wait before first socket write + 30s response.
const RUNNER_INVOKE_BUDGET_MS = 40_000;
// Directory read (with 401 refresh + rotation retry) + 30s link open + 40s runner invoke + slack.
const LIST_SCHEDULES_RPC_TIMEOUT_MS =
  OFFICIAL_FETCH_WITH_REFRESH_MS + 30_000 + RUNNER_INVOKE_BUDGET_MS + 5_000;
// Also covers sequential Buddy session hydration (`local-db:sessions:get-many`) after `sessions:list`.
const LIST_THREADS_RPC_TIMEOUT_MS = LIST_SCHEDULES_RPC_TIMEOUT_MS + RUNNER_INVOKE_BUDGET_MS;
const RUNNER_INVOKE_RPC_TIMEOUT_MS = 30_000 + RUNNER_INVOKE_BUDGET_MS + 5_000;
const QUEUE_MOVE_RPC_TIMEOUT_MS = 30_000 + RUNNER_INVOKE_BUDGET_MS * 3 + 5_000;
// Cold enrollment (with 401 refresh + rotation retry) + 10s directory + 10s Agent-Net PATCH + 18s Device-Link PATCH + slack.
const RENAME_RUNNER_RPC_TIMEOUT_MS = OFFICIAL_FETCH_WITH_REFRESH_MS + 10_000 + 10_000 + 18_000 + 5_000;
// Enrollment, the signed directory read, then the Device Link and Agent-Net deletes run in sequence.
const DELETE_RUNNER_RPC_TIMEOUT_MS = OFFICIAL_FETCH_WITH_REFRESH_MS + 10_000 + 10_000 + 18_000 + 18_000 + 5_000;
// Device-Link rejoin (with 401 refresh + rotation retry) + 18s Agent-Net enrollment + slack.
const REJOIN_DEVICE_RPC_TIMEOUT_MS = OFFICIAL_FETCH_WITH_REFRESH_MS + 18_000 + 5_000;

/**
 * Refusals the device raises before it resolves or runs the tool (see Desktop's
 * `mcp-apps/answerPluginCall.ts` and its handler in `mcp-apps/ipc.ts`). Only these, and a
 * device too old to know the channel, prove that nothing ran.
 */
const ANSWER_CALL_REFUSED_BEFORE_RUNNING =
  /\b(?:ANSWER_CALL_OWNER_ONLY|ANSWER_CALL_INVALID_REQUEST|ANSWER_CALL_BUSY|ANSWER_CALL_REMOTE_UNSUPPORTED|ANSWER_CALL_NOT_READY|CHANNEL_NOT_ALLOWED)\b/;

function refusedBeforeRunning(err: unknown): boolean {
  if (!err || typeof err !== 'object' || !(err as { deviceAnswered?: unknown }).deviceAnswered) return false;
  return ANSWER_CALL_REFUSED_BEFORE_RUNNING.test(err instanceof Error ? err.message : '');
}

/** POSIX root, Windows drive, or UNC: a path the device opens as written. */
function isAbsoluteDevicePath(path: string): boolean {
  return path.startsWith('/') || path.startsWith('\\\\') || /^[A-Za-z]:[\\/]/.test(path);
}

/**
 * Whether a device answered that it does not have the channel at all: it either refuses the
 * channel or, allowing it without a handler, reports that wrapped in IPC_ERROR. Anchored at the
 * start, so an error that merely quotes such text further in is not mistaken for it.
 */
function deviceLacksChannel(err: unknown): boolean {
  return /^\[(?:DEVICE_LINK_)?CHANNEL_NOT_ALLOWED\]|^\[(?:IPC_ERROR\] \[)?NOT_FOUND\] no local IPC handler\b/.test(
    err instanceof Error ? err.message : '',
  );
}

const WORKDIR_ERROR_KEYS = {
  REMOTE_WORKDIR_INVALID: 'runtime.errWorkdirInvalid',
  REMOTE_WORKDIR_NOT_FOUND: 'runtime.errWorkdirNotFound',
  REMOTE_WORKDIR_NOT_DIRECTORY: 'runtime.errWorkdirNotDirectory',
  REMOTE_WORKDIR_UNAVAILABLE: 'runtime.errWorkdirUnavailable',
} as const;

/** Desktop reports a rejected working directory as `[IPC_ERROR] [REMOTE_WORKDIR_*] <English text>`. */
function localizeWorkingDirError(err: unknown): unknown {
  const code = /\[(REMOTE_WORKDIR_[A-Z_]+)\]/.exec(err instanceof Error ? err.message : '')?.[1];
  const key = code ? WORKDIR_ERROR_KEYS[code as keyof typeof WORKDIR_ERROR_KEYS] : undefined;
  if (!key || !(err instanceof Error)) return err;
  err.message = translateRuntime(key);
  return err;
}

/** The request reached the link but its outcome is not known: the plugin tool may or may not have run. */
export type AnswerPluginCallOutcome = RichPluginCallResult | { ok: false; message: ''; unconfirmed: true };
const ANSWER_PLUGIN_CALL_UNCONFIRMED: AnswerPluginCallOutcome = { ok: false, message: '', unconfirmed: true };

/**
 * Outcome of one IndexedDB transcript read. `missing` means nothing is cached for the thread;
 * `data: null` without it means a result was read but not kept (superseded, or no room).
 */
interface LocalTranscriptRead {
  data: ThreadMessagesResponse | null;
  missing?: true;
}

export interface BrowserNaraRuntimeOptions {
  localCache?: NaraLocalCache;
  tabLeader?: TabConnectionLeader;
  hubChannelName?: string;
}

interface FullSyncStatePayload {
  state: AppStateResponse;
  liveSnapshots: ThreadLiveSnapshot[];
  deviceConfigs: Array<[string, DeviceConfigSnapshot]>;
  pendingCreations: Record<string, PendingThreadCreation>;
  cachedRunners: RunnerDevice[];
  scopePrefs: CachedScopePrefs | null;
  executorPrefs: Array<[string, CachedExecutorComposerPrefs]>;
}

function sanitizePendingCreationsForBroadcast(
  map: Readonly<Record<string, PendingThreadCreation>>,
): Record<string, PendingThreadCreation> {
  const out: Record<string, PendingThreadCreation> = {};
  for (const [id, entry] of Object.entries(map)) {
    if (!entry) continue;
    out[id] = {
      ...entry,
      draftFiles: entry.draftFiles
        ? entry.draftFiles.map((att) => ({ file: null, uploaded: { ...att.uploaded } }))
        : undefined,
    };
  }
  return out;
}

interface OlderAnchorRevalidationEntry {
  scope: string | null;
  executorId: string;
  sessionId: string;
  beforeId: string;
  beforeTs?: number;
  beforeRowid?: number;
  pageSize: number;
  clearedAt: number | null;
  cachedMessages: RawMessage[];
  cachedHasMoreOlder: boolean;
}

export type SupportedQueuedAgentKind = 'claude-code' | 'codex' | 'pi';

/**
 * Matches Mobile `inputProjection.ts`: Desktop's `INPUT_ENQUEUE` handler reserves the
 * raw `'acp'` tag on owner links for Orca Worker Lead admission and rejects ordinary ACP
 * tasks that carry `createOpts.agentKind === 'acp'`. Ordinary ACP tasks already store
 * their authoritative `agentKind`/`providerId`/`agentDeviceId` on the session row.
 */
export function normalizeQueuedAgentKind(raw: unknown): SupportedQueuedAgentKind {
  if (raw === 'codex' || raw === 'pi') {
    return raw;
  }
  return 'claude-code';
}

export function attachmentInvokeTimeoutMs(
  attachments: readonly Pick<NaraSerializedAttachment, 'size'>[],
): number {
  const totalBytes = attachments.reduce(
    (sum, item) => sum + (Number.isFinite(item.size) && item.size > 0 ? item.size : 0),
    0,
  );
  // Allow 60s baseline plus ~2s per MiB (capped at 5 min) so Desktop can download, verify,
  // and ingest large attachments before acknowledging `maker:input:enqueue` / `maker:input:steer`.
  return Math.min(300_000, Math.max(60_000, 30_000 + Math.ceil(totalBytes / (512 * 1024)) * 1_000));
}

function isTimeoutInvokeError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const code = (error as { code?: unknown }).code;
  if (code === 'TIMEOUT' || code === 'INVOKE_TIMEOUT' || code === 'REQUEST_TIMEOUT') return true;
  const message = error instanceof Error ? error.message : String(error);
  return /timed?\s*out|timeout/i.test(message);
}

function isUnsupportedScheduleChannelError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error ?? '');
  return /CHANNEL_NOT_ALLOWED|No handler|not supported|unsupported|not allowed|unknown channel/i.test(
    message,
  );
}

export interface QueuedMessagePayload {
  durableDelivery: true;
  clientId: string;
  text: string;
  uiLanguage?: string;
  classicalStyle?: string;
  persistedContent: string;
  files?: NaraSerializedAttachment[];
  model: string;
  effort: string;
  permissionMode: string;
  workingDir: string;
  chatMessage: {
    clientId: string;
    role: 'user';
    content: string;
    images?: NaraPersistImageRef[];
    files?: NaraPersistFileRef[];
    slashCommandRanges?: SlashCommandRange[];
    createdAt: string;
  };
  createOpts: {
    agentKind: SupportedQueuedAgentKind;
    workingDir: string;
    projectDir?: string;
    model: string;
    effort?: string;
    permissionMode: string;
    fastMode?: boolean | 'ultrafast';
    resumeSessionId?: string;
    providerId?: string;
    remoteHostId?: string;
  };
}

function normalizeQueuedFileRef(raw: unknown, idx: number): NaraSerializedAttachment | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const f = raw as Record<string, unknown>;
  const path = typeof f.path === 'string' ? f.path.trim() : '';
  if (!path) return null;
  const originalName =
    (typeof f.originalName === 'string' && f.originalName.trim()) ||
    (typeof f.name === 'string' && f.name.trim()) ||
    path.split(/[\\/]/).pop() ||
    `file-${idx + 1}`;
  const name = (typeof f.name === 'string' && f.name.trim()) || originalName;
  const mimeType =
    (typeof f.mimeType === 'string' && f.mimeType.trim()) || 'application/octet-stream';
  const size = typeof f.size === 'number' && Number.isFinite(f.size) && f.size >= 0 ? f.size : 0;
  const sha256 = typeof f.sha256 === 'string' ? f.sha256.trim() : '';
  const dotIdx = name.lastIndexOf('.');
  const ext =
    typeof f.ext === 'string' && f.ext.trim()
      ? f.ext.trim()
      : dotIdx > 0
        ? name.slice(dotIdx).toLowerCase()
        : '';
  const rawCategory = f.category;
  const category =
    rawCategory === 'image' ||
    rawCategory === 'pdf' ||
    rawCategory === 'text' ||
    rawCategory === 'office' ||
    rawCategory === 'file'
      ? rawCategory
      : categorizeAttachment(name, mimeType);
  const id = (typeof f.id === 'string' && f.id.trim()) || `queued-file-${idx}-${name}`;
  const url = typeof f.url === 'string' && f.url.trim() ? f.url.trim() : undefined;
  const isRemoteRef = path.startsWith('xdt-oss-attach://') || path.startsWith('xdt-peer-attach://');
  return {
    id,
    name,
    path,
    ext,
    size,
    sha256,
    category,
    mimeType,
    ...(url ? { url } : {}),
    originalName,
    ...(!isRemoteRef ? { pathOrigin: 'desktop-host' as const } : {}),
  };
}

export const CONTEXT_WINDOW_CONFIRMATION_ERROR_CODE = 'CONTEXT_WINDOW_CONFIRMATION_REQUIRED';

export function normalizeThreadModelSwitchIntent(raw: unknown): ThreadModelSwitchIntent | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const rec = raw as Record<string, unknown>;
  const targetAgentKind = normalizeAgentKindToHarness(
    typeof rec.targetAgentKind === 'string' ? rec.targetAgentKind : null,
  );
  const model = typeof rec.model === 'string' ? rec.model.trim() : '';
  if (!targetAgentKind || !model) return null;
  const providerId =
    typeof rec.providerId === 'string' && rec.providerId.trim() ? rec.providerId.trim() : null;
  const effort = typeof rec.effort === 'string' && rec.effort.trim() ? rec.effort.trim() : undefined;
  const hasFastMode = rec.fastMode === true || rec.fastMode === false || rec.fastMode === 'ultrafast';
  const hasAgentDeviceId = 'agentDeviceId' in rec;
  const agentDeviceId =
    typeof rec.agentDeviceId === 'string' && rec.agentDeviceId.trim()
      ? rec.agentDeviceId.trim()
      : null;
  const preparation =
    rec.preparation === 'preparing' || rec.preparation === 'failed'
      ? rec.preparation
      : undefined;
  const preparationError =
    typeof rec.preparationError === 'string' && rec.preparationError.trim()
      ? rec.preparationError.trim().slice(0, 4000)
      : undefined;
  return {
    targetAgentKind,
    model,
    providerId,
    ...(effort ? { effort } : {}),
    ...(hasFastMode ? { fastMode: normalizeModelSpeed(rec.fastMode) } : {}),
    ...(hasAgentDeviceId ? { agentDeviceId } : {}),
    ...(preparation ? { preparation } : {}),
    ...(preparationError ? { preparationError } : {}),
  };
}

function normalizeQueuedInputItems(rawQueue: readonly unknown[]): QueuedInputItem[] {
  return rawQueue
    .map((entry) => {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return null;
      const item = entry as Record<string, unknown>;
      const clientId = typeof item.clientId === 'string' ? item.clientId.trim() : '';
      if (!clientId) return null;
      const visible = queueItemVisibleText(item as Parameters<typeof queueItemVisibleText>[0]).trim();
      const synthetic =
        item.autoResume === true ||
        item.isSyntheticTrigger === true ||
        isSyntheticTriggerText(visible) ||
        (typeof item.text === 'string' && isSyntheticTriggerText(item.text));
      const answeredQuestion = isAsyncQuestionReplyClientId(clientId);
      const orcaOrigin = isOrcaQueueItem(item);
      const autoSent = !orcaOrigin && isAutoSentQueueItem(item);
      const hasStructuredRefs =
        (Array.isArray(item.sessionRefs) && item.sessionRefs.length > 0) ||
        (Array.isArray(item.agentReferences) && item.agentReferences.length > 0) ||
        (Array.isArray(item.mentions) && item.mentions.length > 0);
      const rawFiles = Array.isArray(item.files) ? item.files : [];
      const filesCount = rawFiles.length;
      const files = rawFiles
        .map((f, idx) => normalizeQueuedFileRef(f, idx))
        .filter((f): f is NaraSerializedAttachment => f !== null);
      const MAX_RECAPTURE_MANAGED_ATTACHMENT_BYTES = 25 * 1024 * 1024;
      const hasNonRoundTripAttachments =
        filesCount > MAX_ATTACHMENTS ||
        files.length !== filesCount ||
        files.some(
          (file) =>
            getManagedDesktopAttachmentUrl(file) !== null &&
            file.size > MAX_RECAPTURE_MANAGED_ATTACHMENT_BYTES,
        ) ||
        rawFiles.some((f) => {
          if (!f || typeof f !== 'object' || Array.isArray(f)) return true;
          const rec = f as Record<string, unknown>;
          return (
            Boolean(rec.base64) ||
            rec.annotated === true ||
            (Array.isArray(rec.annotationRegions) && rec.annotationRegions.length > 0) ||
            rec.mimeType === 'application/x-cindy-folder-tar' ||
            (typeof rec.path === 'string' && rec.path.endsWith('.contents')) ||
            (typeof rec.url === 'string' && rec.url.endsWith('.contents'))
          );
        });
      const rawSlashRanges = Array.isArray(item.slashCommandRanges)
        ? item.slashCommandRanges
        : item.chatMessage &&
            typeof item.chatMessage === 'object' &&
            !Array.isArray(item.chatMessage) &&
            Array.isArray((item.chatMessage as Record<string, unknown>).slashCommandRanges)
          ? ((item.chatMessage as Record<string, unknown>).slashCommandRanges as unknown[])
          : null;
      const slashCommandRanges = rawSlashRanges
        ? rawSlashRanges
            .map((r) => {
              if (!r || typeof r !== 'object' || Array.isArray(r)) return null;
              const rec = r as Record<string, unknown>;
              return typeof rec.start === 'number' &&
                typeof rec.end === 'number' &&
                Number.isInteger(rec.start) &&
                Number.isInteger(rec.end)
                ? { start: rec.start, end: rec.end }
                : null;
            })
            .filter((r): r is SlashCommandRange => r !== null)
        : undefined;
      const nonEditable =
        synthetic ||
        answeredQuestion ||
        autoSent ||
        orcaOrigin ||
        hasStructuredRefs ||
        hasNonRoundTripAttachments;
      const nonSteerable = synthetic || answeredQuestion || autoSent;
      return {
        clientId,
        text: synthetic ? '' : visible,
        ...(filesCount > 0 ? { filesCount } : {}),
        ...(files.length > 0 ? { files } : {}),
        ...(slashCommandRanges !== undefined ? { slashCommandRanges } : {}),
        ...(synthetic ? { synthetic: true } : {}),
        ...(nonEditable && !synthetic ? { nonEditable: true } : {}),
        ...(nonSteerable && !synthetic ? { nonSteerable: true } : {}),
        ...(item.held === true ? { held: true } : {}),
      };
    })
    .filter((entry): entry is NonNullable<typeof entry> => entry !== null)
    .filter((entry) => !isRemoteExecBackgroundWakeupClientId(entry.clientId));
}

export type QueuedInputMoveDirection = 'up' | 'down';

export const QUEUE_MOVE_UNSUPPORTED_ERROR_CODE = 'QUEUE_MOVE_UNSUPPORTED';

function readQueueMoveView(rawProjection: unknown) {
  const rec =
    rawProjection && typeof rawProjection === 'object' && !Array.isArray(rawProjection)
      ? (rawProjection as Record<string, unknown>)
      : null;
  const rawQueue: unknown[] = Array.isArray(rec?.pendingQueue) ? rec.pendingQueue : [];
  const full = rawQueue.map((entry) => {
    const id = entry && typeof entry === 'object' ? (entry as { clientId?: unknown }).clientId : null;
    return { clientId: typeof id === 'string' ? id.trim() : '' };
  });
  const visible = normalizeQueuedInputItems(rawQueue);
  const locked = new Set(
    [rec?.steeringQueueClientIds, rec?.queueEditLocks].flatMap((ids) =>
      Array.isArray(ids) ? ids.filter((id): id is string => typeof id === 'string') : [],
    ),
  );
  const blocked = hasBlockingQueueInteractionLock(
    Array.isArray(rec?.queueInteractionLocks)
      ? rec.queueInteractionLocks.filter((id): id is string => typeof id === 'string')
      : null,
  );
  return { full, visible, locked, blocked, stop: visible.findIndex((item) => item.held) };
}

function movableQueueIndex(view: ReturnType<typeof readQueueMoveView>, clientId: string): number {
  const index = view.visible.findIndex((item) => item.clientId === clientId);
  if (index < 0 || view.blocked || view.visible[index]?.synthetic || view.locked.has(clientId)) return -1;
  return view.stop >= 0 && index >= view.stop ? -1 : index;
}

export function resolveQueuedInputMoveTarget(
  rawProjection: unknown,
  clientId: string,
  anchorId: string,
  direction: QueuedInputMoveDirection,
): number | null {
  const view = readQueueMoveView(rawProjection);
  const from = movableQueueIndex(view, clientId);
  const anchor = view.visible.findIndex((item) => item.clientId === anchorId);
  if (from < 0 || anchor < 0) return null;
  if (from === (direction === 'up' ? anchor - 1 : anchor + 1)) return null;
  const target = direction === 'up' ? anchor : anchor + 1;
  if (view.stop >= 0 && target > view.stop) return null;
  return mapVisibleQueueTargetIndex(view.full, view.visible, target);
}

function normalizeUnsentInputs(raw: unknown): UnsentQueuedInput[] {
  if (!Array.isArray(raw)) return [];
  return raw.flatMap((value): UnsentQueuedInput[] => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return [];
    const entry = value as Record<string, unknown>;
    const generation = typeof entry.generation === 'string' ? entry.generation : '';
    if (!generation || generation.length > 64) return [];
    const [item] = normalizeQueuedInputItems([entry.item]);
    if (!item || isAnsweredAsyncQuestionClientId(item.clientId)) return [];
    const rawItem = entry.item as Record<string, unknown>;
    const persistedContent =
      typeof rawItem.persistedContent === 'string' && rawItem.persistedContent
        ? rawItem.persistedContent
        : undefined;
    const receivedAt =
      typeof entry.receivedAt === 'number' && Number.isFinite(entry.receivedAt)
        ? entry.receivedAt
        : undefined;
    return [
      {
        generation,
        item,
        ...(persistedContent ? { persistedContent } : {}),
        ...(receivedAt !== undefined ? { receivedAt } : {}),
      },
    ];
  });
}

export const INPUT_RETAINED_UNSENT_ERROR_CODE = 'INPUT_RETAINED_UNSENT';

export function normalizeInputProjection(raw: unknown): ThreadInputProjection | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const rec = raw as Record<string, unknown>;
  const rawQueue = Array.isArray(rec.pendingQueue) ? rec.pendingQueue : [];
  const pendingQueue = normalizeQueuedInputItems(rawQueue);
  const hasHiddenQueuedInput = rawQueue.some(
    (entry) =>
      Boolean(entry) &&
      typeof entry === 'object' &&
      isRemoteExecBackgroundWakeupClientId((entry as { clientId?: unknown }).clientId),
  );
  const unsentInputs = normalizeUnsentInputs(rec.unsentInputs);
  const queuePaused = rec.queuePaused === true;
  const hasTurnInProgress = typeof rec.turnInProgress === 'boolean';
  const turnInProgress = rec.turnInProgress === true;
  const steerUnsupported = rec.steerUnsupported === true;
  const steeringQueueClientIds = Array.isArray(rec.steeringQueueClientIds)
    ? rec.steeringQueueClientIds
        .map((id) => (typeof id === 'string' ? id.trim() : ''))
        .filter((id) => id.length > 0)
    : [];
  const queueEditLocks = Array.isArray(rec.queueEditLocks)
    ? rec.queueEditLocks
        .map((id) => (typeof id === 'string' ? id.trim() : ''))
        .filter((id) => id.length > 0)
    : [];
  const queueInteractionLocks = Array.isArray(rec.queueInteractionLocks)
    ? rec.queueInteractionLocks
        .map((id) => (typeof id === 'string' ? id.trim() : ''))
        .filter((id) => id.length > 0)
    : [];
  const error = typeof rec.error === 'string' && rec.error.trim() ? rec.error.trim() : null;
  const errorRetryText =
    typeof rec.errorRetryText === 'string' && rec.errorRetryText.trim()
      ? rec.errorRetryText.trim()
      : null;
  const errorPersistId =
    typeof rec.errorPersistId === 'string' && rec.errorPersistId.trim()
      ? rec.errorPersistId.trim()
      : null;
  const rawSnapshot =
    rec.queueSnapshot && typeof rec.queueSnapshot === 'object' && !Array.isArray(rec.queueSnapshot)
      ? (rec.queueSnapshot as Record<string, unknown>)
      : null;
  const queueSnapshot =
    rawSnapshot &&
    typeof rawSnapshot.host === 'string' &&
    rawSnapshot.host.trim() &&
    typeof rawSnapshot.sequence === 'number' &&
    Number.isFinite(rawSnapshot.sequence)
      ? { host: rawSnapshot.host.trim(), sequence: rawSnapshot.sequence }
      : null;
  const autoResumeRecovery = readAutoResumeRecovery(rec.autoResumePending);
  const usageLimitWait = readUsageLimitWait(rec.usageLimitWait);
  const networkRecoveryWait = readNetworkRecoveryWait(rec.networkRecoveryWait);
  const recoveryClientId = readRecoveryClientId(rec.recovery);
  return {
    pendingQueue,
    ...(unsentInputs.length > 0 ? { unsentInputs } : {}),
    ...(hasHiddenQueuedInput ? { hasHiddenQueuedInput: true } : {}),
    queuePaused,
    ...(hasTurnInProgress ? { turnInProgress } : {}),
    ...(steerUnsupported ? { steerUnsupported: true } : {}),
    ...(steeringQueueClientIds.length > 0 ? { steeringQueueClientIds } : {}),
    ...(queueEditLocks.length > 0 ? { queueEditLocks } : {}),
    ...(queueInteractionLocks.length > 0 ? { queueInteractionLocks } : {}),
    error,
    errorRetryText,
    ...(errorPersistId ? { errorPersistId } : {}),
    ...(queueSnapshot ? { queueSnapshot } : {}),
    ...(autoResumeRecovery ? { autoResumeRecovery } : {}),
    ...(usageLimitWait ? { usageLimitWait } : {}),
    ...(networkRecoveryWait ? { networkRecoveryWait } : {}),
    ...(recoveryClientId ? { recoveryClientId } : {}),
  };
}

export function readRecoveryClientId(raw: unknown): string | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const rec = raw as { kind?: unknown; clientId?: unknown; item?: { clientId?: unknown } | null };
  const candidate =
    rec.kind === 'active-turn'
      ? rec.item?.clientId
      : rec.kind === 'queue-head'
        ? rec.clientId
        : undefined;
  return typeof candidate === 'string' && candidate.trim() ? candidate.trim() : null;
}

/**
 * Enforces Desktop's `queueSnapshot` (host, sequence) ordering so stale reads or late
 * action replies never overwrite a newer live `maker:input:projection` push.
 */
export function shouldAcceptInputProjection(
  current: ThreadInputProjection | null,
  next: ThreadInputProjection | null,
): boolean {
  if (!next) return false;
  const curSnap = current?.queueSnapshot;
  const nextSnap = next.queueSnapshot;
  if (curSnap && nextSnap && curSnap.host === nextSnap.host && nextSnap.sequence <= curSnap.sequence) {
    return false;
  }
  return true;
}

export function buildQueuedMessagePayload(opts: {
  text: string;
  attachments?: readonly NaraSerializedAttachment[];
  agentKind?: unknown;
  workingDir?: unknown;
  projectDir?: unknown;
  model?: unknown;
  effort?: unknown;
  permissionMode?: unknown;
  fastMode?: unknown;
  resumeSessionId?: unknown;
  providerId?: unknown;
  remoteHostId?: unknown;
  slashCommandRanges?: readonly SlashCommandRange[];
  clientId?: string;
  createdAt?: string;
  uiLanguage?: string | null;
}): QueuedMessagePayload {
  const trimmed = opts.text.trim();
  const uiLanguage = opts.uiLanguage?.trim() || undefined;
  const classicalStyle =
    uiLanguage && replyStyleFamilyOf(uiLanguage) ? defaultClassicalReplyStyleFor(uiLanguage) : undefined;
  const attachments = opts.attachments ? [...opts.attachments] : [];
  const clientId = opts.clientId && opts.clientId.trim() ? opts.clientId.trim() : randomUuid();
  const agentKind = normalizeQueuedAgentKind(opts.agentKind);
  const workingDir = typeof opts.workingDir === 'string' ? opts.workingDir : '';
  const projectDir = typeof opts.projectDir === 'string' && opts.projectDir.trim() ? opts.projectDir.trim() : undefined;
  const model = typeof opts.model === 'string' ? opts.model : '';
  const effort = typeof opts.effort === 'string' ? opts.effort : '';
  const permissionMode =
    typeof opts.permissionMode === 'string' && opts.permissionMode.trim()
      ? opts.permissionMode.trim()
      : 'default';
  const fastMode =
    opts.fastMode === true || opts.fastMode === false || opts.fastMode === 'ultrafast'
      ? opts.fastMode
      : undefined;
  const resumeSessionId =
    typeof opts.resumeSessionId === 'string' && opts.resumeSessionId.trim()
      ? opts.resumeSessionId.trim()
      : undefined;
  const providerId =
    typeof opts.providerId === 'string' && opts.providerId.trim() ? opts.providerId.trim() : undefined;
  const remoteHostId =
    typeof opts.remoteHostId === 'string' && opts.remoteHostId.trim()
      ? opts.remoteHostId.trim()
      : undefined;
  const createdAt = opts.createdAt ?? new Date().toISOString();
  const persistedImages = buildPersistImageRefs(attachments);
  const persistedFiles = buildPersistFileRefs(attachments);
  const hasSlashCommandRanges = Array.isArray(opts.slashCommandRanges);
  const slashCommandRanges = hasSlashCommandRanges
    ? opts.slashCommandRanges!.map((r) => ({ start: r.start, end: r.end }))
    : undefined;
  const persistedContent = stringifyPersistedUserContent(
    trimmed,
    attachments,
    slashCommandRanges,
  );

  return {
    durableDelivery: true,
    clientId,
    text: trimmed,
    ...(uiLanguage ? { uiLanguage } : {}),
    ...(classicalStyle ? { classicalStyle } : {}),
    persistedContent,
    ...(attachments.length > 0 ? { files: attachments } : {}),
    model,
    effort,
    permissionMode,
    workingDir,
    chatMessage: {
      clientId,
      role: 'user',
      content: trimmed,
      ...(persistedImages.length > 0 ? { images: persistedImages } : {}),
      ...(persistedFiles.length > 0 ? { files: persistedFiles } : {}),
      ...(slashCommandRanges !== undefined ? { slashCommandRanges } : {}),
      createdAt,
    },
    createOpts: {
      agentKind,
      workingDir,
      ...(projectDir ? { projectDir } : {}),
      model,
      ...(effort ? { effort } : {}),
      permissionMode,
      ...(fastMode !== undefined ? { fastMode } : {}),
      ...(resumeSessionId ? { resumeSessionId } : {}),
      ...(providerId ? { providerId } : {}),
      ...(remoteHostId ? { remoteHostId } : {}),
    },
  };
}

function computeThreadsSnapshotFingerprint(data: ThreadsResponse): string {
  const stableRunners = data.runners.map((r) => ({
    deviceId: r.deviceId,
    name: r.name,
    online: r.online,
    remoteControlEnabled: r.remoteControlEnabled,
    busy: r.busy,
    platform: r.platform,
    appVersion: r.appVersion,
    transport: r.transport,
    linked: r.linked,
    isSelf: r.isSelf,
  }));
  return JSON.stringify({
    threads: data.threads,
    buddies: data.buddies ?? [],
    counts: data.counts,
    runners: stableRunners,
  });
}

function computeThreadMessagesFingerprint(data: ThreadMessagesResponse): string {
  return JSON.stringify({
    session: data.session ?? null,
    messages: data.messages,
    hasMoreOlder: data.hasMoreOlder ?? null,
  });
}

function hydrateOfflineRunner(runner: RunnerDevice): RunnerDevice {
  return {
    ...runner,
    online: false,
    busy: false,
    linked: false,
  };
}

function isUnscopedAuthRpcMethod(method: string): boolean {
  return (
    method === 'getFullSyncState' ||
    method === 'setRegion' ||
    method === 'getDiagnosticsAuthContext' ||
    method === 'getProviders' ||
    method === 'startSocial' ||
    method === 'discoverSso' ||
    method === 'startSso' ||
    method === 'getSsoStatus' ||
    method === 'requestCode' ||
    method === 'verifyCode' ||
    method === 'selectAccount' ||
    method === 'requestSsoCode' ||
    method === 'verifySsoCode'
  );
}

export class BrowserNaraRuntime {
  readonly auth = new BrowserAuth();
  readonly controller = new BrowserNaraController(this.auth);
  readonly aggregator: BrowserThreadAggregator;
  readonly tabLeader: TabConnectionLeader;
  readonly tabHub: TabSyncHub<NaraRuntimeEvent>;
  readonly liveThreads = new ThreadLiveStateStore({
    normalizeProjection: normalizeInputProjection,
  });
  readonly localCache: NaraLocalCache;
  readonly deviceConfigs: DeviceConfigSyncStore;
  private listeners = new Set<(event: NaraRuntimeEvent) => void>();
  private initPromise: Promise<void> | null = null;
  private activeScope: string | null = null;
  private activeScopeModelNameGens: { scope: string; gens: ModelNameInvalidationGenerations } | null =
    null;
  private scopeGeneration = 0;
  private leadershipTerm = 0;
  private hydrationPromise: Promise<void> | null = null;
  private readonly hydratedStatuses = new Set<ThreadsSnapshotStatus>();
  private cachedRunners: RunnerDevice[] = [];
  private cachedRunnersVersion = 0;
  private cachedRunnersReplaceSeq = 0;
  private readonly cachedRunnersReplaceSeqByLeader = new Map<string, number>();
  private readonly pendingRunnerPatches = new Map<
    string,
    Map<
      string,
      {
        snapshot?: { seq: number; runner: RunnerDevice };
        presence?: { seq: number; online: boolean; remoteControlEnabled?: boolean; busy?: boolean };
        linkClosedSeq?: number;
        renamed?: { seq: number; name: string };
        removedSeq?: number;
      }
    >
  >();
  private mirroredAppState: AppStateResponse | null = null;
  private mirroredAppStateLeaderTabId: string | null = null;
  private readonly mirroredDeviceConfigs = new Map<string, DeviceConfigSnapshot>();
  private mirroredPendingCreations: Record<string, PendingThreadCreation> = {};
  private pendingCreationsVersion = 0;
  private pendingCreationsSnapshotSeq = 0;
  private readonly pendingCreationsSnapshotSeqByLeader = new Map<string, number>();
  private readonly pendingCreationOps = new Map<
    string,
    Map<string, { seq: number; entry: PendingThreadCreation | null }>
  >();
  private activeFullSyncCount = 0;
  private scopeMismatchSyncInFlight: Promise<AppStateResponse | null> | null = null;
  private pendingLeaderSyncTabId: string | null = null;
  private deferredLeaderConfirm: { leaderTabId: string; overflowed: boolean } | null = null;
  private overflowRecoveryLeaderTabId: string | null = null;
  private overflowRecoveryRetryTimer: ReturnType<typeof setTimeout> | null = null;
  private overflowRecoveryRetryAttempt = 0;
  private overflowRecoverySyncInFlight = false;
  private readonly leaderConfigRetainers = new Map<string, () => void>();
  private readonly inFlightThreadSubscribes = new Map<string, Promise<void>>();
  private readonly answerPluginCalls = new Map<string, Promise<AnswerPluginCallOutcome>>();
  private readonly confirmedThreadSubscriptions = new Set<string>();
  private readonly creationOnlySubscriptions = new Set<string>();
  private authInvalidationGen = 0;
  private readonly inFlightListThreads = new Map<
    string,
    {
      promise: Promise<ThreadsResponse>;
      joinedTabs: Set<string>;
      cooldownEpoch: number;
      suspendEpoch: number;
    }
  >();
  private readonly inFlightThreadMessageReads = new Map<
    string,
    { promise: Promise<ThreadMessagesResponse>; joinedTabs: Set<string> }
  >();
  private hasCompletedInitialBootstrap = false;
  private promotionPromise: Promise<void> | null = null;
  private renameEpoch = 0;
  private deleteEpoch = 0;
  private readonly recentDeletes = new Map<string, number>();
  private readonly recentRenames = new Map<string, { name: string; epoch: number }>();
  private readonly inFlightRenames = new Set<string>();
  private readonly schedulesCacheByDevice = new Map<string, UnifiedSchedule[]>();
  private readonly inFlightListSchedules = new Map<string, Promise<SchedulesResponse>>();
  private readonly runnerMetaMemCache = new Map<string, RunnerMetaResponse>();
  /** Provider lists fetched only for usage reads; see `usageProviderList`. */
  private readonly usageProviderLists = new Map<string, { providers: unknown[]; at: number }>();
  /** Bumped on every invalidation, so a list fetched across one is not cached. */
  private readonly usageProviderListGen = new Map<string, number>();
  private readonly runnerMetaLiveVersion = new Map<string, number>();
  private readonly threadMessagesMemCache = new Map<string, ThreadMessagesResponse>();
  private readonly threadMessagesLiveVersion = new Map<string, number>();
  /** IndexedDB transcript reads in flight, shared by a real open and a prefetch of the same thread. */
  private readonly inFlightLocalTranscriptReads = new Map<string, Promise<LocalTranscriptRead>>();
  /** Prefetches waiting for a read slot, oldest first; the key doubles as the dedupe index. */
  private readonly queuedThreadPrefetches = new Map<
    string,
    { promise: Promise<boolean>; resolve: (warm: boolean) => void }
  >();
  private activeThreadPrefetchReads = 0;
  /** Bumped to make every IndexedDB transcript read still in flight discard its result. */
  private localTranscriptReadEpoch = 0;
  /**
   * Threads in `threadMessagesMemCache` that only a prefetch put there, oldest first. A thread
   * leaves the set when the user opens it or a full live read replaces its transcript; pushes
   * that patch the cached copy in the background do not count.
   */
  private readonly speculativeThreadKeys = new Set<string>();
  private cancelRecentThreadWarmup: (() => void) | null = null;
  private readonly threadMessagesFetchSeq = new Map<string, number>();
  private readonly threadHistoryGeneration = new Map<string, number>();
  private readonly historyViewUnsupportedExecutors = new Set<string>();
  private readonly workDetailsCache = new Map<string, RawMessage[]>();
  /** Per-thread timestamp of the last lightweight generated-image recovery poke. */
  private readonly generatedImageRecoveryAt = new Map<string, number>();
  private readonly validatedOlderAnchors = new Map<
    string,
    Map<string, OlderAnchorRevalidationEntry>
  >();
  private readonly inFlightOlderRevalidations = new Set<string>();
  private readonly pendingOfflineRevalidations = new Map<
    string,
    Map<string, OlderAnchorRevalidationEntry>
  >();
  private readonly sessionModelPatchVersion = new Map<string, number>();
  private readonly sessionModelMutationSeq = new Map<string, number>();
  private readonly sessionModelFieldVersions = new Map<
    string,
    Map<string, { version: number; value: unknown }>
  >();
  private readonly threadStopGeneration = new Map<string, number>();
  private readonly pendingEnqueueClientIds = new Map<string, Set<string>>();
  private readonly cancelledEnqueueClientIds = new Set<string>();

  private trackPendingEnqueue(threadId: string, clientId: string): () => void {
    let set = this.pendingEnqueueClientIds.get(threadId);
    if (!set) {
      set = new Set();
      this.pendingEnqueueClientIds.set(threadId, set);
    }
    set.add(clientId);
    return () => {
      const cur = this.pendingEnqueueClientIds.get(threadId);
      if (!cur) return;
      cur.delete(clientId);
      if (cur.size === 0) this.pendingEnqueueClientIds.delete(threadId);
    };
  }
  private readonly pendingTimedOutSteers = new Set<string>();
  private readonly inFlightProjectionFetches = new Map<
    string,
    Promise<ThreadInputProjection | null>
  >();
  private readonly activeThreadOps = new Map<string, number>();
  private readonly inFlightFetchCount = new Map<string, number>();
  private readonly inFlightPushedMessages = new Map<string, RawMessage[]>();
  private readonly inFlightTurnCostPatches = new Map<string, Map<string, Record<string, unknown>>>();
  private readonly inFlightHistoryWorkPatches = new Map<string, HistoryWorkPatch[]>();
  private readonly lastPersistedSnapshotFp = new Map<string, string>();
  private readonly lastPersistedRunnerMetaFp = new Map<string, string>();
  private readonly lastPersistedThreadMessagesFp = new Map<string, string>();
  private cachedScopePrefs: CachedScopePrefs | null = null;
  private scopePrefsTouched = false;
  private readonly cachedExecutorPrefs = new Map<string, CachedExecutorComposerPrefs>();
  private readonly executorPrefsTouched = new Set<string>();
  private isRestoringSession = false;
  private backgroundAuthRestorePromise: Promise<void> | null = null;
  private backgroundAuthRetryTimer: ReturnType<typeof setTimeout> | null = null;
  private backgroundAuthRetryAttempt = 0;
  private disposed = false;
  private restoreInvalidationSnapshot: CacheInvalidationSnapshot | null = null;
  private readonly invalidatedDuringRestore = new Set<string>();
  private invalidatedAllDuringRestore = false;
  private flushListenersDispose: (() => void) | null = null;
  private cacheInvalidationUnsub: (() => void) | null = null;
  private activeLeaderOps = 0;
  private leaderOpDrainWaiters: Array<() => void> = [];
  private remoteIssueSeq = 0;
  private latestRemoteIssue: {
    seq: number;
    leaderTabId: string | null;
    authInvalidationGen: number;
    scope: string | null;
    issue: AppStateResponse['controller']['issue'];
  } | null = null;
  private remoteControllerSeq = 0;
  private latestRemoteController: {
    seq: number;
    leaderTabId: string | null;
    authInvalidationGen: number;
    scope: string | null;
    controller: AppStateResponse['controller'];
  } | null = null;

  constructor(opts: BrowserNaraRuntimeOptions = {}) {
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
      readProjectAliases: (deviceId, opts) =>
        this.deviceConfigs.fetchProjectAliasesForSync(deviceId, opts),
      peekProjectAliases: (deviceId) => this.deviceConfigs.peekProjectAliases(deviceId),
    });

    this.tabHub = new TabSyncHub<NaraRuntimeEvent>({
      leader: this.tabLeader,
      channelName: opts.hubChannelName,
      handleRpc: (method, args, ctx) => this.handleHubRpc(method, args, ctx),
      onRemoteEvent: (event, meta) => this.handleRemoteHubEvent(event, meta),
      onLeaderReady: (leaderTabId) => {
        void this.syncFromLeader('leader-ready', leaderTabId);
      },
      onLeaderConfirmed: (leaderTabId, info) => {
        if (!this.isFollowerProxy()) return;
        const overflowed = info?.bufferOverflowed === true;
        const replacementConfirmed = info?.replacementConfirmed === true;
        if (overflowed) {
          this.overflowRecoveryLeaderTabId = leaderTabId;
          this.clearOverflowRecoveryRetry(true);
          this.threadMessagesMemCache.clear();
          this.speculativeThreadKeys.clear();
          this.localTranscriptReadEpoch += 1;
        } else if (
          this.overflowRecoveryLeaderTabId !== null &&
          this.overflowRecoveryLeaderTabId !== leaderTabId
        ) {
          this.overflowRecoveryLeaderTabId = null;
          this.clearOverflowRecoveryRetry(true);
        }
        const needsSync =
          overflowed || replacementConfirmed || this.pendingLeaderSyncTabId === leaderTabId;
        if (!this.hasCompletedInitialBootstrap) {
          if (needsSync) {
            const prevSame = this.deferredLeaderConfirm?.leaderTabId === leaderTabId;
            this.deferredLeaderConfirm = {
              leaderTabId,
              overflowed: overflowed || (prevSame && this.deferredLeaderConfirm!.overflowed),
            };
          }
          return;
        }
        if (overflowed) {
          this.pendingLeaderSyncTabId = null;
          void this.runOverflowRecoverySync(leaderTabId);
        } else if (needsSync) {
          this.pendingLeaderSyncTabId = null;
          void this.syncFromLeader('leader-elected', leaderTabId);
        }
      },
      onThreadSubscriptionDiff: ({ added, removed }) => {
        if (!this.auth.getState().authenticated) return;
        for (const threadId of added) {
          void this.subscribeThreadRemoteDeduped(threadId).catch(() => undefined);
        }
        for (const threadId of removed) {
          this.confirmedThreadSubscriptions.delete(threadId);
          this.validatedOlderAnchors.delete(threadId);
          this.pendingOfflineRevalidations.delete(threadId);
          this.dropLiveGeneration(threadId);
          const parsed = parseThreadKey(threadId);
          if (!parsed) continue;
          void this.controller
            .unsubscribe(parsed.executorId, [`session:${parsed.sessionId}` as Topic])
            .catch(() => undefined);
        }
      },
      onConfigRetainDiff: ({ added, removed }) => {
        if (!this.auth.getState().authenticated) return;
        for (const deviceId of added) {
          if (!deviceId || this.leaderConfigRetainers.has(deviceId)) continue;
          void this.controller.subscribe?.(deviceId, ['sessions'])?.catch(() => undefined);
          this.leaderConfigRetainers.set(deviceId, this.deviceConfigs.retainDevice(deviceId));
        }
        for (const deviceId of removed) {
          const release = this.leaderConfigRetainers.get(deviceId);
          if (release) {
            this.leaderConfigRetainers.delete(deviceId);
            release();
          }
        }
      },
      onPeerForegroundResume: () => {
        if (!this.auth.getState().authenticated) return;
        this.controller.notifyForegroundResume?.();
      },
      getAccountScope: () => this.activeScope ?? this.getCurrentScope(),
      getAccountScopeGeneration: () => this.scopeGeneration,
      isUnscopedRpcMethod: isUnscopedAuthRpcMethod,
    });

    // Purge any stale pre-logout project filters and cached model names left behind if an older
    // tab signed out while no new-build tab was open, keeping reads strictly side-effect-free.
    clearAllScopedThreadProjectFilters(undefined, { onlyIfStale: true });
    clearAllScopedModelNameCache(undefined, { onlyIfStale: true });

    // Cross-tab logout/invalidation: immediately drop in-memory, aggregator, and local auth
    // state when a sibling tab clears this account's cache, notifying the UI without issuing
    // a second server logout. Also records invalidations arriving mid-`restoreSession()`.
    this.cacheInvalidationUnsub = this.localCache.onScopeInvalidated((invalidatedScope) => {
      if (this.isRestoringSession) {
        if (invalidatedScope === null) {
          this.invalidatedAllDuringRestore = true;
        } else {
          this.invalidatedDuringRestore.add(invalidatedScope);
        }
      }
      const currentScope = this.activeScope ?? this.getCurrentScope();
      if (invalidatedScope === null || (currentScope !== null && invalidatedScope === currentScope)) {
        this.authInvalidationGen += 1;
        draftCloudSocket.disconnect();
        if (currentScope) {
          threadDraftSync.clearScope(currentScope);
          newThreadDraftStore.clearScope(currentScope);
          clearScopedThreadProjectFilters(currentScope, undefined, { onlyIfStale: true });
          clearScopedModelNameCache(currentScope, undefined, { onlyIfStale: true });
          clearRichAnswerViewState();
          clearThreadPrStatusCache();
        }
        this.scopeGeneration += 1;
        this.activeScope = null;
        this.hydrationPromise = null;
        this.mirroredAppState = null;
        this.mirroredAppStateLeaderTabId = null;
        this.latestRemoteIssue = null;
        this.latestRemoteController = null;
        this.tabHub.clearAccountScopedSubscriptions({ markBoundary: Boolean(currentScope) });
        this.releaseAllLeaderConfigRetainers();
        this.inFlightListThreads.clear();
        this.aggregator.clear();
        this.clearMemoryCaches();
        void this.controller.stop();
        const emitted = this.auth.clearLocalSession();
        if (!emitted) {
          this.emitLocal({
            type: 'auth',
            data: { ...this.auth.getState(), authenticated: false, user: null },
          });
        }
      }
      // Rolling upgrade safeguard: if an older-schema leader tab initiated invalidation,
      // its IndexedDB open fails with VersionError, so perform the persisted deletion here
      // without re-broadcasting.
      if (invalidatedScope === null) {
        if (this.activeScope === null) {
          clearAllScopedThreadProjectFilters(undefined, { onlyIfStale: true });
          clearAllScopedModelNameCache(undefined, { onlyIfStale: true });
        }
        void this.localCache.purgeAllFromStorage(() => this.activeScope === null);
      } else {
        if (this.activeScope !== invalidatedScope) {
          clearScopedThreadProjectFilters(invalidatedScope, undefined, { onlyIfStale: true });
          clearScopedModelNameCache(invalidatedScope, undefined, { onlyIfStale: true });
        }
        void this.localCache.purgeScopeFromStorage(
          invalidatedScope,
          () => this.activeScope !== invalidatedScope,
        );
      }
    });

    if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
      const onFlush = () => {
        void this.localCache.flushPendingWrites();
      };
      const maybeRetryCachedAuth = () => {
        if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
        if (
          !this.disposed &&
          this.hasCompletedInitialBootstrap &&
          this.tabLeader.getState() === 'leader' &&
          this.auth.getState().authenticated &&
          this.auth.isSessionCachedOnly() &&
          !this.backgroundAuthRestorePromise
        ) {
          this.backgroundAuthRetryAttempt = 0;
          if (this.auth.getRefreshRetryAfterMs() > 0) {
            this.scheduleBackgroundAuthRetry();
          } else {
            this.startBackgroundAuthRestore(
              this.activeScope ?? this.getCurrentScope(),
              this.localCache.snapshotInvalidationState(),
            );
          }
        }
      };
      const onVisibilityChange = () => {
        if (typeof document !== 'undefined' && document.visibilityState === 'hidden') {
          onFlush();
        } else {
          maybeRetryCachedAuth();
        }
      };
      window.addEventListener('blur', onFlush);
      window.addEventListener('pagehide', onFlush);
      window.addEventListener('online', maybeRetryCachedAuth);
      if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
        document.addEventListener('visibilitychange', onVisibilityChange);
      }
      this.flushListenersDispose = () => {
        window.removeEventListener('blur', onFlush);
        window.removeEventListener('pagehide', onFlush);
        window.removeEventListener('online', maybeRetryCachedAuth);
        if (typeof document !== 'undefined' && typeof document.removeEventListener === 'function') {
          document.removeEventListener('visibilitychange', onVisibilityChange);
        }
      };
    }

    this.tabLeader.onChange((leadership) => {
      this.leadershipTerm += 1;
      if (leadership === 'leader') {
        this.pendingLeaderSyncTabId = null;
        this.deferredLeaderConfirm = null;
        this.overflowRecoveryLeaderTabId = null;
        this.clearOverflowRecoveryRetry(true);
      }
      if (this.hasCompletedInitialBootstrap && leadership === 'leader') {
        // Replace stale leader-mirrored `online` status with our real local controller status
        // before announcing promotion, so UI subscribers wait for `status:online` instead of
        // firing an immediate `tab:leader` sync while the new leader controller is still starting.
        this.emitLocal({ type: 'status', data: this.controller.getStatusSnapshot() });
      }
      this.emitLocal({ type: 'tab-leadership', data: leadership });
      if (leadership !== 'leader') {
        this.clearBackgroundAuthRetry(true);
        this.confirmedThreadSubscriptions.clear();
        this.inFlightThreadSubscribes.clear();
        this.releaseAllLeaderConfigRetainers();
        this.inFlightListThreads.clear();
        this.aggregator.cancelInFlightSyncs();
        draftCloudSocket.setSession(null);
        void this.controller.stop({ preserveMediaCache: true });
        return;
      }
      if (!this.hasCompletedInitialBootstrap) return;
      void this.handlePromotedToLeader();
    });

    this.auth.onChange((state) => {
      if (state.authenticated && this.isRestoringSession) {
        const candidateScope = resolveAuthCacheScope(state);
        if (this.wasRestoredScopeInvalidated(candidateScope)) {
          this.auth.clearLocalSession();
          return;
        }
      }
      this.mirroredAppState = null;
      this.mirroredAppStateLeaderTabId = null;
      this.latestRemoteIssue = null;
      this.latestRemoteController = null;
      const nextScope = state.authenticated ? resolveAuthCacheScope(state) : null;
      if (state.authenticated) {
        // Activate the scope synchronously BEFORE publishing `auth` so synchronous listeners
        // handling the new account can never acquire the previous account's cached media.
        if (nextScope && (nextScope !== this.activeScope || nextScope !== this.activeMediaScope)) {
          if (
            this.activeScope &&
            this.activeScope !== nextScope &&
            this.tabLeader.getState() === 'leader'
          ) {
            this.confirmedThreadSubscriptions.clear();
            this.releaseAllLeaderConfigRetainers();
            this.controller.clearLogs();
            void this.controller.stop();
          }
          void this.activateScope(nextScope);
        }
      } else if (!this.auth.hasPersistedSession()) {
        // Definitive logout: invalidate media caches synchronously BEFORE notifying auth listeners.
        this.scopeActivationSeq += 1;
        this.pendingScopeActivation = null;
        this.activeMediaScope = null;
        this.clearMediaCaches();
      }
      this.emit({ type: 'auth', data: state });
      if (state.authenticated) {
        if (!this.auth.isSessionCachedOnly()) {
          this.clearBackgroundAuthRetry(true);
        }
        if (this.tabLeader.getState() === 'leader' && !this.isRestoringSession) {
          if (!this.auth.isSessionCachedOnly()) {
            void this.controller.start();
          }
          this.tabHub.announceLeaderReady();
        }
      } else {
        this.clearBackgroundAuthRetry(true);
        this.authInvalidationGen += 1;
        const prevScope = this.activeScope;
        const definitiveLogout = !this.auth.hasPersistedSession();
        this.confirmedThreadSubscriptions.clear();
        this.releaseAllLeaderConfigRetainers();
        this.inFlightListThreads.clear();
        if (definitiveLogout) {
          this.scopeGeneration += 1;
          this.activeScope = null;
          this.hydrationPromise = null;
          this.tabHub.clearAccountScopedSubscriptions({ markBoundary: Boolean(prevScope) });
          this.aggregator.clear();
          this.clearMemoryCaches();
          void this.controller.stop();
          draftCloudSocket.disconnect();
          if (prevScope) {
            threadDraftSync.clearScope(prevScope);
            newThreadDraftStore.clearScope(prevScope);
            clearScopedThreadProjectFilters(prevScope);
            clearScopedModelNameCache(prevScope);
            clearRichAnswerViewState();
            clearThreadPrStatusCache();
            void this.localCache.clearScope(prevScope);
          }
        } else {
          this.aggregator.cancelInFlightSyncs();
          void this.controller.stop();
        }
      }
      this.syncDraftCloudSocket();
    });

    this.controller.onEvent((ev) => {
      if (ev.type === 'compat-legacy-online') {
        this.aggregator.expireBackoffCooldownForErrorCode('NOT_CONNECTED', (deviceId) =>
          this.controller.isPeerUsingCompatibilityRelay(deviceId),
        );
        return;
      }
      if (ev.type === 'remote-push' && ev.data && typeof ev.data === 'object') {
        const push = ev.data as { deviceId: string; channel: string; payload: unknown };
        const changed = this.aggregator.applyRemotePush(push.deviceId, push.channel, push.payload);
        this.applyRemotePushToLocalCache(push.deviceId, push.channel, push.payload, changed);
        this.deviceConfigs.handleRemotePush(push.deviceId, push.channel, push.payload);
        if (USAGE_PROVIDER_LIST_PUSH_CHANNELS.has(push.channel)) {
          // Also keeps a list requested before this change from being cached when it lands.
          this.invalidateUsageProviderList(push.deviceId);
        }
        const liveSnap = this.liveThreads.applyRemotePush(push.deviceId, push.channel, push.payload);
        if (liveSnap) {
          // Emit locally only: Followers receive the O(1) `remote-push` delta over BroadcastChannel
          // and apply it into their own `ThreadLiveStateStore` instead of serializing full transcripts per chunk.
          this.emitLocal({ type: 'thread-live-state', data: liveSnap });
        }
      } else if (ev.type === 'presence' && ev.data && typeof ev.data === 'object') {
        const snap = ev.data as {
          deviceId?: string;
          online?: boolean;
          remoteControlEnabled?: boolean;
          busy?: boolean;
          becameConnectable?: boolean;
        };
        if (snap.deviceId) {
          const connectable = Boolean(snap.online && snap.remoteControlEnabled);
          const becameConnectable = Boolean(snap.becameConnectable);
          if (!connectable || becameConnectable) {
            this.clearConfirmedSubscriptionsForDevice(snap.deviceId);
          }
          this.aggregator.markExecutorOnline(snap.deviceId, connectable, {
            becameConnectable,
          });
          this.deviceConfigs.handleDevicePresence(snap.deviceId, connectable, becameConnectable);
          if (!connectable || becameConnectable) this.invalidateUsageProviderList(snap.deviceId);
          if (!connectable) {
            this.clearValidatedAnchorsForDevice(snap.deviceId);
            this.dropLiveGenerations(snap.deviceId);
          } else if (becameConnectable) {
            this.flushPendingOfflineRevalidationsForDevice(snap.deviceId);
          }
          this.cachedRunners = this.cachedRunners.map((r) =>
            r.deviceId === snap.deviceId
              ? {
                  ...r,
                  online: Boolean(snap.online),
                  remoteControlEnabled:
                    typeof snap.remoteControlEnabled === 'boolean'
                      ? snap.remoteControlEnabled
                      : r.remoteControlEnabled,
                  busy: typeof snap.busy === 'boolean' ? snap.busy : r.busy,
                  rttMs: snap.online ? r.rttMs : null,
                }
              : r,
          );
        }
      } else if (ev.type === 'link-closed' && ev.data && typeof ev.data === 'object') {
        const closedDeviceId = (ev.data as { deviceId?: unknown }).deviceId;
        if (typeof closedDeviceId === 'string' && closedDeviceId) {
          this.clearConfirmedSubscriptionsForDevice(closedDeviceId);
          this.deviceConfigs.handleLinkClosed(closedDeviceId);
          this.invalidateUsageProviderList(closedDeviceId);
          this.clearValidatedAnchorsForDevice(closedDeviceId);
          this.dropLiveGenerations(closedDeviceId);
          this.cachedRunners = this.cachedRunners.map((r) =>
            r.deviceId === closedDeviceId ? { ...r, linked: false, rttMs: null } : r,
          );
        }
      } else if (ev.type === 'status' && ev.data && typeof ev.data === 'object') {
        const nextStatus = (ev.data as { status?: string }).status;
        if (nextStatus !== 'online') {
          this.confirmedThreadSubscriptions.clear();
          this.dropLiveGenerations();
          if (this.cachedRunners.some((r) => r.rttMs !== null)) {
            this.cachedRunners = this.cachedRunners.map((r) =>
              r.rttMs !== null ? { ...r, rttMs: null } : r,
            );
          }
        } else if (this.tabLeader.getState() === 'leader') {
          this.resubscribeAllHubPeers();
        }
      }
      this.emit(ev);
    });
  }

  private queuePendingOfflineRevalidation(
    threadId: string,
    entry: OlderAnchorRevalidationEntry,
  ): void {
    let pending = this.pendingOfflineRevalidations.get(threadId);
    if (!pending) {
      pending = new Map();
      this.pendingOfflineRevalidations.set(threadId, pending);
    }
    if (pending.size >= 20 && !pending.has(entry.beforeId)) {
      const oldestAnchor = pending.keys().next().value;
      if (oldestAnchor) pending.delete(oldestAnchor);
    }
    pending.set(entry.beforeId, entry);
  }

  private clearValidatedAnchorsForDevice(deviceId: string): void {
    this.historyViewUnsupportedExecutors.delete(deviceId);
    const prefix = `${deviceId}::`;
    for (const [threadId, anchors] of [...this.validatedOlderAnchors.entries()]) {
      if (threadId.startsWith(prefix)) {
        // Retain metadata for already-loaded older pages so reconnecting revalidates
        // them too (not just future `cacheOnly` pagination reads).
        for (const entry of anchors.values()) {
          if (entry.scope) {
            this.queuePendingOfflineRevalidation(threadId, entry);
          }
        }
        this.validatedOlderAnchors.delete(threadId);
      }
    }
  }

  private markOlderAnchorValidated(threadId: string, entry: OlderAnchorRevalidationEntry): void {
    let map = this.validatedOlderAnchors.get(threadId);
    if (!map) {
      map = new Map();
      this.validatedOlderAnchors.set(threadId, map);
    }
    if (map.size >= 20 && !map.has(entry.beforeId)) {
      const oldestAnchor = map.keys().next().value;
      if (oldestAnchor) map.delete(oldestAnchor);
    }
    map.set(entry.beforeId, entry);
  }

  private flushPendingOfflineRevalidationsForThread(threadId: string): void {
    const entries = this.pendingOfflineRevalidations.get(threadId);
    if (!entries || entries.size === 0) return;
    this.pendingOfflineRevalidations.delete(threadId);
    const currentScope = this.activeScope;
    const currentGen = this.scopeGeneration;
    const currentHistoryGen = this.threadHistoryGeneration.get(threadId) ?? 0;
    for (const item of entries.values()) {
      if (!currentScope || !item.scope || item.scope !== currentScope) continue;
      if (this.validatedOlderAnchors.get(threadId)?.has(item.beforeId)) continue;
      this.scheduleOlderAnchorRevalidation({
        ...item,
        scope: item.scope,
        startGen: currentGen,
        startHistoryGen: currentHistoryGen,
        threadId,
      });
    }
  }

  private flushPendingOfflineRevalidationsForDevice(deviceId: string): void {
    const prefix = `${deviceId}::`;
    for (const threadId of [...this.pendingOfflineRevalidations.keys()]) {
      if (threadId.startsWith(prefix)) {
        this.flushPendingOfflineRevalidationsForThread(threadId);
      }
    }
  }

  private clearConfirmedSubscriptionsForDevice(deviceId: string): void {
    const prefix = `${deviceId}::`;
    for (const key of [...this.confirmedThreadSubscriptions]) {
      if (key.startsWith(prefix)) {
        this.confirmedThreadSubscriptions.delete(key);
      }
    }
  }

  private releaseAllLeaderConfigRetainers(): void {
    for (const release of this.leaderConfigRetainers.values()) {
      try {
        release();
      } catch {
        // ignore
      }
    }
    this.leaderConfigRetainers.clear();
  }

  private subscribeThreadRemoteDeduped(
    threadId: string,
    opts?: { force?: boolean },
  ): Promise<void> {
    if (!opts?.force && this.confirmedThreadSubscriptions.has(threadId)) {
      return Promise.resolve();
    }
    const startGen = this.scopeGeneration;
    const startTerm = this.leadershipTerm;
    const inflightKey = `${startTerm}:${startGen}:${threadId}`;
    const existing = this.inFlightThreadSubscribes.get(inflightKey);
    if (existing) return existing;
    const parsed = parseThreadKey(threadId);
    if (!parsed) return Promise.reject(new Error('Invalid thread id'));
    let work: Promise<void> | null = null;
    work = this.controller
      .subscribe(parsed.executorId, ['sessions', `session:${parsed.sessionId}` as Topic], {
        force: true,
      })
      .then(() => {
        if (
          this.leadershipTerm === startTerm &&
          this.scopeGeneration === startGen &&
          this.tabLeader.getState() === 'leader' &&
          this.tabHub.isThreadSubscribed(threadId)
        ) {
          this.confirmedThreadSubscriptions.add(threadId);
        }
      })
      .finally(() => {
        if (this.inFlightThreadSubscribes.get(inflightKey) === work) {
          this.inFlightThreadSubscribes.delete(inflightKey);
        }
      });
    this.inFlightThreadSubscribes.set(inflightKey, work);
    return work;
  }

  private resubscribeAllHubPeers(): void {
    if (!this.auth.getState().authenticated) return;
    this.confirmedThreadSubscriptions.clear();
    for (const threadId of this.tabHub.getAllSubscribedThreads()) {
      void this.subscribeThreadRemoteDeduped(threadId, { force: true }).catch(() => undefined);
    }
    for (const deviceId of this.tabHub.getAllRetainedConfigDevices()) {
      if (!deviceId || this.leaderConfigRetainers.has(deviceId)) continue;
      void this.controller.subscribe?.(deviceId, ['sessions'])?.catch(() => undefined);
      this.leaderConfigRetainers.set(deviceId, this.deviceConfigs.retainDevice(deviceId));
    }
  }

  private async handlePromotedToLeader(): Promise<void> {
    if (this.promotionPromise) return this.promotionPromise;
    let work: Promise<void> | null = null;
    work = (async () => {
      try {
        // A follower cannot see what the previous leader wrote to IndexedDB after its own
        // read, and a leader persists what it holds: drop never-opened prefetches and any read
        // still in flight so a later push cannot write an older transcript back over a newer one.
        this.discardUnopenedTranscripts();
        // Reconcile the latest persisted/mirrored region before restoring session so a
        // follower opened before a region switch never reconnects to the stale region.
        this.auth.syncRegionFromStorage(
          this.mirroredAppState?.auth.region,
          this.mirroredAppState?.auth.skipSessionRestore ? { skipSessionRestore: true } : undefined,
        );
        let startedBgRestore = false;
        if (!this.auth.getState().authenticated) {
          this.invalidatedAllDuringRestore = false;
          this.invalidatedDuringRestore.clear();
          const snap = this.localCache.snapshotInvalidationState();
          const hydrated = this.auth.hydratePersistedSession();
          if (hydrated?.authenticated) {
            const scope = resolveAuthCacheScope(hydrated);
            if (scope && (scope !== this.activeScope || scope !== this.activeMediaScope)) {
              await this.activateScope(scope);
            }
            if (this.tabLeader.getState() !== 'leader') return;
            this.startBackgroundAuthRestore(scope, snap);
            startedBgRestore = true;
          } else {
            this.isRestoringSession = true;
            this.restoreInvalidationSnapshot = snap;
            try {
              await this.runTrackedLeaderOp(() => this.auth.restoreSession());
            } finally {
              this.isRestoringSession = false;
              this.restoreInvalidationSnapshot = null;
            }
          }
        }
        if (this.tabLeader.getState() !== 'leader') return;
        this.mirroredAppState = null;
        this.mirroredAppStateLeaderTabId = null;
        this.latestRemoteIssue = null;
        this.latestRemoteController = null;
        if (this.auth.getState().authenticated) {
          const scope = this.getCurrentScope();
          if (scope && (scope !== this.activeScope || scope !== this.activeMediaScope)) {
            await this.activateScope(scope);
          }
          if (!this.auth.isSessionCachedOnly()) {
            void this.controller.start();
            this.resubscribeAllHubPeers();
            this.emit({ type: 'threads-changed', data: { reason: 'leader-failover' } });
          } else if (!startedBgRestore && !this.backgroundAuthRestorePromise) {
            this.startBackgroundAuthRestore(scope, this.localCache.snapshotInvalidationState());
          }
        }
        this.tabHub.announceLeaderReady();
        this.syncDraftCloudSocket();
      } finally {
        if (this.promotionPromise === work) {
          this.promotionPromise = null;
        }
      }
    })();
    this.promotionPromise = work;
    return work;
  }

  private isFollowerProxy(): boolean {
    return this.tabLeader.getState() === 'standby' && this.tabHub.hasChannel();
  }

  private async runTrackedLeaderOp<T>(fn: () => Promise<T>): Promise<T> {
    this.activeLeaderOps += 1;
    try {
      return await fn();
    } finally {
      this.activeLeaderOps = Math.max(0, this.activeLeaderOps - 1);
      if (this.activeLeaderOps === 0 && this.leaderOpDrainWaiters.length > 0) {
        const waiters = this.leaderOpDrainWaiters.splice(0);
        for (const resolve of waiters) resolve();
      }
    }
  }

  private waitForLocalLeaderOpsIdle(timeoutMs: number): Promise<boolean> {
    if (this.activeLeaderOps === 0) return Promise.resolve(true);
    return new Promise<boolean>((resolve) => {
      let settled = false;
      const finish = (drained: boolean) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        const idx = this.leaderOpDrainWaiters.indexOf(onDrained);
        if (idx >= 0) this.leaderOpDrainWaiters.splice(idx, 1);
        resolve(drained);
      };
      const onDrained = () => finish(true);
      const timer = setTimeout(() => finish(this.activeLeaderOps === 0), timeoutMs);
      this.leaderOpDrainWaiters.push(onDrained);
    });
  }

  private async waitForActiveLeaderWorkToDrain(timeoutMs = 15_000): Promise<boolean> {
    if (this.auth.hasActivePendingLogin() || this.auth.getRefreshRetryAfterMs() > 0) return false;
    const deadline = Date.now() + timeoutMs;
    while (
      this.activeLeaderOps > 0 ||
      this.tabHub.hasActiveRpcs() ||
      this.auth.hasRefreshInFlight()
    ) {
      if (this.auth.hasActivePendingLogin() || this.auth.getRefreshRetryAfterMs() > 0) return false;
      const remaining = deadline - Date.now();
      if (remaining <= 0) return false;
      if (this.activeLeaderOps > 0) {
        await this.waitForLocalLeaderOpsIdle(remaining);
      } else if (this.auth.hasRefreshInFlight()) {
        await this.auth.waitForRefreshInFlight(remaining);
      } else {
        await this.tabHub.waitForActiveRpcsToDrain(remaining);
      }
    }
    return !this.auth.hasActivePendingLogin() && this.auth.getRefreshRetryAfterMs() <= 0;
  }

  private async runOrProxy<T>(
    method: string,
    args: unknown[],
    localFn: () => Promise<T>,
    opts?: {
      timeoutMs?: number;
      signal?: AbortSignal;
      onProgress?: (loadedBytes: number, totalBytes: number) => void;
      retryOnFailover?: boolean;
      shouldRetry?: () => boolean;
      onAttempt?: (provenance: SyncProvenance) => void;
      onLeaderId?: (leaderTabId: string | null) => void;
    },
  ): Promise<T> {
    const scopedRpc = !isUnscopedAuthRpcMethod(method);
    const originScopeGen = this.scopeGeneration;
    const originScope = this.activeScope ?? this.getCurrentScope();
    let retryAfterUncertainAttempt = false;
    const isOriginScopeIntact = (): boolean =>
      !scopedRpc ||
      (this.scopeGeneration === originScopeGen &&
        (this.activeScope ?? this.getCurrentScope()) === originScope);
    const assertOriginScopeIntact = (): void => {
      if (!isOriginScopeIntact()) {
        throw Object.assign(new Error('Account scope changed before RPC dispatch'), {
          code: 'ACCOUNT_SCOPE_CHANGED',
          uncertainDelivery: retryAfterUncertainAttempt,
        });
      }
    };
    const runLocal = async (): Promise<T> => {
      assertOriginScopeIntact();
      if (this.promotionPromise) await this.promotionPromise;
      assertOriginScopeIntact();
      if (opts?.shouldRetry && !opts.shouldRetry()) {
        throw Object.assign(new Error('Tab leader changed while request was in flight'), {
          code: 'LEADER_CHANGED',
          uncertainDelivery: false,
        });
      }
      if (opts?.retryOnFailover && this.isFollowerProxy()) {
        throw Object.assign(new Error('Tab leader changed while request was in flight'), {
          code: 'LEADER_CHANGED',
          uncertainDelivery: false,
        });
      }
      opts?.onAttempt?.({ tabRole: 'leader' });
      return this.runTrackedLeaderOp(localFn);
    };
    const runProxy = (): Promise<T> => {
      assertOriginScopeIntact();
      const callPromise =
        !opts?.onAttempt && !opts?.onLeaderId
          ? this.tabHub.callRpc<T>(method, args, opts)
          : (() => {
              opts.onAttempt?.({
                tabRole: 'standby',
                leaderBuildVersion: this.tabLeader.getLeaderBuildVersion() ?? 'unknown',
              });
              return this.tabHub.callRpc<T>(method, args, {
                ...opts,
                onLeaderResolved: ({ leaderTabId, leaderBuildVersion }) => {
                  opts.onLeaderId?.(leaderTabId);
                  opts.onAttempt?.({
                    tabRole: 'standby',
                    leaderBuildVersion: leaderBuildVersion ?? 'unknown',
                  });
                },
              });
            })();
      return callPromise.catch((proxyErr) => {
        const proxyCode =
          proxyErr && typeof proxyErr === 'object'
            ? (proxyErr as { code?: unknown }).code
            : undefined;
        if (proxyCode === 'ACCOUNT_SCOPE_CHANGED') {
          if (retryAfterUncertainAttempt) {
            (proxyErr as { uncertainDelivery?: boolean }).uncertainDelivery = true;
          }
          if (isOriginScopeIntact()) {
            this.triggerScopeMismatchSync();
          }
        }
        throw proxyErr;
      });
    };
    const runLocalOrFailover = async (): Promise<T> => {
      try {
        return await runLocal();
      } catch (localErr) {
        const localCode =
          localErr && typeof localErr === 'object'
            ? (localErr as { code?: unknown }).code
            : undefined;
        const preDispatch =
          localErr && typeof localErr === 'object'
            ? (localErr as { uncertainDelivery?: unknown }).uncertainDelivery === false
            : false;
        if (
          opts?.retryOnFailover &&
          localCode === 'LEADER_CHANGED' &&
          preDispatch &&
          this.isFollowerProxy() &&
          (!opts?.shouldRetry || opts.shouldRetry())
        ) {
          assertOriginScopeIntact();
          const nextRole = await this.tabHub
            .waitForLeader(undefined, { excludeLeaderTabId: this.tabLeader.tabId })
            .catch(() => null);
          assertOriginScopeIntact();
          if (opts?.shouldRetry && !opts.shouldRetry()) {
            throw localErr;
          }
          if (nextRole === 'leader') {
            return runLocal();
          }
          if (nextRole === 'follower') {
            return runProxy();
          }
        }
        throw localErr;
      }
    };
    if (this.tabLeader.isLegacyLeader()) {
      // A pre-update tab without TabSyncHub took over at runtime; reclaim leadership so
      // this hub-capable tab serves requests cleanly while the legacy tab yields into standby.
      const nextState = await this.tabLeader.claimFromLegacy().catch(() => this.tabLeader.getState());
      assertOriginScopeIntact();
      if (nextState === 'leader') {
        return runLocalOrFailover();
      }
    }
    if (!this.isFollowerProxy()) {
      return runLocalOrFailover();
    }
    try {
      return await runProxy();
    } catch (err) {
      const code = err && typeof err === 'object' ? (err as { code?: unknown }).code : undefined;
      if (code === 'PROMOTED_TO_LEADER') {
        assertOriginScopeIntact();
        if (opts?.shouldRetry && !opts.shouldRetry()) {
          throw err;
        }
        return runLocalOrFailover();
      }
      if (
        code === 'LEADER_CHANGED_BEFORE_DISPATCH' ||
        (code === 'LEADER_CHANGED' && opts?.retryOnFailover)
      ) {
        if (
          err &&
          typeof err === 'object' &&
          (err as { uncertainDelivery?: unknown }).uncertainDelivery === true
        ) {
          retryAfterUncertainAttempt = true;
        }
        assertOriginScopeIntact();
        if (opts?.shouldRetry && !opts.shouldRetry()) {
          throw err;
        }
        const attemptedLeaderTabId =
          err &&
          typeof err === 'object' &&
          typeof (err as { attemptedLeaderTabId?: unknown }).attemptedLeaderTabId === 'string'
            ? (err as { attemptedLeaderTabId: string }).attemptedLeaderTabId
            : null;
        const attemptedLeaderTerm =
          err &&
          typeof err === 'object' &&
          typeof (err as { attemptedLeaderTerm?: unknown }).attemptedLeaderTerm === 'number'
            ? (err as { attemptedLeaderTerm: number }).attemptedLeaderTerm
            : undefined;
        const attemptedElectionSeq =
          err &&
          typeof err === 'object' &&
          typeof (err as { attemptedElectionSeq?: unknown }).attemptedElectionSeq === 'number'
            ? (err as { attemptedElectionSeq: number }).attemptedElectionSeq
            : undefined;
        const role = await this.tabHub
          .waitForLeader(
            undefined,
            attemptedLeaderTabId
              ? {
                  excludeLeaderTabId: attemptedLeaderTabId,
                  ...(attemptedLeaderTerm !== undefined
                    ? { excludeLeaderTerm: attemptedLeaderTerm }
                    : {}),
                  ...(attemptedElectionSeq !== undefined
                    ? { excludeElectionSeq: attemptedElectionSeq }
                    : {}),
                }
              : undefined,
          )
          .catch(() => null);
        assertOriginScopeIntact();
        if (opts?.shouldRetry && !opts.shouldRetry()) {
          throw err;
        }
        if (role === 'leader') {
          return runLocalOrFailover();
        }
        if (role === 'follower') {
          return runProxy();
        }
      }
      throw err;
    }
  }

  private async syncFromLeader(
    reason: string,
    expectedLeaderTabId?: string | null,
  ): Promise<AppStateResponse | null> {
    if (this.tabLeader.isLegacyLeader()) {
      await this.tabLeader.claimFromLegacy().catch(() => undefined);
      return null;
    }
    if (!this.isFollowerProxy()) return null;
    const startInvalidationGen = this.authInvalidationGen;
    const startScopeGen = this.scopeGeneration;
    const startMediaScopeGen = this.mediaScopeGeneration;
    let resolvedLeaderId = expectedLeaderTabId ?? this.tabLeader.getLeaderTabId();
    let prevObservedElectedId = this.tabLeader.getLeaderTabId();
    let leaderDeparted = false;
    const unsubLeaderWatch = this.tabLeader.onLeaderChange((nextLeaderId) => {
      const departingId = prevObservedElectedId;
      prevObservedElectedId = nextLeaderId;
      if (!resolvedLeaderId || nextLeaderId === resolvedLeaderId) return;
      if (nextLeaderId !== null || departingId === resolvedLeaderId) {
        leaderDeparted = true;
      }
    });
    const preSyncSeqs = this.liveThreads.snapshotEventSeqs();
    const preSyncIssueSeq = this.remoteIssueSeq;
    const preSyncControllerSeq = this.remoteControllerSeq;
    let runnersReplaceSeqBaseline = this.cachedRunnersReplaceSeq;
    let runnersPatchSeqBaseline = this.cachedRunnersVersion;
    let pendingCreationsVersionBaseline = this.pendingCreationsVersion;
    this.activeFullSyncCount += 1;
    try {
      const full = await this.tabHub.callRpc<FullSyncStatePayload>('getFullSyncState', [], {
        timeoutMs: 12_000,
        onLeaderResolved: (info) => {
          if (info.leaderTabId) {
            resolvedLeaderId = info.leaderTabId;
          }
        },
      });
      const effectiveLeaderId = resolvedLeaderId ?? this.tabLeader.getLeaderTabId();
      const currentLeaderIdAfterRpc = this.tabLeader.getLeaderTabId();
      if (
        !this.isFollowerProxy() ||
        leaderDeparted ||
        this.authInvalidationGen !== startInvalidationGen ||
        (effectiveLeaderId && currentLeaderIdAfterRpc && currentLeaderIdAfterRpc !== effectiveLeaderId)
      ) {
        if (
          this.isFollowerProxy() &&
          !leaderDeparted &&
          this.authInvalidationGen === startInvalidationGen &&
          effectiveLeaderId &&
          currentLeaderIdAfterRpc &&
          currentLeaderIdAfterRpc !== effectiveLeaderId
        ) {
          this.pendingLeaderSyncTabId = effectiveLeaderId;
        }
        return null;
      }
      // If a newer auth event already switched this tab to a different account scope while
      // `getFullSyncState` was in flight, discard this stale snapshot BEFORE calling
      // `activateScope()` so it cannot cancel the newer account's activation.
      const nextScope = full.state.auth.authenticated
        ? resolveAuthCacheScope(full.state.auth)
        : null;
      if (this.mediaScopeGeneration !== startMediaScopeGen && this.activeMediaScope !== nextScope) {
        return null;
      }
      // Activate the account scope BEFORE hydrating mirrored live/config snapshots so
      // `activateScope()`'s `clearMemoryCaches()` cannot wipe the fresh state just fetched.
      let switchedScope = false;
      let earlyEmittedState = false;
      let resolvedOverflowRecovery = false;
      if (full.state.auth.authenticated) {
        if (
          nextScope &&
          (nextScope !== this.activeScope ||
            nextScope !== this.activeMediaScope ||
            this.pendingScopeActivation?.scope === nextScope)
        ) {
          switchedScope = nextScope !== this.activeScope;
          const activationPromise = this.activateScope(nextScope);
          if (switchedScope) {
            if (Array.isArray(full.cachedRunners) && full.cachedRunners.length > 0) {
              this.cachedRunners = full.cachedRunners.map((r) => ({ ...r }));
            }
            runnersReplaceSeqBaseline = this.cachedRunnersReplaceSeq;
            runnersPatchSeqBaseline = this.cachedRunnersVersion;
            this.mirroredPendingCreations = { ...(full.pendingCreations ?? {}) };
            pendingCreationsVersionBaseline = this.pendingCreationsVersion;
            if (full.scopePrefs && !this.scopePrefsTouched) {
              this.cachedScopePrefs = { ...full.scopePrefs };
            }
            if (Array.isArray(full.executorPrefs)) {
              for (const [deviceId, prefs] of full.executorPrefs) {
                if (!this.executorPrefsTouched.has(deviceId)) {
                  this.cachedExecutorPrefs.set(deviceId, cloneExecutorComposerPrefs(prefs));
                }
              }
            }
            const earlyState = this.mergePendingRemoteState(full.state, {
              preSyncIssueSeq,
              preSyncControllerSeq,
              startLeaderId: effectiveLeaderId,
              startInvalidationGen,
              fullScope: nextScope,
            });
            this.mirroredAppState = earlyState;
            this.mirroredAppStateLeaderTabId = effectiveLeaderId;
            if (this.overflowRecoveryLeaderTabId === effectiveLeaderId) {
              this.overflowRecoveryLeaderTabId = null;
              this.clearOverflowRecoveryRetry(true);
              resolvedOverflowRecovery = true;
            }
            earlyEmittedState = true;
            this.emitLocal({ type: 'auth', data: earlyState.auth });
            this.emitLocal({ type: 'status', data: earlyState.controller });
            this.emitLocal({
              type: 'pending-creations',
              data: {
                senderTabId: '__leader-sync__',
                snapshot: { ...this.mirroredPendingCreations },
              },
            });
          } else if (this.overflowRecoveryLeaderTabId === effectiveLeaderId) {
            this.overflowRecoveryLeaderTabId = null;
            this.clearOverflowRecoveryRetry(true);
            resolvedOverflowRecovery = true;
          }
          const activated = await activationPromise;
          if (!activated) {
            return null;
          }
        } else if (this.overflowRecoveryLeaderTabId === effectiveLeaderId) {
          this.overflowRecoveryLeaderTabId = null;
          this.clearOverflowRecoveryRetry(true);
          resolvedOverflowRecovery = true;
        }
        const currentLeaderIdAfterActivate = this.tabLeader.getLeaderTabId();
        if (
          !this.isFollowerProxy() ||
          leaderDeparted ||
          this.authInvalidationGen !== startInvalidationGen ||
          (effectiveLeaderId &&
            currentLeaderIdAfterActivate &&
            currentLeaderIdAfterActivate !== effectiveLeaderId) ||
          (nextScope && (this.activeScope !== nextScope || this.activeMediaScope !== nextScope))
        ) {
          if (
            this.isFollowerProxy() &&
            !leaderDeparted &&
            this.authInvalidationGen === startInvalidationGen &&
            effectiveLeaderId &&
            currentLeaderIdAfterActivate &&
            currentLeaderIdAfterActivate !== effectiveLeaderId
          ) {
            this.pendingLeaderSyncTabId = effectiveLeaderId;
          }
          return null;
        }
      } else {
        const prevScope = this.activeScope;
        const prevMediaScope = this.activeMediaScope;
        const prevRegion = prevScope ? prevScope.split(':')[0] : this.auth.getRegion();
        const prevMediaRegion = prevMediaScope ? prevMediaScope.split(':')[0] : prevRegion;
        const sameRegion =
          (!prevScope || prevRegion === full.state.auth.region) &&
          (!prevMediaScope || prevMediaRegion === full.state.auth.region);
        this.authInvalidationGen += 1;
        this.auth.syncRegionFromStorage(
          full.state.auth.region,
          full.state.auth.skipSessionRestore ? { skipSessionRestore: true } : undefined,
        );
        const definitiveLogout = !this.auth.hasPersistedSession();
        if (definitiveLogout || !sameRegion) {
          this.latestRemoteIssue = null;
          this.latestRemoteController = null;
          resetSlashCommandCache();
          // A full-sync unauthenticated snapshot does not identify which account logged out (e.g.,
          // after a missed region switch or overlapping A -> B switch + B logout), and the leader
          // already purges the logged-out account's persisted storage on logout. Clear all in-memory
          // state and media caches here without deleting `prevScope`'s persisted drafts/IndexedDB.
          switchedScope = prevScope !== null;
          this.scopeGeneration += 1;
          this.activeScope = null;
          this.hydrationPromise = null;
          if (prevScope) {
            this.tabHub.clearAccountScopedSubscriptions();
          }
          this.aggregator.clear();
          this.clearMemoryCaches();
          draftCloudSocket.disconnect();
          if (definitiveLogout && this.auth.getState().authenticated) {
            // Clear stale in-memory auth credentials (e.g. a demoted former leader) AFTER clearing
            // `activeScope` so `auth.onChange` cannot purge another account's persisted storage and
            // a later promotion to leader will not revive the signed-out session.
            this.auth.clearLocalSession();
          }
        }
        if (this.overflowRecoveryLeaderTabId === effectiveLeaderId) {
          this.overflowRecoveryLeaderTabId = null;
          this.clearOverflowRecoveryRetry(true);
          resolvedOverflowRecovery = true;
        }
      }
      // Preserve any live push events that arrived during `getFullSyncState` or `activateScope`:
      // if `activateScope` cleared `liveThreads` synchronously before awaiting IndexedDB, any event
      // arriving during hydration has `eventSeq > 0` (baseline `new Map()`); otherwise compare vs `preSyncSeqs`.
      const baselineSeqs =
        switchedScope || this.scopeGeneration !== startScopeGen
          ? new Map<string, number>()
          : preSyncSeqs;
      const fullScope = resolveAuthCacheScope(full.state.auth);
      this.applyFullSyncState(
        full,
        baselineSeqs,
        {
          preSyncIssueSeq,
          preSyncControllerSeq,
          startLeaderId: effectiveLeaderId,
          startInvalidationGen,
          fullScope,
        },
        {
          expectedRunnersReplaceSeq: runnersReplaceSeqBaseline,
          expectedRunnersPatchSeq: runnersPatchSeqBaseline,
          expectedPendingCreationsVersion: pendingCreationsVersionBaseline,
        },
      );
      if (effectiveLeaderId && this.pendingLeaderSyncTabId === effectiveLeaderId) {
        this.pendingLeaderSyncTabId = null;
      }
      if (this.overflowRecoveryLeaderTabId === effectiveLeaderId) {
        this.overflowRecoveryLeaderTabId = null;
        this.clearOverflowRecoveryRetry(true);
        resolvedOverflowRecovery = true;
      }
      const appliedState = this.mirroredAppState ?? full.state;
      if (!earlyEmittedState) {
        this.emitLocal({ type: 'auth', data: appliedState.auth });
        this.emitLocal({ type: 'status', data: appliedState.controller });
        const leaderPendingSnapshotSeq = effectiveLeaderId
          ? (this.pendingCreationsSnapshotSeqByLeader.get(effectiveLeaderId) ?? 0)
          : this.pendingCreationsSnapshotSeq;
        if (leaderPendingSnapshotSeq <= pendingCreationsVersionBaseline) {
          this.emitLocal({
            type: 'pending-creations',
            data: { senderTabId: '__leader-sync__', snapshot: { ...this.mirroredPendingCreations } },
          });
        }
      }
      const shouldEmitOverflowRefresh =
        reason === 'leader-buffer-overflow' || resolvedOverflowRecovery;
      // When `controller.status === 'online'`, emitting `status` above already schedules
      // a single directory refresh in `App.tsx`; avoid triggering a duplicate serial sync.
      if (
        appliedState.auth.authenticated &&
        (appliedState.controller.status !== 'online' || shouldEmitOverflowRefresh)
      ) {
        this.emitLocal({
          type: 'threads-changed',
          data: { reason: shouldEmitOverflowRefresh ? 'leader-buffer-overflow' : reason },
        });
      }
      return appliedState;
    } catch {
      return null;
    } finally {
      unsubLeaderWatch();
      this.activeFullSyncCount = Math.max(0, this.activeFullSyncCount - 1);
      if (this.activeFullSyncCount === 0) {
        this.pendingRunnerPatches.clear();
        this.pendingCreationOps.clear();
      }
    }
  }

  private triggerScopeMismatchSync(): void {
    if (!this.isFollowerProxy() || this.scopeMismatchSyncInFlight) return;
    const work = this.syncFromLeader('scope-mismatch').finally(() => {
      if (this.scopeMismatchSyncInFlight === work) {
        this.scopeMismatchSyncInFlight = null;
      }
    });
    this.scopeMismatchSyncInFlight = work;
  }

  private clearOverflowRecoveryRetry(resetAttempt = false): void {
    if (this.overflowRecoveryRetryTimer !== null) {
      clearTimeout(this.overflowRecoveryRetryTimer);
      this.overflowRecoveryRetryTimer = null;
    }
    if (resetAttempt) {
      this.overflowRecoveryRetryAttempt = 0;
    }
  }

  private async runOverflowRecoverySync(leaderTabId: string): Promise<void> {
    if (this.overflowRecoverySyncInFlight) return;
    this.clearOverflowRecoveryRetry(false);
    this.overflowRecoverySyncInFlight = true;
    let res: AppStateResponse | null = null;
    try {
      res = await this.syncFromLeader('leader-buffer-overflow', leaderTabId);
    } finally {
      this.overflowRecoverySyncInFlight = false;
    }
    if (
      res !== null ||
      this.disposed ||
      !this.isFollowerProxy() ||
      this.overflowRecoveryLeaderTabId !== leaderTabId ||
      this.tabLeader.getLeaderTabId() !== leaderTabId
    ) {
      return;
    }
    const delays = [1_000, 2_000, 4_000, 8_000, 15_000];
    if (this.overflowRecoveryRetryAttempt >= delays.length) {
      return;
    }
    const delayMs = delays[this.overflowRecoveryRetryAttempt]!;
    this.overflowRecoveryRetryAttempt += 1;
    this.overflowRecoveryRetryTimer = setTimeout(() => {
      this.overflowRecoveryRetryTimer = null;
      if (
        this.disposed ||
        !this.isFollowerProxy() ||
        this.overflowRecoveryLeaderTabId !== leaderTabId ||
        this.tabLeader.getLeaderTabId() !== leaderTabId
      ) {
        return;
      }
      void this.runOverflowRecoverySync(leaderTabId);
    }, delayMs);
  }

  private async verifyPreUpgradeLeaderScope(
    startGen: number,
    startScope: string | null,
    expectedLeaderTabId: string | null,
    preRpcMirroredLeaderId: string | null,
    preRpcMirroredScope: string | null,
    hasLeaderChanged: () => boolean,
  ): Promise<boolean> {
    if (
      !expectedLeaderTabId ||
      hasLeaderChanged() ||
      !this.isFollowerProxy() ||
      this.tabHub.hasCrossedAccountBoundary() ||
      this.tabLeader.getLeaderTabId() !== expectedLeaderTabId
    ) {
      return false;
    }
    if (preRpcMirroredLeaderId !== expectedLeaderTabId || preRpcMirroredScope !== startScope) {
      this.triggerScopeMismatchSync();
      return false;
    }
    try {
      let verifiedLeaderTabId: string | null = null;
      const full = await this.tabHub.callRpc<FullSyncStatePayload>('getFullSyncState', [], {
        timeoutMs: 5_000,
        onLeaderResolved: ({ leaderTabId }) => {
          verifiedLeaderTabId = leaderTabId;
        },
      });
      if (
        hasLeaderChanged() ||
        verifiedLeaderTabId !== expectedLeaderTabId ||
        this.tabLeader.getLeaderTabId() !== expectedLeaderTabId ||
        this.scopeGeneration !== startGen ||
        (this.activeScope ?? this.getCurrentScope()) !== startScope ||
        this.tabHub.hasCrossedAccountBoundary()
      ) {
        return false;
      }
      const leaderScope = full?.state?.auth?.authenticated
        ? resolveAuthCacheScope(full.state.auth)
        : null;
      if (leaderScope !== startScope) {
        this.triggerScopeMismatchSync();
        return false;
      }
      return true;
    } catch {
      return false;
    }
  }

  private mergePendingRemoteState(
    state: AppStateResponse,
    syncCtx?: {
      preSyncIssueSeq: number;
      preSyncControllerSeq: number;
      startLeaderId: string | null;
      startInvalidationGen: number;
      fullScope: string | null;
    },
  ): AppStateResponse {
    let nextState = state;
    const pendingController = this.latestRemoteController;
    if (
      syncCtx &&
      pendingController &&
      pendingController.seq > syncCtx.preSyncControllerSeq &&
      pendingController.leaderTabId === syncCtx.startLeaderId &&
      pendingController.authInvalidationGen === syncCtx.startInvalidationGen &&
      (pendingController.scope === null || pendingController.scope === syncCtx.fullScope)
    ) {
      nextState = {
        ...nextState,
        controller: pendingController.controller,
      };
    }
    const pendingIssue = this.latestRemoteIssue;
    if (
      syncCtx &&
      pendingIssue &&
      pendingIssue.seq > syncCtx.preSyncIssueSeq &&
      pendingIssue.leaderTabId === syncCtx.startLeaderId &&
      pendingIssue.authInvalidationGen === syncCtx.startInvalidationGen &&
      (pendingIssue.scope === null || pendingIssue.scope === syncCtx.fullScope)
    ) {
      nextState = {
        ...nextState,
        controller: {
          ...nextState.controller,
          issue: pendingIssue.issue,
        },
      };
    }
    return nextState;
  }

  private applyFullSyncState(
    full: FullSyncStatePayload,
    baselineSeqs?: ReadonlyMap<string, number>,
    issueSync?: {
      preSyncIssueSeq: number;
      preSyncControllerSeq: number;
      startLeaderId: string | null;
      startInvalidationGen: number;
      fullScope: string | null;
    },
    opts?: {
      expectedRunnersReplaceSeq?: number;
      expectedRunnersPatchSeq?: number;
      expectedPendingCreationsVersion?: number;
    },
  ): void {
    const nextState = this.mergePendingRemoteState(full.state, issueSync);
    this.mirroredAppState = nextState;
    if (issueSync) {
      this.mirroredAppStateLeaderTabId = issueSync.startLeaderId;
    }
    this.liveThreads.hydrateAll(full.liveSnapshots ?? [], { baselineSeqs });
    this.mirroredDeviceConfigs.clear();
    for (const [deviceId, snap] of full.deviceConfigs ?? []) {
      this.mirroredDeviceConfigs.set(deviceId, snap);
    }
    const syncLeaderKey = issueSync?.startLeaderId ?? null;
    const pendingSnapshotSeq = syncLeaderKey
      ? (this.pendingCreationsSnapshotSeqByLeader.get(syncLeaderKey) ?? 0)
      : this.pendingCreationsSnapshotSeq;
    if (
      opts?.expectedPendingCreationsVersion === undefined ||
      pendingSnapshotSeq <= opts.expectedPendingCreationsVersion
    ) {
      const mergedPending = { ...(full.pendingCreations ?? {}) };
      if (opts?.expectedPendingCreationsVersion !== undefined) {
        const baseline = opts.expectedPendingCreationsVersion;
        const opsToReplay: Array<[string, { seq: number; entry: PendingThreadCreation | null }]> =
          [];
        const localOps = this.pendingCreationOps.get('__local__');
        if (localOps) {
          for (const pair of localOps.entries()) {
            if (pair[1].seq > baseline) opsToReplay.push(pair);
          }
        }
        const leaderCreationOps = syncLeaderKey
          ? this.pendingCreationOps.get(syncLeaderKey)
          : undefined;
        if (leaderCreationOps) {
          for (const pair of leaderCreationOps.entries()) {
            if (pair[1].seq > baseline) opsToReplay.push(pair);
          }
        }
        opsToReplay.sort((a, b) => a[1].seq - b[1].seq);
        for (const [id, op] of opsToReplay) {
          if (op.entry === null) {
            delete mergedPending[id];
          } else {
            mergedPending[id] = op.entry;
          }
        }
      }
      this.mirroredPendingCreations = mergedPending;
    }
    const runnersReplaceSeq = syncLeaderKey
      ? (this.cachedRunnersReplaceSeqByLeader.get(syncLeaderKey) ?? 0)
      : this.cachedRunnersReplaceSeq;
    if (
      Array.isArray(full.cachedRunners) &&
      full.cachedRunners.length > 0 &&
      (opts?.expectedRunnersReplaceSeq === undefined ||
        runnersReplaceSeq <= opts.expectedRunnersReplaceSeq)
    ) {
      let nextRunners = full.cachedRunners.map((r) => ({ ...r }));
      const leaderRunnerPatches = syncLeaderKey
        ? this.pendingRunnerPatches.get(syncLeaderKey)
        : undefined;
      if (opts?.expectedRunnersPatchSeq !== undefined && leaderRunnerPatches) {
        const baseline = opts.expectedRunnersPatchSeq;
        const removedIds = new Set<string>();
        for (const [deviceId, patch] of leaderRunnerPatches.entries()) {
          if (
            patch.removedSeq !== undefined &&
            patch.removedSeq > baseline &&
            !(patch.snapshot && patch.snapshot.seq > patch.removedSeq)
          ) {
            removedIds.add(deviceId);
          }
        }
        if (removedIds.size > 0) {
          nextRunners = nextRunners.filter((r) => !removedIds.has(r.deviceId));
        }
        const byId = new Map<string, RunnerDevice>(nextRunners.map((r) => [r.deviceId, r]));
        for (const [deviceId, patch] of leaderRunnerPatches.entries()) {
          if (removedIds.has(deviceId)) continue;
          if (patch.snapshot && patch.snapshot.seq > baseline) {
            byId.set(deviceId, { ...patch.snapshot.runner });
          }
        }
        nextRunners = [...byId.values()].map((r) => {
          const patch = leaderRunnerPatches.get(r.deviceId);
          if (!patch) return r;
          let updated = r;
          const snapSeq = patch.snapshot && patch.snapshot.seq > baseline ? patch.snapshot.seq : baseline;
          if (patch.renamed && patch.renamed.seq > snapSeq) {
            updated = { ...updated, name: patch.renamed.name };
          }
          if (patch.presence && patch.presence.seq > snapSeq) {
            updated = {
              ...updated,
              online: patch.presence.online,
              remoteControlEnabled:
                patch.presence.remoteControlEnabled !== undefined
                  ? patch.presence.remoteControlEnabled
                  : updated.remoteControlEnabled,
              busy: patch.presence.busy !== undefined ? patch.presence.busy : updated.busy,
              rttMs: patch.presence.online ? updated.rttMs : null,
            };
          }
          if (patch.linkClosedSeq !== undefined && patch.linkClosedSeq > snapSeq) {
            updated = { ...updated, linked: false, rttMs: null };
          }
          return updated;
        });
      }
      this.cachedRunners = nextRunners;
    }
    if (full.scopePrefs && !this.scopePrefsTouched) {
      this.cachedScopePrefs = { ...full.scopePrefs };
    }
    if (Array.isArray(full.executorPrefs)) {
      for (const [deviceId, prefs] of full.executorPrefs) {
        if (!this.executorPrefsTouched.has(deviceId)) {
          this.cachedExecutorPrefs.set(deviceId, cloneExecutorComposerPrefs(prefs));
        }
      }
    }
  }

  private getPendingRunnerPatchesForLeader(leaderTabId: string | null) {
    const key = leaderTabId ?? '__unknown__';
    let map = this.pendingRunnerPatches.get(key);
    if (!map) {
      map = new Map();
      this.pendingRunnerPatches.set(key, map);
    }
    return map;
  }

  private getPendingCreationOpsForLeader(leaderTabId: string | null) {
    const key = leaderTabId ?? '__unknown__';
    let map = this.pendingCreationOps.get(key);
    if (!map) {
      map = new Map();
      this.pendingCreationOps.set(key, map);
    }
    return map;
  }

  private handleRemoteHubEvent(
    ev: NaraRuntimeEvent,
    meta?:
      | string
      | {
          fromLeaderTabId: string;
          hasAccountScope?: boolean;
          accountScope?: string | null;
          isReplay?: boolean;
        },
  ): void {
    const fromLeaderTabId = typeof meta === 'string' ? meta : meta?.fromLeaderTabId;
    const hasAccountScope = typeof meta === 'object' && meta?.hasAccountScope === true;
    const eventAccountScope = hasAccountScope ? (meta.accountScope ?? null) : null;
    const isReplay = typeof meta === 'object' && meta?.isReplay === true;
    const electedLeaderId = this.tabLeader.getLeaderTabId();
    if (fromLeaderTabId && electedLeaderId && fromLeaderTabId !== electedLeaderId) {
      return;
    }
    const eventLeaderTabId = fromLeaderTabId ?? electedLeaderId;
    if (ev.type !== 'auth') {
      if (this.overflowRecoveryLeaderTabId !== null) {
        if (
          this.overflowRecoveryRetryTimer === null &&
          !this.overflowRecoverySyncInFlight &&
          this.isFollowerProxy() &&
          eventLeaderTabId &&
          eventLeaderTabId === this.overflowRecoveryLeaderTabId
        ) {
          this.overflowRecoveryRetryAttempt = 0;
          void this.runOverflowRecoverySync(eventLeaderTabId);
        }
        return;
      }
      if (hasAccountScope) {
        const localScope = this.activeScope ?? this.getCurrentScope();
        if (eventAccountScope !== localScope) {
          this.triggerScopeMismatchSync();
          return;
        }
      } else if (isReplay || this.tabHub.hasCrossedAccountBoundary()) {
        if (isReplay) {
          this.triggerScopeMismatchSync();
        }
        return;
      }
    } else if (this.overflowRecoveryLeaderTabId !== null) {
      const nextAuthScope = ev.data.authenticated ? resolveAuthCacheScope(ev.data) : null;
      const prevScope = this.activeScope ?? this.getCurrentScope();
      if (nextAuthScope !== prevScope) {
        this.overflowRecoveryLeaderTabId = null;
        this.clearOverflowRecoveryRetry(true);
      }
    }
    if (ev.type === 'auth') {
      const prevScope = this.activeScope;
      if (this.mirroredAppState) {
        this.mirroredAppState = { ...this.mirroredAppState, auth: ev.data };
        if (eventLeaderTabId) {
          this.mirroredAppStateLeaderTabId = eventLeaderTabId;
        }
      }
      if (ev.data.authenticated) {
        const nextScope = resolveAuthCacheScope(ev.data);
        if (nextScope && (nextScope !== this.activeScope || nextScope !== this.activeMediaScope)) {
          this.latestRemoteIssue = null;
          this.latestRemoteController = null;
          resetSlashCommandCache();
          void this.activateScope(nextScope);
        }
      } else {
        const prevRegion = prevScope ? prevScope.split(':')[0] : this.auth.getRegion();
        const prevMediaScope = this.activeMediaScope;
        const prevMediaRegion = prevMediaScope ? prevMediaScope.split(':')[0] : prevRegion;
        const sameRegion =
          (!prevScope || prevRegion === ev.data.region) &&
          (!prevMediaScope || prevMediaRegion === ev.data.region);
        const sameAccount = !prevScope || prevMediaScope === null || prevMediaScope === prevScope;
        this.latestRemoteIssue = null;
        this.latestRemoteController = null;
        resetSlashCommandCache();
        this.authInvalidationGen += 1;
        this.auth.syncRegionFromStorage(
          ev.data.region,
          ev.data.skipSessionRestore ? { skipSessionRestore: true } : undefined,
        );
        const definitiveLogout = !this.auth.hasPersistedSession();
        if (definitiveLogout || !sameRegion) {
          const nextMirrored = this.mirroredAppState;
          this.scopeGeneration += 1;
          this.activeScope = null;
          this.hydrationPromise = null;
          this.tabHub.clearAccountScopedSubscriptions({ markBoundary: Boolean(prevScope) });
          this.aggregator.clear();
          this.clearMemoryCaches();
          draftCloudSocket.disconnect();
          if (definitiveLogout && sameRegion && sameAccount && prevScope) {
            threadDraftSync.clearScope(prevScope);
            newThreadDraftStore.clearScope(prevScope);
            clearScopedThreadProjectFilters(prevScope);
            clearScopedModelNameCache(prevScope);
            clearRichAnswerViewState();
            clearThreadPrStatusCache();
            void this.localCache.purgeScopeFromStorage(
              prevScope,
              () => !this.auth.hasPersistedSession() && this.activeScope !== prevScope,
            );
          }
          if (definitiveLogout && this.auth.getState().authenticated) {
            this.auth.clearLocalSession();
            if (nextMirrored) {
              this.mirroredAppState = nextMirrored;
            }
          }
        }
      }
    } else if (ev.type === 'status') {
      if (ev.data && typeof ev.data === 'object') {
        const nextController = ev.data as AppStateResponse['controller'];
        this.remoteControllerSeq += 1;
        this.latestRemoteController = {
          seq: this.remoteControllerSeq,
          leaderTabId: eventLeaderTabId,
          authInvalidationGen: this.authInvalidationGen,
          scope: this.activeScope,
          controller: nextController,
        };
        this.remoteIssueSeq += 1;
        this.latestRemoteIssue = {
          seq: this.remoteIssueSeq,
          leaderTabId: eventLeaderTabId,
          authInvalidationGen: this.authInvalidationGen,
          scope: this.activeScope,
          issue: nextController.issue ?? null,
        };
        if (this.mirroredAppState) {
          this.mirroredAppState = {
            ...this.mirroredAppState,
            controller: nextController,
          };
        }
      }
    } else if (ev.type === 'issue') {
      const nextIssue =
        ev.data &&
        typeof ev.data === 'object' &&
        typeof (ev.data as { kind?: unknown }).kind === 'string'
          ? {
              kind: (ev.data as { kind: string }).kind,
              ...(typeof (ev.data as { detail?: unknown }).detail === 'string'
                ? { detail: (ev.data as { detail: string }).detail }
                : {}),
            }
          : null;
      this.remoteIssueSeq += 1;
      this.latestRemoteIssue = {
        seq: this.remoteIssueSeq,
        leaderTabId: eventLeaderTabId,
        authInvalidationGen: this.authInvalidationGen,
        scope: this.activeScope,
        issue: nextIssue,
      };
      if (this.mirroredAppState?.controller) {
        this.mirroredAppState = {
          ...this.mirroredAppState,
          controller: { ...this.mirroredAppState.controller, issue: nextIssue },
        };
      }
    } else if (ev.type === 'presence' && ev.data && typeof ev.data === 'object') {
      const snap = ev.data as {
        deviceId?: string;
        online?: boolean;
        remoteControlEnabled?: boolean;
        busy?: boolean;
      };
      if (snap.deviceId) {
        const seq = ++this.cachedRunnersVersion;
        if (this.activeFullSyncCount > 0) {
          const leaderPatches = this.getPendingRunnerPatchesForLeader(eventLeaderTabId);
          const prevPatch = leaderPatches.get(snap.deviceId) ?? {};
          leaderPatches.set(snap.deviceId, {
            ...prevPatch,
            presence: {
              seq,
              online: Boolean(snap.online),
              ...(typeof snap.remoteControlEnabled === 'boolean'
                ? { remoteControlEnabled: snap.remoteControlEnabled }
                : {}),
              ...(typeof snap.busy === 'boolean' ? { busy: snap.busy } : {}),
            },
          });
        }
        this.cachedRunners = this.cachedRunners.map((r) =>
          r.deviceId === snap.deviceId
            ? {
                ...r,
                online: Boolean(snap.online),
                remoteControlEnabled:
                  typeof snap.remoteControlEnabled === 'boolean'
                    ? snap.remoteControlEnabled
                    : r.remoteControlEnabled,
                busy: typeof snap.busy === 'boolean' ? snap.busy : r.busy,
                rttMs: snap.online ? r.rttMs : null,
              }
            : r,
        );
      }
    } else if (ev.type === 'link-closed' && ev.data && typeof ev.data === 'object') {
      const closedDeviceId = (ev.data as { deviceId?: unknown }).deviceId;
      if (typeof closedDeviceId === 'string' && closedDeviceId) {
        const seq = ++this.cachedRunnersVersion;
        if (this.activeFullSyncCount > 0) {
          const leaderPatches = this.getPendingRunnerPatchesForLeader(eventLeaderTabId);
          const prevPatch = leaderPatches.get(closedDeviceId) ?? {};
          leaderPatches.set(closedDeviceId, { ...prevPatch, linkClosedSeq: seq });
        }
        this.cachedRunners = this.cachedRunners.map((r) =>
          r.deviceId === closedDeviceId ? { ...r, linked: false, rttMs: null } : r,
        );
      }
    } else if (ev.type === 'devices' && ev.data && typeof ev.data === 'object') {
      const snap = ev.data as {
        runners?: RunnerDevice[];
        directoryConfirmed?: boolean;
        directoryComplete?: boolean;
      };
      if (Array.isArray(snap.runners) && (snap.directoryConfirmed !== false || snap.runners.length > 0)) {
        const isCompleteDirectory =
          snap.directoryConfirmed !== false && snap.directoryComplete !== false;
        if (isCompleteDirectory) {
          this.cachedRunners = snap.runners.map((r) => ({ ...r }));
          this.cachedRunnersVersion += 1;
          this.cachedRunnersReplaceSeq += 1;
          if (eventLeaderTabId) {
            this.cachedRunnersReplaceSeqByLeader.set(
              eventLeaderTabId,
              this.cachedRunnersReplaceSeq,
            );
            this.pendingRunnerPatches.delete(eventLeaderTabId);
          } else {
            this.pendingRunnerPatches.clear();
          }
        } else if (snap.runners.length > 0) {
          const byId = new Map<string, RunnerDevice>(this.cachedRunners.map((r) => [r.deviceId, r]));
          const seq = ++this.cachedRunnersVersion;
          const leaderPatches =
            this.activeFullSyncCount > 0
              ? this.getPendingRunnerPatchesForLeader(eventLeaderTabId)
              : null;
          for (const runner of snap.runners) {
            byId.set(runner.deviceId, { ...runner });
            if (leaderPatches) {
              const prevPatch = leaderPatches.get(runner.deviceId) ?? {};
              leaderPatches.set(runner.deviceId, {
                ...prevPatch,
                snapshot: { seq, runner: { ...runner } },
              });
            }
          }
          this.cachedRunners = [...byId.values()];
        }
      }
    } else if (ev.type === 'device-config') {
      if (ev.data.snapshot) {
        this.mirroredDeviceConfigs.set(ev.data.deviceId, ev.data.snapshot);
        this.runnerMetaMemCache.set(ev.data.deviceId, ev.data.snapshot.meta);
      }
    } else if (ev.type === 'thread-live-state') {
      this.liveThreads.applySnapshot(ev.data);
    } else if (ev.type === 'thread-live-generation-cleared') {
      for (const threadId of ev.data.threadIds) this.liveThreads.dropGeneration(threadId);
    } else if (ev.type === 'pending-creations') {
      if (ev.data.senderTabId === this.tabLeader.tabId) {
        // Ignore echoed broadcasts of our own pending-creation updates so local `File` handles stay intact.
        return;
      }
      if (ev.data.snapshot) {
        this.mirroredPendingCreations = { ...ev.data.snapshot };
        this.pendingCreationsVersion += 1;
        this.pendingCreationsSnapshotSeq = this.pendingCreationsVersion;
        if (eventLeaderTabId) {
          this.pendingCreationsSnapshotSeqByLeader.set(
            eventLeaderTabId,
            this.pendingCreationsVersion,
          );
          this.pendingCreationOps.delete(eventLeaderTabId);
        } else {
          this.pendingCreationOps.clear();
        }
      } else if (ev.data.patch) {
        const next = { ...this.mirroredPendingCreations };
        const seq = ++this.pendingCreationsVersion;
        const leaderOps =
          this.activeFullSyncCount > 0
            ? this.getPendingCreationOpsForLeader(eventLeaderTabId)
            : null;
        for (const [id, entry] of Object.entries(ev.data.patch)) {
          if (leaderOps) {
            leaderOps.set(id, { seq, entry });
          }
          if (entry === null) delete next[id];
          else next[id] = entry;
        }
        this.mirroredPendingCreations = next;
      }
    } else if (ev.type === 'runner-renamed') {
      const seq = ++this.cachedRunnersVersion;
      if (this.activeFullSyncCount > 0) {
        const leaderPatches = this.getPendingRunnerPatchesForLeader(eventLeaderTabId);
        const prevPatch = leaderPatches.get(ev.data.deviceId) ?? {};
        leaderPatches.set(ev.data.deviceId, {
          ...prevPatch,
          renamed: { seq, name: ev.data.name },
        });
      }
      this.cachedRunners = this.cachedRunners.map((r) =>
        r.deviceId === ev.data.deviceId ? { ...r, name: ev.data.name } : r,
      );
    } else if (ev.type === 'runner-removed') {
      this.recentDeletes.set(ev.data.deviceId, ++this.deleteEpoch);
      const seq = ++this.cachedRunnersVersion;
      if (this.activeFullSyncCount > 0) {
        const leaderPatches = this.getPendingRunnerPatchesForLeader(eventLeaderTabId);
        const prevPatch = leaderPatches.get(ev.data.deviceId) ?? {};
        leaderPatches.set(ev.data.deviceId, { ...prevPatch, removedSeq: seq });
      }
      this.cachedRunners = this.cachedRunners.filter((r) => r.deviceId !== ev.data.deviceId);
      this.mirroredDeviceConfigs.delete(ev.data.deviceId);
      this.runnerMetaMemCache.delete(ev.data.deviceId);
      this.deviceConfigs.forgetDevice(ev.data.deviceId);
      this.purgeRunnerThreadCaches(ev.data.deviceId);
      this.aggregator.removeRunner(ev.data.deviceId);
    } else if (ev.type === 'user-prefs') {
      const currentScope = this.activeScope ?? this.getCurrentScope();
      if (!ev.data.scope || !currentScope || ev.data.scope !== currentScope) {
        return;
      }
      if (ev.data.scopePrefs !== undefined) {
        this.cachedScopePrefs = ev.data.scopePrefs ? { ...ev.data.scopePrefs } : null;
      }
      if (ev.data.executorPrefs) {
        const incoming = cloneExecutorComposerPrefs(ev.data.executorPrefs.prefs);
        const existing = this.cachedExecutorPrefs.get(ev.data.executorPrefs.deviceId);
        // Rolling upgrade guard: an older leader tab omits `supportsDirModel: true` and may
        // echo either an absent or stale non-empty `lastModelByDir` snapshot from IndexedDB.
        // Merge locally written per-directory entries on top so newer follower writes survive.
        if (ev.data.executorPrefs.supportsDirModel !== true && existing?.lastModelByDir) {
          const mergedByDir: Record<string, CachedComposerModelPref> = {
            ...(incoming.lastModelByDir ?? {}),
            ...cloneExecutorComposerPrefs(existing).lastModelByDir,
          };
          if (Object.keys(mergedByDir).length > 0) {
            incoming.lastModelByDir = mergedByDir;
          }
        }
        // Rolling upgrade guard: an older leader tab omits `supportsDirPermission: true` and
        // may echo an absent or stale permission snapshot from IndexedDB. Preserve locally
        // written permission fields on top so newer follower writes survive mixed-version rollouts.
        if (ev.data.executorPrefs.supportsDirPermission !== true && existing) {
          if (existing.lastPermissionMode !== undefined) {
            incoming.lastPermissionMode = existing.lastPermissionMode;
          }
          if (existing.lastPermissionModeByDir) {
            const mergedPermByDir: Record<string, string> = {
              ...(incoming.lastPermissionModeByDir ?? {}),
              ...cloneExecutorComposerPrefs(existing).lastPermissionModeByDir,
            };
            if (Object.keys(mergedPermByDir).length > 0) {
              incoming.lastPermissionModeByDir = mergedPermByDir;
            }
          }
        }
        this.cachedExecutorPrefs.set(ev.data.executorPrefs.deviceId, incoming);
      }
    } else if (ev.type === 'remote-push' && ev.data && typeof ev.data === 'object') {
      const push = ev.data as { deviceId: string; channel: string; payload: unknown };
      const liveSnap = this.liveThreads.applyRemotePush(push.deviceId, push.channel, push.payload);
      if (liveSnap) {
        this.emitLocal({ type: 'thread-live-state', data: liveSnap });
      }
      this.discardUnopenedTranscriptOnHistoryRemoval(push.deviceId, push.channel, push.payload);
      if (push.channel === 'local-db:messages:created' && push.payload && typeof push.payload === 'object') {
        const p = push.payload as { sessionId?: unknown; message?: unknown };
        if (typeof p.sessionId === 'string' && p.message && typeof p.message === 'object') {
          const threadKey = makeThreadKey(push.deviceId, p.sessionId);
          const existing = this.threadMessagesMemCache.get(threadKey);
          if (existing) {
            const msg = p.message as RawMessage;
            const prevList = unwrapMessages(existing.messages);
            const dup = prevList.some(
              (m) => (m.id && m.id === msg.id) || (m.clientId && m.clientId === msg.clientId),
            );
            const closed = replaceWithSettledRow(prevList, msg);
            if (closed) {
              this.setMemThreadMessages(threadKey, { ...existing, messages: closed });
            } else if (!dup) {
              this.setMemThreadMessages(threadKey, { ...existing, messages: [...prevList, msg] });
            }
          }
        }
      } else if (
        push.channel === 'local-db:sessions:patched' &&
        push.payload &&
        typeof push.payload === 'object'
      ) {
        const p = push.payload as { sessionId?: unknown; patch?: unknown };
        if (
          typeof p.sessionId === 'string' &&
          p.patch &&
          typeof p.patch === 'object' &&
          (p.patch as Record<string, unknown>).status === 'deleted'
        ) {
          const threadKey = makeThreadKey(push.deviceId, p.sessionId);
          this.aggregator.applyLocalThreadPatch(threadKey, { status: 'deleted' });
          this.purgeDeletedThreadCache(threadKey);
        }
      } else if (push.channel === 'usage:message-turn-cost') {
        const parsed = buildTurnCostAgentMetaPatch(push.payload);
        if (parsed) {
          const threadKey = makeThreadKey(push.deviceId, parsed.sessionId);
          const existing = this.threadMessagesMemCache.get(threadKey);
          if (existing) {
            const patched = applyTurnCostPatchToMessages(
              unwrapMessages(existing.messages),
              parsed.clientId,
              parsed.patch,
            );
            if (patched) {
              this.setMemThreadMessages(threadKey, { ...existing, messages: patched });
            }
          }
        }
      }
    } else if (
      ev.type === 'threads-changed' &&
      ev.data?.reason === 'delete' &&
      typeof ev.data.threadId === 'string'
    ) {
      this.aggregator.applyLocalThreadPatch(ev.data.threadId, { status: 'deleted' });
      this.purgeDeletedThreadCache(ev.data.threadId);
    }
    this.emitLocal(ev);
  }

  private async handleHubRpc(
    method: string,
    args: unknown[],
    ctx: RpcHandlerContext,
  ): Promise<unknown> {
    const startTerm = this.leadershipTerm;
    if (this.promotionPromise) {
      await this.promotionPromise;
    }
    if (this.tabLeader.getState() !== 'leader' || this.leadershipTerm !== startTerm) {
      throw Object.assign(new Error('Tab leader changed before dispatch'), {
        code: 'LEADER_CHANGED_BEFORE_DISPATCH',
        uncertainDelivery: false,
      });
    }
    if (ctx?.signal?.aborted) {
      throw Object.assign(new Error('Aborted'), {
        name: 'AbortError',
        code: 'ABORTED',
        uncertainDelivery: false,
      });
    }
    const isUnscopedAuthRpc = isUnscopedAuthRpcMethod(method);
    if (!isUnscopedAuthRpc && method !== 'listThreads') {
      const currentScope = this.activeScope ?? this.getCurrentScope();
      const hasMethodExplicitScope =
        (method === 'logoutScoped' && args.length >= 2) ||
        (method === 'subscribeThreadForPeer' && args.length >= 2) ||
        (method === 'deleteRunner' &&
          args[1] != null &&
          typeof args[1] === 'object' &&
          ((args[1] as { region?: unknown }).region === 'cn' ||
            (args[1] as { region?: unknown }).region === 'global') &&
          typeof (args[1] as { userId?: unknown }).userId === 'string') ||
        (method === 'rejoinDevice' &&
          args[0] != null &&
          typeof args[0] === 'object' &&
          ((args[0] as { region?: unknown }).region === 'cn' ||
            (args[0] as { region?: unknown }).region === 'global') &&
          typeof (args[0] as { userId?: unknown }).userId === 'string') ||
        (method === 'saveScopePrefs' &&
          typeof args[1] === 'string' &&
          args[1].trim().length > 0) ||
        (method === 'saveExecutorComposerPrefs' &&
          typeof args[2] === 'string' &&
          args[2].trim().length > 0);
      if (ctx?.hasAccountScope && ctx.accountScope !== currentScope) {
        throw Object.assign(new Error('Account scope changed before RPC dispatch'), {
          code: 'ACCOUNT_SCOPE_CHANGED',
          uncertainDelivery: false,
        });
      }
      if (
        this.tabHub.hasCrossedAccountBoundary() &&
        !ctx?.hasOriginAccountScope &&
        !hasMethodExplicitScope
      ) {
        throw Object.assign(new Error('Account scope changed before RPC dispatch'), {
          code: 'ACCOUNT_SCOPE_CHANGED',
          uncertainDelivery: false,
        });
      }
    }
    switch (method) {
      case 'getFullSyncState': {
        if (this.initPromise) {
          await this.initPromise.catch(() => undefined);
        }
        const payload: FullSyncStatePayload = {
          state: this.getStateSnapshot(),
          liveSnapshots: this.liveThreads.exportAll(),
          deviceConfigs: this.deviceConfigs.exportAllSnapshots(),
          pendingCreations: sanitizePendingCreationsForBroadcast(this.mirroredPendingCreations),
          cachedRunners: this.cachedRunners.map((r) => ({ ...r })),
          scopePrefs: this.cachedScopePrefs ? { ...this.cachedScopePrefs } : null,
          executorPrefs: [...this.cachedExecutorPrefs.entries()].map(([id, p]) => [
            id,
            cloneExecutorComposerPrefs(p),
          ]),
        };
        return payload;
      }
      case 'setRegion':
        return this.setRegion(
          args[0] as AuthRegion,
          args[1] as { skipSessionRestore?: boolean } | undefined,
        );
      case 'getDiagnosticsAuthContext':
        return this.getDiagnosticsAuthContext(args[0] as { forceRefresh?: boolean } | undefined);
      case 'getProviders':
        return this.getProviders();
      case 'startSocial':
        return this.startSocial(args[0] as SocialProvider);
      case 'discoverSso':
        return this.discoverSso(args[0] as string);
      case 'startSso':
        return this.startSso(
          args[0] as string,
          args[1] as string | undefined,
          args[2] as SsoDiscovery | undefined,
        );
      case 'getSsoStatus':
        return this.getSsoStatus(args[0] as string);
      case 'requestCode':
        return this.requestCode(
          args[0] as 'email' | 'phone',
          args[1] as string,
          args[2] as string | undefined,
        );
      case 'verifyCode':
        return this.verifyCode(args[0] as 'email' | 'phone', args[1] as string, args[2] as string);
      case 'selectAccount':
        return this.selectAccount(args[0] as string, args[1] as string);
      case 'requestSsoCode':
        return this.requestSsoCode(args[0] as string);
      case 'verifySsoCode':
        return this.verifySsoCode(args[0] as string, args[1] as string);
      case 'logoutScoped': {
        const expectedScope =
          typeof args[0] === 'string' && args[0].trim() ? args[0].trim() : null;
        const expectedInvalidationSig = typeof args[1] === 'string' ? args[1] : null;
        const currentScope = this.activeScope ?? this.getCurrentScope();
        const currentInvalidationSig =
          this.localCache.getPersistedInvalidationSignature(currentScope);
        if (
          expectedScope !== currentScope ||
          (expectedInvalidationSig !== null && expectedInvalidationSig !== currentInvalidationSig)
        ) {
          throw Object.assign(new Error('Account scope changed before RPC dispatch'), {
            code: 'ACCOUNT_SCOPE_CHANGED',
            uncertainDelivery: false,
          });
        }
        return this.logout();
      }
      case 'logout':
        if (this.tabHub.hasCrossedAccountBoundary()) {
          throw Object.assign(new Error('Account scope changed before RPC dispatch'), {
            code: 'ACCOUNT_SCOPE_CHANGED',
            uncertainDelivery: false,
          });
        }
        return this.logout();
      case 'listThreads': {
        const hasExpectedScope = args.length >= 6;
        const expectedScope =
          typeof args[5] === 'string' && args[5].trim() ? args[5].trim() : null;
        const currentLeaderScope = () => this.activeScope ?? this.getCurrentScope();
        const isUnverifiedLegacyAfterBoundary = () =>
          !hasExpectedScope && this.tabHub.hasCrossedAccountBoundary();
        const isScopeMismatch = () =>
          hasExpectedScope && currentLeaderScope() !== expectedScope;
        const buildLegacyScopeError = () =>
          Object.assign(new Error(translateRuntime('runtime.errSessionExpired')), {
            code: 'ACCOUNT_SCOPE_CHANGED',
            uncertainDelivery: false,
          });
        const buildLeaderScopeReset = (): ThreadsResponse => ({
          threads: [],
          buddies: [],
          counts: { total: 0, running: 0, needsYou: 0 },
          runners: [],
          errors: [],
          unhealthyRunners: [],
          directoryConfirmed: false,
          directoryComplete: false,
          runnersUnresolved: true,
          cancelled: true,
          cancelledByScopeReset: true,
          authoritative: false,
        });
        if (isUnverifiedLegacyAfterBoundary()) {
          throw buildLegacyScopeError();
        }
        if (isScopeMismatch()) {
          return buildLeaderScopeReset();
        }
        const res = await this.listThreadsForCaller(
          args[0] as 'active' | 'archived' | undefined,
          args[1] as number | undefined,
          args[2] as string | null | undefined,
          args[3] as boolean | undefined,
          ctx.fromTabId,
          args[4] as readonly string[] | null | undefined,
        );
        if (isUnverifiedLegacyAfterBoundary()) {
          throw buildLegacyScopeError();
        }
        if (isScopeMismatch()) {
          return buildLeaderScopeReset();
        }
        if (
          res.cancelled &&
          !res.cancelledByScopeReset &&
          (ctx?.signal?.aborted ||
            this.tabLeader.getState() !== 'leader' ||
            this.leadershipTerm !== startTerm)
        ) {
          throw Object.assign(new Error('Tab leader changed while request was in flight'), {
            code: 'LEADER_CHANGED',
            uncertainDelivery: false,
          });
        }
        return { ...res, accountScope: currentLeaderScope() };
      }
      case 'createThread':
        return this.createThread(args[0] as CreateThreadPayload);
      case 'getThreadMessages':
        return this.getThreadMessagesForCaller(
          args[0] as string,
          args[1] as number | undefined,
          ctx.fromTabId,
        );
      case 'loadOlderThreadMessages':
        return this.loadOlderThreadMessages(
          args[0] as string,
          (args[1] ?? {}) as Parameters<BrowserNaraRuntime['loadOlderThreadMessages']>[1],
        );
      case 'loadThreadWorkDetails': {
        const rpcOpts = args[2] as { after?: string } | undefined;
        return this.loadThreadWorkDetails(args[0] as string, args[1] as HistoryWorkReference, {
          signal: ctx.signal,
          ...(rpcOpts?.after ? { after: rpcOpts.after } : {}),
        });
      }
      case 'getThreadInputProjection':
        return this.getThreadInputProjection(args[0] as string);
      case 'getThreadModelSwitchIntent':
        return this.getThreadModelSwitchIntent(args[0] as string);
      case 'switchThreadModel':
        return this.switchThreadModel(
          args[0] as string,
          args[1] as SwitchThreadModelPayload,
          args[2] as {
            current?: ThreadModelRoute;
            pendingIntent?: ThreadModelSwitchIntent | null;
          } | undefined,
        );
      case 'setThreadPermissionMode':
        return this.setThreadPermissionMode(args[0] as string, args[1] as string);
      case 'subscribeThreadForPeer': {
        const threadId = args[0] as string;
        const hasExpectedScope = args.length >= 2;
        const expectedScope = hasExpectedScope ? ((args[1] as string | null) ?? null) : undefined;
        const currentScope = this.activeScope ?? this.getCurrentScope();
        if (
          (hasExpectedScope && expectedScope !== currentScope) ||
          (!hasExpectedScope && this.tabHub.hasCrossedAccountBoundary())
        ) {
          throw Object.assign(new Error('Account scope changed before thread subscription'), {
            code: 'ACCOUNT_SCOPE_CHANGED',
            uncertainDelivery: false,
          });
        }
        const startGen = this.scopeGeneration;
        const startSubTerm = this.leadershipTerm;
        const classifyInFlightChange = (): Error | null => {
          if (this.scopeGeneration !== startGen) {
            return Object.assign(new Error('Account scope changed during thread subscription'), {
              code: 'ACCOUNT_SCOPE_CHANGED',
              uncertainDelivery: false,
            });
          }
          if (this.tabLeader.getState() !== 'leader' || this.leadershipTerm !== startSubTerm) {
            return Object.assign(new Error('Tab leader changed while request was in flight'), {
              code: 'LEADER_CHANGED',
              uncertainDelivery: false,
            });
          }
          if (ctx?.signal?.aborted) {
            return Object.assign(new Error('Aborted'), {
              name: 'AbortError',
              code: 'ABORTED',
              uncertainDelivery: false,
            });
          }
          return null;
        };
        this.creationOnlySubscriptions.delete(threadId);
        try {
          await this.subscribeThreadRemoteDeduped(threadId);
        } catch (err) {
          const transitionErr = classifyInFlightChange();
          if (transitionErr) {
            throw transitionErr;
          }
          throw err;
        }
        const transitionErr = classifyInFlightChange();
        if (transitionErr) {
          throw transitionErr;
        }
        return {
          liveSnapshot: this.liveThreads.getSnapshot(threadId),
          accountScope: currentScope,
        };
      }
      case 'unsubscribeOrphanThread': {
        const threadId = args[0] as string;
        if (this.creationOnlySubscriptions.delete(threadId) && !this.tabHub.isThreadSubscribed(threadId)) {
          this.confirmedThreadSubscriptions.delete(threadId);
          this.validatedOlderAnchors.delete(threadId);
          this.pendingOfflineRevalidations.delete(threadId);
          this.dropLiveGeneration(threadId);
          const parsed = parseThreadKey(threadId);
          if (parsed) {
            await this.controller
              .unsubscribe(parsed.executorId, [`session:${parsed.sessionId}` as Topic])
              .catch(() => undefined);
          }
        }
        return null;
      }
      case 'sendMessage':
        return this.sendMessage(
          args[0] as string,
          args[1] as string,
          args[2] as 'send' | 'steer' | 'enqueue' | undefined,
          args[3] as readonly NaraSerializedAttachment[] | undefined,
          args[4] as { clientId?: string; uiLanguage?: string | null } | undefined,
        );
      case 'uploadAttachment':
        return this.controller.uploadAttachment(args[0] as string, args[1] as File, {
          signal: ctx.signal,
          onProgress: ctx.onProgress,
        });
      case 'discardUploadedAttachment':
        return this.discardUploadedAttachment(args[0] as { path: string });
      case 'fetchRemoteMediaBlob':
      case 'fetchRemoteMediaBlobBounded': {
        const res = await this.controller.fetchRemoteMedia(
          args[0] as string,
          args[1] as string,
          {
            ...(args[2] as {
              thumbnail?: boolean;
              sha256?: string;
              cacheVersion?: string;
              maxBytes?: number;
              requireBoundedPreflight?: boolean;
            } | undefined),
            signal: ctx.signal,
          },
        );
        try {
          const fetched = await fetch(res.url, { signal: ctx.signal });
          if (!fetched.ok) {
            throw new Error(`Failed to fetch remote media (${fetched.status})`);
          }
          const blob = await fetched.blob();
          return { blob, mimeType: res.mimeType, size: res.size };
        } finally {
          res.revoke?.();
        }
      }
      case 'abortThread':
        return this.abortThread(args[0] as string);
      case 'resumeThreadQueue':
        return this.resumeThreadQueue(args[0] as string);
      case 'retryThreadInputError':
        return this.retryThreadInputError(args[0] as string, args[1] as string | null | undefined);
      case 'clearThreadInputError':
        return this.clearThreadInputError(args[0] as string);
      case 'cancelThreadAutoContinue':
        return this.cancelThreadAutoContinue(args[0] as string);
      case 'removeQueuedInput':
        return this.removeQueuedInput(args[0] as string, args[1] as string);
      case 'moveQueuedInput':
        return this.moveQueuedInput(
          args[0] as string,
          args[1] as string,
          args[2] as string,
          args[3] as QueuedInputMoveDirection,
        );
      case 'mutateUnsentInput':
        return this.mutateUnsentInput(args[0] as string, args[1] as UnsentInputMutation);
      case 'withdrawQueuedInput':
        return this.withdrawQueuedInput(
          args[0] as string,
          args[1] as string,
          args[2] as { hadEditLock?: boolean } | undefined,
        );
      case 'getQueuedInputReceipt':
        return this.getQueuedInputReceipt(
          args[0] as string,
          args[1] as string,
          args[2] as { hadEditLock?: boolean; sinceTimestamp?: number } | undefined,
        );
      case 'setQueuedInputEditLock':
        return this.setQueuedInputEditLock(args[0] as string, args[1] as string, args[2] as boolean);
      case 'steerQueuedInput':
        return this.steerQueuedInput(
          args[0] as string,
          args[1] as {
            clientId: string;
            text: string;
            files?: readonly NaraSerializedAttachment[];
            slashCommandRanges?: readonly SlashCommandRange[];
            uiLanguage?: string | null;
          },
        );
      case 'archiveThread':
        return this.archiveThread(
          args[0] as string,
          args[1] as 'active' | 'archived' | undefined,
          args[2] as { discardWorktreeChanges?: true } | undefined,
        );
      case 'patchThreadMeta':
        return this.patchThreadMeta(args[0] as string, args[1] as ThreadMetaPatch);
      case 'deleteThread':
        return this.deleteThread(
          args[0] as string,
          args[1] as { deleteTarget?: SessionDeleteTarget } | undefined,
        );
      case 'forkThread':
        return this.forkThread(
          args[0] as string,
          args[1] as { messageClientId?: string; requestId?: string } | undefined,
        );
      case 'deleteMessage':
        return this.deleteMessage(args[0] as string, args[1] as string);
      case 'listOrcaWorkers':
        return this.listOrcaWorkers(args[0] as string);
      case 'getOrcaLeadByWorkerThread':
        return this.getOrcaLeadByWorkerThread(args[0] as string);
      case 'readProviderUsage':
        return this.readProviderUsage(args[0] as string, ctx.signal);
      case 'readUsageOverview':
        return this.readUsageOverview(args[0] as string, ctx.signal);
      case 'manageDevice':
        return this.manageDevice(args[0] as string, args[1] as DeviceManageCommand);
      case 'getOrcaCollaborationSettings':
        return this.getOrcaCollaborationSettings(args[0] as string);
      case 'getOrcaCollabPolicy':
        return this.getOrcaCollabPolicy(
          args[0] as string,
          args[1] as 'project' | 'dialogue',
          args[2] as string | null | undefined,
        );
      case 'listOrcaExecutionDevices':
        return this.listOrcaExecutionDevices(args[0] as string);
      case 'readOrcaWorkerProjectSupport':
        return this.readOrcaWorkerProjectSupport(args[0] as string);
      case 'getOrcaWorkerProjectContext':
        return this.getOrcaWorkerProjectContext(args[0] as string);
      case 'probeOrcaWorkerProject':
        return this.probeOrcaWorkerProject(args[0] as string, args[1] as string);
      case 'enableOrcaTeam':
        return this.enableOrcaTeam(args[0] as string, args[1] as OrcaEnableTeamOptions);
      case 'disableOrcaTeam':
        return this.disableOrcaTeam(args[0] as string);
      case 'createOrcaWorker':
        return this.createOrcaWorker(args[0] as string, args[1] as OrcaCreateWorkerOptions);
      case 'switchOrcaWorkerFocus':
        return this.switchOrcaWorkerFocus(args[0] as string, args[1] as string);
      case 'acknowledgeOrcaWorkerDone':
        return this.acknowledgeOrcaWorkerDone(args[0] as string, args[1] as string);
      case 'updateOrcaWorker':
        return this.updateOrcaWorker(
          args[0] as string,
          args[1] as string,
          args[2] as OrcaUpdateWorkerOptions,
        );
      case 'archiveOrcaWorker':
        return this.archiveOrcaWorker(args[0] as string, args[1] as string);
      case 'listBackgroundCommands':
        return this.listBackgroundCommands(args[0] as string);
      case 'readBackgroundCommandOutput':
        return this.readBackgroundCommandOutput(args[0] as string, args[1] as string);
      case 'stopBackgroundCommand':
        return this.stopBackgroundCommand(args[0] as string, args[1] as string);
      case 'getMessagesAroundClientId':
        return this.getMessagesAroundClientId(
          args[0] as string,
          args[1] as string,
          args[2] as number | undefined,
        );
      case 'regenerateThreadTitle':
        return this.regenerateThreadTitle(args[0] as string);
      case 'getWorktreeRemovalPreview':
        return this.getWorktreeRemovalPreview(args[0] as string);
      case 'getThreadPrStatus':
        return this.getThreadPrStatus(
          args[0] as string,
          Array.isArray(args[1]) ? (args[1] as string[]) : [],
          ctx.signal,
        );
      case 'getPrDetails':
        return this.getPrDetails(
          args[0] as string,
          args[1] as PrIdentity,
          Array.isArray(args[2]) ? (args[2] as PrDetailKind[]) : [],
          args[3] === true,
          typeof args[4] === 'string' ? args[4] : null,
        );
      case 'executeTaskTags':
        return this.executeTaskTags(args[0] as string, args[1] as TaskTagRequest);
      case 'moveThreadToProject':
        return this.moveThreadToProject(args[0] as string, args[1] as string | null);
      case 'getRunnerProjects':
        return this.getRunnerProjects(args[0] as string);
      case 'invokeSharedTaskHost':
        return this.invokeSharedTaskHost(args[0] as string, args[1] as SharedTaskHostCommand);
      case 'remoteDesktopRequest':
        return this.remoteDesktopRequest(args[0] as string, args[1] as RemoteDesktopRequest);
      case 'remoteDesktopIce':
        return this.remoteDesktopIce(args[0] as string);
      case 'navigateDeviceSettings': {
        const target = parseSettingsNavigationTarget(args[0]);
        if (!target) throw new Error('Invalid settings target');
        return this.navigateDeviceSettings(target);
      }
      case 'listSchedules':
        return this.listSchedules(
          args[0] as boolean | undefined,
          args[1] as readonly string[] | null | undefined,
        );
      case 'getSchedule':
        return this.getSchedule(args[0] as string);
      case 'getScheduleInflightCount':
        return this.getScheduleInflightCount(args[0] as string);
      case 'listScheduleRuns':
        return this.listScheduleRuns(args[0] as string, args[1] as number | undefined);
      case 'pauseSchedule':
        return this.pauseSchedule(args[0] as string);
      case 'callAnswerPlugin':
        return this.callAnswerPlugin(args[0] as string, args[1] as RichCallRequest, args[2] as string);
      case 'resumeSchedule':
        return this.resumeSchedule(args[0] as string);
      case 'runScheduleNow':
        return this.runScheduleNow(args[0] as string);
      case 'deleteSchedule':
        return this.deleteSchedule(
          args[0] as string,
          args[1] as
            | {
                source?: string | null;
                workingDir?: string | null;
                projectConfigId?: string | null;
              }
            | undefined,
        );
      case 'markScheduleRunsRead':
        return this.markScheduleRunsRead(args[0] as string);
      case 'clearThreadAttention':
        return this.clearThreadAttention(args[0] as string);
      case 'listRunners':
        return this.listRunners();
      case 'renameRunner':
        return this.renameRunner(args[0] as string, args[1] as string);
      case 'deleteRunner': {
        const scopeArg = args[1] as { region?: unknown; userId?: unknown } | null | undefined;
        if (
          !scopeArg ||
          (scopeArg.region !== 'cn' && scopeArg.region !== 'global') ||
          typeof scopeArg.userId !== 'string'
        ) {
          throw Object.assign(new Error('Delete request is missing its account'), { code: 'INVALID_PARAMS' });
        }
        return this.deleteRunner(args[0] as string, {
          region: scopeArg.region,
          userId: scopeArg.userId,
        });
      }
      case 'rejoinDevice': {
        const scopeArg = args[0];
        const expectedScope =
          scopeArg &&
          typeof scopeArg === 'object' &&
          ((scopeArg as { region?: unknown }).region === 'cn' ||
            (scopeArg as { region?: unknown }).region === 'global') &&
          typeof (scopeArg as { userId?: unknown }).userId === 'string'
            ? {
                region: (scopeArg as { region: AuthRegion }).region,
                userId: (scopeArg as { userId: string }).userId,
              }
            : undefined;
        return this.rejoinDevice(expectedScope, { signal: ctx?.signal });
      }
      case 'getRunnerMeta':
        return this.getRunnerMeta(args[0] as string, args[1] as { onlyStale?: boolean } | undefined);
      case 'getRunnerWorkdirs':
        return this.getRunnerWorkdirs(args[0] as string);
      case 'getRunnerProjectAliases':
        return this.getRunnerProjectAliases(args[0] as string);
      case 'getRunnerProjectCatalog':
        return this.getRunnerProjectCatalog(args[0] as string);
      case 'saveRunnerProject':
        return this.saveRunnerProject(args[0] as string, args[1] as SaveRunnerProjectInput);
      case 'removeRunnerProject':
        return this.removeRunnerProject(args[0] as string, args[1] as string);
      case 'listRunnerDirectory':
        return this.listRunnerDirectory(args[0] as string, args[1] as string);
      case 'createRunnerDirectory':
        return this.createRunnerDirectory(args[0] as string, args[1] as string);
      case 'getRunnerProjectIconImage':
        return this.getRunnerProjectIconImage(args[0] as string, args[1] as string);
      case 'getRunnerProjectOrder':
        return this.getRunnerProjectOrder(args[0] as string);
      case 'getRunnerRemoteCatalogs':
        return this.getRunnerRemoteCatalogs(args[0] as string);
      case 'listSlashCommands':
        return this.listSlashCommands(args[0] as ListSlashCommandsParams);
      case 'refreshRunnerPluginsForPicker':
        return this.refreshRunnerPluginsForPicker(args[0] as string);
      case 'refreshRunnerPluginsIfStale':
        return this.refreshRunnerPluginsIfStale(args[0] as string, args[1] as number | undefined);
      case 'resolveInteraction':
        return this.resolveInteraction(args[0] as string, args[1] as string, args[2]);
      case 'publishPendingCreationsPatch': {
        const patch = args[0] as Record<string, PendingThreadCreation | null>;
        const senderTabId = (args[1] as string) || ctx.fromTabId;
        this.applyPendingCreationPatchOnLeader(patch, senderTabId);
        return { ok: true };
      }
      case 'saveScopePrefs':
        await this.saveScopePrefs(
          args[0] as ScopePrefsPatch,
          args[1] as string | null | undefined,
        );
        return { ok: true };
      case 'saveExecutorComposerPrefs':
        await this.saveExecutorComposerPrefs(
          args[0] as string,
          args[1] as ExecutorComposerPrefsPatch,
          args[2] as string | null | undefined,
        );
        return { ok: true, supportsDirModel: true, supportsDirPermission: true };
      default:
        throw Object.assign(new Error(`Unknown cross-tab RPC method: ${method}`), {
          code: 'UNKNOWN_RPC',
        });
    }
  }

  private scopeActivationSeq = 0;
  private pendingScopeActivation: {
    scope: string | null;
    seq: number;
    promise: Promise<boolean>;
  } | null = null;
  private mediaScopeGeneration = 0;
  private activeMediaScope: string | null = null;
  private readonly followerThumbInFlight = new Map<
    string,
    {
      scopeGen: number;
      controller: AbortController;
      consumers: number;
      settledHandle: { cloneLease: () => AcquiredRemoteMediaEntry; releaseBase: () => void } | null;
      promise: Promise<{ cloneLease: () => AcquiredRemoteMediaEntry; releaseBase: () => void } | null>;
    }
  >();

  /**
   * Synchronously invalidates cross-account media caches and in-flight follower thumbnail RPCs.
   * Called before any `await` on scope switch so a newly published auth event can never read the
   * previous account's thumbnail/video blobs during IndexedDB flush.
   */
  private clearMediaCaches(): void {
    this.mediaScopeGeneration += 1;
    for (const flight of this.followerThumbInFlight.values()) {
      flight.controller.abort(new DOMException('Scope cleared', 'AbortError'));
      if (flight.settledHandle) {
        const handle = flight.settledHandle;
        flight.settledHandle = null;
        handle.releaseBase();
      }
    }
    this.followerThumbInFlight.clear();
    remoteMediaCache.clear();
    remoteVideoCache.clear();
    sentMediaPreviewCache.clear();
  }

  private clearMemoryCaches(opts?: { preserveMediaCaches?: boolean }): void {
    if (!opts?.preserveMediaCaches) {
      this.scopeActivationSeq += 1;
      this.pendingScopeActivation = null;
      this.activeMediaScope = null;
      this.clearMediaCaches();
    }
    this.usageProviderLists.clear();
    this.usageProviderListGen.clear();
    this.confirmedThreadSubscriptions.clear();
    this.creationOnlySubscriptions.clear();
    this.hydratedStatuses.clear();
    this.cachedRunners = [];
    this.cachedRunnersVersion += 1;
    this.pendingRunnerPatches.clear();
    this.mirroredDeviceConfigs.clear();
    this.mirroredPendingCreations = {};
    this.pendingCreationsVersion += 1;
    this.pendingCreationOps.clear();
    this.liveThreads.clear();
    this.recentRenames.clear();
    this.schedulesCacheByDevice.clear();
    this.inFlightListSchedules.clear();
    this.runnerMetaMemCache.clear();
    this.runnerMetaLiveVersion.clear();
    this.deviceConfigs.clear();
    this.threadMessagesMemCache.clear();
    this.threadMessagesLiveVersion.clear();
    this.resetThreadPrefetchState();
    this.threadMessagesFetchSeq.clear();
    this.threadHistoryGeneration.clear();
    this.historyViewUnsupportedExecutors.clear();
    this.workDetailsCache.clear();
    this.generatedImageRecoveryAt.clear();
    this.validatedOlderAnchors.clear();
    this.inFlightOlderRevalidations.clear();
    this.pendingOfflineRevalidations.clear();
    this.sessionModelPatchVersion.clear();
    this.sessionModelMutationSeq.clear();
    this.sessionModelFieldVersions.clear();
    this.activeThreadOps.clear();
    this.inFlightFetchCount.clear();
    this.inFlightPushedMessages.clear();
    this.inFlightTurnCostPatches.clear();
    this.inFlightHistoryWorkPatches.clear();
    this.lastPersistedSnapshotFp.clear();
    this.lastPersistedRunnerMetaFp.clear();
    this.lastPersistedThreadMessagesFp.clear();
    this.cachedScopePrefs = null;
    this.scopePrefsTouched = false;
    this.cachedExecutorPrefs.clear();
    this.executorPrefsTouched.clear();
  }

  private wasRestoredScopeInvalidated(scope: string | null): boolean {
    if (this.invalidatedAllDuringRestore) return true;
    if (!scope) return false;
    if (this.invalidatedDuringRestore.has(scope)) return true;
    if (
      this.restoreInvalidationSnapshot &&
      this.localCache.wasScopeInvalidatedSince(scope, this.restoreInvalidationSnapshot)
    ) {
      return true;
    }
    return false;
  }

  private getCurrentScope(): string | null {
    if (this.mirroredAppState) {
      return resolveAuthCacheScope(this.mirroredAppState.auth);
    }
    return resolveAuthCacheScope(this.auth.getState());
  }

  private beginThreadOp(threadId: string): void {
    this.activeThreadOps.set(threadId, (this.activeThreadOps.get(threadId) ?? 0) + 1);
  }

  private endThreadOp(threadId: string): void {
    const next = (this.activeThreadOps.get(threadId) ?? 0) - 1;
    if (next <= 0) {
      this.activeThreadOps.delete(threadId);
      if (!this.threadMessagesMemCache.has(threadId)) {
        this.threadMessagesLiveVersion.delete(threadId);
        this.threadMessagesFetchSeq.delete(threadId);
        this.threadHistoryGeneration.delete(threadId);
        this.lastPersistedThreadMessagesFp.delete(threadId);
      }
    } else {
      this.activeThreadOps.set(threadId, next);
    }
  }

  private setMemThreadMessages(threadId: string, data: ThreadMessagesResponse): void {
    const bounded = boundThreadMessagesResponse(data, DEFAULT_MAX_MESSAGES_PER_THREAD);
    // Maintain bounded LRU order using Map insertion order.
    if (this.threadMessagesMemCache.has(threadId)) {
      this.threadMessagesMemCache.delete(threadId);
    }
    this.threadMessagesMemCache.set(threadId, bounded);
    while (this.threadMessagesMemCache.size > DEFAULT_MAX_THREAD_MESSAGES) {
      const oldestKey = this.threadMessagesMemCache.keys().next().value;
      if (!oldestKey) break;
      this.evictMemThreadMessages(oldestKey);
    }
  }

  private evictMemThreadMessages(threadId: string): void {
    this.threadMessagesMemCache.delete(threadId);
    this.speculativeThreadKeys.delete(threadId);
    if (!this.activeThreadOps.has(threadId)) {
      this.threadMessagesLiveVersion.delete(threadId);
      this.threadMessagesFetchSeq.delete(threadId);
      this.threadHistoryGeneration.delete(threadId);
      this.lastPersistedThreadMessagesFp.delete(threadId);
    }
  }

  /**
   * Stores a prefetched transcript, making room only among other never-opened prefetches: at
   * most `THREAD_PREFETCH_MAX_SPECULATIVE` of the LRU slots go to guesses, and a transcript the
   * user opened is never evicted for one. Returns false when there was no room.
   */
  private setSpeculativeThreadMessages(threadId: string, data: ThreadMessagesResponse): boolean {
    for (const key of [...this.speculativeThreadKeys]) {
      if (!this.threadMessagesMemCache.has(key)) this.speculativeThreadKeys.delete(key);
    }
    while (
      this.speculativeThreadKeys.size >= THREAD_PREFETCH_MAX_SPECULATIVE ||
      (this.speculativeThreadKeys.size > 0 &&
        this.threadMessagesMemCache.size >= DEFAULT_MAX_THREAD_MESSAGES)
    ) {
      const oldestKey = this.speculativeThreadKeys.values().next().value;
      if (oldestKey === undefined) break;
      this.evictMemThreadMessages(oldestKey);
    }
    if (this.threadMessagesMemCache.size >= DEFAULT_MAX_THREAD_MESSAGES) return false;
    this.setMemThreadMessages(threadId, data);
    this.speculativeThreadKeys.add(threadId);
    return true;
  }

  private discardUnopenedTranscripts(): void {
    this.localTranscriptReadEpoch += 1;
    for (const key of [...this.speculativeThreadKeys]) {
      this.evictMemThreadMessages(key);
    }
  }

  /**
   * A follower leaves deletions and history clears to the leader, which applies them to
   * IndexedDB. A transcript this tab only prefetched (or is still reading) predates that
   * change, so drop it rather than show the removed messages when the thread is opened.
   */
  private discardUnopenedTranscriptOnHistoryRemoval(
    deviceId: string,
    channel: string,
    payload: unknown,
  ): void {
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
    if (this.speculativeThreadKeys.has(threadKey)) this.evictMemThreadMessages(threadKey);
    if (this.inFlightLocalTranscriptReads.has(threadKey)) {
      this.threadMessagesLiveVersion.set(
        threadKey,
        (this.threadMessagesLiveVersion.get(threadKey) ?? 0) + 1,
      );
    }
  }

  private resetThreadPrefetchState(): void {
    this.cancelRecentThreadWarmup?.();
    this.cancelRecentThreadWarmup = null;
    // Reads still in flight belong to the previous scope; their generation check discards them.
    this.inFlightLocalTranscriptReads.clear();
    for (const waiter of this.queuedThreadPrefetches.values()) waiter.resolve(false);
    this.queuedThreadPrefetches.clear();
    this.speculativeThreadKeys.clear();
  }

  /**
   * Once the cached thread list is in place, warms the transcripts of the most recently active
   * threads at an idle moment so the first switch after startup is instant too.
   */
  private scheduleRecentThreadWarmup(
    scope: string,
    gen: number,
    threads: ThreadsResponse['threads'],
  ): void {
    this.cancelRecentThreadWarmup?.();
    this.cancelRecentThreadWarmup = null;
    const recency = (t: ThreadsResponse['threads'][number]) => t.updatedAt || t.createdAt || 0;
    const targets = [...threads]
      .sort((a, b) => recency(b) - recency(a))
      .slice(0, THREAD_PREFETCH_WARMUP_COUNT)
      .map((t) => t.id);
    if (targets.length === 0) return;
    const run = () => {
      this.cancelRecentThreadWarmup = null;
      if (this.disposed || this.scopeGeneration !== gen || this.activeScope !== scope) return;
      // A tab restored in the background has nobody about to switch threads.
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
      for (const threadId of targets) void this.prefetchThreadMessages(threadId);
    };
    if (typeof requestIdleCallback === 'function' && typeof cancelIdleCallback === 'function') {
      const handle = requestIdleCallback(run, { timeout: THREAD_PREFETCH_WARMUP_IDLE_TIMEOUT_MS });
      this.cancelRecentThreadWarmup = () => cancelIdleCallback(handle);
    } else {
      const timer = setTimeout(run, THREAD_PREFETCH_WARMUP_FALLBACK_DELAY_MS);
      this.cancelRecentThreadWarmup = () => clearTimeout(timer);
    }
  }

  private persistThreadMessagesIfChanged(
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
          this.scopeGeneration === startGen &&
          this.activeScope === scope &&
          this.threadMessagesMemCache.has(threadId)
        ) {
          this.lastPersistedThreadMessagesFp.set(threadId, nextFp);
        }
      };
      this.localCache.scheduleThreadMessagesWrite(
        scope,
        threadId,
        bounded,
        opts?.immediate ? 0 : undefined,
        onCommitted,
      );
    };

    if (this.lastPersistedThreadMessagesFp.get(threadId) === nextFp) {
      void this.localCache.touchThreadAccess(scope, threadId).then((exists) => {
        if (
          !exists &&
          this.scopeGeneration === startGen &&
          this.activeScope === scope &&
          this.threadMessagesMemCache.has(threadId)
        ) {
          // Another tab evicted this transcript from IndexedDB: clear fingerprint and re-persist.
          this.lastPersistedThreadMessagesFp.delete(threadId);
          scheduleWrite();
        }
      });
      return;
    }
    scheduleWrite();
  }

  private activateScope(scope: string | null): Promise<boolean> {
    if (
      this.pendingScopeActivation &&
      this.pendingScopeActivation.scope === scope &&
      this.pendingScopeActivation.seq === this.scopeActivationSeq &&
      this.activeMediaScope === scope
    ) {
      return this.pendingScopeActivation.promise;
    }
    const activationSeq = ++this.scopeActivationSeq;
    if (scope !== this.activeMediaScope) {
      this.activeMediaScope = scope;
      this.clearMediaCaches();
    }
    const prevScope = this.activeScope;
    const alreadyActiveWithHydration =
      scope === prevScope && (scope === null || this.hydrationPromise !== null);
    let gen = this.scopeGeneration;
    if (!alreadyActiveWithHydration) {
      const switchingFromPrev = Boolean(prevScope && prevScope !== scope);
      if (switchingFromPrev) {
        this.releaseAllLeaderConfigRetainers();
        this.inFlightListThreads.clear();
        this.aggregator.clear();
      }
      this.scopeGeneration += 1;
      gen = this.scopeGeneration;
      this.activeScope = scope;
      if (switchingFromPrev) {
        this.tabHub.clearAccountScopedSubscriptions();
      }
      this.activeScopeModelNameGens = scope
        ? { scope, gens: readModelNameInvalidationGenerations(scope) }
        : null;
      this.hydrationPromise = null;
      this.clearMemoryCaches({ preserveMediaCaches: true });
    }
    const startRunnersReplaceSeq = this.cachedRunnersReplaceSeq;
    const startDeleteEpoch = this.deleteEpoch;
    const run = (async (): Promise<boolean> => {
      try {
        if (alreadyActiveWithHydration) {
          await this.hydrationPromise;
          return this.scopeActivationSeq === activationSeq;
        }
        if (prevScope && prevScope !== scope) {
          await this.localCache.flushPendingWrites(prevScope);
          if (this.scopeActivationSeq !== activationSeq) {
            return false;
          }
        }
        if (!scope) {
          return true;
        }
        const promise = this.hydrateFromLocalCache(
          scope,
          gen,
          startRunnersReplaceSeq,
          startDeleteEpoch,
        );
        this.hydrationPromise = promise;
        await promise;
        return this.scopeActivationSeq === activationSeq;
      } finally {
        if (this.pendingScopeActivation?.seq === activationSeq) {
          this.pendingScopeActivation = null;
        }
      }
    })();
    this.pendingScopeActivation = { scope, seq: activationSeq, promise: run };
    return run;
  }

  private async hydrateFromLocalCache(
    scope: string,
    gen: number,
    startRunnersReplaceSeq = this.cachedRunnersReplaceSeq,
    startDeleteEpoch = this.deleteEpoch,
  ): Promise<void> {
    try {
      const [activeSnap, archivedSnap, allRunnerMeta, allUserPrefs] = await Promise.all([
        this.localCache.getThreadsSnapshot(scope, 'active'),
        this.localCache.getThreadsSnapshot(scope, 'archived'),
        this.localCache.getAllRunnerMeta(scope),
        this.localCache.getAllUserPrefs(scope),
      ]);
      if (this.scopeGeneration !== gen || this.activeScope !== scope) return;

      let hydratedAny = false;

      for (const pref of allUserPrefs) {
        if (pref.kind === 'scope' && pref.scopePrefs && !this.scopePrefsTouched) {
          this.cachedScopePrefs = { ...pref.scopePrefs };
          hydratedAny = true;
        } else if (
          pref.kind === 'executor' &&
          pref.deviceId &&
          pref.executorPrefs &&
          !this.executorPrefsTouched.has(pref.deviceId)
        ) {
          this.cachedExecutorPrefs.set(pref.deviceId, cloneExecutorComposerPrefs(pref.executorPrefs));
          hydratedAny = true;
        }
      }

      if (activeSnap) {
        this.hydratedStatuses.add('active');
        this.lastPersistedSnapshotFp.set(
          `${scope}::active`,
          computeThreadsSnapshotFingerprint(activeSnap.data),
        );
      }
      if (archivedSnap) {
        this.hydratedStatuses.add('archived');
        this.lastPersistedSnapshotFp.set(
          `${scope}::archived`,
          computeThreadsSnapshotFingerprint(archivedSnap.data),
        );
      }

      const isRecentlyDeletedDevice = (deviceId: string | null | undefined): boolean =>
        Boolean(deviceId && (this.recentDeletes.get(deviceId) ?? 0) > startDeleteEpoch);

      for (const entry of allRunnerMeta) {
        if (isRecentlyDeletedDevice(entry.deviceId)) continue;
        const persistedAliases = entry.projectAliases ?? entry.meta?.projectAliases;
        if (persistedAliases) {
          this.lastPersistedRunnerMetaFp.set(
            `${scope}::${entry.deviceId}::projectAliases`,
            JSON.stringify(persistedAliases),
          );
        }
        if (entry.recentWorkdirs || entry.buddies) {
          this.lastPersistedRunnerMetaFp.set(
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
          this.lastPersistedRunnerMetaFp.set(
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
            !this.runnerMetaMemCache.has(entry.deviceId) &&
            (this.runnerMetaLiveVersion.get(entry.deviceId) ?? 0) === 0
          ) {
            this.runnerMetaMemCache.set(entry.deviceId, hydratedMeta);
            this.deviceConfigs.hydrateFromCache(entry.deviceId, hydratedMeta);
            if (this.activeScopeModelNameGens?.scope === scope) {
              recordRunnerMetaModelNames(scope, hydratedMeta, {
                deviceId: entry.deviceId,
                expectedGenerations: this.activeScopeModelNameGens.gens,
                fromCacheHydration: true,
              });
            }
            hydratedAny = true;
          }
        } else if (persistedAliases) {
          this.deviceConfigs.seedProjectAliases(entry.deviceId, persistedAliases, {
            live: false,
          });
          hydratedAny = true;
        }
        if (entry.projectOrder) {
          this.lastPersistedRunnerMetaFp.set(
            `${scope}::${entry.deviceId}::projectOrder`,
            JSON.stringify(entry.projectOrder),
          );
          this.deviceConfigs.seedProjectOrder(entry.deviceId, entry.projectOrder);
        }
      }

      // Order snapshots newest-first by `savedAt` so threads appearing in both Active and
      // Archived snapshots (e.g. archived after the last active sync) resolve to the newest copy.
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
        this.aggregator.hydrateFromCache({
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
        this.cachedRunners.length === 0 &&
        this.cachedRunnersReplaceSeq === startRunnersReplaceSeq &&
        newestWithRunners
      ) {
        const survivingRunners = newestWithRunners.data.runners
          .filter((r) => !isRecentlyDeletedDevice(r.deviceId))
          .map(hydrateOfflineRunner);
        if (survivingRunners.length > 0) {
          this.cachedRunners = survivingRunners;
          hydratedAny = true;
        }
      }

      if (hydratedAny || this.hydratedStatuses.size > 0) {
        this.emit({ type: 'cache-hydrated', data: { scope } });
      }
      if (activeSnap) {
        this.scheduleRecentThreadWarmup(
          scope,
          gen,
          activeSnap.data.threads.filter((t) => !isRecentlyDeletedDevice(t.executorId)),
        );
      }
    } catch {
      // ignore IndexedDB errors
    }
  }

  private applyRemotePushToLocalCache(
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
      this.recordSessionModelFields(threadKey, patch, { fromHost: true });
      const existing = this.threadMessagesMemCache.get(threadKey);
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
          this.setMemThreadMessages(threadKey, updated);
          const activeScope = this.activeScope;
          if (activeScope) {
            this.persistThreadMessagesIfChanged(activeScope, this.scopeGeneration, threadKey, updated);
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
        this.emit({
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
      this.emit({
        type: 'schedules-changed',
        data: { reason: `push:${typeof p.type === 'string' ? p.type : 'event'}`, executorId: deviceId, scheduleId },
      });
      return;
    }

    const scope = this.activeScope;
    if (!scope) return;

    if (
      threadKey &&
      this.activeThreadOps.has(threadKey) &&
      (channel === 'local-db:messages:created' ||
        channel === 'local-db:messages:deleted' ||
        channel === 'local-db:sessions:activity' ||
        channel === HISTORY_WORK_PATCH_CHANNEL ||
        channel === HISTORY_VIEW_CHANGED_CHANNEL ||
        channel === 'maker:interaction-request' ||
        channel === 'maker:interaction-dismissed')
    ) {
      this.threadMessagesLiveVersion.set(
        threadKey,
        (this.threadMessagesLiveVersion.get(threadKey) ?? 0) + 1,
      );
    }

    if (channel === HISTORY_WORK_PATCH_CHANNEL && threadKey && isHistoryWorkPatch(payload)) {
      const inFlightPatches = this.inFlightHistoryWorkPatches.get(threadKey);
      if (inFlightPatches) {
        inFlightPatches.push(payload);
        if (inFlightPatches.length > 32) {
          inFlightPatches.splice(0, inFlightPatches.length - 32);
        }
        return;
      }
      const existing = this.threadMessagesMemCache.get(threadKey);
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
          this.setMemThreadMessages(threadKey, updated);
          this.persistThreadMessagesIfChanged(scope, this.scopeGeneration, threadKey, updated);
        }
      }
      return;
    }

    if (channel === 'local-db:messages:deleted' && threadKey) {
      this.clearWorkDetailsCacheForThread(threadKey);
      if (this.activeThreadOps.has(threadKey) || this.threadMessagesMemCache.has(threadKey)) {
        this.threadHistoryGeneration.set(
          threadKey,
          (this.threadHistoryGeneration.get(threadKey) ?? 0) + 1,
        );
      }
      void this.localCache.clearThreadHistoryPages(scope, threadKey);
      const deletedIds = extractDeletedMessageIds(p);
      if (deletedIds.size > 0) {
        // Scoped deletion: strip deleted IDs from tracked older-page metadata instead of
        // discarding the anchors so a later disconnect/reconnect still revalidates every
        // older page still mounted in App state.
        const pruneTracked = (map: Map<string, OlderAnchorRevalidationEntry> | undefined) => {
          if (!map) return;
          for (const [anchorId, entry] of map.entries()) {
            // Folded work placeholders only carry their first row's DB id and a synthetic
            // clientId, so drop any anchor containing folded work to force revalidation.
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
        pruneTracked(this.validatedOlderAnchors.get(threadKey));
        pruneTracked(this.pendingOfflineRevalidations.get(threadKey));
      } else {
        this.validatedOlderAnchors.delete(threadKey);
        this.pendingOfflineRevalidations.delete(threadKey);
      }
      const inFlightBuf = this.inFlightPushedMessages.get(threadKey);
      if (inFlightBuf && deletedIds.size > 0) {
        const filteredBuf = removeDeletedMessages(inFlightBuf, deletedIds);
        if (filteredBuf !== inFlightBuf) {
          inFlightBuf.splice(0, inFlightBuf.length, ...filteredBuf);
        }
      }
      const existing = this.threadMessagesMemCache.get(threadKey);
      if (existing) {
        if (deletedIds.size > 0) {
          const prevList = unwrapMessages(existing.messages);
          const nextList = removeDeletedMessages(prevList, deletedIds);
          if (nextList !== prevList) {
            const updated = boundThreadMessagesResponse(
              { ...existing, messages: nextList },
              DEFAULT_MAX_MESSAGES_PER_THREAD,
            );
            this.setMemThreadMessages(threadKey, updated);
            this.persistThreadMessagesIfChanged(scope, this.scopeGeneration, threadKey, updated);
          }
        } else {
          // Unscoped / bulk deletion: drop cached latest page so stale rows cannot be served or merged.
          this.threadMessagesMemCache.delete(threadKey);
          this.lastPersistedThreadMessagesFp.delete(threadKey);
        }
      }
    }

    if (channel === 'local-db:sessions:patched' && threadKey && p.patch && typeof p.patch === 'object') {
      const patch = p.patch as Record<string, unknown>;
      if (patch.status === 'deleted') {
        this.purgeDeletedThreadCache(threadKey, scope);
        return;
      }
      if ('clearedAt' in patch) {
        const nextClearedAt = parseMessageTimestamp(patch.clearedAt);
        const existing = this.threadMessagesMemCache.get(threadKey);
        const prevClearedAt = extractSessionClearedAt(existing?.session);
        if (!existing || nextClearedAt !== prevClearedAt) {
          if (this.activeThreadOps.has(threadKey) || existing) {
            this.threadHistoryGeneration.set(
              threadKey,
              (this.threadHistoryGeneration.get(threadKey) ?? 0) + 1,
            );
          }
          this.validatedOlderAnchors.delete(threadKey);
          this.pendingOfflineRevalidations.delete(threadKey);
          void this.localCache.clearThreadHistoryPages(scope, threadKey);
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
            this.setMemThreadMessages(threadKey, updated);
            this.persistThreadMessagesIfChanged(scope, this.scopeGeneration, threadKey, updated);
          }
        }
      }
    }

    if (channel === 'local-db:messages:created' && threadKey && p.message && typeof p.message === 'object') {
      const msg = p.message as RawMessage;
      // Buffer mid-flight message pushes for threads currently doing their first history fetch.
      const inFlightBuf = this.inFlightPushedMessages.get(threadKey);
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

      const existing = this.threadMessagesMemCache.get(threadKey);
      if (existing) {
        const prevList = unwrapMessages(existing.messages);
        const dup =
          prevList.some(
            (m) => (m.id && m.id === msg.id) || (m.clientId && m.clientId === msg.clientId),
          ) || isMessageCoveredByHistoryWork(msg, prevList);
        const closed = replaceWithSettledRow(prevList, msg);
        if (closed) {
          const updated = { ...existing, messages: closed };
          this.setMemThreadMessages(threadKey, updated);
          this.persistThreadMessagesIfChanged(scope, this.scopeGeneration, threadKey, updated);
        } else if (!dup) {
          const prevOldestId = prevList[0]?.id?.trim() || null;
          // Sort before truncating so we can distinguish normal tail growth from a delayed
          // out-of-order push older than the full hot tail.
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
              // A delayed push older than the full hot tail is not guaranteed to be contiguous
              // with `prevOldestId` and must never overwrite an existing history page there.
              // Invalidate cached older chunks so upward scroll fetches a true contiguous page.
              this.validatedOlderAnchors.delete(threadKey);
              this.pendingOfflineRevalidations.delete(threadKey);
              void this.localCache.clearThreadHistoryPages(scope, threadKey);
            } else if (overflow.length > 0) {
              void this.localCache.putOlderThreadHistoryPage(scope, threadKey, {
                anchorId,
                messages: overflow,
                reachedStart: existing.hasMoreOlder === false,
                clearedAt: extractSessionClearedAt(existing.session),
              });
            }
          }
          this.setMemThreadMessages(threadKey, updated);
          this.persistThreadMessagesIfChanged(scope, this.scopeGeneration, threadKey, updated);
        }
      }
    }

    if (channel === 'usage:message-turn-cost') {
      const parsed = buildTurnCostAgentMetaPatch(payload);
      if (parsed) {
        const costThreadKey = makeThreadKey(deviceId, parsed.sessionId);
        const inFlightPatches = this.inFlightTurnCostPatches.get(costThreadKey);
        if (inFlightPatches) {
          const prev = inFlightPatches.get(parsed.clientId);
          inFlightPatches.set(parsed.clientId, { ...(prev ?? {}), ...parsed.patch });
        }
        const inFlightBuf = this.inFlightPushedMessages.get(costThreadKey);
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
        const existing = this.threadMessagesMemCache.get(costThreadKey);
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
            this.setMemThreadMessages(costThreadKey, updated);
            this.persistThreadMessagesIfChanged(scope, this.scopeGeneration, costThreadKey, updated);
          }
        }
      }
    }

    if (aggregatorChanged && this.cachedRunners.length > 0 && this.hydratedStatuses.has('active')) {
      const snap = this.buildCachedThreadsSnapshot('active');
      if (snap) {
        const fpKey = `${scope}::active`;
        const nextFp = computeThreadsSnapshotFingerprint(snap);
        if (this.lastPersistedSnapshotFp.get(fpKey) !== nextFp) {
          const startGen = this.scopeGeneration;
          this.localCache.scheduleThreadsSnapshotWrite(scope, 'active', snap, undefined, (ok) => {
            if (ok && this.scopeGeneration === startGen && this.activeScope === scope) {
              this.lastPersistedSnapshotFp.set(fpKey, nextFp);
            }
          });
        }
      }
    }
  }

  private buildCachedThreadsSnapshot(status: ThreadsSnapshotStatus): ThreadsResponse | null {
    if (!this.hydratedStatuses.has(status)) return null;
    const threads = this.aggregator.getCachedSnapshot(status);
    const buddies = this.aggregator.getCachedBuddies();
    const counts = {
      total: threads.length,
      running: threads.filter((t) => t.running).length,
      needsYou: threads.filter((t) => t.needsYou).length,
    };
    return {
      threads,
      buddies,
      counts,
      runners: this.cachedRunners.map((r) => ({ ...r })),
      errors: [],
      unhealthyRunners: [],
    };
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
        // isolate listener errors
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

  private applyPendingCreationPatchOnLeader(
    patch: Record<string, PendingThreadCreation | null>,
    senderTabId: string,
  ): void {
    const sanitizedPatch: Record<string, PendingThreadCreation | null> = {};
    const next = { ...this.mirroredPendingCreations };
    for (const [id, entry] of Object.entries(patch)) {
      if (entry === null) {
        delete next[id];
        sanitizedPatch[id] = null;
      } else {
        const clean = sanitizePendingCreationsForBroadcast({ [id]: entry })[id]!;
        next[id] = clean;
        sanitizedPatch[id] = clean;
      }
    }
    this.mirroredPendingCreations = next;
    this.pendingCreationsVersion += 1;
    const ev: NaraRuntimeEvent = {
      type: 'pending-creations',
      data: { senderTabId, patch: sanitizedPatch },
    };
    if (senderTabId !== this.tabLeader.tabId) {
      this.emitLocal(ev);
    }
    this.tabHub.broadcastEvent(ev);
  }

  publishPendingCreationsPatch(patch: Record<string, PendingThreadCreation | null>): void {
    if (Object.keys(patch).length === 0) return;
    if (this.isFollowerProxy()) {
      const sanitizedPatch: Record<string, PendingThreadCreation | null> = {};
      const next = { ...this.mirroredPendingCreations };
      const seq = ++this.pendingCreationsVersion;
      const localOps =
        this.activeFullSyncCount > 0 ? this.getPendingCreationOpsForLeader('__local__') : null;
      for (const [id, entry] of Object.entries(patch)) {
        if (entry === null) {
          delete next[id];
          sanitizedPatch[id] = null;
          if (localOps) {
            localOps.set(id, { seq, entry: null });
          }
        } else {
          const clean = sanitizePendingCreationsForBroadcast({ [id]: entry })[id]!;
          next[id] = clean;
          sanitizedPatch[id] = clean;
          if (localOps) {
            localOps.set(id, { seq, entry: clean });
          }
        }
      }
      this.mirroredPendingCreations = next;
      const originScopeGen = this.scopeGeneration;
      const originScope = this.activeScope ?? this.getCurrentScope();
      void this.tabHub
        .callRpc('publishPendingCreationsPatch', [sanitizedPatch, this.tabLeader.tabId])
        .catch((err) => {
          const code = err && typeof err === 'object' ? (err as { code?: unknown }).code : undefined;
          if (
            code === 'ACCOUNT_SCOPE_CHANGED' &&
            this.scopeGeneration === originScopeGen &&
            (this.activeScope ?? this.getCurrentScope()) === originScope
          ) {
            this.triggerScopeMismatchSync();
          }
        });
      return;
    }
    this.applyPendingCreationPatchOnLeader(patch, this.tabLeader.tabId);
  }

  private clearBackgroundAuthRetry(resetAttempt = false): void {
    if (this.backgroundAuthRetryTimer !== null) {
      clearTimeout(this.backgroundAuthRetryTimer);
      this.backgroundAuthRetryTimer = null;
    }
    if (resetAttempt) {
      this.backgroundAuthRetryAttempt = 0;
    }
  }

  private scheduleBackgroundAuthRetry(): void {
    if (
      this.disposed ||
      this.tabLeader.getState() !== 'leader' ||
      !this.auth.getState().authenticated ||
      !this.auth.isSessionCachedOnly()
    ) {
      this.clearBackgroundAuthRetry(true);
      return;
    }
    this.clearBackgroundAuthRetry(false);
    // Bounded exponential backoff (5s -> 10s -> 20s -> 40s -> 60s), honoring server Retry-After.
    const backoffMs = Math.min(60_000, 5_000 * 2 ** Math.min(this.backgroundAuthRetryAttempt, 4));
    const retryAfterMs = this.auth.getRefreshRetryAfterMs();
    const delayMs = Math.max(backoffMs, retryAfterMs);
    this.backgroundAuthRetryAttempt += 1;
    this.backgroundAuthRetryTimer = setTimeout(() => {
      this.backgroundAuthRetryTimer = null;
      if (
        this.disposed ||
        this.tabLeader.getState() !== 'leader' ||
        !this.auth.getState().authenticated ||
        !this.auth.isSessionCachedOnly() ||
        this.backgroundAuthRestorePromise
      ) {
        return;
      }
      this.startBackgroundAuthRestore(
        this.activeScope ?? this.getCurrentScope(),
        this.localCache.snapshotInvalidationState(),
      );
    }, delayMs);
  }

  private startBackgroundAuthRestore(
    expectedScope: string | null,
    snapshot: CacheInvalidationSnapshot | null,
  ): void {
    if (this.disposed || this.backgroundAuthRestorePromise || this.isFollowerProxy()) {
      return;
    }
    this.clearBackgroundAuthRetry(false);
    this.isRestoringSession = true;
    this.restoreInvalidationSnapshot = snapshot ?? this.localCache.snapshotInvalidationState();
    const startRegion = this.auth.getRegion();
    let work: Promise<void> | null = null;
    work = (async () => {
      try {
        await this.runTrackedLeaderOp(() => this.auth.restoreSession());
        if (this.disposed) return;
        if (this.auth.getRegion() !== startRegion) {
          if (!this.auth.getState().authenticated) {
            this.inFlightListThreads.clear();
            if (!this.auth.hasPersistedSession()) {
              this.scopeGeneration += 1;
              this.activeScope = null;
              this.hydrationPromise = null;
              this.aggregator.clear();
              this.clearMemoryCaches();
            } else {
              this.aggregator.cancelInFlightSyncs();
            }
            void this.controller.stop();
          }
          return;
        }
        if (this.auth.getState().authenticated) {
          const restoredScope = this.getCurrentScope();
          if (this.wasRestoredScopeInvalidated(restoredScope)) {
            this.clearBackgroundAuthRetry(true);
            this.inFlightListThreads.clear();
            this.scopeGeneration += 1;
            this.hydrationPromise = null;
            this.aggregator.clear();
            this.clearMemoryCaches();
            void this.controller.stop();
            const emitted = this.auth.clearLocalSession();
            if (!emitted) {
              this.activeScope = null;
              this.emit({
                type: 'auth',
                data: { ...this.auth.getState(), authenticated: false, user: null },
              });
            }
            return;
          }
          if (
            restoredScope &&
            (restoredScope !== this.activeScope || restoredScope !== this.activeMediaScope)
          ) {
            await this.activateScope(restoredScope);
          }
          if (!this.auth.isSessionCachedOnly() && this.tabLeader.getState() === 'leader') {
            this.clearBackgroundAuthRetry(true);
            void this.controller.start();
            this.tabHub.announceLeaderReady();
          }
        } else if (expectedScope && this.tabLeader.getState() === 'leader') {
          this.clearBackgroundAuthRetry(true);
          this.inFlightListThreads.clear();
          if (!this.auth.hasPersistedSession()) {
            this.scopeGeneration += 1;
            this.activeScope = null;
            this.hydrationPromise = null;
            this.aggregator.clear();
            this.clearMemoryCaches();
          } else {
            this.aggregator.cancelInFlightSyncs();
          }
          void this.controller.stop();
          this.tabHub.announceLeaderReady();
        }
      } catch {
        // Keep hydrated offline session usable on transient refresh errors.
      } finally {
        this.isRestoringSession = false;
        this.restoreInvalidationSnapshot = null;
        this.invalidatedAllDuringRestore = false;
        this.invalidatedDuringRestore.clear();
        if (this.backgroundAuthRestorePromise === work) {
          this.backgroundAuthRestorePromise = null;
        }
        if (
          !this.disposed &&
          this.auth.getRegion() === startRegion &&
          this.tabLeader.getState() === 'leader' &&
          this.auth.getState().authenticated &&
          this.auth.isSessionCachedOnly()
        ) {
          this.scheduleBackgroundAuthRetry();
        }
      }
    })();
    this.backgroundAuthRestorePromise = work;
  }

  async bootstrap(): Promise<AppStateResponse> {
    if (!this.initPromise) {
      this.isRestoringSession = true;
      this.invalidatedAllDuringRestore = false;
      this.invalidatedDuringRestore.clear();
      this.restoreInvalidationSnapshot = this.localCache.snapshotInvalidationState();
      this.initPromise = (async () => {
        this.tabLeader.start();
        this.tabHub.start();
        const initialLeadership = await this.tabLeader.waitForInitialElection();
        this.emitLocal({ type: 'tab-leadership', data: initialLeadership });

        if (initialLeadership === 'standby' && this.tabHub.hasChannel()) {
          this.isRestoringSession = false;
          const synced = await this.syncFromLeader('bootstrap');
          if (synced) {
            this.restoreInvalidationSnapshot = null;
            this.invalidatedAllDuringRestore = false;
            this.invalidatedDuringRestore.clear();
            return;
          }
          // If leader vanished during initial handshake and we got promoted, fall through to leader boot.
          if (this.tabLeader.getState() !== 'leader') {
            this.restoreInvalidationSnapshot = null;
            this.invalidatedAllDuringRestore = false;
            this.invalidatedDuringRestore.clear();
            return;
          }
          this.isRestoringSession = true;
        }

        // Fast cold-start path: hydrate persisted membership synchronously and load IndexedDB
        // caches immediately so killing & reopening the browser renders sessions/messages right
        // away without blocking on network token refresh or desktop reconnection.
        const hydrated = this.auth.hydratePersistedSession();
        if (hydrated?.authenticated) {
          const hydratedScope = resolveAuthCacheScope(hydrated);
          if (this.wasRestoredScopeInvalidated(hydratedScope)) {
            this.isRestoringSession = false;
            this.invalidatedAllDuringRestore = false;
            this.invalidatedDuringRestore.clear();
            this.restoreInvalidationSnapshot = null;
            this.aggregator.clear();
            this.clearMemoryCaches();
            void this.controller.stop();
            const emitted = this.auth.clearLocalSession();
            if (!emitted) {
              this.emit({
                type: 'auth',
                data: { ...this.auth.getState(), authenticated: false, user: null },
              });
            }
            return;
          }
          // Overlap IndexedDB cache hydration, background OAuth token refresh, and (when a valid
          // cached Agent-Net device certificate is already present) Agent-Net connection startup so
          // cold reloads reconnect without waiting serially for IDB + OAuth refresh first.
          const activatePromise = this.activateScope(hydratedScope);
          const bgSnapshot = this.restoreInvalidationSnapshot;
          const isLeaderBeforeHydration =
            this.tabLeader.getState() === 'leader' && !this.isFollowerProxy();
          if (
            isLeaderBeforeHydration &&
            this.controller.hasValidCachedAgentNetCertificate(hydrated.region, hydrated.user?.id ?? null)
          ) {
            void this.controller.start();
          }
          if (isLeaderBeforeHydration) {
            this.startBackgroundAuthRestore(hydratedScope, bgSnapshot);
          }
          await activatePromise;
          if (this.isFollowerProxy()) {
            this.isRestoringSession = false;
            this.restoreInvalidationSnapshot = null;
            return;
          }
          if (this.tabLeader.getState() === 'leader') {
            this.tabHub.announceLeaderReady();
          }
          return;
        }

        if (this.isFollowerProxy()) {
          this.isRestoringSession = false;
          this.restoreInvalidationSnapshot = null;
          return;
        }
        try {
          await this.runTrackedLeaderOp(() => this.auth.restoreSession());
        } finally {
          this.isRestoringSession = false;
        }
        if (this.auth.getState().authenticated) {
          const restoredScope = this.getCurrentScope();
          if (this.wasRestoredScopeInvalidated(restoredScope)) {
            this.invalidatedAllDuringRestore = false;
            this.invalidatedDuringRestore.clear();
            this.restoreInvalidationSnapshot = null;
            this.aggregator.clear();
            this.clearMemoryCaches();
            void this.controller.stop();
            const emitted = this.auth.clearLocalSession();
            if (!emitted) {
              this.emit({
                type: 'auth',
                data: { ...this.auth.getState(), authenticated: false, user: null },
              });
            }
            return;
          }
          this.restoreInvalidationSnapshot = null;
          this.invalidatedAllDuringRestore = false;
          this.invalidatedDuringRestore.clear();
          if (this.tabLeader.getState() === 'leader') {
            void this.controller.start();
            this.tabHub.announceLeaderReady();
          }
          await this.activateScope(restoredScope);
        } else {
          this.restoreInvalidationSnapshot = null;
          this.invalidatedAllDuringRestore = false;
          this.invalidatedDuringRestore.clear();
          if (this.tabLeader.getState() === 'leader') {
            this.tabHub.announceLeaderReady();
          }
        }
      })()
        .then(async () => {
          this.hasCompletedInitialBootstrap = true;
          if (this.deferredLeaderConfirm && this.isFollowerProxy()) {
            const deferred = this.deferredLeaderConfirm;
            this.deferredLeaderConfirm = null;
            if (this.tabLeader.getLeaderTabId() === deferred.leaderTabId) {
              if (deferred.overflowed) {
                this.threadMessagesMemCache.clear();
                this.speculativeThreadKeys.clear();
                this.localTranscriptReadEpoch += 1;
              }
              if (this.pendingLeaderSyncTabId === deferred.leaderTabId) {
                this.pendingLeaderSyncTabId = null;
              }
              if (deferred.overflowed) {
                await this.runOverflowRecoverySync(deferred.leaderTabId);
              } else {
                await this.syncFromLeader('leader-elected', deferred.leaderTabId);
              }
            }
          }
        })
        .catch((err) => {
        this.isRestoringSession = false;
        this.restoreInvalidationSnapshot = null;
        this.invalidatedAllDuringRestore = false;
        this.invalidatedDuringRestore.clear();
        this.initPromise = null;
        throw err;
      });
    }
    await this.initPromise;
    const currentScope = this.getCurrentScope();
    if (
      currentScope &&
      (currentScope !== this.activeScope || currentScope !== this.activeMediaScope)
    ) {
      await this.activateScope(currentScope);
    }
    this.syncDraftCloudSocket();
    return this.getStateSnapshot();
  }

  private syncDraftCloudSocket(): void {
    const isLeader = this.tabLeader.getState() === 'leader';
    if (!isLeader) {
      draftCloudSocket.setSession(null);
      return;
    }
    const resolved = makeDraftScopeFromAuth(this.auth.getState());
    if (!resolved) {
      draftCloudSocket.setSession(null);
      return;
    }
    draftCloudSocket.setSession({
      scope: resolved.scope,
      threadScope: resolved.threadScope,
      region: resolved.region,
      isLeader: true,
    });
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

  async getDiagnosticsAuthContext(opts?: {
    forceRefresh?: boolean;
  }): Promise<{ token: string; region: 'cn' | 'global'; accountScope: string | null } | null> {
    if (!this.isFollowerProxy() && !this.auth.getState().authenticated) {
      await this.bootstrap().catch(() => undefined);
    }
    return this.runOrProxy(
      'getDiagnosticsAuthContext',
      [opts],
      async () => {
        if (!this.auth.getState().authenticated) {
          await this.bootstrap().catch(() => undefined);
        }
        if (!this.auth.getState().authenticated) return null;
        const region = this.auth.getRegion();
        if (region !== 'cn' && region !== 'global') return null;
        const token = opts?.forceRefresh
          ? await this.auth.refreshAccessToken()
          : await this.auth.getAccessToken();
        if (!token || !this.auth.getState().authenticated) return null;
        return { token, region, accountScope: this.getCurrentScope() };
      },
      { retryOnFailover: true },
    );
  }

  getStateSnapshot(): AppStateResponse {
    if (this.mirroredAppState && this.isFollowerProxy()) {
      return this.mirroredAppState;
    }
    const endpoints = this.auth.getPublicEndpoints();
    return {
      auth: this.auth.getState(),
      controller: this.controller.getStatusSnapshot(),
      credentialStorageMode: 'browser',
      endpoints: {
        region: this.auth.getRegion(),
        authApiBaseUrl: endpoints.authApiBaseUrl,
        agentNetApiBaseUrl: endpoints.agentNetApiBaseUrl,
        deviceLinkApiBaseUrl: endpoints.deviceLinkApiBaseUrl,
      },
    };
  }

  async setRegion(
    region: AuthRegion,
    opts?: { skipSessionRestore?: boolean },
  ): Promise<AppStateResponse> {
    return this.runOrProxy('setRegion', [region, opts], async () => {
      this.clearBackgroundAuthRetry(true);
      const hadActiveScope = Boolean(this.activeScope ?? this.getCurrentScope());
      if (this.activeScope) {
        await this.localCache.flushPendingWrites(this.activeScope);
      }
      this.scopeGeneration += 1;
      resetSlashCommandCache();
      this.activeScope = null;
      this.hydrationPromise = null;
      this.tabHub.clearAccountScopedSubscriptions({ markBoundary: hadActiveScope });
      this.releaseAllLeaderConfigRetainers();
      this.aggregator.clear();
      this.controller.clearLogs();
      this.clearMemoryCaches();
      await this.controller.stop();
      await this.auth.setRegion(region, opts);
      if (this.auth.getState().authenticated) {
        if (this.tabLeader.getState() === 'leader') {
          void this.controller.start();
        }
        await this.activateScope(this.getCurrentScope());
      }
      return this.getStateSnapshot();
    });
  }

  getProviders(): Promise<ProviderConfig> {
    return this.runOrProxy('getProviders', [], () => this.auth.getProviders(), {
      retryOnFailover: true,
    });
  }

  startSocial(provider: SocialProvider): Promise<PendingSsoLogin> {
    return this.runOrProxy('startSocial', [provider], () => this.auth.startSocialLogin(provider));
  }

  discoverSso(org: string): Promise<SsoDiscovery> {
    return this.runOrProxy('discoverSso', [org], () => this.auth.discoverSso(org), {
      retryOnFailover: true,
      timeoutMs: DISCOVER_SSO_RPC_TIMEOUT_MS,
    });
  }

  startSso(
    org: string,
    connectionId?: string,
    discovery?: SsoDiscovery,
  ): Promise<PendingSsoLogin> {
    return this.runOrProxy('startSso', [org, connectionId, discovery], () =>
      this.auth.startSsoLogin({ org, connectionId, discovery }),
    );
  }

  getSsoStatus(loginId: string): Promise<PendingSsoLogin> {
    return this.runOrProxy('getSsoStatus', [loginId], async () => {
      const pending = this.auth.getPendingLogin(loginId);
      if (!pending) throw new Error(translateRuntime('runtime.errSessionExpired'));
      return pending;
    });
  }

  requestCode(kind: 'email' | 'phone', identifier: string, captchaToken?: string): Promise<void> {
    return this.runOrProxy('requestCode', [kind, identifier, captchaToken], () =>
      this.auth.requestVerificationCode(kind, identifier, captchaToken),
    );
  }

  verifyCode(kind: 'email' | 'phone', identifier: string, code: string): Promise<PendingSsoLogin> {
    return this.runOrProxy('verifyCode', [kind, identifier, code], () =>
      this.auth.verifyLoginCode(kind, identifier, code),
    );
  }

  selectAccount(loginId: string, accountId: string): Promise<PendingSsoLogin> {
    return this.runOrProxy('selectAccount', [loginId, accountId], () =>
      this.auth.selectAccount(loginId, accountId),
    );
  }

  requestSsoCode(loginId: string): Promise<void> {
    return this.runOrProxy('requestSsoCode', [loginId], () =>
      this.auth.requestSsoVerificationCode(loginId),
    );
  }

  verifySsoCode(loginId: string, code: string): Promise<PendingSsoLogin> {
    return this.runOrProxy('verifySsoCode', [loginId, code], () =>
      this.auth.verifySsoCode(loginId, code),
    );
  }

  async logout(): Promise<void> {
    const originScopeGen = this.scopeGeneration;
    const originScope = this.activeScope ?? this.getCurrentScope();
    const originInvalidationSig = this.localCache.getPersistedInvalidationSignature(originScope);
    const followerScope = this.isFollowerProxy() ? originScope : null;
    const assertLogoutScopeIntact = (): void => {
      if (
        this.scopeGeneration !== originScopeGen ||
        (this.activeScope ?? this.getCurrentScope()) !== originScope ||
        this.localCache.getPersistedInvalidationSignature(originScope) !== originInvalidationSig
      ) {
        throw Object.assign(new Error('Account scope changed before RPC dispatch'), {
          code: 'ACCOUNT_SCOPE_CHANGED',
          uncertainDelivery: false,
        });
      }
    };
    const localLogout = async (): Promise<void> => {
      if (this.isFollowerProxy()) {
        throw Object.assign(new Error('Tab leader changed before logout'), {
          code: 'LEADER_CHANGED_BEFORE_DISPATCH',
          uncertainDelivery: false,
        });
      }
      this.clearBackgroundAuthRetry(true);
      const prevScope = this.activeScope ?? this.getCurrentScope();
      if (prevScope) {
        beginThreadProjectFilterSignOut(prevScope);
        beginModelNameCacheSignOut(prevScope);
      }
      try {
        this.scopeGeneration += 1;
        resetSlashCommandCache();
        this.activeScope = null;
        this.hydrationPromise = null;
        this.mirroredAppState = null;
        this.mirroredAppStateLeaderTabId = null;
        this.tabHub.clearAccountScopedSubscriptions({ markBoundary: Boolean(prevScope) });
        this.releaseAllLeaderConfigRetainers();
        this.aggregator.clear();
        this.controller.clearLogs();
        this.clearMemoryCaches();
        draftCloudSocket.disconnect();
        if (prevScope) {
          threadDraftSync.clearScope(prevScope);
          newThreadDraftStore.clearScope(prevScope);
          clearScopedThreadProjectFilters(prevScope);
          clearScopedModelNameCache(prevScope);
          clearRichAnswerViewState();
          clearThreadPrStatusCache();
        }
        const clearScopePromise = prevScope ? this.localCache.clearScope(prevScope) : null;
        const authLogoutPromise = this.auth.logout();
        const [clearResult, authResult] = await Promise.allSettled([
          clearScopePromise ?? Promise.resolve(),
          authLogoutPromise,
        ]);
        if (clearResult.status === 'rejected') {
          throw clearResult.reason;
        }
        if (authResult.status === 'rejected') {
          throw authResult.reason;
        }
      } finally {
        if (prevScope) {
          endThreadProjectFilterSignOut(prevScope);
          endModelNameCacheSignOut(prevScope);
        }
      }
    };
    const initialLeaderTabId = this.tabLeader.getLeaderTabId();
    let attemptedLeaderTabId: string | null = null;
    const proxyScopedLogout = (captureLeader: boolean) =>
      this.runOrProxy(
        'logoutScoped',
        [originScope, originInvalidationSig],
        localLogout,
        captureLeader
          ? {
              onLeaderId: (leaderTabId) => {
                attemptedLeaderTabId = leaderTabId;
              },
            }
          : undefined,
      );
    const proxyScopedLogoutAfterHandoff = () =>
      proxyScopedLogout(false).catch((retryErr) => {
        const retryCode =
          retryErr && typeof retryErr === 'object'
            ? (retryErr as { code?: unknown }).code
            : undefined;
        if (retryCode === 'UNKNOWN_RPC') {
          throw Object.assign(new Error('Reload older tabs to finish signing out'), {
            code: 'LOGOUT_HANDOFF_UNAVAILABLE',
            uncertainDelivery: false,
          });
        }
        throw retryErr;
      });
    try {
      await proxyScopedLogout(true);
    } catch (err) {
      const code = err && typeof err === 'object' ? (err as { code?: unknown }).code : undefined;
      const preDispatch =
        err && typeof err === 'object'
          ? (err as { uncertainDelivery?: unknown }).uncertainDelivery === false
          : false;
      if (code === 'LEADER_CHANGED_BEFORE_DISPATCH' && preDispatch) {
        assertLogoutScopeIntact();
        const nextRole = await this.tabHub
          .waitForLeader(undefined, { excludeLeaderTabId: this.tabLeader.tabId })
          .catch(() => null);
        assertLogoutScopeIntact();
        if (nextRole === 'leader') {
          if (this.promotionPromise) await this.promotionPromise;
          assertLogoutScopeIntact();
          if (this.isFollowerProxy()) {
            await proxyScopedLogoutAfterHandoff();
          } else {
            await this.runTrackedLeaderOp(localLogout);
          }
        } else if (nextRole === 'follower') {
          await proxyScopedLogoutAfterHandoff();
        } else {
          throw err;
        }
      } else if (code === 'UNKNOWN_RPC') {
        assertLogoutScopeIntact();
        const excludeLeaderTabId = attemptedLeaderTabId ?? initialLeaderTabId;
        const currentLeaderId = this.tabLeader.getLeaderTabId();
        let nextRole: 'leader' | 'follower' | null = null;
        if (!this.isFollowerProxy()) {
          nextRole = 'leader';
        } else if (excludeLeaderTabId && currentLeaderId && currentLeaderId !== excludeLeaderTabId) {
          nextRole = 'follower';
        } else if (this.tabLeader.requestUpgradeHandoff()) {
          nextRole = await this.tabHub
            .waitForLeader(22_000, excludeLeaderTabId ? { excludeLeaderTabId } : undefined)
            .catch(() => null);
        } else {
          const afterLeaderId = this.tabLeader.getLeaderTabId();
          if (!this.isFollowerProxy()) {
            nextRole = 'leader';
          } else if (excludeLeaderTabId && afterLeaderId && afterLeaderId !== excludeLeaderTabId) {
            nextRole = 'follower';
          }
        }
        assertLogoutScopeIntact();
        if (nextRole === 'leader') {
          if (this.promotionPromise) await this.promotionPromise;
          assertLogoutScopeIntact();
          if (this.isFollowerProxy()) {
            await proxyScopedLogoutAfterHandoff();
          } else {
            await this.runTrackedLeaderOp(localLogout);
          }
        } else if (nextRole === 'follower') {
          await proxyScopedLogoutAfterHandoff();
        } else {
          throw Object.assign(new Error('Reload older tabs to finish signing out'), {
            code: 'LOGOUT_HANDOFF_UNAVAILABLE',
            uncertainDelivery: false,
          });
        }
      } else {
        throw err;
      }
    }
    // Rolling upgrade safeguard: if logout was proxied to a pre-v6 leader tab whose
    // `localCache.clearScope` fails with VersionError, ensure this v6 tab purges the
    // persisted IndexedDB records before logout resolves.
    if (followerScope) {
      this.auth.syncRegionFromStorage(
        this.mirroredAppState?.auth.region,
        this.mirroredAppState?.auth.skipSessionRestore ? { skipSessionRestore: true } : undefined,
      );
      if (!this.auth.hasPersistedSession()) {
        if (this.activeScope === followerScope) {
          this.scopeGeneration += 1;
          this.activeScope = null;
          this.hydrationPromise = null;
          this.tabHub.clearAccountScopedSubscriptions({ markBoundary: true });
          this.aggregator.clear();
          this.clearMemoryCaches();
          threadDraftSync.clearScope(followerScope);
        }
        clearScopedThreadProjectFilters(followerScope);
        clearScopedModelNameCache(followerScope);
        await this.localCache.purgeScopeFromStorage(
          followerScope,
          () => !this.auth.hasPersistedSession() && this.activeScope !== followerScope,
        );
      }
    }
  }

  getCachedThreads(status: ThreadsSnapshotStatus = 'active'): ThreadsResponse | null {
    return this.buildCachedThreadsSnapshot(status);
  }

  getLastScopePrefs(): CachedScopePrefs | null {
    return this.cachedScopePrefs ? { ...this.cachedScopePrefs } : null;
  }

  getLastExecutorComposerPrefs(deviceId: string): CachedExecutorComposerPrefs | null {
    const trimmed = deviceId.trim();
    if (!trimmed) return null;
    const entry = this.cachedExecutorPrefs.get(trimmed);
    return entry ? cloneExecutorComposerPrefs(entry) : null;
  }

  async saveScopePrefs(
    patch: ScopePrefsPatch,
    expectedScope?: string | null,
  ): Promise<void> {
    const originScope = expectedScope ?? this.activeScope ?? this.getCurrentScope();
    const currentScopeBefore = this.activeScope ?? this.getCurrentScope();
    if (!originScope || !currentScopeBefore || currentScopeBefore !== originScope) {
      return;
    }
    const buildNextScopePrefs = (): CachedScopePrefs => {
      const next: CachedScopePrefs = {
        ...(this.cachedScopePrefs ?? {}),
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

    if (this.isFollowerProxy()) {
      this.scopePrefsTouched = true;
      this.cachedScopePrefs = buildNextScopePrefs();
    }

    const persistOnLeader = async () => {
      const startGen = this.scopeGeneration;
      const activeScope = this.activeScope ?? this.getCurrentScope();
      if (!activeScope || activeScope !== originScope) return;
      const next = buildNextScopePrefs();
      this.scopePrefsTouched = true;
      this.cachedScopePrefs = next;
      await this.localCache.putScopePrefs(originScope, patch);
      if (
        this.scopeGeneration !== startGen ||
        (this.activeScope ?? this.getCurrentScope()) !== originScope
      ) {
        return;
      }
      this.emit({ type: 'user-prefs', data: { scope: originScope, scopePrefs: { ...next } } });
    };

    try {
      await this.runOrProxy('saveScopePrefs', [patch, originScope], persistOnLeader, {
        retryOnFailover: true,
      });
    } catch (err) {
      // Rolling upgrade fallback: a pre-update leader tab rejects unknown RPC methods,
      // so persist directly into shared IndexedDB from this updated tab if scope still matches.
      const code = err && typeof err === 'object' ? (err as { code?: unknown }).code : undefined;
      if (code === 'UNKNOWN_RPC') {
        const activeScope = this.activeScope ?? this.getCurrentScope();
        if (activeScope === originScope) {
          await this.localCache.putScopePrefs(originScope, patch);
        }
      }
    }
  }

  async saveExecutorComposerPrefs(
    deviceId: string,
    patch: ExecutorComposerPrefsPatch,
    expectedScope?: string | null,
  ): Promise<void> {
    const trimmed = deviceId.trim();
    if (!trimmed) return;
    const originScope = expectedScope ?? this.activeScope ?? this.getCurrentScope();
    const currentScopeBefore = this.activeScope ?? this.getCurrentScope();
    if (!originScope || !currentScopeBefore || currentScopeBefore !== originScope) {
      return;
    }
    const buildNextExecutorPrefs = (): CachedExecutorComposerPrefs =>
      mergeExecutorComposerPrefs(this.cachedExecutorPrefs.get(trimmed), patch, Date.now());

    if (this.isFollowerProxy()) {
      this.executorPrefsTouched.add(trimmed);
      this.cachedExecutorPrefs.set(trimmed, buildNextExecutorPrefs());
    }

    const persistOnLeader = async (): Promise<{
      ok: true;
      supportsDirModel: true;
      supportsDirPermission: true;
    }> => {
      const startGen = this.scopeGeneration;
      const activeScope = this.activeScope ?? this.getCurrentScope();
      if (!activeScope || activeScope !== originScope) {
        return { ok: true, supportsDirModel: true, supportsDirPermission: true };
      }
      const next = buildNextExecutorPrefs();
      this.executorPrefsTouched.add(trimmed);
      this.cachedExecutorPrefs.set(trimmed, next);
      await this.localCache.putExecutorComposerPrefs(originScope, trimmed, patch);
      if (
        this.scopeGeneration !== startGen ||
        (this.activeScope ?? this.getCurrentScope()) !== originScope
      ) {
        return { ok: true, supportsDirModel: true, supportsDirPermission: true };
      }
      this.emit({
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
      const result = await this.runOrProxy<
        { ok?: boolean; supportsDirModel?: boolean; supportsDirPermission?: boolean } | void
      >(
        'saveExecutorComposerPrefs',
        [trimmed, patch, originScope],
        persistOnLeader,
        { retryOnFailover: true },
      );
      // Rolling upgrade fallback: an older leader tab handles `saveExecutorComposerPrefs`
      // without persisting newer fields (`lastModelForDir` / `lastPermissionMode*`).
      // Persist any unacknowledged fields directly into shared IndexedDB so preferences survive.
      const needsLocalDirModelFallback =
        patch.lastModelForDir !== undefined &&
        !(result && typeof result === 'object' && result.supportsDirModel === true);
      const needsLocalDirPermissionFallback =
        (patch.lastPermissionMode !== undefined || patch.lastPermissionModeForDir !== undefined) &&
        !(result && typeof result === 'object' && result.supportsDirPermission === true);
      if (needsLocalDirModelFallback || needsLocalDirPermissionFallback) {
        const activeScope = this.activeScope ?? this.getCurrentScope();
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
          this.executorPrefsTouched.add(trimmed);
          this.cachedExecutorPrefs.set(
            trimmed,
            mergeExecutorComposerPrefs(this.cachedExecutorPrefs.get(trimmed), fallbackPatch, Date.now()),
          );
          await this.localCache.putExecutorComposerPrefs(originScope, trimmed, fallbackPatch);
        }
      }
    } catch (err) {
      const code = err && typeof err === 'object' ? (err as { code?: unknown }).code : undefined;
      if (code === 'UNKNOWN_RPC') {
        const activeScope = this.activeScope ?? this.getCurrentScope();
        if (activeScope === originScope) {
          await this.localCache.putExecutorComposerPrefs(originScope, trimmed, patch);
        }
      }
    }
  }

  peekCachedThreadMessages(threadId: string): ThreadMessagesResponse | null {
    const cached = this.threadMessagesMemCache.get(threadId);
    if (!cached) return null;
    // Touch both in-memory and IndexedDB LRU order so offline/standby views stay fresh.
    this.speculativeThreadKeys.delete(threadId);
    this.setMemThreadMessages(threadId, cached);
    if (this.activeScope) {
      void this.localCache.touchThreadAccess(this.activeScope, threadId);
    }
    return cached;
  }

  async getCachedThreadMessages(threadId: string): Promise<ThreadMessagesResponse | null> {
    const mem = this.peekCachedThreadMessages(threadId);
    if (mem) return mem;

    const inFlight = this.inFlightLocalTranscriptReads.get(threadId);
    if (inFlight) {
      const startGen = this.scopeGeneration;
      const joined = await inFlight.catch(() => null);
      // The account or region changed while waiting: this call belongs to the previous one.
      if (this.scopeGeneration !== startGen) return null;
      // A prefetch read leaves no trace of use; opening the thread is real use, so touch it.
      const warmed = this.peekCachedThreadMessages(threadId);
      if (warmed) return warmed;
      if (joined?.missing) return null;
      // That read was discarded by a guard that predates this call, or found no room to keep a
      // guess: judge a fresh read on its own.
    }
    return (await this.readLocalTranscript(threadId, { speculative: false })).data;
  }

  /**
   * True while a transcript is in memory only because a prefetch put it there. The first open
   * of such a thread stands in for the IndexedDB read it replaced, so ask before
   * `peekCachedThreadMessages`, which counts as that open.
   */
  hasUnopenedThreadPrefetch(threadId: string): boolean {
    return this.speculativeThreadKeys.has(threadId) && this.threadMessagesMemCache.has(threadId);
  }

  /**
   * Warms the in-memory transcript of a thread the user is likely to open next, so opening it
   * hits `peekCachedThreadMessages` synchronously instead of waiting on IndexedDB.
   *
   * Local only: it reads this tab's IndexedDB and never calls the relay, a device, or the
   * leader tab. Resolves `true` when the transcript is in memory afterwards.
   */
  prefetchThreadMessages(threadId: string): Promise<boolean> {
    if (this.disposed || !threadId) return Promise.resolve(false);
    if (this.threadMessagesMemCache.has(threadId)) return Promise.resolve(true);
    // A read can be discarded because fresher data arrived meanwhile; the thread is warm either way.
    const isWarm = () => this.threadMessagesMemCache.has(threadId);
    const reading = this.inFlightLocalTranscriptReads.get(threadId);
    if (reading) return reading.then(isWarm, () => false);
    const queued = this.queuedThreadPrefetches.get(threadId);
    if (queued) return queued.promise;
    if (!(this.activeScope ?? this.getCurrentScope())) return Promise.resolve(false);

    let resolve!: (warm: boolean) => void;
    const promise = new Promise<boolean>((r) => {
      resolve = r;
    });
    this.queuedThreadPrefetches.set(threadId, { promise, resolve });
    this.pumpThreadPrefetchQueue();
    // The newest intent is the likeliest next click: when the queue overflows, drop the oldest.
    while (this.queuedThreadPrefetches.size > THREAD_PREFETCH_MAX_QUEUED) {
      const oldest = this.queuedThreadPrefetches.entries().next().value;
      if (!oldest) break;
      this.queuedThreadPrefetches.delete(oldest[0]);
      oldest[1].resolve(false);
    }
    return promise;
  }

  private pumpThreadPrefetchQueue(): void {
    while (this.activeThreadPrefetchReads < THREAD_PREFETCH_MAX_CONCURRENT) {
      const next = this.queuedThreadPrefetches.entries().next().value;
      if (!next) return;
      const [threadId, waiter] = next;
      this.queuedThreadPrefetches.delete(threadId);
      // Opened (and read) while it waited for a slot: nothing left to do.
      if (this.threadMessagesMemCache.has(threadId)) {
        waiter.resolve(true);
        continue;
      }
      this.activeThreadPrefetchReads += 1;
      void this.readLocalTranscript(threadId, { speculative: true })
        .then(
          () => this.threadMessagesMemCache.has(threadId),
          () => false,
        )
        .then((warm) => {
          this.activeThreadPrefetchReads -= 1;
          waiter.resolve(warm);
          this.pumpThreadPrefetchQueue();
        });
    }
  }

  /**
   * Reads one transcript from IndexedDB into the memory cache, at most one read per thread at
   * a time. A speculative read leaves the persisted LRU order alone and fills a prefetch slot.
   */
  private readLocalTranscript(
    threadId: string,
    opts: { speculative: boolean },
  ): Promise<LocalTranscriptRead> {
    const inFlight = this.inFlightLocalTranscriptReads.get(threadId);
    if (inFlight) return inFlight;

    const scope = this.activeScope ?? this.getCurrentScope();
    if (!scope) return Promise.resolve({ data: null });
    const startGen = this.scopeGeneration;
    const startEpoch = this.localTranscriptReadEpoch;
    this.beginThreadOp(threadId);
    const startVer = this.threadMessagesLiveVersion.get(threadId) ?? 0;

    const discarded: LocalTranscriptRead = { data: null };
    let work: Promise<LocalTranscriptRead> | null = null;
    work = (async () => {
      try {
        const entry = await this.localCache.getThreadMessages(scope, threadId, {
          touchAccess: !opts.speculative,
        });
        // SWR non-clobbering guard: discard if account/region changed or fresher network/push data arrived.
        if (this.scopeGeneration !== startGen || this.activeScope !== scope) return discarded;
        if (!entry) return { data: null, missing: true };
        if (this.localTranscriptReadEpoch !== startEpoch) return discarded;
        if ((this.threadMessagesLiveVersion.get(threadId) ?? 0) !== startVer) return discarded;
        if (this.threadMessagesMemCache.has(threadId)) {
          return { data: this.threadMessagesMemCache.get(threadId) ?? null };
        }
        const sanitized = boundThreadMessagesResponse(entry.data, DEFAULT_MAX_MESSAGES_PER_THREAD);
        if (opts.speculative) {
          if (!this.setSpeculativeThreadMessages(threadId, sanitized)) return discarded;
        } else {
          this.speculativeThreadKeys.delete(threadId);
          this.setMemThreadMessages(threadId, sanitized);
        }
        this.lastPersistedThreadMessagesFp.set(
          threadId,
          computeThreadMessagesFingerprint(sanitized),
        );
        return { data: sanitized };
      } finally {
        if (this.inFlightLocalTranscriptReads.get(threadId) === work) {
          this.inFlightLocalTranscriptReads.delete(threadId);
        }
        if (this.scopeGeneration === startGen) {
          this.endThreadOp(threadId);
        }
      }
    })();
    this.inFlightLocalTranscriptReads.set(threadId, work);
    return work;
  }

  peekCachedRunnerMeta(deviceId: string): RunnerMetaResponse | null {
    return (
      this.mirroredDeviceConfigs.get(deviceId)?.meta ??
      this.deviceConfigs.peekMeta(deviceId) ??
      this.runnerMetaMemCache.get(deviceId) ??
      null
    );
  }

  getDeviceConfigSnapshot(deviceId: string): DeviceConfigSnapshot | null {
    if (this.isFollowerProxy()) {
      return this.mirroredDeviceConfigs.get(deviceId) ?? this.deviceConfigs.getSnapshot(deviceId);
    }
    return this.deviceConfigs.getSnapshot(deviceId);
  }

  retainDeviceConfig(deviceId: string): () => void {
    const retainer = this.tabHub.retainLocalConfigDevice(deviceId);
    if (!this.isFollowerProxy() && deviceId && retainer.added && !this.leaderConfigRetainers.has(deviceId)) {
      void this.controller.subscribe?.(deviceId, ['sessions'])?.catch(() => undefined);
      this.leaderConfigRetainers.set(deviceId, this.deviceConfigs.retainDevice(deviceId));
    }
    return () => {
      const { removed } = retainer.release();
      if (removed && !this.isFollowerProxy()) {
        const release = this.leaderConfigRetainers.get(deviceId);
        if (release) {
          this.leaderConfigRetainers.delete(deviceId);
          release();
        }
      }
    };
  }

  refreshRunnerPluginsForPicker(deviceId: string): Promise<void> {
    return this.runOrProxy(
      'refreshRunnerPluginsForPicker',
      [deviceId],
      () => {
        if (deviceId) {
          void this.controller.subscribe?.(deviceId, ['sessions'])?.catch(() => undefined);
        }
        return this.deviceConfigs.refreshPluginsForPicker(deviceId);
      },
      { retryOnFailover: true },
    );
  }

  refreshRunnerPluginsIfStale(deviceId: string, maxAgeMs?: number): Promise<void> {
    return this.runOrProxy(
      'refreshRunnerPluginsIfStale',
      [deviceId, maxAgeMs],
      () => {
        if (deviceId) {
          void this.controller.subscribe?.(deviceId, ['sessions'])?.catch(() => undefined);
        }
        return this.deviceConfigs.refreshPluginsIfStale(deviceId, maxAgeMs);
      },
      { retryOnFailover: true },
    );
  }

  peekCachedRunnerWorkdirs(deviceId: string): string[] | null {
    const mirroredDirs = this.mirroredDeviceConfigs.get(deviceId)?.meta.workdirs;
    if (Array.isArray(mirroredDirs)) {
      return extractVisibleWorkdirs(mirroredDirs);
    }
    const storeDirs = this.deviceConfigs.peekWorkdirs(deviceId);
    if (storeDirs) return storeDirs;
    const cachedMeta = this.runnerMetaMemCache.get(deviceId);
    if (cachedMeta && Array.isArray(cachedMeta.workdirs)) {
      return extractVisibleWorkdirs(cachedMeta.workdirs);
    }
    const exported = this.aggregator.exportRunnerMeta(deviceId);
    if (Array.isArray(exported.recentWorkdirs)) {
      return extractVisibleWorkdirs(exported.recentWorkdirs);
    }
    return null;
  }

  async getRunnerWorkdirs(deviceId: string): Promise<string[]> {
    return this.runOrProxy(
      'getRunnerWorkdirs',
      [deviceId],
      () => this.deviceConfigs.refreshWorkdirs(deviceId),
      { retryOnFailover: true },
    );
  }

  peekCachedRunnerProjectAliases(deviceId: string): RunnerProjectAliasesSnapshot | null {
    if (this.isFollowerProxy()) {
      const mirroredAliases = this.mirroredDeviceConfigs.get(deviceId)?.meta.projectAliases;
      if (mirroredAliases) return mirroredAliases;
    }
    const storeAliases = this.deviceConfigs.peekProjectAliases(deviceId);
    if (storeAliases) return storeAliases;
    const cachedMeta = this.runnerMetaMemCache.get(deviceId);
    if (cachedMeta?.projectAliases) return cachedMeta.projectAliases;
    return this.aggregator.peekRunnerProjectAliases(deviceId);
  }

  async getRunnerProjectOrder(deviceId: string): Promise<NaraProjectOrderSnapshot | null> {
    return this.runOrProxy(
      'getRunnerProjectOrder',
      [deviceId],
      () => this.deviceConfigs.readProjectOrder(deviceId),
      { retryOnFailover: true },
    );
  }

  async getRunnerProjectAliases(deviceId: string): Promise<RunnerProjectAliasesSnapshot | null> {
    return this.runOrProxy(
      'getRunnerProjectAliases',
      [deviceId],
      () => this.deviceConfigs.refreshProjectAliases(deviceId),
      { retryOnFailover: true },
    );
  }

  async getCachedRunnerMeta(deviceId: string): Promise<RunnerMetaResponse | null> {
    const scope = this.activeScope ?? this.getCurrentScope();
    if (!scope) return this.peekCachedRunnerMeta(deviceId);
    const startGen = this.scopeGeneration;

    const entry = await this.localCache.getRunnerMeta(scope, deviceId);
    if (this.scopeGeneration !== startGen || this.activeScope !== scope) return null;
    const persistedAliases = entry?.projectAliases ?? entry?.meta?.projectAliases;
    if (persistedAliases) {
      this.deviceConfigs.seedProjectAliases(deviceId, persistedAliases, { live: false });
    }
    if (entry?.projectOrder) this.deviceConfigs.seedProjectOrder(deviceId, entry.projectOrder);
    if (entry?.meta && !entry.meta.agentsLoadError) {
      const { projectAliases: _legacyMetaAliases, ...baseMeta } = entry.meta;
      const hydratedMeta: RunnerMetaResponse = {
        ...baseMeta,
        ...(persistedAliases ? { projectAliases: persistedAliases } : {}),
        ...(entry.projectOrder ? { projectOrder: entry.projectOrder } : {}),
      };
      // Backfill only unconfirmed domains so an early live workdir read never blocks
      // hydrating previously cached providers, favorites, plugins, or remote catalogs.
      this.deviceConfigs.hydrateFromCache(deviceId, hydratedMeta);
      const merged = this.deviceConfigs.peekMeta(deviceId) ?? hydratedMeta;
      this.runnerMetaMemCache.set(deviceId, merged);
      if (this.activeScopeModelNameGens?.scope === scope) {
        recordRunnerMetaModelNames(scope, merged, {
          deviceId,
          expectedGenerations: this.activeScopeModelNameGens.gens,
          fromCacheHydration: true,
        });
      }
      return merged;
    }
    return this.peekCachedRunnerMeta(deviceId);
  }

  async flushCache(): Promise<void> {
    await this.localCache.flushPendingWrites(this.activeScope ?? undefined);
  }

  private collectRenameOverrides(sinceEpoch: number): Map<string, string> {
    const overrides = new Map<string, string>();
    if (this.renameEpoch !== sinceEpoch) {
      for (const [id, entry] of this.recentRenames.entries()) {
        if (entry.epoch > sinceEpoch) {
          overrides.set(id, entry.name);
        }
      }
    }
    return overrides;
  }

  private applyRecentRenamesToThreadsResponse(
    res: ThreadsResponse,
    sinceEpoch: number,
    executorId?: string | null,
  ): ThreadsResponse {
    const overrides = this.collectRenameOverrides(sinceEpoch);
    if (overrides.size === 0) return res;
    for (const [id, name] of overrides.entries()) {
      this.aggregator.renameRunner(id, name);
    }
    const runners = res.runners.map((r) => {
      const nextName = overrides.get(r.deviceId);
      return nextName ? { ...r, name: nextName } : r;
    });
    const threads = res.threads.map((th) => {
      const nextName = overrides.get(th.executorId);
      return nextName ? { ...th, executorName: nextName } : th;
    });
    const buddies = executorId
      ? (res.buddies ?? []).map((b) => {
          const nextName = overrides.get(b.executorId);
          if (!nextName) return b;
          const extraCount = (b.memberKeys?.length ?? 1) - 1;
          return { ...b, executorName: extraCount > 0 ? `${nextName} (+${extraCount})` : nextName };
        })
      : this.aggregator.getCachedBuddies();
    return { ...res, runners, threads, buddies };
  }

  /** Keeps a thread sync that started before a device was deleted from bringing it back. */
  private applyRecentDeletesToThreadsResponse(
    res: ThreadsResponse,
    sinceEpoch: number,
    executorId?: string | null,
  ): ThreadsResponse {
    if (this.deleteEpoch === sinceEpoch) return res;
    const deleted = new Set<string>();
    for (const [id, epoch] of this.recentDeletes) {
      if (epoch > sinceEpoch) deleted.add(id);
    }
    if (deleted.size === 0) return res;
    for (const id of deleted) this.aggregator.removeRunner(id);
    const threads = res.threads.filter((th) => !deleted.has(th.executorId));
    return {
      ...res,
      runners: res.runners.filter((r) => !deleted.has(r.deviceId)),
      threads,
      counts: {
        total: threads.length,
        running: threads.filter((t) => t.running).length,
        needsYou: threads.filter((t) => t.needsYou).length,
      },
      errors: res.errors.filter((e) => !deleted.has(e.executorId)),
      ...(res.unhealthyRunners
        ? { unhealthyRunners: res.unhealthyRunners.filter((e) => !deleted.has(e.executorId)) }
        : {}),
      ...(res.interruptedRunnerIds
        ? { interruptedRunnerIds: res.interruptedRunnerIds.filter((id) => !deleted.has(id)) }
        : {}),
      // Buddies are merged across devices, so rebuild them from the remaining per-device profiles.
      buddies: this.aggregator.getCachedBuddies(executorId),
    };
  }

  async listThreads(
    status: 'active' | 'archived' = 'active',
    limit = 80,
    executorId?: string | null,
    force = false,
    onlyRunnerIds?: readonly string[] | null,
  ): Promise<ThreadsResponse> {
    const normalizedOnlyRunners =
      onlyRunnerIds && onlyRunnerIds.length > 0 ? [...new Set(onlyRunnerIds)] : null;
    const attachProvenance = (err: unknown, provenance: SyncProvenance): void => {
      if (err && typeof err === 'object') {
        (err as { syncProvenance?: SyncProvenance }).syncProvenance = provenance;
      }
    };
    if (this.isFollowerProxy()) {
      const resolveFollowerScope = () => this.activeScope ?? this.getCurrentScope();
      const startScope = resolveFollowerScope();
      const startGen = this.scopeGeneration;
      const buildCancelledResponse = (byScopeReset: boolean): ThreadsResponse => ({
        threads: [],
        buddies: [],
        counts: { total: 0, running: 0, needsYou: 0 },
        runners: [],
        errors: [],
        unhealthyRunners: [],
        directoryConfirmed: false,
        directoryComplete: false,
        runnersUnresolved: true,
        cancelled: true,
        ...(byScopeReset ? { cancelledByScopeReset: true } : {}),
        syncProvenance: attemptProvenance,
      });
      let attemptProvenance: SyncProvenance = {
        tabRole: 'standby',
        leaderBuildVersion: this.tabLeader.getLeaderBuildVersion() ?? 'unknown',
      };
      const preRpcMirroredLeaderId = this.mirroredAppStateLeaderTabId;
      const preRpcMirroredScope = this.mirroredAppState?.auth?.authenticated
        ? resolveAuthCacheScope(this.mirroredAppState.auth)
        : null;
      let resolvedListLeaderId: string | null = this.tabLeader.getLeaderTabId();
      let leaderChangedDuringList = false;
      const unsubListLeaderWatch = this.tabLeader.onLeaderChange((nextId) => {
        if (nextId !== resolvedListLeaderId) {
          leaderChangedDuringList = true;
        }
      });
      try {
        const rawRes = await this.runOrProxy<ThreadsResponse & { accountScope?: string | null }>(
          'listThreads',
          [status, limit, executorId, force, normalizedOnlyRunners, startScope],
          async () => {
            const localRes = await this.listThreadsForCaller(
              status,
              limit,
              executorId,
              force,
              this.tabLeader.tabId,
              normalizedOnlyRunners,
            );
            return {
              ...localRes,
              accountScope:
                this.scopeGeneration === startGen && resolveFollowerScope() === startScope
                  ? startScope
                  : (resolveFollowerScope() ?? null),
            };
          },
          {
            retryOnFailover: true,
            shouldRetry: () =>
              this.scopeGeneration === startGen && resolveFollowerScope() === startScope,
            timeoutMs: LIST_THREADS_RPC_TIMEOUT_MS,
            onLeaderId: (leaderTabId) => {
              if (leaderTabId && resolvedListLeaderId && leaderTabId !== resolvedListLeaderId) {
                leaderChangedDuringList = true;
              }
              if (leaderTabId) {
                resolvedListLeaderId = leaderTabId;
              }
            },
            onAttempt: (prov) => {
              attemptProvenance = prov;
            },
          },
        );
        if (this.scopeGeneration !== startGen || resolveFollowerScope() !== startScope) {
          return buildCancelledResponse(true);
        }
        const hasAccountScopeAck = Boolean(
          rawRes && typeof rawRes === 'object' && 'accountScope' in rawRes,
        );
        if (rawRes.cancelledByScopeReset) {
          this.triggerScopeMismatchSync();
          return buildCancelledResponse(true);
        }
        if (!hasAccountScopeAck) {
          this.tabLeader.requestUpgradeHandoff();
          const runnersVerBeforeVerify = this.cachedRunnersVersion;
          const deleteEpochBeforeVerify = this.deleteEpoch;
          if (
            !(await this.verifyPreUpgradeLeaderScope(
              startGen,
              startScope,
              resolvedListLeaderId,
              preRpcMirroredLeaderId,
              preRpcMirroredScope,
              () => leaderChangedDuringList,
            )) ||
            this.cachedRunnersVersion !== runnersVerBeforeVerify ||
            this.deleteEpoch !== deleteEpochBeforeVerify
          ) {
            return buildCancelledResponse(false);
          }
        } else if (rawRes.accountScope !== startScope) {
          this.triggerScopeMismatchSync();
          return buildCancelledResponse(true);
        }
        const { accountScope: _ackScope, ...res } = rawRes;
        if (
          !executorId &&
          !normalizedOnlyRunners &&
          Array.isArray(res.runners) &&
          !res.runnersUnresolved
        ) {
          if (res.directoryConfirmed !== false && res.directoryComplete !== false) {
            this.cachedRunners = res.runners.map((r) => ({ ...r }));
            this.cachedRunnersVersion += 1;
            this.cachedRunnersReplaceSeq += 1;
            if (resolvedListLeaderId) {
              this.cachedRunnersReplaceSeqByLeader.set(
                resolvedListLeaderId,
                this.cachedRunnersReplaceSeq,
              );
              this.pendingRunnerPatches.delete(resolvedListLeaderId);
            } else {
              this.pendingRunnerPatches.clear();
            }
          } else if (res.runners.length > 0) {
            const byId = new Map<string, RunnerDevice>(this.cachedRunners.map((r) => [r.deviceId, r]));
            const seq = ++this.cachedRunnersVersion;
            const leaderPatches =
              this.activeFullSyncCount > 0
                ? this.getPendingRunnerPatchesForLeader(resolvedListLeaderId)
                : null;
            for (const runner of res.runners) {
              byId.set(runner.deviceId, { ...runner });
              if (leaderPatches) {
                const prevPatch = leaderPatches.get(runner.deviceId) ?? {};
                leaderPatches.set(runner.deviceId, {
                  ...prevPatch,
                  snapshot: { seq, runner: { ...runner } },
                });
              }
            }
            this.cachedRunners = [...byId.values()];
          }
        }
        return { ...res, syncProvenance: attemptProvenance };
      } catch (err) {
        if (this.scopeGeneration !== startGen || resolveFollowerScope() !== startScope) {
          return buildCancelledResponse(true);
        }
        attachProvenance(err, attemptProvenance);
        throw err;
      } finally {
        unsubListLeaderWatch();
      }
    }
    const localProvenance: SyncProvenance = { tabRole: 'leader' };
    try {
      const res = await this.runTrackedLeaderOp(() =>
        this.listThreadsForCaller(
          status,
          limit,
          executorId,
          force,
          this.tabLeader.tabId,
          normalizedOnlyRunners,
        ),
      );
      return { ...res, syncProvenance: localProvenance };
    } catch (err) {
      attachProvenance(err, localProvenance);
      throw err;
    }
  }

  private async listThreadsForCaller(
    status: 'active' | 'archived' = 'active',
    limit = 80,
    executorId: string | null | undefined,
    force = false,
    callerTabId: string,
    onlyRunnerIds?: readonly string[] | null,
  ): Promise<ThreadsResponse> {
    const startGen = this.scopeGeneration;
    const currentCooldownEpoch = this.aggregator.getRunnerCooldownOverrideEpoch();
    const currentSuspendEpoch = this.controller.checkSuspendWake();
    const onlyKey =
      onlyRunnerIds && onlyRunnerIds.length > 0 ? [...new Set(onlyRunnerIds)].sort().join(',') : '*';
    const inflightKey = `${startGen}:${status}:${limit}:${executorId ?? '*'}:${onlyKey}:${force ? '1' : '0'}`;
    const fullKey = `${startGen}:${status}:${limit}:${executorId ?? '*'}:*:${force ? '1' : '0'}`;
    const fullForcedKey = `${startGen}:${status}:${limit}:${executorId ?? '*'}:*:1`;
    const isReusable = (entry: { cooldownEpoch: number; suspendEpoch: number } | undefined): boolean =>
      Boolean(
        entry &&
          entry.cooldownEpoch === currentCooldownEpoch &&
          entry.suspendEpoch === currentSuspendEpoch,
      );
    const exactExisting = this.inFlightListThreads.get(inflightKey);
    const compatibleFull =
      onlyKey !== '*'
        ? (this.inFlightListThreads.get(fullKey) ??
          (!force ? this.inFlightListThreads.get(fullForcedKey) : undefined))
        : undefined;
    const existing =
      (isReusable(exactExisting) ? exactExisting : undefined) ??
      (isReusable(compatibleFull) ? compatibleFull : undefined);
    if (existing && !existing.joinedTabs.has(callerTabId)) {
      existing.joinedTabs.add(callerTabId);
      return existing.promise;
    }
    const startScope = this.activeScope ?? this.getCurrentScope();
    const startRenameEpoch = this.renameEpoch;
    const startDeleteEpoch = this.deleteEpoch;
    const startModelSeqByThread = new Map(this.sessionModelMutationSeq);
    let work: Promise<ThreadsResponse> | null = null;
    work = (async () => {
      const {
        response: rawRes,
        authoritativeRunnerIds,
        hasAuthoritativeUpdate,
      } = await this.aggregator.syncAllDetailed({
        status,
        limitPerRunner: limit,
        executorId,
        onlyRunnerIds,
        force,
      });
      if (this.scopeGeneration !== startGen) {
        return {
          threads: [],
          buddies: [],
          counts: { total: 0, running: 0, needsYou: 0 },
          runners: [],
          errors: [],
          unhealthyRunners: [],
          directoryConfirmed: false,
          directoryComplete: false,
          runnersUnresolved: true,
          cancelled: true,
          cancelledByScopeReset: true,
          authoritative: false,
        };
      }
      if (authoritativeRunnerIds.length > 0) {
        const authoritativeSet = new Set(authoritativeRunnerIds);
        for (let i = 0; i < rawRes.threads.length; i += 1) {
          const thread = rawRes.threads[i]!;
          if (!authoritativeSet.has(thread.executorId)) continue;
          const startSeq = startModelSeqByThread.get(thread.id) ?? 0;
          const merged = this.mergeNewerModelFieldsIntoThread(thread, startSeq);
          if (merged !== thread) {
            rawRes.threads[i] = merged;
            const cachedThread = this.aggregator.getCachedThread(thread.id);
            if (cachedThread) {
              cachedThread.agentKind = merged.agentKind;
              cachedThread.model = merged.model;
              cachedThread.providerId = merged.providerId;
              cachedThread.agentDeviceId = merged.agentDeviceId;
              cachedThread.effort = merged.effort;
              cachedThread.fastMode = merged.fastMode;
            }
          }
          if (this.sessionModelFieldVersions.has(thread.id)) {
            this.syncSessionModelFieldsFromRead(
              thread.id,
              merged as unknown as Record<string, unknown>,
              startSeq,
            );
          }
        }
      }
      const res =
        this.scopeGeneration === startGen
          ? this.applyRecentDeletesToThreadsResponse(
              this.applyRecentRenamesToThreadsResponse(rawRes, startRenameEpoch, executorId),
              startDeleteEpoch,
              executorId,
            )
          : rawRes;
      const unresolvedInterruptedRunners = res.runnersUnresolved === true;
      const effectiveRes =
        this.scopeGeneration === startGen &&
        unresolvedInterruptedRunners &&
        onlyKey === '*' &&
        this.cachedRunners.length > 0
          ? { ...res, runners: this.cachedRunners.map((r) => ({ ...r })) }
          : res;
      if (
        startScope &&
        this.scopeGeneration === startGen &&
        this.activeScope === startScope &&
        !executorId
      ) {
        if (onlyKey === '*' && !unresolvedInterruptedRunners) {
          if (
            effectiveRes.directoryConfirmed !== false &&
            effectiveRes.directoryComplete !== false
          ) {
            this.cachedRunners = effectiveRes.runners.map((r) => ({ ...r }));
            this.cachedRunnersVersion += 1;
            this.cachedRunnersReplaceSeq += 1;
            this.pendingRunnerPatches.clear();
          } else if (effectiveRes.runners.length > 0) {
            const byId = new Map<string, RunnerDevice>(
              this.cachedRunners.map((r) => [r.deviceId, r]),
            );
            for (const runner of effectiveRes.runners) {
              byId.set(runner.deviceId, { ...runner });
            }
            this.cachedRunners = [...byId.values()];
            this.cachedRunnersVersion += 1;
          }
        }
        if (hasAuthoritativeUpdate) {
          this.hydratedStatuses.add(status);
          const persistedRes =
            onlyKey !== '*' && this.cachedRunners.length > 0
              ? { ...effectiveRes, runners: this.cachedRunners.map((r) => ({ ...r })) }
              : effectiveRes;
          const snapFpKey = `${startScope}::${status}`;
          const snapFp = computeThreadsSnapshotFingerprint(persistedRes);
          if (this.lastPersistedSnapshotFp.get(snapFpKey) !== snapFp) {
            void this.localCache.putThreadsSnapshot(startScope, status, persistedRes).then((ok) => {
              if (ok && this.scopeGeneration === startGen && this.activeScope === startScope) {
                this.lastPersistedSnapshotFp.set(snapFpKey, snapFp);
              }
            });
          }
          for (const deviceId of authoritativeRunnerIds) {
            const exported = this.aggregator.exportRunnerMeta(deviceId);
            // Always take the latest live alias snapshot from DeviceConfigSyncStore so a slow
            // thread sync can never overwrite a newer rename/deletion persisted by the picker.
            const liveAliases = this.deviceConfigs.peekLiveProjectAliases(deviceId);
            const patch = {
              ...(liveAliases ? { projectAliases: liveAliases } : {}),
              ...(exported.recentWorkdirs !== undefined
                ? { recentWorkdirs: exported.recentWorkdirs }
                : {}),
              ...(exported.buddies !== undefined ? { buddies: exported.buddies } : {}),
            };
            if (
              patch.projectAliases === undefined &&
              patch.recentWorkdirs === undefined &&
              patch.buddies === undefined
            ) {
              continue;
            }
            const metaFpKey = `${startScope}::${deviceId}::agg`;
            const aliasFpKey = `${startScope}::${deviceId}::projectAliases`;
            const aggNonAliasFp = JSON.stringify({
              recentWorkdirs: patch.recentWorkdirs ?? null,
              buddies: patch.buddies ?? null,
            });
            const nextAliasFp =
              patch.projectAliases !== undefined ? JSON.stringify(patch.projectAliases) : null;
            const aggNonAliasChanged =
              (patch.recentWorkdirs !== undefined || patch.buddies !== undefined) &&
              this.lastPersistedRunnerMetaFp.get(metaFpKey) !== aggNonAliasFp;
            const aliasChanged =
              nextAliasFp !== null && this.lastPersistedRunnerMetaFp.get(aliasFpKey) !== nextAliasFp;
            if (aggNonAliasChanged || aliasChanged) {
              void this.localCache.putRunnerMeta(startScope, deviceId, patch).then((ok) => {
                if (ok && this.scopeGeneration === startGen && this.activeScope === startScope) {
                  if (patch.recentWorkdirs !== undefined || patch.buddies !== undefined) {
                    this.lastPersistedRunnerMetaFp.set(metaFpKey, aggNonAliasFp);
                  }
                  if (nextAliasFp !== null) {
                    this.lastPersistedRunnerMetaFp.set(aliasFpKey, nextAliasFp);
                  }
                }
              });
            }
          }
        }
      }
      return { ...effectiveRes, authoritative: hasAuthoritativeUpdate };
    })().finally(() => {
      if (this.inFlightListThreads.get(inflightKey)?.promise === work) {
        this.inFlightListThreads.delete(inflightKey);
      }
    });
    this.inFlightListThreads.set(inflightKey, {
      promise: work,
      joinedTabs: new Set([callerTabId]),
      cooldownEpoch: currentCooldownEpoch,
      suspendEpoch: currentSuspendEpoch,
    });
    return work;
  }

  async createThread(
    payload: CreateThreadPayload,
  ): Promise<{ threadId: string | null; executorId: string; sessionId: string }> {
    const typedWorkingDir = payload.workingDir?.trim() ?? '';
    const createTimeoutMs =
      (typedWorkingDir && !isAbsoluteDevicePath(typedWorkingDir) ? RUNNER_INVOKE_BUDGET_MS : 0) +
      120_000 +
      Math.max(60_000, attachmentInvokeTimeoutMs(payload.attachments ?? [])) +
      15_000;
    const located =
      payload.uiLanguage !== undefined ? payload : { ...payload, uiLanguage: readRuntimeLocale() };
    return this.runOrProxy(
      'createThread',
      [located],
      async () => {
        const res = await this.createThreadLocal(located);
        this.emit({
          type: 'threads-changed',
          data: { reason: 'create-thread', threadId: res.threadId ?? undefined },
        });
        return res;
      },
      { timeoutMs: createTimeoutMs },
    );
  }

  /**
   * Desktop opens `workingDir` exactly as written, so a path it would have to interpret (`~/x`,
   * a relative one) is first expanded by the device against its own home directory. Whether the
   * directory can be used stays `maker:create-session`'s call: it also knows the device's SSH hosts.
   */
  private async resolveCreateWorkingDir(executorId: string, workingDir: string): Promise<string> {
    if (!workingDir || isAbsoluteDevicePath(workingDir)) return workingDir;
    try {
      const stat = await this.controller.invoke<Record<string, unknown>>(executorId, 'fs:stat-path', [
        { path: workingDir },
      ]);
      return (typeof stat?.resolvedPath === 'string' && stat.resolvedPath.trim()) || workingDir;
    } catch (err) {
      const message = err instanceof Error ? err.message : '';
      // A device too old to know the channel is left to judge the path as typed.
      if (deviceLacksChannel(err)) return workingDir;
      // The device reached the path and could not read it.
      if (message.includes('[FS_BROWSE_FAILED]')) {
        throw new Error(translateRuntime('runtime.errWorkdirUnavailable'));
      }
      throw err;
    }
  }

  private async createThreadLocal(
    payload: CreateThreadPayload,
  ): Promise<{ threadId: string | null; executorId: string; sessionId: string }> {
    const executorId = payload.executorId.trim();
    if (!executorId) throw new Error(translateRuntime('runtime.errSelectDevice'));
    const agentKind = payload.agentKind?.trim() || 'claude-code';
    const model = payload.model?.trim() || undefined;
    const providerId = payload.providerId?.trim() || undefined;
    const agentDeviceId = payload.agentDeviceId?.trim() || undefined;
    const effort = payload.effort?.trim() || undefined;
    const fastMode = payload.fastMode;
    const permissionMode = payload.permissionMode?.trim() || undefined;
    const firstPrompt = payload.prompt?.trim() ?? '';
    const attachments = payload.attachments ? [...payload.attachments] : [];

    const requestedSessionId = payload.sessionId?.trim() || undefined;
    const requestedThreadId = requestedSessionId ? makeThreadKey(executorId, requestedSessionId) : null;
    const initialStopGen = requestedThreadId
      ? (this.threadStopGeneration.get(requestedThreadId) ?? 0)
      : 0;
    const assertNotStopped = (
      targetThreadId: string,
      createdThread?: { threadId: string; executorId: string; sessionId: string },
    ) => {
      const requestedStopped =
        requestedThreadId !== null &&
        (this.threadStopGeneration.get(requestedThreadId) ?? 0) !== initialStopGen;
      const targetStopped =
        targetThreadId !== requestedThreadId &&
        (this.threadStopGeneration.get(targetThreadId) ?? 0) > 0;
      if (requestedStopped || targetStopped) {
        throw Object.assign(new Error('Message cancelled by Stop'), {
          code: 'CANCELLED_BY_STOP',
          ...(createdThread ? { createdThread } : {}),
        });
      }
    };
    // Resolved only now, so a Stop pressed while the device is being asked counts against this
    // send, whatever the device then answers.
    const workingDir = await this.resolveCreateWorkingDir(
      executorId,
      payload.workingDir?.trim() ?? '',
    ).finally(() => {
      if (requestedThreadId) assertNotStopped(requestedThreadId);
    });
    const createPayload: Record<string, unknown> = {
      ...(requestedSessionId ? { id: requestedSessionId } : {}),
      agentKind,
      ...(model ? { model } : {}),
      ...(providerId ? { providerId } : {}),
      ...(agentDeviceId ? { agentDeviceId } : {}),
      ...(effort ? { effort } : {}),
      ...(fastMode !== undefined ? { fastMode } : {}),
      ...(permissionMode ? { permissionMode } : {}),
      ...(workingDir ? { workingDir, workspaceKind: 'project' } : { workspaceKind: 'dialogue' }),
    };
    const created = (await this.controller
      .invoke<Record<string, unknown>>(executorId, 'maker:create-session', [createPayload])
      .catch((err: unknown) => {
        throw localizeWorkingDirError(err);
      })) as Record<string, unknown>;
    const sessionId =
      (typeof created?.sessionId === 'string' && created.sessionId) ||
      (typeof created?.id === 'string' && created.id) ||
      '';
    if (sessionId && (firstPrompt || attachments.length > 0)) {
      const createdThread = {
        threadId: makeThreadKey(executorId, sessionId),
        executorId,
        sessionId,
      };
      assertNotStopped(createdThread.threadId, createdThread);
      await this.controller
        .subscribe(executorId, ['sessions', `session:${sessionId}` as Topic])
        .then(() => {
          this.confirmedThreadSubscriptions.add(createdThread.threadId);
          if (!this.tabHub.isThreadSubscribed(createdThread.threadId)) {
            this.creationOnlySubscriptions.add(createdThread.threadId);
          }
        })
        .catch(() => undefined);
      assertNotStopped(createdThread.threadId, createdThread);
      const resolvedWorkingDir =
        workingDir || (typeof created?.workDir === 'string' ? created.workDir.trim() : '');
      const queued = buildQueuedMessagePayload({
        text: firstPrompt,
        attachments,
        agentKind,
        workingDir: resolvedWorkingDir,
        model,
        effort,
        permissionMode,
        fastMode,
        providerId,
        slashCommandRanges: payload.slashCommandRanges,
        clientId: payload.clientId,
        uiLanguage: payload.uiLanguage ?? readRuntimeLocale(),
      });
      const invokeOpts = {
        ...(attachments.length > 0 ? { timeoutMs: attachmentInvokeTimeoutMs(attachments) } : {}),
        beforeDispatch: () => assertNotStopped(createdThread.threadId, createdThread),
      };
      const cancelKey = `${createdThread.threadId}::${queued.clientId}`;
      const untrackPending = this.trackPendingEnqueue(createdThread.threadId, queued.clientId);
      const enqueueScopeGen = this.scopeGeneration;
      try {
        const enqueued = normalizeInputProjection(
          await this.controller.invoke(
            executorId,
            'maker:input:enqueue',
            [sessionId, queued, { sendAtMs: Date.now() }],
            invokeOpts,
          ),
        );
        if (
          this.scopeGeneration === enqueueScopeGen &&
          enqueued?.unsentInputs?.some((entry) => entry.item.clientId === queued.clientId)
        ) {
          const snap = this.liveThreads.applyInputProjection(createdThread.threadId, enqueued);
          if (snap) this.emit({ type: 'thread-live-state', data: snap });
        }
        if (this.cancelledEnqueueClientIds.delete(cancelKey)) {
          throw Object.assign(new Error('Message cancelled by Stop'), {
            code: 'CANCELLED_BY_STOP',
            createdThread,
          });
        }
      } catch (err) {
        if (err && typeof err === 'object' && (err as { code?: unknown }).code === 'CANCELLED_BY_STOP') {
          this.cancelledEnqueueClientIds.delete(cancelKey);
          (err as Error & { createdThread?: typeof createdThread }).createdThread = createdThread;
          throw err;
        }
        if (this.cancelledEnqueueClientIds.delete(cancelKey)) {
          throw Object.assign(new Error('Message cancelled by Stop'), {
            code: 'CANCELLED_BY_STOP',
            createdThread,
          });
        }
        const accepted =
          isTimeoutInvokeError(err) &&
          (await this.wasMessageAccepted(executorId, sessionId, queued.clientId));
        if (!accepted) {
          const wrapped = err instanceof Error ? err : new Error(String(err));
          (wrapped as Error & { createdThread?: typeof createdThread }).createdThread = createdThread;
          throw wrapped;
        }
      } finally {
        untrackPending();
      }
    }
    return {
      threadId: sessionId ? makeThreadKey(executorId, sessionId) : null,
      executorId,
      sessionId,
    };
  }

  async getThreadMessages(threadId: string, limit = 80): Promise<ThreadMessagesResponse> {
    if (this.isFollowerProxy()) {
      const startGen = this.scopeGeneration;
      const startHistoryGen = this.threadHistoryGeneration.get(threadId) ?? 0;
      const startedAtSeq = this.liveThreads.getEventSeq(threadId);
      this.beginThreadOp(threadId);
      try {
        const liveResult = await this.runOrProxy<ThreadMessagesResponse>(
          'getThreadMessages',
          [threadId, limit],
          () => this.getThreadMessages(threadId, limit),
          { retryOnFailover: true },
        );
        if (
          this.scopeGeneration === startGen &&
          (this.threadHistoryGeneration.get(threadId) ?? 0) === startHistoryGen
        ) {
          this.speculativeThreadKeys.delete(threadId);
          this.setMemThreadMessages(
            threadId,
            boundThreadMessagesResponse(liveResult, DEFAULT_MAX_MESSAGES_PER_THREAD),
          );
          this.liveThreads.applyMessagesResponse(threadId, liveResult, { startedAtSeq });
        }
        return liveResult;
      } finally {
        this.endThreadOp(threadId);
      }
    }
    return this.runTrackedLeaderOp(() =>
      this.getThreadMessagesForCaller(threadId, limit, this.tabLeader.tabId),
    );
  }

  private async getThreadMessagesForCaller(
    threadId: string,
    limit = 80,
    callerTabId: string,
  ): Promise<ThreadMessagesResponse> {
    const parsed = parseThreadKey(threadId);
    if (!parsed) throw new Error('Invalid thread id');
    const { executorId, sessionId } = parsed;
    const startGen = this.scopeGeneration;
    const boundedLimit = Math.min(Math.max(1, limit), 100);
    const startedAtSeq = this.liveThreads.getEventSeq(threadId);
    const inflightKey = `${startGen}:${threadId}:${boundedLimit}:${startedAtSeq}`;
    const existingRead = this.inFlightThreadMessageReads.get(inflightKey);
    if (existingRead && !existingRead.joinedTabs.has(callerTabId)) {
      existingRead.joinedTabs.add(callerTabId);
      return existingRead.promise;
    }

    const startScope = this.activeScope ?? this.getCurrentScope();
    const startModelMutationSeq = this.sessionModelMutationSeq.get(threadId) ?? 0;
    this.beginThreadOp(threadId);
    const fetchSeq = (this.threadMessagesFetchSeq.get(threadId) ?? 0) + 1;
    this.threadMessagesFetchSeq.set(threadId, fetchSeq);
    const startHistoryGen = this.threadHistoryGeneration.get(threadId) ?? 0;
    this.inFlightFetchCount.set(threadId, (this.inFlightFetchCount.get(threadId) ?? 0) + 1);
    if (!this.inFlightPushedMessages.has(threadId)) {
      this.inFlightPushedMessages.set(threadId, []);
    }
    if (!this.inFlightTurnCostPatches.has(threadId)) {
      this.inFlightTurnCostPatches.set(threadId, new Map());
    }
    if (!this.inFlightHistoryWorkPatches.has(threadId)) {
      this.inFlightHistoryWorkPatches.set(threadId, []);
    }
    const pageSize = boundedLimit;
    const fetchLimit = pageSize < 100 ? pageSize + 1 : 100;

    let work: Promise<ThreadMessagesResponse> | null = null;
    work = (async () => {
      try {
        let sessionFetchFailed = false;
        let pendingFetchFailed = false;
        const [pageResult, rawSession, pendingInteractions, inTurn] = await Promise.all([
          this.fetchLatestHistoryPage(executorId, sessionId, pageSize, fetchLimit),
          this.controller
            .invoke<Record<string, unknown> | null>(executorId, 'local-db:sessions:get', [sessionId])
            .catch(() => {
              sessionFetchFailed = true;
              return null;
            }),
          this.controller
            .invoke<ThreadMessagesResponse['pendingInteractions']>(
              executorId,
              'maker:get-pending-interactions',
              [sessionId],
            )
            .catch(() => {
              pendingFetchFailed = true;
              return [];
            }),
          this.controller.invoke<boolean>(executorId, 'maker:session-in-turn', [sessionId]).catch(() => false),
        ]);
        const prevCached = this.threadMessagesMemCache.get(threadId);
        const effectiveRawSession = sessionFetchFailed ? (prevCached?.session ?? null) : rawSession;
        const session = this.mergeNewerModelFieldsIntoSession(
          threadId,
          effectiveRawSession,
          startModelMutationSeq,
        );
        const { messages: baseList, hasMoreOlder } = pageResult;
        const midFlightPushes = this.inFlightPushedMessages.get(threadId) ?? [];
        let mergedList = [...baseList];
        for (const pushed of midFlightPushes) {
          const dup =
            mergedList.some(
              (m) => (m.id && m.id === pushed.id) || (m.clientId && m.clientId === pushed.clientId),
            ) || isBufferedPushCoveredByHistoryWork(pushed, mergedList);
          // The read may predate the write that closed a plan row; its buffered closing version wins.
          const closed = replaceWithSettledRow(mergedList, pushed);
          if (closed) mergedList = closed;
          else if (!dup) mergedList.push(pushed);
        }
        const midFlightTurnCosts = this.inFlightTurnCostPatches.get(threadId);
        if (midFlightTurnCosts && midFlightTurnCosts.size > 0) {
          for (const [clientId, patch] of midFlightTurnCosts) {
            const patched = applyTurnCostPatchToMessages(mergedList, clientId, patch);
            if (patched) mergedList = patched;
          }
        }
        const midFlightWorkPatches = this.inFlightHistoryWorkPatches.get(threadId);
        if (midFlightWorkPatches && midFlightWorkPatches.length > 0) {
          for (const workPatch of midFlightWorkPatches) {
            const applied = applyHistoryWorkPatchToMessages(mergedList, workPatch);
            if (applied.matched) {
              mergedList = applied.messages;
            }
          }
        }
        const liveResult: ThreadMessagesResponse = {
          threadId,
          executorId,
          sessionId,
          session,
          messages: mergedList,
          pendingInteractions,
          pendingInteractionsKnown: !pendingFetchFailed,
          inTurn,
          hasMoreOlder,
        };
        const isNewestFetch = this.threadMessagesFetchSeq.get(threadId) === fetchSeq;
        if (this.scopeGeneration === startGen && isNewestFetch) {
          this.syncSessionModelFieldsFromRead(threadId, session, startModelMutationSeq);
          this.threadMessagesLiveVersion.set(
            threadId,
            (this.threadMessagesLiveVersion.get(threadId) ?? 0) + 1,
          );
          const prevClearedAt = extractSessionClearedAt(prevCached?.session);
          const freshClearedAt = sessionFetchFailed ? prevClearedAt : extractSessionClearedAt(session);
          const clearedBoundaryChanged =
            !sessionFetchFailed && Boolean(prevCached) && prevClearedAt !== freshClearedAt;

          if (
            startScope &&
            this.activeScope === startScope &&
            (!hasMoreOlder || clearedBoundaryChanged)
          ) {
            if (clearedBoundaryChanged) {
              this.clearWorkDetailsCacheForThread(threadId);
            }
            this.validatedOlderAnchors.delete(threadId);
            this.pendingOfflineRevalidations.delete(threadId);
            void this.localCache.clearThreadHistoryPages(startScope, threadId);
          } else if (startScope && this.activeScope === startScope && !sessionFetchFailed) {
            // Live refresh succeeded on a still-valid history window: revalidate any cached
            // pages that were served while offline before connectivity returned.
            this.flushPendingOfflineRevalidationsForThread(threadId);
          }

          let cacheCandidateMessages = mergedList;
          let cacheHasMoreOlder = hasMoreOlder;
          let preservedHotPrefix: RawMessage[] = [];
          const deletedMidFetch = (this.threadHistoryGeneration.get(threadId) ?? 0) !== startHistoryGen;
          if (prevCached && hasMoreOlder && !clearedBoundaryChanged && !deletedMidFetch) {
            const reconciled = mergeFreshLatestPage({
              prevMessages: unwrapMessages(prevCached.messages),
              prevHasMoreOlder: prevCached.hasMoreOlder,
              prevClearedAt,
              freshPage: mergedList,
              freshHasMoreOlder: hasMoreOlder,
              freshClearedAt,
            });
            cacheCandidateMessages = reconciled.messages;
            cacheHasMoreOlder = reconciled.hasMoreOlder;
            if (reconciled.preservedOlder && reconciled.messages.length > mergedList.length) {
              preservedHotPrefix = reconciled.messages.slice(
                0,
                reconciled.messages.length - mergedList.length,
              );
            }
          }

          const sortedCandidates = unwrapMessages(cacheCandidateMessages);
          const bounded = boundThreadMessagesResponse(
            { ...liveResult, messages: sortedCandidates, hasMoreOlder: cacheHasMoreOlder },
            DEFAULT_MAX_MESSAGES_PER_THREAD,
          );
          const boundedList = unwrapMessages(bounded.messages);

          // If merging a fresh tail pushed older contiguous messages past the hot-tail cap,
          // spill them into `threadHistoryPages` so they remain instantly available offline.
          if (
            startScope &&
            this.activeScope === startScope &&
            !sessionFetchFailed &&
            sortedCandidates.length > boundedList.length
          ) {
            const anchorId = boundedList[0]?.id?.trim();
            const overflow = sortedCandidates.slice(
              0,
              sortedCandidates.length - boundedList.length,
            );
            if (anchorId && overflow.length > 0) {
              void this.localCache.putOlderThreadHistoryPage(startScope, threadId, {
                anchorId,
                messages: overflow,
                reachedStart: !cacheHasMoreOlder,
                clearedAt: freshClearedAt,
              });
            }
          }

          this.speculativeThreadKeys.delete(threadId);
          this.setMemThreadMessages(threadId, bounded);
          const liveSnap = this.liveThreads.applyMessagesResponse(threadId, liveResult, {
            startedAtSeq,
          });
          this.emit({ type: 'thread-live-state', data: liveSnap });
          if (startScope && this.activeScope === startScope) {
            this.persistThreadMessagesIfChanged(startScope, startGen, threadId, bounded, {
              immediate: true,
            });
          }

          // Revalidate any preserved hot-cache prefix older than the fresh latest page once
          // per connection epoch so rows deleted while disconnected cannot stay cached forever.
          if (
            startScope &&
            this.activeScope === startScope &&
            !sessionFetchFailed &&
            preservedHotPrefix.length > 0
          ) {
            const prefixAnchor = mergedList[0];
            const prefixAnchorId = prefixAnchor?.id?.trim();
            if (prefixAnchorId && !this.validatedOlderAnchors.get(threadId)?.has(prefixAnchorId)) {
              const prefixSlice =
                preservedHotPrefix.length > 100
                  ? preservedHotPrefix.slice(preservedHotPrefix.length - 100)
                  : preservedHotPrefix;
              this.scheduleOlderAnchorRevalidation({
                scope: startScope,
                startGen,
                startHistoryGen,
                threadId,
                executorId,
                sessionId,
                beforeId: prefixAnchorId,
                beforeTs: parseMessageTimestamp(prefixAnchor?.createdAt) ?? undefined,
                beforeRowid:
                  typeof prefixAnchor?.rowid === 'number' && Number.isFinite(prefixAnchor.rowid)
                    ? prefixAnchor.rowid
                    : undefined,
                pageSize: Math.min(Math.max(1, prefixSlice.length), 100),
                clearedAt: freshClearedAt,
                cachedMessages: prefixSlice,
                cachedHasMoreOlder:
                  preservedHotPrefix.length > prefixSlice.length ? true : cacheHasMoreOlder,
              });
            }
          }
        }
        return liveResult;
      } finally {
        if (this.inFlightThreadMessageReads.get(inflightKey)?.promise === work) {
          this.inFlightThreadMessageReads.delete(inflightKey);
        }
        if (this.scopeGeneration === startGen) {
          const rem = (this.inFlightFetchCount.get(threadId) ?? 0) - 1;
          if (rem <= 0) {
            this.inFlightFetchCount.delete(threadId);
            this.inFlightPushedMessages.delete(threadId);
            this.inFlightTurnCostPatches.delete(threadId);
            this.inFlightHistoryWorkPatches.delete(threadId);
          } else {
            this.inFlightFetchCount.set(threadId, rem);
          }
          this.endThreadOp(threadId);
        }
      }
    })();
    this.inFlightThreadMessageReads.set(inflightKey, {
      promise: work,
      joinedTabs: new Set([callerTabId]),
    });
    return work;
  }

  /**
   * Loads the next older page of messages strictly before the given cursor, checking
   * the local IndexedDB chunk cache first (zero latency, works offline) before falling
   * back to `local-db:messages:list` over device-link and persisting fetched pages locally.
   */
  async loadOlderThreadMessages(
    threadId: string,
    opts: {
      beforeId?: string;
      beforeTs?: number;
      beforeRowid?: number;
      limit?: number;
      clearedAt?: number | null;
      cacheOnly?: boolean;
    },
  ): Promise<OlderThreadMessagesResponse> {
    if (this.isFollowerProxy()) {
      return this.runOrProxy<OlderThreadMessagesResponse>(
        'loadOlderThreadMessages',
        [threadId, opts],
        () => this.loadOlderThreadMessages(threadId, opts),
        { retryOnFailover: true },
      );
    }
    const parsed = parseThreadKey(threadId);
    if (!parsed) throw new Error('Invalid thread id');
    const { executorId, sessionId } = parsed;
    const pageSize = Math.min(Math.max(1, opts.limit ?? 80), 100);
    const startGen = this.scopeGeneration;
    const startScope = this.activeScope ?? this.getCurrentScope();
    const beforeId = typeof opts.beforeId === 'string' && opts.beforeId.trim() ? opts.beforeId.trim() : undefined;
    const beforeTs = typeof opts.beforeTs === 'number' && Number.isFinite(opts.beforeTs) ? opts.beforeTs : undefined;
    const beforeRowid =
      typeof opts.beforeRowid === 'number' && Number.isFinite(opts.beforeRowid) ? opts.beforeRowid : undefined;
    const clearedAt =
      opts.clearedAt !== undefined
        ? opts.clearedAt
        : extractSessionClearedAt(this.threadMessagesMemCache.get(threadId)?.session);

    if (!beforeId && beforeTs === undefined) {
      return { threadId, messages: [], hasMoreOlder: false, source: 'cache' };
    }

    this.beginThreadOp(threadId);
    const startHistoryGen = this.threadHistoryGeneration.get(threadId) ?? 0;

    try {
      // 1. Local IndexedDB cache lookup (instant, works even when runner is offline).
      if (startScope && beforeId) {
        const cached = await this.localCache.getOlderThreadHistoryPage(
          startScope,
          threadId,
          beforeId,
          clearedAt,
          pageSize,
        );
        if (
          this.scopeGeneration !== startGen ||
          this.activeScope !== startScope ||
          (this.threadHistoryGeneration.get(threadId) ?? 0) !== startHistoryGen
        ) {
          return { threadId, messages: [], hasMoreOlder: false, source: 'cache' };
        }
        if (cached !== null) {
          // Stale-While-Revalidate: serve cached history instantaneously, and when online
          // after a subscription gap silently revalidate once against the runner so turns
          // deleted while disconnected cannot stay visible. When offline (`cacheOnly`),
          // record the unvalidated anchor so reconnecting flushes revalidation even if the
          // user already paged to the start (`hasMoreOlder: false`).
          if (!opts.cacheOnly && !this.validatedOlderAnchors.get(threadId)?.has(beforeId)) {
            this.scheduleOlderAnchorRevalidation({
              scope: startScope,
              startGen,
              startHistoryGen,
              threadId,
              executorId,
              sessionId,
              beforeId,
              beforeTs,
              beforeRowid,
              pageSize,
              clearedAt,
              cachedMessages: cached.messages,
              cachedHasMoreOlder: cached.hasMoreOlder,
            });
          } else if (opts.cacheOnly && !this.validatedOlderAnchors.get(threadId)?.has(beforeId)) {
            this.queuePendingOfflineRevalidation(threadId, {
              scope: startScope,
              executorId,
              sessionId,
              beforeId,
              beforeTs,
              beforeRowid,
              pageSize,
              clearedAt,
              cachedMessages: cached.messages,
              cachedHasMoreOlder: cached.hasMoreOlder,
            });
          }
          return {
            threadId,
            messages: cached.messages,
            hasMoreOlder: cached.hasMoreOlder,
            source: 'cache',
          };
        }
      }

      if (opts.cacheOnly) {
        return { threadId, messages: [], hasMoreOlder: true, source: 'cache' };
      }

      // 2. Remote fetch from runner over device-link with `limit + 1` probe.
      const remote = await this.runTrackedLeaderOp(() =>
        this.fetchOlderRemotePage({
          executorId,
          sessionId,
          beforeId,
          beforeTs,
          beforeRowid,
          pageSize,
        }),
      );

      if (
        this.scopeGeneration !== startGen ||
        (this.threadHistoryGeneration.get(threadId) ?? 0) !== startHistoryGen
      ) {
        return { threadId, messages: [], hasMoreOlder: true, source: 'remote' };
      }

      if (beforeId && !remote.rejectedNewerThanCursor) {
        this.markOlderAnchorValidated(threadId, {
          scope: startScope,
          executorId,
          sessionId,
          beforeId,
          beforeTs,
          beforeRowid,
          pageSize,
          clearedAt,
          cachedMessages: remote.messages,
          cachedHasMoreOlder: remote.hasMoreOlder,
        });
      }

      // 3. Persist fetched page into IndexedDB so future scroll-ups & offline reads are instant.
      if (
        startScope &&
        beforeId &&
        this.scopeGeneration === startGen &&
        this.activeScope === startScope &&
        !remote.rejectedNewerThanCursor
      ) {
        void this.localCache.putOlderThreadHistoryPage(startScope, threadId, {
          anchorId: beforeId,
          messages: remote.messages,
          reachedStart: !remote.hasMoreOlder,
          clearedAt,
        });
      }

      return {
        threadId,
        messages: remote.messages,
        hasMoreOlder: remote.hasMoreOlder,
        source: 'remote',
      };
    } finally {
      if (this.scopeGeneration === startGen) {
        this.endThreadOp(threadId);
      }
    }
  }

  private clearWorkDetailsCacheForThread(threadId: string): void {
    const prefix = `${threadId}\0`;
    for (const key of this.workDetailsCache.keys()) {
      if (key.startsWith(prefix)) {
        this.workDetailsCache.delete(key);
      }
    }
  }

  private shouldTryHistoryView(executorId: string): boolean {
    if (this.historyViewUnsupportedExecutors.has(executorId)) return false;
    const cap = this.controller.peerSupportsCapability?.(
      executorId,
      DEVICE_LINK_CAPABILITY_HISTORY_VIEW_V1,
    );
    if (cap === false) return false;
    return true;
  }

  private triggerGeneratedImageRecovery(executorId: string, sessionId: string): void {
    const key = `${executorId}::${sessionId}`;
    const now = Date.now();
    const last = this.generatedImageRecoveryAt.get(key) ?? 0;
    if (now - last < 15_000) return;
    if (this.generatedImageRecoveryAt.size >= 256) {
      const oldest = this.generatedImageRecoveryAt.keys().next().value;
      if (oldest) this.generatedImageRecoveryAt.delete(oldest);
    }
    this.generatedImageRecoveryAt.set(key, now);
    // Desktop/Host `local-db:messages:view` reads outlines and intentionally skips
    // `recoverGeneratedImagesForHistory`; a 1-row first-page `local-db:messages:list`
    // triggers background image recovery without transferring raw history or clearing
    // the active `historyView` folded-push record.
    void this.controller
      .invoke(executorId, 'local-db:messages:list', [sessionId, { limit: 1 }])
      .catch(() => undefined);
  }

  private async fetchLatestHistoryPage(
    executorId: string,
    sessionId: string,
    pageSize: number,
    fetchLimit: number,
  ): Promise<{ messages: RawMessage[]; hasMoreOlder: boolean }> {
    if (this.shouldTryHistoryView(executorId)) {
      try {
        const raw = await this.controller.invoke(executorId, 'local-db:messages:view', [
          sessionId,
          { lazyDetails: true, workLines: true },
        ]);
        if (isHistoryViewPage(raw)) {
          this.triggerGeneratedImageRecovery(executorId, sessionId);
          const flat = flattenHistoryViewPage(raw);
          return { messages: flat.messages, hasMoreOlder: flat.hasMoreOlder };
        }
      } catch (err) {
        if (isHistoryViewPermanentlyUnsupported(err)) {
          this.historyViewUnsupportedExecutors.add(executorId);
        }
        if (!isHistoryViewUnavailable(err)) {
          throw err;
        }
      }
    }
    const messages = await this.controller.invoke(executorId, 'local-db:messages:list', [
      sessionId,
      { limit: fetchLimit },
    ]);
    return resolvePagedMessages(messages, pageSize, fetchLimit);
  }

  /**
   * Loads raw messages for a deferred collapsed work group on demand via
   * `local-db:messages:work-details`, paginating boundedly per attempt and returning
   * `nextCursor` when the per-attempt cap is hit so callers can resume without re-reading.
   * Stops immediately when `opts.signal` aborts or scope/history invalidates,
   * and never caches an incomplete (truncated) prefix as complete.
   */
  async loadThreadWorkDetails(
    threadId: string,
    ref: HistoryWorkReference & { revision?: string },
    opts?: { signal?: AbortSignal; after?: string },
  ): Promise<{ messages: RawMessage[]; complete: boolean; nextCursor: string | null }> {
    if (this.isFollowerProxy()) {
      return this.runOrProxy<{ messages: RawMessage[]; complete: boolean; nextCursor: string | null }>(
        'loadThreadWorkDetails',
        [threadId, ref, opts?.after ? { after: opts.after } : undefined],
        () => this.loadThreadWorkDetails(threadId, ref, opts),
        { retryOnFailover: true, signal: opts?.signal },
      );
    }
    const parsed = parseThreadKey(threadId);
    if (!parsed) throw new Error('Invalid thread id');
    const { executorId, sessionId } = parsed;
    const startGen = this.scopeGeneration;
    const startScope = this.activeScope;
    const startHistoryGen = this.threadHistoryGeneration.get(threadId) ?? 0;
    const isInvalidated = () =>
      this.scopeGeneration !== startGen ||
      this.activeScope !== startScope ||
      (this.threadHistoryGeneration.get(threadId) ?? 0) !== startHistoryGen;
    const assertActive = () => {
      if (opts?.signal?.aborted) {
        throw new DOMException('Aborted', 'AbortError');
      }
      if (isInvalidated()) {
        throw new Error('History work details invalidated');
      }
    };

    assertActive();
    const resumeAfter = opts?.after?.trim() || undefined;
    const cacheKey = `${threadId}\0${ref.key}\0${ref.firstMessageId}\0${ref.lastMessageId}\0${ref.revision ?? ''}`;
    if (!resumeAfter) {
      const cached = this.workDetailsCache.get(cacheKey);
      if (cached) {
        this.workDetailsCache.delete(cacheKey);
        this.workDetailsCache.set(cacheKey, cached);
        return { messages: cached, complete: true, nextCursor: null };
      }
    }

    const requestRef: HistoryWorkReference = {
      key: ref.key,
      firstMessageId: ref.firstMessageId,
      lastMessageId: ref.lastMessageId,
      ...(ref.firstStoredMessageId ? { firstStoredMessageId: ref.firstStoredMessageId } : {}),
      ...(ref.lastStoredMessageId ? { lastStoredMessageId: ref.lastStoredMessageId } : {}),
      ...(Array.isArray(ref.liveMessageIds) ? { liveMessageIds: ref.liveMessageIds } : {}),
      ...(ref.parentToolUseId ? { parentToolUseId: ref.parentToolUseId } : {}),
    };

    const WORK_DETAILS_MAX_PAGES_PER_BATCH = 15;
    const WORK_DETAILS_BATCH_DEADLINE_MS = 20_000;
    const WORK_DETAILS_MIN_NEXT_PAGE_BUDGET_MS = 1_500;
    const result = await this.runTrackedLeaderOp(async () => {
      const rows: RawMessage[] = [];
      const seenIds = new Set<string>();
      const seenCursors = new Set<string>();
      const batchStartedAt = Date.now();
      let after: string | undefined = resumeAfter;
      let complete = false;
      let nextCursor: string | null = null;
      if (after) seenCursors.add(after);
      for (let pageIndex = 0; pageIndex < WORK_DETAILS_MAX_PAGES_PER_BATCH; pageIndex += 1) {
        const remainingMs = WORK_DETAILS_BATCH_DEADLINE_MS - (Date.now() - batchStartedAt);
        if (pageIndex > 0 && remainingMs < WORK_DETAILS_MIN_NEXT_PAGE_BUDGET_MS) {
          complete = false;
          break;
        }
        assertActive();
        let raw: unknown;
        try {
          raw = await this.controller.invoke(
            executorId,
            'local-db:messages:work-details',
            [sessionId, requestRef, after ? { after } : {}],
            { timeoutMs: Math.max(WORK_DETAILS_MIN_NEXT_PAGE_BUDGET_MS, remainingMs) },
          );
        } catch (err) {
          assertActive();
          // If a follow-up page times out after we already collected earlier pages, return
          // partial progress + `nextCursor` instead of discarding the batch.
          if (pageIndex > 0 && nextCursor && /timeout|timed out/i.test(String(err))) {
            complete = false;
            break;
          }
          throw err;
        }
        assertActive();
        if (!isHistoryDetailPage(raw)) {
          throw new Error('History work details are unavailable');
        }
        for (const msg of raw.messages as RawMessage[]) {
          if (!msg || typeof msg !== 'object') continue;
          const identity = msg.id || msg.clientId;
          if (identity && seenIds.has(identity)) continue;
          if (identity) seenIds.add(identity);
          rows.push(msg);
        }
        if (!raw.hasMore || !raw.nextCursor) {
          complete = true;
          nextCursor = null;
          break;
        }
        if (seenCursors.has(raw.nextCursor)) {
          complete = false;
          nextCursor = null;
          break;
        }
        seenCursors.add(raw.nextCursor);
        after = raw.nextCursor;
        nextCursor = raw.nextCursor;
      }
      return { messages: unwrapMessages(rows), complete, nextCursor: complete ? null : nextCursor };
    });

    assertActive();
    if (!resumeAfter && result.complete && ref.revision) {
      if (this.workDetailsCache.size >= 40) {
        const oldestKey = this.workDetailsCache.keys().next().value;
        if (oldestKey) this.workDetailsCache.delete(oldestKey);
      }
      this.workDetailsCache.set(cacheKey, result.messages);
    }
    return result;
  }

  private async fetchOlderRemotePage(params: {
    executorId: string;
    sessionId: string;
    beforeId?: string;
    beforeTs?: number;
    beforeRowid?: number;
    pageSize: number;
  }): Promise<{
    messages: RawMessage[];
    hasMoreOlder: boolean;
    rejectedNewerThanCursor: boolean;
  }> {
    const { executorId, sessionId, beforeId, beforeTs, beforeRowid, pageSize } = params;

    if (beforeId && this.shouldTryHistoryView(executorId)) {
      try {
        const rawView = await this.controller.invoke(executorId, 'local-db:messages:view', [
          sessionId,
          { before: beforeId, lazyDetails: true },
        ]);
        if (isHistoryViewPage(rawView)) {
          const flat = flattenHistoryViewPage(rawView);
          // Projected history-view pages are cursor-sliced by the host (`before: beforeId`).
          // Folded work/subagent placeholders carry clamped display timestamps that can exceed
          // `beforeTs`, so rely on the host cursor rather than raw timestamp filtering.
          const seen = new Set<string>([beforeId]);
          const projected: RawMessage[] = [];
          for (const msg of flat.messages) {
            if (msg.id && seen.has(msg.id)) continue;
            if (msg.id) seen.add(msg.id);
            projected.push(msg);
          }
          return {
            messages: projected,
            hasMoreOlder: projected.length > 0 && flat.hasMoreOlder,
            rejectedNewerThanCursor: false,
          };
        }
      } catch (err) {
        if (isHistoryViewPermanentlyUnsupported(err)) {
          this.historyViewUnsupportedExecutors.add(executorId);
        }
        const recoverable =
          isHistoryViewUnavailable(err) || /History range changed|NOT_FOUND/i.test(String(err));
        if (!recoverable) {
          throw err;
        }
      }
    }

    const fetchLimit = pageSize < 100 ? pageSize + 1 : 100;
    const invokeRawList = async (query: { before?: string; beforeTs?: number }) => {
      const listOpts: Record<string, unknown> = { limit: fetchLimit, ...query };
      return this.controller.invoke(executorId, 'local-db:messages:list', [sessionId, listOpts]);
    };

    const fetchByTimestamp = async (): Promise<{
      messages: RawMessage[];
      hasMoreOlder: boolean;
      rejectedNewerThanCursor: boolean;
    }> => {
      if (beforeTs === undefined) {
        return { messages: [], hasMoreOlder: false, rejectedNewerThanCursor: false };
      }
      // Desktop SQLite queries `createdAt < beforeTs` strictly. When `beforeRowid` is
      // known, include the cursor's millisecond (`beforeTs + 1`) so earlier rows sharing
      // the same millisecond (`rowid < beforeRowid`) are preserved, then filter locally.
      const inclusiveTs = beforeRowid !== undefined ? beforeTs + 1 : beforeTs;
      const runTsQuery = async (queryTs: number) => {
        const raw = await invokeRawList({ beforeTs: queryTs });
        const unwrapped = unwrapMessages(raw);
        const filtered = filterStrictlyOlderMessages(unwrapped, {
          beforeId,
          beforeTs,
          beforeRowid,
        });
        const effectiveMessages =
          filtered.messages.length > pageSize
            ? filtered.messages.slice(filtered.messages.length - pageSize)
            : filtered.messages;
        const trimmedByTransport = hasRemoteRowsTrimmed(raw);
        const hitFetchLimit = unwrapped.length >= fetchLimit;
        const hasMoreOlder =
          effectiveMessages.length > 0 &&
          (trimmedByTransport || filtered.messages.length > pageSize || hitFetchLimit);
        return {
          messages: effectiveMessages,
          hasMoreOlder,
          hitFetchLimit,
        };
      };

      let result = await runTsQuery(inclusiveTs);
      // Guard against a pathological burst where >fetchLimit rows share `beforeTs` with
      // `rowid >= beforeRowid`: fall back once to strict `beforeTs` so earlier history stays reachable.
      if (inclusiveTs !== beforeTs && result.messages.length === 0 && result.hitFetchLimit) {
        result = await runTsQuery(beforeTs);
      }
      return {
        messages: result.messages,
        hasMoreOlder: result.hasMoreOlder,
        rejectedNewerThanCursor: false,
      };
    };

    if (!beforeId) {
      return fetchByTimestamp();
    }

    const raw = await invokeRawList({ before: beforeId });
    const page = resolvePagedMessages(raw, pageSize, fetchLimit);
    const filtered = filterStrictlyOlderMessages(page.messages, {
      beforeId,
      beforeTs,
      beforeRowid,
    });

    // If `beforeId` was missing on Desktop (so Desktop fell back to the newest page —
    // even if that page partially straddles `beforeTs`), retry once using `beforeTs`
    // (including same-millisecond rows when `beforeRowid` is known).
    if (beforeTs !== undefined && filtered.rejectedNewerThanCursor) {
      return fetchByTimestamp();
    }

    const effectiveMessages = filtered.messages;
    const effectiveHasMore =
      effectiveMessages.length === 0
        ? false
        : page.hasMoreOlder && !filtered.rejectedNewerThanCursor;

    return {
      messages: effectiveMessages,
      hasMoreOlder: effectiveHasMore,
      rejectedNewerThanCursor: filtered.rejectedNewerThanCursor,
    };
  }

  private scheduleOlderAnchorRevalidation(params: {
    scope: string;
    startGen: number;
    startHistoryGen: number;
    threadId: string;
    executorId: string;
    sessionId: string;
    beforeId: string;
    beforeTs?: number;
    beforeRowid?: number;
    pageSize: number;
    clearedAt: number | null;
    cachedMessages: RawMessage[];
    cachedHasMoreOlder: boolean;
  }): void {
    const inflightKey = `${params.threadId}::${params.beforeId}`;
    if (this.inFlightOlderRevalidations.has(inflightKey)) return;
    this.inFlightOlderRevalidations.add(inflightKey);
    this.beginThreadOp(params.threadId);

    void this.runTrackedLeaderOp(() =>
      this.fetchOlderRemotePage({
        executorId: params.executorId,
        sessionId: params.sessionId,
        beforeId: params.beforeId,
        beforeTs: params.beforeTs,
        beforeRowid: params.beforeRowid,
        pageSize: params.pageSize,
      }),
    )
      .then((remote) => {
        if (
          this.scopeGeneration !== params.startGen ||
          this.activeScope !== params.scope ||
          (this.threadHistoryGeneration.get(params.threadId) ?? 0) !== params.startHistoryGen ||
          remote.rejectedNewerThanCursor
        ) {
          return;
        }
        // Align replacement scope strictly to the interval actually verified by `remote`
        // so rows strictly older than the remote page window are never treated as deleted.
        const remoteOldest = remote.messages[0];
        const remoteOldestTs = remoteOldest ? parseMessageTimestamp(remoteOldest.createdAt) : null;
        const remoteOldestRowid =
          remoteOldest && typeof remoteOldest.rowid === 'number' && Number.isFinite(remoteOldest.rowid)
            ? remoteOldest.rowid
            : null;
        const remoteIds = new Set<string>();
        for (const m of remote.messages) {
          if (m.id) remoteIds.add(m.id);
          if (m.clientId) remoteIds.add(m.clientId);
        }
        const coveredCached: RawMessage[] = [];
        const uncoveredCached: RawMessage[] = [];
        if (remote.hasMoreOlder && remoteOldestTs !== null) {
          for (const m of params.cachedMessages) {
            let covered = false;
            if ((m.id && remoteIds.has(m.id)) || (m.clientId && remoteIds.has(m.clientId))) {
              covered = true;
            } else {
              const ts = parseMessageTimestamp(m.createdAt);
              if (ts === null || ts > remoteOldestTs) {
                covered = true;
              } else if (
                ts === remoteOldestTs &&
                remoteOldestRowid !== null &&
                typeof m.rowid === 'number' &&
                Number.isFinite(m.rowid) &&
                m.rowid >= remoteOldestRowid
              ) {
                covered = true;
              }
            }
            if (covered) {
              coveredCached.push(m);
            } else {
              uncoveredCached.push(m);
            }
          }
        } else {
          coveredCached.push(...params.cachedMessages);
        }

        const splitAnchorId = remoteOldest?.id?.trim();
        const canSplitUncovered =
          uncoveredCached.length > 0 &&
          uncoveredCached.length < params.cachedMessages.length &&
          Boolean(splitAnchorId) &&
          splitAnchorId !== params.beforeId;

        this.markOlderAnchorValidated(params.threadId, {
          scope: params.scope,
          executorId: params.executorId,
          sessionId: params.sessionId,
          beforeId: params.beforeId,
          beforeTs: params.beforeTs,
          beforeRowid: params.beforeRowid,
          pageSize: params.pageSize,
          clearedAt: params.clearedAt,
          cachedMessages: canSplitUncovered
            ? remote.messages
            : [...uncoveredCached, ...remote.messages],
          cachedHasMoreOlder: canSplitUncovered
            ? remote.hasMoreOlder
            : uncoveredCached.length > 0
              ? params.cachedHasMoreOlder
              : remote.hasMoreOlder,
        });

        // If transport compaction (`remoteRowsTrimmed`) returned a shorter page than what was
        // previously cached at `beforeId`, independently revalidate (and track) the uncovered
        // older prefix anchored at `splitAnchorId` so its rows stay validated across reconnects.
        if (
          canSplitUncovered &&
          splitAnchorId &&
          !this.validatedOlderAnchors.get(params.threadId)?.has(splitAnchorId)
        ) {
          this.scheduleOlderAnchorRevalidation({
            scope: params.scope,
            startGen: params.startGen,
            startHistoryGen: params.startHistoryGen,
            threadId: params.threadId,
            executorId: params.executorId,
            sessionId: params.sessionId,
            beforeId: splitAnchorId,
            beforeTs: remoteOldestTs ?? undefined,
            beforeRowid: remoteOldestRowid ?? undefined,
            pageSize: Math.min(Math.max(1, uncoveredCached.length), 100),
            clearedAt: params.clearedAt,
            cachedMessages: uncoveredCached,
            cachedHasMoreOlder: params.cachedHasMoreOlder,
          });
        }

        const coversAllCached = uncoveredCached.length === 0;
        const sameHasMore = !coversAllCached || remote.hasMoreOlder === params.cachedHasMoreOlder;
        const sameLength = remote.messages.length === coveredCached.length;
        const samePayload =
          sameHasMore &&
          sameLength &&
          remote.messages.every((m, idx) => {
            const prev = coveredCached[idx];
            return (
              prev !== undefined &&
              prev.id === m.id &&
              prev.clientId === m.clientId &&
              JSON.stringify(prev.content) === JSON.stringify(m.content)
            );
          });

        if (samePayload) return;

        // Preserve the uncovered older prefix as a linked chunk anchored at `splitAnchorId`
        // before overwriting `beforeId` so offline history never loses previously cached rows.
        if (uncoveredCached.length > 0 && splitAnchorId) {
          void this.localCache.putOlderThreadHistoryPage(params.scope, params.threadId, {
            anchorId: splitAnchorId,
            messages: uncoveredCached,
            reachedStart: !params.cachedHasMoreOlder,
            clearedAt: params.clearedAt,
          });
        }

        void this.localCache.putOlderThreadHistoryPage(params.scope, params.threadId, {
          anchorId: params.beforeId,
          messages: remote.messages,
          reachedStart: !remote.hasMoreOlder,
          clearedAt: params.clearedAt,
        });

        const previousIds = coveredCached
          .map((m) => m.id || m.clientId || '')
          .filter((id) => Boolean(id));

        // Keep the in-memory & persisted hot-tail cache consistent when revalidation removes
        // or updates rows inside a preserved hot-cache prefix.
        const memHot = this.threadMessagesMemCache.get(params.threadId);
        if (memHot) {
          const appliedHot = applyRevalidatedOlderPage(unwrapMessages(memHot.messages), {
            anchorId: params.beforeId,
            previousIds,
            messages: remote.messages,
            hasMoreOlder: remote.hasMoreOlder,
          });
          if (appliedHot) {
            const updatedHot = boundThreadMessagesResponse(
              {
                ...memHot,
                messages: appliedHot.messages,
                hasMoreOlder: appliedHot.syncHasMoreOlder
                  ? appliedHot.hasMoreOlder
                  : memHot.hasMoreOlder,
              },
              DEFAULT_MAX_MESSAGES_PER_THREAD,
            );
            this.setMemThreadMessages(params.threadId, updatedHot);
            this.persistThreadMessagesIfChanged(
              params.scope,
              params.startGen,
              params.threadId,
              updatedHot,
            );
          }
        }

        this.inFlightOlderRevalidations.delete(inflightKey);
        this.emit({
          type: 'thread-history-revalidated',
          data: {
            threadId: params.threadId,
            anchorId: params.beforeId,
            previousIds,
            messages: remote.messages,
            hasMoreOlder: remote.hasMoreOlder,
          },
        });
      })
      .catch(() => {
        if (
          this.scopeGeneration === params.startGen &&
          this.activeScope === params.scope &&
          (this.threadHistoryGeneration.get(params.threadId) ?? 0) === params.startHistoryGen &&
          !this.validatedOlderAnchors.get(params.threadId)?.has(params.beforeId)
        ) {
          this.queuePendingOfflineRevalidation(params.threadId, {
            scope: params.scope,
            executorId: params.executorId,
            sessionId: params.sessionId,
            beforeId: params.beforeId,
            beforeTs: params.beforeTs,
            beforeRowid: params.beforeRowid,
            pageSize: params.pageSize,
            clearedAt: params.clearedAt,
            cachedMessages: params.cachedMessages,
            cachedHasMoreOlder: params.cachedHasMoreOlder,
          });
        }
      })
      .finally(() => {
        this.inFlightOlderRevalidations.delete(inflightKey);
        if (this.scopeGeneration === params.startGen) {
          this.endThreadOp(params.threadId);
        }
      });
  }

  async unsubscribeThread(threadId: string): Promise<void> {
    this.tabHub.removeLocalThreadSubscription(threadId);
    if (this.isFollowerProxy()) {
      void this.tabHub.callRpc('unsubscribeOrphanThread', [threadId]).catch(() => undefined);
      return;
    }
    this.creationOnlySubscriptions.delete(threadId);
    if (this.tabHub.isThreadSubscribed(threadId)) return;
    this.confirmedThreadSubscriptions.delete(threadId);
    this.validatedOlderAnchors.delete(threadId);
    this.pendingOfflineRevalidations.delete(threadId);
    this.dropLiveGeneration(threadId);
    const parsed = parseThreadKey(threadId);
    if (!parsed) return;
    await this.controller
      .unsubscribe(parsed.executorId, [`session:${parsed.sessionId}` as Topic])
      .catch(() => undefined);
  }

  async subscribeThread(threadId: string, previousThreadId?: string | null): Promise<void> {
    const parsed = parseThreadKey(threadId);
    if (!parsed) throw new Error('Invalid thread id');
    if (previousThreadId && previousThreadId !== threadId) {
      void this.localCache.flushPendingWrites(this.activeScope ?? undefined);
    }
    this.creationOnlySubscriptions.delete(threadId);
    const { removed } = this.tabHub.setLocalThreadSubscription(threadId, previousThreadId);
    if (this.isFollowerProxy()) {
      const resolveFollowerScope = () => this.activeScope ?? this.getCurrentScope();
      const startScope = resolveFollowerScope();
      const startGen = this.scopeGeneration;
      const scopeChangedError = () =>
        Object.assign(new Error('Account scope changed during thread subscription'), {
          code: 'ACCOUNT_SCOPE_CHANGED',
          uncertainDelivery: false,
        });
      let res: {
        liveSnapshot: ThreadLiveSnapshot | null;
        accountScope?: string | null;
      };
      const preRpcMirroredLeaderId = this.mirroredAppStateLeaderTabId;
      const preRpcMirroredScope = this.mirroredAppState?.auth?.authenticated
        ? resolveAuthCacheScope(this.mirroredAppState.auth)
        : null;
      let resolvedSubLeaderId: string | null = this.tabLeader.getLeaderTabId();
      let leaderChangedDuringSub = false;
      const unsubSubLeaderWatch = this.tabLeader.onLeaderChange((nextId) => {
        if (nextId !== resolvedSubLeaderId) {
          leaderChangedDuringSub = true;
        }
      });
      try {
        try {
          res = await this.runOrProxy<{
            liveSnapshot: ThreadLiveSnapshot | null;
            accountScope?: string | null;
          }>(
            'subscribeThreadForPeer',
            [threadId, startScope],
            async () => {
              const startSubTerm = this.leadershipTerm;
              if (this.scopeGeneration !== startGen || resolveFollowerScope() !== startScope) {
                throw scopeChangedError();
              }
              if (this.tabLeader.getState() !== 'leader') {
                throw Object.assign(new Error('Tab leader changed while request was in flight'), {
                  code: 'LEADER_CHANGED',
                  uncertainDelivery: false,
                });
              }
              try {
                await this.subscribeThreadRemoteDeduped(threadId);
              } catch (err) {
                if (this.scopeGeneration !== startGen || resolveFollowerScope() !== startScope) {
                  throw scopeChangedError();
                }
                if (this.tabLeader.getState() !== 'leader' || this.leadershipTerm !== startSubTerm) {
                  throw Object.assign(new Error('Tab leader changed while request was in flight'), {
                    code: 'LEADER_CHANGED',
                    uncertainDelivery: false,
                  });
                }
                throw err;
              }
              if (this.scopeGeneration !== startGen || resolveFollowerScope() !== startScope) {
                throw scopeChangedError();
              }
              if (this.tabLeader.getState() !== 'leader' || this.leadershipTerm !== startSubTerm) {
                throw Object.assign(new Error('Tab leader changed while request was in flight'), {
                  code: 'LEADER_CHANGED',
                  uncertainDelivery: false,
                });
              }
              return {
                liveSnapshot: this.liveThreads.getSnapshot(threadId),
                accountScope: startScope,
              };
            },
            {
              retryOnFailover: true,
              shouldRetry: () =>
                this.scopeGeneration === startGen && resolveFollowerScope() === startScope,
              onLeaderId: (leaderTabId) => {
                if (leaderTabId && resolvedSubLeaderId && leaderTabId !== resolvedSubLeaderId) {
                  leaderChangedDuringSub = true;
                }
                if (leaderTabId) {
                  resolvedSubLeaderId = leaderTabId;
                }
              },
            },
          );
        } catch (err) {
          const errCode = err && typeof err === 'object' ? (err as { code?: unknown }).code : undefined;
          if (
            errCode === 'ACCOUNT_SCOPE_CHANGED' &&
            this.scopeGeneration === startGen &&
            resolveFollowerScope() === startScope
          ) {
            this.triggerScopeMismatchSync();
          }
          throw err;
        }
        if (this.scopeGeneration !== startGen || resolveFollowerScope() !== startScope || !res) {
          throw scopeChangedError();
        }
        let liveSeqBeforeVerify: number | null = null;
        if (!('accountScope' in res)) {
          this.tabLeader.requestUpgradeHandoff();
          liveSeqBeforeVerify = this.liveThreads.snapshotEventSeqs().get(threadId) ?? 0;
          if (
            !(await this.verifyPreUpgradeLeaderScope(
              startGen,
              startScope,
              resolvedSubLeaderId,
              preRpcMirroredLeaderId,
              preRpcMirroredScope,
              () => leaderChangedDuringSub,
            ))
          ) {
            throw scopeChangedError();
          }
        } else if (res.accountScope !== startScope) {
          this.triggerScopeMismatchSync();
          throw scopeChangedError();
        }
        if (
          res.liveSnapshot &&
          (liveSeqBeforeVerify === null ||
            (this.liveThreads.snapshotEventSeqs().get(threadId) ?? 0) === liveSeqBeforeVerify)
        ) {
          this.liveThreads.applySnapshot(res.liveSnapshot);
          this.emitLocal({ type: 'thread-live-state', data: res.liveSnapshot });
        }
        return;
      } finally {
        unsubSubLeaderWatch();
      }
    }
    const startGen = this.scopeGeneration;
    const startTerm = this.leadershipTerm;
    const startScope = this.activeScope ?? this.getCurrentScope();
    const checkLocalSubTransition = () => {
      if (
        this.scopeGeneration !== startGen ||
        (this.activeScope ?? this.getCurrentScope()) !== startScope
      ) {
        throw Object.assign(new Error('Account scope changed during thread subscription'), {
          code: 'ACCOUNT_SCOPE_CHANGED',
          uncertainDelivery: false,
        });
      }
      if (this.tabLeader.getState() !== 'leader' || this.leadershipTerm !== startTerm) {
        throw Object.assign(new Error('Tab leader changed while request was in flight'), {
          code: 'LEADER_CHANGED',
          uncertainDelivery: false,
        });
      }
    };
    // Only unsubscribe `previousThreadId` when NO sibling window is still viewing it.
    for (const removedId of removed) {
      this.confirmedThreadSubscriptions.delete(removedId);
      this.validatedOlderAnchors.delete(removedId);
      this.pendingOfflineRevalidations.delete(removedId);
      this.dropLiveGeneration(removedId);
      const prevParsed = parseThreadKey(removedId);
      if (prevParsed) {
        await this.controller
          .unsubscribe(prevParsed.executorId, [`session:${prevParsed.sessionId}` as Topic])
          .catch(() => undefined);
      }
      checkLocalSubTransition();
    }
    checkLocalSubTransition();
    // Reuse healthy Desktop subscription when another window is already observing this thread;
    // force subscribe only on first observer or reconnect (`resubscribeAllHubPeers`).
    try {
      await this.subscribeThreadRemoteDeduped(threadId);
    } catch (err) {
      checkLocalSubTransition();
      throw err;
    }
    checkLocalSubTransition();
  }

  private async hydrateQueuedContext(
    threadId: string,
    executorId: string,
    sessionId: string,
  ): Promise<{
    agentKind: unknown;
    workingDir: unknown;
    projectDir: unknown;
    model: unknown;
    effort: unknown;
    permissionMode: unknown;
    fastMode: unknown;
    resumeSessionId: unknown;
    providerId: unknown;
    remoteHostId: unknown;
  }> {
    const cached = this.aggregator.getCachedThread(threadId);
    const cachedSession = this.threadMessagesMemCache.get(threadId)?.session ?? null;
    let session: Record<string, unknown> | null =
      cachedSession && typeof cachedSession === 'object' ? cachedSession : null;
    if (!session) {
      const fetched = await this.controller
        .invoke<Record<string, unknown> | null>(executorId, 'local-db:sessions:get', [sessionId])
        .catch(() => null);
      if (fetched && typeof fetched === 'object') {
        session = fetched;
      }
    }
    return {
      agentKind: session?.agentKind ?? cached?.agentKind,
      workingDir: session?.workingDir ?? cached?.workingDir,
      projectDir: session?.projectDir ?? cached?.projectDir,
      model: session?.model ?? cached?.model,
      effort: session?.effort,
      permissionMode: session?.permissionMode,
      fastMode: session?.fastMode,
      resumeSessionId: session?.sdkSessionId,
      providerId: session?.providerId,
      remoteHostId: session?.remoteHostId,
    };
  }

  private async inspectSteerDelivery(
    executorId: string,
    sessionId: string,
    clientId: string,
  ): Promise<'accepted' | 'in-flight' | 'not-accepted' | 'unknown'> {
    if (!clientId) return 'not-accepted';
    let messagesOk = false;
    let projectionOk = false;
    try {
      const [messages, projection] = await Promise.all([
        this.controller
          .invoke(executorId, 'local-db:messages:list', [sessionId, { limit: 15 }])
          .then((res) => {
            messagesOk = true;
            return res;
          })
          .catch(() => null),
        this.controller
          .invoke<unknown>(executorId, 'maker:input:get-projection', [
            sessionId,
            { deliveryClientIds: [clientId] },
          ])
          .then((res) => {
            projectionOk = true;
            return res;
          })
          .catch(() => null),
      ]);
      const list = unwrapMessages(messages);
      if (list.some((m) => m.clientId === clientId)) return 'accepted';
      if (
        projectionOk &&
        projection &&
        typeof projection === 'object' &&
        !Array.isArray(projection) &&
        Array.isArray((projection as { pendingQueue?: unknown }).pendingQueue)
      ) {
        const proj = projection as Parameters<typeof projectionContainsInput>[0];
        const settledView: Parameters<typeof projectionContainsInput>[0] = {
          ...proj,
          steeringQueueClientIds: [],
          queueSnapshot: proj.queueSnapshot
            ? { ...proj.queueSnapshot, pendingSteerClientIds: [] }
            : undefined,
          deliveryReceipts: proj.deliveryReceipts?.filter((r) => r.state === 'accepted'),
        };
        if (projectionContainsInput(settledView, clientId)) return 'accepted';
        const stillSteering = Boolean(
          proj.steeringQueueClientIds?.includes(clientId) ||
            proj.queueSnapshot?.pendingSteerClientIds?.includes(clientId),
        );
        if (stillSteering) return 'in-flight';
        if (messagesOk) return 'not-accepted';
      }
    } catch {
      // fall through to unknown
    }
    return 'unknown';
  }

  private publishRetainedInput(
    threadId: string,
    projection: ThreadInputProjection,
    clientId: string,
    scopeGeneration: number,
  ): boolean {
    if (this.scopeGeneration !== scopeGeneration) return true;
    const snap = this.liveThreads.applyInputProjection(threadId, projection);
    if (snap) {
      this.emit({ type: 'thread-live-state', data: snap });
      return true;
    }
    return !this.isQueuedInLiveState(threadId, clientId);
  }

  private isQueuedInLiveState(threadId: string, clientId: string): boolean {
    const latest = this.liveThreads.getSnapshot(threadId)?.inputProjection;
    return Boolean(
      latest?.pendingQueue.some((entry) => entry.clientId === clientId) ||
        latest?.steeringQueueClientIds?.includes(clientId),
    );
  }

  private async wasMessageAccepted(
    executorId: string,
    sessionId: string,
    clientId: string,
    opts?: { steer?: boolean },
  ): Promise<boolean | 'retained'> {
    if (!clientId) return false;
    if (opts?.steer) {
      return (await this.inspectSteerDelivery(executorId, sessionId, clientId)) === 'accepted';
    }
    const startScopeGen = this.scopeGeneration;
    try {
      const [messages, projection] = await Promise.all([
        this.controller
          .invoke(executorId, 'local-db:messages:list', [sessionId, { limit: 15 }])
          .catch(() => null),
        this.controller
          .invoke<unknown>(executorId, 'maker:input:get-projection', [
            sessionId,
            { deliveryClientIds: [clientId] },
          ])
          .catch(() => null),
      ]);
      const list = unwrapMessages(messages);
      if (list.some((m) => m.clientId === clientId)) return true;
      if (
        projection &&
        typeof projection === 'object' &&
        !Array.isArray(projection) &&
        Array.isArray((projection as { pendingQueue?: unknown }).pendingQueue) &&
        projectionContainsInput(projection as Parameters<typeof projectionContainsInput>[0], clientId)
      ) {
        const normalized = normalizeInputProjection(projection);
        const retained =
          Boolean(normalized?.unsentInputs?.some((entry) => entry.item.clientId === clientId)) &&
          !normalized?.pendingQueue.some((entry) => entry.clientId === clientId);
        if (!retained) return true;
        return this.publishRetainedInput(
          makeThreadKey(executorId, sessionId),
          normalized!,
          clientId,
          startScopeGen,
        )
          ? 'retained'
          : true;
      }
    } catch {
      // ignore reconciliation failure
    }
    return false;
  }

  async getThreadInputProjection(threadId: string): Promise<ThreadInputProjection | null> {
    return this.runOrProxy(
      'getThreadInputProjection',
      [threadId],
      async () => {
        const parsed = parseThreadKey(threadId);
        if (!parsed) throw new Error('Invalid thread id');
        const existing = this.inFlightProjectionFetches.get(threadId);
        if (existing) return existing;
        const promise = this.controller
          .invoke<unknown>(parsed.executorId, 'maker:input:get-projection', [parsed.sessionId])
          .then((raw) => {
            const normalized = normalizeInputProjection(raw);
            if (normalized) {
              const snap = this.liveThreads.applyInputProjection(threadId, normalized);
              if (snap) this.emit({ type: 'thread-live-state', data: snap });
            }
            return normalized;
          })
          .catch(() => null)
          .finally(() => {
            if (this.inFlightProjectionFetches.get(threadId) === promise) {
              this.inFlightProjectionFetches.delete(threadId);
            }
          });
        this.inFlightProjectionFetches.set(threadId, promise);
        return promise;
      },
      { retryOnFailover: true },
    );
  }

  async sendMessage(
    threadId: string,
    text: string,
    mode: 'send' | 'steer' | 'enqueue' = 'send',
    attachments: readonly NaraSerializedAttachment[] = [],
    opts?: {
      clientId?: string;
      slashCommandRanges?: readonly SlashCommandRange[];
      uiLanguage?: string | null;
    },
  ): Promise<ThreadInputProjection | null> {
    const sendOpts = {
      ...opts,
      uiLanguage: opts?.uiLanguage !== undefined ? opts.uiLanguage : readRuntimeLocale(),
    };
    return this.runOrProxy(
      'sendMessage',
      [threadId, text, mode, attachments, sendOpts],
      async () => {
        const projection = await this.sendMessageLocal(threadId, text, mode, attachments, sendOpts);
        if (projection) {
          const snap = this.liveThreads.applyInputProjection(threadId, projection);
          if (snap) this.emit({ type: 'thread-live-state', data: snap });
        }
        this.emit({ type: 'threads-changed', data: { reason: 'send-message', threadId } });
        return projection;
      },
      { timeoutMs: Math.max(60_000, attachmentInvokeTimeoutMs(attachments)) + 45_000 },
    );
  }

  private async sendMessageLocal(
    threadId: string,
    text: string,
    mode: 'send' | 'steer' | 'enqueue' = 'send',
    attachments: readonly NaraSerializedAttachment[] = [],
    opts?: {
      clientId?: string;
      slashCommandRanges?: readonly SlashCommandRange[];
      uiLanguage?: string | null;
    },
  ): Promise<ThreadInputProjection | null> {
    const parsed = parseThreadKey(threadId);
    if (!parsed) throw new Error('Invalid thread id');
    const trimmed = text.trim();
    const hasAttachments = attachments.length > 0;
    if (!trimmed && !hasAttachments) throw new Error(translateRuntime('runtime.errEmptyMessage'));

    const stopGen = this.threadStopGeneration.get(threadId) ?? 0;
    const assertNotStopped = () => {
      if ((this.threadStopGeneration.get(threadId) ?? 0) !== stopGen) {
        throw Object.assign(new Error('Message cancelled by Stop'), { code: 'CANCELLED_BY_STOP' });
      }
    };

    const ctx = await this.hydrateQueuedContext(threadId, parsed.executorId, parsed.sessionId);
    assertNotStopped();
    const queued = buildQueuedMessagePayload({
      text: trimmed,
      attachments,
      clientId: opts?.clientId,
      slashCommandRanges: opts?.slashCommandRanges,
      uiLanguage: opts?.uiLanguage ?? readRuntimeLocale(),
      ...ctx,
    });
    const invokeOpts = {
      ...(hasAttachments ? { timeoutMs: attachmentInvokeTimeoutMs(attachments) } : {}),
      beforeDispatch: assertNotStopped,
    };

    const steerKey = `${threadId}::${queued.clientId}`;

    if (this.pendingTimedOutSteers.has(steerKey)) {
      // Before dispatching any retry (whether staying in steer mode or switching to queue/send),
      // verify whether the timed-out steer settled. Otherwise Desktop's duplicate check on
      // `steeringQueueClientIds` would return `true` or an unchanged projection without persisting
      // or enqueueing, causing the UI to clear the draft if the original steer later settles false.
      const state = await this.inspectSteerDelivery(
        parsed.executorId,
        parsed.sessionId,
        queued.clientId,
      );
      if (state === 'accepted') {
        this.pendingTimedOutSteers.delete(steerKey);
        return null;
      }
      if (state !== 'not-accepted') {
        throw Object.assign(
          new Error('Previous steer delivery status is still uncertain; please wait and retry'),
          { code: 'TIMEOUT' },
        );
      }
      assertNotStopped();
      this.pendingTimedOutSteers.delete(steerKey);
    }

    if (mode === 'steer') {
      try {
        const steered = await this.controller.invoke<boolean | undefined>(
          parsed.executorId,
          'maker:input:steer',
          [parsed.sessionId, queued, { touchUserSend: true }],
          invokeOpts,
        );
        if (steered === false) {
          assertNotStopped();
          const fallbackProj = await this.controller.invoke<unknown>(
            parsed.executorId,
            'maker:input:enqueue',
            [parsed.sessionId, queued, { sendAtMs: Date.now() }],
            invokeOpts,
          );
          return normalizeInputProjection(fallbackProj);
        }
        return null;
      } catch (err) {
        if (isTimeoutInvokeError(err)) {
          const state = await this.inspectSteerDelivery(
            parsed.executorId,
            parsed.sessionId,
            queued.clientId,
          );
          if (state === 'accepted') {
            return null;
          }
          this.pendingTimedOutSteers.add(steerKey);
        }
        throw err;
      }
    }

    const cancelKey = `${threadId}::${queued.clientId}`;
    const untrackPending = this.trackPendingEnqueue(threadId, queued.clientId);
    const enqueueScopeGen = this.scopeGeneration;
    try {
      const projection = await this.controller.invoke<unknown>(
        parsed.executorId,
        'maker:input:enqueue',
        [parsed.sessionId, queued, { sendAtMs: Date.now() }],
        invokeOpts,
      );
      if (this.cancelledEnqueueClientIds.delete(cancelKey)) {
        throw Object.assign(new Error('Message cancelled by Stop'), { code: 'CANCELLED_BY_STOP' });
      }
      const normalized = normalizeInputProjection(projection);
      if (
        normalized?.unsentInputs?.some((entry) => entry.item.clientId === queued.clientId) &&
        !normalized.pendingQueue.some((entry) => entry.clientId === queued.clientId)
      ) {
        if (!this.publishRetainedInput(threadId, normalized, queued.clientId, enqueueScopeGen)) {
          return this.liveThreads.getSnapshot(threadId)?.inputProjection ?? null;
        }
        let inHistory: boolean;
        try {
          const around = await this.controller.invoke(
            parsed.executorId,
            'local-db:messages:around-client-id',
            [parsed.sessionId, queued.clientId, { radius: 0 }],
          );
          inHistory = unwrapMessages(around).some((m) => m.clientId === queued.clientId);
        } catch (lookupErr) {
          const notFound =
            (lookupErr as { code?: unknown } | null)?.code === 'NOT_FOUND' ||
            /\bNOT_FOUND\b/.test(lookupErr instanceof Error ? lookupErr.message : String(lookupErr));
          if (!notFound) {
            throw Object.assign(new Error(translateRuntime('runtime.errSendUnconfirmed')), {
              code: 'DELIVERY_UNCONFIRMED',
              uncertainDelivery: true,
            });
          }
          inHistory = false;
        }
        if (inHistory || this.isQueuedInLiveState(threadId, queued.clientId)) {
          return this.liveThreads.getSnapshot(threadId)?.inputProjection ?? null;
        }
        throw Object.assign(new Error(translateRuntime('thread.unsentLabel')), {
          code: INPUT_RETAINED_UNSENT_ERROR_CODE,
          uncertainDelivery: false,
        });
      }
      return normalized;
    } catch (err) {
      if (err && typeof err === 'object' && (err as { code?: unknown }).code === 'CANCELLED_BY_STOP') {
        this.cancelledEnqueueClientIds.delete(cancelKey);
        throw err;
      }
      if (this.cancelledEnqueueClientIds.delete(cancelKey)) {
        throw Object.assign(new Error('Message cancelled by Stop'), { code: 'CANCELLED_BY_STOP' });
      }
      if (isTimeoutInvokeError(err)) {
        const delivery = await this.wasMessageAccepted(
          parsed.executorId,
          parsed.sessionId,
          queued.clientId,
        );
        if (delivery === 'retained') {
          throw Object.assign(new Error(translateRuntime('thread.unsentLabel')), {
            code: INPUT_RETAINED_UNSENT_ERROR_CODE,
            uncertainDelivery: false,
          });
        }
        if (delivery) return null;
      }
      throw err;
    } finally {
      untrackPending();
    }
  }

  uploadAttachment(
    deviceId: string,
    file: File,
    opts?: { signal?: AbortSignal; onProgress?: (loadedBytes: number, totalBytes: number) => void },
  ): Promise<NaraSerializedAttachment> {
    return this.runOrProxy(
      'uploadAttachment',
      [deviceId, file],
      () => this.controller.uploadAttachment(deviceId, file, opts),
      // Progress-aware idle timeout: TabSyncHub resets this deadline on every chunk progress event
      // and aborts the Leader upload if the transfer genuinely stalls.
      { timeoutMs: 120_000, signal: opts?.signal, onProgress: opts?.onProgress },
    );
  }

  discardUploadedAttachment(attachment: { path: string }): Promise<void> {
    return this.runOrProxy('discardUploadedAttachment', [attachment], () =>
      this.controller.discardUploadedAttachment(attachment),
    );
  }

  async fetchRemoteMedia(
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
  ): Promise<{ url: string; mimeType: string; size: number; revoke?: () => void; expiresAt?: number }> {
    opts?.signal?.throwIfAborted();
    if (!this.isFollowerProxy()) {
      return this.runTrackedLeaderOp(() => this.controller.fetchRemoteMedia(deviceId, url, opts));
    }
    const useThumbnail = opts?.thumbnail !== false;
    const explicitMaxBytes =
      typeof opts?.maxBytes === 'number' && Number.isFinite(opts.maxBytes) && opts.maxBytes > 0
        ? opts.maxBytes
        : null;
    const baseThumbCacheKey = useThumbnail
      ? buildRemoteThumbCacheKey(deviceId, url, opts?.cacheVersion, opts?.sha256)
      : null;
    if (baseThumbCacheKey) {
      const cached = remoteMediaCache.acquire(baseThumbCacheKey);
      if (cached) {
        if (explicitMaxBytes !== null && cached.entry.size > explicitMaxBytes) {
          cached.release();
          throw createMediaExceedsMaxBytesError(cached.entry.size, explicitMaxBytes);
        }
        if (cached.entry.revoke) {
          return {
            url: cached.entry.url,
            mimeType: cached.entry.mimeType,
            size: cached.entry.size,
            revoke: cached.release,
          };
        }
        cached.release();
        return {
          url: cached.entry.url,
          mimeType: cached.entry.mimeType,
          size: cached.entry.size,
        };
      }
    }
    const cacheKey =
      baseThumbCacheKey && explicitMaxBytes === null && !opts?.requireBoundedPreflight
        ? baseThumbCacheKey
        : null;
    const mediaScopeGen = this.mediaScopeGeneration;

    // Use a distinct RPC name when bounded preflight is required so a draining older leader
    // rejects with UNKNOWN_RPC instead of ignoring `maxBytes`/`requireBoundedPreflight`.
    const rpcMethod = opts?.requireBoundedPreflight
      ? 'fetchRemoteMediaBlobBounded'
      : 'fetchRemoteMediaBlob';
    const proxyBlobFetch = async (signal?: AbortSignal) => {
      let transferred: { blob: Blob; mimeType: string; size: number };
      try {
        transferred = await this.runOrProxy<{ blob: Blob; mimeType: string; size: number }>(
          rpcMethod,
          [
            deviceId,
            url,
            {
              thumbnail: opts?.thumbnail,
              sha256: opts?.sha256,
              cacheVersion: opts?.cacheVersion,
              ...(opts?.maxBytes !== undefined ? { maxBytes: opts.maxBytes } : {}),
              ...(opts?.requireBoundedPreflight !== undefined
                ? { requireBoundedPreflight: opts.requireBoundedPreflight }
                : {}),
            },
          ],
          async () => {
            const res = await this.controller.fetchRemoteMedia(deviceId, url, {
              ...opts,
              signal,
            });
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
          },
          { timeoutMs: 90_000, signal, retryOnFailover: true },
        );
      } catch (error) {
        const code =
          error && typeof error === 'object' ? (error as { code?: unknown }).code : undefined;
        const msg = error instanceof Error ? error.message : String(error ?? '');
        if (
          opts?.requireBoundedPreflight &&
          (code === 'UNKNOWN_RPC' || /Unknown cross-tab RPC method/i.test(msg))
        ) {
          throw createMediaPreflightUnsupportedError();
        }
        throw error;
      }
      signal?.throwIfAborted();
      if (this.mediaScopeGeneration !== mediaScopeGen) {
        throw Object.assign(new Error('Session changed'), { code: 'SESSION_CHANGED' });
      }
      const effectiveSize = Math.max(transferred.size, transferred.blob.size);
      if (explicitMaxBytes !== null && effectiveSize > explicitMaxBytes) {
        throw createMediaExceedsMaxBytesError(effectiveSize, explicitMaxBytes);
      }
      const objectUrl = URL.createObjectURL(transferred.blob);
      return {
        url: objectUrl,
        mimeType: transferred.mimeType,
        size: effectiveSize,
        revoke: () => URL.revokeObjectURL(objectUrl),
      };
    };

    if (cacheKey) {
      // Coalesce follower-tab thumbnail RPCs independently of `remoteMediaCache.inFlight` so
      // mid-RPC promotion to leader (`runOrProxy` local fallback -> `controller.fetchRemoteMedia`)
      // never deadlocks waiting on its own key, while still caching the settled blob locally so
      // offscreen lease release does not repeat cross-tab transfers on scroll-back.
      let flight = this.followerThumbInFlight.get(cacheKey);
      if (flight && flight.scopeGen !== mediaScopeGen) {
        flight = undefined;
      }
      if (!flight) {
        const controller = new AbortController();
        const created = {
          scopeGen: mediaScopeGen,
          controller,
          consumers: 0,
          settledHandle: null as { cloneLease: () => AcquiredRemoteMediaEntry; releaseBase: () => void } | null,
          promise: Promise.resolve(null as { cloneLease: () => AcquiredRemoteMediaEntry; releaseBase: () => void } | null),
        };
        created.promise = proxyBlobFetch(controller.signal)
          .then((entry) => {
            if (
              this.mediaScopeGeneration !== mediaScopeGen ||
              controller.signal.aborted ||
              created.consumers === 0
            ) {
              entry.revoke?.();
              return null;
            }
            const handle = remoteMediaCache.storeWithLeases(cacheKey, entry);
            // Hold the base pin on `created` until every active waiter claims its own lease or cancels.
            created.settledHandle = handle;
            return handle;
          })
          .finally(() => {
            if (this.followerThumbInFlight.get(cacheKey) === created) {
              this.followerThumbInFlight.delete(cacheKey);
            }
          });
        created.promise.catch(() => undefined);
        this.followerThumbInFlight.set(cacheKey, created);
        flight = created;
      }

      const activeFlight = flight;
      activeFlight.consumers += 1;
      let left = false;
      const leave = () => {
        if (left) return;
        left = true;
        activeFlight.consumers = Math.max(0, activeFlight.consumers - 1);
        if (activeFlight.consumers === 0) {
          if (this.followerThumbInFlight.get(cacheKey) === activeFlight) {
            this.followerThumbInFlight.delete(cacheKey);
          }
          if (activeFlight.settledHandle) {
            const handle = activeFlight.settledHandle;
            activeFlight.settledHandle = null;
            handle.releaseBase();
          } else {
            activeFlight.controller.abort(
              opts?.signal?.reason ?? new DOMException('Aborted', 'AbortError'),
            );
          }
        }
      };

      const acquired = await new Promise<AcquiredRemoteMediaEntry>((resolve, reject) => {
        const signal = opts?.signal;
        if (signal?.aborted) {
          leave();
          reject(signal.reason ?? new DOMException('Aborted', 'AbortError'));
          return;
        }
        const onAbort = () => {
          leave();
          reject(signal?.reason ?? new DOMException('Aborted', 'AbortError'));
        };
        signal?.addEventListener('abort', onAbort, { once: true });
        activeFlight.promise.then(
          (handle) => {
            signal?.removeEventListener('abort', onAbort);
            if (signal?.aborted) {
              leave();
              reject(signal.reason ?? new DOMException('Aborted', 'AbortError'));
              return;
            }
            if (!handle || this.mediaScopeGeneration !== mediaScopeGen) {
              leave();
              reject(
                this.mediaScopeGeneration !== mediaScopeGen
                  ? Object.assign(new Error('Session changed'), { code: 'SESSION_CHANGED' })
                  : new DOMException('Aborted', 'AbortError'),
              );
              return;
            }
            const lease = handle.cloneLease();
            leave();
            resolve(lease);
          },
          (error) => {
            signal?.removeEventListener('abort', onAbort);
            leave();
            reject(error);
          },
        );
      });

      if (opts?.signal?.aborted || this.mediaScopeGeneration !== mediaScopeGen) {
        acquired.release();
        opts?.signal?.throwIfAborted();
        throw Object.assign(new Error('Session changed'), { code: 'SESSION_CHANGED' });
      }

      if (acquired.entry.revoke) {
        return {
          url: acquired.entry.url,
          mimeType: acquired.entry.mimeType,
          size: acquired.entry.size,
          revoke: acquired.release,
        };
      }
      acquired.release();
      return {
        url: acquired.entry.url,
        mimeType: acquired.entry.mimeType,
        size: acquired.entry.size,
      };
    }

    return proxyBlobFetch(opts?.signal);
  }

  async abortThread(threadId: string): Promise<ThreadInputProjection | null> {
    return this.runOrProxy('abortThread', [threadId], async () => {
      const parsed = parseThreadKey(threadId);
      if (!parsed) throw new Error('Invalid thread id');
      this.threadStopGeneration.set(threadId, (this.threadStopGeneration.get(threadId) ?? 0) + 1);
      const inFlightClientIds = [...(this.pendingEnqueueClientIds.get(threadId) ?? [])];
      let cancelledProjection: ThreadInputProjection | null = null;
      for (const clientId of inFlightClientIds) {
        // If a `maker:input:enqueue` is already in flight on Desktop (e.g. downloading OSS
        // attachments during initial creation or retry), persist a durable cancellation tombstone
        // so Desktop discards the input once materialization finishes instead of running after Stop.
        const removeRaw = await this.controller.invoke<unknown>(
          parsed.executorId,
          'maker:input:remove',
          [parsed.sessionId, clientId, { durableDelivery: true }],
        );
        if (
          removeRaw &&
          typeof removeRaw === 'object' &&
          (removeRaw as { inputDeliveryCancelled?: unknown }).inputDeliveryCancelled === true
        ) {
          this.cancelledEnqueueClientIds.add(`${threadId}::${clientId}`);
          cancelledProjection = normalizeInputProjection(removeRaw);
        }
      }
      const raw = await this.controller.invoke<unknown>(parsed.executorId, 'maker:input:stop', [
        parsed.sessionId,
        { keepQueue: true, pauseQueue: true, stopRequestId: randomUuid() },
      ]);
      const projection = normalizeInputProjection(raw) ?? cancelledProjection;
      if (projection) {
        const snap = this.liveThreads.applyInputProjection(threadId, projection);
        if (snap) this.emit({ type: 'thread-live-state', data: snap });
      }
      return projection;
    });
  }

  async resumeThreadQueue(threadId: string): Promise<ThreadInputProjection | null> {
    return this.runOrProxy('resumeThreadQueue', [threadId], async () => {
      const parsed = parseThreadKey(threadId);
      if (!parsed) throw new Error('Invalid thread id');
      const raw = await this.controller.invoke<unknown>(parsed.executorId, 'maker:input:resume', [
        parsed.sessionId,
        { resumeExecution: true },
      ]);
      const projection = normalizeInputProjection(raw);
      if (projection) {
        const snap = this.liveThreads.applyInputProjection(threadId, projection);
        if (snap) this.emit({ type: 'thread-live-state', data: snap });
      }
      return projection;
    });
  }

  async retryThreadInputError(
    threadId: string,
    confirmedRecoveryClientId?: string | null,
  ): Promise<ThreadInputProjection | null> {
    const confirmed = confirmedRecoveryClientId?.trim() || null;
    return this.runOrProxy('retryThreadInputError', [threadId, confirmed], async () => {
      const parsed = parseThreadKey(threadId);
      if (!parsed) throw new Error('Invalid thread id');
      const raw = await this.controller.invoke<unknown>(
        parsed.executorId,
        'maker:input:retry-last-error',
        confirmed
          ? [parsed.sessionId, { ownerConfirmed: true, confirmedRecoveryClientId: confirmed }]
          : [parsed.sessionId],
      );
      const projection = normalizeInputProjection(raw);
      if (projection) {
        const snap = this.liveThreads.applyInputProjection(threadId, projection);
        if (snap) this.emit({ type: 'thread-live-state', data: snap });
      }
      return projection;
    });
  }

  async clearThreadInputError(threadId: string): Promise<ThreadInputProjection | null> {
    return this.runOrProxy('clearThreadInputError', [threadId], async () => {
      const parsed = parseThreadKey(threadId);
      if (!parsed) throw new Error('Invalid thread id');
      const raw = await this.controller.invoke<unknown>(parsed.executorId, 'maker:input:clear-error', [
        parsed.sessionId,
      ]);
      const projection = normalizeInputProjection(raw);
      if (projection) {
        const snap = this.liveThreads.applyInputProjection(threadId, projection);
        if (snap) this.emit({ type: 'thread-live-state', data: snap });
      }
      return projection;
    });
  }

  async cancelThreadAutoContinue(threadId: string): Promise<ThreadInputProjection | null> {
    return this.runOrProxy('cancelThreadAutoContinue', [threadId], async () => {
      const parsed = parseThreadKey(threadId);
      if (!parsed) throw new Error('Invalid thread id');
      const raw = await this.controller.invoke<unknown>(
        parsed.executorId,
        'maker:input:cancel-usage-limit-wait',
        [parsed.sessionId],
      );
      const projection = normalizeInputProjection(raw);
      if (projection) {
        const snap = this.liveThreads.applyInputProjection(threadId, projection);
        if (snap) this.emit({ type: 'thread-live-state', data: snap });
      }
      return projection;
    });
  }

  async removeQueuedInput(threadId: string, clientId: string): Promise<ThreadInputProjection | null> {
    return this.runOrProxy('removeQueuedInput', [threadId, clientId], async () => {
      const parsed = parseThreadKey(threadId);
      if (!parsed) throw new Error('Invalid thread id');
      const raw = await this.controller.invoke<unknown>(parsed.executorId, 'maker:input:remove', [
        parsed.sessionId,
        clientId,
      ]);
      const projection = normalizeInputProjection(raw);
      if (projection) {
        const snap = this.liveThreads.applyInputProjection(threadId, projection);
        if (snap) this.emit({ type: 'thread-live-state', data: snap });
      }
      return projection;
    });
  }

  async moveQueuedInput(
    threadId: string,
    clientId: string,
    anchorId: string,
    direction: QueuedInputMoveDirection,
  ): Promise<ThreadInputProjection | null> {
    return this.runOrProxy('moveQueuedInput', [threadId, clientId, anchorId, direction], async () => {
      const parsed = parseThreadKey(threadId);
      if (!parsed) throw new Error('Invalid thread id');
      const startScopeGen = this.scopeGeneration;
      const current = await this.controller.invoke<unknown>(
        parsed.executorId,
        'maker:input:get-projection',
        [parsed.sessionId],
      );
      if (this.scopeGeneration !== startScopeGen) return null;
      const order = (raw: unknown) =>
        readQueueMoveView(raw)
          .full.map((item) => item.clientId)
          .join('\u0000');
      let raw = current;
      for (let attempt = 0; attempt < 2; attempt += 1) {
        const targetIndex = resolveQueuedInputMoveTarget(raw, clientId, anchorId, direction);
        if (targetIndex === null) break;
        const before = order(raw);
        raw = await this.controller
          .invoke<unknown>(parsed.executorId, 'maker:input:move', [parsed.sessionId, clientId, targetIndex])
          .catch((err: unknown) => {
            if (!deviceLacksChannel(err)) throw err;
            throw Object.assign(err instanceof Error ? err : new Error(String(err)), {
              code: QUEUE_MOVE_UNSUPPORTED_ERROR_CODE,
            });
          });
        if (this.scopeGeneration !== startScopeGen) return null;
        if (order(raw) === before) break;
      }
      const projection = normalizeInputProjection(raw);
      if (projection) {
        const snap = this.liveThreads.applyInputProjection(threadId, projection);
        if (snap) this.emit({ type: 'thread-live-state', data: snap });
      }
      return projection;
    }, { timeoutMs: QUEUE_MOVE_RPC_TIMEOUT_MS });
  }

  async mutateUnsentInput(
    threadId: string,
    mutation: UnsentInputMutation,
  ): Promise<ThreadInputProjection | null> {
    return this.runOrProxy('mutateUnsentInput', [threadId, mutation], async () => {
      const parsed = parseThreadKey(threadId);
      if (!parsed) throw new Error('Invalid thread id');
      const stopGen = this.threadStopGeneration.get(threadId) ?? 0;
      const startScopeGen = this.scopeGeneration;
      const assertNotStopped = () => {
        if ((this.threadStopGeneration.get(threadId) ?? 0) !== stopGen) {
          throw Object.assign(new Error('Message cancelled by Stop'), {
            code: 'CANCELLED_BY_STOP',
          });
        }
      };
      const raw = await this.controller
        .invoke<unknown>(
          parsed.executorId,
          'maker:input:remove',
          [
            parsed.sessionId,
            null,
            {
              unsentInput: {
                action: mutation.action,
                clientId: mutation.clientId,
                generation: mutation.generation,
              },
            },
          ],
          mutation.action === 'retry'
            ? { beforeDispatch: assertNotStopped, preSend: assertNotStopped }
            : undefined,
        )
        .catch((err: unknown) => {
          if (err && typeof err === 'object' && (err as { inFlight?: unknown }).inFlight === true) {
            throw Object.assign(err, { uncertainDelivery: true });
          }
          throw err;
        });
      if (this.scopeGeneration !== startScopeGen) return null;
      const projection = normalizeInputProjection(raw);
      if (projection) {
        const snap = this.liveThreads.applyInputProjection(threadId, projection);
        if (snap) this.emit({ type: 'thread-live-state', data: snap });
      }
      return projection;
    });
  }

  async setQueuedInputEditLock(
    threadId: string,
    clientId: string,
    locked: boolean,
  ): Promise<ThreadInputProjection | null> {
    return this.runOrProxy('setQueuedInputEditLock', [threadId, clientId, locked], async () => {
      const parsed = parseThreadKey(threadId);
      if (!parsed) throw new Error('Invalid thread id');
      const raw = await this.controller.invoke<unknown>(
        parsed.executorId,
        'maker:input:set-edit-lock',
        [parsed.sessionId, clientId, locked],
      );
      const projection = normalizeInputProjection(raw);
      if (projection) {
        const snap = this.liveThreads.applyInputProjection(threadId, projection);
        if (snap) this.emit({ type: 'thread-live-state', data: snap });
      }
      return projection;
    });
  }

  async getQueuedInputReceipt(
    threadId: string,
    clientId: string,
    opts?: { hadEditLock?: boolean; sinceTimestamp?: number },
  ): Promise<{
    state: 'removed' | 'accepted' | 'pending' | 'unknown';
    inputProjection: ThreadInputProjection | null;
  }> {
    return this.runOrProxy('getQueuedInputReceipt', [threadId, clientId, opts], async () => {
      const parsed = parseThreadKey(threadId);
      if (!parsed) throw new Error('Invalid thread id');
      const raw = await this.controller.invoke<unknown>(
        parsed.executorId,
        'maker:input:get-projection',
        [parsed.sessionId, { deliveryClientIds: [clientId] }],
      );
      const projection = normalizeInputProjection(raw);
      if (projection) {
        const snap = this.liveThreads.applyInputProjection(threadId, projection);
        if (snap) this.emit({ type: 'thread-live-state', data: snap });
      }
      const receipts =
        raw && typeof raw === 'object' && Array.isArray((raw as { deliveryReceipts?: unknown }).deliveryReceipts)
          ? ((raw as { deliveryReceipts: Array<{ clientId?: unknown; state?: unknown }> }).deliveryReceipts)
          : [];
      const matched = receipts.find((entry) => entry && entry.clientId === clientId);
      const rawState = matched?.state;
      if (rawState === 'removed' || rawState === 'accepted' || rawState === 'pending') {
        return { state: rawState, inputProjection: projection };
      }
      // Older Desktop hosts without `deliveryReceipts`: inspect queue membership and recent
      // persisted messages so an executed prompt is never mistaken for a withdrawn one.
      const stillPendingOrSteering = Boolean(
        projection?.pendingQueue.some((entry) => entry.clientId === clientId) ||
          projection?.steeringQueueClientIds?.includes(clientId),
      );
      if (stillPendingOrSteering) {
        return { state: 'pending', inputProjection: projection };
      }
      const LEGACY_HISTORY_LIMIT = 50;
      let messagesOk = false;
      const recentRaw = await this.controller
        .invoke<unknown>(parsed.executorId, 'local-db:messages:list', [
          parsed.sessionId,
          { limit: LEGACY_HISTORY_LIMIT },
        ])
        .then((res) => {
          messagesOk = true;
          return res;
        })
        .catch(() => null);
      if (messagesOk) {
        const list = unwrapMessages(recentRaw);
        if (list.some((m) => m.clientId === clientId)) {
          return { state: 'accepted', inputProjection: projection };
        }
        if (projection && opts?.hadEditLock === true) {
          // Confirm the fetched history covers the full interval since withdrawal began so
          // a message executed after lock release and pushed past the page cannot be misread.
          const sinceMs = typeof opts.sinceTimestamp === 'number' ? opts.sinceTimestamp : null;
          let historyCoversSince = list.length < LEGACY_HISTORY_LIMIT;
          if (!historyCoversSince && sinceMs !== null && list.length > 0) {
            const oldestRaw = list[0]?.createdAt;
            const oldestMs =
              typeof oldestRaw === 'number'
                ? oldestRaw
                : typeof oldestRaw === 'string'
                  ? Date.parse(oldestRaw)
                  : Number.NaN;
            if (Number.isFinite(oldestMs) && oldestMs <= sinceMs) {
              historyCoversSince = true;
            }
          }
          if (historyCoversSince) {
            return { state: 'removed', inputProjection: projection };
          }
        }
      }
      return { state: 'unknown', inputProjection: projection };
    });
  }

  async withdrawQueuedInput(
    threadId: string,
    clientId: string,
    opts?: { hadEditLock?: boolean },
  ): Promise<{ removed: boolean; inputProjection: ThreadInputProjection | null }> {
    return this.runOrProxy('withdrawQueuedInput', [threadId, clientId, opts], async () => {
      const parsed = parseThreadKey(threadId);
      if (!parsed) throw new Error('Invalid thread id');
      const raw = await this.controller.invoke<unknown>(parsed.executorId, 'maker:input:remove', [
        parsed.sessionId,
        clientId,
        { durableDelivery: true },
      ]);
      const projection = normalizeInputProjection(raw);
      if (projection) {
        const snap = this.liveThreads.applyInputProjection(threadId, projection);
        if (snap) this.emit({ type: 'thread-live-state', data: snap });
      }
      const cancelledFlag =
        raw &&
        typeof raw === 'object' &&
        typeof (raw as { inputDeliveryCancelled?: unknown }).inputDeliveryCancelled === 'boolean'
          ? (raw as { inputDeliveryCancelled: boolean }).inputDeliveryCancelled
          : null;
      if (cancelledFlag !== null) {
        return { removed: cancelledFlag, inputProjection: projection };
      }
      const stillPendingOrSteering = Boolean(
        projection?.pendingQueue.some((entry) => entry.clientId === clientId) ||
          projection?.steeringQueueClientIds?.includes(clientId),
      );
      if (stillPendingOrSteering) {
        return { removed: false, inputProjection: projection };
      }
      // Older Desktop hosts without `inputDeliveryCancelled`: verify via delivery receipt /
      // recent history before confirming withdrawal so an already-dispatched prompt is never restored.
      // Distinguish unconfirmed (`unknown` / receipt lookup failure) from confirmed non-removal so
      // callers preserve recovery state and pre-uploaded attachments until a terminal receipt arrives.
      const receipt = await this.getQueuedInputReceipt(threadId, clientId, opts).catch(() => null);
      const finalProjection = receipt?.inputProjection ?? projection;
      if (receipt?.state === 'removed') {
        return { removed: true, inputProjection: finalProjection };
      }
      if (receipt?.state === 'accepted' || receipt?.state === 'pending') {
        return { removed: false, inputProjection: finalProjection };
      }
      throw Object.assign(new Error('Queued message withdrawal could not be confirmed'), {
        code: 'WITHDRAWAL_UNCONFIRMED',
        uncertainDelivery: true,
      });
    });
  }

  async steerQueuedInput(
    threadId: string,
    item: {
      clientId: string;
      text: string;
      files?: readonly NaraSerializedAttachment[];
      slashCommandRanges?: readonly SlashCommandRange[];
      uiLanguage?: string | null;
    },
  ): Promise<{ steered: boolean; inputProjection: ThreadInputProjection | null }> {
    const located =
      item.uiLanguage !== undefined ? item : { ...item, uiLanguage: readRuntimeLocale() };
    return this.runOrProxy('steerQueuedInput', [threadId, located], async () => {
      const parsed = parseThreadKey(threadId);
      if (!parsed) throw new Error('Invalid thread id');
      const stopGen = this.threadStopGeneration.get(threadId) ?? 0;
      const assertNotStopped = () => {
        if ((this.threadStopGeneration.get(threadId) ?? 0) !== stopGen) {
          throw Object.assign(new Error('Message cancelled by Stop'), { code: 'CANCELLED_BY_STOP' });
        }
      };
      const ctx = await this.hydrateQueuedContext(threadId, parsed.executorId, parsed.sessionId);
      assertNotStopped();
      const queued = buildQueuedMessagePayload({
        text: item.text,
        attachments: item.files ?? [],
        slashCommandRanges: item.slashCommandRanges,
        clientId: item.clientId,
        uiLanguage: located.uiLanguage ?? readRuntimeLocale(),
        ...ctx,
      });
      const steered = await this.controller.invoke<boolean | undefined>(
        parsed.executorId,
        'maker:input:steer',
        [parsed.sessionId, queued, { removeFromQueue: true, touchUserSend: true }],
        { beforeDispatch: assertNotStopped },
      );
      const inputProjection = await this.getThreadInputProjection(threadId).catch(() => null);
      return { steered: steered !== false, inputProjection };
    });
  }

  /** Purges cached transcripts of every thread on a device deleted from the account. */
  private purgeRunnerThreadCaches(deviceId: string, scopeOverride?: string | null): void {
    const prefix = `${deviceId}::`;
    const threadIds = new Set<string>();
    for (const status of ['active', 'archived'] as const) {
      for (const thread of this.aggregator.getCachedSnapshot(status, deviceId)) threadIds.add(thread.id);
    }
    for (const threadId of this.threadMessagesMemCache.keys()) {
      if (threadId.startsWith(prefix)) threadIds.add(threadId);
    }
    for (const threadId of threadIds) this.purgeDeletedThreadCache(threadId, scopeOverride);
  }

  private purgeDeletedThreadCache(threadId: string, scopeOverride?: string | null): void {
    // Advance fetch/history/live generations first so any in-flight history read or
    // revalidation discards its stale payload instead of repopulating memory or IndexedDB.
    this.threadMessagesFetchSeq.set(threadId, (this.threadMessagesFetchSeq.get(threadId) ?? 0) + 1);
    this.threadHistoryGeneration.set(
      threadId,
      (this.threadHistoryGeneration.get(threadId) ?? 0) + 1,
    );
    this.threadMessagesLiveVersion.set(
      threadId,
      (this.threadMessagesLiveVersion.get(threadId) ?? 0) + 1,
    );
    this.threadMessagesMemCache.delete(threadId);
    this.lastPersistedThreadMessagesFp.delete(threadId);
    this.validatedOlderAnchors.delete(threadId);
    this.pendingOfflineRevalidations.delete(threadId);
    this.inFlightPushedMessages.delete(threadId);
    this.inFlightTurnCostPatches.delete(threadId);
    this.liveThreads.clearThread(threadId);
    const scope = scopeOverride ?? this.activeScope ?? this.getCurrentScope();
    if (scope) {
      void this.localCache.deleteThreadData(scope, threadId);
    }
  }

  async archiveThread(
    threadId: string,
    status: 'active' | 'archived' = 'archived',
    opts?: { discardWorktreeChanges?: true },
  ): Promise<void> {
    await this.patchThreadMeta(threadId, {
      status,
      ...(opts?.discardWorktreeChanges ? { discardWorktreeChanges: true } : {}),
    });
  }

  async patchThreadMeta(
    threadId: string,
    patch: ThreadMetaPatch,
  ): Promise<Record<string, unknown> | null> {
    if (patch.status === 'deleted') {
      await this.deleteThread(
        threadId,
        patch.deleteTarget ? { deleteTarget: patch.deleteTarget } : undefined,
      );
      const parsed = parseThreadKey(threadId);
      return parsed ? { id: parsed.sessionId, status: 'deleted' } : null;
    }
    return this.runOrProxy('patchThreadMeta', [threadId, patch], async () => {
      const parsed = parseThreadKey(threadId);
      if (!parsed) throw new Error('Invalid thread id');
      const updated = (await this.controller.invoke<Record<string, unknown> | null>(
        parsed.executorId,
        'local-db:sessions:patch-meta',
        [parsed.sessionId, patch],
      )) ?? null;
      const localPatch: Parameters<BrowserThreadAggregator['applyLocalThreadPatch']>[1] = {};
      if (patch.status !== undefined) {
        localPatch.status =
          updated?.status === 'active' || updated?.status === 'archived'
            ? updated.status
            : patch.status;
      }
      if (patch.title !== undefined) {
        localPatch.title = typeof updated?.title === 'string' ? updated.title : patch.title;
      }
      if (patch.pinnedAt !== undefined) {
        localPatch.pinnedAt =
          updated && 'pinnedAt' in updated
            ? typeof updated.pinnedAt === 'string' && updated.pinnedAt.trim()
              ? updated.pinnedAt
              : null
            : patch.pinnedAt;
      }
      if (patch.snoozedUntil !== undefined) {
        localPatch.snoozedUntil =
          updated && 'snoozedUntil' in updated
            ? typeof updated.snoozedUntil === 'string' && updated.snoozedUntil.trim()
              ? updated.snoozedUntil
              : null
            : patch.snoozedUntil;
        if (updated && 'snoozedAt' in updated) {
          localPatch.snoozedAt =
            typeof updated.snoozedAt === 'string' && updated.snoozedAt.trim()
              ? updated.snoozedAt
              : null;
        }
      }
      this.aggregator.applyLocalThreadPatch(threadId, localPatch);
      this.emit({ type: 'threads-changed', data: { reason: 'patch-meta', threadId } });
      return updated;
    });
  }

  async deleteThread(
    threadId: string,
    opts?: { deleteTarget?: SessionDeleteTarget },
  ): Promise<void> {
    const wasFollower = this.isFollowerProxy();
    await this.runOrProxy('deleteThread', [threadId, opts], async () => {
      const parsed = parseThreadKey(threadId);
      if (!parsed) throw new Error('Invalid thread id');
      const startGen = this.scopeGeneration;
      const startScope = this.activeScope ?? this.getCurrentScope();
      const assertCurrent = () => {
        if (
          this.scopeGeneration !== startGen ||
          (startScope && this.activeScope !== startScope)
        ) {
          throw Object.assign(new Error('Session changed'), { code: 'SESSION_CHANGED' });
        }
      };

      await confirmRemoteSessionDeletion(parsed.sessionId, {
        assertCurrent,
        write: () =>
          patchSessionWithDeleteTarget({ status: 'deleted' as const }, opts?.deleteTarget, (body) =>
            this.controller.invoke<Record<string, unknown> | null>(
              parsed.executorId,
              'local-db:sessions:patch-meta',
              [parsed.sessionId, body],
            ),
          ),
        readStatus: () =>
          this.controller.invoke(parsed.executorId, SESSION_DELETE_STATUS_CHANNEL, [
            parsed.sessionId,
          ]),
      });

      assertCurrent();
      this.aggregator.applyLocalThreadPatch(threadId, { status: 'deleted' });
      this.purgeDeletedThreadCache(threadId, startScope);
      if (startScope && this.activeScope === startScope) {
        for (const status of ['active', 'archived'] as const) {
          const snap = this.buildCachedThreadsSnapshot(status);
          if (!snap) continue;
          const fpKey = `${startScope}::${status}`;
          const nextFp = computeThreadsSnapshotFingerprint(snap);
          if (this.lastPersistedSnapshotFp.get(fpKey) !== nextFp) {
            void this.localCache.putThreadsSnapshot(startScope, status, snap).then((ok) => {
              if (ok && this.scopeGeneration === startGen && this.activeScope === startScope) {
                this.lastPersistedSnapshotFp.set(fpKey, nextFp);
              }
            });
          }
        }
      }
      this.emit({ type: 'threads-changed', data: { reason: 'delete', threadId } });
    });
    if (wasFollower) {
      this.aggregator.applyLocalThreadPatch(threadId, { status: 'deleted' });
      this.purgeDeletedThreadCache(threadId);
    }
  }

  private async resolveLatestForkableAssistantClientId(
    executorId: string,
    sessionId: string,
  ): Promise<string> {
    const rawSession = await this.controller
      .invoke<Record<string, unknown> | null>(executorId, 'local-db:sessions:get', [sessionId])
      .catch(() => null);
    const clearedAt = extractSessionClearedAt(rawSession);
    const activeTurnStartedAt = parseMessageTimestamp(rawSession?.activeTurnStartedAt) ?? 0;
    const lastTurnEndedAt = parseMessageTimestamp(rawSession?.lastTurnEndedAt) ?? 0;
    const inFlight = activeTurnStartedAt > lastTurnEndedAt;
    const completedBefore = inFlight
      ? lastTurnEndedAt > 0
        ? lastTurnEndedAt + 1
        : activeTurnStartedAt
      : null;

    const findAnchor = (list: readonly RawMessage[]): string | null => {
      for (let i = list.length - 1; i >= 0; i -= 1) {
        const msg = list[i]!;
        if ((msg as { rewindAt?: unknown }).rewindAt != null) continue;
        const ts = parseMessageTimestamp(msg.createdAt);
        if (clearedAt !== null && ts !== null && ts <= clearedAt) continue;
        if (completedBefore !== null && ts !== null && ts >= completedBefore) continue;
        if (msg.role === 'assistant' && typeof msg.clientId === 'string' && msg.clientId.trim()) {
          return msg.clientId.trim();
        }
      }
      return null;
    };

    const pageSize = 100;
    let beforeId: string | undefined;
    let sawAnyVisibleMessage = false;
    for (let page = 0; page < 3; page += 1) {
      const opts: Record<string, unknown> = beforeId
        ? { limit: pageSize, before: beforeId }
        : completedBefore !== null
          ? { limit: pageSize, beforeTs: completedBefore }
          : { limit: pageSize };
      const raw = await this.controller.invoke(executorId, 'local-db:messages:list', [sessionId, opts]);
      const list = unwrapMessages(raw);
      if (list.length === 0) break;
      if (
        !sawAnyVisibleMessage &&
        list.some((m) => {
          if ((m as { rewindAt?: unknown }).rewindAt != null) return false;
          const ts = parseMessageTimestamp(m.createdAt);
          return clearedAt === null || ts === null || ts > clearedAt;
        })
      ) {
        sawAnyVisibleMessage = true;
      }
      const anchor = findAnchor(list);
      if (anchor) return anchor;
      if (list.length < pageSize && !hasRemoteRowsTrimmed(raw)) break;
      const oldest = list[0];
      const nextBefore =
        (typeof oldest?.id === 'string' && oldest.id) ||
        (typeof oldest?.clientId === 'string' && oldest.clientId) ||
        undefined;
      if (!nextBefore || nextBefore === beforeId) break;
      beforeId = nextBefore;
    }

    if (!sawAnyVisibleMessage) {
      throw Object.assign(new Error('Source session has not run yet'), {
        code: 'SOURCE_NEVER_RAN',
      });
    }
    throw Object.assign(new Error('Wait for the first completed reply'), {
      code: 'NO_PRIOR_ASSISTANT',
    });
  }

  private pendingForkStorageKey(
    executorId: string,
    sessionId: string,
    anchorKey: string,
  ): string {
    const scope = this.activeScope ?? this.getCurrentScope() ?? 'anon';
    return `nara.fork-request.v1:${JSON.stringify([scope, executorId, sessionId, anchorKey])}`;
  }

  private readPendingForkRequest(storageKey: string, sessionId: string): ForkRequest | null {
    if (typeof localStorage === 'undefined') return null;
    try {
      const raw = localStorage.getItem(storageKey);
      if (!raw || raw.length > 8192) return null;
      const parsed = JSON.parse(raw) as Partial<ForkRequest> | null;
      if (
        !parsed ||
        parsed.version !== 1 ||
        (parsed.action !== 'create' && parsed.action !== 'status') ||
        parsed.sourceSessionId !== sessionId ||
        typeof parsed.requestId !== 'string' ||
        !parsed.requestId.trim() ||
        typeof parsed.messageClientId !== 'string' ||
        !parsed.messageClientId.trim()
      ) {
        return null;
      }
      return {
        version: 1,
        action: parsed.action,
        requestId: parsed.requestId,
        sourceSessionId: parsed.sourceSessionId,
        messageClientId: parsed.messageClientId,
      };
    } catch {
      return null;
    }
  }

  private writePendingForkRequest(storageKey: string, req: ForkRequest): void {
    if (typeof localStorage === 'undefined') return;
    try {
      localStorage.setItem(storageKey, JSON.stringify(req));
    } catch {
      // Ignore storage quota errors.
    }
  }

  private clearPendingForkRequest(storageKey: string, expectedRequestId: string): void {
    if (typeof localStorage === 'undefined') return;
    try {
      const raw = localStorage.getItem(storageKey);
      if (!raw) return;
      const parsed = JSON.parse(raw) as { requestId?: unknown } | null;
      if (parsed?.requestId === expectedRequestId) {
        localStorage.removeItem(storageKey);
      }
    } catch {
      // Ignore corrupt storage while releasing a terminal request.
    }
  }

  async forkThread(
    threadId: string,
    opts?: { messageClientId?: string; requestId?: string },
  ): Promise<ForkThreadResult> {
    return this.runOrProxy(
      'forkThread',
      [threadId, opts],
      async () => {
        const parsed = parseThreadKey(threadId);
        if (!parsed) throw new Error('Invalid thread id');
        const { executorId, sessionId } = parsed;
        const explicitMessageClientId =
          typeof opts?.messageClientId === 'string' && opts.messageClientId.trim()
            ? opts.messageClientId.trim()
            : undefined;
        const anchorKey = explicitMessageClientId ?? '__latest__';
        const storageKey = this.pendingForkStorageKey(executorId, sessionId, anchorKey);
        const savedRequest = this.readPendingForkRequest(storageKey, sessionId);

        let forkRequestVersion = 0;
        try {
          const caps = await this.controller.invoke<{ forkRequestVersion?: number }>(
            executorId,
            'maker:fork',
            [{ action: 'capabilities' }],
            { timeoutMs: 10_000 },
          );
          if (caps && typeof caps.forkRequestVersion === 'number') {
            forkRequestVersion = caps.forkRequestVersion;
          }
        } catch {
          forkRequestVersion = 0;
        }

        let createdSession: Record<string, unknown> | null = null;
        let outcome: ForkOutcome | undefined;
        if (forkRequestVersion === 1) {
          let attempt: ForkRequest;
          if (savedRequest) {
            attempt = savedRequest;
          } else {
            const messageClientId =
              explicitMessageClientId ??
              (await this.resolveLatestForkableAssistantClientId(executorId, sessionId));
            const requestId =
              typeof opts?.requestId === 'string' && opts.requestId.trim()
                ? opts.requestId.trim()
                : createForkRequestId();
            attempt = {
              version: 1,
              action: 'create',
              requestId,
              sourceSessionId: sessionId,
              messageClientId,
            };
            // Persist the status-only recovery handle BEFORE dispatching `create` so retries
            // after an uncertain transport failure check the original child instead of duplicating.
            this.writePendingForkRequest(storageKey, { ...attempt, action: 'status' });
          }

          let receipt: ForkReceipt<Record<string, unknown>> & { failure?: unknown };
          try {
            receipt = await recoverForkRequest<Record<string, unknown>>(attempt, (req) =>
              this.controller.invoke<ForkReceipt<Record<string, unknown>>>(
                executorId,
                'maker:fork',
                [req],
                { timeoutMs: 30_000 },
              ),
            );
          } catch (err) {
            if (shouldForgetForkRequest(attempt.action, err)) {
              this.clearPendingForkRequest(storageKey, attempt.requestId);
            }
            throw err;
          }

          if (receipt.state === 'complete' && receipt.session) {
            createdSession = receipt.session;
            outcome = receipt.outcome;
            this.clearPendingForkRequest(storageKey, attempt.requestId);
          } else if (receipt.state === 'failed' || receipt.state === 'not-sent') {
            this.clearPendingForkRequest(storageKey, attempt.requestId);
            if (attempt.action === 'status') {
              // Prior attempt never committed; immediately retry with a fresh requestId.
              const freshRequest: ForkRequest = {
                version: 1,
                action: 'create',
                requestId: createForkRequestId(),
                sourceSessionId: sessionId,
                messageClientId: attempt.messageClientId,
              };
              this.writePendingForkRequest(storageKey, { ...freshRequest, action: 'status' });
              let retryReceipt: ForkReceipt<Record<string, unknown>> & { failure?: unknown };
              try {
                retryReceipt = await recoverForkRequest<Record<string, unknown>>(
                  freshRequest,
                  (req) =>
                    this.controller.invoke<ForkReceipt<Record<string, unknown>>>(
                      executorId,
                      'maker:fork',
                      [req],
                      { timeoutMs: 30_000 },
                    ),
                );
              } catch (retryErr) {
                if (shouldForgetForkRequest('create', retryErr)) {
                  this.clearPendingForkRequest(storageKey, freshRequest.requestId);
                }
                throw retryErr;
              }
              if (retryReceipt.state === 'complete' && retryReceipt.session) {
                createdSession = retryReceipt.session;
                outcome = retryReceipt.outcome;
                this.clearPendingForkRequest(storageKey, freshRequest.requestId);
              } else if (retryReceipt.state === 'failed' || retryReceipt.state === 'not-sent') {
                this.clearPendingForkRequest(storageKey, freshRequest.requestId);
                throw retryReceipt.failure ?? new Error('Fork failed');
              } else {
                throw Object.assign(new Error('Fork outcome unknown'), {
                  code: 'FORK_OUTCOME_UNKNOWN',
                  requestId: freshRequest.requestId,
                });
              }
            } else {
              throw receipt.failure ?? new Error('Fork failed');
            }
          } else {
            throw Object.assign(new Error('Fork outcome unknown'), {
              code: 'FORK_OUTCOME_UNKNOWN',
              requestId: attempt.requestId,
            });
          }
        } else {
          // A downgraded host cannot recover a persisted v1 fork request; fail closed
          // instead of issuing a duplicate legacy fork.
          if (savedRequest) {
            throw Object.assign(new Error('Fork outcome unknown'), {
              code: 'FORK_OUTCOME_UNKNOWN',
              requestId: savedRequest.requestId,
            });
          }
          const messageClientId =
            explicitMessageClientId ??
            (await this.resolveLatestForkableAssistantClientId(executorId, sessionId));
          createdSession = (await this.controller.invoke<Record<string, unknown> | null>(
            executorId,
            'maker:fork',
            [sessionId, messageClientId],
            { timeoutMs: 30_000 },
          )) ?? null;
        }

        const newSessionId =
          (typeof createdSession?.id === 'string' && createdSession.id) ||
          (typeof createdSession?.sessionId === 'string' && createdSession.sessionId) ||
          '';
        if (!newSessionId) {
          throw new Error('Fork did not return a session id');
        }
        const newThreadId = makeThreadKey(executorId, newSessionId);
        const title =
          typeof createdSession?.title === 'string' && createdSession.title.trim()
            ? createdSession.title.trim()
            : undefined;
        this.emit({ type: 'threads-changed', data: { reason: 'fork', threadId: newThreadId } });
        return {
          threadId: newThreadId,
          executorId,
          sessionId: newSessionId,
          ...(title ? { title } : {}),
          ...(outcome ? { outcome } : {}),
        };
      },
      { timeoutMs: 70_000 },
    );
  }

  async getMessagesAroundClientId(
    threadId: string,
    messageClientId: string,
    radius = 20,
  ): Promise<RawMessage[]> {
    return this.runOrProxy(
      'getMessagesAroundClientId',
      [threadId, messageClientId, radius],
      async () => {
        const parsed = parseThreadKey(threadId);
        if (!parsed || !messageClientId.trim()) return [];
        const raw = await this.controller.invoke(
          parsed.executorId,
          'local-db:messages:around-client-id',
          [parsed.sessionId, messageClientId.trim(), { radius }],
        );
        return unwrapMessages(raw);
      },
    );
  }

  async deleteMessage(threadId: string, messageClientId: string): Promise<DeleteMessageResult> {
    return this.runOrProxy('deleteMessage', [threadId, messageClientId], async () => {
      const parsed = parseThreadKey(threadId);
      if (!parsed) throw new Error('Invalid thread id');
      const { executorId, sessionId } = parsed;
      const res = (await this.controller.invoke<{
        sessionId?: string;
        clientId?: string;
        clientIds?: string[];
      } | null>(executorId, 'maker:message:delete', [sessionId, messageClientId])) ?? null;
      const deletedClientIds =
        Array.isArray(res?.clientIds) && res.clientIds.length > 0
          ? res.clientIds.filter((id): id is string => typeof id === 'string' && id.length > 0)
          : [messageClientId];
      const deletedSet = new Set(deletedClientIds);
      const scope = this.activeScope ?? this.getCurrentScope();
      const existing = this.threadMessagesMemCache.get(threadId);
      if (existing && deletedSet.size > 0) {
        const prevList = unwrapMessages(existing.messages);
        const nextList = removeDeletedMessages(prevList, deletedSet);
        if (nextList !== prevList) {
          const updated = boundThreadMessagesResponse(
            { ...existing, messages: nextList },
            DEFAULT_MAX_MESSAGES_PER_THREAD,
          );
          this.setMemThreadMessages(threadId, updated);
          if (scope) {
            this.persistThreadMessagesIfChanged(scope, this.scopeGeneration, threadId, updated);
          }
        }
      }
      return {
        sessionId: typeof res?.sessionId === 'string' && res.sessionId ? res.sessionId : sessionId,
        clientId: typeof res?.clientId === 'string' && res.clientId ? res.clientId : messageClientId,
        deletedClientIds,
      };
    });
  }

  async regenerateThreadTitle(threadId: string): Promise<{ title: string | null }> {
    return this.runOrProxy('regenerateThreadTitle', [threadId], async () => {
      const parsed = parseThreadKey(threadId);
      if (!parsed) throw new Error('Invalid thread id');
      const res = (await this.controller.invoke<{ title?: unknown } | null>(
        parsed.executorId,
        'maker:regenerate-title',
        [{ sessionId: parsed.sessionId }],
      )) ?? null;
      const title = typeof res?.title === 'string' && res.title.trim() ? res.title.trim() : null;
      return { title };
    });
  }

  async getWorktreeRemovalPreview(threadId: string): Promise<WorktreeRemovalPreflight> {
    return this.runOrProxy('getWorktreeRemovalPreview', [threadId], async () => {
      const parsed = parseThreadKey(threadId);
      if (!parsed) return 'unknown';
      try {
        const preview = (await this.controller.invoke<{
          hasWorktree?: boolean;
          dirty?: boolean;
          unmerged?: boolean;
          canDiscardChanges?: boolean;
        }>(parsed.executorId, 'worktree:removal-preview', [parsed.sessionId])) ?? null;
        if (!preview || !preview.hasWorktree || !preview.dirty) return 'clean';
        if (preview.unmerged === true) {
          return preview.canDiscardChanges === true ? 'unmerged-discardable' : 'unmerged';
        }
        return preview.canDiscardChanges === true ? 'dirty-discardable' : 'dirty';
      } catch {
        return 'unknown';
      }
    });
  }

  /**
   * The pull or merge requests the computer has linked to this task, each with the status that
   * computer holds for it. Throws when the computer cannot be asked, so the caller keeps what it
   * shows; a status that could not be read comes back as null beside its request.
   *
   * `skipStatusFor` names requests (by status key) whose status is not asked for and comes back
   * null: the links are always read in full, so a request unlinked elsewhere still disappears.
   *
   * Once `signal` is aborted (nobody is looking at the task any more) no further call is sent:
   * the links may already be on their way back, but the status calls after them are not made.
   */
  async getThreadPrStatus(
    threadId: string,
    skipStatusFor: readonly string[] = [],
    signal?: AbortSignal,
  ): Promise<ThreadPrEntry[]> {
    const parsed = parseThreadKey(threadId);
    if (!parsed) return [];
    return this.runOrProxy('getThreadPrStatus', [threadId, skipStatusFor], async () => {
      const invoke = this.usageInvoke(signal);
      const refs = selectSessionPrRefs(
        await invoke(parsed.executorId, 'git-context:pr-refs:list', [parsed.sessionId]),
      );
      if (refs.length === 0) return [];
      // A merged request cannot change again; the caller keeps the status it already has for it.
      const skip = new Set(skipStatusFor);
      const queries = refs.filter((ref) => !skip.has(prStatusKey(ref))).map(prStatusQuery);
      let statuses: PrStatusResult[] = [];
      try {
        if (queries.length > 0) {
          statuses = await remotePrStatuses(queries, parsed.sessionId, (channel, args) =>
            invoke(parsed.executorId, channel, args),
          );
        }
      } catch (error) {
        if (signal?.aborted) throw error;
        // The requests are still worth showing; their status follows on the next read.
      }
      return refs.map((ref) => ({
        ref,
        status: statuses.find((status) => status && prStatusKey(status) === prStatusKey(ref)) ?? null,
      }));
    }, { retryOnFailover: true, ...(signal ? { signal } : {}) });
  }

  /**
   * What stands behind a request's counts: each check on its head, who has approved or asked for
   * changes, and the review threads still open. One call to the computer per kind asked for, sent
   * together; a kind that cannot be read comes back null and the others still answer. Only GitHub
   * requests have details, and only a computer signed in to the same account gives them.
   *
   * `refresh` has the computer ask GitHub again instead of answering from its minute-long cache:
   * for when the request is known to have changed since the last answer.
   */
  async getPrDetails(
    threadId: string,
    ref: PrIdentity,
    kinds: readonly PrDetailKind[],
    refresh = false,
    headSha: string | null = null,
  ): Promise<PrDetails> {
    const parsed = parseThreadKey(threadId);
    const pr = prStatusQuery(ref);
    if (!parsed || kinds.length === 0 || pr.provider === 'gitlab') return EMPTY_PR_DETAILS;
    return this.runOrProxy('getPrDetails', [threadId, pr, kinds, refresh, headSha], async () => {
      let unsupported: unknown = null;
      const refused = new Set<unknown>();
      const details = await readPrDetails(
        pr,
        kinds,
        (args) =>
          this.controller
            .invoke(parsed.executorId, 'git-context:github-read', [{ method: 'get_pr_details', args }])
            .catch((error: unknown) => {
              if (isPrReadUnsupportedError(error)) {
                unsupported ??= error;
                refused.add(args.kind);
              }
              throw error;
            }),
        { refresh, headSha },
      );
      if (unsupported !== null && refused.size === new Set(kinds).size) throw unsupported;
      return details;
    });
  }

  async executeTaskTags(executorId: string, request: TaskTagRequest): Promise<TaskTagResult> {
    return this.runOrProxy('executeTaskTags', [executorId, request], async () => {
      const raw = (await this.controller.invoke<TaskTagResult>(
        executorId,
        'local-db:task-tags:execute',
        [request],
      )) as TaskTagResult;
      const tags = normalizeTaskTags(raw?.tags, 256);
      const sessions = Array.isArray(raw?.sessions)
        ? raw.sessions.map((row) => ({
            sessionId: row.sessionId,
            tags: normalizeTaskTags(row.tags),
          }))
        : [];
      const catalogChanged = this.aggregator.applyRunnerTagCatalog(executorId, tags);
      let sessionChanged = false;
      for (const row of sessions) {
        if (this.aggregator.applySessionTags(makeThreadKey(executorId, row.sessionId), row.tags)) {
          sessionChanged = true;
        }
      }
      if (
        catalogChanged ||
        sessionChanged ||
        !['get', 'list', 'find', 'previewDelete'].includes(request.action)
      ) {
        this.emit({
          type: 'threads-changed',
          data: { reason: `task-tags:${request.action}` },
        });
      }
      return {
        ...raw,
        tags,
        sessions,
      };
    });
  }

  async moveThreadToProject(
    threadId: string,
    workingDir: string | null,
  ): Promise<MovedThreadProjectResult> {
    return this.runOrProxy('moveThreadToProject', [threadId, workingDir], async () => {
      const parsed = parseThreadKey(threadId);
      if (!parsed) throw new Error('Invalid thread id');
      const result = await this.controller.invoke<TaskMigrationView>(
        parsed.executorId,
        TASK_MIGRATION_CHANNEL,
        [
          {
            action: 'move-project',
            sessionId: parsed.sessionId,
            workingDir,
          },
        ],
      );
      if (result?.projectMove?.sessionId !== parsed.sessionId) {
        throw new Error('MIGRATION_FAILED');
      }
      let row: Record<string, unknown> | null = null;
      try {
        row = (await this.controller.invoke<Record<string, unknown> | null>(
          parsed.executorId,
          'local-db:sessions:get',
          [parsed.sessionId],
        )) ?? null;
      } catch {
        // Fallback to projectMove payload below.
      }
      const nextWorkspaceKind =
        typeof row?.workspaceKind === 'string'
          ? row.workspaceKind
          : result.projectMove.workspaceKind;
      const nextWorkingDir =
        typeof row?.workingDir === 'string'
          ? row.workingDir
          : (result.projectMove.workingDir ?? null);
      const nextProjectDir =
        nextWorkspaceKind === 'dialogue'
          ? null
          : typeof row?.projectDir === 'string'
            ? row.projectDir
            : (result.projectMove.projectDir ?? result.projectMove.workingDir ?? null);
      const patched = this.aggregator.applyLocalThreadPatch(threadId, {
        workingDir: nextWorkingDir,
        projectDir: nextProjectDir,
        workspaceKind: nextWorkspaceKind,
      });
      this.emit({ type: 'threads-changed', data: { reason: 'move-project', threadId } });
      return {
        workingDir: patched?.workingDir ?? nextWorkingDir,
        projectDir: patched?.projectDir ?? nextProjectDir,
        projectName: patched?.projectName ?? null,
        projectIcon: patched?.projectIcon ?? null,
        workspaceKind: patched?.workspaceKind ?? nextWorkspaceKind,
      };
    });
  }

  async getRunnerProjects(deviceId: string): Promise<RunnerProjectOption[]> {
    return this.runOrProxy('getRunnerProjects', [deviceId], async () => {
      const workdirs = await this.getRunnerWorkdirs(deviceId).catch(() => []);
      return this.aggregator.getRunnerProjectOptions(deviceId, workdirs);
    });
  }

  /** Reads what the device knows about its projects. Both reads are live; nothing is cached here. */
  async getRunnerProjectCatalog(deviceId: string): Promise<RunnerProjectCatalog> {
    return this.runOrProxy(
      'getRunnerProjectCatalog',
      [deviceId],
      async () => {
        const [rawDirs, settings] = await Promise.all([
          this.controller.invoke<unknown>(deviceId, 'local-db:recent-workdirs:list', []),
          this.readProjectSettings(deviceId),
        ]);
        const directories: RunnerProjectCatalog['directories'] = [];
        for (const row of Array.isArray(rawDirs) ? rawDirs : []) {
          if (!row || typeof row !== 'object') continue;
          const { path, lastUsedAt, exists } = row as Record<string, unknown>;
          // A buddy's own folder is the device's bookkeeping, not a project the user made.
          if (typeof path !== 'string' || !path.trim() || isTeammateProjectPath(path)) continue;
          const usedAt = typeof lastUsedAt === 'string' ? Date.parse(lastUsedAt) : NaN;
          directories.push({
            path,
            lastUsedAt: Number.isFinite(usedAt) ? usedAt : null,
            // A folder that is gone or unmounted stays listed until it is taken off the list.
            exists: exists !== false,
          });
        }
        return { deviceId, directories, settings };
      },
      { retryOnFailover: true },
    );
  }

  /** Null from a device that predates project settings; its directories are still listed. */
  private async readProjectSettings(deviceId: string): Promise<HostProjectAliasesSnapshot | null> {
    try {
      return parseHostProjectAliasesSnapshot(
        await this.controller.invoke<unknown>(deviceId, PROJECT_ALIASES_GET_CHANNEL, []),
      );
    } catch (err) {
      if (deviceLacksChannel(err)) return null;
      throw err;
    }
  }

  /**
   * Writes a project's settings on the device, listing the directory as a project first when
   * `create` is set. Resolves to the directory as the device spells it.
   */
  async saveRunnerProject(deviceId: string, input: SaveRunnerProjectInput): Promise<{ dir: string }> {
    return this.runOrProxy('saveRunnerProject', [deviceId, input], async () => {
      // The device refuses a write that does not carry the stamp of its current account.
      const stamp = (await this.readProjectSettings(deviceId))?.ownerStamp;
      if (!stamp) throw new Error(PROJECT_DEVICE_OUTDATED);
      const value: Record<string, unknown> = {};
      if (input.name !== undefined) value.name = input.name.trim();
      if (input.muted !== undefined) value.notificationsMuted = input.muted;
      const reply = parseHostProjectAliasesSnapshot(
        await this.controller.invoke<unknown>(deviceId, PROJECT_SETTINGS_SET_CHANNEL, [
          {
            projectKey: `local:${input.dir}`,
            field: 'profile',
            value,
            create: input.create === true,
            ...stamp,
          },
        ]),
      );
      // The device announces changed settings itself, but never a newly listed directory.
      if (input.create) void this.deviceConfigs.refreshWorkdirs(deviceId).catch(() => undefined);
      void this.deviceConfigs.refreshProjectAliases(deviceId).catch(() => undefined);
      const created = reply?.createdProjectKey;
      return { dir: created?.startsWith('local:') ? created.slice(6) : input.dir };
    });
  }

  /**
   * Takes a directory off the device's project list, as Desktop does when it removes a project on
   * another device: tasks, files, and the name and icon stored for the directory all stay.
   */
  async removeRunnerProject(deviceId: string, dir: string): Promise<void> {
    return this.runOrProxy('removeRunnerProject', [deviceId, dir], async () => {
      await this.controller.invoke(deviceId, 'local-db:recent-workdirs:remove', [{ path: dir }]);
      void this.deviceConfigs.refreshWorkdirs(deviceId).catch(() => undefined);
    });
  }

  /** Lists the folders inside `path` on the device; `~` is that device's home directory. */
  async listRunnerDirectory(deviceId: string, path: string): Promise<RunnerDirectoryListing> {
    return this.runOrProxy(
      'listRunnerDirectory',
      [deviceId, path],
      async () => {
        const res = await this.controller.invoke<Record<string, unknown>>(deviceId, 'fs:list-dir', [
          { path, canonicalDirectory: true },
        ]);
        const resolved = typeof res?.resolvedPath === 'string' ? res.resolvedPath : '';
        if (!resolved) throw new Error('Unexpected fs:list-dir response');
        const named = (rows: unknown): Array<Record<string, unknown>> =>
          (Array.isArray(rows) ? rows : []).filter(
            (row): row is Record<string, unknown> =>
              Boolean(row) && typeof row.name === 'string' && typeof row.path === 'string',
          );
        const drives = named(res.drives).map((drive) => ({
          name: drive.name as string,
          path: drive.path as string,
          current: drive.current === true,
        }));
        return {
          path: resolved,
          parent: typeof res.parent === 'string' ? res.parent : null,
          entries: named(res.entries).map((entry) => ({
            name: entry.name as string,
            path: entry.path as string,
          })),
          ...(drives.length > 0 ? { drives } : {}),
          ...(res.drivesPending === true ? { drivesPending: true } : {}),
        };
      },
      { retryOnFailover: true },
    );
  }

  /** Creates `path` on the device (and any missing parents) and resolves to it. */
  async createRunnerDirectory(deviceId: string, path: string): Promise<string> {
    return this.runOrProxy('createRunnerDirectory', [deviceId, path], async () => {
      await this.controller.invoke(deviceId, 'fs:mkdir-p', [{ path }]);
      const stat = await this.controller.invoke<Record<string, unknown>>(deviceId, 'fs:stat-path', [
        { path, canonicalDirectory: true },
      ]);
      return (typeof stat?.resolvedPath === 'string' && stat.resolvedPath) || path;
    });
  }

  /** The uploaded image a project uses as its icon, as a data URL; null when it has none. */
  async getRunnerProjectIconImage(deviceId: string, dir: string): Promise<string | null> {
    return this.runOrProxy(
      'getRunnerProjectIconImage',
      [deviceId, dir],
      async () => {
        const image = await this.controller.invoke<unknown>(
          deviceId,
          'sidebar-settings:get-project-icon-image',
          [{ projectKey: `local:${dir}` }],
        );
        return typeof image === 'string' && image.startsWith('data:image/') ? image : null;
      },
      { retryOnFailover: true },
    );
  }

  async invokeSharedTaskHost<T = unknown>(
    executorId: string,
    command: SharedTaskHostCommand,
  ): Promise<T> {
    return this.runOrProxy('invokeSharedTaskHost', [executorId, command], async () => {
      const res = await this.controller.invoke<T>(executorId, SHARED_TASK_HOST_CHANNEL, [command]);
      if (command.action === 'invite' && res && typeof res === 'object' && !Array.isArray(res)) {
        const rec = res as { invitation?: unknown; invitationLink?: unknown };
        if (
          typeof rec.invitation === 'string' &&
          (typeof rec.invitationLink !== 'string' || !rec.invitationLink.trim())
        ) {
          try {
            const region = this.auth.getRegion();
            const server = REGION_PUBLIC_ENDPOINTS[region].deviceLinkApiBaseUrl;
            const app = region === 'cn' ? 'cindycn' : 'cindy';
            const invitationLink = buildSharedTaskInvitationLink(rec.invitation, server, app);
            return { ...rec, invitationLink } as T;
          } catch {
            // Fall back to the bare invitation token if non-standard.
          }
        }
      }
      return res;
    });
  }

  /** One remote desktop request to a device; the viewer in the page owns the lease and media. */
  async remoteDesktopRequest<T = unknown>(deviceId: string, request: RemoteDesktopRequest): Promise<T> {
    // A renewal that has not come back within 5s is given up, so the next one can still reach
    // the device before its 12s lease runs out; everything else gets the channel's full budget.
    const heartbeat = request.op === 'heartbeat';
    return this.runOrProxy(
      'remoteDesktopRequest',
      [deviceId, request],
      () =>
        this.controller.invoke<T>(
          deviceId,
          REMOTE_DESKTOP_CHANNEL,
          [request],
          heartbeat ? { maxTimeoutMs: REMOTE_DESKTOP_HEARTBEAT_TIMEOUT_MS } : undefined,
        ),
      // From another tab the wait also covers opening the link, so a slow but valid answer
      // (a cold computer's first video offer) is not dropped on the way back.
      { timeoutMs: heartbeat ? undefined : REMOTE_DESKTOP_INVOKE_MS + REMOTE_DESKTOP_PROXY_MARGIN_MS },
    );
  }

  async remoteDesktopIce(deviceId: string): Promise<DesktopVideoIceConfig> {
    return this.runOrProxy('remoteDesktopIce', [deviceId], () =>
      this.controller.loadRemoteDesktopIce(deviceId),
    );
  }

  async navigateDeviceSettings(target: SettingsNavigationTarget): Promise<unknown> {
    return this.runOrProxy('navigateDeviceSettings', [target], () =>
      this.controller.invoke(target.deviceId, SETTINGS_NAVIGATE_CHANNEL, [target]),
    );
  }

  async listSchedules(
    force = false,
    targetDeviceIds?: readonly string[] | null,
  ): Promise<SchedulesResponse> {
    const normalizedTargets =
      targetDeviceIds && targetDeviceIds.length > 0
        ? [...new Set(targetDeviceIds.filter((id): id is string => typeof id === 'string' && id.length > 0))].sort()
        : null;
    return this.runOrProxy(
      'listSchedules',
      [force, normalizedTargets],
      async () => {
        const flightKey = normalizedTargets ? normalizedTargets.join(',') : '__all__';
        if (!force) {
          const existingFlight = this.inFlightListSchedules.get(flightKey);
          if (existingFlight) return existingFlight;
          // If an all-runner refresh is already in flight, reuse it for any targeted subset too.
          if (normalizedTargets) {
            const allFlight = this.inFlightListSchedules.get('__all__');
            if (allFlight) return allFlight;
          }
        }
        const targetSet = normalizedTargets ? new Set(normalizedTargets) : null;
        const startGen = this.scopeGeneration;
        const work = (async (): Promise<SchedulesResponse> => {
          const rawRunners = await this.controller.listDevices();
          const listMeta = getDeviceListSnapshotMeta(rawRunners);
          const directoryComplete =
            listMeta?.allDirectoriesConfirmed ?? listMeta?.directoryConfirmed ?? true;
          const runners = rawRunners.filter((r) => !r.isSelf);
          if (this.scopeGeneration !== startGen) {
            return { schedules: [], errors: [], directoryComplete: false };
          }
          if (listMeta?.interruptedBySuspend) {
            const fallbackRunners =
              runners.length > 0 ? runners : this.cachedRunners.filter((r) => !r.isSelf);
            const fallbackById = new Map(fallbackRunners.map((r) => [r.deviceId, r]));
            const merged: UnifiedSchedule[] = [];
            for (const [deviceId, list] of this.schedulesCacheByDevice.entries()) {
              const runner = fallbackById.get(deviceId);
              if (!runner) continue;
              const online = Boolean(runner.online && runner.remoteControlEnabled);
              for (const item of list) {
                merged.push({
                  ...item,
                  executorName: runner.name,
                  executorOnline: online,
                  running: online ? item.running : false,
                });
              }
            }
            return {
              schedules: sortUnifiedSchedules(merged),
              errors: [],
              directoryComplete: false,
              interruptedBySuspend: true,
            };
          }
          const runnerById = new Map(runners.map((r) => [r.deviceId, r]));
          const onlineRunners = runners.filter(
            (r) =>
              r.online &&
              r.remoteControlEnabled &&
              (!targetSet || targetSet.has(r.deviceId)),
          );
          const errors: RunnerSyncError[] = [];

          await Promise.all(
            onlineRunners.map(async (runner) => {
              try {
                await this.controller.ensureLink(runner.deviceId);
                const [rawSchedules, rawSidebarIndex] = await Promise.all([
                  this.controller.invoke(runner.deviceId, 'maker:schedule:list', [
                    null,
                    { summaryOnly: true },
                  ]),
                  this.controller
                    .invoke(runner.deviceId, 'maker:schedule:list-sidebar-index-runs', [])
                    .catch((err) => {
                      if (isUnsupportedScheduleChannelError(err)) return null;
                      throw err;
                    }),
                ]);
                if (this.scopeGeneration !== startGen) return;
                const prevById = new Map(
                  (this.schedulesCacheByDevice.get(runner.deviceId) ?? []).map((item) => [
                    item.scheduleId,
                    item,
                  ]),
                );
                const { byScheduleId } = parseScheduleSidebarIndex(rawSidebarIndex, runner.deviceId);
                const rows = Array.isArray(rawSchedules) ? rawSchedules : [];
                const parsed: UnifiedSchedule[] = [];
                for (const row of rows) {
                  const rowId =
                    row && typeof row === 'object' && typeof (row as { id?: unknown }).id === 'string'
                      ? (row as { id: string }).id
                      : null;
                  const item = parseRemoteSchedule(
                    row,
                    { id: runner.deviceId, name: runner.name, online: true },
                    rowId ? byScheduleId.get(rowId) : undefined,
                    {
                      summaryOnly: true,
                      previous: rowId ? prevById.get(rowId) ?? null : null,
                    },
                  );
                  if (item) parsed.push(item);
                }
                this.schedulesCacheByDevice.set(runner.deviceId, parsed);
              } catch (err) {
                const message = err instanceof Error ? err.message : String(err ?? '');
                if (isUnsupportedScheduleChannelError(err)) {
                  this.schedulesCacheByDevice.set(runner.deviceId, []);
                  return;
                }
                errors.push({
                  executorId: runner.deviceId,
                  executorName: runner.name,
                  error: message || 'Failed to sync automations',
                });
              }
            }),
          );

          if (this.scopeGeneration !== startGen) {
            return { schedules: [], errors: [], directoryComplete: false };
          }

          const merged: UnifiedSchedule[] = [];
          for (const [deviceId, list] of this.schedulesCacheByDevice.entries()) {
            const runner = runnerById.get(deviceId);
            if (!runner) continue;
            const online = Boolean(runner.online && runner.remoteControlEnabled);
            for (const item of list) {
              merged.push({
                ...item,
                executorName: runner.name,
                executorOnline: online,
                running: online ? item.running : false,
              });
            }
          }

          return {
            schedules: sortUnifiedSchedules(merged),
            errors,
            directoryComplete,
          };
        })();

        this.inFlightListSchedules.set(flightKey, work);
        try {
          return await work;
        } finally {
          if (this.inFlightListSchedules.get(flightKey) === work) {
            this.inFlightListSchedules.delete(flightKey);
          }
        }
      },
      { retryOnFailover: true, timeoutMs: LIST_SCHEDULES_RPC_TIMEOUT_MS },
    );
  }

  async getSchedule(scheduleKey: string): Promise<UnifiedSchedule | null> {
    return this.runOrProxy(
      'getSchedule',
      [scheduleKey],
      async () => {
        const parsed = parseThreadKey(scheduleKey);
        if (!parsed) throw new Error('Invalid schedule id');
        const startGen = this.scopeGeneration;
        await this.controller.ensureLink(parsed.executorId);
        const raw = await this.controller.invoke(parsed.executorId, 'maker:schedule:get', [
          parsed.sessionId,
        ]);
        if (this.scopeGeneration !== startGen) return null;
        if (!raw || typeof raw !== 'object') return null;
        const runners = await this.controller.listDevices().catch(() => []);
        if (this.scopeGeneration !== startGen) return null;
        const cachedList = this.schedulesCacheByDevice.get(parsed.executorId) ?? [];
        const existing = cachedList.find((item) => item.scheduleId === parsed.sessionId) ?? null;
        const runner = runners.find((r) => r.deviceId === parsed.executorId);
        const full = parseRemoteSchedule(
          raw,
          {
            id: parsed.executorId,
            name: runner?.name ?? existing?.executorName ?? parsed.executorId,
            online: runner ? Boolean(runner.online && runner.remoteControlEnabled) : true,
          },
          existing
            ? {
                running: existing.running,
                unreadCount: existing.unreadCount,
                unreadFailedCount: existing.unreadFailedCount,
                latestRunStatus: existing.latestRunStatus,
                latestRunAt: existing.latestRunAt,
                latestRunSessionId: existing.latestRunSessionId,
                sessionIds: new Set<string>(),
              }
            : null,
          { summaryOnly: false, previous: existing },
        );
        if (!full) return null;
        if (existing) {
          this.schedulesCacheByDevice.set(
            parsed.executorId,
            cachedList.map((item) => (item.scheduleId === parsed.sessionId ? full : item)),
          );
        } else {
          this.schedulesCacheByDevice.set(parsed.executorId, [...cachedList, full]);
        }
        return full;
      },
      { retryOnFailover: true, timeoutMs: LIST_SCHEDULES_RPC_TIMEOUT_MS },
    );
  }

  async getScheduleInflightCount(scheduleKey: string): Promise<number> {
    return this.runOrProxy(
      'getScheduleInflightCount',
      [scheduleKey],
      async () => {
        const parsed = parseThreadKey(scheduleKey);
        if (!parsed) return 0;
        await this.controller.ensureLink(parsed.executorId);
        const raw = await this.controller.invoke(
          parsed.executorId,
          'maker:schedule:get-inflight-count',
          [parsed.sessionId],
        );
        return typeof raw === 'number' && Number.isFinite(raw) && raw > 0 ? Math.trunc(raw) : 0;
      },
      { retryOnFailover: true },
    );
  }

  async listScheduleRuns(scheduleKey: string, limit = 30): Promise<ScheduleRunEntry[]> {
    return this.runOrProxy(
      'listScheduleRuns',
      [scheduleKey, limit],
      async () => {
        const parsed = parseThreadKey(scheduleKey);
        if (!parsed) throw new Error('Invalid schedule id');
        const startGen = this.scopeGeneration;
        await this.controller.ensureLink(parsed.executorId);
        const raw = await this.controller.invoke(parsed.executorId, 'maker:schedule:list-runs', [
          parsed.sessionId,
          limit,
        ]);
        if (this.scopeGeneration !== startGen) return [];
        const runs = parseScheduleRuns(raw, parsed.executorId);
        const latest = runs[0] ?? null;
        if (latest) {
          const recentRuns = runs.slice(0, 8).map((r) => ({
            id: r.id,
            status: r.status,
            firedAt: r.firedAt,
            finishedAt: r.finishedAt,
            sessionId: r.sessionId,
            threadId: r.threadId,
            readAt: r.readAt,
          }));
          const cached = this.schedulesCacheByDevice.get(parsed.executorId);
          if (cached) {
            this.schedulesCacheByDevice.set(
              parsed.executorId,
              cached.map((s) =>
                s.scheduleId === parsed.sessionId
                  ? {
                      ...s,
                      latestRunStatus: latest.status,
                      latestRunAt: latest.firedAt,
                      latestRunSessionId: latest.sessionId,
                      latestRunThreadId: latest.threadId,
                      recentRuns,
                    }
                  : s,
              ),
            );
          }
        }
        return runs;
      },
      { retryOnFailover: true },
    );
  }

  /**
   * An answer button asks the device that runs the thread to call a plugin tool. The device
   * resolves the plugin and applies the thread's own permission check; this side only carries
   * the click. One click is one invoke, never retried: the call may have written something.
   * When the request left but no answer came back, the outcome is reported as unconfirmed
   * instead of failed, because the tool may have run.
   */
  async callAnswerPlugin(threadId: string, request: RichCallRequest, receiptKey: string): Promise<AnswerPluginCallOutcome> {
    try {
      return await this.runOrProxy(
        'callAnswerPlugin',
        [threadId, request, receiptKey],
        () => this.callAnswerPluginOnce(threadId, request, receiptKey),
        // The device may wait for a confirmation before running the tool; a standby tab has to
        // outlast the invoke's own deadline so it reports that outcome instead of a local timeout.
        { timeoutMs: ANSWER_PLUGIN_CALL_RPC_TIMEOUT_MS },
      );
    } catch (err) {
      // The leader tab went away or stopped answering while the call was with it.
      const code = err && typeof err === 'object' ? (err as { code?: unknown }).code : undefined;
      if (code === 'RPC_TIMEOUT' || code === 'LEADER_CHANGED') return ANSWER_PLUGIN_CALL_UNCONFIRMED;
      throw err;
    }
  }

  /** Leader side. The same button pressed in two tabs while the call is running joins that one call. */
  private callAnswerPluginOnce(threadId: string, request: RichCallRequest, receiptKey: string): Promise<AnswerPluginCallOutcome> {
    const key = `${threadId}\0${receiptKey}\0${JSON.stringify(request)}`;
    const running = this.answerPluginCalls.get(key);
    if (running) return running;
    const call = (async (): Promise<AnswerPluginCallOutcome> => {
      const parsed = parseThreadKey(threadId);
      if (!parsed) throw new Error('Invalid thread id');
      let written = false;
      try {
        await this.controller.ensureLink(parsed.executorId);
        return await this.controller.invoke<RichPluginCallResult>(
          parsed.executorId,
          RICH_ANSWER_CALL_CHANNEL,
          [parsed.sessionId, request],
          // A click always reaches the device: an earlier identical click's result is not reused.
          { onRequestWritten: () => { written = true; }, noResultCache: true },
        );
      } catch (err) {
        // Never written to the link, or turned away by the device before it ran anything.
        if (!written || refusedBeforeRunning(err)) throw err;
        // Anything else, a device error included, leaves open whether the tool ran: the device
        // also answers with an error when the tool ran and a check after it failed, or when a
        // result was too large to send back.
        return ANSWER_PLUGIN_CALL_UNCONFIRMED;
      }
    })().finally(() => {
      this.answerPluginCalls.delete(key);
    });
    this.answerPluginCalls.set(key, call);
    return call;
  }

  async pauseSchedule(scheduleKey: string): Promise<void> {
    return this.runOrProxy('pauseSchedule', [scheduleKey], async () => {
      const parsed = parseThreadKey(scheduleKey);
      if (!parsed) throw new Error('Invalid schedule id');
      const startGen = this.scopeGeneration;
      await this.controller.ensureLink(parsed.executorId);
      await this.controller.invoke(parsed.executorId, 'maker:schedule:pause', [parsed.sessionId]);
      if (this.scopeGeneration !== startGen) return;
      const cached = this.schedulesCacheByDevice.get(parsed.executorId);
      if (cached) {
        this.schedulesCacheByDevice.set(
          parsed.executorId,
          cached.map((s) =>
            s.scheduleId === parsed.sessionId
              ? { ...s, status: 'paused', running: false, unreadCount: 0, unreadFailedCount: 0 }
              : s,
          ),
        );
      }
      this.emit({
        type: 'schedules-changed',
        data: { reason: 'pause', executorId: parsed.executorId, scheduleId: parsed.sessionId },
      });
    });
  }

  async resumeSchedule(scheduleKey: string): Promise<void> {
    return this.runOrProxy('resumeSchedule', [scheduleKey], async () => {
      const parsed = parseThreadKey(scheduleKey);
      if (!parsed) throw new Error('Invalid schedule id');
      const startGen = this.scopeGeneration;
      await this.controller.ensureLink(parsed.executorId);
      await this.controller.invoke(parsed.executorId, 'maker:schedule:resume', [parsed.sessionId]);
      if (this.scopeGeneration !== startGen) return;
      const cached = this.schedulesCacheByDevice.get(parsed.executorId);
      if (cached) {
        this.schedulesCacheByDevice.set(
          parsed.executorId,
          cached.map((s) => (s.scheduleId === parsed.sessionId ? { ...s, status: 'active' } : s)),
        );
      }
      this.emit({
        type: 'schedules-changed',
        data: { reason: 'resume', executorId: parsed.executorId, scheduleId: parsed.sessionId },
      });
    });
  }

  async runScheduleNow(scheduleKey: string): Promise<RunScheduleNowResult> {
    try {
      return await this.runOrProxy(
        'runScheduleNow',
        [scheduleKey],
        async () => {
          const parsed = parseThreadKey(scheduleKey);
          if (!parsed) throw new Error('Invalid schedule id');
          const startGen = this.scopeGeneration;
          await this.controller.ensureLink(parsed.executorId);
          try {
            await this.controller.invoke(parsed.executorId, 'maker:schedule:run-now', [
              parsed.sessionId,
            ]);
            if (this.scopeGeneration !== startGen) return {};
            this.emit({
              type: 'schedules-changed',
              data: { reason: 'run-now', executorId: parsed.executorId, scheduleId: parsed.sessionId },
            });
            return {};
          } catch (err) {
            if (isTimeoutInvokeError(err)) {
              // `maker:schedule:run-now` waits for run completion; a transport timeout means the run
              // may still be executing on the host. Reconcile instead of prompting a duplicate retry.
              const inflight = await this.controller
                .invoke(parsed.executorId, 'maker:schedule:get-inflight-count', [parsed.sessionId])
                .then((n) => (typeof n === 'number' && Number.isFinite(n) ? n : 0))
                .catch(() => 1);
              if (this.scopeGeneration !== startGen) return { uncertainTimeout: true };
              const cached = this.schedulesCacheByDevice.get(parsed.executorId);
              if (cached && inflight > 0) {
                this.schedulesCacheByDevice.set(
                  parsed.executorId,
                  cached.map((s) =>
                    s.scheduleId === parsed.sessionId ? { ...s, running: true } : s,
                  ),
                );
              }
              this.emit({
                type: 'schedules-changed',
                data: {
                  reason: 'run-now-timeout',
                  executorId: parsed.executorId,
                  scheduleId: parsed.sessionId,
                },
              });
              return { uncertainTimeout: true };
            }
            throw err;
          }
        },
        // Exceed the leader's 30s `maker:schedule:run-now` invoke plus `get-inflight-count`
        // reconciliation so a follower tab receives the leader's reconciled result directly.
        { timeoutMs: 75_000 },
      );
    } catch (err) {
      const code = err && typeof err === 'object' ? (err as { code?: unknown }).code : undefined;
      if (code === 'RPC_TIMEOUT' || code === 'LEADER_CHANGED') {
        return { uncertainTimeout: true };
      }
      throw err;
    }
  }

  async deleteSchedule(
    scheduleKey: string,
    target?: {
      source?: string | null;
      workingDir?: string | null;
      projectConfigId?: string | null;
    },
  ): Promise<void> {
    return this.runOrProxy('deleteSchedule', [scheduleKey, target], async () => {
      const parsed = parseThreadKey(scheduleKey);
      if (!parsed) throw new Error('Invalid schedule id');
      const startGen = this.scopeGeneration;
      await this.controller.ensureLink(parsed.executorId);
      const cachedBefore = this.schedulesCacheByDevice.get(parsed.executorId);
      const existing = cachedBefore?.find((s) => s.scheduleId === parsed.sessionId);
      const source = target?.source ?? existing?.source ?? null;
      const workingDir = target?.workingDir ?? existing?.workingDir ?? null;
      const projectConfigId = target?.projectConfigId ?? existing?.projectConfigId ?? null;
      if (source === 'project' && workingDir && projectConfigId) {
        await this.controller.invoke(
          parsed.executorId,
          'maker:project-automation:remove-schedule',
          [{ workingDir, id: projectConfigId }],
        );
      } else {
        await this.controller.invoke(parsed.executorId, 'maker:schedule:delete', [parsed.sessionId]);
      }
      if (this.scopeGeneration !== startGen) return;
      const cached = this.schedulesCacheByDevice.get(parsed.executorId);
      if (cached) {
        this.schedulesCacheByDevice.set(
          parsed.executorId,
          cached.filter((s) => s.scheduleId !== parsed.sessionId),
        );
      }
      this.emit({
        type: 'schedules-changed',
        data: { reason: 'delete', executorId: parsed.executorId, scheduleId: parsed.sessionId },
      });
    });
  }

  async markScheduleRunsRead(scheduleKey: string): Promise<void> {
    return this.runOrProxy('markScheduleRunsRead', [scheduleKey], async () => {
      const parsed = parseThreadKey(scheduleKey);
      if (!parsed) throw new Error('Invalid schedule id');
      const startGen = this.scopeGeneration;
      await this.controller.ensureLink(parsed.executorId);
      await this.controller.invoke(parsed.executorId, 'maker:schedule:mark-schedule-runs-read', [
        parsed.sessionId,
      ]);
      if (this.scopeGeneration !== startGen) return;
      const cached = this.schedulesCacheByDevice.get(parsed.executorId);
      if (cached) {
        this.schedulesCacheByDevice.set(
          parsed.executorId,
          cached.map((s) =>
            s.scheduleId === parsed.sessionId ? { ...s, unreadCount: 0, unreadFailedCount: 0 } : s,
          ),
        );
      }
      this.emit({
        type: 'schedules-changed',
        data: { reason: 'mark-read', executorId: parsed.executorId, scheduleId: parsed.sessionId },
      });
    });
  }

  /**
   * Read receipt: the user saw this thread here, so the executing device clears its own unread
   * state (app badge, sidebar dot) and relays `attention: false` back to every controller.
   * `stillViewing` is re-checked right before the write leaves, so a receipt delayed by link
   * setup or queuing is dropped once the user has moved on. It cannot cross tabs, so a follower
   * checks it before handing the receipt to the leader.
   */
  async clearThreadAttention(threadKey: string, stillViewing?: () => boolean): Promise<boolean> {
    const assertStillViewing = () => {
      if (stillViewing && !stillViewing()) throw new Error('Read receipt superseded');
    };
    assertStillViewing();
    return this.runOrProxy('clearThreadAttention', [threadKey], async () => {
      const parsed = parseThreadKey(threadKey);
      if (!parsed) return true;
      await this.controller.ensureLink(parsed.executorId);
      try {
        await this.controller.invoke(
          parsed.executorId,
          'notification:clear-session-attention',
          [parsed.sessionId, 'explicit'],
          { beforeDispatch: assertStillViewing },
        );
        return true;
      } catch (err) {
        // Older executors lack this channel; nothing to clear there.
        if (!isUnsupportedScheduleChannelError(err) && !deviceLacksChannel(err)) throw err;
        return false;
      }
    });
  }

  async listRunners(): Promise<{
    runners: RunnerDevice[];
    directoryConfirmed?: boolean;
    directoryComplete?: boolean;
    interruptedBySuspend?: boolean;
  }> {
    return this.runOrProxy(
      'listRunners',
      [],
      async () => {
        const startGen = this.scopeGeneration;
        const startRenameEpoch = this.renameEpoch;
        const rawRunners = await this.controller.listDevices();
        const listMeta = getDeviceListSnapshotMeta(rawRunners);
        const directoryConfirmed = listMeta?.directoryConfirmed ?? true;
        const directoryComplete = listMeta?.allDirectoriesConfirmed ?? directoryConfirmed;
        const interruptedBySuspend = listMeta?.interruptedBySuspend === true;
        if (this.scopeGeneration !== startGen) {
          throw Object.assign(new Error('Session changed'), { code: 'SESSION_CHANGED' });
        }
        const effectiveRunners =
          interruptedBySuspend && rawRunners.length === 0
            ? this.cachedRunners.map((r) => ({ ...r }))
            : rawRunners;
        const overrides = this.collectRenameOverrides(startRenameEpoch);
        const runners =
          overrides.size === 0
            ? effectiveRunners
            : effectiveRunners.map((r) => {
                const nextName = overrides.get(r.deviceId);
                return nextName ? { ...r, name: nextName } : r;
              });
        return {
          runners,
          directoryConfirmed: interruptedBySuspend ? false : directoryConfirmed,
          directoryComplete: interruptedBySuspend ? false : directoryComplete,
          ...(interruptedBySuspend ? { interruptedBySuspend: true } : {}),
        };
      },
      { retryOnFailover: true, timeoutMs: LIST_RUNNERS_RPC_TIMEOUT_MS },
    );
  }

  async rejoinDevice(
    expectedScope?: {
      region: AuthRegion;
      userId: string;
    },
    opts?: { signal?: AbortSignal },
  ): Promise<{ agentNet: 'rejoined' | 'unavailable' }> {
    const authState = this.getStateSnapshot().auth;
    const initiatingScope =
      expectedScope ??
      (authState.authenticated && authState.user?.id
        ? { region: authState.region, userId: authState.user.id }
        : undefined);
    if (!initiatingScope) {
      throw Object.assign(new Error(translateRuntime('runtime.errNotSignedIn')), {
        code: 'UNAUTHORIZED',
        status: 401,
      });
    }
    if (this.getTabLeadership() !== 'leader') {
      if (this.tabHub.hasChannel()) {
        return this.runOrProxy(
          'rejoinDevice',
          [initiatingScope],
          () => this.rejoinDevice(initiatingScope, opts),
          { timeoutMs: REJOIN_DEVICE_RPC_TIMEOUT_MS },
        );
      }
      throw Object.assign(new Error('Switch to the active tab to rejoin this device'), {
        code: 'STANDBY_TAB',
      });
    }
    const liveAuth = this.auth.getState();
    if (
      !liveAuth.authenticated ||
      liveAuth.region !== initiatingScope.region ||
      liveAuth.user?.id !== initiatingScope.userId
    ) {
      throw Object.assign(new Error('Session changed'), { code: 'SESSION_CHANGED' });
    }
    return this.runTrackedLeaderOp(() =>
      this.controller.rejoinDevice(initiatingScope, opts),
    );
  }

  async renameRunner(deviceId: string, name: string): Promise<{ deviceId: string; name: string }> {
    if (this.getTabLeadership() !== 'leader') {
      if (this.tabHub.hasChannel()) {
        return this.runOrProxy(
          'renameRunner',
          [deviceId, name],
          () => this.renameRunner(deviceId, name),
          { timeoutMs: RENAME_RUNNER_RPC_TIMEOUT_MS },
        );
      }
      throw Object.assign(new Error('Switch to the active tab to rename devices'), { code: 'STANDBY_TAB' });
    }
    const id = deviceId.trim();
    if (id && this.inFlightRenames.has(id)) {
      throw Object.assign(new Error('Rename already in progress for this device'), {
        code: 'RENAME_IN_PROGRESS',
      });
    }
    const startGen = this.scopeGeneration;
    const startScope = this.activeScope ?? this.getCurrentScope();
    const assertScopeCurrent = () => {
      if (this.scopeGeneration !== startGen || (startScope && this.activeScope !== startScope)) {
        throw Object.assign(new Error('Session changed'), { code: 'SESSION_CHANGED' });
      }
    };
    const applyLocalRename = (targetId: string, nextName: string) => {
      if (this.scopeGeneration !== startGen || (startScope && this.activeScope !== startScope)) return;
      this.recentRenames.set(targetId, { name: nextName, epoch: ++this.renameEpoch });
      this.cachedRunners = this.cachedRunners.map((r) =>
        r.deviceId === targetId ? { ...r, name: nextName } : r,
      );
      this.aggregator.renameRunner(targetId, nextName);
      if (startScope && this.activeScope === startScope) {
        for (const status of ['active', 'archived'] as const) {
          const snap = this.buildCachedThreadsSnapshot(status);
          if (!snap) continue;
          const fpKey = `${startScope}::${status}`;
          const nextFp = computeThreadsSnapshotFingerprint(snap);
          if (this.lastPersistedSnapshotFp.get(fpKey) !== nextFp) {
            void this.localCache.putThreadsSnapshot(startScope, status, snap).then((ok) => {
              if (ok && this.scopeGeneration === startGen && this.activeScope === startScope) {
                this.lastPersistedSnapshotFp.set(fpKey, nextFp);
              }
            });
          }
        }
        const exported = this.aggregator.exportRunnerMeta(targetId);
        if (exported.buddies !== undefined) {
          const metaFpKey = `${startScope}::${targetId}::agg`;
          const metaFp = JSON.stringify({
            projectAliases: exported.projectAliases ?? null,
            recentWorkdirs: exported.recentWorkdirs ?? null,
            buddies: exported.buddies ?? null,
          });
          if (this.lastPersistedRunnerMetaFp.get(metaFpKey) !== metaFp) {
            void this.localCache.putRunnerMeta(startScope, targetId, exported).then((ok) => {
              if (ok && this.scopeGeneration === startGen && this.activeScope === startScope) {
                this.lastPersistedRunnerMetaFp.set(metaFpKey, metaFp);
              }
            });
          }
        }
      }
    };

    if (id) this.inFlightRenames.add(id);
    try {
      const renamed = await this.runTrackedLeaderOp(() =>
        this.controller.renameDevice(deviceId, name, assertScopeCurrent),
      );
      assertScopeCurrent();
      applyLocalRename(renamed.deviceId, renamed.name);
      this.emit({ type: 'runner-renamed', data: { deviceId: renamed.deviceId, name: renamed.name } });
      return renamed;
    } catch (error) {
      if (
        error &&
        typeof error === 'object' &&
        (error as { code?: unknown }).code === 'RENAME_PARTIAL' &&
        typeof (error as { appliedName?: unknown }).appliedName === 'string' &&
        id
      ) {
        const appliedName = (error as { appliedName: string }).appliedName;
        applyLocalRename(id, appliedName);
        this.emit({ type: 'runner-renamed', data: { deviceId: id, name: appliedName } });
      }
      throw error;
    } finally {
      if (id) this.inFlightRenames.delete(id);
    }
  }

  async deleteRunner(
    deviceId: string,
    expectedScope?: { region: AuthRegion; userId: string },
  ): Promise<{ deviceId: string; deleted: boolean }> {
    // Bind the request to the account whose device card the user confirmed, even when a standby
    // tab forwards it and the leader switches account before running it.
    const authState = this.getStateSnapshot().auth;
    const initiatingScope =
      expectedScope ??
      (authState.authenticated && authState.user?.id
        ? { region: authState.region, userId: authState.user.id }
        : undefined);
    if (!initiatingScope) {
      throw Object.assign(new Error(translateRuntime('runtime.errNotSignedIn')), {
        code: 'UNAUTHORIZED',
        status: 401,
      });
    }
    if (this.getTabLeadership() !== 'leader') {
      if (this.tabHub.hasChannel()) {
        return this.runOrProxy(
          'deleteRunner',
          [deviceId, initiatingScope],
          () => this.deleteRunner(deviceId, initiatingScope),
          { timeoutMs: DELETE_RUNNER_RPC_TIMEOUT_MS },
        );
      }
      throw Object.assign(new Error('Switch to the active tab to delete devices'), { code: 'STANDBY_TAB' });
    }
    const startGen = this.scopeGeneration;
    const startScope = this.activeScope ?? this.getCurrentScope();
    const assertScopeCurrent = () => {
      const liveAuth = this.auth.getState();
      if (
        this.scopeGeneration !== startGen ||
        (startScope && this.activeScope !== startScope) ||
        !liveAuth.authenticated ||
        liveAuth.region !== initiatingScope.region ||
        liveAuth.user?.id !== initiatingScope.userId
      ) {
        throw Object.assign(new Error('Session changed'), { code: 'SESSION_CHANGED' });
      }
    };
    assertScopeCurrent();
    const result = await this.runTrackedLeaderOp(() =>
      this.controller.deleteDevice(deviceId, assertScopeCurrent),
    );
    assertScopeCurrent();
    if (!result.deleted) return result;
    const id = result.deviceId;
    this.recentDeletes.set(id, ++this.deleteEpoch);
    this.cachedRunners = this.cachedRunners.filter((r) => r.deviceId !== id);
    this.recentRenames.delete(id);
    this.runnerMetaMemCache.delete(id);
    this.mirroredDeviceConfigs.delete(id);
    this.deviceConfigs.forgetDevice(id);
    this.schedulesCacheByDevice.delete(id);
    this.purgeRunnerThreadCaches(id, startScope);
    this.aggregator.removeRunner(id);
    if (startScope) {
      for (const suffix of ['projectAliases', 'projectOrder', 'agg', 'modal']) {
        this.lastPersistedRunnerMetaFp.delete(`${startScope}::${id}::${suffix}`);
      }
      void this.localCache.deleteRunnerMeta(startScope, id);
      for (const status of ['active', 'archived'] as const) {
        const snap = this.buildCachedThreadsSnapshot(status);
        if (!snap) continue;
        const fpKey = `${startScope}::${status}`;
        const nextFp = computeThreadsSnapshotFingerprint(snap);
        if (this.lastPersistedSnapshotFp.get(fpKey) === nextFp) continue;
        void this.localCache.putThreadsSnapshot(startScope, status, snap).then((ok) => {
          if (ok && this.scopeGeneration === startGen && this.activeScope === startScope) {
            this.lastPersistedSnapshotFp.set(fpKey, nextFp);
          }
        });
      }
    }
    this.emit({ type: 'runner-removed', data: { deviceId: id } });
    return result;
  }

  private persistRunnerMetaCache(
    startGen: number,
    startScope: string | null,
    deviceId: string,
    result: RunnerMetaResponse,
    preserve: {
      workdirs: boolean;
      projectAliases: boolean;
      agents: boolean;
      providers: boolean;
      favorites: boolean;
      pluginEngines: boolean;
      remoteCatalogs: boolean;
    },
  ): void {
    if (this.scopeGeneration !== startGen) return;
    this.runnerMetaLiveVersion.set(
      deviceId,
      (this.runnerMetaLiveVersion.get(deviceId) ?? 0) + 1,
    );
    this.runnerMetaMemCache.set(deviceId, result);
    if (!startScope || this.activeScope !== startScope) return;
    if (this.activeScopeModelNameGens?.scope === startScope) {
      recordRunnerMetaModelNames(startScope, result, {
        deviceId,
        expectedGenerations: this.activeScopeModelNameGens.gens,
        replaceRemoteCatalogs: !preserve.remoteCatalogs,
      });
    }
    const { projectAliases: persistedAliases, ...metaWithoutAliases } = result;
    const writeAliases = !preserve.projectAliases && persistedAliases !== undefined;
    const aliasFpKey = `${startScope}::${deviceId}::projectAliases`;
    const nextAliasFp = writeAliases ? JSON.stringify(persistedAliases) : null;
    const orderFpKey = `${startScope}::${deviceId}::projectOrder`;
    const confirmedOrder = this.deviceConfigs.peekConfirmedProjectOrder(deviceId);
    const nextOrderFp = confirmedOrder ? JSON.stringify(confirmedOrder) : null;
    const writeOrder = nextOrderFp !== null && this.lastPersistedRunnerMetaFp.get(orderFpKey) !== nextOrderFp;
    const allOtherMetaUnconfirmed =
      preserve.workdirs &&
      preserve.agents &&
      preserve.providers &&
      preserve.favorites &&
      preserve.pluginEngines &&
      preserve.remoteCatalogs;
    if (allOtherMetaUnconfirmed && writeAliases && nextAliasFp !== null) {
      const aliasChanged = this.lastPersistedRunnerMetaFp.get(aliasFpKey) !== nextAliasFp;
      if (aliasChanged || writeOrder) {
        if (writeOrder && nextOrderFp !== null) this.lastPersistedRunnerMetaFp.set(orderFpKey, nextOrderFp);
        void this.localCache
          .putRunnerMeta(startScope, deviceId, {
            projectAliases: persistedAliases,
            ...(writeOrder && confirmedOrder ? { projectOrder: confirmedOrder } : {}),
          })
          .then((ok) => {
            if (ok && this.scopeGeneration === startGen && this.activeScope === startScope) {
              this.lastPersistedRunnerMetaFp.set(aliasFpKey, nextAliasFp);
            } else if (!ok && this.lastPersistedRunnerMetaFp.get(orderFpKey) === nextOrderFp) {
              this.lastPersistedRunnerMetaFp.delete(orderFpKey);
            }
          });
      }
      return;
    }
    const metaFpKey = `${startScope}::${deviceId}::modal`;
    const metaFp = JSON.stringify({
      result: metaWithoutAliases,
      preserveMetaWorkdirs: preserve.workdirs,
      preserveMetaAgents: preserve.agents,
      preserveMetaProviders: preserve.providers,
      preserveMetaFavorites: preserve.favorites,
      preserveMetaPluginEngines: preserve.pluginEngines,
      preserveMetaRemoteCatalogs: preserve.remoteCatalogs,
    });
    const modalMetaChanged = this.lastPersistedRunnerMetaFp.get(metaFpKey) !== metaFp;
    const aliasChanged =
      nextAliasFp !== null && this.lastPersistedRunnerMetaFp.get(aliasFpKey) !== nextAliasFp;
    if (modalMetaChanged || aliasChanged || writeOrder) {
      if (writeOrder && nextOrderFp !== null) this.lastPersistedRunnerMetaFp.set(orderFpKey, nextOrderFp);
      void this.localCache
        .putRunnerMeta(startScope, deviceId, {
          meta: metaWithoutAliases,
          preserveMetaWorkdirs: preserve.workdirs,
          preserveMetaAgents: preserve.agents,
          preserveMetaProviders: preserve.providers,
          preserveMetaFavorites: preserve.favorites,
          preserveMetaPluginEngines: preserve.pluginEngines,
          preserveMetaRemoteCatalogs: preserve.remoteCatalogs,
          ...(writeAliases ? { projectAliases: persistedAliases } : {}),
          ...(writeOrder && confirmedOrder ? { projectOrder: confirmedOrder } : {}),
        })
        .then((ok) => {
          if (ok && this.scopeGeneration === startGen && this.activeScope === startScope) {
            this.lastPersistedRunnerMetaFp.set(metaFpKey, metaFp);
            if (nextAliasFp !== null) {
              this.lastPersistedRunnerMetaFp.set(aliasFpKey, nextAliasFp);
            }
          } else if (!ok && writeOrder && this.lastPersistedRunnerMetaFp.get(orderFpKey) === nextOrderFp) {
            this.lastPersistedRunnerMetaFp.delete(orderFpKey);
          }
        });
    }
  }

  async getRunnerMeta(
    deviceId: string,
    opts?: { onlyStale?: boolean },
  ): Promise<RunnerMetaResponse> {
    return this.runOrProxy(
      'getRunnerMeta',
      [deviceId, opts],
      () => {
        if (deviceId) {
          void this.controller.subscribe?.(deviceId, ['sessions'])?.catch(() => undefined);
        }
        return this.deviceConfigs.loadPrimaryMeta(deviceId, opts);
      },
      { retryOnFailover: true },
    );
  }

  async getRunnerRemoteCatalogs(deviceId: string): Promise<RunnerRemoteCatalogsResult> {
    return this.runOrProxy(
      'getRunnerRemoteCatalogs',
      [deviceId],
      () => this.deviceConfigs.refreshRemoteCatalogs(deviceId),
      { retryOnFailover: true },
    );
  }

  async listSlashCommands(params: ListSlashCommandsParams): Promise<ListSlashCommandsResult> {
    return this.runOrProxy(
      'listSlashCommands',
      [params],
      () => this.listSlashCommandsLocal(params),
      { retryOnFailover: true },
    );
  }

  private async listSlashCommandsLocal(
    params: ListSlashCommandsParams,
  ): Promise<ListSlashCommandsResult> {
    const executorId = params.executorId.trim();
    if (!executorId) return { commands: [] };
    const pluginEngineActive = Boolean(params.pluginEngineActive);
    const normalizedAgentKind = normalizeAgentKindToHarness(params.agentKind) ?? 'claude-code';
    const workingDir = params.workingDir?.trim() || undefined;
    const sessionId = params.sessionId?.trim() || undefined;
    const isRemoteSession = Boolean(params.remoteHostId?.trim());
    const agentDeviceId = params.agentDeviceId?.trim() || undefined;
    const pluginEngineSkillsListed =
      pluginEngineActive && (!agentDeviceId || agentDeviceId === executorId);
    const skipAgentCommands = pluginEngineActive;
    const skipAgentSkills = isRemoteSession || (pluginEngineActive && !pluginEngineSkillsListed);
    const skillAgentKind = pluginEngineActive ? 'acp' : normalizedAgentKind;

    type BuiltinRes = {
      success?: boolean;
      commands?: unknown[];
      runtimeStatus?: unknown;
    };
    type SkillRes = {
      success?: boolean;
      skills?: unknown[];
    };

    const builtinP: Promise<BuiltinRes> = skipAgentCommands
      ? Promise.resolve({ success: true, commands: [] })
      : this.controller
          .invoke<BuiltinRes>(executorId, 'maker:list-agent-commands', [
            normalizedAgentKind,
            {
              ...(sessionId ? { sessionId } : {}),
              allowManagedPiPackagePreview: !isRemoteSession,
            },
          ])
          .catch(() => ({ success: false }));

    const skillParams: Record<string, unknown> = {
      ...(workingDir ? { workingDir } : {}),
      ...(params.forceReload === true ? { forceReload: true } : {}),
      ...(sessionId ? { sessionId } : {}),
    };

    const skillP: Promise<SkillRes> = skipAgentSkills
      ? Promise.resolve({ success: true, skills: [] })
      : this.controller
          .invoke<SkillRes>(executorId, 'maker:list-agent-skills', [skillAgentKind, skillParams])
          .catch(() => ({ success: false }));

    const [builtinRes, skillRes] = await Promise.all([builtinP, skillP]);
    const builtinOk = skipAgentCommands || Boolean(builtinRes?.success);
    const skillOk = skipAgentSkills || Boolean(skillRes?.success);
    const agentBuiltin =
      builtinRes?.success && Array.isArray(builtinRes.commands)
        ? normalizeAgentBuiltinCommands(builtinRes.commands)
        : [];
    const agentSkill =
      skillRes?.success && Array.isArray(skillRes.skills)
        ? normalizeAgentSkillCommands(skillRes.skills)
        : [];
    const piRuntimeStatus =
      !skipAgentCommands && builtinOk && normalizedAgentKind === 'pi'
        ? normalizePiRuntimeStatus(builtinRes?.runtimeStatus)
        : undefined;

    return {
      commands: mergeSlashCommands([], agentBuiltin, agentSkill),
      ...(piRuntimeStatus ? { piRuntimeStatus } : {}),
      agentBuiltin,
      agentSkill,
      builtinOk,
      skillOk,
    };
  }

  async resolveInteraction(executorId: string, requestId: string, decision: unknown): Promise<void> {
    return this.runOrProxy('resolveInteraction', [executorId, requestId, decision], async () => {
      const sessionId = this.liveThreads.findSessionIdForInteraction(executorId, requestId);
      await this.controller.invoke(executorId, 'maker:resolve-interaction', [requestId, decision]);
      const decisionKind =
        decision && typeof decision === 'object' && !Array.isArray(decision)
          ? (decision as { kind?: unknown }).kind
          : undefined;
      // Plugin setup cancellation is revision-gated on the host; wait for the host's
      // real dismissal push instead of synthesizing a local dismissal.
      if (sessionId && decisionKind !== 'plugin_setup') {
        const dismissedPayload = { requestId, sessionId };
        const liveSnap = this.liveThreads.applyRemotePush(
          executorId,
          'maker:interaction-dismissed',
          dismissedPayload,
        );
        if (liveSnap) {
          this.emitLocal({ type: 'thread-live-state', data: liveSnap });
        }
        this.emit({
          type: 'remote-push',
          data: {
            deviceId: executorId,
            channel: 'maker:interaction-dismissed',
            payload: dismissedPayload,
          },
        });
      }
    });
  }

  async getThreadModelSwitchIntent(threadId: string): Promise<ThreadModelSwitchIntent | null> {
    return this.runOrProxy(
      'getThreadModelSwitchIntent',
      [threadId],
      async () => {
        const parsed = parseThreadKey(threadId);
        if (!parsed) throw new Error('Invalid thread id');
        try {
          const raw = await this.controller.invoke<unknown>(
            parsed.executorId,
            'maker:get-session-agent-switch-intent',
            [parsed.sessionId],
          );
          return normalizeThreadModelSwitchIntent(raw);
        } catch (error) {
          const msg = error instanceof Error ? error.message : String(error ?? '');
          if (/CHANNEL_NOT_ALLOWED|No handler|not supported|unsupported|not allowed|unknown channel/i.test(msg)) {
            return null;
          }
          throw error;
        }
      },
      { retryOnFailover: true },
    );
  }

  private recordSessionModelFields(
    threadId: string,
    patch: Record<string, unknown>,
    opts?: { fromHost?: boolean },
  ): void {
    const modelFields = ['agentKind', 'model', 'providerId', 'agentDeviceId', 'effort', 'fastMode', 'permissionMode'] as const;
    const presentFields = modelFields.filter((field) => field in patch && patch[field] !== undefined);
    if (presentFields.length === 0) return;
    const nextSeq = (this.sessionModelMutationSeq.get(threadId) ?? 0) + 1;
    this.sessionModelMutationSeq.set(threadId, nextSeq);
    if (opts?.fromHost) {
      this.sessionModelPatchVersion.set(
        threadId,
        (this.sessionModelPatchVersion.get(threadId) ?? 0) + 1,
      );
    }
    let fieldMap = this.sessionModelFieldVersions.get(threadId);
    if (!fieldMap) {
      fieldMap = new Map();
      this.sessionModelFieldVersions.set(threadId, fieldMap);
    }
    for (const field of presentFields) {
      fieldMap.set(field, { version: nextSeq, value: patch[field] });
    }
  }

  private syncSessionModelFieldsFromRead(
    threadId: string,
    snapshot: Record<string, unknown> | null,
    startModelMutationSeq: number,
  ): void {
    if (!snapshot || typeof snapshot !== 'object') return;
    const fieldMap = this.sessionModelFieldVersions.get(threadId);
    if (!fieldMap || fieldMap.size === 0) return;
    const modelFields = ['agentKind', 'model', 'providerId', 'agentDeviceId', 'effort', 'fastMode', 'permissionMode'] as const;
    for (const field of modelFields) {
      const existing = fieldMap.get(field);
      if (existing && existing.version > startModelMutationSeq) {
        continue;
      }
      if (field in snapshot && snapshot[field] !== undefined) {
        fieldMap.set(field, { version: startModelMutationSeq, value: snapshot[field] });
      } else if (existing) {
        fieldMap.delete(field);
      }
    }
  }

  private mergeNewerModelFieldsIntoThread(
    thread: UnifiedThread,
    startModelMutationSeq: number,
  ): UnifiedThread {
    if ((this.sessionModelMutationSeq.get(thread.id) ?? 0) === startModelMutationSeq) {
      return thread;
    }
    const fieldMap = this.sessionModelFieldVersions.get(thread.id);
    if (!fieldMap || fieldMap.size === 0) return thread;
    let merged: UnifiedThread | null = null;
    const ensureClone = () => {
      if (!merged) merged = { ...thread };
      return merged;
    };
    const asNullableString = (value: unknown): string | null =>
      typeof value === 'string' && value.trim() ? value.trim() : null;

    for (const [field, entry] of fieldMap.entries()) {
      if (entry.version <= startModelMutationSeq) continue;
      if (field === 'agentKind') {
        ensureClone().agentKind = asNullableString(entry.value);
      } else if (field === 'model') {
        ensureClone().model = asNullableString(entry.value);
      } else if (field === 'providerId') {
        ensureClone().providerId = asNullableString(entry.value);
      } else if (field === 'agentDeviceId') {
        ensureClone().agentDeviceId = asNullableString(entry.value);
      } else if (field === 'effort') {
        ensureClone().effort = asNullableString(entry.value);
      } else if (field === 'fastMode') {
        ensureClone().fastMode = normalizeModelSpeed(entry.value);
      } else if (field === 'permissionMode') {
        ensureClone().permissionMode = asNullableString(entry.value);
      }
    }
    return merged ?? thread;
  }

  private mergeNewerModelFieldsIntoSession(
    threadId: string,
    session: Record<string, unknown> | null,
    startModelMutationSeq: number,
  ): Record<string, unknown> | null {
    if (!session || typeof session !== 'object') return session;
    if ((this.sessionModelMutationSeq.get(threadId) ?? 0) === startModelMutationSeq) {
      return session;
    }
    const fieldMap = this.sessionModelFieldVersions.get(threadId);
    if (!fieldMap || fieldMap.size === 0) return session;
    let merged: Record<string, unknown> | null = null;
    for (const [field, entry] of fieldMap.entries()) {
      if (entry.version > startModelMutationSeq) {
        if (!merged) merged = { ...session };
        merged[field] = entry.value;
      }
    }
    return merged ?? session;
  }

  private applyCommittedThreadModelLocally(
    threadId: string,
    patch: {
      agentKind?: string;
      model?: string;
      providerId?: string | null;
      agentDeviceId?: string | null;
      effort?: string | null;
      fastMode?: boolean | 'ultrafast';
      permissionMode?: string | null;
    },
  ): void {
    const parsed = parseThreadKey(threadId);
    if (!parsed) return;
    this.recordSessionModelFields(threadId, patch);
    const cachedThread = this.aggregator.getCachedThread(threadId);
    if (cachedThread) {
      if (patch.agentKind !== undefined) cachedThread.agentKind = patch.agentKind;
      if (patch.model !== undefined) cachedThread.model = patch.model;
      if (patch.providerId !== undefined) cachedThread.providerId = patch.providerId;
      if (patch.agentDeviceId !== undefined) cachedThread.agentDeviceId = patch.agentDeviceId;
      if (patch.effort !== undefined) cachedThread.effort = patch.effort;
      if (patch.fastMode !== undefined) cachedThread.fastMode = patch.fastMode;
      if (patch.permissionMode !== undefined) cachedThread.permissionMode = patch.permissionMode;
    }
    const existing = this.threadMessagesMemCache.get(threadId);
    if (existing?.session && typeof existing.session === 'object') {
      const nextSession: Record<string, unknown> = { ...existing.session };
      if (patch.agentKind !== undefined) nextSession.agentKind = patch.agentKind;
      if (patch.model !== undefined) nextSession.model = patch.model;
      if (patch.providerId !== undefined) nextSession.providerId = patch.providerId;
      if (patch.agentDeviceId !== undefined) nextSession.agentDeviceId = patch.agentDeviceId;
      if (patch.effort !== undefined) nextSession.effort = patch.effort;
      if (patch.fastMode !== undefined) nextSession.fastMode = patch.fastMode;
      if (patch.permissionMode !== undefined) nextSession.permissionMode = patch.permissionMode;
      const updated = { ...existing, session: nextSession };
      this.setMemThreadMessages(threadId, updated);
      const scope = this.activeScope;
      if (scope) {
        this.persistThreadMessagesIfChanged(scope, this.scopeGeneration, threadId, updated);
      }
    }
  }

  async setThreadPermissionMode(
    threadId: string,
    mode: string,
  ): Promise<{ hostPatchedDuringSwitch: boolean }> {
    return this.runOrProxy('setThreadPermissionMode', [threadId, mode], async () => {
      const parsed = parseThreadKey(threadId);
      if (!parsed) throw new Error('Invalid thread id');
      const normalized = mode.trim();
      if (!normalized) throw new Error('Invalid permission mode');
      const permVerBefore =
        this.sessionModelFieldVersions.get(threadId)?.get('permissionMode')?.version ?? 0;
      await this.controller.invoke(parsed.executorId, 'maker:set-permission-mode', [
        parsed.sessionId,
        normalized,
      ]);
      const patched =
        (this.sessionModelFieldVersions.get(threadId)?.get('permissionMode')?.version ?? 0) !==
        permVerBefore;
      if (!patched) {
        this.applyCommittedThreadModelLocally(threadId, { permissionMode: normalized });
      }
      this.emit({ type: 'threads-changed', data: { reason: 'set-permission-mode', threadId } });
      return { hostPatchedDuringSwitch: patched };
    });
  }

  async switchThreadModel(
    threadId: string,
    payload: SwitchThreadModelPayload,
    opts?: {
      current?: ThreadModelRoute;
      pendingIntent?: ThreadModelSwitchIntent | null;
    },
  ): Promise<SwitchThreadModelResult> {
    return this.runOrProxy('switchThreadModel', [threadId, payload, opts], async () => {
      const result = await this.switchThreadModelLocal(threadId, payload, opts);
      if (result.kind !== 'noop') {
        this.emit({ type: 'threads-changed', data: { reason: 'switch-model', threadId } });
      }
      return result;
    });
  }

  private async switchThreadModelLocal(
    threadId: string,
    payload: SwitchThreadModelPayload,
    opts?: {
      current?: ThreadModelRoute;
      pendingIntent?: ThreadModelSwitchIntent | null;
    },
  ): Promise<SwitchThreadModelResult> {
    const parsed = parseThreadKey(threadId);
    if (!parsed) throw new Error('Invalid thread id');
    const cachedThread = this.aggregator.getCachedThread(threadId);
    const cachedSession = this.threadMessagesMemCache.get(threadId)?.session ?? null;
    const liveFields = this.sessionModelFieldVersions.get(threadId);
    const readLiveString = (field: 'agentKind' | 'model' | 'providerId' | 'agentDeviceId' | 'effort') => {
      if (!liveFields?.has(field)) return { present: false as const, value: null };
      const raw = liveFields.get(field)?.value;
      return {
        present: true as const,
        value: typeof raw === 'string' && raw.trim() ? raw.trim() : null,
      };
    };
    const liveAgentKind = readLiveString('agentKind');
    const liveModel = readLiveString('model');
    const liveProviderId = readLiveString('providerId');
    const liveAgentDeviceId = readLiveString('agentDeviceId');
    const liveEffort = readLiveString('effort');
    const hasLiveFastMode = Boolean(liveFields?.has('fastMode'));
    const committed: ThreadModelRoute = {
      agentKind:
        (liveAgentKind.present ? liveAgentKind.value : undefined) ??
        opts?.current?.agentKind ??
        (typeof cachedSession?.agentKind === 'string' ? cachedSession.agentKind : null) ??
        cachedThread?.agentKind ??
        null,
      model:
        (liveModel.present ? liveModel.value : undefined) ??
        opts?.current?.model ??
        (typeof cachedSession?.model === 'string' ? cachedSession.model : null) ??
        cachedThread?.model ??
        null,
      providerId: liveProviderId.present
        ? liveProviderId.value
        : opts?.current?.providerId !== undefined
          ? opts.current.providerId
          : typeof cachedSession?.providerId === 'string'
            ? cachedSession.providerId
            : (cachedThread?.providerId ?? null),
      agentDeviceId: liveAgentDeviceId.present
        ? liveAgentDeviceId.value
        : opts?.current?.agentDeviceId !== undefined
          ? opts.current.agentDeviceId
          : typeof cachedSession?.agentDeviceId === 'string'
            ? cachedSession.agentDeviceId
            : (cachedThread?.agentDeviceId ?? null),
      effort: liveEffort.present
        ? liveEffort.value
        : opts?.current?.effort !== undefined
          ? opts.current.effort
          : typeof cachedSession?.effort === 'string'
            ? cachedSession.effort
            : (cachedThread?.effort ?? null),
      fastMode: hasLiveFastMode
        ? normalizeModelSpeed(liveFields!.get('fastMode')!.value)
        : opts?.current?.fastMode !== undefined
          ? opts.current.fastMode
          : cachedSession && 'fastMode' in cachedSession
            ? normalizeModelSpeed(cachedSession.fastMode)
            : (cachedThread?.fastMode ?? false),
    };

    const plan = planThreadModelSwitch({
      committed,
      pendingIntent: opts?.pendingIntent ?? null,
      target: payload,
      localDeviceId: parsed.executorId,
    });

    if (plan.kind === 'noop') {
      return {
        deferred: false,
        kind: 'noop',
        intent: opts?.pendingIntent ?? null,
      };
    }

    const patchVerBefore = this.sessionModelPatchVersion.get(threadId) ?? 0;
    const hostPatched = () =>
      (this.sessionModelPatchVersion.get(threadId) ?? 0) !== patchVerBefore;

    if (plan.kind === 'set-effort') {
      await this.controller.invoke(parsed.executorId, 'maker:set-effort', [
        parsed.sessionId,
        plan.effort!,
        { taskChoice: true },
      ]);
      const patched = hostPatched();
      if (!patched) {
        this.applyCommittedThreadModelLocally(threadId, { effort: plan.effort });
      }
      return { deferred: false, hostPatchedDuringSwitch: patched, kind: 'set-effort', intent: null };
    }

    if (plan.kind === 'set-fast-mode') {
      await this.controller.invoke(parsed.executorId, 'maker:set-fast-mode', [
        parsed.sessionId,
        plan.fastMode,
      ]);
      const patched = hostPatched();
      if (!patched) {
        this.applyCommittedThreadModelLocally(threadId, { fastMode: plan.fastMode });
      }
      return { deferred: false, hostPatchedDuringSwitch: patched, kind: 'set-fast-mode', intent: null };
    }

    if (plan.kind === 'set-model') {
      let expectedRevision: number | null = null;
      if (plan.cancelPendingIntentFirst) {
        const cancelRes = await this.controller.invoke<
          {
            switched?: boolean;
            sameEngineRevision?: number;
            sameEngineSuperseded?: boolean;
          } | null
        >(parsed.executorId, 'maker:switch-session-agent', [
          parsed.sessionId,
          'acp',
          plan.model,
          plan.providerId,
          plan.effort,
          false,
        ]);
        if (cancelRes?.sameEngineSuperseded === true) {
          return {
            deferred: false,
            superseded: true,
            kind: 'set-model',
            intent: opts?.pendingIntent ?? null,
          };
        }
        if (plan.sameCommittedAcpRoute) {
          return {
            deferred: false,
            hostPatchedDuringSwitch: hostPatched(),
            kind: 'set-model',
            intent: null,
          };
        }
        expectedRevision =
          typeof cancelRes?.sameEngineRevision === 'number' ? cancelRes.sameEngineRevision : null;
      }

      const result = await this.controller.invoke<
        { deferred?: boolean; superseded?: boolean } | Record<string, unknown> | undefined
      >(parsed.executorId, 'maker:set-model', [
        parsed.sessionId,
        plan.model,
        plan.providerId,
        expectedRevision,
        {
          effort: plan.effort,
          fastMode: plan.fastMode,
        },
      ]);
      if (
        result !== null &&
        typeof result === 'object' &&
        ('contextWindowConfirmationRequired' in result || 'contextTokensForConfirmation' in result)
      ) {
        throw Object.assign(
          new Error(CONTEXT_WINDOW_CONFIRMATION_ERROR_CODE),
          { code: CONTEXT_WINDOW_CONFIRMATION_ERROR_CODE },
        );
      }
      if (result && typeof result === 'object' && result.superseded === true) {
        return {
          deferred: false,
          superseded: true,
          kind: 'set-model',
          intent: opts?.pendingIntent ?? null,
        };
      }
      const deferred = Boolean(result && typeof result === 'object' && result.deferred === true);
      if (deferred) {
        return {
          deferred: true,
          hostPatchedDuringSwitch: hostPatched(),
          kind: 'set-model',
          intent: {
            targetAgentKind: plan.targetAgentKind,
            model: plan.model,
            providerId: plan.providerId,
            ...(plan.effort ? { effort: plan.effort } : {}),
            fastMode: plan.fastMode,
            ...(plan.agentDeviceId !== null ? { agentDeviceId: plan.agentDeviceId } : {}),
          },
        };
      }
      const patched = hostPatched();
      if (!patched) {
        this.applyCommittedThreadModelLocally(threadId, {
          agentKind: plan.targetAgentKind === 'claude-code' ? 'cc' : plan.targetAgentKind,
          model: plan.model,
          providerId: plan.providerId,
          effort: plan.effort,
          fastMode: plan.fastMode,
        });
      }
      return { deferred: false, hostPatchedDuringSwitch: patched, kind: 'set-model', intent: null };
    }

    const switchArgs = plan.relocateAgentDevice
      ? [
          parsed.sessionId,
          plan.targetAgentKind,
          plan.model,
          plan.providerId,
          plan.effort,
          plan.fastMode,
          { agentDeviceId: plan.agentDeviceId },
        ]
      : [
          parsed.sessionId,
          plan.targetAgentKind,
          plan.model,
          plan.providerId,
          plan.effort,
          plan.fastMode,
        ];
    const result = await this.controller.invoke<
      {
        switched?: boolean;
        deferred?: boolean;
        sameEngineSuperseded?: boolean;
        preparation?: 'preparing' | 'failed';
        preparationError?: string;
      } | null
    >(parsed.executorId, 'maker:switch-session-agent', switchArgs);
    if (result?.sameEngineSuperseded === true) {
      return {
        deferred: false,
        superseded: true,
        kind: 'switch-agent',
        intent: opts?.pendingIntent ?? null,
      };
    }
    const deferred = result?.deferred !== false && result?.switched !== true;
    if (deferred) {
      const preparation =
        result?.preparation === 'preparing' || result?.preparation === 'failed'
          ? result.preparation
          : undefined;
      const preparationError =
        typeof result?.preparationError === 'string' && result.preparationError.trim()
          ? result.preparationError.trim().slice(0, 4000)
          : undefined;
      return {
        deferred: true,
        hostPatchedDuringSwitch: hostPatched(),
        kind: 'switch-agent',
        intent: {
          targetAgentKind: plan.targetAgentKind,
          model: plan.model,
          providerId: plan.providerId,
          ...(plan.effort ? { effort: plan.effort } : {}),
          fastMode: plan.fastMode,
          ...(plan.relocateAgentDevice ? { agentDeviceId: plan.agentDeviceId } : {}),
          ...(preparation ? { preparation } : {}),
          ...(preparationError ? { preparationError } : {}),
        },
      };
    }
    const patched = hostPatched();
    if (!patched) {
      this.applyCommittedThreadModelLocally(threadId, {
        agentKind: plan.targetAgentKind === 'claude-code' ? 'cc' : plan.targetAgentKind,
        model: plan.model,
        providerId: plan.providerId,
        agentDeviceId: plan.agentDeviceId,
        effort: plan.effort,
        fastMode: plan.fastMode,
      });
    }
    return { deferred: false, hostPatchedDuringSwitch: patched, kind: 'switch-agent', intent: null };
  }

  // ─── Orca Collaboration (Lead + Workers) ────────────────────────────────────

  async listOrcaWorkers(leadThreadId: string): Promise<OrcaTeamWorker[]> {
    const parsed = parseThreadKey(leadThreadId);
    if (!parsed) return [];
    return this.runOrProxy(
      'listOrcaWorkers',
      [leadThreadId],
      async () => {
        const raw = await this.controller.invoke<unknown>(
          parsed.executorId,
          'local-db:orca-workflows:list-workers-by-lead',
          [parsed.sessionId],
        );
        return parseOrcaTeamWorkers(raw);
      },
      { retryOnFailover: true, timeoutMs: LIST_SCHEDULES_RPC_TIMEOUT_MS },
    );
  }

  async getOrcaLeadByWorkerThread(workerThreadId: string): Promise<string | null> {
    const parsed = parseThreadKey(workerThreadId);
    if (!parsed) return null;
    return this.runOrProxy(
      'getOrcaLeadByWorkerThread',
      [workerThreadId],
      async () => {
        const raw = await this.controller.invoke<unknown>(
          parsed.executorId,
          'local-db:orca-workflows:get-by-worker-session',
          [parsed.sessionId],
        );
        const leadSessionId = readOrcaTeamLeadSessionId(raw);
        return leadSessionId ? makeThreadKey(parsed.executorId, leadSessionId) : null;
      },
      { retryOnFailover: true, timeoutMs: LIST_SCHEDULES_RPC_TIMEOUT_MS },
    );
  }

  /**
   * Reads one runner's provider quotas (Settings → Usage). Reuses the provider list the model
   * picker already holds; every usage channel answers from the runner's own cache.
   */
  async readProviderUsage(deviceId: string, signal?: AbortSignal): Promise<ProviderUsageDeviceRead> {
    return this.runOrProxy(
      'readProviderUsage',
      [deviceId],
      async () => {
        const invoke = this.usageInvoke(signal);
        // The runner announces quota changes on the sessions topic.
        void this.controller.subscribe?.(deviceId, ['sessions'])?.catch(() => undefined);
        const providers = await this.usageProviderList(deviceId, signal);
        return readDeviceProviderUsage({
          invoke,
          device: { id: deviceId, name: deviceId },
          providers,
          nowMs: Date.now(),
        });
      },
      { retryOnFailover: true, ...(signal ? { signal } : {}) },
    );
  }

  /**
   * Usage reads stop at the next request once the page that wanted them is gone: a request
   * already sent may finish, none is sent after.
   */
  private usageInvoke(signal?: AbortSignal): (deviceId: string, channel: string, args: unknown[]) => Promise<unknown> {
    return (deviceId, channel, args) => {
      if (signal?.aborted) {
        return Promise.reject(Object.assign(new Error('Aborted'), { name: 'AbortError', code: 'ABORTED' }));
      }
      return this.controller.invoke(deviceId, channel, args);
    };
  }

  /**
   * The runner's provider list for a usage read: the model picker's live list when it has one,
   * otherwise a list fetched for this purpose and reused until the runner announces a provider
   * change or `USAGE_PROVIDER_LIST_TTL_MS` passes (a change announced while disconnected is
   * never heard).
   */
  private async usageProviderList(deviceId: string, signal?: AbortSignal): Promise<readonly unknown[]> {
    const live = this.deviceConfigs.peekLiveProviders(deviceId);
    if (live) return live;
    const cached = this.usageProviderLists.get(deviceId);
    if (cached && Date.now() - cached.at < USAGE_PROVIDER_LIST_TTL_MS) return cached.providers;
    if (signal?.aborted) {
      throw Object.assign(new Error('Aborted'), { name: 'AbortError', code: 'ABORTED' });
    }
    const scopeGen = this.scopeGeneration;
    const linkGen = this.usageProviderListGen.get(deviceId) ?? 0;
    const providers = await this.deviceConfigs.fetchProviderList(deviceId);
    if (!providers) {
      throw Object.assign(new Error('Provider list unavailable'), { code: 'PROVIDERS_UNAVAILABLE' });
    }
    // A list that crossed a reconnect or an account change answers the caller but is not kept.
    if (scopeGen === this.scopeGeneration && linkGen === (this.usageProviderListGen.get(deviceId) ?? 0)) {
      this.usageProviderLists.set(deviceId, { providers, at: Date.now() });
    }
    return providers;
  }

  /**
   * The runner announced a provider change, dropped off, or its link closed: the cached list is
   * gone and a fetch already under way answers its caller without being kept.
   */
  private invalidateUsageProviderList(deviceId: string): void {
    this.usageProviderLists.delete(deviceId);
    this.usageProviderListGen.set(deviceId, (this.usageProviderListGen.get(deviceId) ?? 0) + 1);
  }

  /** Reads the 30-day usage summary one runner keeps for the whole account. */
  async readUsageOverview(deviceId: string, signal?: AbortSignal): Promise<UsageOverview | null> {
    return this.runOrProxy(
      'readUsageOverview',
      [deviceId],
      () => readDeviceUsageOverview(this.usageInvoke(signal), deviceId),
      { retryOnFailover: true, ...(signal ? { signal } : {}) },
    );
  }

  async manageDevice(deviceId: string, command: DeviceManageCommand): Promise<DeviceManageResult> {
    return this.runOrProxy(
      'manageDevice',
      [deviceId, command],
      async () => {
        let raw: unknown;
        try {
          raw = await this.controller.invoke<unknown>(
            deviceId,
            DEVICE_REMOTE_SETTINGS_CHANNEL,
            [{ op: 'command', command: { kind: 'manage', command } }],
            {
              noResultCache: true,
              checkCarrier: (carrier) => {
                if (!this.controller.isCarrierEndToEndEncrypted(deviceId, carrier)) {
                  throw deviceManageError(DEVICE_MANAGE_INSECURE);
                }
              },
            },
          );
        } catch (err) {
          if (deviceLacksChannel(err)) throw deviceManageError(DEVICE_MANAGE_OUTDATED);
          throw err;
        }
        return parseDeviceManageReply(raw);
      },
      { timeoutMs: RUNNER_INVOKE_RPC_TIMEOUT_MS },
    );
  }

  async getOrcaCollaborationSettings(executorId: string): Promise<OrcaCollaborationSettings> {
    if (!executorId) return DEFAULT_ORCA_COLLABORATION_SETTINGS;
    return this.runOrProxy(
      'getOrcaCollaborationSettings',
      [executorId],
      async () => {
        const raw = await this.controller
          .invoke<unknown>(executorId, 'maker:collaboration-settings:get', [])
          .catch(() => null);
        return parseOrcaCollaborationSettings(raw);
      },
      { retryOnFailover: true },
    );
  }

  async getOrcaCollabPolicy(
    executorId: string,
    workspaceKind: 'project' | 'dialogue',
    workingDir?: string | null,
  ): Promise<OrcaCollabPolicyResult> {
    if (!executorId) return { enabled: false, unsupported: true };
    return this.runOrProxy(
      'getOrcaCollabPolicy',
      [executorId, workspaceKind, workingDir ?? null],
      async () => {
        try {
          const raw = await this.controller.invoke<unknown>(
            executorId,
            'maker:plugins:get-state',
            ['collab', workingDir ?? null, workspaceKind],
          );
          return readOrcaCollabPolicy(raw, workspaceKind);
        } catch {
          return { enabled: false, unsupported: true };
        }
      },
      { retryOnFailover: true },
    );
  }

  async listOrcaExecutionDevices(executorId: string): Promise<OrcaExecutionDeviceOption[]> {
    if (!executorId) return [];
    return this.runOrProxy(
      'listOrcaExecutionDevices',
      [executorId],
      async () => {
        const raw = await this.controller
          .invoke<unknown>(executorId, ORCA_EXECUTION_DEVICES_CHANNEL, [])
          .catch(() => null);
        const devices = (raw as { devices?: unknown } | null)?.devices;
        if (!Array.isArray(devices)) return [];
        const out: OrcaExecutionDeviceOption[] = [];
        for (const item of devices) {
          const row = item as Record<string, unknown> | null;
          if (!row || typeof row.deviceId !== 'string' || !row.deviceId) continue;
          out.push({
            deviceId: row.deviceId,
            name: typeof row.name === 'string' && row.name ? row.name : row.deviceId,
            platform: typeof row.platform === 'string' ? row.platform : null,
            supported: row.supported === true,
            ...(row.supportsAgentDevice === true ? { supportsAgentDevice: true } : {}),
            ...(row.supportsModelGroup === true ? { supportsModelGroup: true } : {}),
          });
        }
        return out;
      },
      { retryOnFailover: true },
    );
  }

  private static extractDispatchReceipt(
    raw: Record<string, unknown> | null | undefined,
    taskRequested: boolean,
  ): {
    dispatched?: boolean;
    dispatchError?: string | null;
  } {
    if (!raw) return {};
    const outcome =
      raw.dispatchOutcome && typeof raw.dispatchOutcome === 'object'
        ? (raw.dispatchOutcome as Record<string, unknown>)
        : null;
    const outcomeFailed = outcome?.ok === false || outcome?.status === 'failed';
    const dispatched =
      typeof raw.dispatched === 'boolean'
        ? raw.dispatched
        : outcomeFailed
          ? false
          : undefined;
    // Creating a worker or enabling collaboration with an omitted task intentionally returns
    // `dispatched: false` without a failure outcome; only treat that as an error when a task
    // was actually requested or the host reported a failed dispatchOutcome.
    const failedToDispatch = outcomeFailed || (taskRequested && dispatched === false);
    const dispatchError = failedToDispatch
      ? (typeof outcome?.message === 'string' && outcome.message.trim()
          ? outcome.message.trim()
          : typeof outcome?.error === 'string' && outcome.error.trim()
            ? outcome.error.trim()
            : 'Initial task could not be dispatched')
      : null;
    return {
      ...(dispatched !== undefined ? { dispatched } : {}),
      ...(dispatchError ? { dispatchError } : {}),
    };
  }

  private async readOrcaWorkerHostCapabilities(
    executorId: string,
    agent: string | null,
  ): Promise<ReturnType<typeof normalizeMobileAgentCapabilities>> {
    let probeAgent: string | null = agent;
    if (!probeAgent) {
      const agentsRaw = await this.controller.invoke<unknown>(
        executorId,
        'maker:list-available-agents',
        [],
      );
      if (Array.isArray(agentsRaw)) {
        for (const entry of agentsRaw) {
          if (typeof entry === 'string' && entry.trim()) {
            probeAgent = entry.trim();
            break;
          }
          if (entry && typeof entry === 'object') {
            const obj = entry as Record<string, unknown>;
            if (obj.available === false) continue;
            const id =
              typeof obj.id === 'string'
                ? obj.id
                : typeof obj.kind === 'string'
                  ? obj.kind
                  : '';
            if (id.trim()) {
              probeAgent = id.trim();
              break;
            }
          }
        }
      }
    }
    const rawCap = probeAgent
      ? await this.controller.invoke<unknown>(executorId, 'maker:get-capabilities', [probeAgent])
      : null;
    return normalizeMobileAgentCapabilities(rawCap);
  }

  async readOrcaWorkerProjectSupport(executorId: string): Promise<OrcaWorkerProjectSupport> {
    if (!executorId) return { project: false, dialogue: false };
    return this.runOrProxy(
      'readOrcaWorkerProjectSupport',
      [executorId],
      async () => {
        try {
          return readOrcaWorkerProjectSupport(
            await this.readOrcaWorkerHostCapabilities(executorId, null),
          );
        } catch {
          return { project: false, dialogue: false };
        }
      },
      { retryOnFailover: true },
    );
  }

  async getOrcaWorkerProjectContext(leadThreadId: string): Promise<OrcaWorkerProjectContext> {
    const parsed = parseThreadKey(leadThreadId);
    if (!parsed) throw new Error('Invalid thread id');
    return this.runOrProxy(
      'getOrcaWorkerProjectContext',
      [leadThreadId],
      async () =>
        parseOrcaWorkerProjectContext(
          await this.controller.invoke<unknown>(parsed.executorId, ORCA_WORKER_PROJECT_CONTEXT_CHANNEL, [
            parsed.sessionId,
          ]),
        ),
      { retryOnFailover: true },
    );
  }

  async probeOrcaWorkerProject(
    leadThreadId: string,
    directory: string,
  ): Promise<OrcaWorkerProjectInfo> {
    const parsed = parseThreadKey(leadThreadId);
    if (!parsed) throw new Error('Invalid thread id');
    return this.runOrProxy(
      'probeOrcaWorkerProject',
      [leadThreadId, directory],
      async () =>
        parseOrcaWorkerProjectInfo(
          await this.controller.invoke<unknown>(parsed.executorId, ORCA_WORKER_PROJECT_CONTEXT_CHANNEL, [
            parsed.sessionId,
            directory,
          ]),
        ),
      { retryOnFailover: true },
    );
  }

  private async assertOrcaWorkerCapabilities(
    executorId: string,
    agent: 'claude-code' | 'codex' | 'pi' | 'acp',
    placement: {
      executionDeviceId?: string;
      agentDeviceId?: string | null;
      modelGroup?: string;
      workingDir?: string;
      projectPath?: string;
      workerDialogue?: true;
    },
  ): Promise<void> {
    const projectRequested = hasOrcaWorkerProjectFields(placement);
    const probeAnyAgent =
      agent === 'acp' ||
      projectRequested ||
      Boolean(placement.modelGroup) ||
      Boolean(placement.executionDeviceId) ||
      typeof placement.agentDeviceId === 'string';
    let cap: ReturnType<typeof normalizeMobileAgentCapabilities>;
    try {
      cap = await this.readOrcaWorkerHostCapabilities(executorId, probeAnyAgent ? null : agent);
    } catch (err) {
      if (projectRequested) throw orcaWorkerProjectUnsupportedError();
      throw err;
    }
    if (!orcaWorkerProjectAllowed(readOrcaWorkerProjectSupport(cap), placement)) {
      throw orcaWorkerProjectUnsupportedError();
    }
    // Older runners silently ignore workerPermissionMode and fall back to their own default
    // (which may be full access); fail closed rather than creating a Worker with wrong permissions.
    if (cap?.supportsOrcaWorkerPermissionMode !== true) {
      throw new Error(
        '[DEVICE_LINK_CHANNEL_NOT_ALLOWED] controlled device does not support Orca Worker permission mode',
      );
    }
    if (placement.modelGroup && cap?.supportsOrcaWorkerModelGroup !== true) {
      throw new Error(
        '[DEVICE_LINK_CHANNEL_NOT_ALLOWED] controlled device does not support Worker model groups',
      );
    }
    if (
      placement.agentDeviceId !== undefined &&
      cap?.supportsOrcaWorkerAgentDevice !== true
    ) {
      throw new Error(
        '[DEVICE_LINK_CHANNEL_NOT_ALLOWED] controlled device does not support choosing the Worker agent location',
      );
    }
  }

  async enableOrcaTeam(
    leadThreadId: string,
    options: OrcaEnableTeamOptions,
  ): Promise<OrcaTeamMutationResult> {
    const parsed = parseThreadKey(leadThreadId);
    if (!parsed) throw new Error('Invalid thread id');
    return this.runOrProxy('enableOrcaTeam', [leadThreadId, options], async () => {
      await this.assertOrcaWorkerCapabilities(parsed.executorId, options.workerAgent, options);
      const raw = await this.controller.invoke<Record<string, unknown> | null>(
        parsed.executorId,
        'maker:session:enable-orca',
        [parsed.sessionId, options],
      );
      this.aggregator.applyRemotePush(parsed.executorId, 'local-db:sessions:patched', {
        sessionId: parsed.sessionId,
        patch: { orcaRole: 'lead' },
      });
      this.emit({
        type: 'orca-workers-changed',
        data: {
          executorId: parsed.executorId,
          leadSessionId: parsed.sessionId,
          leadThreadId,
        },
      });
      this.emit({ type: 'threads-changed', data: { reason: 'orca-enable', threadId: leadThreadId } });
      return {
        ok: true,
        workerId: typeof raw?.workerId === 'string' ? raw.workerId : undefined,
        workerSessionId: typeof raw?.workerSessionId === 'string' ? raw.workerSessionId : undefined,
        ...BrowserNaraRuntime.extractDispatchReceipt(raw, Boolean(options.delegateTask?.trim())),
      };
    });
  }

  async disableOrcaTeam(leadThreadId: string): Promise<void> {
    const parsed = parseThreadKey(leadThreadId);
    if (!parsed) throw new Error('Invalid thread id');
    return this.runOrProxy('disableOrcaTeam', [leadThreadId], async () => {
      await this.controller.invoke(parsed.executorId, 'maker:session:disable-orca', [
        parsed.sessionId,
      ]);
      this.aggregator.applyRemotePush(parsed.executorId, 'local-db:sessions:patched', {
        sessionId: parsed.sessionId,
        patch: { orcaRole: null },
      });
      this.emit({
        type: 'orca-workers-changed',
        data: {
          executorId: parsed.executorId,
          leadSessionId: parsed.sessionId,
          leadThreadId,
        },
      });
      this.emit({ type: 'threads-changed', data: { reason: 'orca-disable', threadId: leadThreadId } });
    });
  }

  async createOrcaWorker(
    leadThreadId: string,
    options: OrcaCreateWorkerOptions,
  ): Promise<OrcaTeamMutationResult> {
    const parsed = parseThreadKey(leadThreadId);
    if (!parsed) throw new Error('Invalid thread id');
    return this.runOrProxy('createOrcaWorker', [leadThreadId, options], async () => {
      await this.assertOrcaWorkerCapabilities(parsed.executorId, options.agent, options);
      const raw = await this.controller.invoke<Record<string, unknown> | null>(
        parsed.executorId,
        'maker:worker:create',
        [{ leadSessionId: parsed.sessionId, ...options }],
      );
      this.emit({
        type: 'orca-workers-changed',
        data: {
          executorId: parsed.executorId,
          leadSessionId: parsed.sessionId,
          leadThreadId,
        },
      });
      this.emit({ type: 'threads-changed', data: { reason: 'orca-worker-create', threadId: leadThreadId } });
      return {
        ok: true,
        workerId: typeof raw?.workerId === 'string' ? raw.workerId : undefined,
        workerSessionId: typeof raw?.workerSessionId === 'string' ? raw.workerSessionId : undefined,
        softLimitExceeded: raw?.softLimitExceeded === true,
        ...BrowserNaraRuntime.extractDispatchReceipt(raw, Boolean(options.initialTask?.trim())),
      };
    });
  }

  async switchOrcaWorkerFocus(leadThreadId: string, workerIdOrLabel: string): Promise<void> {
    const parsed = parseThreadKey(leadThreadId);
    if (!parsed) return;
    return this.runOrProxy(
      'switchOrcaWorkerFocus',
      [leadThreadId, workerIdOrLabel],
      async () => {
        await this.controller.invoke(parsed.executorId, 'maker:worker:switch-focus', [
          { leadSessionId: parsed.sessionId, workerIdOrLabel },
        ]);
      },
      { retryOnFailover: true },
    );
  }

  async acknowledgeOrcaWorkerDone(leadThreadId: string, workerId: string): Promise<void> {
    const parsed = parseThreadKey(leadThreadId);
    if (!parsed) return;
    return this.runOrProxy(
      'acknowledgeOrcaWorkerDone',
      [leadThreadId, workerId],
      async () => {
        try {
          await this.controller.invoke(parsed.executorId, 'maker:worker:acknowledge-done', [
            { leadSessionId: parsed.sessionId, workerId },
          ]);
        } catch (err) {
          // Only suppress CHANNEL_NOT_ALLOWED for older peers; propagate transient failures so
          // the caller can retry acknowledgement on the next visible check.
          const code = (err as { code?: unknown } | null)?.code;
          const msg = err instanceof Error ? err.message : String(err ?? '');
          if (code === 'CHANNEL_NOT_ALLOWED' || /CHANNEL_NOT_ALLOWED/i.test(msg)) {
            return;
          }
          throw err;
        }
      },
      { retryOnFailover: true },
    );
  }

  async updateOrcaWorker(
    leadThreadId: string,
    workerId: string,
    patch: OrcaUpdateWorkerOptions,
  ): Promise<void> {
    const parsed = parseThreadKey(leadThreadId);
    if (!parsed) throw new Error('Invalid thread id');
    return this.runOrProxy('updateOrcaWorker', [leadThreadId, workerId, patch], async () => {
      await this.controller.invoke(parsed.executorId, 'maker:worker:update', [
        {
          leadSessionId: parsed.sessionId,
          workerId,
          ...(patch.role !== undefined ? { role: patch.role } : {}),
          ...(patch.label !== undefined ? { label: patch.label } : {}),
        },
      ]);
      this.emit({
        type: 'orca-workers-changed',
        data: {
          executorId: parsed.executorId,
          leadSessionId: parsed.sessionId,
          leadThreadId,
        },
      });
    });
  }

  async archiveOrcaWorker(leadThreadId: string, workerId: string): Promise<void> {
    const parsed = parseThreadKey(leadThreadId);
    if (!parsed) throw new Error('Invalid thread id');
    return this.runOrProxy('archiveOrcaWorker', [leadThreadId, workerId], async () => {
      try {
        await this.controller.invoke(
          parsed.executorId,
          'maker:worker:archive',
          [{ leadSessionId: parsed.sessionId, workerId }],
          { timeoutMs: ORCA_WORKER_ARCHIVE_INVOKE_TIMEOUT_MS },
        );
      } finally {
        this.emit({
          type: 'orca-workers-changed',
          data: {
            executorId: parsed.executorId,
            leadSessionId: parsed.sessionId,
            leadThreadId,
          },
        });
        this.emit({ type: 'threads-changed', data: { reason: 'orca-worker-archive', threadId: leadThreadId } });
      }
    }, { timeoutMs: ORCA_WORKER_ARCHIVE_RPC_TIMEOUT_MS });
  }

  async listBackgroundCommands(threadId: string): Promise<unknown> {
    const parsed = parseThreadKey(threadId);
    if (!parsed) throw new Error('Invalid thread id');
    return this.runOrProxy('listBackgroundCommands', [threadId], () =>
      this.controller.invoke(parsed.executorId, 'maker:session-background-tasks:list', [parsed.sessionId]),
    { timeoutMs: RUNNER_INVOKE_RPC_TIMEOUT_MS });
  }

  async readBackgroundCommandOutput(threadId: string, taskId: string): Promise<unknown> {
    const parsed = parseThreadKey(threadId);
    if (!parsed) throw new Error('Invalid thread id');
    return this.runOrProxy('readBackgroundCommandOutput', [threadId, taskId], () =>
      this.controller.invoke(parsed.executorId, 'maker:background-task:output-tail', [parsed.sessionId, taskId]),
    { timeoutMs: RUNNER_INVOKE_RPC_TIMEOUT_MS });
  }

  async stopBackgroundCommand(threadId: string, taskId: string): Promise<void> {
    const parsed = parseThreadKey(threadId);
    if (!parsed) throw new Error('Invalid thread id');
    return this.runOrProxy('stopBackgroundCommand', [threadId, taskId], async () => {
      await this.controller.invoke(parsed.executorId, 'maker:agent-task:stop', [parsed.sessionId, taskId]);
    }, { timeoutMs: RUNNER_INVOKE_RPC_TIMEOUT_MS });
  }
}

const hotGlobal = globalThis as { __naraBrowserRuntime?: BrowserNaraRuntime };
if (import.meta.hot && hotGlobal.__naraBrowserRuntime) {
  // Stop any previous HMR instance before starting a new one so two controllers
  // never fight over the same browser deviceId and trigger REPLACED reconnect storms.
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
