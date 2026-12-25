import { useEffect, useRef, type Dispatch, type MutableRefObject, type SetStateAction } from 'react';
import { normalizeTaskTags, reconcileTaskTags } from '@cindy/maker-shared';
import { resolveSessionErrorAttentionDeadline } from '@cindy/maker-shared/session-activity';
import { formatUserCacheScope, syncAccountCacheScope } from '../accountCacheReset';
import { isCompleteDirectorySnapshot } from '../agentNetPrompt';
import { api } from '../api';
import { updateCachedTagCatalog } from '../components/ThreadContextMenu';
import { buildControllerIssueDiagnostic } from '../controllerIssueDiagnostic';
import { diagnosticsReporter } from '../diagnosticsReporter';
import {
  noteDirectory,
  notePresence,
  resetPresenceCheck,
  restartPresenceCheck,
} from '../executorPresence';
import type { MessageKey } from '../i18n';
import { parseMessageTimestamp } from '../messageOrder';
import {
  listAttentionThreadsForBuddy,
  listThreadsForBuddy,
  reconcileBuddyAttentionAfterTerminalThreadPatch,
} from '../net/buddies';
import { resolveSessionPatchModelSwitchIntent } from '../net/browserRuntime';
import { resolveWorkdirDisplayName, toProjectAliasMap } from '../net/projectNaming';
import {
  isRunnerMetaInvalidation,
  readRemotePush,
  type DecodedRemotePush,
} from '../net/remoteEvents';
import {
  asIsoTimestampOrNull,
  isExemptErrorAttentionThread,
  readPositiveTimeMs,
  resolveNextRunningActivityAt,
  resolveThreadWaitingOn,
} from '../net/threadAggregator/normalize';
import { parseOrcaRemoteLead } from '../orca';
import {
  countsTowardAppBadge,
  decideActivityBadge,
  isOrcaWorkerActivityThread,
  isSidebarOnlyActivity,
  notifiableActivityDescriptor,
} from '../orcaWorkerActivity';
import {
  parsePluginPageActivityPhase,
  pluginPageAttentionPhase,
  withoutRunningPluginPagePhase,
  type PluginPageActivityPhase,
  type PluginPageAttentionPhase,
} from '../pluginPageActivity';
import {
  isPendingCreationConfirmedByMessage,
  type PendingThreadCreation,
} from '../pendingThreadCreation';
import {
  closeThreadNotifications,
  showNaraNotification,
  type NotificationDispatchContext,
  type NotificationOpenPayload,
  type ThreadNotificationTracker,
} from '../pwa';
import type { ReadReceiptGate } from '../readReceipt';
import { EMPTY_STREAMING } from '../streamingReconcile';
import {
  INITIAL_SYNC_DIAGNOSTICS,
  createHeartbeatBackoffState,
  mergePartialRunners,
  pushTraceEvent,
  shouldSyncOnAuthEvent,
  shouldSyncOnLinkClosed,
  type CoalescedSyncScheduler,
  type HeartbeatBackoffState,
} from '../syncDiagnostics';
import { settledStoredCreations } from '../pendingCreationStore';
import { isThreadOnDevice, parseThreadKey } from '../threadKey';
import {
  hasBlockingPendingInteraction,
  nextActivityCompletionToken,
  nextUnreadAttention,
  type LiveInteractionIds,
} from '../threadMarkRead';
import {
  observeActivityReadReceipt,
  type ThreadSessionRemotePushCallbacks,
  type ThreadSessionStore,
} from '../threadSessionStore';
import type { ThreadTabsMap } from '../threadTabs';
import { forgetWorkMemory } from '../turnFold';
import type {
  BuddyProfile,
  ControllerStatus,
  InteractionRequest,
  LogEntry,
  RunnerDevice,
  ThreadModelSwitchIntent,
  UnifiedThread,
} from '../types';
import type { createUnsentRetryTracker } from '../unsentRetryTracker';
import type { AppSharedState } from './types';
import { withdrawnQuestionStore } from '../withdrawnQuestionStore';

const TERMINAL_ACTIVITY_BURST_THRESHOLD = 3;
const TERMINAL_ACTIVITY_BURST_RESET_MS = 50;
const TERMINAL_ACTIVITY_EMIT_WINDOW_MS = 100;

type SessionActivityPush = Extract<DecodedRemotePush, { kind: 'session-activity' }>;

interface SessionActivityThreadUpdate {
  running: boolean;
  classified: SessionActivityPush['classified'];
  lastActivityAtMs: number | undefined;
  autoRunStartedAtMs: number | undefined;
  listNeedsAttention: boolean;
  effectiveAttention: boolean | undefined;
  completionToken: string | undefined;
  clearsPhase: boolean;
  clearsWaitingOn: boolean;
  hasKnownPendingInteraction: boolean;
  needsInteraction: boolean;
  phase: string;
  nowMs: number;
}

function computeNextActivityThread(
  t: UnifiedThread,
  u: SessionActivityThreadUpdate,
): UnifiedThread {
  const nextRunning = u.running && t.executorOnline;
  const nextRunningActivityAt = resolveNextRunningActivityAt(
    t,
    nextRunning,
    u.lastActivityAtMs,
  );
  const nextAutoRunStartedAtMs =
    nextRunning && t.status !== 'archived' ? u.autoRunStartedAtMs : undefined;
  const nextNeedsYou = u.listNeedsAttention
    ? true
    : u.effectiveAttention === false || u.clearsPhase
      ? false
      : t.needsYou;
  const nextHasError =
    u.hasKnownPendingInteraction
      ? false
      : u.classified === 'error' && u.effectiveAttention === true && !nextRunning
        ? true
        : nextRunning ||
            u.clearsPhase ||
            u.effectiveAttention === false ||
            u.classified === 'interaction'
          ? false
          : Boolean(t.hasError);
  const resolvedUnreadAttention = u.hasKnownPendingInteraction
    ? false
    : nextUnreadAttention(t.unreadAttention, u.phase, u.effectiveAttention);
  const nextCompletionToken = u.hasKnownPendingInteraction
    ? null
    : nextActivityCompletionToken(
        t.activityCompletionToken,
        u.phase,
        u.effectiveAttention,
        u.completionToken,
      );
  const resolvedCompletionToken =
    nextCompletionToken !== undefined ? nextCompletionToken : t.activityCompletionToken;
  const nextWaitingOn = u.listNeedsAttention
    ? 'user'
    : u.clearsWaitingOn && t.waitingOn === 'user'
      ? resolveThreadWaitingOn(t, false, u.nowMs)
      : t.waitingOn;
  const nextPendingInteractionCount =
    u.needsInteraction || (u.listNeedsAttention && u.hasKnownPendingInteraction)
      ? Math.max(1, t.pendingInteractionCount)
      : u.clearsPhase
        ? 0
        : t.pendingInteractionCount;
  if (
    t.running === nextRunning &&
    t.runningActivityAt === nextRunningActivityAt &&
    t.autoRunStartedAtMs === nextAutoRunStartedAtMs &&
    t.needsYou === nextNeedsYou &&
    Boolean(t.hasError) === nextHasError &&
    Boolean(t.unreadAttention) === Boolean(resolvedUnreadAttention) &&
    (t.activityCompletionToken ?? null) === (resolvedCompletionToken ?? null) &&
    t.waitingOn === nextWaitingOn &&
    t.pendingInteractionCount === nextPendingInteractionCount
  ) {
    return t;
  }
  const { runningActivityAt: _runningActivityAt, autoRunStartedAtMs: _autoRunStartedAtMs, hasError: _hasError, ...rest } = t;
  return {
    ...rest,
    running: nextRunning,
    ...(nextRunningActivityAt !== undefined
      ? { runningActivityAt: nextRunningActivityAt }
      : {}),
    ...(nextAutoRunStartedAtMs !== undefined
      ? { autoRunStartedAtMs: nextAutoRunStartedAtMs }
      : {}),
    needsYou: nextNeedsYou,
    ...(nextHasError ? { hasError: true } : {}),
    unreadAttention: resolvedUnreadAttention,
    ...(nextCompletionToken !== undefined
      ? { activityCompletionToken: nextCompletionToken }
      : {}),
    waitingOn: nextWaitingOn,
    pendingInteractionCount: nextPendingInteractionCount,
  };
}

function isUnknownHistoricalCompletedActivity(
  push: SessionActivityPush,
  latest: UseRuntimeEventsParams,
  pendingTerminalThreadIds: ReadonlySet<string>,
): boolean {
  if (push.classified !== 'completed' || push.attention === true) return false;
  const threadKey = push.threadId;
  if (pendingTerminalThreadIds.has(threadKey)) return false;
  if (latest.shared.threadsRef.current.some((t) => t.id === threadKey)) return false;
  if (
    latest.shared.buddiesRef.current.some(
      (b) => b.canonicalThreadId === threadKey || b.memberThreadIds?.includes(threadKey),
    )
  ) {
    return false;
  }
  if (latest.shared.deepLinkThreadRef?.current?.id === threadKey) return false;
  if (latest.store.getTargetThreadId() === threadKey) return false;
  if (latest.liveInteractionIds.has(threadKey)) return false;
  if (latest.pending.pendingCreationsRef?.current?.[threadKey]) return false;
  if (latest.notifications.notificationTrackerRef.current.hasTrackedThread(threadKey)) {
    return false;
  }
  return true;
}

function buildPushCallbacks(latest: UseRuntimeEventsParams): ThreadSessionRemotePushCallbacks {
  const { session, store } = latest;
  return {
    markIdleOnTurnStop: true,
    matchMissingThreadKeyOnDismiss: true,
    onModelSwitchIntent: (threadId, nextIntent) => {
      session.modelSwitchIntentsByThreadRef.current.set(threadId, nextIntent);
      session.bumpThreadModelIntentRev?.(threadId);
      session.modelIntentRevisionRef.current += 1;
      store.patch({ modelSwitchIntent: nextIntent });
    },
    onSessionCleared: (_threadId, nextClearedAt) => {
      session.resetOlderMessagesState(false, nextClearedAt);
    },
    onBeforeMessagesDeleted: () => {
      session.cancelInFlightOlderLoad();
    },
    onReloadMessages: (targetId, reason, opts) => {
      void session.loadMessagesForThread(targetId, reason, opts);
    },
    onScheduleCoalescedRefresh: (targetId, reason) => {
      session.scheduleCoalescedHistoryRefresh(targetId, reason);
    },
    onTurnSettled: (targetId, reason) => {
      session.reconcileHistoryOnTurnEnd(targetId, reason);
    },
    onClearAwaitingTurnStart: session.clearAwaitingTurnStart,
  };
}

