import { ANSWER_CALL_REFUSED_BEFORE_RUNNING, WORKDIR_ERROR_KEYS } from './constants';
import { translateRuntime } from '../../i18n/runtimeBridge';
import {
  defaultClassicalReplyStyleFor,
  replyStyleFamilyOf,
} from '@cindy/maker-shared/classical-reply';
import type { AcquiredRemoteMediaEntry } from '../browserMedia';
import {
  buildPersistFileRefs,
  buildPersistImageRefs,
  stringifyPersistedUserContent,
  type NaraPersistFileRef,
  type NaraPersistImageRef,
  type NaraSerializedAttachment,
} from '../../attachments';
import { randomUuid } from '../browserCrypto';
import type { BrowserAuth } from '../browserAuth';
import type { BrowserNaraController } from '../browserController';
import type { NaraLocalCache } from '../localCache';
import type { TabConnectionLeader } from '../tabLeader';
import type { PendingThreadCreation } from '../../pendingThreadCreation';
import type { SlashCommandRange } from '../../slashCommands';
import { compareThreadsByRecency } from '../../threadFilters';
import type {
  AppStateResponse,
  RawMessage,
  RunnerDevice,
  ThreadInputProjection,
  ThreadMessagesResponse,
  ThreadsResponse,
} from '../../types';

export {
  normalizeThreadModelSwitchIntent,
  resolveSessionPatchModelSwitchIntent,
} from '../endpoints';

export interface PendingRunnerPatch {
  snapshot?: { seq: number; runner: RunnerDevice };
  presence?: { seq: number; online: boolean; remoteControlEnabled?: boolean; busy?: boolean };
  linkClosedSeq?: number;
  renamed?: { seq: number; name: string };
  removedSeq?: number;
}

export interface PendingCreationOp {
  seq: number;
  entry: PendingThreadCreation | null;
}

export interface InFlightListThreadsEntry {
  promise: Promise<ThreadsResponse>;
  joinedTabs: Set<string>;
  cooldownEpoch: number;
  suspendEpoch: number;
}

export interface InFlightThreadMessageReadEntry {
  promise: Promise<ThreadMessagesResponse>;
  joinedTabs: Set<string>;
}

export interface LatestRemoteIssue {
  seq: number;
  leaderTabId: string | null;
  authInvalidationGen: number;
  scope: string | null;
  issue: AppStateResponse['controller']['issue'];
}

export interface LatestRemoteController {
  seq: number;
  leaderTabId: string | null;
  authInvalidationGen: number;
  scope: string | null;
  controller: AppStateResponse['controller'];
}

export interface PendingScopeActivation {
  scope: string | null;
  seq: number;
  promise: Promise<boolean>;
}

export interface FollowerThumbFlight {
  scopeGen: number;
  controller: AbortController;
  consumers: number;
  settledHandle: { cloneLease: () => AcquiredRemoteMediaEntry; releaseBase: () => void } | null;
  promise: Promise<{ cloneLease: () => AcquiredRemoteMediaEntry; releaseBase: () => void } | null>;
}

export function createRuntimeError<T extends Record<string, unknown>>(
  message: string,
  props: T,
): Error & T {
  return Object.assign(new Error(message), props);
}

export function refusedBeforeRunning(err: unknown): boolean {
  if (!err || typeof err !== 'object' || !(err as { deviceAnswered?: unknown }).deviceAnswered) return false;
  return ANSWER_CALL_REFUSED_BEFORE_RUNNING.test(err instanceof Error ? err.message : '');
}

export function isAbsoluteDevicePath(path: string): boolean {
  return path.startsWith('/') || path.startsWith('\\\\') || /^[A-Za-z]:[\\/]/.test(path);
}

export function localizeWorkingDirError(err: unknown): unknown {
  const code = /\[(REMOTE_WORKDIR_[A-Z_]+)\]/.exec(err instanceof Error ? err.message : '')?.[1];
  const key = code ? WORKDIR_ERROR_KEYS[code as keyof typeof WORKDIR_ERROR_KEYS] : undefined;
  if (!key || !(err instanceof Error)) return err;
  err.message = translateRuntime(key);
  return err;
}

export interface LocalTranscriptRead {
  data: ThreadMessagesResponse | null;
  missing?: true;
}

export type BrowserAuthPort = Pick<
  BrowserAuth,
  | 'clearLocalSession'
  | 'discoverSso'
  | 'getAccessToken'
  | 'getPendingLogin'
  | 'getProviders'
  | 'getPublicEndpoints'
  | 'getRefreshRetryAfterMs'
  | 'getRegion'
  | 'getState'
  | 'hasActivePendingLogin'
  | 'hasPersistedSession'
  | 'hasRefreshInFlight'
  | 'hydratePersistedSession'
  | 'isSessionCachedOnly'
  | 'logout'
  | 'onChange'
  | 'refreshAccessToken'
  | 'requestSsoVerificationCode'
  | 'requestVerificationCode'
  | 'restoreSession'
  | 'selectAccount'
  | 'setRegion'
  | 'startSocialLogin'
  | 'startSsoLogin'
  | 'syncRegionFromStorage'
  | 'verifyLoginCode'
  | 'verifySsoCode'
  | 'waitForRefreshInFlight'
