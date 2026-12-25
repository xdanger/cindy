import type { Topic } from '@cindy/device-link';
import type { TaskTag } from '@cindy/maker-shared';
import type { SessionErrorAttentionDeadline, SessionInterruptionState } from '@cindy/maker-shared/session-activity';
import type {
  BuddyProfile,
  OrcaRemoteLeadInfo,
  RunnerDevice,
  RunnerSyncError,
  ThreadCreatedBySession,
  ThreadTaskMove,
  ThreadsResponse,
  UnifiedThread,
} from '../../types';
import type { PluginPageActivityPhase } from '../../pluginPageActivity';
import type { parseHostProjectAliases } from '../projectNaming';
import type { CachedRunnerAliases } from '../localCache';

export type ThreadStatus = 'active' | 'archived';

export type ParsedProjectAliases = ReturnType<typeof parseHostProjectAliases>;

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
  authoritativeRunnerIds: string[];
  hasAuthoritativeUpdate: boolean;
}

export interface DirectorySnapshotInput {
  seq?: number;
  runners: RunnerDevice[];
  directoryConfirmed: boolean;
  directoryComplete: boolean;
  presenceEpoch: number;
  suspendWakeEpoch?: number;
}

export interface DirectorySnapshot {
  seq: number;
  runners: RunnerDevice[];
  directoryConfirmed: boolean;
  directoryComplete: boolean;
  presenceEpoch: number;
  suspendWakeEpoch: number;
}

export interface ThreadControllerPort {
  listDevices(): Promise<RunnerDevice[]>;
  reconcileDevicesWithLivePresence?(
    devices: readonly RunnerDevice[],
    sinceEpoch: number,
  ): RunnerDevice[];
  hasNewerOnlinePresence?(deviceId: string, sinceEpoch: number): boolean;
  getLatestDirectorySnapshot?(): DirectorySnapshotInput | null;
  getSuspendWakeEpoch?(): number;
  checkSuspendWake?(): number;
  getHiddenSuspendSeq?(): number;
  getStatusSnapshot?(): { status: string };
  ensureLink(deviceId: string): Promise<unknown>;
  subscribe(deviceId: string, topics: Topic[]): Promise<void>;
  invoke<T = unknown>(deviceId: string, channel: string, args?: unknown[]): Promise<T>;
}

export interface BrowserThreadAggregatorOptions {
  readProjectAliases?: (
    deviceId: string,
    opts: { force: boolean; platform?: string },
  ) => Promise<{ ok: boolean; snapshot: CachedRunnerAliases | null }>;
  peekProjectAliases?: (deviceId: string) => CachedRunnerAliases | null;
  onErrorAttentionExpired?: (threadIds: string[]) => void;
}

export interface SyncAllOptions {
  status?: ThreadStatus;
  limitPerRunner?: number;
  executorId?: string | null;
  onlyRunnerIds?: readonly string[] | null;
  force?: boolean;
}

export interface LocalThreadPatch {
  status?: ThreadStatus | 'deleted';
  archivedAt?: string | null;
  updatedAt?: number;
  title?: string;
  pinnedAt?: string | null;
  snoozedUntil?: string | null;
  snoozedAt?: string | null;
  workingDir?: string | null;
  projectDir?: string | null;
  workspaceKind?: string | null;
  tags?: TaskTag[];
}

export interface LiveSessionFieldPatch {
  title?: string;
  pinnedAt?: string | null;
  snoozedUntil?: string | null;
  snoozedAt?: string | null;
  userSendAt?: string | null;
  archivedAt?: string | null;
  inboxHandledAt?: string | null;
  workingDir?: string | null;
  projectDir?: string | null;
  workspaceKind?: string | null;
  tags?: TaskTag[];
  orcaRole?: string | null;
  orcaLeadSessionId?: string | null;
  orcaRemoteLead?: OrcaRemoteLeadInfo | null;
  taskMove?: ThreadTaskMove | null;
  activeTurnStartedAt?: number | null;
  lastTurnEndedAt?: number | null;
  interruptedTurnStartedAt?: number | null;
  autoContinuePending?: boolean;
  pluginPageActivityPhase?: PluginPageActivityPhase;
}