function applySessionMetadataPatchToThreads(
  prev: UnifiedThread[],
  threadKey: string,
  patch: Record<string, unknown>,
): UnifiedThread[] {
  let changed = false;
  const next = prev.map((th) => {
    if (th.id !== threadKey) return th;
    changed = true;
    const nextTitle =
      typeof patch.title === 'string' && patch.title.trim() ? patch.title.trim() : th.title;
    const nextPinnedAt =
      'pinnedAt' in patch
        ? typeof patch.pinnedAt === 'string' && patch.pinnedAt.trim()
          ? patch.pinnedAt
          : null
        : th.pinnedAt;
    const nextSnoozedUntil =
      'snoozedUntil' in patch
        ? typeof patch.snoozedUntil === 'string' && patch.snoozedUntil.trim()
          ? patch.snoozedUntil
          : null
        : th.snoozedUntil;
    const nextSnoozedAt =
      'snoozedAt' in patch
        ? typeof patch.snoozedAt === 'string' && patch.snoozedAt.trim()
          ? patch.snoozedAt
          : null
        : 'snoozedUntil' in patch
          ? nextSnoozedUntil
            ? new Date().toISOString()
            : null
          : th.snoozedAt;
    const nextUserSendAt =
      'userSendAt' in patch
        ? typeof patch.userSendAt === 'string' && patch.userSendAt.trim()
          ? patch.userSendAt
          : typeof patch.userSendAt === 'number' && Number.isFinite(patch.userSendAt)
            ? new Date(patch.userSendAt).toISOString()
            : null
        : th.userSendAt;
    const nextOrcaRole =
      'orcaRole' in patch
        ? typeof patch.orcaRole === 'string' && patch.orcaRole.trim()
          ? patch.orcaRole.trim()
          : null
        : th.orcaRole;
    const nextOrcaLeadSessionId =
      'orcaLeadSessionId' in patch
        ? typeof patch.orcaLeadSessionId === 'string' && patch.orcaLeadSessionId.trim()
          ? patch.orcaLeadSessionId.trim()
          : null
        : th.orcaLeadSessionId;
    const nextOrcaRemoteLead =
      'orcaRemoteLead' in patch ? parseOrcaRemoteLead(patch.orcaRemoteLead) : th.orcaRemoteLead;
    const nextArchivedAt =
      'archivedAt' in patch ? asIsoTimestampOrNull(patch.archivedAt) : th.archivedAt;
    const nextInboxHandledAt =
      'inboxHandledAt' in patch ? asIsoTimestampOrNull(patch.inboxHandledAt) : th.inboxHandledAt;
    const nextImInboxBound =
      'imInboxBound' in patch ? patch.imInboxBound === true : th.imInboxBound;
    const nextInterruptedTurnStartedAt =
      'interruptedTurnStartedAt' in patch
        ? (readPositiveTimeMs(patch.interruptedTurnStartedAt) ?? null)
        : th.interruptedTurnStartedAt;
    const nextAutoContinuePending =
      'autoContinuePending' in patch
        ? patch.autoContinuePending === true
        : th.autoContinuePending;
    const {
      archivedAt: _archivedAt,
      inboxHandledAt: _inboxHandledAt,
      imInboxBound: _imInboxBound,
      interruptedTurnStartedAt: _interruptedTurnStartedAt,
      autoContinuePending: _autoContinuePending,
      ...rest
    } = th;
    return {
      ...rest,
      title: nextTitle,
      pinnedAt: nextPinnedAt,
      pinned: 'pinnedAt' in patch ? nextPinnedAt !== null : th.pinned,
      snoozedUntil: nextSnoozedUntil,
      snoozedAt: nextSnoozedAt,
      userSendAt: nextUserSendAt,
      orcaRole: nextOrcaRole,
      orcaLeadSessionId: nextOrcaLeadSessionId,
      orcaRemoteLead: nextOrcaRemoteLead,
      ...(nextArchivedAt ? { archivedAt: nextArchivedAt } : {}),
      ...(nextInboxHandledAt !== undefined ? { inboxHandledAt: nextInboxHandledAt } : {}),
      ...(nextImInboxBound ? { imInboxBound: true } : {}),
      ...(nextInterruptedTurnStartedAt !== undefined
        ? { interruptedTurnStartedAt: nextInterruptedTurnStartedAt }
        : {}),
      ...(nextAutoContinuePending !== undefined
        ? { autoContinuePending: nextAutoContinuePending }
        : {}),
      ...('tags' in patch ? { tags: normalizeTaskTags(patch.tags) } : {}),
    };
  });
  return changed ? next : prev;
}

function clearThreadRunningForOffline(t: UnifiedThread): UnifiedThread {
  if (
    !t.executorOnline &&
    !t.running &&
    t.runningActivityAt === undefined &&
    t.autoRunStartedAtMs === undefined &&
    t.pluginPageActivityPhase !== 'running'
  ) {
    return t;
  }
  const {
    runningActivityAt: _runningActivityAt,
    autoRunStartedAtMs: _autoRunStartedAtMs,
    ...rest
  } = withoutRunningPluginPagePhase(t);
  return { ...rest, executorOnline: false, running: false };
}

function markThreadOnlineIdle(t: UnifiedThread): UnifiedThread {
  if (t.executorOnline) return t;
  const {
    runningActivityAt: _runningActivityAt,
    autoRunStartedAtMs: _autoRunStartedAtMs,
    ...rest
  } = withoutRunningPluginPagePhase(t);
  return { ...rest, executorOnline: true, running: false };
}

export interface UseRuntimeEventsParams {
  shared: AppSharedState;
  store: ThreadSessionStore;
  liveInteractionIds: LiveInteractionIds;
  unsentRetryTracker: ReturnType<typeof createUnsentRetryTracker>;
  tRef: MutableRefObject<(key: MessageKey, params?: Record<string, string | number>) => string>;
  threadTabsRef: MutableRefObject<ThreadTabsMap>;
  setThreadTabsByThread: Dispatch<SetStateAction<ThreadTabsMap>>;
  session: {
    captureScrollAnchorRef: MutableRefObject<(() => void) | null>;
    modelSwitchIntentsByThreadRef: MutableRefObject<Map<string, ThreadModelSwitchIntent | null>>;
    modelIntentRevisionRef: MutableRefObject<number>;
    bumpThreadModelIntentRev?: (threadId: string) => number;
    threadOpenEpochRef: MutableRefObject<number>;
    needsThreadResubscribeRef: MutableRefObject<boolean>;
    pendingSubscribeThreadIdRef: MutableRefObject<string | null>;
    subscribedThreadIdRef: MutableRefObject<string | null>;
    clearAwaitingTurnStart: () => void;
    cancelInFlightOlderLoad: () => void;
    resetOlderMessagesState: (nextHasMore?: boolean, nextClearedAt?: number | null) => void;
    resetInputProjection: () => void;
    clearActiveThreadView: () => void;
    forgetThreadSessionState?: (threadId: string) => void;
    forgetDeviceSessionState?: (deviceId: string) => void;
    clearThreadSessionState?: (resetKey?: string, opts?: { force?: boolean }) => void;
    applySessionModelFieldsToThread: (
      targetThreadId: string,
      rawPatch: Record<string, unknown> | null | undefined,
      opts?: { authoritative?: boolean; readStartedAtRev?: number; freshRead?: true },
    ) => void;
    subscribeActiveThread: (threadId: string, prevSubId?: string | null) => Promise<void>;
    loadMessagesForThread: (
      threadId: string,
      reason?: string,
      opts?: { silent?: boolean; forceReplace?: boolean },
    ) => Promise<void>;
    scheduleCoalescedHistoryRefresh: (threadId: string, reason: string) => void;
    reconcileHistoryOnTurnEnd: (threadId: string, reason: string) => void;
  };
  sync: {
    threadsSyncSeqRef: MutableRefObject<number>;
    heartbeatBackoffRef: MutableRefObject<HeartbeatBackoffState>;
    liveSyncedStatusesRef: MutableRefObject<Set<'active' | 'archived'>>;
    cleanSyncedStatusesRef: MutableRefObject<Set<'active' | 'archived'>>;
    syncSchedulerRef: MutableRefObject<CoalescedSyncScheduler | null>;
    schedulesLiveSyncedRef: MutableRefObject<boolean>;
    resetScheduleSyncState: (clearSyncedOnce?: boolean) => void;
    scheduleThreadsSync: (
      reason: string,
      immediate?: boolean,
      onlyRunnerIds?: readonly string[] | null,
    ) => void;
    scheduleSchedulesSync: (immediate?: boolean, targetDeviceId?: string | null) => void;
    applyHydratedThreadsSnapshot: (mode: 'active' | 'archived') => boolean;
  };
  notifications: {
    notificationsEnabledRef: MutableRefObject<boolean>;
    notificationTrackerRef: MutableRefObject<ThreadNotificationTracker>;
    readReceiptGateRef: MutableRefObject<ReadReceiptGate>;
    setReadReceiptTick: Dispatch<SetStateAction<number>>;
    syncActiveAttentionSnapshot: (
      items: readonly UnifiedThread[],
      buddyList?: readonly BuddyProfile[],
    ) => void;
    questionAttentionThreadIdsRef?: MutableRefObject<ReadonlySet<string>>;
    setThreadActiveAttention: (
      threadKey: string,
      needsAttention: boolean,
      options?: { openQuestion?: boolean; removed?: boolean },
    ) => void;
    setPluginPageAttentionPhase?: (
      threadKey: string,
      phase: PluginPageAttentionPhase | undefined,
    ) => void;
    forgetRunningPluginPages?: (isOffline: (threadKey: string) => boolean) => void;
    clearActiveAttention?: () => void;
    handleOpenNotificationRef: MutableRefObject<(payload: NotificationOpenPayload) => void>;
    getNotificationContext: () => NotificationDispatchContext;
    resolveThreadNotificationMeta: (threadKey: string) => { title: string; url: string };
    formatInteractionNotificationBody: (request: InteractionRequest) => string;
  };
  pending: {
    pendingCreationsRef: MutableRefObject<Record<string, PendingThreadCreation>>;
    setPendingCreationsById: Dispatch<SetStateAction<Record<string, PendingThreadCreation>>>;
    updatePendingCreations: (
      updater: (
        prev: Record<string, PendingThreadCreation>,
      ) => Record<string, PendingThreadCreation>,
    ) => void;
    settleRetainedCreation: (threadId: string, pending: PendingThreadCreation) => void;
  };
  leaveDeletedThreadRef: MutableRefObject<
    (targetThreadId: string, buddyFallback?: UnifiedThread | null) => void
  >;
}

