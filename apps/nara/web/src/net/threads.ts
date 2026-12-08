/**
 * Browser-side thread aggregator: syncs threads from either a selected Cindy device
 * or all online remote-control-enabled devices into one flat, sorted list.
 */
import type { Topic } from '@cindy/device-link';
import { normalizeTaskTags, reconcileTaskTags, type TaskTag } from '@cindy/maker-shared';
import { taskSnoozeUntil } from '@cindy/maker-shared/live-task-priority';
import { isTeammateProjectPath } from '@cindy/maker-shared/teammate-project';
import { getDeviceListSnapshotMeta } from './browserController';
import type {
  BuddyProfile,
  OrcaRemoteLeadInfo,
  RunnerDevice,
  RunnerProjectOption,
  RunnerSyncError,
  ThreadTaskMove,
  ThreadWaitingOn,
  ThreadsResponse,
  UnifiedThread,
} from '../types';
import {
  makeBuddyKey,
  mergeBuddiesAcrossRunners,
  parseRemoteBots,
} from './buddies';
import {
  buildHostProjectKey,
  collapseWorktreeDir,
  extractProjectBasename,
  extractRecentWorkdirPaths,
  parseHostProjectAliases,
  projectComparisonKey,
  resolveRunnerProjectNames,
  toProjectAliasMap,
} from './projectNaming';
import type { CachedRunnerAliases } from './localCache';
import { sortThreadsByRecency } from '../threadFilters';
import { parseThreadTaskMove } from '../taskMoveRecord';
import { sideChatCreatedAtOf } from '../sideChatHistory';
import { isClearableUnreadActivity, nextUnreadAttention } from '../threadMarkRead';

export { collapseWorktreeDir, extractProjectBasename as extractProjectName };

export interface AggregatorRunnerMetaSnapshot {
  deviceId: string;
  projectAliases?: CachedRunnerAliases;
  recentWorkdirs?: readonly string[];
  buddies?: readonly BuddyProfile[];
}

export interface AggregatorCacheHydration {
  threads?: readonly UnifiedThread[];
  buddies?: readonly BuddyProfile[];
  runnerNames?: ReadonlyMap<string, string>;
  runnerMeta?: readonly AggregatorRunnerMetaSnapshot[];
}

export interface SyncAllDetailedResult {
  response: ThreadsResponse;
  /** Online runner IDs that returned an authoritative `sessions:list` in this sync. */
  authoritativeRunnerIds: string[];
  /** True when the sync received authoritative data (at least one runner synced, or all known runners are authoritatively offline with no errors). */
  hasAuthoritativeUpdate: boolean;
}

export interface ThreadControllerPort {
  listDevices(): Promise<RunnerDevice[]>;
  reconcileDevicesWithLivePresence?(
    devices: readonly RunnerDevice[],
    sinceEpoch: number,
  ): RunnerDevice[];
  hasNewerOnlinePresence?(deviceId: string, sinceEpoch: number): boolean;
  getLatestDirectorySnapshot?(): {
    seq?: number;
    runners: RunnerDevice[];
    directoryConfirmed: boolean;
    directoryComplete: boolean;
    presenceEpoch: number;
    suspendWakeEpoch?: number;
  } | null;
  getSuspendWakeEpoch?(): number;
  checkSuspendWake?(): number;
  getStatusSnapshot?(): { status: string };
  ensureLink(deviceId: string): Promise<unknown>;
  subscribe(deviceId: string, topics: Topic[]): Promise<void>;
  invoke<T = unknown>(deviceId: string, channel: string, args?: unknown[]): Promise<T>;
}

export function makeThreadKey(executorId: string, sessionId: string): string {
  return `${executorId}::${sessionId}`;
}

export function parseThreadKey(threadKey: string): { executorId: string; sessionId: string } | null {
  const idx = threadKey.indexOf('::');
  if (idx <= 0 || idx === threadKey.length - 2) return null;
  return {
    executorId: threadKey.slice(0, idx),
    sessionId: threadKey.slice(idx + 2),
  };
}

function asTimestamp(value: unknown, fallback = 0): number {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string') {
    const num = Number(value);
    if (Number.isFinite(num) && num > 0) return num;
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return fallback;
}

function extractSessionActivityTimestamp(row: Record<string, unknown>, fallback = 0): number {
  return asTimestamp(
    row.lastActivityAt ?? row.updatedAt ?? row.lastMessageAt ?? row.createdAt,
    fallback,
  );
}

function extractPreview(row: Record<string, unknown>): string | null {
  const candidates = [
    row.lastAssistantMessagePreview,
    row.lastMessagePreview,
    row.preview,
    row.summary,
    row.subtitle,
    row.lastMessageText,
  ];
  for (const item of candidates) {
    if (typeof item === 'string') {
      const cleaned = item.replace(/\s+/g, ' ').trim();
      if (cleaned) return cleaned.slice(0, 140);
    }
  }
  return null;
}

function isLegacyScheduleTitle(value: unknown): boolean {
  return typeof value === 'string' && value.startsWith('[Schedule] ');
}

function stripLegacySchedulePrefix(title: string): string {
  if (title.startsWith('[Schedule] ')) {
    const stripped = title.slice('[Schedule] '.length).trim();
    return stripped || title;
  }
  return title;
}

function isAutomationRow(row: Record<string, unknown>): boolean {
  const source = typeof row.source === 'string' ? row.source.toLowerCase().trim() : '';
  const companion =
    row.companion && typeof row.companion === 'object'
      ? (row.companion as Record<string, unknown>)
      : null;
  return (
    source === 'scheduler' ||
    source === 'schedule' ||
    source === 'routine' ||
    Boolean(companion?.routineId) ||
    isLegacyScheduleTitle(row.title)
  );
}

function resolveWaitingOn(row: Record<string, unknown>, needsYou: boolean): ThreadWaitingOn {
  if (needsYou) return 'user';
  const snoozedUntilMs = taskSnoozeUntil({
    snoozedUntil: typeof row.snoozedUntil === 'string' ? row.snoozedUntil : null,
    snoozedAt: typeof row.snoozedAt === 'string' ? row.snoozedAt : null,
    userSendAt: typeof row.userSendAt === 'string' ? row.userSendAt : null,
  });
  if (isAutomationRow(row) || snoozedUntilMs > Date.now()) {
    return 'schedule';
  }
  return 'none';
}

function unwrapArray(value: unknown): Record<string, unknown>[] {
  if (Array.isArray(value)) {
    return value.filter((x): x is Record<string, unknown> => Boolean(x && typeof x === 'object'));
  }
  if (value && typeof value === 'object') {
    const obj = value as Record<string, unknown>;
    const inner = obj.sessions ?? obj.items ?? obj.data;
    if (Array.isArray(inner)) {
      return inner.filter((x): x is Record<string, unknown> => Boolean(x && typeof x === 'object'));
    }
  }
  return [];
}

export function sortUnifiedThreads(threads: UnifiedThread[]): UnifiedThread[] {
  return sortThreadsByRecency(threads);
}

const RUNNER_BACKOFF_BASE_MS = 15_000;
const RUNNER_BACKOFF_MAX_MS = 120_000;
const META_CACHE_TTL_MS = 120_000;
const MAX_LIVE_PATCH_ENTRIES = 256;
const LIVE_PATCH_TTL_MS = 60_000;

export function parseOrcaRemoteLead(raw: unknown): OrcaRemoteLeadInfo | null {
  if (!raw) return null;
  let value = raw;
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed) return null;
    try {
      value = JSON.parse(trimmed);
    } catch {
      return null;
    }
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const obj = value as Record<string, unknown>;
  const leadDeviceId =
    typeof obj.leadDeviceId === 'string' && obj.leadDeviceId.trim()
      ? obj.leadDeviceId.trim()
      : null;
  const leadSessionId =
    typeof obj.leadSessionId === 'string' && obj.leadSessionId.trim()
      ? obj.leadSessionId.trim()
      : null;
  if (!leadDeviceId || !leadSessionId) return null;
  return {
    leadDeviceId,
    leadDeviceName:
      typeof obj.leadDeviceName === 'string' && obj.leadDeviceName.trim()
        ? obj.leadDeviceName.trim()
        : null,
    leadSessionId,
    leadTitle:
      typeof obj.leadTitle === 'string' && obj.leadTitle.trim() ? obj.leadTitle.trim() : null,
    workerLabel:
      typeof obj.workerLabel === 'string' && obj.workerLabel.trim()
        ? obj.workerLabel.trim()
        : null,
    releasedAt:
      typeof obj.releasedAt === 'number' && Number.isFinite(obj.releasedAt)
        ? obj.releasedAt
        : null,
  };
}

interface LiveSessionFieldPatch {
  title?: string;
  pinnedAt?: string | null;
  snoozedUntil?: string | null;
  snoozedAt?: string | null;
  userSendAt?: string | null;
  workingDir?: string | null;
  projectDir?: string | null;
  workspaceKind?: string | null;
  tags?: TaskTag[];
  orcaRole?: string | null;
  orcaLeadSessionId?: string | null;
  orcaRemoteLead?: OrcaRemoteLeadInfo | null;
  taskMove?: ThreadTaskMove | null;
}

interface LiveSessionPatch {
  deviceId: string;
  seq: number;
  activityAt: number | null;
  status: 'active' | 'archived' | 'deleted' | null;
  fields: LiveSessionFieldPatch;
  recordedAtMs: number;
}

interface RunnerBackoffEntry {
  executorName: string;
  failures: number;
  nextRetryAt: number;
  lastError: string;
  lastErrorCode?: string;
}

function extractErrorCode(error: unknown): string | undefined {
  if (!error || typeof error !== 'object') return undefined;
  const code = (error as { code?: unknown }).code;
  if (typeof code !== 'string') return undefined;
  const trimmed = code.trim();
  return trimmed ? trimmed : undefined;
}

interface RunnerMetaBackoffEntry {
  failures: number;
  nextRetryAt: number;
}

function isUnsupportedChannelError(error: unknown): boolean {
  const msg = error instanceof Error ? error.message : String(error ?? '');
  return /CHANNEL_NOT_ALLOWED|No handler|not supported|unsupported|not allowed|unknown channel/i.test(msg);
}

function isLocalControllerNotReadyError(error: unknown): boolean {
  if (error && typeof error === 'object' && (error as { code?: unknown }).code === 'CONTROLLER_NOT_STARTED') {
    return true;
  }
  const msg = error instanceof Error ? error.message : String(error ?? '');
  return /not connected to relay|远控客户端尚未启动|controller not started|remote client is not ready|relay not connected/i.test(msg);
}

const SUSPEND_INTERRUPTIBLE_CODES = new Set([
  'INVOKE_TIMEOUT',
  'TIMEOUT',
  'REQUEST_TIMEOUT',
  'AGENT_NET_REQUEST_TIMEOUT',
  'ABORTED',
  'LINK_NOT_OPEN',
  'PEER_RESET',
  'NOT_CONNECTED',
  'DEVICE_OFFLINE',
]);

function isSuspendInterruptibleSyncError(errorCode: string | undefined, message: string): boolean {
  const text = message.trim().toLowerCase();
  // Pre-write deadline expirations (`client.ts`, `listingReadCoalescer.ts`, `invokeScheduler.ts`,
  // `sessionRouting.ts`) report `code: 'BACKPRESSURE'` solely because the timer fired before
  // socket write/dispatch; when `suspendWakeEpoch` also advanced, the request expired while OS/iOS
  // froze JS, not from real send-queue saturation (e.g. `backlog is full` / `buffer is full` /
  // `queue is full` / `AGENT_NET_TRANSPORT_BACKPRESSURE`).
  const isPreWriteTimerExpiration =
    text.includes('expired before socket write') ||
    text.includes('expired before dispatch') ||
    text.includes('expired before session dispatch') ||
    text.includes('timed out before socket write');
  // Never mask explicit auth, permission, remote-disabled, protocol, or send-queue saturation failures
  // — even when wrapped inside an outer transport code such as `LINK_NOT_OPEN`.
  if (
    text.includes('access_revoked') ||
    text.includes('unauthorized') ||
    text.includes('forbidden') ||
    /\b(?:401|403)\b/.test(text) ||
    text.includes('remote_disabled') ||
    text.includes('remote control is disabled') ||
    text.includes('channel_not_allowed') ||
    (text.includes('backpressure') && !isPreWriteTimerExpiration) ||
    text.includes('agent_net_session_backlog') ||
    text.includes('agent_net_session_frame_too_large') ||
    text.includes('agent_net_session_frame_invalid') ||
    text.includes('payload_too_large') ||
    text.includes('version_mismatch')
  ) {
    return false;
  }
  const normalizedCode = (errorCode ?? '').trim().toUpperCase();
  if (normalizedCode) {
    if (normalizedCode === 'BACKPRESSURE') {
      return isPreWriteTimerExpiration;
    }
    return SUSPEND_INTERRUPTIBLE_CODES.has(normalizedCode);
  }
  if (isPreWriteTimerExpiration) {
    return true;
  }
  return (
    text.includes('timeout') ||
    text.includes('timed out') ||
    text.includes('no invoke-result within') ||
    text.includes('no link-accept within') ||
    text.includes('control link') ||
    text.includes('peer_reset') ||
    text.includes('peer reset') ||
    text.includes('not connected') ||
    text.includes('disconnect') ||
    text.includes('abort')
  );
}

export interface BrowserThreadAggregatorOptions {
  /** Shared single-flight alias reader (e.g. `DeviceConfigSyncStore.fetchProjectAliasesForSync`). */
  readProjectAliases?: (
    deviceId: string,
    opts: { force: boolean; platform?: string },
  ) => Promise<{ ok: boolean; snapshot: CachedRunnerAliases | null }>;
  /** Shared live alias peek so `skipMeta` passes still see fresher picker refreshes. */
  peekProjectAliases?: (deviceId: string) => CachedRunnerAliases | null;
}