export interface LiveSessionPatch {
  deviceId: string;
  seq: number;
  activityAt: number | null;
  status: ThreadStatus | 'deleted' | null;
  fields: LiveSessionFieldPatch;
  recordedAtMs: number;
}

export interface LiveSessionPatchUpdate {
  activityAt?: number | null;
  status?: ThreadStatus | 'deleted' | null;
  fields?: LiveSessionFieldPatch;
}

export interface RunnerBackoffEntry {
  executorName: string;
  failures: number;
  nextRetryAt: number;
  lastFailedAt: number;
  lastError: string;
  lastErrorCode?: string;
}

export interface RunnerMetaBackoffEntry {
  failures: number;
  nextRetryAt: number;
}

export interface PendingGlobalForceEntry {
  seq: number;
  appliedRunnerIds: Set<string>;
}

export type PendingCountKind = 'attention' | 'synthesized';

export interface ActiveSessionMeta {
  running: boolean;
  runningRecencyEligible: boolean;
  needsYou: boolean;
  hasError: boolean;
  unreadAttention: boolean;
  activityCompletionToken?: string;
  pendingCount: number;
  pendingCountKind: PendingCountKind | null;
  worktreeProvisioningFailed: boolean;
  isOrdinaryErrorAttention: boolean;
  activityLastActivityAtMs?: number;
  activityStartedAtMs?: number;
  autoRunStartedAtMs?: number;
}

export interface InFlightInteractionLowerWindow {
  kind: 'phase-clear' | 'completed-clear' | 'dismiss';
  minStartSeq: number;
  seq: number;
}

export interface InFlightThreadActivity {
  deviceId: string;
  running?: boolean;
  runningSeq: number;
  runningActivityAt?: number;
  autoRunStartedAtMs?: number;
  runningReceivedAtMs?: number;
  progressCandidateAt?: number;
  clearedRunningSeq: number;
  hasInteractionState: boolean;
  needsYou: boolean;
  pendingInteractionCount: number;
  pendingCountKind: PendingCountKind | null;
  interactionSeq: number;
  interactionLowerWindows: InFlightInteractionLowerWindow[];
  addedInFlightSeqs: Map<string, number>;
  clearAttentionOnlySeq: number;
  unreadAttention?: boolean;
  unreadAttentionSeq: number;
  activityCompletionToken?: string | null;
  activityCompletionTokenSeq: number;
  lastUnreadPhase?: string;
  ordinaryErrorSeq: number;
  hasOrdinaryErrorAttention: boolean;
  ordinaryErrorDeadline?: SessionErrorAttentionDeadline;
  hasError?: boolean;
  errorSeq: number;
}

export interface PreparedSessionRow {
  row: Record<string, unknown>;
  sid: string;
  key: string;
  prev: UnifiedThread | undefined;
  updatedAt: number;
  createdAt: number;
  workingDir: string | null;
  projectDir: string | null;
  workspaceKind: string | null;
  remoteHostId: string | null;
  companionId: string | null;
  companionRole: string | null;
  createdBySession: ThreadCreatedBySession | null;
  isBuddyThread: boolean;
  orcaRole: string | null;
  patchedStatus: ThreadStatus | 'deleted' | null;
  patchedFields: LiveSessionFieldPatch | null;
}

export interface RunnerSyncBatchContext {
  status: ThreadStatus;
  limitPerRunner: number;
  force: boolean;
  requestStartSeq: number;
  startGen: number;
  now: number;
  errors: RunnerSyncError[];
  unhealthyRunners: RunnerSyncError[];
  authoritativeRunnerIds: string[];
  interruptedRunnerIds: string[];
}