>;

export type BrowserControllerPort = Pick<
  BrowserNaraController,
  | 'checkSuspendWake'
  | 'clearLogs'
  | 'deleteDevice'
  | 'discardUploadedAttachment'
  | 'ensureLink'
  | 'fetchRemoteMedia'
  | 'getLatestDirectorySnapshot'
  | 'getStatusSnapshot'
  | 'hasNewerOnlinePresence'
  | 'hasValidCachedAgentNetCertificate'
  | 'invoke'
  | 'isCarrierEndToEndEncrypted'
  | 'isPeerUsingCompatibilityRelay'
  | 'listDevices'
  | 'loadRemoteDesktopIce'
  | 'notifyForegroundResume'
  | 'onEvent'
  | 'peerSupportsCapability'
  | 'reconcileDevicesWithLivePresence'
  | 'recordLog'
  | 'rejoinDevice'
  | 'renameDevice'
  | 'start'
  | 'stop'
  | 'subscribe'
  | 'unsubscribe'
  | 'uploadAttachment'
>;

export type BrowserLocalCachePort = Pick<
  NaraLocalCache,
  | 'clearScope'
  | 'clearThreadHistoryPages'
  | 'deleteAvatarBlob'
  | 'deleteAvatarBlobsForDevice'
  | 'deleteRunnerMeta'
  | 'deleteThreadData'
  | 'dispose'
  | 'flushPendingWrites'
  | 'getAllAvatarBlobs'
  | 'getAllRunnerMeta'
  | 'getAllUserPrefs'
  | 'getAvatarBlob'
  | 'getOlderThreadHistoryPage'
  | 'getPersistedInvalidationSignature'
  | 'getRunnerMeta'
  | 'getThreadMessages'
  | 'getThreadsSnapshot'
  | 'onScopeInvalidated'
  | 'purgeAllFromStorage'
  | 'purgeScopeFromStorage'
  | 'putAvatarBlob'
  | 'putExecutorComposerPrefs'
  | 'putOlderThreadHistoryPage'
  | 'putRunnerMeta'
  | 'putScopePrefs'
  | 'putThreadsSnapshot'
  | 'scheduleThreadMessagesWrite'
  | 'scheduleThreadsSnapshotWrite'
  | 'snapshotInvalidationState'
  | 'touchAvatarAccess'
  | 'touchThreadAccess'
  | 'wasScopeInvalidatedSince'
>;

export interface BrowserNaraRuntimeOptions {
  auth?: BrowserAuthPort;
  controller?: BrowserControllerPort;
  localCache?: BrowserLocalCachePort;
  tabLeader?: TabConnectionLeader;
  hubChannelName?: string;
}

export function sanitizePendingCreationsForBroadcast(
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

export interface OlderAnchorRevalidationEntry {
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
  return Math.min(300_000, Math.max(60_000, 30_000 + Math.ceil(totalBytes / (512 * 1024)) * 1_000));
}

export function isTimeoutInvokeError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const code = (error as { code?: unknown }).code;
  if (code === 'TIMEOUT' || code === 'INVOKE_TIMEOUT' || code === 'REQUEST_TIMEOUT') return true;
  const message = error instanceof Error ? error.message : String(error);
  return /timed?\s*out|timeout/i.test(message);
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
  planMode?: boolean;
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
      ...(opts.planMode !== undefined ? { planMode: opts.planMode } : {}),
    },
  };
}

export function computeThreadsSnapshotFingerprint(data: ThreadsResponse): string {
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
  const stableThreads = data.threads
    .map((thread) => {
      if (thread.runningActivityAt === undefined && thread.autoRunStartedAtMs === undefined) return thread;
      const { runningActivityAt: _runningActivityAt, autoRunStartedAtMs: _autoRunStartedAtMs, ...persisted } = thread;
      return persisted;
    })
    .sort(compareThreadsByRecency);
  return JSON.stringify({
    threads: stableThreads,
    buddies: data.buddies ?? [],
    counts: data.counts,
    runners: stableRunners,
  });
}

export function computeThreadMessagesFingerprint(data: ThreadMessagesResponse): string {
  return JSON.stringify({
    session: data.session ?? null,
    messages: data.messages,
    hasMoreOlder: data.hasMoreOlder ?? null,
  });
}

export function hydrateOfflineRunner(runner: RunnerDevice): RunnerDevice {
  return {
    ...runner,
    online: false,
    busy: false,
    linked: false,
  };
}