export class BrowserThreadAggregator {
  private readonly cache = new Map<string, UnifiedThread>();
  private readonly buddyCache = new Map<string, BuddyProfile>();
  private readonly liveInteractions = new Map<string, Set<string>>();
  private readonly runnerBackoff = new Map<string, RunnerBackoffEntry>();
  private readonly runnerMetaBackoff = new Map<string, RunnerMetaBackoffEntry>();
  private readonly runnerMetaFreshUntil = new Map<string, number>();
  private readonly runnerMetaVersion = new Map<string, number>();
  private readonly lastConnectable = new Map<string, boolean>();
  private readonly runnerAliasesCache = new Map<string, ReturnType<typeof parseHostProjectAliases>>();
  private readonly runnerRecentWorkdirsCache = new Map<string, string[]>();
  private readonly liveSyncedStatuses = new Set<string>();
  private readonly liveSyncedAliasRunners = new Set<string>();
  private readonly liveSyncedWorkdirRunners = new Set<string>();
  private readonly liveSyncedBuddyRunners = new Set<string>();
  private readonly liveTouchedThreads = new Set<string>();
  private readonly liveSessionPatches = new Map<string, LiveSessionPatch>();
  private readonly inFlightRunnerSyncCounts = new Map<string, number>();
  private nextRunnerSyncSeq = 0;
  private runnerCooldownOverrideEpoch = 0;
  private readonly runnerAppliedSeqByLimit = new Map<string, Map<number, number>>();
  private readonly inFlightRunnerLimits = new Map<string, Map<number, number>>();
  private readonly runnerMaxSyncedLimit = new Map<string, number>();
  private readonly threadWriteSeq = new Map<string, number>();
  private readonly pendingForceRefreshKeys = new Map<string, number>();
  private readonly pendingGlobalForceByStatus = new Map<
    'active' | 'archived',
    { seq: number; appliedRunnerIds: Set<string> }
  >();
  private readonly lastForcedRunnerAttemptSeq = new Map<string, number>();
  private directorySnapshotSeq = 0;
  private lastDirectorySnapshot: {
    seq: number;
    runners: RunnerDevice[];
    directoryConfirmed: boolean;
    directoryComplete: boolean;
    presenceEpoch: number;
    suspendWakeEpoch: number;
  } | null = null;
  private patchPushSeq = 0;
  private generation = 0;
  private scopeGeneration = 0;
  private readonly generationChangeWaiters = new Set<() => void>();

  constructor(
    private readonly controller: ThreadControllerPort,
    private readonly nowFn: () => number = () => Date.now(),
    private readonly options?: BrowserThreadAggregatorOptions,
  ) {}

  private invalidateRunnerMeta(deviceId: string): void {
    this.runnerMetaVersion.set(deviceId, (this.runnerMetaVersion.get(deviceId) ?? 0) + 1);
    this.runnerMetaFreshUntil.delete(deviceId);
    this.runnerMetaBackoff.delete(deviceId);
  }

  private notifyGenerationChanged(): void {
    for (const notify of [...this.generationChangeWaiters]) {
      notify();
    }
  }

  cancelInFlightSyncs(): void {
    this.generation += 1;
    this.inFlightRunnerSyncCounts.clear();
    this.inFlightRunnerLimits.clear();
    this.notifyGenerationChanged();
  }

  private buildSupersededSyncResult(
    status: 'active' | 'archived',
    targetExecutorId: string | null,
    preserveSameScopeCache: boolean,
  ): SyncAllDetailedResult {
    const threads = preserveSameScopeCache ? this.getCachedSnapshot(status, targetExecutorId) : [];
    const buddies = preserveSameScopeCache
      ? mergeBuddiesAcrossRunners(
          [...this.buddyCache.values()].filter(
            (b) => !targetExecutorId || b.executorId === targetExecutorId,
          ),
        )
      : [];
    const runners = preserveSameScopeCache
      ? (this.lastDirectorySnapshot?.runners
          .filter((r) => !targetExecutorId || r.deviceId === targetExecutorId)
          .map((r) => ({ ...r })) ?? [])
      : [];
    return {
      response: {
        threads,
        buddies,
        counts: {
          total: threads.length,
          running: threads.filter((t) => t.running).length,
          needsYou: threads.filter((t) => t.needsYou).length,
        },
        runners,
        errors: [],
        unhealthyRunners: [],
        directoryConfirmed: false,
        directoryComplete: false,
        runnersUnresolved: true,
        cancelled: true,
        ...(!preserveSameScopeCache ? { cancelledByScopeReset: true } : {}),
      },
      authoritativeRunnerIds: [],
      hasAuthoritativeUpdate: false,
    };
  }

  clear(): void {
    this.generation += 1;
    this.scopeGeneration += 1;
    this.cache.clear();
    this.buddyCache.clear();
    this.liveInteractions.clear();
    this.runnerBackoff.clear();
    this.runnerMetaBackoff.clear();
    this.runnerMetaFreshUntil.clear();
    this.runnerMetaVersion.clear();
    this.lastConnectable.clear();
    this.runnerAliasesCache.clear();
    this.runnerRecentWorkdirsCache.clear();
    this.liveSyncedStatuses.clear();
    this.liveSyncedAliasRunners.clear();
    this.liveSyncedWorkdirRunners.clear();
    this.liveSyncedBuddyRunners.clear();
    this.liveTouchedThreads.clear();
    this.liveSessionPatches.clear();
    this.inFlightRunnerSyncCounts.clear();
    this.nextRunnerSyncSeq = 0;
    this.runnerCooldownOverrideEpoch = 0;
    this.runnerAppliedSeqByLimit.clear();
    this.inFlightRunnerLimits.clear();
    this.runnerMaxSyncedLimit.clear();
    this.threadWriteSeq.clear();
    this.pendingForceRefreshKeys.clear();
    this.pendingGlobalForceByStatus.clear();
    this.lastForcedRunnerAttemptSeq.clear();
    this.directorySnapshotSeq = 0;
    this.lastDirectorySnapshot = null;
    this.patchPushSeq = 0;
    this.notifyGenerationChanged();
  }

  private recordLivePatch(
    deviceId: string,
    key: string,
    update: {
      activityAt?: number | null;
      status?: 'active' | 'archived' | 'deleted' | null;
      fields?: LiveSessionFieldPatch;
    },
  ): void {
    const prev = this.liveSessionPatches.get(key);
    const nextStatus = update.status !== undefined ? update.status : (prev?.status ?? null);
    const nextActivityAt =
      nextStatus === 'deleted'
        ? null
        : Math.max(prev?.activityAt ?? 0, update.activityAt ?? 0) || null;
    const nextFields: LiveSessionFieldPatch =
      nextStatus === 'deleted'
        ? {}
        : {
            ...(prev?.fields ?? {}),
            ...(update.fields ?? {}),
          };
    this.liveSessionPatches.delete(key);
    this.liveSessionPatches.set(key, {
      deviceId,
      seq: ++this.patchPushSeq,
      activityAt: nextActivityAt,
      status: nextStatus,
      fields: nextFields,
      recordedAtMs: this.nowFn(),
    });
    while (this.liveSessionPatches.size > MAX_LIVE_PATCH_ENTRIES) {
      const oldestKey = this.liveSessionPatches.keys().next().value as string | undefined;
      if (!oldestKey) break;
      this.liveSessionPatches.delete(oldestKey);
    }
  }

  private hasPendingPatchForRunner(deviceId: string, now: number): boolean {
    for (const entry of this.liveSessionPatches.values()) {
      if (entry.deviceId === deviceId && now - entry.recordedAtMs < LIVE_PATCH_TTL_MS) {
        return true;
      }
    }
    return false;
  }

  private clearLivePatchesForRunner(deviceId: string): void {
    for (const [key, entry] of this.liveSessionPatches.entries()) {
      if (entry.deviceId === deviceId) {
        this.liveSessionPatches.delete(key);
      }
    }
  }

  private pruneLivePatchesForRunner(deviceId: string, completedSeq: number, now: number): void {
    for (const [key, entry] of this.liveSessionPatches.entries()) {
      if (
        (entry.deviceId === deviceId && entry.seq <= completedSeq) ||
        now - entry.recordedAtMs >= LIVE_PATCH_TTL_MS
      ) {
        this.liveSessionPatches.delete(key);
      }
    }
  }

  /**
   * Hydrates persisted IndexedDB data for instant 0ms rendering before live relay sync finishes.
   * Never clobbers threads/buddies/metadata already updated by a live sync or push, tracks
   * active vs archived and each metadata kind independently per runner, honors authoritative empty
   * Buddy rosters, clears stale approval/attention badges, and does NOT set `runnerMetaFreshUntil`.
   */
  hydrateFromCache(input: AggregatorCacheHydration): boolean {
    let hydrated = false;

    for (const thread of input.threads ?? []) {
      if (!thread?.id || !thread.executorId) continue;
      if (thread.isBuddyThread) {
        if (this.liveSyncedBuddyRunners.has(thread.executorId)) continue;
      } else if (this.liveSyncedStatuses.has(`${thread.executorId}::${thread.status}`)) {
        continue;
      }
      if (this.liveTouchedThreads.has(thread.id) || this.cache.has(thread.id)) continue;
      this.cache.set(thread.id, {
        ...thread,
        executorOnline: false,
        running: false,
        needsYou: false,
        unreadAttention: false,
        pendingInteractionCount: 0,
        waitingOn: thread.waitingOn === 'user' ? 'none' : thread.waitingOn,
      });
      hydrated = true;
    }

    const runnersWithPersistedBuddyRoster = new Set<string>();
    for (const rm of input.runnerMeta ?? []) {
      if (!rm?.deviceId) continue;
      if (Array.isArray(rm.buddies)) {
        runnersWithPersistedBuddyRoster.add(rm.deviceId);
      }
      const metaUntouched = (this.runnerMetaVersion.get(rm.deviceId) ?? 0) === 0;
      if (
        metaUntouched &&
        !this.liveSyncedAliasRunners.has(rm.deviceId) &&
        rm.projectAliases &&
        !this.runnerAliasesCache.has(rm.deviceId)
      ) {
        this.runnerAliasesCache.set(rm.deviceId, {
          platform: rm.projectAliases.platform || 'darwin',
          aliases: new Map(rm.projectAliases.aliases),
          icons: new Map(rm.projectAliases.icons ?? []),
        });
        hydrated = true;
      }
      if (
        metaUntouched &&
        !this.liveSyncedWorkdirRunners.has(rm.deviceId) &&
        Array.isArray(rm.recentWorkdirs) &&
        !this.runnerRecentWorkdirsCache.has(rm.deviceId)
      ) {
        this.runnerRecentWorkdirsCache.set(rm.deviceId, [...rm.recentWorkdirs]);
        hydrated = true;
      }
      if (!this.liveSyncedBuddyRunners.has(rm.deviceId)) {
        for (const buddy of rm.buddies ?? []) {
          if (!buddy?.executorId || !buddy.botId) continue;
          if (this.liveSyncedBuddyRunners.has(buddy.executorId)) continue;
          const bKey = makeBuddyKey(buddy.executorId, buddy.botId);
          if (this.buddyCache.has(bKey)) continue;
          this.buddyCache.set(bKey, {
            ...buddy,
            id: bKey,
            executorName: input.runnerNames?.get(buddy.executorId) ?? buddy.executorName,
            executorOnline: false,
            running: false,
            needsYou: false,
            sessionIds: [...buddy.sessionIds],
          });
          hydrated = true;
        }
      }
    }

    // Fallback: hydrate unmerged/single-runner buddies from snapshot ONLY for runners
    // that have no persisted buddy roster in `runnerMeta` (respecting authoritative empty `[]`).
    for (const buddy of input.buddies ?? []) {
      if (!buddy?.executorId || !buddy.botId) continue;
      if (this.liveSyncedBuddyRunners.has(buddy.executorId)) continue;
      if (runnersWithPersistedBuddyRoster.has(buddy.executorId)) continue;
      if (buddy.memberKeys && buddy.memberKeys.length > 1) continue;
      const bKey = makeBuddyKey(buddy.executorId, buddy.botId);
      if (this.buddyCache.has(bKey)) continue;
      this.buddyCache.set(bKey, {
        ...buddy,
        id: bKey,
        executorName: input.runnerNames?.get(buddy.executorId) ?? buddy.executorName,
        executorOnline: false,
        running: false,
        needsYou: false,
        sessionIds: [...buddy.sessionIds],
      });
      hydrated = true;
    }

    return hydrated;
  }

  hasCachedData(): boolean {
    return this.cache.size > 0 || this.buddyCache.size > 0;
  }

  getCachedBuddies(executorId?: string | null): BuddyProfile[] {
    return mergeBuddiesAcrossRunners(
      [...this.buddyCache.values()].filter((b) => !executorId || b.executorId === executorId),
    );
  }

  peekRunnerProjectAliases(deviceId: string): CachedRunnerAliases | null {
    const aliases = this.runnerAliasesCache.get(deviceId);
    if (!aliases) return null;
    return {
      platform: aliases.platform,
      aliases: [...aliases.aliases.entries()],
      ...(aliases.icons.size > 0 ? { icons: [...aliases.icons.entries()] } : {}),
    };
  }

  exportRunnerMeta(deviceId: string): {
    projectAliases?: CachedRunnerAliases;
    recentWorkdirs?: string[];
    buddies?: BuddyProfile[];
  } {
    const aliases = this.liveSyncedAliasRunners.has(deviceId)
      ? this.runnerAliasesCache.get(deviceId)
      : undefined;
    const recentWorkdirs = this.liveSyncedWorkdirRunners.has(deviceId)
      ? this.runnerRecentWorkdirsCache.get(deviceId)
      : undefined;
    const buddies = this.liveSyncedBuddyRunners.has(deviceId)
      ? [...this.buddyCache.values()]
          .filter((b) => b.executorId === deviceId)
          .map((b) => ({ ...b, sessionIds: [...b.sessionIds] }))
      : undefined;
    return {
      ...(aliases
        ? {
            projectAliases: {
              platform: aliases.platform,
              aliases: [...aliases.aliases.entries()],
              ...(aliases.icons.size > 0 ? { icons: [...aliases.icons.entries()] } : {}),
            },
          }
        : {}),
      ...(recentWorkdirs ? { recentWorkdirs: [...recentWorkdirs] } : {}),
      ...(buddies !== undefined ? { buddies } : {}),
    };
  }

