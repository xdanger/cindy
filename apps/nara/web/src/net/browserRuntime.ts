/**
 * Unified browser-direct runtime wiring `BrowserAuth`, `BrowserNaraController`,
 * and `BrowserThreadAggregator` into one event-emitting facade for the React UI.
 */
import { projectionContainsInput, type Topic } from '@cindy/device-link';
import {
  isAsyncQuestionReplyClientId,
  isAutoSentQueueItem,
  isOrcaQueueItem,
  isSyntheticTriggerText,
  queueItemVisibleText,
} from '@cindy/maker-shared';
import type { AuthRegion, ProviderConfig, SocialProvider } from '@cindy/auth-client';
import {
  buildPersistFileRefs,
  buildPersistImageRefs,
  categorizeAttachment,
  MAX_ATTACHMENTS,
  stringifyPersistedUserContent,
  type NaraPersistFileRef,
  type NaraPersistImageRef,
  type NaraSerializedAttachment,
} from '../attachments';
import { BrowserAuth } from './browserAuth';
import { randomUuid } from './browserCrypto';
import { BrowserNaraController, type BrowserControllerEvent } from './browserController';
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
  resolveAuthCacheScope,
  type CacheInvalidationSnapshot,
  type CachedThreadsSnapshotEntry,
  type ThreadsSnapshotStatus,
} from './localCache';
import { TabConnectionLeader, type TabLeadershipState } from './tabLeader';
import { BrowserThreadAggregator, makeThreadKey, parseThreadKey } from './threads';
import {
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
import {
  normalizeAgentKindToHarness,
  normalizeModelSpeed,
  planThreadModelSwitch,
  type ThreadModelRoute,
} from '../modelPicker';
import type {
  AppStateResponse,
  AuthState,
  CreateThreadPayload,
  OlderThreadMessagesResponse,
  PendingSsoLogin,
  RawMessage,
  RunnerDevice,
  RunnerMetaResponse,
  RunnerRemoteCatalogsResult,
  SsoDiscovery,
  SwitchThreadModelPayload,
  SwitchThreadModelResult,
  ThreadInputProjection,
  ThreadMessagesResponse,
  UnifiedThread,
  ThreadModelSwitchIntent,
  ThreadsResponse,
} from '../types';

export { extractVisibleWorkdirs, type ConfigDomain, type DeviceConfigSnapshot };

export type NaraRuntimeEvent =
  | { type: 'auth'; data: AuthState }
  | { type: 'tab-leadership'; data: TabLeadershipState }
  | { type: 'cache-hydrated'; data: { scope: string } }
  | { type: 'device-config'; data: { deviceId: string; domains: readonly ConfigDomain[] } }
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
  | BrowserControllerEvent;

export interface BrowserNaraRuntimeOptions {
  localCache?: NaraLocalCache;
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

export interface QueuedMessagePayload {
  durableDelivery: true;
  clientId: string;
  text: string;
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

export function normalizeInputProjection(raw: unknown): ThreadInputProjection | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const rec = raw as Record<string, unknown>;
  const rawQueue = Array.isArray(rec.pendingQueue) ? rec.pendingQueue : [];
  const pendingQueue = rawQueue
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
      const hasNonRoundTripAttachments =
        filesCount > MAX_ATTACHMENTS ||
        files.length !== filesCount ||
        rawFiles.some((f) => {
          if (!f || typeof f !== 'object' || Array.isArray(f)) return true;
          const rec = f as Record<string, unknown>;
          return (
            Boolean(rec.base64) ||
            rec.annotated === true ||
            (Array.isArray(rec.annotationRegions) && rec.annotationRegions.length > 0)
          );
        });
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
        ...(synthetic ? { synthetic: true } : {}),
        ...(nonEditable && !synthetic ? { nonEditable: true } : {}),
        ...(nonSteerable && !synthetic ? { nonSteerable: true } : {}),
      };
    })
    .filter((entry): entry is NonNullable<typeof entry> => entry !== null);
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
  return {
    pendingQueue,
    queuePaused,
    ...(hasTurnInProgress ? { turnInProgress } : {}),
    ...(steerUnsupported ? { steerUnsupported: true } : {}),
    ...(steeringQueueClientIds.length > 0 ? { steeringQueueClientIds } : {}),
    ...(queueEditLocks.length > 0 ? { queueEditLocks } : {}),
    error,
    errorRetryText,
    ...(errorPersistId ? { errorPersistId } : {}),
    ...(queueSnapshot ? { queueSnapshot } : {}),
  };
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
  clientId?: string;
  createdAt?: string;
}): QueuedMessagePayload {
  const trimmed = opts.text.trim();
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
  const persistedContent = stringifyPersistedUserContent(trimmed, attachments);

  return {
    durableDelivery: true,
    clientId,
    text: trimmed,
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

export class BrowserNaraRuntime {
  readonly auth = new BrowserAuth();
  readonly controller = new BrowserNaraController(this.auth);
  readonly aggregator = new BrowserThreadAggregator(this.controller);
  readonly tabLeader = new TabConnectionLeader();
  readonly localCache: NaraLocalCache;
  readonly deviceConfigs: DeviceConfigSyncStore;
  private listeners = new Set<(event: NaraRuntimeEvent) => void>();
  private initPromise: Promise<void> | null = null;
  private activeScope: string | null = null;
  private scopeGeneration = 0;
  private hydrationPromise: Promise<void> | null = null;
  private readonly hydratedStatuses = new Set<ThreadsSnapshotStatus>();
  private cachedRunners: RunnerDevice[] = [];
  private renameEpoch = 0;
  private readonly recentRenames = new Map<string, { name: string; epoch: number }>();
  private readonly inFlightRenames = new Set<string>();
  private readonly runnerMetaMemCache = new Map<string, RunnerMetaResponse>();
  private readonly runnerMetaLiveVersion = new Map<string, number>();
  private readonly threadMessagesMemCache = new Map<string, ThreadMessagesResponse>();
  private readonly threadMessagesLiveVersion = new Map<string, number>();
  private readonly threadMessagesFetchSeq = new Map<string, number>();
  private readonly threadHistoryGeneration = new Map<string, number>();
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
  private readonly lastPersistedSnapshotFp = new Map<string, string>();
  private readonly lastPersistedRunnerMetaFp = new Map<string, string>();
  private readonly lastPersistedThreadMessagesFp = new Map<string, string>();
  private isRestoringSession = false;
  private restoreInvalidationSnapshot: CacheInvalidationSnapshot | null = null;
  private readonly invalidatedDuringRestore = new Set<string>();
  private invalidatedAllDuringRestore = false;
  private flushListenersDispose: (() => void) | null = null;
  private cacheInvalidationUnsub: (() => void) | null = null;

  constructor(opts: BrowserNaraRuntimeOptions = {}) {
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
        this.emit({ type: 'device-config', data: { deviceId, domains } });
      },
    });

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
        this.scopeGeneration += 1;
        this.activeScope = null;
        this.hydrationPromise = null;
        this.tabLeader.dispose();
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
      }
    });

    if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
      const onFlush = () => {
        void this.localCache.flushPendingWrites();
      };
      const onVisibilityChange = () => {
        if (typeof document !== 'undefined' && document.visibilityState === 'hidden') {
          onFlush();
        }
      };
      window.addEventListener('blur', onFlush);
      window.addEventListener('pagehide', onFlush);
      if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
        document.addEventListener('visibilitychange', onVisibilityChange);
      }
      this.flushListenersDispose = () => {
        window.removeEventListener('blur', onFlush);
        window.removeEventListener('pagehide', onFlush);
        if (typeof document !== 'undefined' && typeof document.removeEventListener === 'function') {
          document.removeEventListener('visibilitychange', onVisibilityChange);
        }
      };
    }

    this.tabLeader.onChange((leadership) => {
      this.emit({ type: 'tab-leadership', data: leadership });
      if (!this.auth.getState().authenticated) return;
      if (leadership === 'leader') {
        void this.controller.start();
      } else {
        void this.controller.stop();
      }
    });

    this.auth.onChange((state) => {
      if (state.authenticated && this.isRestoringSession) {
        const candidateScope = resolveAuthCacheScope(state);
        if (this.wasRestoredScopeInvalidated(candidateScope)) {
          this.auth.clearLocalSession();
          return;
        }
      }
      this.emit({ type: 'auth', data: state });
      if (state.authenticated) {
        const leadership = this.tabLeader.start();
        this.emit({ type: 'tab-leadership', data: leadership });
        if (leadership === 'leader') {
          void this.controller.start();
        }
        const nextScope = resolveAuthCacheScope(state);
        if (nextScope && nextScope !== this.activeScope) {
          void this.activateScope(nextScope);
        }
      } else {
        const prevScope = this.activeScope;
        this.scopeGeneration += 1;
        this.activeScope = null;
        this.hydrationPromise = null;
        this.tabLeader.dispose();
        this.aggregator.clear();
        this.clearMemoryCaches();
        void this.controller.stop();
        if (prevScope) {
          void this.localCache.clearScope(prevScope);
        }
      }
    });

    this.controller.onEvent((ev) => {
      if (ev.type === 'remote-push' && ev.data && typeof ev.data === 'object') {
        const push = ev.data as { deviceId: string; channel: string; payload: unknown };
        const changed = this.aggregator.applyRemotePush(push.deviceId, push.channel, push.payload);
        this.applyRemotePushToLocalCache(push.deviceId, push.channel, push.payload, changed);
        this.deviceConfigs.handleRemotePush(push.deviceId, push.channel, push.payload);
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
          this.aggregator.markExecutorOnline(snap.deviceId, connectable, {
            becameConnectable,
          });
          this.deviceConfigs.handleDevicePresence(snap.deviceId, connectable, becameConnectable);
          if (!connectable) {
            this.clearValidatedAnchorsForDevice(snap.deviceId);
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
                }
              : r,
          );
        }
      } else if (ev.type === 'link-closed' && ev.data && typeof ev.data === 'object') {
        const closedDeviceId = (ev.data as { deviceId?: unknown }).deviceId;
        if (typeof closedDeviceId === 'string' && closedDeviceId) {
          this.deviceConfigs.handleLinkClosed(closedDeviceId);
          this.clearValidatedAnchorsForDevice(closedDeviceId);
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

  private clearMemoryCaches(): void {
    this.hydratedStatuses.clear();
    this.cachedRunners = [];
    this.recentRenames.clear();
    this.runnerMetaMemCache.clear();
    this.runnerMetaLiveVersion.clear();
    this.deviceConfigs.clear();
    this.threadMessagesMemCache.clear();
    this.threadMessagesLiveVersion.clear();
    this.threadMessagesFetchSeq.clear();
    this.threadHistoryGeneration.clear();
    this.validatedOlderAnchors.clear();
    this.inFlightOlderRevalidations.clear();
    this.pendingOfflineRevalidations.clear();
    this.sessionModelPatchVersion.clear();
    this.sessionModelMutationSeq.clear();
    this.sessionModelFieldVersions.clear();
    this.activeThreadOps.clear();
    this.inFlightFetchCount.clear();
    this.inFlightPushedMessages.clear();
    this.lastPersistedSnapshotFp.clear();
    this.lastPersistedRunnerMetaFp.clear();
    this.lastPersistedThreadMessagesFp.clear();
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
      this.threadMessagesMemCache.delete(oldestKey);
      if (!this.activeThreadOps.has(oldestKey)) {
        this.threadMessagesLiveVersion.delete(oldestKey);
        this.threadMessagesFetchSeq.delete(oldestKey);
        this.threadHistoryGeneration.delete(oldestKey);
        this.lastPersistedThreadMessagesFp.delete(oldestKey);
      }
    }
  }

  private persistThreadMessagesIfChanged(
    scope: string,
    startGen: number,
    threadId: string,
    bounded: ThreadMessagesResponse,
  ): void {
    const nextFp = computeThreadMessagesFingerprint(bounded);
    const scheduleWrite = () => {
      this.localCache.scheduleThreadMessagesWrite(scope, threadId, bounded, undefined, (ok) => {
        if (
          ok &&
          this.scopeGeneration === startGen &&
          this.activeScope === scope &&
          this.threadMessagesMemCache.has(threadId)
        ) {
          this.lastPersistedThreadMessagesFp.set(threadId, nextFp);
        }
      });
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

  private async activateScope(scope: string | null): Promise<void> {
    if (scope === this.activeScope && (scope === null || this.hydrationPromise !== null)) {
      await this.hydrationPromise;
      return;
    }
    const prevScope = this.activeScope;
    if (prevScope && prevScope !== scope) {
      await this.localCache.flushPendingWrites(prevScope);
      this.aggregator.clear();
    }
    this.scopeGeneration += 1;
    const gen = this.scopeGeneration;
    this.activeScope = scope;
    this.clearMemoryCaches();
    if (!scope) {
      this.hydrationPromise = null;
      return;
    }
    const promise = this.hydrateFromLocalCache(scope, gen);
    this.hydrationPromise = promise;
    await promise;
  }

  private async hydrateFromLocalCache(scope: string, gen: number): Promise<void> {
    try {
      const [activeSnap, archivedSnap, allRunnerMeta] = await Promise.all([
        this.localCache.getThreadsSnapshot(scope, 'active'),
        this.localCache.getThreadsSnapshot(scope, 'archived'),
        this.localCache.getAllRunnerMeta(scope),
      ]);
      if (this.scopeGeneration !== gen || this.activeScope !== scope) return;

      let hydratedAny = false;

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

      for (const entry of allRunnerMeta) {
        if (entry.projectAliases || entry.recentWorkdirs || entry.buddies) {
          this.lastPersistedRunnerMetaFp.set(
            `${scope}::${entry.deviceId}::agg`,
            JSON.stringify({
              projectAliases: entry.projectAliases ?? null,
              recentWorkdirs: entry.recentWorkdirs ?? null,
              buddies: entry.buddies ?? [],
            }),
          );
        }
        if (entry.meta && !entry.meta.agentsLoadError) {
          this.lastPersistedRunnerMetaFp.set(
            `${scope}::${entry.deviceId}::modal`,
            JSON.stringify({
              result: entry.meta,
              preserveMetaWorkdirs: false,
              preserveMetaProviders: false,
              preserveMetaFavorites: false,
              preserveMetaPluginEngines: false,
            }),
          );
          if (
            !this.runnerMetaMemCache.has(entry.deviceId) &&
            (this.runnerMetaLiveVersion.get(entry.deviceId) ?? 0) === 0
          ) {
            this.runnerMetaMemCache.set(entry.deviceId, entry.meta);
            this.deviceConfigs.hydrateFromCache(entry.deviceId, entry.meta);
            hydratedAny = true;
          }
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
          const existing = mergedThreadsById.get(thread.id);
          if (!existing || (snap.savedAt === snapshotsNewestFirst[0]!.savedAt && thread.updatedAt > existing.updatedAt)) {
            mergedThreadsById.set(thread.id, thread);
          }
        }
      }
      const combinedThreads = [...mergedThreadsById.values()];
      const combinedBuddies = snapshotsNewestFirst.flatMap((s) => s.data.buddies ?? []);
      const newestWithRunners = snapshotsNewestFirst.find((s) => s.data.runners.length > 0);
      const hydratedRunnerNames = new Map<string, string>();
      for (const r of newestWithRunners?.data.runners ?? []) {
        if (r?.deviceId && r.name) hydratedRunnerNames.set(r.deviceId, r.name);
      }

      if (
        this.aggregator.hydrateFromCache({
          threads: combinedThreads,
          buddies: combinedBuddies,
          runnerNames: hydratedRunnerNames,
          runnerMeta: allRunnerMeta.map((rm) => ({
            deviceId: rm.deviceId,
            projectAliases: rm.projectAliases,
            recentWorkdirs: rm.recentWorkdirs,
            buddies: rm.buddies,
          })),
        })
      ) {
        hydratedAny = true;
      }

      if (this.cachedRunners.length === 0 && newestWithRunners) {
        // Require live presence/directory before offering any hydrated runner as online.
        this.cachedRunners = newestWithRunners.data.runners.map(hydrateOfflineRunner);
        hydratedAny = true;
      }

      if (hydratedAny || this.hydratedStatuses.size > 0) {
        this.emit({ type: 'cache-hydrated', data: { scope } });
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
        for (const field of ['agentKind', 'model', 'providerId', 'agentDeviceId', 'effort', 'fastMode'] as const) {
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

    const scope = this.activeScope;
    if (!scope) return;

    if (
      threadKey &&
      this.activeThreadOps.has(threadKey) &&
      (channel === 'local-db:messages:created' ||
        channel === 'local-db:messages:deleted' ||
        channel === 'local-db:sessions:activity' ||
        channel === 'maker:interaction-request' ||
        channel === 'maker:interaction-dismissed')
    ) {
      this.threadMessagesLiveVersion.set(
        threadKey,
        (this.threadMessagesLiveVersion.get(threadKey) ?? 0) + 1,
      );
    }

    if (channel === 'local-db:messages:deleted' && threadKey) {
      if (this.activeThreadOps.has(threadKey) || this.threadMessagesMemCache.has(threadKey)) {
        this.threadHistoryGeneration.set(
          threadKey,
          (this.threadHistoryGeneration.get(threadKey) ?? 0) + 1,
        );
      }
      this.validatedOlderAnchors.delete(threadKey);
      this.pendingOfflineRevalidations.delete(threadKey);
      void this.localCache.clearThreadHistoryPages(scope, threadKey);
      const deletedIds = extractDeletedMessageIds(p);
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
        if (!dupInBuf) {
          inFlightBuf.push(msg);
          if (inFlightBuf.length > DEFAULT_MAX_MESSAGES_PER_THREAD) {
            inFlightBuf.splice(0, inFlightBuf.length - DEFAULT_MAX_MESSAGES_PER_THREAD);
          }
        }
      }

      const existing = this.threadMessagesMemCache.get(threadKey);
      if (existing) {
        const prevList = unwrapMessages(existing.messages);
        const dup = prevList.some(
          (m) => (m.id && m.id === msg.id) || (m.clientId && m.clientId === msg.clientId),
        );
        if (!dup) {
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
    this.cacheInvalidationUnsub?.();
    this.cacheInvalidationUnsub = null;
    this.flushListenersDispose?.();
    this.flushListenersDispose = null;
    this.localCache.dispose();
  }

  onEvent(listener: (event: NaraRuntimeEvent) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private emit(event: NaraRuntimeEvent): void {
    for (const listener of [...this.listeners]) {
      try {
        listener(event);
      } catch {
        // isolate listener errors
      }
    }
  }

  async bootstrap(): Promise<AppStateResponse> {
    if (!this.initPromise) {
      this.initPromise = (async () => {
        this.isRestoringSession = true;
        this.invalidatedAllDuringRestore = false;
        this.invalidatedDuringRestore.clear();
        this.restoreInvalidationSnapshot = this.localCache.snapshotInvalidationState();
        try {
          await this.auth.restoreSession();
        } finally {
          this.isRestoringSession = false;
        }
        if (this.auth.getState().authenticated) {
          const restoredScope = this.getCurrentScope();
          if (this.wasRestoredScopeInvalidated(restoredScope)) {
            this.invalidatedAllDuringRestore = false;
            this.invalidatedDuringRestore.clear();
            this.restoreInvalidationSnapshot = null;
            this.tabLeader.dispose();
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
          const leadership = this.tabLeader.start();
          this.emit({ type: 'tab-leadership', data: leadership });
          if (leadership === 'leader') {
            void this.controller.start();
          }
          await this.activateScope(restoredScope);
        } else {
          this.restoreInvalidationSnapshot = null;
          this.invalidatedAllDuringRestore = false;
          this.invalidatedDuringRestore.clear();
        }
      })().catch((err) => {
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
    if (currentScope && currentScope !== this.activeScope) {
      await this.activateScope(currentScope);
    }
    return this.getStateSnapshot();
  }

  getTabLeadership(): TabLeadershipState {
    return this.tabLeader.getState();
  }

  claimTabLeadership(): void {
    this.tabLeader.start();
    this.tabLeader.claim();
  }

  getStateSnapshot(): AppStateResponse {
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

  async setRegion(region: AuthRegion): Promise<AppStateResponse> {
    if (this.activeScope) {
      await this.localCache.flushPendingWrites(this.activeScope);
    }
    this.scopeGeneration += 1;
    this.activeScope = null;
    this.hydrationPromise = null;
    this.aggregator.clear();
    this.clearMemoryCaches();
    await this.controller.stop();
    await this.auth.setRegion(region);
    if (this.auth.getState().authenticated) {
      if (this.tabLeader.getState() === 'leader') {
        void this.controller.start();
      }
      await this.activateScope(this.getCurrentScope());
    }
    return this.getStateSnapshot();
  }

  getProviders(): Promise<ProviderConfig> {
    return this.auth.getProviders();
  }

  startSocial(provider: SocialProvider): Promise<PendingSsoLogin> {
    return this.auth.startSocialLogin(provider);
  }

  discoverSso(org: string): Promise<SsoDiscovery> {
    return this.auth.discoverSso(org);
  }

  startSso(org: string, connectionId?: string): Promise<PendingSsoLogin> {
    return this.auth.startSsoLogin({ org, connectionId });
  }

  getSsoStatus(loginId: string): PendingSsoLogin {
    const pending = this.auth.getPendingLogin(loginId);
    if (!pending) throw new Error('登录会话已过期');
    return pending;
  }

  requestCode(kind: 'email' | 'phone', identifier: string, captchaToken?: string): Promise<void> {
    return this.auth.requestVerificationCode(kind, identifier, captchaToken);
  }

  verifyCode(kind: 'email' | 'phone', identifier: string, code: string): Promise<PendingSsoLogin> {
    return this.auth.verifyLoginCode(kind, identifier, code);
  }

  selectAccount(loginId: string, accountId: string): Promise<PendingSsoLogin> {
    return this.auth.selectAccount(loginId, accountId);
  }

  requestSsoCode(loginId: string): Promise<void> {
    return this.auth.requestSsoVerificationCode(loginId);
  }

  verifySsoCode(loginId: string, code: string): Promise<PendingSsoLogin> {
    return this.auth.verifySsoCode(loginId, code);
  }

  async logout(): Promise<void> {
    const prevScope = this.activeScope ?? this.getCurrentScope();
    this.scopeGeneration += 1;
    this.activeScope = null;
    this.hydrationPromise = null;
    this.aggregator.clear();
    this.clearMemoryCaches();
    if (prevScope) {
      await this.localCache.clearScope(prevScope);
    }
    await this.auth.logout();
  }

  getCachedThreads(status: ThreadsSnapshotStatus = 'active'): ThreadsResponse | null {
    return this.buildCachedThreadsSnapshot(status);
  }

  peekCachedThreadMessages(threadId: string): ThreadMessagesResponse | null {
    const cached = this.threadMessagesMemCache.get(threadId);
    if (!cached) return null;
    // Touch both in-memory and IndexedDB LRU order so offline/standby views stay fresh.
    this.setMemThreadMessages(threadId, cached);
    if (this.activeScope) {
      void this.localCache.touchThreadAccess(this.activeScope, threadId);
    }
    return cached;
  }

  async getCachedThreadMessages(threadId: string): Promise<ThreadMessagesResponse | null> {
    const mem = this.peekCachedThreadMessages(threadId);
    if (mem) return mem;

    const scope = this.activeScope ?? this.getCurrentScope();
    if (!scope) return null;
    const startGen = this.scopeGeneration;
    this.beginThreadOp(threadId);
    const startVer = this.threadMessagesLiveVersion.get(threadId) ?? 0;

    try {
      const entry = await this.localCache.getThreadMessages(scope, threadId);
      if (!entry) return null;
      // SWR non-clobbering guard: discard if account/region changed or fresher network/push data arrived.
      if (this.scopeGeneration !== startGen || this.activeScope !== scope) return null;
      if ((this.threadMessagesLiveVersion.get(threadId) ?? 0) !== startVer) return null;
      if (this.threadMessagesMemCache.has(threadId)) {
        return this.threadMessagesMemCache.get(threadId) ?? null;
      }
      const sanitized = boundThreadMessagesResponse(entry.data, DEFAULT_MAX_MESSAGES_PER_THREAD);
      this.setMemThreadMessages(threadId, sanitized);
      this.lastPersistedThreadMessagesFp.set(
        threadId,
        computeThreadMessagesFingerprint(sanitized),
      );
      return sanitized;
    } finally {
      if (this.scopeGeneration === startGen) {
        this.endThreadOp(threadId);
      }
    }
  }

  peekCachedRunnerMeta(deviceId: string): RunnerMetaResponse | null {
    return this.deviceConfigs.peekMeta(deviceId) ?? this.runnerMetaMemCache.get(deviceId) ?? null;
  }

  getDeviceConfigSnapshot(deviceId: string): DeviceConfigSnapshot | null {
    return this.deviceConfigs.getSnapshot(deviceId);
  }

  retainDeviceConfig(deviceId: string): () => void {
    if (deviceId) {
      void this.controller.subscribe?.(deviceId, ['sessions'])?.catch(() => undefined);
    }
    return this.deviceConfigs.retainDevice(deviceId);
  }

  refreshRunnerPluginsForPicker(deviceId: string): Promise<void> {
    if (deviceId) {
      void this.controller.subscribe?.(deviceId, ['sessions'])?.catch(() => undefined);
    }
    return this.deviceConfigs.refreshPluginsForPicker(deviceId);
  }

  refreshRunnerPluginsIfStale(deviceId: string, maxAgeMs?: number): Promise<void> {
    if (deviceId) {
      void this.controller.subscribe?.(deviceId, ['sessions'])?.catch(() => undefined);
    }
    return this.deviceConfigs.refreshPluginsIfStale(deviceId, maxAgeMs);
  }

  peekCachedRunnerWorkdirs(deviceId: string): string[] | null {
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
    return this.deviceConfigs.refreshWorkdirs(deviceId);
  }

  async getCachedRunnerMeta(deviceId: string): Promise<RunnerMetaResponse | null> {
    const scope = this.activeScope ?? this.getCurrentScope();
    if (!scope) return this.peekCachedRunnerMeta(deviceId);
    const startGen = this.scopeGeneration;

    const entry = await this.localCache.getRunnerMeta(scope, deviceId);
    if (this.scopeGeneration !== startGen || this.activeScope !== scope) return null;
    if (entry?.meta && !entry.meta.agentsLoadError) {
      // Backfill only unconfirmed domains so an early live workdir read never blocks
      // hydrating previously cached providers, favorites, plugins, or remote catalogs.
      this.deviceConfigs.hydrateFromCache(deviceId, entry.meta);
      const merged = this.deviceConfigs.peekMeta(deviceId) ?? entry.meta;
      this.runnerMetaMemCache.set(deviceId, merged);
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

  async listThreads(
    status: 'active' | 'archived' = 'active',
    limit = 80,
    executorId?: string | null,
    force = false,
  ): Promise<ThreadsResponse> {
    const startGen = this.scopeGeneration;
    const startScope = this.activeScope ?? this.getCurrentScope();
    const startRenameEpoch = this.renameEpoch;
    const startModelSeqByThread = new Map(this.sessionModelMutationSeq);
    const {
      response: rawRes,
      authoritativeRunnerIds,
      hasAuthoritativeUpdate,
    } = await this.aggregator.syncAllDetailed({ status, limitPerRunner: limit, executorId, force });
    if (this.scopeGeneration === startGen && authoritativeRunnerIds.length > 0) {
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
        ? this.applyRecentRenamesToThreadsResponse(rawRes, startRenameEpoch, executorId)
        : rawRes;
    if (startScope && this.scopeGeneration === startGen && this.activeScope === startScope && !executorId) {
      this.cachedRunners = res.runners.map((r) => ({ ...r }));
      if (hasAuthoritativeUpdate) {
        this.hydratedStatuses.add(status);
        const snapFpKey = `${startScope}::${status}`;
        const snapFp = computeThreadsSnapshotFingerprint(res);
        if (this.lastPersistedSnapshotFp.get(snapFpKey) !== snapFp) {
          void this.localCache.putThreadsSnapshot(startScope, status, res).then((ok) => {
            if (ok && this.scopeGeneration === startGen && this.activeScope === startScope) {
              this.lastPersistedSnapshotFp.set(snapFpKey, snapFp);
            }
          });
        }
        for (const deviceId of authoritativeRunnerIds) {
          const exported = this.aggregator.exportRunnerMeta(deviceId);
          if (
            exported.projectAliases === undefined &&
            exported.recentWorkdirs === undefined &&
            exported.buddies === undefined
          ) {
            continue;
          }
          const metaFpKey = `${startScope}::${deviceId}::agg`;
          const metaFp = JSON.stringify({
            projectAliases: exported.projectAliases ?? null,
            recentWorkdirs: exported.recentWorkdirs ?? null,
            buddies: exported.buddies ?? null,
          });
          if (this.lastPersistedRunnerMetaFp.get(metaFpKey) !== metaFp) {
            void this.localCache.putRunnerMeta(startScope, deviceId, exported).then((ok) => {
              if (ok && this.scopeGeneration === startGen && this.activeScope === startScope) {
                this.lastPersistedRunnerMetaFp.set(metaFpKey, metaFp);
              }
            });
          }
        }
      }
    }
    return { ...res, authoritative: hasAuthoritativeUpdate };
  }

  async createThread(
    payload: CreateThreadPayload,
  ): Promise<{ threadId: string | null; executorId: string; sessionId: string }> {
    const executorId = payload.executorId.trim();
    if (!executorId) throw new Error('请选择要运行任务的设备');
    const workingDir = payload.workingDir?.trim() ?? '';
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
    const created = (await this.controller.invoke<Record<string, unknown>>(executorId, 'maker:create-session', [
      createPayload,
    ])) as Record<string, unknown>;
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
      await this.controller.subscribe(executorId, ['sessions', `session:${sessionId}` as Topic]).catch(() => undefined);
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
        clientId: payload.clientId,
      });
      const invokeOpts = {
        ...(attachments.length > 0 ? { timeoutMs: attachmentInvokeTimeoutMs(attachments) } : {}),
        beforeDispatch: () => assertNotStopped(createdThread.threadId, createdThread),
      };
      const cancelKey = `${createdThread.threadId}::${queued.clientId}`;
      const untrackPending = this.trackPendingEnqueue(createdThread.threadId, queued.clientId);
      try {
        await this.controller.invoke(
          executorId,
          'maker:input:enqueue',
          [sessionId, queued, { sendAtMs: Date.now() }],
          invokeOpts,
        );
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
    const parsed = parseThreadKey(threadId);
    if (!parsed) throw new Error('Invalid thread id');
    const { executorId, sessionId } = parsed;
    const startGen = this.scopeGeneration;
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
    const pageSize = Math.min(Math.max(1, limit), 100);
    const fetchLimit = pageSize < 100 ? pageSize + 1 : 100;
    const opts = { limit: fetchLimit };

    try {
      let sessionFetchFailed = false;
      const [messages, rawSession, pendingInteractions, inTurn] = await Promise.all([
        this.controller.invoke(executorId, 'local-db:messages:list', [sessionId, opts]),
        this.controller
          .invoke<Record<string, unknown> | null>(executorId, 'local-db:sessions:get', [sessionId])
          .catch(() => {
            sessionFetchFailed = true;
            return null;
          }),
        this.controller.invoke<ThreadMessagesResponse['pendingInteractions']>(executorId, 'maker:get-pending-interactions', [sessionId]).catch(() => []),
        this.controller.invoke<boolean>(executorId, 'maker:session-in-turn', [sessionId]).catch(() => false),
      ]);
      const prevCached = this.threadMessagesMemCache.get(threadId);
      const effectiveRawSession = sessionFetchFailed ? (prevCached?.session ?? null) : rawSession;
      const session = this.mergeNewerModelFieldsIntoSession(
        threadId,
        effectiveRawSession,
        startModelMutationSeq,
      );
      const { messages: baseList, hasMoreOlder } = resolvePagedMessages(messages, pageSize, fetchLimit);
      const midFlightPushes = this.inFlightPushedMessages.get(threadId) ?? [];
      const mergedList = [...baseList];
      for (const pushed of midFlightPushes) {
        const dup = mergedList.some(
          (m) => (m.id && m.id === pushed.id) || (m.clientId && m.clientId === pushed.clientId),
        );
        if (!dup) mergedList.push(pushed);
      }
      const liveResult: ThreadMessagesResponse = {
        threadId,
        executorId,
        sessionId,
        session,
        messages: mergedList,
        pendingInteractions,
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

        this.setMemThreadMessages(threadId, bounded);
        if (startScope && this.activeScope === startScope) {
          this.persistThreadMessagesIfChanged(startScope, startGen, threadId, bounded);
        }
      }
      return liveResult;
    } finally {
      if (this.scopeGeneration === startGen) {
        const rem = (this.inFlightFetchCount.get(threadId) ?? 0) - 1;
        if (rem <= 0) {
          this.inFlightFetchCount.delete(threadId);
          this.inFlightPushedMessages.delete(threadId);
        } else {
          this.inFlightFetchCount.set(threadId, rem);
        }
        this.endThreadOp(threadId);
      }
    }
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
      const remote = await this.fetchOlderRemotePage({
        executorId,
        sessionId,
        beforeId,
        beforeTs,
        beforeRowid,
        pageSize,
      });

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

    void this.fetchOlderRemotePage({
      executorId: params.executorId,
      sessionId: params.sessionId,
      beforeId: params.beforeId,
      beforeTs: params.beforeTs,
      beforeRowid: params.beforeRowid,
      pageSize: params.pageSize,
    })
      .then((remote) => {
        if (
          this.scopeGeneration !== params.startGen ||
          this.activeScope !== params.scope ||
          (this.threadHistoryGeneration.get(params.threadId) ?? 0) !== params.startHistoryGen ||
          remote.rejectedNewerThanCursor
        ) {
          return;
        }
        this.markOlderAnchorValidated(params.threadId, {
          scope: params.scope,
          executorId: params.executorId,
          sessionId: params.sessionId,
          beforeId: params.beforeId,
          beforeTs: params.beforeTs,
          beforeRowid: params.beforeRowid,
          pageSize: params.pageSize,
          clearedAt: params.clearedAt,
          cachedMessages: remote.messages,
          cachedHasMoreOlder: remote.hasMoreOlder,
        });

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
        const coveredCached =
          remote.hasMoreOlder && remoteOldestTs !== null
            ? params.cachedMessages.filter((m) => {
                if ((m.id && remoteIds.has(m.id)) || (m.clientId && remoteIds.has(m.clientId))) {
                  return true;
                }
                const ts = parseMessageTimestamp(m.createdAt);
                if (ts === null) return true;
                if (ts > remoteOldestTs) return true;
                if (
                  ts === remoteOldestTs &&
                  remoteOldestRowid !== null &&
                  typeof m.rowid === 'number' &&
                  Number.isFinite(m.rowid)
                ) {
                  return m.rowid >= remoteOldestRowid;
                }
                return false;
              })
            : params.cachedMessages;

        const coversAllCached = coveredCached.length === params.cachedMessages.length;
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

        void this.localCache.putOlderThreadHistoryPage(params.scope, params.threadId, {
          anchorId: params.beforeId,
          messages: remote.messages,
          reachedStart: !remote.hasMoreOlder,
          clearedAt: params.clearedAt,
        });

        const previousIds = coveredCached
          .map((m) => m.id || m.clientId || '')
          .filter((id) => Boolean(id));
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
    this.validatedOlderAnchors.delete(threadId);
    this.pendingOfflineRevalidations.delete(threadId);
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
      this.validatedOlderAnchors.delete(previousThreadId);
      this.pendingOfflineRevalidations.delete(previousThreadId);
      void this.localCache.flushPendingWrites(this.activeScope ?? undefined);
      const prevParsed = parseThreadKey(previousThreadId);
      if (prevParsed) {
        await this.controller
          .unsubscribe(prevParsed.executorId, [`session:${prevParsed.sessionId}` as Topic])
          .catch(() => undefined);
      }
    }
    // Force re-subscribe for explicit thread opens so the host replays any active
    // in-flight `SESSION_SYNC_CHANNEL` streaming snapshot.
    await this.controller.subscribe(
      parsed.executorId,
      ['sessions', `session:${parsed.sessionId}` as Topic],
      { force: true },
    );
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

  private async wasMessageAccepted(
    executorId: string,
    sessionId: string,
    clientId: string,
    opts?: { steer?: boolean },
  ): Promise<boolean> {
    if (!clientId) return false;
    if (opts?.steer) {
      return (await this.inspectSteerDelivery(executorId, sessionId, clientId)) === 'accepted';
    }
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
        return true;
      }
    } catch {
      // ignore reconciliation failure
    }
    return false;
  }

  async getThreadInputProjection(threadId: string): Promise<ThreadInputProjection | null> {
    const parsed = parseThreadKey(threadId);
    if (!parsed) throw new Error('Invalid thread id');
    const existing = this.inFlightProjectionFetches.get(threadId);
    if (existing) return existing;
    const promise = this.controller
      .invoke<unknown>(parsed.executorId, 'maker:input:get-projection', [parsed.sessionId])
      .then((raw) => normalizeInputProjection(raw))
      .catch(() => null)
      .finally(() => {
        if (this.inFlightProjectionFetches.get(threadId) === promise) {
          this.inFlightProjectionFetches.delete(threadId);
        }
      });
    this.inFlightProjectionFetches.set(threadId, promise);
    return promise;
  }

  async sendMessage(
    threadId: string,
    text: string,
    mode: 'send' | 'steer' | 'enqueue' = 'send',
    attachments: readonly NaraSerializedAttachment[] = [],
    opts?: { clientId?: string },
  ): Promise<ThreadInputProjection | null> {
    const parsed = parseThreadKey(threadId);
    if (!parsed) throw new Error('Invalid thread id');
    const trimmed = text.trim();
    const hasAttachments = attachments.length > 0;
    if (!trimmed && !hasAttachments) throw new Error('消息内容不能为空');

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
      return normalizeInputProjection(projection);
    } catch (err) {
      if (err && typeof err === 'object' && (err as { code?: unknown }).code === 'CANCELLED_BY_STOP') {
        this.cancelledEnqueueClientIds.delete(cancelKey);
        throw err;
      }
      if (this.cancelledEnqueueClientIds.delete(cancelKey)) {
        throw Object.assign(new Error('Message cancelled by Stop'), { code: 'CANCELLED_BY_STOP' });
      }
      if (
        isTimeoutInvokeError(err) &&
        (await this.wasMessageAccepted(parsed.executorId, parsed.sessionId, queued.clientId))
      ) {
        return null;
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
    return this.controller.uploadAttachment(deviceId, file, opts);
  }

  discardUploadedAttachment(attachment: { path: string }): Promise<void> {
    return this.controller.discardUploadedAttachment(attachment);
  }

  fetchRemoteMedia(
    deviceId: string,
    url: string,
    opts?: { thumbnail?: boolean; sha256?: string; signal?: AbortSignal },
  ): Promise<{ url: string; mimeType: string; size: number; revoke?: () => void }> {
    return this.controller.fetchRemoteMedia(deviceId, url, opts);
  }

  async abortThread(threadId: string): Promise<ThreadInputProjection | null> {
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
    return normalizeInputProjection(raw) ?? cancelledProjection;
  }

  async resumeThreadQueue(threadId: string): Promise<ThreadInputProjection | null> {
    const parsed = parseThreadKey(threadId);
    if (!parsed) throw new Error('Invalid thread id');
    const raw = await this.controller.invoke<unknown>(parsed.executorId, 'maker:input:resume', [
      parsed.sessionId,
    ]);
    return normalizeInputProjection(raw);
  }

  async retryThreadInputError(threadId: string): Promise<ThreadInputProjection | null> {
    const parsed = parseThreadKey(threadId);
    if (!parsed) throw new Error('Invalid thread id');
    const raw = await this.controller.invoke<unknown>(
      parsed.executorId,
      'maker:input:retry-last-error',
      [parsed.sessionId],
    );
    return normalizeInputProjection(raw);
  }

  async clearThreadInputError(threadId: string): Promise<ThreadInputProjection | null> {
    const parsed = parseThreadKey(threadId);
    if (!parsed) throw new Error('Invalid thread id');
    const raw = await this.controller.invoke<unknown>(parsed.executorId, 'maker:input:clear-error', [
      parsed.sessionId,
    ]);
    return normalizeInputProjection(raw);
  }

  async removeQueuedInput(threadId: string, clientId: string): Promise<ThreadInputProjection | null> {
    const parsed = parseThreadKey(threadId);
    if (!parsed) throw new Error('Invalid thread id');
    const raw = await this.controller.invoke<unknown>(parsed.executorId, 'maker:input:remove', [
      parsed.sessionId,
      clientId,
    ]);
    return normalizeInputProjection(raw);
  }

  async setQueuedInputEditLock(
    threadId: string,
    clientId: string,
    locked: boolean,
  ): Promise<ThreadInputProjection | null> {
    const parsed = parseThreadKey(threadId);
    if (!parsed) throw new Error('Invalid thread id');
    const raw = await this.controller.invoke<unknown>(
      parsed.executorId,
      'maker:input:set-edit-lock',
      [parsed.sessionId, clientId, locked],
    );
    return normalizeInputProjection(raw);
  }

  async updateQueuedInput(
    threadId: string,
    clientId: string,
    text: string,
    attachments: readonly NaraSerializedAttachment[] = [],
  ): Promise<{ updated: boolean; inputProjection: ThreadInputProjection | null }> {
    const parsed = parseThreadKey(threadId);
    if (!parsed) throw new Error('Invalid thread id');
    const trimmed = text.trim();
    const hasAttachments = attachments.length > 0;
    if (!trimmed && !hasAttachments) throw new Error('消息内容不能为空');
    const ctx = await this.hydrateQueuedContext(threadId, parsed.executorId, parsed.sessionId);
    const queued = buildQueuedMessagePayload({
      text: trimmed,
      attachments,
      clientId,
      ...ctx,
    });
    const invokeOpts = hasAttachments ? { timeoutMs: attachmentInvokeTimeoutMs(attachments) } : undefined;
    const updatedRaw = await this.controller.invoke<unknown>(
      parsed.executorId,
      'maker:input:update-content',
      [parsed.sessionId, clientId, queued],
      invokeOpts,
    );
    const updatedProjection = normalizeInputProjection(updatedRaw);
    const rowStillPending = Boolean(
      updatedProjection?.pendingQueue.some((entry) => entry.clientId === clientId),
    );
    const rowSteering = Boolean(
      updatedProjection?.steeringQueueClientIds?.includes(clientId),
    );
    if (updatedProjection && (!rowStillPending || rowSteering)) {
      void this.controller
        .invoke<unknown>(parsed.executorId, 'maker:input:set-edit-lock', [parsed.sessionId, clientId, false])
        .catch(() => undefined);
      return { updated: false, inputProjection: updatedProjection };
    }
    const unlockedRaw = await this.controller.invoke<unknown>(
      parsed.executorId,
      'maker:input:set-edit-lock',
      [parsed.sessionId, clientId, false],
    );
    return {
      updated: true,
      inputProjection: normalizeInputProjection(unlockedRaw) ?? updatedProjection,
    };
  }

  async steerQueuedInput(
    threadId: string,
    item: { clientId: string; text: string; files?: readonly NaraSerializedAttachment[] },
  ): Promise<{ steered: boolean; inputProjection: ThreadInputProjection | null }> {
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
      clientId: item.clientId,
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
  }

  async archiveThread(threadId: string, status: 'active' | 'archived' = 'archived'): Promise<void> {
    const parsed = parseThreadKey(threadId);
    if (!parsed) throw new Error('Invalid thread id');
    await this.controller.invoke(parsed.executorId, 'local-db:sessions:patch', [parsed.sessionId, { status }]);
  }

  async listRunners(): Promise<{ runners: RunnerDevice[] }> {
    const startGen = this.scopeGeneration;
    const startRenameEpoch = this.renameEpoch;
    const rawRunners = await this.controller.listDevices();
    if (this.scopeGeneration !== startGen) {
      throw Object.assign(new Error('Session changed'), { code: 'SESSION_CHANGED' });
    }
    const overrides = this.collectRenameOverrides(startRenameEpoch);
    if (overrides.size === 0) {
      return { runners: rawRunners };
    }
    const runners = rawRunners.map((r) => {
      const nextName = overrides.get(r.deviceId);
      return nextName ? { ...r, name: nextName } : r;
    });
    return { runners };
  }

  async renameRunner(deviceId: string, name: string): Promise<{ deviceId: string; name: string }> {
    if (this.getTabLeadership() !== 'leader') {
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
      const renamed = await this.controller.renameDevice(deviceId, name, assertScopeCurrent);
      assertScopeCurrent();
      applyLocalRename(renamed.deviceId, renamed.name);
      return renamed;
    } catch (error) {
      if (
        error &&
        typeof error === 'object' &&
        (error as { code?: unknown }).code === 'RENAME_PARTIAL' &&
        typeof (error as { appliedName?: unknown }).appliedName === 'string' &&
        id
      ) {
        applyLocalRename(id, (error as { appliedName: string }).appliedName);
      }
      throw error;
    } finally {
      if (id) this.inFlightRenames.delete(id);
    }
  }

  private persistRunnerMetaCache(
    startGen: number,
    startScope: string | null,
    deviceId: string,
    result: RunnerMetaResponse,
    preserve: {
      workdirs: boolean;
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
    const metaFpKey = `${startScope}::${deviceId}::modal`;
    const metaFp = JSON.stringify({
      result,
      preserveMetaWorkdirs: preserve.workdirs,
      preserveMetaAgents: preserve.agents,
      preserveMetaProviders: preserve.providers,
      preserveMetaFavorites: preserve.favorites,
      preserveMetaPluginEngines: preserve.pluginEngines,
      preserveMetaRemoteCatalogs: preserve.remoteCatalogs,
    });
    if (this.lastPersistedRunnerMetaFp.get(metaFpKey) !== metaFp) {
      void this.localCache
        .putRunnerMeta(startScope, deviceId, {
          meta: result,
          preserveMetaWorkdirs: preserve.workdirs,
          preserveMetaAgents: preserve.agents,
          preserveMetaProviders: preserve.providers,
          preserveMetaFavorites: preserve.favorites,
          preserveMetaPluginEngines: preserve.pluginEngines,
          preserveMetaRemoteCatalogs: preserve.remoteCatalogs,
        })
        .then((ok) => {
          if (ok && this.scopeGeneration === startGen && this.activeScope === startScope) {
            this.lastPersistedRunnerMetaFp.set(metaFpKey, metaFp);
          }
        });
    }
  }

  async getRunnerMeta(
    deviceId: string,
    opts?: { onlyStale?: boolean },
  ): Promise<RunnerMetaResponse> {
    if (deviceId) {
      void this.controller.subscribe?.(deviceId, ['sessions'])?.catch(() => undefined);
    }
    return this.deviceConfigs.loadPrimaryMeta(deviceId, opts);
  }

  async getRunnerRemoteCatalogs(deviceId: string): Promise<RunnerRemoteCatalogsResult> {
    return this.deviceConfigs.refreshRemoteCatalogs(deviceId);
  }

  async resolveInteraction(executorId: string, requestId: string, decision: unknown): Promise<void> {
    await this.controller.invoke(executorId, 'maker:resolve-interaction', [requestId, decision]);
  }

  async getThreadModelSwitchIntent(threadId: string): Promise<ThreadModelSwitchIntent | null> {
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
  }

  private recordSessionModelFields(
    threadId: string,
    patch: Record<string, unknown>,
    opts?: { fromHost?: boolean },
  ): void {
    const modelFields = ['agentKind', 'model', 'providerId', 'agentDeviceId', 'effort', 'fastMode'] as const;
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
    const modelFields = ['agentKind', 'model', 'providerId', 'agentDeviceId', 'effort', 'fastMode'] as const;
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
      const updated = { ...existing, session: nextSession };
      this.setMemThreadMessages(threadId, updated);
      const scope = this.activeScope;
      if (scope) {
        this.persistThreadMessagesIfChanged(scope, this.scopeGeneration, threadId, updated);
      }
    }
  }

  async switchThreadModel(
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
}

const hotGlobal = globalThis as { __naraBrowserRuntime?: BrowserNaraRuntime };
if (import.meta.hot && hotGlobal.__naraBrowserRuntime) {
  // Stop any previous HMR instance before starting a new one so two controllers
  // never fight over the same browser deviceId and trigger REPLACED reconnect storms.
  hotGlobal.__naraBrowserRuntime.dispose();
  hotGlobal.__naraBrowserRuntime.tabLeader.dispose();
  void hotGlobal.__naraBrowserRuntime.controller.stop();
}

export const browserRuntime = new BrowserNaraRuntime();

if (import.meta.hot) {
  hotGlobal.__naraBrowserRuntime = browserRuntime;
  import.meta.hot.dispose(() => {
    browserRuntime.dispose();
    browserRuntime.tabLeader.dispose();
    void browserRuntime.controller.stop();
  });
}