export interface PendingMigratedBuddyAlias {
  members: Array<{ executorId: string; botId: string }>;
  canonicalThreadIds: string[];
}

export interface ThreadAggregatorContext {
  readonly controller: ThreadControllerPort;
  readonly nowFn: () => number;
  readonly options?: BrowserThreadAggregatorOptions;
  readonly cache: Map<string, UnifiedThread>;
  readonly buddyCache: Map<string, BuddyProfile>;
  readonly pendingMigratedAliases: Map<string, PendingMigratedBuddyAlias>;
  readonly liveInteractions: Map<string, Set<string>>;
  readonly lastKnownInteractionIds: Map<string, Set<string>>;
  readonly recentDismissedInteractions: Set<string>;
  readonly pendingCountKind: Map<string, PendingCountKind>;
  readonly failedWorktreeThreads: Set<string>;
  readonly errorAttentionDeadlines: Map<string, SessionErrorAttentionDeadline>;
  readonly pendingErrorExpiryKeys: Set<string>;
  readonly threadTurnTimes: Map<string, Pick<SessionInterruptionState, 'activeTurnStartedAt' | 'lastTurnEndedAt'>>;
  errorAttentionExpiryTimer: ReturnType<typeof setTimeout> | null;
  errorAttentionExpirySuspended: boolean;
  disposed: boolean;
  readonly runnerBackoff: Map<string, RunnerBackoffEntry>;
  readonly runnerMetaBackoff: Map<string, RunnerMetaBackoffEntry>;
  readonly runnerMetaFreshUntil: Map<string, number>;
  readonly runnerMetaVersion: Map<string, number>;
  readonly lastConnectable: Map<string, boolean>;
  readonly runnerPresenceEpoch: Map<string, number>;
  readonly runnerControlDisabledEpoch: Map<string, number>;
  readonly runnerBaselineEpoch: Map<string, number>;
  readonly runnerBaselineWriteSeq: Map<string, number>;
  readonly runnerSyncedPresenceEpoch: Map<string, number>;
  readonly lastRunningProgressFingerprint: Map<string, string>;
  readonly runnerAliasesCache: Map<string, ParsedProjectAliases>;
  readonly runnerRecentWorkdirsCache: Map<string, string[]>;
  readonly liveSyncedStatuses: Set<string>;
  readonly liveSyncedAliasRunners: Set<string>;
  readonly liveSyncedWorkdirRunners: Set<string>;
  readonly liveSyncedBuddyRunners: Set<string>;
  readonly liveTouchedThreads: Set<string>;
  readonly liveSessionPatches: Map<string, LiveSessionPatch>;
  readonly inFlightThreadActivity: Map<string, InFlightThreadActivity>;
  readonly confirmedManualUnreadByThread: Map<string, string>;
  readonly lastActivityPushSeqByThread: Map<string, number>;
  readonly inFlightRunnerSyncCounts: Map<string, number>;
  readonly runnerAppliedSeqByLimit: Map<string, Map<number, number>>;
  readonly inFlightRunnerLimits: Map<string, Map<number, number>>;
  readonly runnerMaxSyncedLimit: Map<string, number>;
  readonly threadWriteSeq: Map<string, number>;
  readonly pendingForceRefreshKeys: Map<string, number>;
  readonly pendingGlobalForceByStatus: Map<ThreadStatus, PendingGlobalForceEntry>;
  readonly lastForcedRunnerAttemptSeq: Map<string, number>;
  readonly generationChangeWaiters: Set<() => void>;
  nextRunnerSyncSeq: number;
  globalRunningBaselineEpoch: number;
  runnerCooldownOverrideEpoch: number;
  directorySnapshotSeq: number;
  lastDirectorySnapshot: DirectorySnapshot | null;
  patchPushSeq: number;
  activityPushSeq: number;
  generation: number;
  scopeGeneration: number;
}