  applyRemotePush(deviceId: string, channel: string, payload: unknown): boolean {
    const isTeammateResourceChanged =
      channel === 'maker:remote-resources:changed' &&
      Boolean(
        payload &&
          typeof payload === 'object' &&
          (payload as Record<string, unknown>).collectionId === 'teammates',
      );
    if (
      isTeammateResourceChanged ||
      channel === 'local-db:project-aliases:changed' ||
      channel === 'local-db:recent-workdirs:changed' ||
      channel === 'sidebar-settings:project-aliases-changed' ||
      channel.startsWith('local-db:bots:')
    ) {
      this.invalidateRunnerMeta(deviceId);
      return true;
    }

    if (channel === 'local-db:task-tags:changed') {
      if (payload && typeof payload === 'object') {
        const catalog = normalizeTaskTags((payload as Record<string, unknown>).tags, 256);
        return this.applyRunnerTagCatalog(deviceId, catalog);
      }
      return false;
    }

    if (!payload || typeof payload !== 'object') return false;
    const p = payload as Record<string, unknown>;
    const sessionId = typeof p.sessionId === 'string' ? p.sessionId : null;

    if (channel === 'local-db:sessions:activity' && sessionId) {
      const key = makeThreadKey(deviceId, sessionId);
      const thread = this.cache.get(key);
      if (!thread) return false;
      const phase = typeof p.phase === 'string' ? p.phase : '';
      const needsInteraction =
        phase === 'needs-interaction' ||
        Boolean(p.attention) ||
        phase === 'waiting_approval' ||
        phase === 'waiting_input' ||
        phase === 'needs_input';
      thread.running = phase === 'running';
      thread.unreadAttention =
        (this.liveInteractions.get(key)?.size ?? 0) > 0
          ? false
          : nextUnreadAttention(
              thread.unreadAttention,
              phase,
              typeof p.attention === 'boolean' ? p.attention : undefined,
            );
      if (needsInteraction) {
        thread.needsYou = true;
        thread.waitingOn = 'user';
        thread.pendingInteractionCount = Math.max(1, thread.pendingInteractionCount);
      } else if (phase === 'running' || phase === 'completed' || phase === 'error') {
        const liveCount = this.liveInteractions.get(key)?.size ?? 0;
        thread.pendingInteractionCount = liveCount;
        thread.needsYou = liveCount > 0;
        if (!thread.needsYou && thread.waitingOn === 'user') {
          thread.waitingOn = 'none';
        }
      }
      this.liveTouchedThreads.add(key);
      return true;
    }

    if (channel === 'maker:interaction-request' && sessionId) {
      const req = p.request && typeof p.request === 'object' ? (p.request as Record<string, unknown>) : null;
      const reqId = typeof req?.requestId === 'string' ? req.requestId : null;
      const key = makeThreadKey(deviceId, sessionId);
      if (reqId) {
        let set = this.liveInteractions.get(key);
        if (!set) {
          set = new Set();
          this.liveInteractions.set(key, set);
        }
        set.add(reqId);
      }
      const thread = this.cache.get(key);
      if (thread) {
        thread.pendingInteractionCount = Math.max(1, this.liveInteractions.get(key)?.size ?? 1);
        thread.needsYou = true;
        thread.unreadAttention = false;
        thread.waitingOn = 'user';
        this.liveTouchedThreads.add(key);
        return true;
      }
      return false;
    }

    if (channel === 'maker:interaction-dismissed') {
      const reqId = typeof p.requestId === 'string' ? p.requestId : null;
      if (!reqId) return false;
      let changed = false;
      for (const [key, set] of this.liveInteractions.entries()) {
        if (set.delete(reqId)) {
          const thread = this.cache.get(key);
          if (thread) {
            thread.pendingInteractionCount = set.size;
            thread.needsYou = set.size > 0;
            if (!thread.needsYou && thread.waitingOn === 'user') {
              thread.waitingOn = 'none';
            }
            this.liveTouchedThreads.add(key);
            changed = true;
          }
        }
      }
      return changed;
    }

    if (channel === 'local-db:sessions:patched' && sessionId) {
      const key = makeThreadKey(deviceId, sessionId);
      const thread = this.cache.get(key);
      const patch = p.patch && typeof p.patch === 'object' ? (p.patch as Record<string, unknown>) : null;
      let changed = false;
      const patchStatus =
        patch?.status === 'deleted' || patch?.status === 'archived' || patch?.status === 'active'
          ? patch.status
          : null;
      const activityTs = patch ? asTimestamp(patch.lastActivityAt ?? patch.userSendAt, 0) : 0;
      const pushedFields: LiveSessionFieldPatch = {};
      if (patch) {
        if ('title' in patch && typeof patch.title === 'string') {
          pushedFields.title = patch.title.trim();
        }
        if ('pinnedAt' in patch) {
          pushedFields.pinnedAt =
            typeof patch.pinnedAt === 'string' && patch.pinnedAt.trim() ? patch.pinnedAt : null;
        }
        if ('snoozedUntil' in patch) {
          pushedFields.snoozedUntil =
            typeof patch.snoozedUntil === 'string' && patch.snoozedUntil.trim()
              ? patch.snoozedUntil
              : null;
        }
        if ('snoozedAt' in patch) {
          pushedFields.snoozedAt =
            typeof patch.snoozedAt === 'string' && patch.snoozedAt.trim() ? patch.snoozedAt : null;
        } else if ('snoozedUntil' in patch) {
          pushedFields.snoozedAt = pushedFields.snoozedUntil
            ? (thread?.snoozedAt ?? new Date(this.nowFn()).toISOString())
            : null;
        }
        if ('userSendAt' in patch) {
          pushedFields.userSendAt =
            typeof patch.userSendAt === 'string' && patch.userSendAt.trim()
              ? patch.userSendAt
              : typeof patch.userSendAt === 'number' && Number.isFinite(patch.userSendAt)
                ? new Date(patch.userSendAt).toISOString()
                : null;
        }
        if ('workspaceKind' in patch) {
          pushedFields.workspaceKind =
            typeof patch.workspaceKind === 'string' && patch.workspaceKind.trim()
              ? patch.workspaceKind.trim()
              : null;
        }
        if ('workingDir' in patch) {
          pushedFields.workingDir =
            typeof patch.workingDir === 'string' && patch.workingDir.trim()
              ? patch.workingDir.trim()
              : null;
        }
        if ('projectDir' in patch) {
          pushedFields.projectDir =
            typeof patch.projectDir === 'string' && patch.projectDir.trim()
              ? patch.projectDir.trim()
              : null;
        } else if (pushedFields.workspaceKind === 'dialogue') {
          pushedFields.projectDir = null;
        } else if ('workingDir' in patch) {
          pushedFields.projectDir = pushedFields.workingDir ?? null;
        }
        if ('tags' in patch) {
          pushedFields.tags = normalizeTaskTags(patch.tags);
        }
        if ('orcaRole' in patch) {
          pushedFields.orcaRole =
            typeof patch.orcaRole === 'string' && patch.orcaRole.trim()
              ? patch.orcaRole.trim()
              : null;
        }
        if ('orcaLeadSessionId' in patch) {
          pushedFields.orcaLeadSessionId =
            typeof patch.orcaLeadSessionId === 'string' && patch.orcaLeadSessionId.trim()
              ? patch.orcaLeadSessionId.trim()
              : null;
        }
        if ('orcaRemoteLead' in patch) {
          pushedFields.orcaRemoteLead = parseOrcaRemoteLead(patch.orcaRemoteLead);
        }
        if ('taskMove' in patch) {
          pushedFields.taskMove = parseThreadTaskMove(patch.taskMove);
        }
      }
      const hasPushedFields = Object.keys(pushedFields).length > 0;
      if (patchStatus !== null || activityTs > 0 || hasPushedFields) {
        this.recordLivePatch(deviceId, key, {
          ...(patchStatus !== null ? { status: patchStatus } : {}),
          ...(activityTs > 0 ? { activityAt: activityTs } : {}),
          ...(hasPushedFields ? { fields: pushedFields } : {}),
        });
      }
      if (patchStatus === 'deleted') {
        if (this.cache.delete(key)) {
          this.liveTouchedThreads.add(key);
          changed = true;
        }
        return changed;
      }
      if (patchStatus === 'archived' && thread && thread.status !== 'archived') {
        thread.status = 'archived';
        this.liveTouchedThreads.add(key);
        changed = true;
      } else if (patchStatus === 'active' && thread && thread.status !== 'active') {
        thread.status = 'active';
        this.liveTouchedThreads.add(key);
        changed = true;
      }
      if (thread && activityTs > 0) {
        thread.updatedAt = Math.max(thread.updatedAt, activityTs);
        this.liveTouchedThreads.add(key);
        changed = true;
      }
      if (thread && patch) {
        if ('agentKind' in patch) {
          const next = typeof patch.agentKind === 'string' && patch.agentKind.trim() ? patch.agentKind.trim() : null;
          if (thread.agentKind !== next) {
            thread.agentKind = next;
            this.liveTouchedThreads.add(key);
            changed = true;
          }
        }
        if ('model' in patch) {
          const next = typeof patch.model === 'string' && patch.model.trim() ? patch.model.trim() : null;
          if (thread.model !== next) {
            thread.model = next;
            this.liveTouchedThreads.add(key);
            changed = true;
          }
        }
        if ('providerId' in patch) {
          const next = typeof patch.providerId === 'string' && patch.providerId.trim() ? patch.providerId.trim() : null;
          if (thread.providerId !== next) {
            thread.providerId = next;
            this.liveTouchedThreads.add(key);
            changed = true;
          }
        }
        if ('agentDeviceId' in patch) {
          const next =
            typeof patch.agentDeviceId === 'string' && patch.agentDeviceId.trim()
              ? patch.agentDeviceId.trim()
              : null;
          if (thread.agentDeviceId !== next) {
            thread.agentDeviceId = next;
            this.liveTouchedThreads.add(key);
            changed = true;
          }
        }
        if ('effort' in patch) {
          const next = typeof patch.effort === 'string' && patch.effort.trim() ? patch.effort.trim() : null;
          if (thread.effort !== next) {
            thread.effort = next;
            this.liveTouchedThreads.add(key);
            changed = true;
          }
        }
        if ('fastMode' in patch) {
          const next =
            patch.fastMode === true || patch.fastMode === 'ultrafast' ? patch.fastMode : false;
          if (thread.fastMode !== next) {
            thread.fastMode = next;
            this.liveTouchedThreads.add(key);
            changed = true;
          }
        }
        if ('permissionMode' in patch) {
          const next =
            typeof patch.permissionMode === 'string' && patch.permissionMode.trim()
              ? patch.permissionMode.trim()
              : null;
          if ((thread.permissionMode ?? null) !== next) {
            thread.permissionMode = next;
            this.liveTouchedThreads.add(key);
            changed = true;
          }
        }
        if ('title' in patch && typeof patch.title === 'string') {
          const nextTitle = patch.title.trim();
          if (thread.title !== nextTitle) {
            thread.title = nextTitle;
            this.liveTouchedThreads.add(key);
            changed = true;
          }
        }
        if ('pinnedAt' in patch) {
          const nextPinnedAt =
            typeof patch.pinnedAt === 'string' && patch.pinnedAt.trim() ? patch.pinnedAt : null;
          const nextPinned = nextPinnedAt !== null;
          if (thread.pinnedAt !== nextPinnedAt || thread.pinned !== nextPinned) {
            thread.pinnedAt = nextPinnedAt;
            thread.pinned = nextPinned;
            this.liveTouchedThreads.add(key);
            changed = true;
          }
        }
        if ('snoozedUntil' in patch || 'snoozedAt' in patch || 'userSendAt' in patch) {
          const nextSnoozedUntil =
            'snoozedUntil' in patch
              ? typeof patch.snoozedUntil === 'string' && patch.snoozedUntil.trim()
                ? patch.snoozedUntil
                : null
              : (thread.snoozedUntil ?? null);
          const nextSnoozedAt =
            'snoozedAt' in patch
              ? typeof patch.snoozedAt === 'string' && patch.snoozedAt.trim()
                ? patch.snoozedAt
                : null
              : 'snoozedUntil' in patch
                ? nextSnoozedUntil
                  ? (thread.snoozedAt ?? new Date().toISOString())
                  : null
                : (thread.snoozedAt ?? null);
          const nextUserSendAt =
            'userSendAt' in patch
              ? typeof patch.userSendAt === 'string' && patch.userSendAt.trim()
                ? patch.userSendAt
                : typeof patch.userSendAt === 'number' && Number.isFinite(patch.userSendAt)
                  ? new Date(patch.userSendAt).toISOString()
                  : null
              : (thread.userSendAt ?? null);
          if (
            thread.snoozedUntil !== nextSnoozedUntil ||
            thread.snoozedAt !== nextSnoozedAt ||
            thread.userSendAt !== nextUserSendAt
          ) {
            thread.snoozedUntil = nextSnoozedUntil;
            thread.snoozedAt = nextSnoozedAt;
            thread.userSendAt = nextUserSendAt;
            thread.waitingOn = resolveWaitingOn(
              {
                source: thread.source,
                snoozedUntil: nextSnoozedUntil,
                snoozedAt: nextSnoozedAt,
                userSendAt: nextUserSendAt,
              },
              thread.needsYou,
            );
            this.liveTouchedThreads.add(key);
            changed = true;
          }
        }
        if ('workingDir' in patch || 'projectDir' in patch || 'workspaceKind' in patch) {
          if ('workspaceKind' in patch) {
            thread.workspaceKind =
              typeof patch.workspaceKind === 'string' && patch.workspaceKind.trim()
                ? patch.workspaceKind.trim()
                : null;
          }
          if ('workingDir' in patch) {
            thread.workingDir =
              typeof patch.workingDir === 'string' && patch.workingDir.trim()
                ? patch.workingDir.trim()
                : null;
          }
          const rawProjectDir =
            thread.workspaceKind === 'dialogue'
              ? null
              : ('projectDir' in patch
                  ? typeof patch.projectDir === 'string' && patch.projectDir.trim()
                    ? patch.projectDir.trim()
                    : null
                  : thread.projectDir) ?? thread.workingDir;
          thread.projectDir = collapseWorktreeDir(rawProjectDir);
          const aliases = this.runnerAliasesCache.get(deviceId);
          const compKey =
            thread.projectDir && aliases
              ? projectComparisonKey(
                  buildHostProjectKey(thread.projectDir, thread.remoteHostId ?? null),
                  aliases.platform,
                )
              : null;
          thread.projectName =
            (compKey && aliases ? aliases.aliases.get(compKey) : null) ??
            extractProjectBasename(thread.projectDir);
          thread.projectIcon = (compKey && aliases?.icons.get(compKey)) || null;
          this.liveTouchedThreads.add(key);
          changed = true;
        }
        if ('tags' in patch) {
          const nextTags = normalizeTaskTags(patch.tags);
          thread.tags = nextTags;
          this.liveTouchedThreads.add(key);
          changed = true;
        }
        if ('orcaRole' in patch) {
          const nextRole =
            typeof patch.orcaRole === 'string' && patch.orcaRole.trim()
              ? patch.orcaRole.trim()
              : null;
          if ((thread.orcaRole ?? null) !== nextRole) {
            thread.orcaRole = nextRole;
            this.liveTouchedThreads.add(key);
            changed = true;
          }
        }
        if ('orcaLeadSessionId' in patch) {
          const nextLeadId =
            typeof patch.orcaLeadSessionId === 'string' && patch.orcaLeadSessionId.trim()
              ? patch.orcaLeadSessionId.trim()
              : null;
          if ((thread.orcaLeadSessionId ?? null) !== nextLeadId) {
            thread.orcaLeadSessionId = nextLeadId;
            this.liveTouchedThreads.add(key);
            changed = true;
          }
        }
        if ('orcaRemoteLead' in patch) {
          thread.orcaRemoteLead = parseOrcaRemoteLead(patch.orcaRemoteLead);
          this.liveTouchedThreads.add(key);
          changed = true;
        }
        if ('taskMove' in patch) {
          thread.taskMove = parseThreadTaskMove(patch.taskMove);
          this.liveTouchedThreads.add(key);
          changed = true;
        }
      }
      return changed;
    }

    if (channel === 'local-db:messages:created' && sessionId) {
      const key = makeThreadKey(deviceId, sessionId);
      const thread = this.cache.get(key);
      const msg = p.message && typeof p.message === 'object' ? (p.message as Record<string, unknown>) : null;
      if (thread && msg && (msg.role === 'user' || msg.role === 'assistant') && typeof msg.content === 'string') {
        const cleaned = msg.content.replace(/\s+/g, ' ').trim();
        if (cleaned && !cleaned.startsWith('{') && !cleaned.startsWith('[')) {
          thread.preview = cleaned.slice(0, 140);
          this.liveTouchedThreads.add(key);
          return true;
        }
      }
    }

    return false;
  }