export function useRuntimeEvents(params: UseRuntimeEventsParams) {
  const paramsRef = useRef(params);
  paramsRef.current = params;

  useEffect(() => {
    let disposed = false;
    let terminalActivityTimer: ReturnType<typeof setTimeout> | null = null;
    let terminalActivityBurstCount = 0;
    let lastTerminalActivityAt = Number.NEGATIVE_INFINITY;
    let pendingTerminalActivities: Array<{
      push: SessionActivityPush;
      authScope: string;
      sessionGen: number;
      storeApplied: boolean;
    }> = [];
    const pendingTerminalThreadIds = new Set<string>();

    const discardPendingTerminalActivities = () => {
      if (terminalActivityTimer !== null) {
        clearTimeout(terminalActivityTimer);
        terminalActivityTimer = null;
      }
      pendingTerminalActivities = [];
      pendingTerminalThreadIds.clear();
      terminalActivityBurstCount = 0;
      lastTerminalActivityAt = Number.NEGATIVE_INFINITY;
    };

    let nextLookupSeq = 0;
    const inFlightLookupTokens = new Map<
      symbol,
      { deviceId: string; dropRowRunningPhase: boolean }
    >();
    const unreadRowLookups = new Map<
      string,
      {
        token: symbol;
        seq: number;
        skipRowPhaseSeq?: number;
        fallbackPhase?: 'running' | 'needs-interaction';
        fallbackPhaseSeq?: number;
      }
    >();
    const pluginPageRowLookups = new Map<
      string,
      {
        token: symbol;
        seq: number;
        phase: 'needs-interaction' | 'running';
      }
    >();
    const verifiedRunningUnlistedPages = new Set<string>();

    const isLookupDisconnected = (token: symbol) =>
      Boolean(inFlightLookupTokens.get(token)?.dropRowRunningPhase);

    const deleteActiveRowLookup = (threadKey: string) => {
      unreadRowLookups.delete(threadKey);
      pluginPageRowLookups.delete(threadKey);
      verifiedRunningUnlistedPages.delete(threadKey);
    };

    const clearActiveRowLookups = () => {
      unreadRowLookups.clear();
      pluginPageRowLookups.clear();
      verifiedRunningUnlistedPages.clear();
    };

    const countFromActiveRows = async (
      deviceId: string,
      threadKeys: ReadonlySet<string>,
      options?: { pluginPages?: boolean; pluginPagePhase?: 'needs-interaction' | 'running' },
    ) => {
      const { shared } = paramsRef.current;
      const authScope = shared.authScopeKeyRef.current;
      const sessionGen = shared.authSessionGenRef?.current ?? 0;
      const token = Symbol(deviceId);
      const seq = ++nextLookupSeq;
      const pluginPages = Boolean(options?.pluginPages);
      const lookupMeta = { deviceId, dropRowRunningPhase: false };
      inFlightLookupTokens.set(token, lookupMeta);
      for (const threadKey of threadKeys) {
        if (pluginPages) {
          pluginPageRowLookups.set(threadKey, {
            token,
            seq,
            phase: options?.pluginPagePhase ?? 'needs-interaction',
          });
        } else {
          unreadRowLookups.set(threadKey, { token, seq });
        }
      }
      const res = await api
        .listThreads('active', shared.limitPerRunnerRef.current, null, false, [deviceId])
        .catch(() => null);
      inFlightLookupTokens.delete(token);
      const current = paramsRef.current;
      const superseded =
        disposed ||
        current.shared.authScopeKeyRef.current !== authScope ||
        (current.shared.authSessionGenRef?.current ?? 0) !== sessionGen;
      const incomplete =
        !res ||
        Boolean(res.cancelled || res.interruptedBySuspend || res.runnersUnresolved) ||
        res.errors.some((error) => error.executorId === deviceId) ||
        Boolean(res.unhealthyRunners?.some((runner) => runner.executorId === deviceId));
      const authoritative = !incomplete && res?.authoritative !== false;
      const applyLookupRow = (
        threadKey: string,
        opts: {
          isPluginPageLookup: boolean;
          skipRowPhase?: boolean;
          fallbackPhase?: 'running' | 'needs-interaction';
        },
      ) => {
        const deep = current.shared.deepLinkThreadRef?.current;
        const knownNow =
          current.shared.threadsRef.current.find((thread) => thread.id === threadKey) ??
          (deep?.id === threadKey ? deep : undefined);
        const row = res?.threads.find((thread) => thread.id === threadKey);
        if (opts.isPluginPageLookup && !row) {
          verifiedRunningUnlistedPages.delete(threadKey);
          current.notifications.setThreadActiveAttention(
            threadKey,
            false,
            knownNow?.pluginPageActivityPhase !== undefined ? undefined : { removed: true },
          );
          return;
        }
        const counts = row
          ? countsTowardAppBadge(row, current.shared.orcaRosterWorkerThreadIdsRef.current)
          : incomplete;
        current.notifications.setThreadActiveAttention(
          threadKey,
          counts,
          counts && row ? { openQuestion: hasBlockingPendingInteraction(row) } : undefined,
        );
        if (row && !opts.skipRowPhase && knownNow?.pluginPageActivityPhase === undefined) {
          const phaseRow: UnifiedThread = opts.fallbackPhase
            ? { ...row, pluginPageActivityPhase: opts.fallbackPhase }
            : row;
          const nextPhase = pluginPageAttentionPhase(phaseRow);
          if (!lookupMeta.dropRowRunningPhase || nextPhase === 'needs-interaction') {
            if (nextPhase === 'running') verifiedRunningUnlistedPages.add(threadKey);
            else verifiedRunningUnlistedPages.delete(threadKey);
            current.notifications.setPluginPageAttentionPhase?.(threadKey, nextPhase);
          }
        }
      };
      const canReconcileSiblings = authoritative && !superseded;
      const keysToProcess = new Set<string>(threadKeys);
      if (canReconcileSiblings) {
        for (const [key, entry] of pluginPageRowLookups) {
          if (entry.seq <= seq && isThreadOnDevice(key, deviceId)) {
            keysToProcess.add(key);
          }
        }
        for (const [key, entry] of unreadRowLookups) {
          if (
            entry.seq <= seq &&
            isThreadOnDevice(key, deviceId) &&
            (!pluginPages || !threadKeys.has(key) || pluginPageRowLookups.get(key)?.token === token)
          ) {
            keysToProcess.add(key);
          }
        }
      }
      for (const threadKey of keysToProcess) {
        const pluginEntry = pluginPageRowLookups.get(threadKey);
        const handlePluginEntry =
          pluginEntry !== undefined &&
          (pluginEntry.token === token || (canReconcileSiblings && pluginEntry.seq <= seq));
        if (handlePluginEntry) {
          pluginPageRowLookups.delete(threadKey);
          if (superseded) continue;
          if (!authoritative) {
            if (!incomplete && pluginEntry.phase === 'needs-interaction') {
              const row = res?.threads.find((thread) => thread.id === threadKey);
              if (row && pluginPageAttentionPhase(row) === 'needs-interaction') {
                const deep = current.shared.deepLinkThreadRef?.current;
                const knownNow =
                  current.shared.threadsRef.current.find((thread) => thread.id === threadKey) ??
                  (deep?.id === threadKey ? deep : undefined);
                if (knownNow?.pluginPageActivityPhase === undefined) {
                  current.notifications.setPluginPageAttentionPhase?.(
                    threadKey,
                    'needs-interaction',
                  );
                }
              }
            }
            continue;
          }
          const olderUnread = unreadRowLookups.get(threadKey);
          if (olderUnread && olderUnread.seq <= seq) {
            unreadRowLookups.delete(threadKey);
          }
          applyLookupRow(threadKey, { isPluginPageLookup: true });
          continue;
        }
        const unreadEntry = unreadRowLookups.get(threadKey);
        const handleUnreadEntry =
          unreadEntry !== undefined &&
          (unreadEntry.token === token ||
            (canReconcileSiblings &&
              unreadEntry.seq <= seq &&
              (!pluginPages || !threadKeys.has(threadKey))));
        if (!handleUnreadEntry) continue;
        unreadRowLookups.delete(threadKey);
        if (superseded) continue;
        applyLookupRow(threadKey, {
          isPluginPageLookup: false,
          skipRowPhase: (unreadEntry.skipRowPhaseSeq ?? 0) > seq,
          fallbackPhase:
            (unreadEntry.fallbackPhaseSeq ?? 0) > seq ? unreadEntry.fallbackPhase : undefined,
        });
      }
    };

    const applyPluginPagePhase = (deviceId: string, threadKey: string, value: unknown) => {
      const phase = parsePluginPageActivityPhase(value);
      if (!phase) return;
      const { shared, notifications } = paramsRef.current;
      const findCached = (status: 'active' | 'archived') =>
        api.getCachedThreads?.(status)?.threads.find((thread) => thread.id === threadKey);
      const deep = shared.deepLinkThreadRef?.current;
      const known =
        shared.threadsRef.current.find((thread) => thread.id === threadKey) ??
        (deep?.id === threadKey ? deep : undefined) ??
        findCached(shared.statusModeRef.current === 'active' ? 'archived' : 'active');
      const pendingPluginLookup = pluginPageRowLookups.get(threadKey);
      const shouldReuseRunningLookup =
        !known &&
        phase === 'running' &&
        pendingPluginLookup?.phase === 'running' &&
        !isLookupDisconnected(pendingPluginLookup.token);
      if (!shouldReuseRunningLookup) {
        pluginPageRowLookups.delete(threadKey);
      }
      const pendingUnread = unreadRowLookups.get(threadKey);
      if (pendingUnread) {
        const phaseSeq = ++nextLookupSeq;
        if (!known && phase === 'needs-interaction') {
          pendingUnread.fallbackPhase = 'needs-interaction';
          pendingUnread.fallbackPhaseSeq = phaseSeq;
          delete pendingUnread.skipRowPhaseSeq;
        } else if (!known && phase === 'running' && !isLookupDisconnected(pendingUnread.token)) {
          pendingUnread.fallbackPhase = 'running';
          pendingUnread.fallbackPhaseSeq = phaseSeq;
          delete pendingUnread.skipRowPhaseSeq;
        } else {
          pendingUnread.skipRowPhaseSeq = phaseSeq;
          delete pendingUnread.fallbackPhase;
          delete pendingUnread.fallbackPhaseSeq;
        }
      }
      const keepVerifiedRunning =
        !known && phase === 'running' && verifiedRunningUnlistedPages.has(threadKey);
      if (known || phase !== 'running') {
        verifiedRunningUnlistedPages.delete(threadKey);
      }
      if (!shouldReuseRunningLookup && !keepVerifiedRunning) {
        notifications.setPluginPageAttentionPhase?.(
          threadKey,
          known
            ? pluginPageAttentionPhase({ ...known, pluginPageActivityPhase: phase })
            : undefined,
        );
      }
      if (
        !known &&
        (phase === 'needs-interaction' ||
          (phase === 'running' && pendingUnread && !shouldReuseRunningLookup))
      ) {
        void countFromActiveRows(deviceId, new Set([threadKey]), {
          pluginPages: true,
          pluginPagePhase: phase,
        });
      }
    };

    const forgetOfflinePluginPagePhases = (isOffline: (executorId: string) => boolean) => {
      const { shared, notifications } = paramsRef.current;
      for (const meta of inFlightLookupTokens.values()) {
        if (isOffline(meta.deviceId)) {
          meta.dropRowRunningPhase = true;
        }
      }
      for (const threadKey of [...verifiedRunningUnlistedPages]) {
        const executorId = parseThreadKey(threadKey)?.executorId;
        if (executorId !== undefined && isOffline(executorId)) {
          verifiedRunningUnlistedPages.delete(threadKey);
        }
      }
      const offlineSeq = ++nextLookupSeq;
      for (const [threadKey, pendingLookup] of unreadRowLookups) {
        const executorId = parseThreadKey(threadKey)?.executorId;
        if (
          executorId !== undefined &&
          isOffline(executorId) &&
          pendingLookup.fallbackPhase === 'running'
        ) {
          delete pendingLookup.fallbackPhase;
          delete pendingLookup.fallbackPhaseSeq;
          pendingLookup.skipRowPhaseSeq = offlineSeq;
        }
      }
      notifications.forgetRunningPluginPages?.((threadKey) => {
        const executorId = parseThreadKey(threadKey)?.executorId;
        return executorId !== undefined && isOffline(executorId);
      });
      const deep = shared.deepLinkThreadRef?.current;
      if (!deep || !isOffline(deep.executorId)) return;
      const nextDeep = withoutRunningPluginPagePhase(deep);
      if (nextDeep === deep) return;
      shared.deepLinkThreadRef.current = nextDeep;
      shared.setDeepLinkThread?.(nextDeep);
    };

    const applySessionActivityBatch = (
      batch: ReadonlyArray<{
        push: SessionActivityPush;
        authScope: string;
        sessionGen: number;
        storeApplied: boolean;
      }>,
    ) => {
      if (batch.length === 0) return;
      const latest = paramsRef.current;
      const {
        shared: curShared,
        store: curStore,
        liveInteractionIds: curLiveInteractionIds,
        tRef: curTRef,
        notifications: curNotifications,
        pending: curPending,
      } = latest;
      const curPushCallbacks = buildPushCallbacks(latest);
      const nowMs = Date.now();
      const activeThreadsById = new Map<string, UnifiedThread>(
        curShared.threadsRef.current.map((t) => [t.id, t]),
      );
      const threadUpdates = new Map<string, SessionActivityThreadUpdate[]>();
      const touchedBuddyThreadKeys = new Map<
        string,
        { running: boolean; listNeedsAttention: boolean }
      >();
      const traceItems: SessionActivityPush[] = [];
      const capturedScope = curShared.authScopeKeyRef.current;
      const currentSessionGen = curShared.authSessionGenRef?.current ?? 0;
      let readReceiptChanged = false;
      const unlistedKeysByDevice = new Map<string, Set<string>>();
      let cachedActiveThreadsById: Map<string, UnifiedThread> | null = null;
      const findUnlistedThread = (threadKey: string): UnifiedThread | undefined => {
        const deepLinkThread = curShared.deepLinkThreadRef?.current;
        if (deepLinkThread?.id === threadKey) return deepLinkThread;
        if (!cachedActiveThreadsById) {
          cachedActiveThreadsById = new Map(
            (api.getCachedThreads?.('active')?.threads ?? []).map((thread) => [thread.id, thread]),
          );
        }
        return cachedActiveThreadsById.get(threadKey);
      };

      for (const entry of batch) {
        if (entry.authScope !== capturedScope || entry.sessionGen !== currentSessionGen) {
          continue;
        }
        const item = entry.push;
        const {
          threadId: threadKey,
          phase,
          classified,
          attention,
          compactDetail,
          completionToken,
        } = item;
        const currentThread = activeThreadsById.get(threadKey);
        const isKnownBuddy = curShared.buddiesRef.current.some(
          (b) => b.canonicalThreadId === threadKey || b.memberThreadIds?.includes(threadKey),
        );
        const isTrackedElsewhere =
          currentThread !== undefined ||
          isKnownBuddy ||
          curShared.deepLinkThreadRef?.current?.id === threadKey ||
          curStore.getTargetThreadId() === threadKey ||
          curLiveInteractionIds.has(threadKey) ||
          Boolean(curPending.pendingCreationsRef?.current?.[threadKey]) ||
          curNotifications.notificationTrackerRef.current.hasTrackedThread(threadKey);
        if (classified === 'completed' && attention !== true && !isTrackedElsewhere) {
          if (attention === false) {
            curNotifications.setThreadActiveAttention(threadKey, false);
            void closeThreadNotifications(threadKey);
          }
          continue;
        }
        const running = classified === 'running';
        if (running && currentThread !== undefined && !currentThread.executorOnline) {
          continue;
        }
        if (running) curLiveInteractionIds.clear(threadKey);
        const needsInteraction = classified === 'interaction';
        const isExemptBuddy =
          (currentThread !== undefined && isExemptErrorAttentionThread(currentThread)) ||
          isKnownBuddy;
        const hasKnownPendingInteraction =
          curLiveInteractionIds.has(threadKey) ||
          (currentThread !== undefined && hasBlockingPendingInteraction(currentThread));
        const expiredErrorAttention =
          classified === 'error' &&
          attention === true &&
          !isExemptBuddy &&
          !hasKnownPendingInteraction &&
          item.lastActivityAtMs !== undefined &&
          resolveSessionErrorAttentionDeadline(
            { occurredAtMs: item.lastActivityAtMs },
            undefined,
            nowMs,
          ).expiresAtMs <= nowMs;
        const effectiveAttention = expiredErrorAttention ? false : attention;
        let resolvedActivityThread: UnifiedThread | undefined = currentThread;
        let lookedUpUnlistedThread = currentThread !== undefined;
        const resolveActivityThread = (): UnifiedThread | undefined => {
          if (!lookedUpUnlistedThread) {
            lookedUpUnlistedThread = true;
            resolvedActivityThread = findUnlistedThread(threadKey);
          }
          return resolvedActivityThread;
        };
        const meta = curNotifications.resolveThreadNotificationMeta(threadKey);
        const outcome = curNotifications.notificationTrackerRef.current.recordActivityPhase({
          threadId: threadKey,
          phase,
          attention: effectiveAttention,
          completionNotification: item.completionNotification,
          completionToken,
          title: meta.title,
          completedBody: compactDetail || curTRef.current('notifications.completedBody'),
          errorBody: compactDetail || curTRef.current('notifications.errorBody'),
          interactionBody: compactDetail || curTRef.current('notifications.interactionBody'),
          url: meta.url,
          accountScope: capturedScope || null,
          context: curNotifications.getNotificationContext(),
        });
        if (outcome.shouldCloseExisting) void closeThreadNotifications(threadKey);
        let activityDescriptor: typeof outcome.descriptor = null;
        if (outcome.descriptor) {
          const notificationThread = resolveActivityThread();
          const sidebarOnly = isSidebarOnlyActivity({
            orcaWorker: isOrcaWorkerActivityThread(
              threadKey,
              notificationThread,
              curShared.orcaRosterWorkerThreadIdsRef.current,
            ),
            knownThread: notificationThread !== undefined,
            attention: effectiveAttention,
            fromOrcaWorkerActivityHost: item.orcaWorkerActivityHost,
          });
          activityDescriptor = notifiableActivityDescriptor(outcome.descriptor, sidebarOnly);
          if (activityDescriptor) {
            void showNaraNotification(
              activityDescriptor,
              (openPayload) => curNotifications.handleOpenNotificationRef.current(openPayload),
              () =>
                Boolean(capturedScope) &&
                paramsRef.current.shared.authScopeKeyRef.current === capturedScope &&
                paramsRef.current.notifications.notificationsEnabledRef.current,
            );
          }
        }
        const itemReadReceiptChanged = observeActivityReadReceipt(
          curNotifications.readReceiptGateRef.current,
          threadKey,
          classified,
          effectiveAttention,
          completionToken,
        );
        if (itemReadReceiptChanged) {
          readReceiptChanged = true;
        }
        const listNeedsAttention = needsInteraction || effectiveAttention === true;
        const clearsPhase =
          classified === 'running' || classified === 'completed' || classified === 'error';
        const clearsWaitingOn =
          clearsPhase || (effectiveAttention === false && !hasKnownPendingInteraction);
        const reportsUnread =
          listNeedsAttention &&
          !running &&
          !needsInteraction &&
          classified !== 'error' &&
          !hasKnownPendingInteraction;
        const badgeThread = reportsUnread ? resolveActivityThread() : currentThread;
        const unreadOnly = reportsUnread && !(badgeThread && hasBlockingPendingInteraction(badgeThread));
        const orcaWorker = unreadOnly
          ? isOrcaWorkerActivityThread(
              threadKey,
              badgeThread,
              curShared.orcaRosterWorkerThreadIdsRef.current,
            )
          : false;
        const decision = decideActivityBadge({
          needsAttention: listNeedsAttention,
          clearsAttention: effectiveAttention === false || clearsPhase,
          unreadOnly,
          orcaWorker,
          knownThread: badgeThread !== undefined,
          knownBuddy: isKnownBuddy,
          openQuestion: curNotifications.questionAttentionThreadIdsRef?.current.has(threadKey) ?? false,
        });
        deleteActiveRowLookup(threadKey);
        unlistedKeysByDevice.get(item.deviceId)?.delete(threadKey);
        if (decision === 'count') {
          if (needsInteraction || hasKnownPendingInteraction || (reportsUnread && !unreadOnly)) {
            curNotifications.setThreadActiveAttention(threadKey, true, { openQuestion: true });
          } else {
            curNotifications.setThreadActiveAttention(threadKey, true);
          }
        } else if (decision === 'clear') {
          curNotifications.setThreadActiveAttention(threadKey, false);
        } else if (decision === 'lookup') {
          if (curShared.statusModeRef.current === 'active') {
            latest.sync.scheduleThreadsSync('activity-unlisted', false, [item.deviceId]);
          } else {
            const keys = unlistedKeysByDevice.get(item.deviceId) ?? new Set<string>();
            unlistedKeysByDevice.set(item.deviceId, keys.add(threadKey));
          }
        }
        const update: SessionActivityThreadUpdate = {
          running,
          classified,
          lastActivityAtMs: item.lastActivityAtMs,
          autoRunStartedAtMs: item.autoRunStartedAtMs,
          listNeedsAttention,
          effectiveAttention,
          completionToken,
          clearsPhase,
          clearsWaitingOn,
          hasKnownPendingInteraction,
          needsInteraction,
          phase,
          nowMs,
        };
        let threadChanged = currentThread === undefined;
        if (currentThread) {
          const nextThread = computeNextActivityThread(currentThread, update);
          if (nextThread !== currentThread) {
            activeThreadsById.set(threadKey, nextThread);
            threadChanged = true;
          }
        }
        const existingUpdates = threadUpdates.get(threadKey);
        if (existingUpdates) {
          existingUpdates.push(update);
        } else {
          threadUpdates.set(threadKey, [update]);
        }
        touchedBuddyThreadKeys.set(threadKey, { running, listNeedsAttention });
        if (
          threadChanged ||
          itemReadReceiptChanged ||
          Boolean(activityDescriptor) ||
          curStore.getTargetThreadId() === threadKey
        ) {
          traceItems.push(item);
        }
        if (!entry.storeApplied) {
          curStore.applyRemotePush(item, curPushCallbacks);
        }
      }

      for (const [deviceId, threadKeys] of unlistedKeysByDevice) {
        if (threadKeys.size > 0) void countFromActiveRows(deviceId, threadKeys);
      }

      if (traceItems.length > 0) {
        curShared.setSyncDiag((prev) => {
          let next = prev;
          for (const item of traceItems) {
            next = pushTraceEvent(next, {
              id: curShared.diagSeqRef.current++,
              at: nowMs,
              deviceId: item.deviceId,
              channel: item.channel,
              detail: item.sessionId ? `session:${item.sessionId.slice(0, 8)}` : 'global',
            });
          }
          return next;
        });
      }
      if (readReceiptChanged) {
        curNotifications.setReadReceiptTick((n) => n + 1);
      }
      if (threadUpdates.size === 0) return;

      const applyThreadActivityUpdates = (prev: UnifiedThread[]): UnifiedThread[] => {
        let changed = false;
        const next = prev.map((t) => {
          const updates = threadUpdates.get(t.id);
          if (!updates) return t;
          let cur = t;
          for (const u of updates) {
            cur = computeNextActivityThread(cur, u);
          }
          if (cur === t) return t;
          changed = true;
          return cur;
        });
        return changed ? next : prev;
      };

      const currentThreads = curShared.threadsRef.current;
      const nextThreads = applyThreadActivityUpdates(currentThreads);
      if (nextThreads !== currentThreads) {
        curShared.threadsRef.current = nextThreads;
        curShared.setThreads((prev) =>
          prev === nextThreads ? prev : applyThreadActivityUpdates(prev),
        );
      } else {
        curShared.setThreads((prev) =>
          prev === currentThreads ? prev : applyThreadActivityUpdates(prev),
        );
      }

      const currentDeep = curShared.deepLinkThreadRef?.current;
      if (currentDeep) {
        const deepUpdates = threadUpdates.get(currentDeep.id);
        if (deepUpdates) {
          let nextDeep = currentDeep;
          for (const u of deepUpdates) {
            nextDeep = computeNextActivityThread(nextDeep, u);
          }
          if (nextDeep !== currentDeep) {
            curShared.deepLinkThreadRef.current = nextDeep;
            curShared.setDeepLinkThread?.(nextDeep);
          }
        }
      }

      if (curShared.buddiesRef.current.length > 0) {
        curShared.setBuddies((prev) => {
          let changed = false;
          const next = prev.map((b) => {
            const members =
              curShared.statusModeRef.current === 'active'
                ? listAttentionThreadsForBuddy(nextThreads, b)
                : [];
            const directTouch = b.canonicalThreadId
              ? touchedBuddyThreadKeys.get(b.canonicalThreadId)
              : undefined;
            let touchedMember: { running: boolean; listNeedsAttention: boolean } | undefined;
            for (const member of members) {
              const hit = touchedBuddyThreadKeys.get(member.id);
              if (hit) {
                touchedMember = hit;
                break;
              }
            }
            if (!directTouch && !touchedMember) return b;
            const fallbackTouch = directTouch ?? touchedMember!;
            const nextRunning =
              members.length > 0
                ? members.some((t) => t.running)
                : (fallbackTouch.running && b.executorOnline) || b.running;
            const nextNeedsYou =
              members.length > 0
                ? members.some((t) => t.needsYou)
                : fallbackTouch.listNeedsAttention || b.needsYou;
            if (nextRunning === b.running && nextNeedsYou === b.needsYou) return b;
            changed = true;
            return { ...b, running: nextRunning, needsYou: nextNeedsYou };
          });
          return changed ? next : prev;
        });
      }
    };

    const flushPendingTerminalActivities = () => {
      if (terminalActivityTimer !== null) {
        clearTimeout(terminalActivityTimer);
        terminalActivityTimer = null;
      }
      terminalActivityBurstCount = 0;
      if (pendingTerminalActivities.length === 0) return;
      const drained = pendingTerminalActivities;
      pendingTerminalActivities = [];
      pendingTerminalThreadIds.clear();
      applySessionActivityBatch(drained);
    };

    const unsubscribe = api.subscribeEvents((event) => {
      const {
        shared,
        store,
        liveInteractionIds,
        unsentRetryTracker,
        threadTabsRef,
        setThreadTabsByThread,
        session,
        sync,
        notifications,
        pending,
        leaveDeletedThreadRef,
      } = paramsRef.current;

      const pushCallbacks = buildPushCallbacks(paramsRef.current);

      if (event.type !== 'remote-push' && event.type !== 'auth' && event.type !== 'log') {
        if (pendingTerminalActivities.length > 0) {
          flushPendingTerminalActivities();
        }
      }

      const refreshDeepLinkProjectName = (targetDeviceId?: string) => {
        shared.setDeepLinkThread((prev) => {
          if (!prev || !prev.projectDir) return prev;
          if (targetDeviceId && prev.executorId !== targetDeviceId) return prev;
          const cachedAliases = api.peekCachedRunnerProjectAliases(prev.executorId);
          if (!cachedAliases) return prev;
          const parsedAliases = toProjectAliasMap(cachedAliases);
          const nextProjectName = resolveWorkdirDisplayName(prev.projectDir, {
            aliases: parsedAliases.aliases,
            platform: parsedAliases.platform,
            remoteHostId: prev.remoteHostId ?? null,
          });
          if (nextProjectName === prev.projectName) return prev;
          const updated = { ...prev, projectName: nextProjectName };
          shared.deepLinkThreadRef.current = updated;
          return updated;
        });
      };

      const updateThreads = (
        transform: (prev: UnifiedThread[]) => UnifiedThread[],
      ): UnifiedThread[] => {
        const current = shared.threadsRef.current;
        const next = transform(current);
        if (next !== current) {
          shared.threadsRef.current = next;
        }
        shared.setThreads((prev) => (prev === next ? prev : transform(prev)));
        return next;
      };

      if (event.type === 'tab-leadership') {
        const wasLeader = shared.tabLeadershipRef.current === 'leader';
        shared.setTabLeadership(event.data);
        shared.tabLeadershipRef.current = event.data;
        if (wasLeader && event.data !== 'leader') {
          sync.threadsSyncSeqRef.current += 1;
          shared.setLoadingStatusSwitch(false);
        }
        if (event.data === 'leader' && shared.authRef.current?.authenticated) {
          if (shared.controllerStatusRef.current === 'online') {
            sync.scheduleThreadsSync('tab:leader', true);
            const curId = store.getTargetThreadId();
            if (curId) {
              void session.subscribeActiveThread(curId);
              void session.loadMessagesForThread(curId, 'leader:resubscribe', { silent: true });
            }
          }
        }
        return;
      }

      if (event.type === 'thread-live-generation-cleared') {
        store.clearLiveGenerationFor(event.data.threadIds);
        return;
      }

      if (event.type === 'thread-error-attention-expired') {
        const expiredSet = new Set(event.data.threadIds);
        const nextThreads = updateThreads((prev) => {
          let changed = false;
          const next = prev.map((t) => {
            if (!expiredSet.has(t.id)) return t;
            const hasPendingInteraction =
              liveInteractionIds.has(t.id) ||
              (t.pendingInteractionCount > 0 && t.unreadAttention !== true);
            if (hasPendingInteraction || isExemptErrorAttentionThread(t)) return t;
            const nextWaitingOn =
              t.waitingOn === 'user' ? resolveThreadWaitingOn(t, false) : t.waitingOn;
            if (
              !t.needsYou &&
              !t.hasError &&
              t.unreadAttention !== true &&
              t.pendingInteractionCount === 0 &&
              t.waitingOn === nextWaitingOn
            ) {
              return t;
            }
            changed = true;
            const { hasError: _hasError, ...rest } = t;
            return {
              ...rest,
              needsYou: false,
              unreadAttention: false,
              activityCompletionToken: null,
              pendingInteractionCount: 0,
              waitingOn: nextWaitingOn,
            };
          });
          return changed ? next : prev;
        });
        for (const threadKey of expiredSet) {
          const match = nextThreads.find((t) => t.id === threadKey);
          const isBuddyKey = shared.buddiesRef.current.some(
            (b) => b.canonicalThreadId === threadKey || b.memberThreadIds?.includes(threadKey),
          );
          if (!isBuddyKey && (!match || !match.needsYou)) {
            deleteActiveRowLookup(threadKey);
            notifications.setThreadActiveAttention(threadKey, false);
            notifications.notificationTrackerRef.current.recordInteractionDismissed(threadKey, 0);
          }
        }
        return;
      }

      if (event.type === 'thread-live-state') {
        const snap = event.data;
        const retainedCreation = pending.pendingCreationsRef.current[snap.threadId];
        if (
          retainedCreation &&
          snap.inputProjection?.unsentInputs?.some(
            (entry) => entry.item.clientId === retainedCreation.clientId,
          )
        ) {
          pending.settleRetainedCreation(snap.threadId, retainedCreation);
          sync.scheduleThreadsSync('pending-retained-push', true, [retainedCreation.executorId]);
        }
        if (snap.inputProjection && snap.threadId !== store.getTargetThreadId()) {
          unsentRetryTracker.settle(snap.threadId, snap.inputProjection, () => false);
        }
        store.applyLiveStateSnapshot(snap, {
          setInteractionsKnown: false,
          onClearAwaitingTurnStart: session.clearAwaitingTurnStart,
        });
        return;
      }

      const applyDeletedThreadRemoval = (
        threadKey: string,
        opts?: { preserveInFlightDeepLink?: boolean },
      ) => {
        const removedThread =
          shared.threadsRef.current.find((t) => t.id === threadKey) ??
          (shared.deepLinkThreadRef?.current?.id === threadKey
            ? shared.deepLinkThreadRef.current
            : null) ??
          (api.getCachedThreads('active')?.threads ?? []).find((t) => t.id === threadKey) ??
          (api.getCachedThreads('archived')?.threads ?? []).find((t) => t.id === threadKey) ??
          null;
        updateThreads((prev) => {
          const filtered = prev.filter((t) => t.id !== threadKey);
          return filtered.length === prev.length ? prev : filtered;
        });
        deleteActiveRowLookup(threadKey);
        session.forgetThreadSessionState?.(threadKey);
        withdrawnQuestionStore.releaseThread(threadKey);
        notifications.setThreadActiveAttention(threadKey, false, { removed: true });
        void closeThreadNotifications(threadKey);
        const activeThreadsById = new Map<string, UnifiedThread>(
          (api.getCachedThreads('active')?.threads ?? []).map((t) => [t.id, t]),
        );
        if (shared.statusModeRef.current === 'active') {
          for (const t of shared.threadsRef.current) {
            activeThreadsById.set(t.id, t);
          }
        }
        const reconciled = reconcileBuddyAttentionAfterTerminalThreadPatch(
          shared.buddiesRef.current,
          [...activeThreadsById.values()],
          threadKey,
          removedThread,
        );
        if (reconciled.changed) {
          for (const upd of reconciled.badgeUpdates) {
            notifications.setThreadActiveAttention(upd.key, upd.needsAttention);
          }
          shared.buddiesRef.current = reconciled.buddies;
          shared.setBuddies(reconciled.buddies);
        }
        if (shared.deepLinkThreadRef.current?.id === threadKey) {
          shared.deepLinkThreadRef.current = null;
        }
        shared.setDeepLinkThread((prev) => (prev?.id === threadKey ? null : prev));
        const exitDeletedThread = () => {
          const latest = paramsRef.current;
          const activeBuddy = latest.shared.activeBuddyIdRef.current
            ? (latest.shared.buddiesRef.current.find(
                (b) => b.id === latest.shared.activeBuddyIdRef.current,
              ) ?? null)
            : null;
          const buddyFallback = activeBuddy
            ? (listThreadsForBuddy(
                latest.shared.threadsRef.current.filter(
                  (item) => item.id !== threadKey && item.status !== 'archived',
                ),
                activeBuddy,
              )[0] ?? null)
            : null;
          latest.leaveDeletedThreadRef.current(threadKey, buddyFallback);
        };
        if (
          opts?.preserveInFlightDeepLink &&
          shared.deepLinkInFlightRef.current.has(threadKey) &&
          store.getTargetThreadId() !== threadKey
        ) {
          return;
        }
        const pendingDelete = api.getInFlightLocalThreadDelete(threadKey);
        if (pendingDelete) {
          const startScope = shared.authScopeKeyRef.current;
          const startSessionGen = shared.authSessionGenRef.current;
          void pendingDelete.finally(() => {
            queueMicrotask(() => {
              if (disposed) return;
              const latest = paramsRef.current;
              if (
                latest.shared.authScopeKeyRef.current !== startScope ||
                latest.shared.authSessionGenRef.current !== startSessionGen
              ) {
                return;
              }
              exitDeletedThread();
            });
          });
        } else {
          exitDeletedThread();
        }
      };

      if (event.type === 'threads-changed') {
        if (
          (event.data.reason === 'delete' || event.data.reason === 'missing') &&
          typeof event.data.threadId === 'string'
        ) {
          applyDeletedThreadRemoval(event.data.threadId, {
            preserveInFlightDeepLink: event.data.reason === 'missing',
          });
        }
        if (shared.authRef.current?.authenticated && shared.controllerStatusRef.current === 'online') {
          sync.scheduleThreadsSync(`hub:${event.data.reason}`, true);
          if (event.data.reason === 'leader-buffer-overflow') {
            const curId = store.getTargetThreadId();
            if (curId) {
              const recoveredSnap = api.peekThreadLiveState(curId);
              store.liveRevision += 1;
              store.freshRevision += 1;
              store.batch(() => {
                store.patch({
                  streaming: recoveredSnap?.streaming ?? EMPTY_STREAMING,
                  inTurn: Boolean(recoveredSnap?.inTurn),
                  modelRetry: recoveredSnap?.modelRetry
                    ? { threadId: curId, progress: recoveredSnap.modelRetry }
                    : null,
                  backgroundToolWait: recoveredSnap?.backgroundToolWait
                    ? { threadId: curId, status: recoveredSnap.backgroundToolWait }
                    : null,
                  liveGeneration: recoveredSnap?.generation
                    ? { threadId: curId, generation: recoveredSnap.generation }
                    : null,
                  ...(recoveredSnap?.sessionUsage
                    ? { sessionUsage: { threadId: curId, usage: recoveredSnap.sessionUsage } }
                    : {}),
                  pendingInteractions: recoveredSnap?.pendingInteractions ?? [],
                });
                if (recoveredSnap?.inputProjection) {
                  store.applyInputProjection(curId, recoveredSnap.inputProjection);
                } else {
                  session.resetInputProjection();
                }
              });
              void session.loadMessagesForThread(curId, 'hub:buffer-overflow', {
                silent: true,
                forceReplace: true,
              });
            }
          }
        }
        return;
      }

      if (event.type === 'schedules-changed') {
        if (shared.authRef.current?.authenticated) {
          sync.scheduleSchedulesSync(false, event.data.executorId ?? null);
        }
        return;
      }

      if (event.type === 'pending-creations') {
        const payload = event.data;
        const prev = pending.pendingCreationsRef.current;
        let next: Record<string, PendingThreadCreation>;
        if (payload.snapshot) {
          next = {
            ...settledStoredCreations(shared.authScopeKeyRef.current),
            ...payload.snapshot,
          };
          for (const [id, existing] of Object.entries(prev)) {
            if (next[id] && existing.draftFiles?.some((f) => f.file !== null)) {
              next[id] = { ...next[id]!, draftFiles: existing.draftFiles };
            }
          }
        } else if (payload.patch) {
          next = { ...prev };
          for (const [id, entry] of Object.entries(payload.patch)) {
            if (entry === null) {
              delete next[id];
            } else {
              const existing = prev[id];
              next[id] = existing?.draftFiles?.some((f) => f.file !== null)
                ? { ...entry, draftFiles: existing.draftFiles }
                : entry;
            }
          }
        } else {
          return;
        }
        pending.pendingCreationsRef.current = next;
        pending.setPendingCreationsById(next);
        const curActiveId = store.getTargetThreadId();
        if (
          curActiveId &&
          session.pendingSubscribeThreadIdRef.current === curActiveId &&
          shared.controllerStatusRef.current === 'online'
        ) {
          const prevEntry = prev[curActiveId];
          const nextEntry = next[curActiveId];
          const becameReady =
            (nextEntry?.sessionCreated === true && !prevEntry?.sessionCreated) ||
            (Boolean(prevEntry && !prevEntry.sessionCreated) && !nextEntry);
          if (becameReady) {
            session.pendingSubscribeThreadIdRef.current = null;
            void session.subscribeActiveThread(curActiveId, session.subscribedThreadIdRef.current);
            void session.loadMessagesForThread(curActiveId, 'pending-created', { silent: true });
          }
        }
        return;
      }

      if (event.type === 'runner-removed') {
        const targetId = event.data.deviceId;
        const activeThreads =
          shared.statusModeRef.current === 'active'
            ? shared.threadsRef.current
            : (api.getCachedThreads('active')?.threads ?? []);
        const nextThreads = activeThreads.filter((th) => th.executorId !== targetId);
        const nextBuddies = shared.buddiesRef.current.filter((b) => b.executorId !== targetId);
        shared.setRunners((prev) => prev.filter((r) => r.deviceId !== targetId));
        updateThreads((prev) => {
          const filtered = prev.filter((th) => th.executorId !== targetId);
          return filtered.length === prev.length ? prev : filtered;
        });
        shared.setBuddies((prev) => prev.filter((b) => b.executorId !== targetId));
        shared.setSchedules((prev) => prev.filter((s) => s.executorId !== targetId));
        for (const key of unreadRowLookups.keys()) {
          if (isThreadOnDevice(key, targetId)) {
            unreadRowLookups.delete(key);
          }
        }
        for (const key of pluginPageRowLookups.keys()) {
          if (isThreadOnDevice(key, targetId)) {
            pluginPageRowLookups.delete(key);
          }
        }
        for (const key of verifiedRunningUnlistedPages) {
          if (isThreadOnDevice(key, targetId)) {
            verifiedRunningUnlistedPages.delete(key);
          }
        }
        session.forgetDeviceSessionState?.(targetId);
        notifications.syncActiveAttentionSnapshot(nextThreads, nextBuddies);
        sync.scheduleThreadsSync('runner-removed', true);
        return;
      }

      if (event.type === 'runner-renamed') {
        const { deviceId: targetId, name: nextName } = event.data;
        shared.setRunners((prev) =>
          prev.map((r) => (r.deviceId === targetId ? { ...r, name: nextName } : r)),
        );
        updateThreads((prev) => {
          let changed = false;
          const next = prev.map((th) => {
            if (th.executorId !== targetId) return th;
            changed = true;
            return { ...th, executorName: nextName };
          });
          return changed ? next : prev;
        });
        shared.setBuddies((prev) =>
          prev.map((b) => {
            if (b.executorId !== targetId) return b;
            const extraCount = (b.memberKeys?.length ?? 1) - 1;
            return {
              ...b,
              executorName: extraCount > 0 ? `${nextName} (+${extraCount})` : nextName,
            };
          }),
        );
        return;
      }

      if (event.type === 'cache-hydrated') {
        if (
          shared.authRef.current?.authenticated &&
          !sync.liveSyncedStatusesRef.current.has(shared.statusModeRef.current)
        ) {
          sync.applyHydratedThreadsSnapshot(shared.statusModeRef.current);
        }
        refreshDeepLinkProjectName();
        return;
      }

      if (event.type === 'device-config') {
        if (event.data.domains.includes('projectAliases')) {
          refreshDeepLinkProjectName(event.data.deviceId);
        }
        return;
      }

      if (event.type === 'auth') {
        const prevAuth = shared.authRef.current;
        const prevScope = shared.authScopeKeyRef.current;
        const next = event.data;
        const prevCacheScope =
          prevAuth?.authenticated && prevAuth.user?.id
            ? `${prevAuth.region}:${prevAuth.user.id}`
            : '';
        const nextCacheScope =
          next.authenticated && next.user?.id ? `${next.region}:${next.user.id}` : '';
        const nextScope = next.authenticated
          ? `${next.region}:${next.user?.id ?? ''}:${next.user?.orgId ?? ''}`
          : '';
        const authScopeSwitched =
          prevCacheScope !== '' && nextCacheScope !== '' && prevCacheScope !== nextCacheScope;
        shared.authRef.current = next;
        shared.authScopeKeyRef.current = nextScope;
        syncAccountCacheScope(nextScope, formatUserCacheScope(next));
        shared.setAuth(next);
        if (!next.authenticated || authScopeSwitched || prevScope !== nextScope) {
          discardPendingTerminalActivities();
          clearActiveRowLookups();
          const resetKey = nextScope ? `${nextScope}\0${formatUserCacheScope(next)}` : '';
          session.clearThreadSessionState?.(resetKey, {
            force: !next.authenticated || authScopeSwitched,
          });
          if (!next.authenticated || authScopeSwitched || prevScope !== '') {
            notifications.clearActiveAttention?.();
          }
        }
        if (!next.authenticated || authScopeSwitched) {
          diagnosticsReporter.clearPendingQueue();
          shared.lastControllerIssueSigRef.current = null;
          shared.setLogs([]);
          shared.setSyncDiag(INITIAL_SYNC_DIAGNOSTICS);
          shared.authSessionGenRef.current += 1;
          sync.threadsSyncSeqRef.current += 1;
          sync.liveSyncedStatusesRef.current.clear();
          sync.cleanSyncedStatusesRef.current.clear();
          sync.resetScheduleSyncState(true);
          shared.deepLinkThreadRef.current = null;
          shared.setDeepLinkThread(null);
          shared.setDeepLinkUnavailableId(null);
          shared.deepLinkInFlightRef.current.clear();
          shared.deepLinkFailedKeyRef.current.clear();
          shared.deepLinkCacheCheckedRef.current.clear();
          session.pendingSubscribeThreadIdRef.current = null;
          session.subscribedThreadIdRef.current = null;
          session.threadOpenEpochRef.current += 1;
          store.freshRevision += 1;
          threadTabsRef.current = {};
          shared.threadsRef.current = [];
          shared.setThreads([]);
          shared.setSchedules([]);
          shared.setFailedScheduleRunnerIds(new Set());
          shared.setScheduleListState('loading');
          shared.setDeviceListState('loading');
          shared.buddiesRef.current = [];
          shared.setBuddies([]);
          shared.runnersRef.current = [];
          shared.setRunners([]);
          shared.onlineEpochRef.current += 1;
          shared.recentPresenceByDeviceRef.current.clear();
          shared.setRunnersFreshTracked(false);
          shared.setLiveOnlineDeviceIds((prev) => (prev.size > 0 ? new Set() : prev));
          shared.setPresenceCheck(resetPresenceCheck);
          setThreadTabsByThread({});
          session.clearActiveThreadView();
          shared.setCommandPaletteOpen(false);
          shared.setSearchOpen(false);
          shared.setSearchQuery('');
          shared.setLoadingStatusSwitch(false);
        }
        if (next.authenticated) {
          const controllerOnline = shared.controllerStatusRef.current === 'online';
          if (
            shouldSyncOnAuthEvent({
              prev: prevAuth,
              next,
              controllerOnline,
              hasLiveSynced: sync.cleanSyncedStatusesRef.current.has(shared.statusModeRef.current),
            })
          ) {
            sync.scheduleThreadsSync('event:auth', true);
          }
          if (
            shouldSyncOnAuthEvent({
              prev: prevAuth,
              next,
              controllerOnline,
              hasLiveSynced: sync.schedulesLiveSyncedRef.current,
            })
          ) {
            sync.scheduleSchedulesSync(true);
          }
        }
        return;
      }

      if (event.type === 'status') {
        const next = event.data as ControllerStatus;
        const prevControllerStatus = shared.controllerStatusRef.current;
        shared.setController(next);
        shared.controllerStatusRef.current = next.status;
        const issueDiag = buildControllerIssueDiagnostic(next.issue, {
          status: next.status,
          agentNetActive: next.agentNetActive,
          primaryEncrypted: next.primaryEncrypted,
        });
        if (issueDiag && issueDiag.signature !== shared.lastControllerIssueSigRef.current) {
          diagnosticsReporter.record({
            level: 'warn',
            category: 'transport-issue',
            code: issueDiag.code,
            message: issueDiag.message,
            meta: issueDiag.meta,
          });
        }
        shared.lastControllerIssueSigRef.current = issueDiag?.signature ?? null;
        if (next.issue?.kind !== 'device-removed') {
          shared.setRejoinDeviceError(null);
        }
        if (next.status !== 'online') {
          shared.onlineEpochRef.current += 1;
          shared.recentPresenceByDeviceRef.current.clear();
          shared.setRunnersFreshTracked(false);
          shared.setLiveOnlineDeviceIds((prev) => (prev.size > 0 ? new Set() : prev));
          shared.setPresenceCheck(restartPresenceCheck);
          shared.setRunners((prev) =>
            prev.some((r) => r.rttMs !== null)
              ? prev.map((r) => (r.rttMs !== null ? { ...r, rttMs: null } : r))
              : prev,
          );
          session.needsThreadResubscribeRef.current = true;
        } else {
          if (prevControllerStatus !== 'online') shared.setPresenceCheck(restartPresenceCheck);
          sync.heartbeatBackoffRef.current = createHeartbeatBackoffState();
          sync.scheduleThreadsSync('status:online', true);
          sync.scheduleSchedulesSync(true);
          const curId = store.getTargetThreadId();
          if (
            session.needsThreadResubscribeRef.current ||
            (curId && session.pendingSubscribeThreadIdRef.current === curId)
          ) {
            session.needsThreadResubscribeRef.current = false;
            if (curId) {
              void session.subscribeActiveThread(curId);
              void session.loadMessagesForThread(curId, 'status:resubscribe', { silent: true });
            }
          }
        }
        return;
      }

      if (event.type === 'issue') {
        const nextIssue =
          event.data &&
          typeof event.data === 'object' &&
          typeof (event.data as { kind?: unknown }).kind === 'string'
            ? {
                kind: (event.data as { kind: string }).kind,
                ...(typeof (event.data as { detail?: unknown }).detail === 'string'
                  ? { detail: (event.data as { detail: string }).detail }
                  : {}),
              }
            : null;
        shared.setController((prev) => (prev ? { ...prev, issue: nextIssue } : prev));
        const issueDiag = buildControllerIssueDiagnostic(nextIssue, {
          status: shared.controllerStatusRef.current,
        });
        if (issueDiag && issueDiag.signature !== shared.lastControllerIssueSigRef.current) {
          diagnosticsReporter.record({
            level: 'warn',
            category: 'transport-issue',
            code: issueDiag.code,
            message: issueDiag.message,
            meta: issueDiag.meta,
          });
        }
        shared.lastControllerIssueSigRef.current = issueDiag?.signature ?? null;
        if (nextIssue?.kind !== 'device-removed') {
          shared.setRejoinDeviceError(null);
        }
        return;
      }

      if (event.type === 'devices') {
        const snap = event.data as
          | { runners?: RunnerDevice[]; directoryConfirmed?: boolean; directoryComplete?: boolean }
          | undefined;
        if (shared.controllerStatusRef.current === 'online' && Array.isArray(snap?.runners)) {
          const snapshotOnlineCount = snap.runners.filter(
            (r) => r.online && r.remoteControlEnabled,
          ).length;
          shared.setDeviceListState(isCompleteDirectorySnapshot(snap) ? 'loaded' : 'failed');
          if (snap.directoryConfirmed !== false || snapshotOnlineCount > 0) {
            const canMergePartial = shared.runnersFreshRef.current;
            shared.setRunners((prev) =>
              snap.directoryComplete === false && canMergePartial
                ? mergePartialRunners(prev, snap.runners!)
                : snap.runners!,
            );
            const completeDir = isCompleteDirectorySnapshot(snap);
            const runnerOnlineById = new Map(
              snap.runners!.map((r) => [r.deviceId, Boolean(r.online && r.remoteControlEnabled)]),
            );
            updateThreads((prev) => {
              let hasAffected = false;
              const next = prev.map((t) => {
                const listedOnline = runnerOnlineById.get(t.executorId);
                if (listedOnline === false || (listedOnline === undefined && completeDir)) {
                  const updated = clearThreadRunningForOffline(t);
                  if (updated === t) return t;
                  hasAffected = true;
                  return updated;
                }
                if (listedOnline === true && !t.executorOnline) {
                  hasAffected = true;
                  return markThreadOnlineIdle(t);
                }
                return t;
              });
              return hasAffected ? next : prev;
            });
            forgetOfflinePluginPagePhases((executorId) => {
              const listedOnline = runnerOnlineById.get(executorId);
              return listedOnline === false || (listedOnline === undefined && completeDir);
            });
            shared.setRunnersFreshTracked(true, completeDir);
            shared.setLiveOnlineDeviceIds((prev) => (prev.size > 0 ? new Set() : prev));
            shared.directoryEvidenceEpochRef.current = ++shared.presenceEpochRef.current;
            shared.setPresenceCheck((prev) =>
              noteDirectory(
                prev,
                snap.runners!,
                snap.directoryConfirmed !== false && snap.directoryComplete !== false,
              ),
            );
          } else {
            shared.directoryEvidenceEpochRef.current = ++shared.presenceEpochRef.current;
            shared.setRunnersDirectoryComplete(false);
          }
        }
        return;
      }

      if (event.type === 'presence') {
        const snap = event.data as
          | {
              deviceId?: string;
              online?: boolean;
              remoteControlEnabled?: boolean;
              busy?: boolean;
              lastSeenAt?: number | string | null;
              becameConnectable?: boolean;
              connectivityChanged?: boolean;
            }
          | undefined;
        if (snap?.deviceId) {
          const parsedLastSeen =
            typeof snap.lastSeenAt === 'number' &&
            Number.isFinite(snap.lastSeenAt) &&
            snap.lastSeenAt > 0
              ? snap.lastSeenAt
              : typeof snap.lastSeenAt === 'string' && snap.lastSeenAt.trim()
                ? Date.parse(snap.lastSeenAt) || 0
                : 0;
          const fallbackOfflineAt = !snap.online ? Date.now() : 0;
          const presenceEpoch = ++shared.presenceEpochRef.current;
          shared.recentPresenceByDeviceRef.current.set(snap.deviceId, {
            epoch: presenceEpoch,
            online: Boolean(snap.online),
            remoteControlEnabled:
              typeof snap.remoteControlEnabled === 'boolean'
                ? snap.remoteControlEnabled
                : undefined,
            busy: typeof snap.busy === 'boolean' ? snap.busy : undefined,
            lastSeenAt: Math.max(parsedLastSeen, fallbackOfflineAt),
          });
          const deviceId = snap.deviceId;
          if (shared.controllerStatusRef.current === 'online') {
            shared.setPresenceCheck((prev) =>
              notePresence(
                prev,
                deviceId,
                Boolean(snap.online) && snap.remoteControlEnabled !== false,
              ),
            );
          }
          if (
            shared.controllerStatusRef.current === 'online' &&
            snap.online &&
            snap.remoteControlEnabled !== false
          ) {
            shared.setLiveOnlineDeviceIds((prev) => {
              if (prev.has(deviceId)) return prev;
              const next = new Set(prev);
              next.add(deviceId);
              return next;
            });
          } else if (!snap.online || snap.remoteControlEnabled === false) {
            shared.setLiveOnlineDeviceIds((prev) => {
              if (!prev.has(deviceId)) return prev;
              const next = new Set(prev);
              next.delete(deviceId);
              return next;
            });
          }
          shared.setRunners((prev) =>
            prev.map((r) =>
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
                    lastSeenAt: Math.max(
                      r.lastSeenAt || 0,
                      parsedLastSeen,
                      r.online && !snap.online ? fallbackOfflineAt : 0,
                    ),
                  }
                : r,
            ),
          );
          if (!snap.online || snap.remoteControlEnabled === false) {
            updateThreads((prev) => {
              let hasAffected = false;
              const next = prev.map((t) => {
                if (t.executorId !== snap.deviceId) return t;
                const updated = clearThreadRunningForOffline(t);
                if (updated === t) return t;
                hasAffected = true;
                return updated;
              });
              return hasAffected ? next : prev;
            });
            forgetOfflinePluginPagePhases((executorId) => executorId === snap.deviceId);
            shared.setSchedules((prev) =>
              prev.map((s) =>
                s.executorId === snap.deviceId ? { ...s, executorOnline: false, running: false } : s,
              ),
            );
          } else {
            updateThreads((prev) => {
              let hasAffected = false;
              const next = prev.map((t) => {
                if (t.executorId !== snap.deviceId || t.executorOnline) return t;
                hasAffected = true;
                return markThreadOnlineIdle(t);
              });
              return hasAffected ? next : prev;
            });
          }
        }
        if (snap?.connectivityChanged !== false) {
          shared.setSyncDiag((prev) =>
            pushTraceEvent(prev, {
              id: shared.diagSeqRef.current++,
              at: Date.now(),
              deviceId: snap?.deviceId ?? 'unknown',
              channel: 'presence',
              detail: snap?.online ? 'online' : 'offline',
            }),
          );
        }
        if (snap?.becameConnectable) {
          sync.scheduleThreadsSync('event:presence:online');
          sync.scheduleSchedulesSync(false, snap.deviceId ?? null);
        }
        if (
          snap?.deviceId &&
          snap.online &&
          snap.remoteControlEnabled !== false &&
          shared.controllerStatusRef.current === 'online'
        ) {
          const pendingSubId = session.pendingSubscribeThreadIdRef.current;
          if (
            pendingSubId &&
            pendingSubId === store.getTargetThreadId() &&
            parseThreadKey(pendingSubId)?.executorId === snap.deviceId
          ) {
            void session.subscribeActiveThread(pendingSubId);
            void session.loadMessagesForThread(pendingSubId, 'presence:subscribe', {
              silent: true,
            });
          }
        }
        return;
      }

      if (event.type === 'link-closed') {
        const info = event.data as { deviceId?: string; payload?: { reason?: unknown } } | undefined;
        const closeReason =
          typeof info?.payload?.reason === 'string' && info.payload.reason.length > 0
            ? info.payload.reason
            : undefined;
        const shouldResync = shouldSyncOnLinkClosed(info?.payload);
        if (info?.deviceId) {
          shared.setRunners((prev) =>
            prev.map((r) =>
              r.deviceId === info.deviceId ? { ...r, linked: false, rttMs: null } : r,
            ),
          );
        }
        shared.setSyncDiag((prev) =>
          pushTraceEvent(prev, {
            id: shared.diagSeqRef.current++,
            at: Date.now(),
            deviceId: info?.deviceId ?? 'unknown',
            channel: 'link-closed',
            detail: closeReason ?? '—',
          }),
        );
        if (shouldResync) {
          sync.scheduleThreadsSync(
            'event:link-closed',
            false,
            info?.deviceId ? [info.deviceId] : null,
          );
        } else if (info?.deviceId) {
          sync.syncSchedulerRef.current?.cancelPendingLinkClosedForRunner(info.deviceId);
        }
        return;
      }

      if (event.type === 'log') {
        shared.appendLog(event.data as LogEntry);
        return;
      }

      if (event.type === 'thread-history-revalidated') {
        store.applyHistoryRevalidation(event.data, () => session.captureScrollAnchorRef.current?.());
        return;
      }

      if (event.type !== 'remote-push') return;

      const push = readRemotePush(event.data);
      if (!push) return;
      const { deviceId, channel } = push;

      if (push.kind === 'session-activity') {
        if (
          isUnknownHistoricalCompletedActivity(
            push,
            paramsRef.current,
            pendingTerminalThreadIds,
          )
        ) {
          if (push.attention === false) {
            notifications.setThreadActiveAttention(push.threadId, false);
            void closeThreadNotifications(push.threadId);
          }
          return;
        }
        const receiptScope = shared.authScopeKeyRef.current;
        const receiptSessionGen = shared.authSessionGenRef?.current ?? 0;
        if (push.classified === 'completed' || push.classified === 'error') {
          store.applyRemotePush(push, pushCallbacks);
          const terminalEntry = {
            push,
            authScope: receiptScope,
            sessionGen: receiptSessionGen,
            storeApplied: true,
          };
          const now = Date.now();
          if (now - lastTerminalActivityAt > TERMINAL_ACTIVITY_BURST_RESET_MS) {
            terminalActivityBurstCount = 0;
          }
          terminalActivityBurstCount += 1;
          lastTerminalActivityAt = now;
          if (
            terminalActivityBurstCount < TERMINAL_ACTIVITY_BURST_THRESHOLD &&
            terminalActivityTimer === null
          ) {
            applySessionActivityBatch([terminalEntry]);
            return;
          }
          pendingTerminalActivities.push(terminalEntry);
          pendingTerminalThreadIds.add(push.threadId);
          if (terminalActivityTimer === null) {
            terminalActivityTimer = setTimeout(() => {
              terminalActivityTimer = null;
              if (disposed) {
                pendingTerminalActivities = [];
                pendingTerminalThreadIds.clear();
                terminalActivityBurstCount = 0;
                return;
              }
              flushPendingTerminalActivities();
            }, TERMINAL_ACTIVITY_EMIT_WINDOW_MS);
          }
          return;
        }
        if (pendingTerminalActivities.length > 0) {
          flushPendingTerminalActivities();
        }
        applySessionActivityBatch([
          {
            push,
            authScope: receiptScope,
            sessionGen: receiptSessionGen,
            storeApplied: false,
          },
        ]);
        return;
      }

      if (pendingTerminalActivities.length > 0) {
        flushPendingTerminalActivities();
      }

      if (channel !== 'maker:event') {
        shared.setSyncDiag((prev) =>
          pushTraceEvent(prev, {
            id: shared.diagSeqRef.current++,
            at: Date.now(),
            deviceId,
            channel,
            detail: push.sessionId ? `session:${push.sessionId.slice(0, 8)}` : 'global',
          }),
        );
      }

      if (push.kind === 'task-tags-changed') {
        updateCachedTagCatalog(shared.authScopeKeyRef.current, deviceId, push.tags);
        updateThreads((prev) => {
          let changed = false;
          const next = prev.map((th) => {
            if (th.executorId !== deviceId || !th.tags || th.tags.length === 0) return th;
            changed = true;
            return { ...th, tags: reconcileTaskTags(th.tags, push.tags) };
          });
          return changed ? next : prev;
        });
        sync.scheduleThreadsSync(`push:${channel}`, false, [deviceId]);
        return;
      }

      if (
        push.kind === 'session-created' ||
        push.kind === 'session-patched' ||
        (push.kind !== 'bots-changed' && isRunnerMetaInvalidation(push))
      ) {
        if (push.kind === 'session-patched' && push.threadId && push.patch) {
          const { threadId: threadKey, patch } = push;
          session.applySessionModelFieldsToThread(threadKey, patch, { authoritative: true });
          const intentUpdate = resolveSessionPatchModelSwitchIntent(patch);
          if (intentUpdate.present) {
            session.modelSwitchIntentsByThreadRef.current.set(threadKey, intentUpdate.intent);
            session.bumpThreadModelIntentRev?.(threadKey);
          }
          if (
            'title' in patch ||
            'pinnedAt' in patch ||
            'snoozedUntil' in patch ||
            'userSendAt' in patch ||
            'tags' in patch ||
            'orcaRole' in patch ||
            'orcaLeadSessionId' in patch ||
            'orcaRemoteLead' in patch ||
            'archivedAt' in patch ||
            'inboxHandledAt' in patch ||
            'imInboxBound' in patch ||
            'interruptedTurnStartedAt' in patch ||
            'autoContinuePending' in patch
          ) {
            updateThreads((prev) => applySessionMetadataPatchToThreads(prev, threadKey, patch));
            const curDeep = shared.deepLinkThreadRef?.current;
            if (curDeep?.id === threadKey) {
              const nextDeep = applySessionMetadataPatchToThreads([curDeep], threadKey, patch)[0];
              if (nextDeep && nextDeep !== curDeep) {
                shared.deepLinkThreadRef.current = nextDeep;
                shared.setDeepLinkThread?.(nextDeep);
              }
            }
          }
          if ('pluginPageActivityPhase' in patch) {
            applyPluginPagePhase(deviceId, threadKey, patch.pluginPageActivityPhase);
          }
          if (push.status === 'archived' || push.status === 'active') {
            const curDeep = shared.deepLinkThreadRef?.current;
            if (curDeep?.id === threadKey && curDeep.status !== push.status) {
              const nextDeep: UnifiedThread = { ...curDeep, status: push.status };
              shared.deepLinkThreadRef.current = nextDeep;
              shared.setDeepLinkThread?.(nextDeep);
            }
          }
          const activityTs = parseMessageTimestamp(patch.lastActivityAt ?? patch.userSendAt);
          if (activityTs != null) {
            updateThreads((prev) => {
              let changed = false;
              const next = prev.map((t) => {
                if (t.id !== threadKey) return t;
                changed = true;
                return { ...t, updatedAt: Math.max(t.updatedAt, activityTs) };
              });
              return changed ? next : prev;
            });
          }
          if (push.status === 'deleted') {
            applyDeletedThreadRemoval(threadKey);
          } else if (push.status === 'archived') {
            const removedThread =
              shared.threadsRef.current.find((t) => t.id === threadKey) ??
              (shared.deepLinkThreadRef?.current?.id === threadKey
                ? shared.deepLinkThreadRef.current
                : null) ??
              (api.getCachedThreads('active')?.threads ?? []).find((t) => t.id === threadKey) ??
              (api.getCachedThreads('archived')?.threads ?? []).find((t) => t.id === threadKey) ??
              null;
            if (shared.statusModeRef.current === 'active') {
              updateThreads((prev) => {
                const filtered = prev.filter((t) => t.id !== threadKey);
                return filtered.length === prev.length ? prev : filtered;
              });
            }
            deleteActiveRowLookup(threadKey);
            notifications.setThreadActiveAttention(threadKey, false, { removed: true });
            void closeThreadNotifications(threadKey);
            const activeThreadsById = new Map<string, UnifiedThread>(
              (api.getCachedThreads('active')?.threads ?? []).map((t) => [t.id, t]),
            );
            if (shared.statusModeRef.current === 'active') {
              for (const t of shared.threadsRef.current) {
                activeThreadsById.set(t.id, t);
              }
            }
            const reconciled = reconcileBuddyAttentionAfterTerminalThreadPatch(
              shared.buddiesRef.current,
              [...activeThreadsById.values()],
              threadKey,
              removedThread,
            );
            if (reconciled.changed) {
              for (const upd of reconciled.badgeUpdates) {
                notifications.setThreadActiveAttention(upd.key, upd.needsAttention);
              }
              shared.buddiesRef.current = reconciled.buddies;
              shared.setBuddies(reconciled.buddies);
            }
          }
          store.applyRemotePush(push, pushCallbacks);
        }
        sync.scheduleThreadsSync(`push:${channel}`, false, [deviceId]);
        return;
      }

      if (push.kind === 'interaction-request') {
        const { threadId: threadKey, request: req, requestId } = push;
        const capturedScope = shared.authScopeKeyRef.current;
        const meta = notifications.resolveThreadNotificationMeta(threadKey);
        const notificationDescriptor =
          notifications.notificationTrackerRef.current.recordInteractionRequest({
            threadId: threadKey,
            requestId,
            title: meta.title,
            body: notifications.formatInteractionNotificationBody(req),
            url: meta.url,
            accountScope: capturedScope || null,
            context: notifications.getNotificationContext(),
          });
        if (notificationDescriptor) {
          void showNaraNotification(
            notificationDescriptor,
            (openPayload) => notifications.handleOpenNotificationRef.current(openPayload),
            () =>
              Boolean(capturedScope) &&
              shared.authScopeKeyRef.current === capturedScope &&
              notifications.notificationsEnabledRef.current,
          );
        }
        deleteActiveRowLookup(threadKey);
        notifications.setThreadActiveAttention(threadKey, true, { openQuestion: true });
        liveInteractionIds.add(threadKey, requestId);
        const nextThreads = updateThreads((prev) => {
          let changed = false;
          const next = prev.map((t) => {
            if (t.id !== threadKey) return t;
            changed = true;
            const { hasError: _hasError, ...rest } = t;
            return {
              ...rest,
              needsYou: true,
              unreadAttention: false,
              activityCompletionToken: null,
              waitingOn: 'user' as const,
              pendingInteractionCount: t.pendingInteractionCount + 1,
            };
          });
          return changed ? next : prev;
        });
        const curDeep = shared.deepLinkThreadRef?.current;
        if (curDeep?.id === threadKey) {
          const { hasError: _hasError, ...rest } = curDeep;
          const nextDeep: UnifiedThread = {
            ...rest,
            needsYou: true,
            unreadAttention: false,
            activityCompletionToken: null,
            waitingOn: 'user' as const,
            pendingInteractionCount: curDeep.pendingInteractionCount + 1,
          };
          shared.deepLinkThreadRef.current = nextDeep;
          shared.setDeepLinkThread?.(nextDeep);
        }
        shared.setBuddies((prev) => {
          let changed = false;
          const next = prev.map((b) => {
            const belongs =
              b.canonicalThreadId === threadKey ||
              (shared.statusModeRef.current === 'active' &&
                listAttentionThreadsForBuddy(nextThreads, b).some((t) => t.id === threadKey));
            if (!belongs || b.needsYou) return b;
            changed = true;
            return { ...b, needsYou: true };
          });
          return changed ? next : prev;
        });
        store.applyRemotePush(push, pushCallbacks);
        return;
      }

      if (push.kind === 'interaction-dismissed') {
        const reqId = push.requestId;
        const activeId = store.getTargetThreadId();
        liveInteractionIds.dismiss(deviceId, reqId);
        if (push.reason === 'question_withdrawn') {
          withdrawnQuestionStore.retainDismissed(
            deviceId,
            push.threadId,
            reqId,
            push.withdrawalReason ?? '',
          );
        }
        if (!store.applyRemotePush(push, pushCallbacks)) {
          store.freshRevision += 1;
        }
        const dismissedThreadId =
          push.threadId ?? (activeId && isThreadOnDevice(activeId, deviceId) ? activeId : null);
        let remainingCount = 0;
        if (dismissedThreadId && dismissedThreadId === activeId) {
          remainingCount = store.getSnapshot().pendingInteractions.length;
        } else if (dismissedThreadId) {
          const target = shared.threadsRef.current.find((t) => t.id === dismissedThreadId);
          remainingCount = Math.max(0, (target?.pendingInteractionCount ?? 1) - 1);
          if (target) {
            updateThreads((prev) => {
              let changed = false;
              const next = prev.map((t) => {
                if (t.id !== dismissedThreadId) return t;
                changed = true;
                return { ...t, pendingInteractionCount: remainingCount };
              });
              return changed ? next : prev;
            });
          }
        }
        if (dismissedThreadId) {
          notifications.notificationTrackerRef.current.recordInteractionDismissed(
            dismissedThreadId,
            remainingCount,
          );
          if (remainingCount === 0) {
            deleteActiveRowLookup(dismissedThreadId);
            notifications.setThreadActiveAttention(dismissedThreadId, false);
            void closeThreadNotifications(dismissedThreadId);
          } else {
            void closeThreadNotifications(dismissedThreadId, reqId);
          }
        }
        sync.scheduleThreadsSync('push:interaction-dismissed', false, [deviceId]);
        return;
      }

      if (push.kind === 'messages-deleted') {
        forgetWorkMemory(push.threadId);
      } else if (push.kind === 'message-created') {
        const { threadId: threadKey, message: msg, preview } = push;
        if (msg.role === 'user' && msg.clientId) {
          const createdClientId = msg.clientId;
          unsentRetryTracker.settle(threadKey, null, (clientId) => clientId === createdClientId);
        }
        const pendingForKey = pending.pendingCreationsRef.current[threadKey];
        if (pendingForKey && isPendingCreationConfirmedByMessage(pendingForKey, msg)) {
          pending.updatePendingCreations((prev) => {
            if (!prev[threadKey]) return prev;
            const next = { ...prev };
            delete next[threadKey];
            return next;
          });
          if (shared.statusModeRef.current === 'active') {
            updateThreads((prev) => {
              if (prev.some((item) => item.id === threadKey)) return prev;
              return [{ ...pendingForKey.optimisticThread, running: true }, ...prev];
            });
          }
          sync.scheduleThreadsSync('pending-reconciled-push', true, [deviceId]);
        }
        updateThreads((prev) => {
          let changed = false;
          const next = prev.map((t) => {
            if (t.id !== threadKey) return t;
            const nextMessageCount =
              typeof t.messageCount === 'number' ? t.messageCount + 1 : undefined;
            if (!preview && nextMessageCount === undefined) return t;
            changed = true;
            return {
              ...t,
              ...(preview ? { preview } : {}),
              ...(nextMessageCount !== undefined ? { messageCount: nextMessageCount } : {}),
            };
          });
          return changed ? next : prev;
        });
      }

      store.applyRemotePush(push, pushCallbacks);
    });
    return () => {
      disposed = true;
      clearActiveRowLookups();
      discardPendingTerminalActivities();
      unsubscribe();
    };
  }, []);
}