  /**
   * Expires backoff cooldowns for runners whose last failure matches the given error code (e.g.
   * `NOT_CONNECTED` when the compatibility relay recovers) while preserving the failure record
   * until a subsequent sync confirms recovery.
   */
  expireBackoffCooldownForErrorCode(
    errorCode: string,
    predicate?: (deviceId: string) => boolean,
  ): string[] {
    const normalized = errorCode.trim().toUpperCase();
    if (!normalized) return [];
    const now = this.nowFn();
    const expired: string[] = [];
    for (const [deviceId, entry] of this.runnerBackoff.entries()) {
      if (entry.nextRetryAt <= now) continue;
      if (predicate && !predicate(deviceId)) continue;
      const entryCode = entry.lastErrorCode?.trim().toUpperCase();
      const matchesNotConnectedFallback =
        normalized === 'NOT_CONNECTED' &&
        !entryCode &&
        isLocalControllerNotReadyError(new Error(entry.lastError));
      if (entryCode === normalized || matchesNotConnectedFallback) {
        entry.nextRetryAt = 0;
        expired.push(deviceId);
      }
    }
    if (expired.length > 0) {
      this.runnerCooldownOverrideEpoch += 1;
    }
    return expired;
  }

  markExecutorOnline(deviceId: string, online: boolean, opts?: { becameConnectable?: boolean }): void {
    const prevOnline = this.lastConnectable.get(deviceId);
    this.lastConnectable.set(deviceId, online);
    // Only clear backoff when a runner goes offline or genuinely transitions from
    // unreachable -> connectable. Busy-only presence updates must preserve active cooldowns.
    if (!online || opts?.becameConnectable === true || (prevOnline === false && online)) {
      this.runnerBackoff.delete(deviceId);
      this.invalidateRunnerMeta(deviceId);
      this.clearLivePatchesForRunner(deviceId);
    }
    for (const thread of this.cache.values()) {
      if (thread.executorId === deviceId) {
        thread.executorOnline = online;
        if (!online) thread.running = false;
      }
    }
    for (const buddy of this.buddyCache.values()) {
      if (buddy.executorId === deviceId) {
        buddy.executorOnline = online;
        if (!online) buddy.running = false;
      }
    }
  }

  getRunnerCooldownOverrideEpoch(): number {
    return this.runnerCooldownOverrideEpoch;
  }

  getCachedThread(threadId: string): UnifiedThread | undefined {
    return this.cache.get(threadId);
  }

  getCachedSnapshot(status: 'active' | 'archived' = 'active', executorId?: string | null): UnifiedThread[] {
    return sortUnifiedThreads(
      [...this.cache.values()].filter(
        (t) => (t.status === status || t.isBuddyThread) && (!executorId || t.executorId === executorId),
      ),
    );
  }

  async syncAll(opts: {
    status?: 'active' | 'archived';
    limitPerRunner?: number;
    executorId?: string | null;
    onlyRunnerIds?: readonly string[] | null;
    force?: boolean;
  } = {}): Promise<ThreadsResponse> {
    return (await this.syncAllDetailed(opts)).response;
  }

  syncAllDetailed(opts: {
    status?: 'active' | 'archived';
    limitPerRunner?: number;
    executorId?: string | null;
    onlyRunnerIds?: readonly string[] | null;
    force?: boolean;
  } = {}): Promise<SyncAllDetailedResult> {
    const status = opts.status === 'archived' ? 'archived' : 'active';
    const targetExecutorId = opts.executorId ?? null;
    const startGen = this.generation;
    const startScopeGen = this.scopeGeneration;
    return new Promise<SyncAllDetailedResult>((resolve, reject) => {
      let settled = false;
      const onGenerationChanged = () => {
        if (settled || this.generation === startGen) return;
        settled = true;
        this.generationChangeWaiters.delete(onGenerationChanged);
        resolve(
          this.buildSupersededSyncResult(
            status,
            targetExecutorId,
            this.scopeGeneration === startScopeGen,
          ),
        );
      };
      this.generationChangeWaiters.add(onGenerationChanged);
      this.syncAllDetailedInternal(opts, startGen, startScopeGen).then(
        (result) => {
          if (settled) return;
          settled = true;
          this.generationChangeWaiters.delete(onGenerationChanged);
          resolve(result);
        },
        (error) => {
          if (settled) return;
          settled = true;
          this.generationChangeWaiters.delete(onGenerationChanged);
          reject(error);
        },
      );
    });
  }

  private async syncAllDetailedInternal(
    opts: {
      status?: 'active' | 'archived';
      limitPerRunner?: number;
      executorId?: string | null;
      onlyRunnerIds?: readonly string[] | null;
      force?: boolean;
    },
    startGen: number,
    startScopeGen: number,
  ): Promise<SyncAllDetailedResult> {
    const status = opts.status === 'archived' ? 'archived' : 'active';
    const limitPerRunner = Math.min(Math.max(1, opts.limitPerRunner ?? 80), 200);
    const targetExecutorId = opts.executorId ?? null;
    const onlyRunnerSet =
      opts.onlyRunnerIds && opts.onlyRunnerIds.length > 0 ? new Set(opts.onlyRunnerIds) : null;
    const force = opts.force === true;
    const requestStartSeq = ++this.nextRunnerSyncSeq;
    const suspendEpochBeforeList =
      this.controller.checkSuspendWake?.() ?? this.controller.getSuspendWakeEpoch?.() ?? 0;

    let runners: RunnerDevice[];
    let directoryConfirmed: boolean;
    let directoryComplete: boolean;
    let listPresenceEpoch: number;

    const cachedDirectory = this.controller.getLatestDirectorySnapshot
      ? this.controller.getLatestDirectorySnapshot()
      : this.lastDirectorySnapshot;
    const cachedCoversAllTargets =
      onlyRunnerSet !== null &&
      cachedDirectory !== null &&
      cachedDirectory.directoryConfirmed &&
      cachedDirectory.directoryComplete &&
      cachedDirectory.runners.length > 0 &&
      [...onlyRunnerSet].every((id) => cachedDirectory.runners.some((r) => r.deviceId === id));
    if (onlyRunnerSet && cachedCoversAllTargets && cachedDirectory) {
      runners =
        this.controller.reconcileDevicesWithLivePresence?.(
          cachedDirectory.runners,
          cachedDirectory.presenceEpoch,
        ) ?? cachedDirectory.runners.map((r) => ({ ...r }));
      directoryConfirmed = cachedDirectory.directoryConfirmed;
      directoryComplete = cachedDirectory.directoryComplete;
      listPresenceEpoch = cachedDirectory.presenceEpoch;
    } else {
      const directorySeq = ++this.directorySnapshotSeq;
      try {
        runners = await this.controller.listDevices();
      } catch (error) {
        if (this.generation !== startGen) {
          return this.buildSupersededSyncResult(
            status,
            targetExecutorId,
            this.scopeGeneration === startScopeGen,
          );
        }
        throw error;
      }
      if (this.generation !== startGen) {
        return this.buildSupersededSyncResult(
          status,
          targetExecutorId,
          this.scopeGeneration === startScopeGen,
        );
      }
      const listMeta = getDeviceListSnapshotMeta(runners);
      directoryConfirmed = listMeta?.directoryConfirmed ?? true;
      directoryComplete = listMeta?.allDirectoriesConfirmed ?? directoryConfirmed;
      listPresenceEpoch = listMeta?.presenceEpoch ?? 0;
      const suspendEpochAfterList =
        this.controller.checkSuspendWake?.() ?? this.controller.getSuspendWakeEpoch?.() ?? 0;
      if (suspendEpochAfterList !== suspendEpochBeforeList) {
        // OS/browser sleep occurred while `listDevices()` was in flight. Preserve the pre-read
        // directory snapshot unless a separate confirmed directory read completed after
        // `cachedDirectory` was captured (including a confirmed empty roster), and avoid
        // launching runner polls into dying pre-sleep sockets whose post-wake teardown
        // (`LINK_NOT_OPEN`) would appear post-wake once per-runner `suspendEpochBeforeOp` baselines.
        const latestCachedDirectory = this.controller.getLatestDirectorySnapshot
          ? this.controller.getLatestDirectorySnapshot()
          : this.lastDirectorySnapshot;
        const currentReadSeq = this.controller.getLatestDirectorySnapshot
          ? listMeta?.seq
          : directorySeq;
        const supersededBySeparateRead =
          latestCachedDirectory !== null &&
          latestCachedDirectory.directoryConfirmed &&
          latestCachedDirectory.seq !== undefined &&
          latestCachedDirectory.seq !== currentReadSeq &&
          (cachedDirectory?.seq === undefined || latestCachedDirectory.seq > cachedDirectory.seq);
        const preservedDirectory = supersededBySeparateRead
          ? latestCachedDirectory
          : cachedDirectory &&
              (cachedDirectory.runners.length > 0 || cachedDirectory.directoryConfirmed)
            ? cachedDirectory
            : null;
        const preservedSourceRunners = preservedDirectory
          ? (() => {
              const base = preservedDirectory.runners.map((r) => ({ ...r }));
              if (supersededBySeparateRead && this.controller.hasNewerOnlinePresence) {
                const seen = new Set(base.map((r) => r.deviceId));
                for (const candidate of [
                  ...(cachedDirectory?.runners ?? []),
                  ...(this.lastDirectorySnapshot?.runners ?? []),
                ]) {
                  if (seen.has(candidate.deviceId)) continue;
                  if (
                    this.controller.hasNewerOnlinePresence(
                      candidate.deviceId,
                      preservedDirectory.presenceEpoch,
                    )
                  ) {
                    seen.add(candidate.deviceId);
                    base.push({ ...candidate, online: true, remoteControlEnabled: true });
                  }
                }
              }
              return base;
            })()
          : null;
        const preservedRunners =
          preservedDirectory && preservedSourceRunners
            ? (this.controller.reconcileDevicesWithLivePresence?.(
                preservedSourceRunners,
                preservedDirectory.presenceEpoch,
              ) ?? preservedSourceRunners)
            : [];
        const preservedById = new Map(preservedRunners.map((r) => [r.deviceId, r]));
        const confirmedInCurrentSuspendEpoch =
          supersededBySeparateRead &&
          preservedDirectory !== null &&
          preservedDirectory.directoryConfirmed &&
          (preservedDirectory.suspendWakeEpoch === undefined ||
            preservedDirectory.suspendWakeEpoch === suspendEpochAfterList);
        if (preservedDirectory && preservedDirectory.directoryConfirmed) {
          // Only infer absence-based offline cleanup from a separate complete directory confirmed
          // in the current post-wake suspend epoch AND without newer online presence for that runner.
          const missingMeansOffline =
            confirmedInCurrentSuspendEpoch && preservedDirectory.directoryComplete;
          const isAbsentOffline = (id: string): boolean =>
            missingMeansOffline &&
            !this.controller.hasNewerOnlinePresence?.(id, preservedDirectory.presenceEpoch);
          for (const id of [...this.runnerBackoff.keys()]) {
            const r = preservedById.get(id);
            if ((!r && isAbsentOffline(id)) || (r && (!r.online || !r.remoteControlEnabled))) {
              this.runnerBackoff.delete(id);
            }
          }
          for (const id of [...this.runnerMetaBackoff.keys()]) {
            const r = preservedById.get(id);
            if ((!r && isAbsentOffline(id)) || (r && (!r.online || !r.remoteControlEnabled))) {
              this.runnerMetaBackoff.delete(id);
            }
          }
          for (const id of [...this.runnerMetaFreshUntil.keys()]) {
            const r = preservedById.get(id);
            if ((!r && isAbsentOffline(id)) || (r && (!r.online || !r.remoteControlEnabled))) {
              this.runnerMetaFreshUntil.delete(id);
            }
          }
          for (const key of [...this.pendingForceRefreshKeys.keys()]) {
            const sep = key.lastIndexOf('::');
            const id = sep > 0 ? key.slice(0, sep) : key;
            const r = preservedById.get(id);
            if ((!r && isAbsentOffline(id)) || (r && (!r.online || !r.remoteControlEnabled))) {
              this.pendingForceRefreshKeys.delete(key);
            }
          }
          for (const thread of this.cache.values()) {
            const runner = preservedById.get(thread.executorId);
            if (runner) {
              thread.executorName = runner.name;
              thread.executorOnline = runner.online && runner.remoteControlEnabled;
              if (!thread.executorOnline) thread.running = false;
            } else if (isAbsentOffline(thread.executorId)) {
              thread.executorOnline = false;
              thread.running = false;
            }
          }
          for (const buddy of this.buddyCache.values()) {
            const runner = preservedById.get(buddy.executorId);
            if (runner) {
              buddy.executorName = runner.name;
              buddy.executorOnline = runner.online && runner.remoteControlEnabled;
              if (!buddy.executorOnline) buddy.running = false;
            } else if (isAbsentOffline(buddy.executorId)) {
              buddy.executorOnline = false;
              buddy.running = false;
            }
          }
        }
        const now = this.nowFn();
        const scopedOnlyRunnerIds = onlyRunnerSet
          ? [...onlyRunnerSet].filter((id) => !targetExecutorId || id === targetExecutorId)
          : null;
        const retryScopeRunnerIds =
          scopedOnlyRunnerIds ?? (targetExecutorId ? [targetExecutorId] : null);
        if (force) {
          const forceSeq = requestStartSeq;
          const forceRunnerIds = new Set<string>();
          let armedGlobalForce = false;
          if (scopedOnlyRunnerIds) {
            for (const id of scopedOnlyRunnerIds) {
              if ((this.lastForcedRunnerAttemptSeq.get(`${id}::${status}`) ?? 0) > forceSeq) {
                continue;
              }
              forceRunnerIds.add(id);
            }
          } else if (targetExecutorId) {
            if ((this.lastForcedRunnerAttemptSeq.get(`${targetExecutorId}::${status}`) ?? 0) <= forceSeq) {
              forceRunnerIds.add(targetExecutorId);
            }
          } else {
            const existingGlobal = this.pendingGlobalForceByStatus.get(status);
            if (!existingGlobal || existingGlobal.seq < forceSeq) {
              const appliedRunnerIds = new Set<string>();
              const statusSuffix = `::${status}`;
              for (const [key, attemptedSeq] of this.lastForcedRunnerAttemptSeq.entries()) {
                if (attemptedSeq > forceSeq && key.endsWith(statusSuffix)) {
                  appliedRunnerIds.add(key.slice(0, -statusSuffix.length));
                }
              }
              this.pendingGlobalForceByStatus.set(status, {
                seq: forceSeq,
                appliedRunnerIds,
              });
              armedGlobalForce = true;
            }
          }
          for (const id of forceRunnerIds) {
            const syncKey = `${id}::${status}`;
            this.pendingForceRefreshKeys.set(
              syncKey,
              Math.max(this.pendingForceRefreshKeys.get(syncKey) ?? 0, forceSeq),
            );
            this.runnerMetaFreshUntil.delete(id);
            this.runnerMetaBackoff.delete(id);
          }
          if (forceRunnerIds.size > 0 || armedGlobalForce) {
            this.runnerCooldownOverrideEpoch += 1;
          }
        }
        const unhealthyRunners: RunnerSyncError[] = [];
        for (const [id, existingBackoff] of this.runnerBackoff.entries()) {
          if (targetExecutorId && id !== targetExecutorId) continue;
          const runner = preservedById.get(id);
          unhealthyRunners.push({
            executorId: id,
            executorName: runner?.name ?? existingBackoff.executorName,
            error: existingBackoff.lastError,
            ...(existingBackoff.lastErrorCode ? { errorCode: existingBackoff.lastErrorCode } : {}),
            ...(now < existingBackoff.nextRetryAt ? { retryAt: existingBackoff.nextRetryAt } : {}),
          });
        }
        const threads = this.getCachedSnapshot(status, targetExecutorId);
        const buddies = mergeBuddiesAcrossRunners(
          [...this.buddyCache.values()].filter(
            (b) => !targetExecutorId || b.executorId === targetExecutorId,
          ),
        );
        const counts = {
          total: threads.length,
          running: threads.filter((t) => t.running).length,
          needsYou: threads.filter((t) => t.needsYou).length,
        };
        return {
          response: {
            threads,
            buddies,
            counts,
            runners: preservedRunners,
            errors: [],
            unhealthyRunners,
            directoryConfirmed:
              confirmedInCurrentSuspendEpoch && preservedDirectory
                ? preservedDirectory.directoryConfirmed
                : false,
            directoryComplete:
              confirmedInCurrentSuspendEpoch && preservedDirectory
                ? preservedDirectory.directoryComplete
                : false,
            ...(scopedOnlyRunnerIds === null || scopedOnlyRunnerIds.length > 0
              ? { interruptedBySuspend: true }
              : {}),
            ...(preservedDirectory === null ? { runnersUnresolved: true } : {}),
            ...(retryScopeRunnerIds && retryScopeRunnerIds.length > 0
              ? { interruptedRunnerIds: retryScopeRunnerIds }
              : {}),
          },
          authoritativeRunnerIds: [],
          hasAuthoritativeUpdate: false,
        };
      }
      if (
        this.generation === startGen &&
        (this.lastDirectorySnapshot === null || directorySeq >= this.lastDirectorySnapshot.seq)
      ) {
        if (directoryConfirmed) {
          this.lastDirectorySnapshot = {
            seq: directorySeq,
            runners: runners.map((r) => ({ ...r })),
            directoryConfirmed,
            directoryComplete,
            presenceEpoch: listPresenceEpoch,
            suspendWakeEpoch: suspendEpochAfterList,
          };
        } else if (this.lastDirectorySnapshot) {
          // A newer directory refresh failed outright: invalidate confirmation on the older
          // cached snapshot so targeted retries re-fetch instead of reporting stale completeness.
          this.lastDirectorySnapshot = {
            ...this.lastDirectorySnapshot,
            seq: directorySeq,
            directoryConfirmed: false,
            directoryComplete: false,
          };
        }
      }
    }
    if (this.generation !== startGen) {
      return this.buildSupersededSyncResult(
        status,
        targetExecutorId,
        this.scopeGeneration === startScopeGen,
      );
    }
    const runnerById = new Map(runners.map((r) => [r.deviceId, r]));
    // Whenever a directory read is incomplete (e.g. one of Device-Link / Agent-Net failed),
    // absence from the partial roster does not establish that an omitted runner is offline.
    const missingMeansOffline = directoryComplete;

    // Clear failure cooldown for runners that are now offline or removed
    for (const id of [...this.runnerBackoff.keys()]) {
      const r = runnerById.get(id);
      if ((!r && missingMeansOffline) || (r && (!r.online || !r.remoteControlEnabled))) {
        this.runnerBackoff.delete(id);
      }
    }
    for (const id of [...this.runnerMetaBackoff.keys()]) {
      const r = runnerById.get(id);
      if ((!r && missingMeansOffline) || (r && (!r.online || !r.remoteControlEnabled))) {
        this.runnerMetaBackoff.delete(id);
      }
    }
    for (const id of [...this.runnerMetaFreshUntil.keys()]) {
      const r = runnerById.get(id);
      if ((!r && missingMeansOffline) || (r && (!r.online || !r.remoteControlEnabled))) {
        this.runnerMetaFreshUntil.delete(id);
      }
    }
    for (const key of [...this.pendingForceRefreshKeys.keys()]) {
      const sep = key.lastIndexOf('::');
      const id = sep > 0 ? key.slice(0, sep) : key;
      const r = runnerById.get(id);
      if ((!r && directoryComplete) || (r && (!r.online || !r.remoteControlEnabled))) {
        this.pendingForceRefreshKeys.delete(key);
      }
    }

    for (const thread of this.cache.values()) {
      const runner = runnerById.get(thread.executorId);
      if (runner) {
        thread.executorName = runner.name;
        thread.executorOnline = runner.online && runner.remoteControlEnabled;
        if (!thread.executorOnline) thread.running = false;
      } else if (missingMeansOffline) {
        thread.executorOnline = false;
        thread.running = false;
      }
    }

    for (const buddy of this.buddyCache.values()) {
      const runner = runnerById.get(buddy.executorId);
      if (runner) {
        buddy.executorName = runner.name;
        buddy.executorOnline = runner.online && runner.remoteControlEnabled;
        if (!buddy.executorOnline) buddy.running = false;
      } else if (missingMeansOffline) {
        buddy.executorOnline = false;
        buddy.running = false;
      }
    }

    const eligibleRunners = runners.filter(
      (r) => r.online && r.remoteControlEnabled && (!targetExecutorId || r.deviceId === targetExecutorId),
    );
    const activeRunners = onlyRunnerSet
      ? eligibleRunners.filter((r) => onlyRunnerSet.has(r.deviceId))
      : eligibleRunners;
    const pendingGlobalForce = this.pendingGlobalForceByStatus.get(status);
    if (pendingGlobalForce) {
      for (const runner of activeRunners) {
        const syncKey = `${runner.deviceId}::${status}`;
        if (
          pendingGlobalForce.appliedRunnerIds.has(runner.deviceId) ||
          (this.lastForcedRunnerAttemptSeq.get(syncKey) ?? 0) > pendingGlobalForce.seq
        ) {
          pendingGlobalForce.appliedRunnerIds.add(runner.deviceId);
          continue;
        }
        pendingGlobalForce.appliedRunnerIds.add(runner.deviceId);
        this.pendingForceRefreshKeys.set(
          syncKey,
          Math.max(this.pendingForceRefreshKeys.get(syncKey) ?? 0, pendingGlobalForce.seq),
        );
        this.runnerMetaFreshUntil.delete(runner.deviceId);
        this.runnerMetaBackoff.delete(runner.deviceId);
      }
      if (!onlyRunnerSet && !targetExecutorId && directoryComplete) {
        this.pendingGlobalForceByStatus.delete(status);
      }
    }
    const errors: RunnerSyncError[] = [];
    const unhealthyRunners: RunnerSyncError[] = [];
    const authoritativeRunnerIds: string[] = [];
    const interruptedRunnerIds: string[] = [];
    const now = this.nowFn();

    const activeRunnerIds = new Set(activeRunners.map((r) => r.deviceId));
    if (onlyRunnerSet || !directoryComplete) {
      for (const [id, existingBackoff] of this.runnerBackoff.entries()) {
        if (activeRunnerIds.has(id)) continue;
        if (targetExecutorId && id !== targetExecutorId) continue;
        const runner = runnerById.get(id);
        // Preserve unresolved failures for runners not polled in this pass (skipped by
        // `onlyRunnerSet`, omitted by a partial directory, or past cooldown): none of these
        // establishes recovery.
        unhealthyRunners.push({
          executorId: id,
          executorName: runner?.name ?? existingBackoff.executorName,
          error: existingBackoff.lastError,
          ...(existingBackoff.lastErrorCode ? { errorCode: existingBackoff.lastErrorCode } : {}),
          ...(now < existingBackoff.nextRetryAt ? { retryAt: existingBackoff.nextRetryAt } : {}),
        });
      }
    }

    await Promise.all(
      activeRunners.map(async (runner) => {
        const syncKey = `${runner.deviceId}::${status}`;
        const effectiveForce = force || this.pendingForceRefreshKeys.has(syncKey);
        const existingBackoff = this.runnerBackoff.get(runner.deviceId);
        if (!effectiveForce && existingBackoff && now < existingBackoff.nextRetryAt) {
          unhealthyRunners.push({
            executorId: runner.deviceId,
            executorName: runner.name,
            error: existingBackoff.lastError,
            ...(existingBackoff.lastErrorCode ? { errorCode: existingBackoff.lastErrorCode } : {}),
            retryAt: existingBackoff.nextRetryAt,
          });
          return;
        }
        if (effectiveForce) {
          this.lastForcedRunnerAttemptSeq.set(
            syncKey,
            Math.max(this.lastForcedRunnerAttemptSeq.get(syncKey) ?? 0, requestStartSeq),
          );
        }
        let syncRegistered = false;
        let hadPriorInFlightSync = false;
        let patchSeqBeforeFetch = 0;
        const myRunnerSyncSeq = ++this.nextRunnerSyncSeq;
        // Reconcile at least the runner's previously cached page width (e.g. 200 after Show Older)
        // so later 80-row refreshes from another tab still prune deleted/archived rows cleanly
        // without truncating the wider page.
        const effectiveLimit = Math.max(limitPerRunner, this.runnerMaxSyncedLimit.get(syncKey) ?? 0);
        let activeLimits = this.inFlightRunnerLimits.get(syncKey);
        if (!activeLimits) {
          activeLimits = new Map();
          this.inFlightRunnerLimits.set(syncKey, activeLimits);
        }
        const hadWiderInFlightAtStart = [...activeLimits.values()].some(
          (otherLimit) => otherLimit > effectiveLimit,
        );
        activeLimits.set(myRunnerSyncSeq, effectiveLimit);
        // Only treat this read as superseded after a newer equal-or-wider read actually succeeds,
        // so a newer request that times out never discards a valid older response.
        const isSuperseded = (): boolean => {
          if (this.generation !== startGen) return true;
          const appliedLimits = this.runnerAppliedSeqByLimit.get(syncKey);
          if (appliedLimits) {
            for (const [otherLimit, otherAppliedSeq] of appliedLimits.entries()) {
              if (otherLimit >= effectiveLimit && otherAppliedSeq > myRunnerSyncSeq) {
                return true;
              }
            }
          }
          return false;
        };
        const hasWiderConcurrentRead = (): boolean => {
          if (hadWiderInFlightAtStart) return true;
          const inFlight = this.inFlightRunnerLimits.get(syncKey);
          if (inFlight) {
            for (const [otherSeq, otherLimit] of inFlight.entries()) {
              if (otherSeq !== myRunnerSyncSeq && otherLimit > effectiveLimit) {
                return true;
              }
            }
          }
          return false;
        };
        let suspendEpochBeforeOp =
          this.controller.checkSuspendWake?.() ?? this.controller.getSuspendWakeEpoch?.() ?? 0;
        try {
          await this.controller.ensureLink(runner.deviceId);
          if (isSuperseded()) {
            return;
          }
          // Re-baseline after link-open completes so a wake during `ensureLink()` does not
          // suppress a genuine post-wake timeout on the subsequent `sessions:list` request.
          suspendEpochBeforeOp =
            this.controller.checkSuspendWake?.() ?? this.controller.getSuspendWakeEpoch?.() ?? 0;
          const priorInFlight = this.inFlightRunnerSyncCounts.get(runner.deviceId) ?? 0;
          hadPriorInFlightSync = priorInFlight > 0;
          patchSeqBeforeFetch = this.patchPushSeq;
          const needsFreshList = effectiveForce || this.hasPendingPatchForRunner(runner.deviceId, now);
          this.inFlightRunnerSyncCounts.set(runner.deviceId, priorInFlight + 1);
          syncRegistered = true;

          const metaVersionBeforeFetch = this.runnerMetaVersion.get(runner.deviceId) ?? 0;
          const existingMetaBackoff = this.runnerMetaBackoff.get(runner.deviceId);
          const metaInCooldown = !effectiveForce && Boolean(existingMetaBackoff && now < existingMetaBackoff.nextRetryAt);
          const metaStillFresh = !effectiveForce && (this.runnerMetaFreshUntil.get(runner.deviceId) ?? 0) > now;
          const skipMeta = metaInCooldown || metaStillFresh;
          let metaTransientError = false;

          let aliasesFetchOk = false;
          let workdirsFetchOk = false;

          const fetchAliases = async (): Promise<ReturnType<typeof parseHostProjectAliases>> => {
            const fallbackCached =
              this.runnerAliasesCache.get(runner.deviceId) ??
              parseHostProjectAliases(null, runner.platform || 'darwin');
            if (skipMeta) {
              const sharedPeek = this.options?.peekProjectAliases?.(runner.deviceId);
              if (sharedPeek) {
                const parsed = toProjectAliasMap(sharedPeek, runner.platform || 'darwin');
                this.runnerAliasesCache.set(runner.deviceId, parsed);
                return parsed;
              }
              return fallbackCached;
            }
            if (this.options?.readProjectAliases) {
              const shared = await this.options.readProjectAliases(runner.deviceId, {
                force: effectiveForce,
                platform: runner.platform || 'darwin',
              });
              if (this.generation !== startGen) return fallbackCached;
              if (shared.ok && shared.snapshot) {
                const parsed = toProjectAliasMap(shared.snapshot, runner.platform || 'darwin');
                this.runnerAliasesCache.set(runner.deviceId, parsed);
                aliasesFetchOk = true;
                return parsed;
              }
              metaTransientError = true;
              const fallbackShared =
                shared.snapshot ?? this.options.peekProjectAliases?.(runner.deviceId) ?? null;
              if (fallbackShared) {
                const parsed = toProjectAliasMap(fallbackShared, runner.platform || 'darwin');
                this.runnerAliasesCache.set(runner.deviceId, parsed);
                return parsed;
              }
              return fallbackCached;
            }
            try {
              const res = await this.controller.invoke(runner.deviceId, 'sidebar-settings:get-project-aliases', []);
              if (this.generation !== startGen) return fallbackCached;
              const parsed = parseHostProjectAliases(res, runner.platform || 'darwin');
              this.runnerAliasesCache.set(runner.deviceId, parsed);
              aliasesFetchOk = true;
              return parsed;
            } catch (err) {
              if (this.generation !== startGen) return fallbackCached;
              // Only fall back to legacy channel when the host explicitly does not support the new one.
              // Transient timeouts preserve the last valid alias snapshot so project names do not flicker.
              if (isUnsupportedChannelError(err)) {
                try {
                  const legacy = await this.controller.invoke(runner.deviceId, 'local-db:project-aliases:list', []);
                  if (this.generation !== startGen) return fallbackCached;
                  const parsed = parseHostProjectAliases(legacy, runner.platform || 'darwin');
                  this.runnerAliasesCache.set(runner.deviceId, parsed);
                  aliasesFetchOk = true;
                  return parsed;
                } catch (legacyErr) {
                  if (!isUnsupportedChannelError(legacyErr)) {
                    metaTransientError = true;
                  }
                  return fallbackCached;
                }
              }
              metaTransientError = true;
              return fallbackCached;
            }
          };

          const fetchRecentWorkdirs = async (): Promise<string[]> => {
            const fallbackCached = this.runnerRecentWorkdirsCache.get(runner.deviceId) ?? [];
            if (skipMeta) return fallbackCached;
            try {
              const res = await this.controller.invoke(runner.deviceId, 'local-db:recent-workdirs:list', []);
              if (this.generation !== startGen) return fallbackCached;
              const dirs = extractRecentWorkdirPaths(res);
              this.runnerRecentWorkdirsCache.set(runner.deviceId, dirs);
              workdirsFetchOk = true;
              return dirs;
            } catch (err) {
              if (!isUnsupportedChannelError(err)) {
                metaTransientError = true;
              }
              return fallbackCached;
            }
          };

          const fetchBots = async (): Promise<{ ok: boolean; bots: ReturnType<typeof parseRemoteBots> }> => {
            if (skipMeta) return { ok: false, bots: [] };
            try {
              const res = await this.controller.invoke(runner.deviceId, 'local-db:bots:list', []);
              return { ok: true, bots: parseRemoteBots(res) };
            } catch (err) {
              if (!isUnsupportedChannelError(err)) {
                metaTransientError = true;
              }
              return { ok: false, bots: [] };
            }
          };

          const cachedBotIdBySession = new Map<string, string>();
          for (const cached of this.buddyCache.values()) {
            if (cached.executorId !== runner.deviceId) continue;
            if (cached.canonicalSessionId) cachedBotIdBySession.set(cached.canonicalSessionId, cached.botId);
            for (const sid of cached.sessionIds) {
              cachedBotIdBySession.set(sid, cached.botId);
            }
          }

          const fetchBuddySessionBatches = async (
            sessionIds: readonly string[],
          ): Promise<{ ok: boolean; rows: Record<string, unknown>[] }> => {
            if (sessionIds.length === 0) return { ok: true, rows: [] };
            const batchSize = 32;
            const chunks: string[][] = [];
            for (let i = 0; i < sessionIds.length; i += batchSize) {
              chunks.push(sessionIds.slice(i, i + batchSize));
            }
            const batchResults = await Promise.all(
              chunks.map((chunk) =>
                this.controller
                  .invoke(runner.deviceId, 'local-db:sessions:get-many', [chunk])
                  .then((res) => ({ ok: true as const, rows: unwrapArray(res) }))
                  .catch(() => ({ ok: false as const, rows: [] as Record<string, unknown>[] })),
              ),
            );
            const rows: Record<string, unknown>[] = [];
            for (const batch of batchResults) rows.push(...batch.rows);
            return { ok: batchResults.every((r) => r.ok), rows };
          };

          // Run `subscribe(['sessions'])` (and cached Buddy session refresh when metadata is fresh)
          // concurrently with `sessions:list` so sync avoids extra sequential cross-border RTTs.
          const prefetchCachedBuddyIds = metaStillFresh ? [...cachedBotIdBySession.keys()] : [];
          const listOptions = needsFreshList
            ? { includePinned: true, fresh: true }
            : { includePinned: true };
          const [, rawSessions, rawActive, parsedAliases, persistentDirs, botsResult, prefetchedBuddySessions] =
            await Promise.all([
              this.controller.subscribe(runner.deviceId, ['sessions']).catch(() => undefined),
              this.controller.invoke(runner.deviceId, 'local-db:sessions:list', [
                effectiveLimit,
                status,
                listOptions,
              ]),
              status === 'active'
                ? this.controller
                    .invoke(runner.deviceId, 'maker:list-active', [{ summary: true, snapshotVersion: 2 }])
                    .catch(() => [])
                : Promise.resolve([]),
              fetchAliases(),
              fetchRecentWorkdirs(),
              fetchBots(),
              prefetchCachedBuddyIds.length > 0
                ? fetchBuddySessionBatches(prefetchCachedBuddyIds)
                : Promise.resolve(null),
            ]);

          if (isSuperseded()) {
            return;
          }

          const activeBySession = new Map<
            string,
            { running: boolean; needsYou: boolean; unreadAttention: boolean; pendingCount: number }
          >();
          for (const row of unwrapArray(rawActive)) {
            const sid =
              (typeof row.sessionId === 'string' && row.sessionId) ||
              (typeof row.id === 'string' && row.id) ||
              null;
            if (!sid) continue;
            const phase = typeof row.activityPhase === 'string' ? row.activityPhase : '';
            const running = Boolean(row.isTurnRunning) || phase === 'running';
            const needsInteraction =
              phase === 'needs-interaction' ||
              Boolean(row.activityAttention) ||
              Boolean(row.hasPendingInteraction) ||
              Boolean(row.waitingForApproval) ||
              phase === 'waiting_approval' ||
              phase === 'waiting_input' ||
              phase === 'needs_input';
            const pendingCount =
              typeof row.pendingInteractionCount === 'number'
                ? Math.max(row.pendingInteractionCount, needsInteraction ? 1 : 0)
                : needsInteraction
                  ? 1
                  : 0;
            activeBySession.set(sid, {
              running,
              needsYou: pendingCount > 0 || needsInteraction,
              unreadAttention: isClearableUnreadActivity(
                running ? 'running' : phase,
                row.activityAttention === true && row.worktreeProvisioningStatus !== 'failed',
                Boolean(row.hasPendingInteraction) ||
                  Boolean(row.waitingForApproval) ||
                  (typeof row.pendingInteractionCount === 'number' && row.pendingInteractionCount > 0),
              ),
              pendingCount,
            });
          }

          const botsFetchOk = botsResult.ok;
          const remoteBots = botsResult.bots;
          const botIdBySession = new Map<string, string>(botsFetchOk ? [] : cachedBotIdBySession);
          for (const bot of remoteBots) {
            for (const sid of bot.sessionIds) {
              botIdBySession.set(sid, bot.botId);
            }
          }

          const sessionRows = unwrapArray(rawSessions);
          const existingSessionIds = new Set<string>();
          for (const row of sessionRows) {
            const sid =
              (typeof row.id === 'string' && row.id) ||
              (typeof row.sessionId === 'string' && row.sessionId) ||
              null;
            if (sid) existingSessionIds.add(sid);
          }

          // `local-db:sessions:list` intentionally excludes Buddy canonical/history/thread
          // sessions; hydrate them in bounded batches of 32 via `local-db:sessions:get-many`
          // so every Buddy conversation is discoverable and stays fresh in the Buddy sidebar.
          let fetchedBuddyRows = false;
          let buddySessionHydrationFailed = false;
          if (prefetchedBuddySessions) {
            fetchedBuddyRows = prefetchedBuddySessions.ok;
            if (!fetchedBuddyRows) {
              buddySessionHydrationFailed = true;
            }
            for (const row of prefetchedBuddySessions.rows) {
              const sid =
                (typeof row.id === 'string' && row.id) ||
                (typeof row.sessionId === 'string' && row.sessionId) ||
                null;
              if (!sid || existingSessionIds.has(sid)) continue;
              if (typeof row.status === 'string' && row.status === 'deleted') continue;
              existingSessionIds.add(sid);
              sessionRows.push(row);
            }
          } else {
            const missingBuddySessionIds = [...botIdBySession.keys()].filter(
              (sid) => !existingSessionIds.has(sid),
            );
            fetchedBuddyRows = botsFetchOk && missingBuddySessionIds.length === 0;
            if (missingBuddySessionIds.length > 0) {
              const hydrated = await fetchBuddySessionBatches(missingBuddySessionIds);
              if (isSuperseded()) {
                return;
              }
              fetchedBuddyRows = botsFetchOk && hydrated.ok;
              if (!fetchedBuddyRows) {
                buddySessionHydrationFailed = true;
              }
              for (const row of hydrated.rows) {
                const sid =
                  (typeof row.id === 'string' && row.id) ||
                  (typeof row.sessionId === 'string' && row.sessionId) ||
                  null;
                if (!sid || existingSessionIds.has(sid)) continue;
                if (typeof row.status === 'string' && row.status === 'deleted') continue;
                existingSessionIds.add(sid);
                sessionRows.push(row);
              }
            }
          }

          if (!skipMeta) {
            const invalidatedDuringFetch =
              (this.runnerMetaVersion.get(runner.deviceId) ?? 0) !== metaVersionBeforeFetch;
            if (invalidatedDuringFetch) {
              this.runnerMetaFreshUntil.delete(runner.deviceId);
            } else if (metaTransientError) {
              this.runnerMetaFreshUntil.delete(runner.deviceId);
              const prevMetaFailures = this.runnerMetaBackoff.get(runner.deviceId)?.failures ?? 0;
              const failures = prevMetaFailures + 1;
              const delayMs = Math.min(RUNNER_BACKOFF_BASE_MS * 2 ** (failures - 1), RUNNER_BACKOFF_MAX_MS);
              this.runnerMetaBackoff.set(runner.deviceId, {
                failures,
                nextRetryAt: this.nowFn() + delayMs,
              });
            } else {
              this.runnerMetaBackoff.delete(runner.deviceId);
              if (buddySessionHydrationFailed) {
                this.runnerMetaFreshUntil.delete(runner.deviceId);
              } else {
                this.runnerMetaFreshUntil.set(runner.deviceId, this.nowFn() + META_CACHE_TTL_MS);
              }
            }
          } else if (buddySessionHydrationFailed) {
            this.runnerMetaFreshUntil.delete(runner.deviceId);
          }

          const reconcileNow = this.nowFn();
          const isSoleRunnerSync = (this.inFlightRunnerSyncCounts.get(runner.deviceId) ?? 0) <= 1;
          const preparedSessions = sessionRows
            .map((row) => {
              const sid =
                (typeof row.id === 'string' && row.id) ||
                (typeof row.sessionId === 'string' && row.sessionId) ||
                null;
              if (!sid) return null;
              const key = makeThreadKey(runner.deviceId, sid);
              const prev = this.cache.get(key);
              const livePatch = this.liveSessionPatches.get(key);
              const livePatchActive =
                livePatch != null && reconcileNow - livePatch.recordedAtMs < LIVE_PATCH_TTL_MS;
              const mayPredatePatch =
                livePatchActive && (livePatch.seq > patchSeqBeforeFetch || hadPriorInFlightSync);
              if (mayPredatePatch && livePatch.status === 'deleted') return null;
              let updatedAt = extractSessionActivityTimestamp(row, prev?.updatedAt ?? 0);
              if (mayPredatePatch && livePatch.activityAt != null && updatedAt < livePatch.activityAt) {
                updatedAt = livePatch.activityAt;
              }
              const createdAt = asTimestamp(row.createdAt, prev?.createdAt ?? updatedAt);
              const workingDir =
                typeof row.workingDir === 'string' && row.workingDir.trim() ? row.workingDir.trim() : null;
              const companion =
                row.companion && typeof row.companion === 'object'
                  ? (row.companion as Record<string, unknown>)
                  : null;
              const companionId =
                (typeof companion?.id === 'string' && companion.id.trim()) ||
                botIdBySession.get(sid) ||
                null;
              const isBuddyThread =
                Boolean(companionId) ||
                (typeof row.source === 'string' && row.source.toLowerCase() === 'bot');
              const patchedStatus = mayPredatePatch ? livePatch.status : null;
              const patchedFields = mayPredatePatch ? livePatch.fields : null;
              if (!isBuddyThread && patchedStatus !== null && patchedStatus !== status) return null;
              const effectiveWorkingDir =
                patchedFields && 'workingDir' in patchedFields
                  ? (patchedFields.workingDir ?? null)
                  : workingDir;
              const workspaceKind =
                patchedFields && 'workspaceKind' in patchedFields
                  ? (patchedFields.workspaceKind ?? null)
                  : typeof row.workspaceKind === 'string' && row.workspaceKind.trim()
                    ? row.workspaceKind.trim()
                    : null;
              const rawProjectDir =
                workspaceKind === 'dialogue'
                  ? null
                  : patchedFields && 'projectDir' in patchedFields
                    ? (patchedFields.projectDir ?? null)
                    : (typeof row.projectDir === 'string' && row.projectDir.trim()) ||
                      (typeof companion?.taskProjectDir === 'string' && companion.taskProjectDir.trim()) ||
                      effectiveWorkingDir;
              const projectDir = collapseWorktreeDir(rawProjectDir);
              const remoteHostId =
                typeof row.remoteHostId === 'string' && row.remoteHostId.trim()
                  ? row.remoteHostId.trim()
                  : null;
              return {
                row,
                sid,
                key,
                prev,
                updatedAt,
                createdAt,
                workingDir: effectiveWorkingDir,
                projectDir,
                workspaceKind,
                remoteHostId,
                companionId,
                isBuddyThread,
                patchedStatus,
                patchedFields,
              };
            })
            .filter((item): item is NonNullable<typeof item> => item !== null);

          const projectNames = resolveRunnerProjectNames({
            platform: parsedAliases.platform,
            aliases: parsedAliases.aliases,
            persistentDirs,
            sessions: preparedSessions.map((s) => ({
              projectDir: s.projectDir,
              remoteHostId: s.remoteHostId,
              createdAt: s.createdAt,
            })),
          });

          const seenIds = new Set<string>();
          const runnerThreads: UnifiedThread[] = [];
          for (const {
            row,
            sid,
            key,
            prev,
            updatedAt,
            createdAt,
            workingDir,
            projectDir,
            workspaceKind,
            remoteHostId,
            companionId,
            isBuddyThread,
            patchedStatus,
            patchedFields,
          } of preparedSessions) {
            seenIds.add(key);

            const activeMeta = activeBySession.get(sid);
            const liveCount = this.liveInteractions.get(key)?.size ?? 0;
            const pendingInteractionCount = Math.max(activeMeta?.pendingCount ?? 0, liveCount);
            const compKey = projectDir
              ? projectComparisonKey(buildHostProjectKey(projectDir, remoteHostId), parsedAliases.platform)
              : null;
            const projectName =
              (compKey ? projectNames.get(compKey) : null) ?? extractProjectBasename(projectDir);
            const needsYou = pendingInteractionCount > 0 || Boolean(activeMeta?.needsYou);

            const rawTitle = typeof row.title === 'string' ? row.title.trim() : '';
            const automationThread = isAutomationRow(row);
            const effectiveTitle =
              patchedFields && patchedFields.title !== undefined
                ? patchedFields.title
                : automationThread
                  ? stripLegacySchedulePrefix(rawTitle)
                  : rawTitle;
            const effectivePinnedAt =
              patchedFields && 'pinnedAt' in patchedFields
                ? (patchedFields.pinnedAt ?? null)
                : typeof row.pinnedAt === 'string' && row.pinnedAt.trim()
                  ? row.pinnedAt
                  : null;
            const effectivePinned =
              patchedFields && 'pinnedAt' in patchedFields
                ? effectivePinnedAt !== null
                : Boolean(row.pinned ?? row.isPinned ?? row.pinnedAt);
            const effectiveSnoozedUntil =
              patchedFields && 'snoozedUntil' in patchedFields
                ? (patchedFields.snoozedUntil ?? null)
                : typeof row.snoozedUntil === 'string' && row.snoozedUntil.trim()
                  ? row.snoozedUntil
                  : null;
            const effectiveSnoozedAt =
              patchedFields && 'snoozedAt' in patchedFields
                ? (patchedFields.snoozedAt ?? null)
                : typeof row.snoozedAt === 'string' && row.snoozedAt.trim()
                  ? row.snoozedAt
                  : null;
            const effectiveUserSendAt =
              patchedFields && 'userSendAt' in patchedFields
                ? (patchedFields.userSendAt ?? null)
                : typeof row.userSendAt === 'string' && row.userSendAt.trim()
                  ? row.userSendAt
                  : typeof row.userSendAt === 'number' && Number.isFinite(row.userSendAt)
                    ? new Date(row.userSendAt).toISOString()
                    : null;
            const effectiveTags =
              patchedFields && patchedFields.tags !== undefined
                ? patchedFields.tags
                : 'tags' in row
                  ? normalizeTaskTags(row.tags)
                  : (prev?.tags ?? []);

            const thread: UnifiedThread = {
              id: key,
              sessionId: sid,
              executorId: runner.deviceId,
              executorName: runner.name,
              executorOnline: true,
              title: effectiveTitle,
              preview: extractPreview(row) ?? prev?.preview ?? null,
              workingDir,
              projectDir,
              projectName,
              projectIcon: (compKey && parsedAliases.icons.get(compKey)) || null,
              companionId,
              isBuddyThread,
              agentKind: typeof row.agentKind === 'string' && row.agentKind.trim() ? row.agentKind : null,
              model: typeof row.model === 'string' && row.model.trim() ? row.model : null,
              providerId:
                typeof row.providerId === 'string' && row.providerId.trim()
                  ? row.providerId.trim()
                  : null,
              agentDeviceId:
                typeof row.agentDeviceId === 'string' && row.agentDeviceId.trim()
                  ? row.agentDeviceId.trim()
                  : null,
              effort:
                typeof row.effort === 'string' && row.effort.trim() ? row.effort.trim() : null,
              fastMode:
                row.fastMode === true || row.fastMode === 'ultrafast' ? row.fastMode : false,
              permissionMode:
                typeof row.permissionMode === 'string' && row.permissionMode.trim()
                  ? row.permissionMode.trim()
                  : null,
              remoteHostId,
              source:
                typeof row.source === 'string' && row.source.trim() ? row.source.trim() : null,
              workspaceKind,
              orcaRole:
                patchedFields && patchedFields.orcaRole !== undefined
                  ? patchedFields.orcaRole
                  : typeof row.orcaRole === 'string' && row.orcaRole.trim()
                    ? row.orcaRole.trim()
                    : null,
              orcaLeadSessionId:
                patchedFields && patchedFields.orcaLeadSessionId !== undefined
                  ? patchedFields.orcaLeadSessionId
                  : typeof row.orcaLeadSessionId === 'string' && row.orcaLeadSessionId.trim()
                    ? row.orcaLeadSessionId.trim()
                    : null,
              orcaRemoteLead:
                patchedFields && patchedFields.orcaRemoteLead !== undefined
                  ? patchedFields.orcaRemoteLead
                  : 'orcaRemoteLead' in row
                    ? parseOrcaRemoteLead(row.orcaRemoteLead)
                    : (prev?.orcaRemoteLead ?? null),
              taskMove:
                patchedFields && patchedFields.taskMove !== undefined
                  ? patchedFields.taskMove
                  : parseThreadTaskMove(row.taskMove),
              sideChatPromoted: row.sideChatPromoted === true,
              sideChatCreatedAt: sideChatCreatedAtOf(row) ?? prev?.sideChatCreatedAt,
              ...(automationThread ? { isAutomationThread: true } : {}),
              status:
                patchedStatus === 'archived' || patchedStatus === 'active'
                  ? patchedStatus
                  : typeof row.status === 'string' && row.status === 'archived'
                    ? 'archived'
                    : isBuddyThread
                      ? 'active'
                      : status,
              pinned: effectivePinned,
              pinnedAt: effectivePinnedAt,
              snoozedUntil: effectiveSnoozedUntil,
              snoozedAt: effectiveSnoozedAt,
              userSendAt: effectiveUserSendAt,
              tags: effectiveTags,
              running: activeMeta?.running ?? false,
              needsYou,
              ...(activeMeta?.unreadAttention && liveCount === 0 ? { unreadAttention: true } : {}),
              waitingOn: resolveWaitingOn(
                {
                  ...row,
                  snoozedUntil: effectiveSnoozedUntil,
                  snoozedAt: effectiveSnoozedAt,
                  userSendAt: effectiveUserSendAt,
                },
                needsYou,
              ),
              pendingInteractionCount,
              createdAt,
              updatedAt,
            };
            const existingWriteSeq = this.threadWriteSeq.get(key) ?? 0;
            if (existingWriteSeq <= myRunnerSyncSeq) {
              this.cache.set(key, thread);
              this.threadWriteSeq.set(key, myRunnerSyncSeq);
              runnerThreads.push(thread);
            } else {
              runnerThreads.push(this.cache.get(key) ?? thread);
            }
          }

          const maxSyncedLimit = this.runnerMaxSyncedLimit.get(syncKey) ?? 0;
          this.runnerMaxSyncedLimit.set(syncKey, Math.max(maxSyncedLimit, effectiveLimit));
          let appliedLimits = this.runnerAppliedSeqByLimit.get(syncKey);
          if (!appliedLimits) {
            appliedLimits = new Map();
            this.runnerAppliedSeqByLimit.set(syncKey, appliedLimits);
          }
          appliedLimits.set(
            effectiveLimit,
            Math.max(appliedLimits.get(effectiveLimit) ?? 0, myRunnerSyncSeq),
          );
          const shouldPreservePatchedRow = (key: string): boolean => {
            const livePatch = this.liveSessionPatches.get(key);
            const mayPredatePatch =
              livePatch != null &&
              reconcileNow - livePatch.recordedAtMs < LIVE_PATCH_TTL_MS &&
              (livePatch.seq > patchSeqBeforeFetch || hadPriorInFlightSync);
            return (
              mayPredatePatch &&
              (livePatch.status === status ||
                (status === 'active' &&
                  livePatch.activityAt != null &&
                  livePatch.status !== 'archived' &&
                  livePatch.status !== 'deleted'))
            );
          };
          // Only prune ordinary rows beyond our query window when this read is at least as wide as
          // any previously cached page (or returned zero rows with no wider read in flight).
          // Buddy rows (fetched separately) and pinned rows (always appended beyond SQL LIMIT) are
          // always reconciled regardless of page size, recording removal seq so stale wide reads
          // cannot re-insert them.
          const canPruneOrdinaryRows =
            !hasWiderConcurrentRead() &&
            (effectiveLimit >= maxSyncedLimit || unwrapArray(rawSessions).length === 0);
          for (const [key, cached] of this.cache.entries()) {
            if (cached.executorId !== runner.deviceId || seenIds.has(key)) continue;
            if ((this.threadWriteSeq.get(key) ?? 0) > myRunnerSyncSeq) continue;
            if (shouldPreservePatchedRow(key)) continue;
            if (cached.isBuddyThread) {
              if (fetchedBuddyRows) {
                this.cache.delete(key);
                this.threadWriteSeq.set(key, myRunnerSyncSeq);
              }
            } else if (cached.status === status && (canPruneOrdinaryRows || cached.pinned)) {
              this.cache.delete(key);
              this.threadWriteSeq.set(key, myRunnerSyncSeq);
            }
          }
          if (!canPruneOrdinaryRows) {
            // Keep unpinned rows bounded at `Math.max(maxSyncedLimit, effectiveLimit)` when a
            // narrower read overlaps an in-flight wider read; pinned and live-patched rows sit outside cap.
            const retentionCap = Math.max(maxSyncedLimit, effectiveLimit);
            const overflowCandidates: UnifiedThread[] = [];
            for (const cached of this.cache.values()) {
              if (
                cached.executorId !== runner.deviceId ||
                cached.isBuddyThread ||
                cached.pinned ||
                cached.status !== status
              ) {
                continue;
              }
              overflowCandidates.push(cached);
            }
            if (overflowCandidates.length > retentionCap) {
              overflowCandidates.sort(
                (a, b) =>
                  Number(seenIds.has(b.id)) - Number(seenIds.has(a.id)) ||
                  b.updatedAt - a.updatedAt,
              );
              for (const evict of overflowCandidates.slice(retentionCap)) {
                if ((this.threadWriteSeq.get(evict.id) ?? 0) > myRunnerSyncSeq) continue;
                if (shouldPreservePatchedRow(evict.id)) continue;
                this.cache.delete(evict.id);
              }
            }
          }
          if (isSoleRunnerSync) {
            this.pruneLivePatchesForRunner(runner.deviceId, patchSeqBeforeFetch, reconcileNow);
          }

          // Reconcile Buddies for this runner (authoritative `local-db:bots:list` + fallback from companion sessions)
          const seenBuddyIds = new Set<string>();
          const byBotId = new Map<string, BuddyProfile>();
          if (!botsFetchOk) {
            // Preserve previously synced Buddy profiles (name, avatar, templateId, canonicalThreadId)
            // when `bots:list` fails transiently or metadata is in cooldown, refreshing live activity below.
            for (const cached of this.buddyCache.values()) {
              if (cached.executorId !== runner.deviceId) continue;
              seenBuddyIds.add(cached.id);
              byBotId.set(cached.botId, {
                ...cached,
                executorName: runner.name,
                executorOnline: true,
                sessionIds: [...cached.sessionIds],
                running: false,
                needsYou: false,
              });
            }
          }
          for (const bot of remoteBots) {
            const bKey = makeBuddyKey(runner.deviceId, bot.botId);
            seenBuddyIds.add(bKey);
            byBotId.set(bot.botId, {
              id: bKey,
              botId: bot.botId,
              templateId: bot.templateId,
              executorId: runner.deviceId,
              executorName: runner.name,
              executorOnline: true,
              name: bot.name,
              description: bot.description,
              avatar: bot.avatar,
              avatarColor: bot.avatarColor,
              status: bot.status,
              canonicalSessionId: bot.canonicalSessionId,
              canonicalThreadId: bot.canonicalSessionId
                ? makeThreadKey(runner.deviceId, bot.canonicalSessionId)
                : null,
              sessionIds: [...bot.sessionIds],
              lastActivityAt: 0,
              running: false,
              needsYou: false,
            });
          }

          // Attach activity metrics + synthesize fallback Buddy if sessions reference a companion not in rawBots
          const allRunnerCached = [...this.cache.values()].filter((t) => t.executorId === runner.deviceId);
          for (const t of allRunnerCached) {
            const bid = t.companionId ?? botIdBySession.get(t.sessionId) ?? null;
            if (!bid) continue;
            let profile = byBotId.get(bid);
            if (!profile) {
              const bKey = makeBuddyKey(runner.deviceId, bid);
              seenBuddyIds.add(bKey);
              profile = {
                id: bKey,
                botId: bid,
                executorId: runner.deviceId,
                executorName: runner.name,
                executorOnline: true,
                name: t.projectName?.replace(/^Buddy\s+/i, '').trim() || 'Buddy',
                description: null,
                avatar: null,
                avatarColor: null,
                status: 'active',
                canonicalSessionId: null,
                canonicalThreadId: null,
                sessionIds: [],
                lastActivityAt: 0,
                running: false,
                needsYou: false,
              };
              byBotId.set(bid, profile);
            }
            if (!profile.sessionIds.includes(t.sessionId)) {
              profile.sessionIds.push(t.sessionId);
            }
            if (t.updatedAt > profile.lastActivityAt) profile.lastActivityAt = t.updatedAt;
            if (t.running) profile.running = true;
            if (t.needsYou) profile.needsYou = true;
          }

          for (const profile of byBotId.values()) {
            this.buddyCache.set(profile.id, profile);
          }
          if (botsFetchOk) {
            for (const [bKey, cached] of this.buddyCache.entries()) {
              if (cached.executorId === runner.deviceId && !seenBuddyIds.has(bKey)) {
                this.buddyCache.delete(bKey);
              }
            }
          }
          this.runnerBackoff.delete(runner.deviceId);
          if (effectiveForce && (this.pendingForceRefreshKeys.get(syncKey) ?? 0) <= myRunnerSyncSeq) {
            this.pendingForceRefreshKeys.delete(syncKey);
          }
          this.liveSyncedStatuses.add(`${runner.deviceId}::${status}`);
          if (aliasesFetchOk) this.liveSyncedAliasRunners.add(runner.deviceId);
          if (workdirsFetchOk) this.liveSyncedWorkdirRunners.add(runner.deviceId);
          if (botsFetchOk) this.liveSyncedBuddyRunners.add(runner.deviceId);
          authoritativeRunnerIds.push(runner.deviceId);
          void runnerThreads;
        } catch (error) {
          if (isSuperseded()) {
            return;
          }
          const message = error instanceof Error ? error.message : String(error);
          const errorCode = extractErrorCode(error);
          if (isSuspendInterruptibleSyncError(errorCode, message)) {
            const suspendEpochAfter =
              this.controller.checkSuspendWake?.() ?? this.controller.getSuspendWakeEpoch?.() ?? 0;
            if (suspendEpochAfter !== suspendEpochBeforeOp) {
              // The local OS/browser slept or froze while this read-only sync was in flight
              // (expiring pre-sleep timers or invalidating stale links on wake). Do not poison
              // runner backoff or emit a false-positive sync error; callers schedule a targeted
              // post-wake refresh for only the interrupted runner(s) on the recovered connection.
              if (effectiveForce) {
                // An explicit forced refresh bypassed cooldown and requested fresh sessions/metadata;
                // carry that freshness requirement for this runner+status only (and expire its cooldown
                // while preserving `lastError`) so the follow-up pass retries freshly without forcing siblings.
                this.pendingForceRefreshKeys.set(
                  syncKey,
                  Math.max(this.pendingForceRefreshKeys.get(syncKey) ?? 0, myRunnerSyncSeq),
                );
                const priorBackoff = this.runnerBackoff.get(runner.deviceId);
                if (priorBackoff) {
                  priorBackoff.nextRetryAt = 0;
                }
                this.runnerMetaFreshUntil.delete(runner.deviceId);
                this.runnerMetaBackoff.delete(runner.deviceId);
                this.runnerCooldownOverrideEpoch += 1;
              }
              interruptedRunnerIds.push(runner.deviceId);
              return;
            }
          }
          if (effectiveForce && (this.pendingForceRefreshKeys.get(syncKey) ?? 0) <= myRunnerSyncSeq) {
            this.pendingForceRefreshKeys.delete(syncKey);
          }
          const isLocalPrimaryNotOnline =
            errorCode === 'CONTROLLER_NOT_STARTED' ||
            this.controller.getStatusSnapshot?.().status !== 'online';
          if (isLocalControllerNotReadyError(error) && isLocalPrimaryNotOnline) {
            // Local primary relay socket is still connecting/reconnecting — do not lock out remote
            // runners for 15s; let the upcoming `status:online` event sync them immediately.
            // When the primary controller is already online (e.g. Agent-Net online while the
            // compatibility legacy relay is stopped or unreachable), apply normal per-runner
            // backoff so `heartbeat:30s` does not emit an unbounded SYNC_NOT_CONNECTED loop.
            errors.push({
              executorId: runner.deviceId,
              executorName: runner.name,
              error: message,
              ...(errorCode ? { errorCode } : {}),
            });
            return;
          }
          const prevFailures = this.runnerBackoff.get(runner.deviceId)?.failures ?? 0;
          const failures = prevFailures + 1;
          const delayMs = Math.min(RUNNER_BACKOFF_BASE_MS * 2 ** (failures - 1), RUNNER_BACKOFF_MAX_MS);
          const retryAt = this.nowFn() + delayMs;
          this.runnerBackoff.set(runner.deviceId, {
            executorName: runner.name,
            failures,
            nextRetryAt: retryAt,
            lastError: message,
            ...(errorCode ? { lastErrorCode: errorCode } : {}),
          });
          const entry: RunnerSyncError = {
            executorId: runner.deviceId,
            executorName: runner.name,
            error: message,
            ...(errorCode ? { errorCode } : {}),
            retryAt,
          };
          errors.push(entry);
          unhealthyRunners.push(entry);
        } finally {
          if (this.generation === startGen) {
            const active = this.inFlightRunnerLimits.get(syncKey);
            if (active) {
              active.delete(myRunnerSyncSeq);
              if (active.size === 0) {
                this.inFlightRunnerLimits.delete(syncKey);
                // Retire write/deletion sequences for evicted tasks only once ALL status reads
                // (`active` and `archived`) for this runner have finished so an archived read
                // completing cannot expose an in-flight active wide read to stale reinsertion.
                const hasAnyRunnerReadInFlight =
                  this.inFlightRunnerLimits.has(`${runner.deviceId}::active`) ||
                  this.inFlightRunnerLimits.has(`${runner.deviceId}::archived`);
                if (!hasAnyRunnerReadInFlight) {
                  const keyPrefix = `${runner.deviceId}::`;
                  for (const seqKey of this.threadWriteSeq.keys()) {
                    if (seqKey.startsWith(keyPrefix) && !this.cache.has(seqKey)) {
                      this.threadWriteSeq.delete(seqKey);
                    }
                  }
                }
              }
            }
          }
          if (syncRegistered && this.generation === startGen) {
            const nextCount = (this.inFlightRunnerSyncCounts.get(runner.deviceId) ?? 1) - 1;
            if (nextCount <= 0) {
              this.inFlightRunnerSyncCounts.delete(runner.deviceId);
            } else {
              this.inFlightRunnerSyncCounts.set(runner.deviceId, nextCount);
            }
          }
        }
      }),
    );

    if (this.generation !== startGen) {
      return this.buildSupersededSyncResult(
        status,
        targetExecutorId,
        this.scopeGeneration === startScopeGen,
      );
    }

    const threads = this.getCachedSnapshot(status, targetExecutorId);
    const buddies = mergeBuddiesAcrossRunners(
      [...this.buddyCache.values()].filter((b) => !targetExecutorId || b.executorId === targetExecutorId),
    );
    const counts = {
      total: threads.length,
      running: threads.filter((t) => t.running).length,
      needsYou: threads.filter((t) => t.needsYou).length,
    };

    const hasAuthoritativeUpdate =
      authoritativeRunnerIds.length > 0 ||
      (!onlyRunnerSet &&
        activeRunners.length === 0 &&
        runners.length > 0 &&
        errors.length === 0 &&
        unhealthyRunners.length === 0);

    const latestRunners =
      this.controller.reconcileDevicesWithLivePresence?.(runners, listPresenceEpoch) ?? runners;

    return {
      response: {
        threads,
        buddies,
        counts,
        runners: latestRunners,
        errors,
        unhealthyRunners,
        directoryConfirmed,
        directoryComplete,
        ...(interruptedRunnerIds.length > 0
          ? { interruptedBySuspend: true, interruptedRunnerIds }
          : {}),
      },
      authoritativeRunnerIds,
      hasAuthoritativeUpdate,
    };
  }

  renameRunner(deviceId: string, name: string): void {
    for (const runner of this.lastDirectorySnapshot?.runners ?? []) {
      if (runner.deviceId === deviceId) {
        runner.name = name;
      }
    }
    for (const thread of this.cache.values()) {
      if (thread.executorId === deviceId) {
        thread.executorName = name;
      }
    }
    for (const buddy of this.buddyCache.values()) {
      if (buddy.executorId === deviceId) {
        buddy.executorName = name;
      }
    }
  }

  /** Forgets every thread, buddy, and per-runner cache of a device deleted from the account. */
  removeRunner(deviceId: string): void {
    if (this.lastDirectorySnapshot) {
      this.lastDirectorySnapshot.runners = this.lastDirectorySnapshot.runners.filter(
        (runner) => runner.deviceId !== deviceId,
      );
    }
    for (const [key, thread] of this.cache) {
      if (thread.executorId === deviceId) {
        this.cache.delete(key);
        this.liveInteractions.delete(key);
      }
    }
    for (const [key, buddy] of this.buddyCache) {
      if (buddy.executorId === deviceId) this.buddyCache.delete(key);
    }
    for (const map of [
      this.runnerBackoff,
      this.runnerMetaBackoff,
      this.runnerMetaFreshUntil,
      this.runnerMetaVersion,
      this.lastConnectable,
      this.runnerAliasesCache,
      this.runnerRecentWorkdirsCache,
      this.runnerMaxSyncedLimit,
    ] as Map<string, unknown>[]) {
      map.delete(deviceId);
    }
    for (const status of ['active', 'archived'] as const) {
      this.runnerMaxSyncedLimit.delete(`${deviceId}::${status}`);
    }
  }

  applyLocalThreadPatch(
    threadId: string,
    patch: {
      status?: 'active' | 'archived' | 'deleted';
      title?: string;
      pinnedAt?: string | null;
      snoozedUntil?: string | null;
      snoozedAt?: string | null;
      workingDir?: string | null;
      projectDir?: string | null;
      workspaceKind?: string | null;
      tags?: TaskTag[];
    },
  ): UnifiedThread | null {
    const parsed = parseThreadKey(threadId);
    if (!parsed) return null;
    const thread = this.cache.get(threadId);
    const liveFields: LiveSessionFieldPatch = {};
    if (patch.title !== undefined) {
      liveFields.title = patch.title.trim();
    }
    if (patch.pinnedAt !== undefined) {
      liveFields.pinnedAt = patch.pinnedAt;
    }
    if (patch.snoozedUntil !== undefined || patch.snoozedAt !== undefined) {
      const nextUntil =
        patch.snoozedUntil !== undefined ? patch.snoozedUntil : (thread?.snoozedUntil ?? null);
      const nextAt =
        patch.snoozedAt !== undefined
          ? patch.snoozedAt
          : nextUntil
            ? new Date(this.nowFn()).toISOString()
            : null;
      liveFields.snoozedUntil = nextUntil;
      liveFields.snoozedAt = nextAt;
    }
    if (
      patch.workingDir !== undefined ||
      patch.projectDir !== undefined ||
      patch.workspaceKind !== undefined
    ) {
      const nextWorkspaceKind =
        patch.workspaceKind !== undefined ? patch.workspaceKind : (thread?.workspaceKind ?? null);
      const nextWorkingDir =
        patch.workingDir !== undefined ? patch.workingDir : (thread?.workingDir ?? null);
      const rawDir =
        nextWorkspaceKind === 'dialogue'
          ? null
          : (patch.projectDir !== undefined ? patch.projectDir : thread?.projectDir) ??
            nextWorkingDir;
      liveFields.workspaceKind = nextWorkspaceKind;
      liveFields.workingDir = nextWorkingDir;
      liveFields.projectDir = collapseWorktreeDir(rawDir);
    }
    if (patch.tags !== undefined) {
      liveFields.tags = normalizeTaskTags(patch.tags);
    }
    const hasLiveFields = Object.keys(liveFields).length > 0;
    if (patch.status !== undefined || hasLiveFields) {
      this.recordLivePatch(parsed.executorId, threadId, {
        ...(patch.status !== undefined ? { status: patch.status } : {}),
        ...(hasLiveFields ? { fields: liveFields } : {}),
      });
    }
    if (patch.status === 'deleted') {
      this.cache.delete(threadId);
      this.liveTouchedThreads.add(threadId);
      return null;
    }
    if (!thread) return null;
    if (patch.status === 'active' || patch.status === 'archived') {
      thread.status = patch.status;
    }
    if (liveFields.title !== undefined) {
      thread.title = liveFields.title;
    }
    if ('pinnedAt' in liveFields) {
      thread.pinnedAt = liveFields.pinnedAt ?? null;
      thread.pinned = thread.pinnedAt !== null;
    }
    if ('snoozedUntil' in liveFields || 'snoozedAt' in liveFields) {
      thread.snoozedUntil = liveFields.snoozedUntil ?? null;
      thread.snoozedAt = liveFields.snoozedAt ?? null;
      thread.waitingOn = resolveWaitingOn(
        {
          source: thread.source,
          snoozedUntil: thread.snoozedUntil,
          snoozedAt: thread.snoozedAt,
          userSendAt: thread.userSendAt,
        },
        thread.needsYou,
      );
    }
    if (
      'workingDir' in liveFields ||
      'projectDir' in liveFields ||
      'workspaceKind' in liveFields
    ) {
      thread.workspaceKind = liveFields.workspaceKind ?? null;
      thread.workingDir = liveFields.workingDir ?? null;
      thread.projectDir = liveFields.projectDir ?? null;
      const aliases = this.runnerAliasesCache.get(parsed.executorId);
      const compKey =
        thread.projectDir && aliases
          ? projectComparisonKey(
              buildHostProjectKey(thread.projectDir, thread.remoteHostId ?? null),
              aliases.platform,
            )
          : null;
      thread.projectName =
        (compKey && aliases ? aliases.aliases.get(compKey) : null) ??
        extractProjectBasename(thread.projectDir);
      thread.projectIcon = (compKey && aliases?.icons.get(compKey)) || null;
    }
    if (liveFields.tags !== undefined) {
      thread.tags = liveFields.tags;
    }
    this.liveTouchedThreads.add(threadId);
    return { ...thread };
  }

  applyRunnerTagCatalog(deviceId: string, catalog: readonly TaskTag[]): boolean {
    let changed = false;
    for (const [key, thread] of this.cache.entries()) {
      if (thread.executorId !== deviceId) continue;
      if (!thread.tags || thread.tags.length === 0) continue;
      const next = reconcileTaskTags(thread.tags, catalog);
      const same =
        next.length === thread.tags.length &&
        next.every(
          (t, idx) =>
            t.id === thread.tags![idx]!.id &&
            t.name === thread.tags![idx]!.name &&
            t.color === thread.tags![idx]!.color &&
            t.revision === thread.tags![idx]!.revision,
        );
      if (!same) {
        thread.tags = next;
        this.recordLivePatch(deviceId, key, { fields: { tags: next } });
        this.liveTouchedThreads.add(key);
        changed = true;
      }
    }
    return changed;
  }

  applySessionTags(threadId: string, tags: readonly TaskTag[]): boolean {
    const parsed = parseThreadKey(threadId);
    const thread = this.cache.get(threadId);
    if (!thread) return false;
    const next = normalizeTaskTags(tags);
    const prev = thread.tags ?? [];
    const same =
      next.length === prev.length &&
      next.every(
        (t, idx) =>
          t.id === prev[idx]!.id &&
          t.name === prev[idx]!.name &&
          t.color === prev[idx]!.color &&
          t.revision === prev[idx]!.revision &&
          Boolean(t.nameCustomized) === Boolean(prev[idx]!.nameCustomized),
      );
    if (same) return false;
    thread.tags = next;
    if (parsed) {
      this.recordLivePatch(parsed.executorId, threadId, { fields: { tags: next } });
    }
    this.liveTouchedThreads.add(threadId);
    return true;
  }

  getRunnerProjectOptions(deviceId: string, extraWorkdirs: readonly string[] = []): RunnerProjectOption[] {
    const aliases = this.runnerAliasesCache.get(deviceId);
    const platform = aliases?.platform ?? 'darwin';
    const seen = new Map<string, RunnerProjectOption>();
    const addPath = (rawPath: string | null | undefined) => {
      if (!rawPath || typeof rawPath !== 'string') return;
      const collapsed = collapseWorktreeDir(rawPath.trim());
      if (!collapsed || isTeammateProjectPath(collapsed)) return;
      const compKey = projectComparisonKey(buildHostProjectKey(collapsed, null), platform);
      if (!compKey || seen.has(compKey)) return;
      const aliasName = aliases?.aliases.get(compKey);
      const name = aliasName || extractProjectBasename(collapsed) || collapsed;
      seen.set(compKey, { path: collapsed, name });
    };
    for (const dir of extraWorkdirs) addPath(dir);
    for (const dir of this.runnerRecentWorkdirsCache.get(deviceId) ?? []) addPath(dir);
    for (const thread of this.cache.values()) {
      if (thread.executorId !== deviceId || thread.remoteHostId || thread.isBuddyThread) continue;
      if (thread.workspaceKind === 'dialogue') continue;
      addPath(thread.projectDir ?? thread.workingDir);
    }
    return [...seen.values()];
  }
}
