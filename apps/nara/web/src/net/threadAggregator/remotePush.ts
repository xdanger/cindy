import { normalizeTaskTags } from '@cindy/maker-shared';
import { reconcileLegacySessionErrorDeadline } from '@cindy/maker-shared/session-activity';
import { parsePluginPageActivityPhase } from '../../pluginPageActivity';
import { parseThreadTaskMove } from '../../taskMoveRecord';
import { isThreadOnDevice, parseOrcaRemoteLead } from '../../threadKey';
import { nextActivityCompletionToken, nextUnreadAttention } from '../../threadMarkRead';
import type { UnifiedThread } from '../../types';
import { collapseWorktreeDir } from '../projectNaming';
import {
  isRunnerMetaInvalidation,
  type DecodedRemotePush,
  type SessionPatchStatus,
} from '../remoteEvents';
import { applyRunnerTagCatalog } from './hydration';
import { recordLivePatch } from './livePatches';
import {
  applyResolvedProjectDisplay,
  asFastMode,
  asIsoTimestampOrNull,
  asNonBlankStringOrNull,
  asTimestamp,
  asTrimmedStringOrNull,
  isExemptErrorAttentionThread,
  MAX_LIVE_PATCH_ENTRIES,
  readPositiveTimeMs,
  resolveNextRunningActivityAt,
  resolveThreadWaitingOn,
  resolveWaitingOn,
} from './normalize';
import {
  clearThreadInteractionTracking,
  deleteErrorAttentionDeadline,
  invalidateRunnerMeta,
  resolveMonotonicErrorAttentionDeadline,
  setConfirmedManualUnread,
  setErrorAttentionDeadline,
  setLastActivityPushSeq,
} from './state';
import type {
  InFlightThreadActivity,
  LiveSessionFieldPatch,
  PendingCountKind,
  ThreadAggregatorContext,
} from './types';

function interactionDismissKey(key: string, reqId: string): string {
  return `${key}\0${reqId}`;
}

function addTrackedInteraction(
  store: Map<string, Set<string>>,
  key: string,
  reqId: string,
): boolean {
  let set = store.get(key);
  if (!set) {
    set = new Set();
    store.set(key, set);
  }
  if (set.has(reqId)) return false;
  set.add(reqId);
  return true;
}

function deleteTrackedInteraction(
  store: Map<string, Set<string>>,
  key: string,
  reqId: string,
): void {
  const set = store.get(key);
  if (set && set.delete(reqId) && set.size === 0) {
    store.delete(key);
  }
}

function recordDismissedInteraction(
  ctx: ThreadAggregatorContext,
  key: string,
  reqId: string,
): void {
  const dismissKey = interactionDismissKey(key, reqId);
  ctx.recentDismissedInteractions.delete(dismissKey);
  ctx.recentDismissedInteractions.add(dismissKey);
  while (ctx.recentDismissedInteractions.size > MAX_LIVE_PATCH_ENTRIES) {
    const oldest = ctx.recentDismissedInteractions.values().next().value as string | undefined;
    if (!oldest) break;
    ctx.recentDismissedInteractions.delete(oldest);
  }
}

function setPendingCountKind(
  ctx: ThreadAggregatorContext,
  key: string,
  kind: PendingCountKind | null,
): void {
  if (kind !== null) {
    ctx.pendingCountKind.set(key, kind);
  } else {
    ctx.pendingCountKind.delete(key);
  }
}

function hasLiveThreadBaseline(
  ctx: ThreadAggregatorContext,
  thread: UnifiedThread | undefined,
): thread is UnifiedThread {
  return (
    thread !== undefined &&
    (ctx.liveSyncedStatuses.has(`${thread.executorId}::${thread.status}`) ||
      Boolean(thread.isBuddyThread && ctx.liveSyncedBuddyRunners.has(thread.executorId)))
  );
}

function isKnownBuddySession(
  ctx: ThreadAggregatorContext,
  deviceId: string,
  sessionId: string,
  key: string,
): boolean {
  for (const buddy of ctx.buddyCache.values()) {
    if (
      buddy.canonicalThreadId === key ||
      buddy.memberThreadIds?.includes(key) ||
      (buddy.executorId === deviceId && buddy.sessionIds.includes(sessionId))
    ) {
      return true;
    }
  }
  return false;
}

function getOrCreateInFlightActivity(
  ctx: ThreadAggregatorContext,
  deviceId: string,
  key: string,
): InFlightThreadActivity | null {
  if ((ctx.inFlightRunnerSyncCounts.get(deviceId) ?? 0) <= 0) return null;
  let entry = ctx.inFlightThreadActivity.get(key);
  if (!entry) {
    entry = {
      deviceId,
      runningSeq: 0,
      clearedRunningSeq: 0,
      hasInteractionState: false,
      needsYou: false,
      pendingInteractionCount: 0,
      pendingCountKind: null,
      interactionSeq: 0,
      interactionLowerWindows: [],
      addedInFlightSeqs: new Map(),
      clearAttentionOnlySeq: 0,
      unreadAttentionSeq: 0,
      activityCompletionTokenSeq: 0,
      ordinaryErrorSeq: 0,
      hasOrdinaryErrorAttention: false,
      errorSeq: 0,
    };
    ctx.inFlightThreadActivity.set(key, entry);
  }
  return entry;
}

function applySessionActivityPush(
  ctx: ThreadAggregatorContext,
  push: Extract<DecodedRemotePush, { kind: 'session-activity' }>,
): boolean {
  const now = ctx.nowFn();
  const key = push.threadId;
  const thread = ctx.cache.get(key);
  const liveCount = ctx.liveInteractions.get(key)?.size ?? 0;
  const needsInteraction = push.classified === 'interaction' || push.attention === true;
  const clearsPhase =
    push.classified === 'running' ||
    push.classified === 'completed' ||
    push.classified === 'error';
  const clearsAttentionOnly = !needsInteraction && !clearsPhase && push.attention === false;
  const isCompletedClear = !needsInteraction && push.classified === 'completed' && push.attention === false;
  const running = push.classified === 'running';
  const runnerOffline =
    ctx.lastConnectable.get(push.deviceId) === false ||
    (thread !== undefined && !thread.executorOnline);
  if (running && runnerOffline) {
    return false;
  }
  const inFlight = getOrCreateInFlightActivity(ctx, push.deviceId, key);
  const hasLiveActiveBaseline =
    !runnerOffline &&
    ctx.runnerSyncedPresenceEpoch.get(push.deviceId) ===
      (ctx.runnerPresenceEpoch.get(push.deviceId) ?? 0);
  const explicitPushRunningAt = running ? readPositiveTimeMs(push.lastActivityAtMs) : undefined;
  const runningProgressFingerprint =
    push.workingPhase.length > 0 || push.compactDetail.length > 0
      ? `${push.workingPhase}\0${push.compactDetail}`
      : '';
  const prevFingerprint = ctx.lastRunningProgressFingerprint.get(key);
  const isDistinctFingerprintProgress =
    prevFingerprint !== undefined &&
    runningProgressFingerprint.length > 0 &&
    runningProgressFingerprint !== prevFingerprint;
  const isFirstRunningAfterInFlightClear =
    inFlight !== null && inFlight.clearedRunningSeq > 0 && !inFlight.running;
  const isFreshUnstampedProgress =
    running &&
    explicitPushRunningAt === undefined &&
    (isFirstRunningAfterInFlightClear ||
      ((hasLiveActiveBaseline || (inFlight !== null && inFlight.clearedRunningSeq > 0)) &&
        ((thread !== undefined && !thread.running && !(inFlight !== null && inFlight.running)) ||
          isDistinctFingerprintProgress)));
  const inFlightProgressCandidateAt =
    running &&
    explicitPushRunningAt === undefined &&
    inFlight !== null &&
    !hasLiveActiveBaseline &&
    isDistinctFingerprintProgress
      ? now
      : undefined;
  const fallbackRunningAt = isFreshUnstampedProgress ? now : undefined;
  if (running) {
    if (runningProgressFingerprint.length > 0) {
      ctx.lastRunningProgressFingerprint.set(key, runningProgressFingerprint);
    }
  } else {
    ctx.lastRunningProgressFingerprint.delete(key);
  }
  const currentPending = thread
    ? thread.pendingInteractionCount
    : inFlight?.hasInteractionState
      ? inFlight.pendingInteractionCount
      : 0;
  const currentKind: PendingCountKind | null = thread
    ? (ctx.pendingCountKind.get(key) ?? (thread.unreadAttention === true ? 'attention' : null))
    : inFlight?.hasInteractionState
      ? inFlight.pendingCountKind
      : null;
  const hasPendingInteraction =
    liveCount > 0 || (currentPending > 0 && currentKind !== 'attention');
  const isExemptThread =
    thread !== undefined
      ? isExemptErrorAttentionThread(thread)
      : isKnownBuddySession(ctx, push.deviceId, push.sessionId, key);
  const isOrdinaryErrorPush =
    push.classified === 'error' &&
    push.attention === true &&
    !hasPendingInteraction &&
    !ctx.failedWorktreeThreads.has(key) &&
    !isExemptThread;
  const errorDeadline = isOrdinaryErrorPush
    ? resolveMonotonicErrorAttentionDeadline(
        {
          occurredAtMs: push.lastActivityAtMs,
          turnStartedAtMs: ctx.threadTurnTimes.get(key)?.activeTurnStartedAt,
        },
        ctx.errorAttentionDeadlines.get(key),
        now,
      )
    : undefined;
  const clearsTrackedWaiting = clearsPhase || (clearsAttentionOnly && currentKind === 'attention');
  const signalKind: PendingCountKind =
    push.classified === 'interaction' ? 'synthesized' : 'attention';
  const nextKind: PendingCountKind | null = needsInteraction
    ? liveCount > 0
      ? null
      : currentPending === 0
        ? signalKind
        : currentKind === 'attention' && signalKind === 'synthesized'
          ? 'synthesized'
          : currentKind
    : null;
  const nextPending = needsInteraction ? Math.max(1, currentPending, liveCount) : liveCount;
  const nextNeedsYou = needsInteraction ? true : liveCount > 0;
  const seq = ++ctx.activityPushSeq;
  setLastActivityPushSeq(ctx, key, seq);
  if (
    push.classified === 'completed' &&
    push.attention === true &&
    !hasPendingInteraction &&
    typeof push.completionToken === 'string' &&
    push.completionToken.startsWith('manual:')
  ) {
    setConfirmedManualUnread(ctx, key, push.completionToken);
  } else if (
    push.attention === false ||
    running ||
    push.classified === 'interaction' ||
    push.classified === 'error' ||
    hasPendingInteraction ||
    (typeof push.completionToken === 'string' && !push.completionToken.startsWith('manual:'))
  ) {
    ctx.confirmedManualUnreadByThread.delete(key);
  }
  if (inFlight) {
    if (running) {
      const prevInFlightAt = inFlight.running
        ? readPositiveTimeMs(inFlight.runningActivityAt)
        : undefined;
      inFlight.runningReceivedAtMs =
        inFlight.running && inFlight.runningReceivedAtMs !== undefined
          ? inFlight.runningReceivedAtMs
          : now;
      const prevCandidateAt = inFlight.running
        ? readPositiveTimeMs(inFlight.progressCandidateAt)
        : undefined;
      if (inFlightProgressCandidateAt !== undefined) {
        inFlight.progressCandidateAt =
          prevCandidateAt !== undefined
            ? Math.max(prevCandidateAt, inFlightProgressCandidateAt)
            : inFlightProgressCandidateAt;
      } else {
        inFlight.progressCandidateAt = prevCandidateAt;
      }
      const nextCandidateAt = explicitPushRunningAt ?? fallbackRunningAt;
      if (nextCandidateAt !== undefined) {
        inFlight.runningActivityAt =
          prevInFlightAt !== undefined
            ? Math.max(prevInFlightAt, nextCandidateAt)
            : nextCandidateAt;
      } else {
        inFlight.runningActivityAt = prevInFlightAt;
      }
    } else {
      inFlight.runningActivityAt = undefined;
      inFlight.runningReceivedAtMs = undefined;
      inFlight.progressCandidateAt = undefined;
      inFlight.clearedRunningSeq = seq;
    }
    inFlight.running = running;
    inFlight.autoRunStartedAtMs = push.autoRunStartedAtMs;
    inFlight.runningSeq = seq;
    if (errorDeadline) {
      inFlight.ordinaryErrorSeq = seq;
      inFlight.hasOrdinaryErrorAttention = true;
      inFlight.ordinaryErrorDeadline = errorDeadline;
    } else if (needsInteraction || clearsPhase || clearsAttentionOnly) {
      inFlight.ordinaryErrorSeq = seq;
      inFlight.hasOrdinaryErrorAttention = false;
      inFlight.ordinaryErrorDeadline = undefined;
    }
    if (hasPendingInteraction) {
      inFlight.hasError = false;
      inFlight.errorSeq = seq;
    } else if (push.classified === 'error' && push.attention === true) {
      inFlight.hasError = !errorDeadline || errorDeadline.expiresAtMs > now;
      inFlight.errorSeq = seq;
    } else if (running || clearsPhase || clearsAttentionOnly || push.classified === 'interaction') {
      inFlight.hasError =
        (isCompletedClear || clearsAttentionOnly) && ctx.failedWorktreeThreads.has(key);
      inFlight.errorSeq = seq;
    }
    const explicitUnread =
      hasPendingInteraction ? false : nextUnreadAttention(undefined, push.phase, push.attention);
    if (explicitUnread !== undefined) {
      inFlight.unreadAttention = explicitUnread;
      inFlight.unreadAttentionSeq = seq;
      inFlight.lastUnreadPhase = hasPendingInteraction ? undefined : push.phase;
    }
    const explicitCompletionToken = hasPendingInteraction
      ? null
      : nextActivityCompletionToken(undefined, push.phase, push.attention, push.completionToken);
    if (explicitCompletionToken !== undefined) {
      inFlight.activityCompletionToken = explicitCompletionToken;
      inFlight.activityCompletionTokenSeq = seq;
    }
    if (clearsAttentionOnly) {
      inFlight.clearAttentionOnlySeq = seq;
      if (inFlight.hasInteractionState && inFlight.pendingCountKind === 'attention') {
        inFlight.pendingInteractionCount = liveCount;
        inFlight.needsYou = liveCount > 0;
        inFlight.pendingCountKind = null;
        if (liveCount === 0 && inFlight.interactionLowerWindows.length === 0) {
          inFlight.hasInteractionState = false;
        }
      }
    }
    if (needsInteraction || clearsPhase) {
      inFlight.hasInteractionState = true;
      inFlight.pendingInteractionCount = nextPending;
      inFlight.needsYou = nextNeedsYou;
      inFlight.pendingCountKind = nextKind;
      inFlight.interactionSeq = seq;
      if (clearsPhase && !needsInteraction) {
        inFlight.interactionLowerWindows.push({
          kind: isCompletedClear ? 'completed-clear' : 'phase-clear',
          minStartSeq: 0,
          seq,
        });
      }
    }
  }
  if (errorDeadline) {
    setErrorAttentionDeadline(ctx, key, errorDeadline, now);
  } else if (needsInteraction || clearsPhase || clearsAttentionOnly) {
    deleteErrorAttentionDeadline(ctx, key);
  }
  if (!thread) return false;
  if (errorDeadline && errorDeadline.expiresAtMs <= now) {
    ctx.lastKnownInteractionIds.delete(key);
    ctx.pendingCountKind.delete(key);
    const nextWaitingOn =
      thread.waitingOn === 'user' ? resolveThreadWaitingOn(thread, false, now) : thread.waitingOn;
    if (
      thread.running === false &&
      thread.runningActivityAt === undefined &&
      Boolean(thread.unreadAttention) === false &&
      (thread.activityCompletionToken ?? null) === null &&
      thread.pendingInteractionCount === 0 &&
      thread.needsYou === false &&
      Boolean(thread.hasError) === false &&
      thread.waitingOn === nextWaitingOn
    ) {
      return false;
    }
    const { runningActivityAt: _runningActivityAt, autoRunStartedAtMs: _autoRunStartedAtMs, hasError: _hasError, ...rest } = thread;
    ctx.cache.set(key, {
      ...rest,
      running: false,
      unreadAttention: false,
      activityCompletionToken: null,
      pendingInteractionCount: 0,
      needsYou: false,
      waitingOn: nextWaitingOn,
    });
    ctx.liveTouchedThreads.add(key);
    return true;
  }
  const nextRunningActivityAt = resolveNextRunningActivityAt(
    thread,
    running,
    explicitPushRunningAt,
    fallbackRunningAt,
  );
  const nextAutoRunStartedAtMs =
    running && thread.status !== 'archived' ? push.autoRunStartedAtMs : undefined;
  const nextUnread = hasPendingInteraction
    ? false
    : nextUnreadAttention(thread.unreadAttention, push.phase, push.attention);
  const nextCompletionToken = hasPendingInteraction
    ? null
    : nextActivityCompletionToken(
        thread.activityCompletionToken,
        push.phase,
        push.attention,
        push.completionToken,
      );
  const resolvedCompletionToken =
    nextCompletionToken !== undefined ? nextCompletionToken : thread.activityCompletionToken;
  let resolvedNeedsYou = thread.needsYou;
  let resolvedHasError = Boolean(thread.hasError);
  let nextWaitingOn = thread.waitingOn;
  let nextPendingCount = thread.pendingInteractionCount;
  if (needsInteraction) {
    setPendingCountKind(ctx, key, nextKind);
    resolvedNeedsYou = true;
    nextWaitingOn = 'user';
    nextPendingCount = nextPending;
    if (push.classified === 'error') {
      resolvedHasError = !hasPendingInteraction;
    } else if (push.classified === 'completed' || push.classified === 'interaction') {
      resolvedHasError = false;
    }
  } else if (clearsTrackedWaiting) {
    if (clearsPhase && !isCompletedClear) {
      ctx.failedWorktreeThreads.delete(key);
    }
    if (liveCount === 0) {
      ctx.lastKnownInteractionIds.delete(key);
    }
    if ((isCompletedClear || clearsAttentionOnly) && ctx.failedWorktreeThreads.has(key)) {
      setPendingCountKind(ctx, key, liveCount > 0 ? null : 'attention');
      nextPendingCount = Math.max(1, liveCount);
      resolvedNeedsYou = true;
      resolvedHasError = true;
      nextWaitingOn = 'user';
    } else {
      ctx.pendingCountKind.delete(key);
      nextPendingCount = liveCount;
      resolvedNeedsYou = liveCount > 0;
      resolvedHasError = false;
      if (!resolvedNeedsYou && nextWaitingOn === 'user') {
        nextWaitingOn = resolveThreadWaitingOn(thread, false, now);
      }
    }
  } else if (running || clearsPhase) {
    resolvedHasError = false;
  }
  if (
    thread.running === running &&
    thread.runningActivityAt === nextRunningActivityAt &&
    thread.autoRunStartedAtMs === nextAutoRunStartedAtMs &&
    Boolean(thread.unreadAttention) === Boolean(nextUnread) &&
    (thread.activityCompletionToken ?? null) === (resolvedCompletionToken ?? null) &&
    thread.needsYou === resolvedNeedsYou &&
    Boolean(thread.hasError) === resolvedHasError &&
    thread.waitingOn === nextWaitingOn &&
    thread.pendingInteractionCount === nextPendingCount
  ) {
    return false;
  }
  const { runningActivityAt: _runningActivityAt, autoRunStartedAtMs: _autoRunStartedAtMs, hasError: _hasError, ...rest } = thread;
  const nextThread: UnifiedThread = {
    ...rest,
    running,
    ...(nextRunningActivityAt !== undefined ? { runningActivityAt: nextRunningActivityAt } : {}),
    ...(nextAutoRunStartedAtMs !== undefined
      ? { autoRunStartedAtMs: nextAutoRunStartedAtMs }
      : {}),
    unreadAttention: nextUnread,
    ...(nextCompletionToken !== undefined ? { activityCompletionToken: nextCompletionToken } : {}),
    needsYou: resolvedNeedsYou,
    ...(resolvedHasError ? { hasError: true } : {}),
    waitingOn: nextWaitingOn,
    pendingInteractionCount: nextPendingCount,
  };
  ctx.cache.set(key, nextThread);
  ctx.liveTouchedThreads.add(key);
  return true;
}

function applyInteractionRequestPush(
  ctx: ThreadAggregatorContext,
  deviceId: string,
  key: string,
  reqId: string | null,
): boolean {
  const thread = ctx.cache.get(key);
  const wasKnownForCachedCount =
    reqId !== null &&
    thread !== undefined &&
    thread.pendingInteractionCount > 0 &&
    (ctx.lastKnownInteractionIds.get(key)?.has(reqId) ?? false);
  const isNewRequest = reqId ? addTrackedInteraction(ctx.liveInteractions, key, reqId) : true;
  ctx.confirmedManualUnreadByThread.delete(key);
  setLastActivityPushSeq(ctx, key, ++ctx.activityPushSeq);
  if (reqId) {
    addTrackedInteraction(ctx.lastKnownInteractionIds, key, reqId);
    ctx.recentDismissedInteractions.delete(interactionDismissKey(key, reqId));
  }
  const liveCount = ctx.liveInteractions.get(key)?.size ?? 0;
  const inFlight = getOrCreateInFlightActivity(ctx, deviceId, key);
  const basePending = thread
    ? thread.pendingInteractionCount
    : inFlight?.hasInteractionState
      ? inFlight.pendingInteractionCount
      : 0;
  const baseKind: PendingCountKind | null = thread
    ? (ctx.pendingCountKind.get(key) ?? (thread.unreadAttention === true ? 'attention' : null))
    : inFlight?.hasInteractionState
      ? inFlight.pendingCountKind
      : null;
  const incrementsCount = isNewRequest && !wasKnownForCachedCount;
  const nextPending = incrementsCount
    ? Math.max((baseKind !== null ? 0 : basePending) + 1, liveCount, 1)
    : Math.max(1, basePending, liveCount);
  if (isNewRequest && inFlight) {
    const seq = ++ctx.activityPushSeq;
    if (reqId && !wasKnownForCachedCount) {
      inFlight.addedInFlightSeqs.set(reqId, seq);
    }
    inFlight.hasInteractionState = true;
    inFlight.pendingInteractionCount = nextPending;
    inFlight.needsYou = true;
    inFlight.pendingCountKind = null;
    inFlight.interactionSeq = seq;
    inFlight.unreadAttention = false;
    inFlight.unreadAttentionSeq = seq;
    inFlight.hasError = false;
    inFlight.errorSeq = seq;
    inFlight.activityCompletionToken = null;
    inFlight.activityCompletionTokenSeq = seq;
    inFlight.lastUnreadPhase = undefined;
  }
  deleteErrorAttentionDeadline(ctx, key);
  if (thread) {
    ctx.pendingCountKind.delete(key);
    thread.pendingInteractionCount = nextPending;
    thread.needsYou = true;
    thread.unreadAttention = false;
    delete thread.hasError;
    thread.activityCompletionToken = null;
    thread.waitingOn = 'user';
    ctx.liveTouchedThreads.add(key);
    return true;
  }
  return false;
}

function applyInteractionDismissedPush(
  ctx: ThreadAggregatorContext,
  deviceId: string,
  threadId: string | null,
  reqId: string,
): boolean {
  const trackedKeys = new Set<string>();
  const matchedKeys = new Set<string>();
  let changed = false;
  for (const [key, set] of ctx.liveInteractions.entries()) {
    if (isThreadOnDevice(key, deviceId) && set.delete(reqId)) {
      if (set.size === 0) {
        ctx.liveInteractions.delete(key);
      }
      trackedKeys.add(key);
      matchedKeys.add(key);
    }
  }
  if (threadId && !matchedKeys.has(threadId)) {
    const targetThread = ctx.cache.get(threadId);
    const targetLiveCount = ctx.liveInteractions.get(threadId)?.size ?? 0;
    const hasExplicitCount =
      targetThread !== undefined &&
      !ctx.pendingCountKind.has(threadId) &&
      targetThread.unreadAttention !== true;
    if (
      hasExplicitCount &&
      targetThread.pendingInteractionCount > targetLiveCount &&
      !ctx.recentDismissedInteractions.has(interactionDismissKey(threadId, reqId))
    ) {
      matchedKeys.add(threadId);
    }
  }
  for (const key of matchedKeys) {
    recordDismissedInteraction(ctx, key, reqId);
    deleteTrackedInteraction(ctx.lastKnownInteractionIds, key, reqId);
    ctx.pendingCountKind.delete(key);
    const liveCount = ctx.liveInteractions.get(key)?.size ?? 0;
    const thread = ctx.cache.get(key);
    const nextPending = thread ? Math.max(liveCount, thread.pendingInteractionCount - 1) : liveCount;
    const nextNeedsYou = nextPending > 0;
    if (nextPending === 0) {
      ctx.lastKnownInteractionIds.delete(key);
    }
    if (hasLiveThreadBaseline(ctx, thread)) {
      const inFlight = getOrCreateInFlightActivity(ctx, thread.executorId, key);
      if (inFlight) {
        const seq = ++ctx.activityPushSeq;
        const addedSeq = inFlight.addedInFlightSeqs.get(reqId);
        inFlight.addedInFlightSeqs.delete(reqId);
        inFlight.hasInteractionState = true;
        inFlight.pendingInteractionCount = nextPending;
        inFlight.needsYou = nextNeedsYou;
        inFlight.pendingCountKind = null;
        inFlight.interactionSeq = seq;
        inFlight.interactionLowerWindows.push({
          kind: 'dismiss',
          minStartSeq: addedSeq ?? 0,
          seq,
        });
        inFlight.unreadAttention = false;
        inFlight.unreadAttentionSeq = seq;
        inFlight.lastUnreadPhase = undefined;
      }
    } else if (trackedKeys.has(key)) {
      const inFlight = ctx.inFlightThreadActivity.get(key);
      if (inFlight?.hasInteractionState) {
        inFlight.addedInFlightSeqs.delete(reqId);
        const reduced = Math.max(liveCount, inFlight.pendingInteractionCount - 1);
        inFlight.pendingInteractionCount = reduced;
        inFlight.needsYou = reduced > 0;
        if (reduced === 0 && inFlight.interactionLowerWindows.length === 0) {
          inFlight.hasInteractionState = false;
        }
      }
    }
    if (thread) {
      const nextWaitingOn =
        !nextNeedsYou && thread.waitingOn === 'user'
          ? resolveThreadWaitingOn(thread, false)
          : thread.waitingOn;
      if (
        thread.pendingInteractionCount !== nextPending ||
        thread.needsYou !== nextNeedsYou ||
        thread.waitingOn !== nextWaitingOn
      ) {
        thread.pendingInteractionCount = nextPending;
        thread.needsYou = nextNeedsYou;
        thread.waitingOn = nextWaitingOn;
        ctx.liveTouchedThreads.add(key);
        changed = true;
      }
    }
  }
  return changed;
}

function extractPushedLiveFields(
  ctx: ThreadAggregatorContext,
  patch: Record<string, unknown>,
  thread: UnifiedThread | undefined,
): LiveSessionFieldPatch {
  const pushedFields: LiveSessionFieldPatch = {};
  if ('title' in patch && typeof patch.title === 'string') {
    pushedFields.title = patch.title.trim();
  }
  if ('pinnedAt' in patch) {
    pushedFields.pinnedAt = asNonBlankStringOrNull(patch.pinnedAt);
  }
  if ('snoozedUntil' in patch) {
    pushedFields.snoozedUntil = asNonBlankStringOrNull(patch.snoozedUntil);
  }
  if ('snoozedAt' in patch) {
    pushedFields.snoozedAt = asNonBlankStringOrNull(patch.snoozedAt);
  } else if ('snoozedUntil' in patch) {
    pushedFields.snoozedAt = pushedFields.snoozedUntil
      ? (thread?.snoozedAt ?? new Date(ctx.nowFn()).toISOString())
      : null;
  }
  if ('userSendAt' in patch) {
    pushedFields.userSendAt = asIsoTimestampOrNull(patch.userSendAt);
  }
  if ('workspaceKind' in patch) {
    pushedFields.workspaceKind = asTrimmedStringOrNull(patch.workspaceKind);
  }
  if ('workingDir' in patch) {
    pushedFields.workingDir = asTrimmedStringOrNull(patch.workingDir);
  }
  if ('projectDir' in patch) {
    pushedFields.projectDir = asTrimmedStringOrNull(patch.projectDir);
  } else if (pushedFields.workspaceKind === 'dialogue') {
    pushedFields.projectDir = null;
  } else if ('workingDir' in patch) {
    pushedFields.projectDir = pushedFields.workingDir ?? null;
  }
  if ('tags' in patch) {
    pushedFields.tags = normalizeTaskTags(patch.tags);
  }
  if ('orcaRole' in patch) {
    pushedFields.orcaRole = asTrimmedStringOrNull(patch.orcaRole);
  }
  if ('orcaLeadSessionId' in patch) {
    pushedFields.orcaLeadSessionId = asTrimmedStringOrNull(patch.orcaLeadSessionId);
  }
  if ('orcaRemoteLead' in patch) {
    pushedFields.orcaRemoteLead = parseOrcaRemoteLead(patch.orcaRemoteLead);
  }
  if ('taskMove' in patch) {
    pushedFields.taskMove = parseThreadTaskMove(patch.taskMove);
  }
  if ('activeTurnStartedAt' in patch) {
    pushedFields.activeTurnStartedAt = readPositiveTimeMs(patch.activeTurnStartedAt) ?? null;
  }
  if ('lastTurnEndedAt' in patch) {
    pushedFields.lastTurnEndedAt = readPositiveTimeMs(patch.lastTurnEndedAt) ?? null;
  }
  if ('archivedAt' in patch) {
    pushedFields.archivedAt = asIsoTimestampOrNull(patch.archivedAt);
  }
  if ('inboxHandledAt' in patch) {
    pushedFields.inboxHandledAt = asIsoTimestampOrNull(patch.inboxHandledAt);
  }
  if ('interruptedTurnStartedAt' in patch) {
    pushedFields.interruptedTurnStartedAt = readPositiveTimeMs(patch.interruptedTurnStartedAt) ?? null;
  }
  if ('autoContinuePending' in patch) {
    pushedFields.autoContinuePending = patch.autoContinuePending === true;
  }
  const pluginPagePhase = parsePluginPageActivityPhase(patch.pluginPageActivityPhase);
  if (pluginPagePhase) {
    pushedFields.pluginPageActivityPhase = pluginPagePhase;
  }
  return pushedFields;
}

function assignTrimmedField<
  K extends 'agentKind' | 'model' | 'providerId' | 'agentDeviceId' | 'effort',
>(
  ctx: ThreadAggregatorContext,
  key: string,
  thread: UnifiedThread,
  patch: Record<string, unknown>,
  field: K,
): boolean {
  if (!(field in patch)) return false;
  const next = asTrimmedStringOrNull(patch[field]);
  if (thread[field] === next) return false;
  thread[field] = next;
  ctx.liveTouchedThreads.add(key);
  return true;
}

function assignNullableTrimmedField<K extends 'permissionMode' | 'orcaRole' | 'orcaLeadSessionId'>(
  ctx: ThreadAggregatorContext,
  key: string,
  thread: UnifiedThread,
  patch: Record<string, unknown>,
  field: K,
): boolean {
  if (!(field in patch)) return false;
  const next = asTrimmedStringOrNull(patch[field]);
  if ((thread[field] ?? null) === next) return false;
  thread[field] = next;
  ctx.liveTouchedThreads.add(key);
  return true;
}

function applySnoozePatchToThread(
  ctx: ThreadAggregatorContext,
  key: string,
  thread: UnifiedThread,
  patch: Record<string, unknown>,
): boolean {
  if (!('snoozedUntil' in patch || 'snoozedAt' in patch || 'userSendAt' in patch)) {
    return false;
  }
  const nextSnoozedUntil =
    'snoozedUntil' in patch
      ? asNonBlankStringOrNull(patch.snoozedUntil)
      : (thread.snoozedUntil ?? null);
  const nextSnoozedAt =
    'snoozedAt' in patch
      ? asNonBlankStringOrNull(patch.snoozedAt)
      : 'snoozedUntil' in patch
        ? nextSnoozedUntil
          ? (thread.snoozedAt ?? new Date().toISOString())
          : null
        : (thread.snoozedAt ?? null);
  const nextUserSendAt =
    'userSendAt' in patch
      ? asIsoTimestampOrNull(patch.userSendAt)
      : (thread.userSendAt ?? null);
  if (
    thread.snoozedUntil === nextSnoozedUntil &&
    thread.snoozedAt === nextSnoozedAt &&
    thread.userSendAt === nextUserSendAt
  ) {
    return false;
  }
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
  ctx.liveTouchedThreads.add(key);
  return true;
}

function applySessionFieldPatchToThread(
  ctx: ThreadAggregatorContext,
  deviceId: string,
  key: string,
  thread: UnifiedThread,
  patch: Record<string, unknown>,
): boolean {
  let changed = false;
  if (assignTrimmedField(ctx, key, thread, patch, 'agentKind')) changed = true;
  if (assignTrimmedField(ctx, key, thread, patch, 'model')) changed = true;
  if (assignTrimmedField(ctx, key, thread, patch, 'providerId')) changed = true;
  if (assignTrimmedField(ctx, key, thread, patch, 'agentDeviceId')) changed = true;
  if (assignTrimmedField(ctx, key, thread, patch, 'effort')) changed = true;
  if ('fastMode' in patch) {
    const next = asFastMode(patch.fastMode);
    if (thread.fastMode !== next) {
      thread.fastMode = next;
      ctx.liveTouchedThreads.add(key);
      changed = true;
    }
  }
  if (assignNullableTrimmedField(ctx, key, thread, patch, 'permissionMode')) changed = true;
  if (typeof patch.planModeEnabled === 'boolean' && thread.planModeEnabled !== patch.planModeEnabled) {
    thread.planModeEnabled = patch.planModeEnabled;
    ctx.liveTouchedThreads.add(key);
    changed = true;
  }
  if ('title' in patch && typeof patch.title === 'string') {
    const nextTitle = patch.title.trim();
    if (thread.title !== nextTitle) {
      thread.title = nextTitle;
      ctx.liveTouchedThreads.add(key);
      changed = true;
    }
  }
  if ('pinnedAt' in patch) {
    const nextPinnedAt = asNonBlankStringOrNull(patch.pinnedAt);
    const nextPinned = nextPinnedAt !== null;
    if (thread.pinnedAt !== nextPinnedAt || thread.pinned !== nextPinned) {
      thread.pinnedAt = nextPinnedAt;
      thread.pinned = nextPinned;
      ctx.liveTouchedThreads.add(key);
      changed = true;
    }
  }
  if (applySnoozePatchToThread(ctx, key, thread, patch)) changed = true;
  if ('workingDir' in patch || 'projectDir' in patch || 'workspaceKind' in patch) {
    if ('workspaceKind' in patch) {
      thread.workspaceKind = asTrimmedStringOrNull(patch.workspaceKind);
    }
    if ('workingDir' in patch) {
      thread.workingDir = asTrimmedStringOrNull(patch.workingDir);
    }
    const rawProjectDir =
      thread.workspaceKind === 'dialogue'
        ? null
        : ('projectDir' in patch ? asTrimmedStringOrNull(patch.projectDir) : thread.projectDir) ??
          thread.workingDir;
    thread.projectDir = collapseWorktreeDir(rawProjectDir);
    applyResolvedProjectDisplay(thread, ctx.runnerAliasesCache.get(deviceId));
    ctx.liveTouchedThreads.add(key);
    changed = true;
  }
  if ('tags' in patch) {
    thread.tags = normalizeTaskTags(patch.tags);
    ctx.liveTouchedThreads.add(key);
    changed = true;
  }
  if (assignNullableTrimmedField(ctx, key, thread, patch, 'orcaRole')) changed = true;
  if (assignNullableTrimmedField(ctx, key, thread, patch, 'orcaLeadSessionId')) changed = true;
  if ('orcaRemoteLead' in patch) {
    thread.orcaRemoteLead = parseOrcaRemoteLead(patch.orcaRemoteLead);
    ctx.liveTouchedThreads.add(key);
    changed = true;
  }
  if ('taskMove' in patch) {
    thread.taskMove = parseThreadTaskMove(patch.taskMove);
    ctx.liveTouchedThreads.add(key);
    changed = true;
  }
  if ('archivedAt' in patch) {
    const nextArchivedAt = asIsoTimestampOrNull(patch.archivedAt);
    if ((thread.archivedAt ?? null) !== nextArchivedAt) {
      thread.archivedAt = nextArchivedAt;
      ctx.liveTouchedThreads.add(key);
      changed = true;
    }
  }
  if ('inboxHandledAt' in patch) {
    const nextHandledAt = asIsoTimestampOrNull(patch.inboxHandledAt);
    if ((thread.inboxHandledAt ?? null) !== nextHandledAt) {
      thread.inboxHandledAt = nextHandledAt;
      ctx.liveTouchedThreads.add(key);
      changed = true;
    }
  }
  if ('interruptedTurnStartedAt' in patch) {
    const nextInterrupted = readPositiveTimeMs(patch.interruptedTurnStartedAt) ?? null;
    if ((thread.interruptedTurnStartedAt ?? null) !== nextInterrupted) {
      thread.interruptedTurnStartedAt = nextInterrupted;
      ctx.liveTouchedThreads.add(key);
      changed = true;
    }
  }
  if ('autoContinuePending' in patch) {
    const nextAutoContinue = patch.autoContinuePending === true;
    if (Boolean(thread.autoContinuePending) !== nextAutoContinue) {
      thread.autoContinuePending = nextAutoContinue;
      ctx.liveTouchedThreads.add(key);
      changed = true;
    }
  }
  return changed;
}

function applySessionPatchedPush(
  ctx: ThreadAggregatorContext,
  deviceId: string,
  key: string,
  patch: Record<string, unknown> | null,
  patchStatus: SessionPatchStatus | null,
): boolean {
  const thread = ctx.cache.get(key);
  let changed = false;
  const activityTs = patch ? asTimestamp(patch.lastActivityAt ?? patch.userSendAt, 0) : 0;
  const pushedFields = patch ? extractPushedLiveFields(ctx, patch, thread) : {};
  const hasPushedFields = Object.keys(pushedFields).length > 0;
  if (patchStatus !== null || activityTs > 0 || hasPushedFields) {
    recordLivePatch(ctx, deviceId, key, {
      ...(patchStatus !== null ? { status: patchStatus } : {}),
      ...(activityTs > 0 ? { activityAt: activityTs } : {}),
      ...(hasPushedFields ? { fields: pushedFields } : {}),
    });
  }
  if (patchStatus === 'deleted') {
    clearThreadInteractionTracking(ctx, key);
    ctx.inFlightThreadActivity.delete(key);
    if (ctx.cache.delete(key)) {
      ctx.liveTouchedThreads.add(key);
      changed = true;
    }
    return changed;
  }
  const pluginPagePhase = patch
    ? parsePluginPageActivityPhase(patch.pluginPageActivityPhase)
    : undefined;
  let currentThread = thread;
  if (
    currentThread &&
    pluginPagePhase &&
    currentThread.pluginPageActivityPhase !== pluginPagePhase
  ) {
    currentThread = { ...currentThread, pluginPageActivityPhase: pluginPagePhase };
    ctx.cache.set(key, currentThread);
    ctx.liveTouchedThreads.add(key);
    changed = true;
  }
  if (patchStatus === 'archived' && currentThread && currentThread.status !== 'archived') {
    currentThread.status = 'archived';
    delete currentThread.runningActivityAt;
    delete currentThread.autoRunStartedAtMs;
    ctx.lastRunningProgressFingerprint.delete(key);
    ctx.confirmedManualUnreadByThread.delete(key);
    ctx.liveTouchedThreads.add(key);
    changed = true;
  } else if (patchStatus === 'archived') {
    ctx.confirmedManualUnreadByThread.delete(key);
  } else if (patchStatus === 'active' && currentThread && currentThread.status !== 'active') {
    currentThread.status = 'active';
    ctx.liveTouchedThreads.add(key);
    changed = true;
  }
  if (currentThread && activityTs > 0) {
    currentThread.updatedAt = Math.max(currentThread.updatedAt, activityTs);
    ctx.liveTouchedThreads.add(key);
    changed = true;
  }
  if (
    currentThread &&
    patch &&
    applySessionFieldPatchToThread(ctx, deviceId, key, currentThread, patch)
  ) {
    changed = true;
  }
  if (
    patch &&
    (currentThread || ctx.errorAttentionDeadlines.has(key)) &&
    ('activeTurnStartedAt' in patch || 'lastTurnEndedAt' in patch)
  ) {
    const prevTurnTimes = ctx.threadTurnTimes.get(key);
    const nextTurnTimes = {
      activeTurnStartedAt:
        'activeTurnStartedAt' in patch
          ? readPositiveTimeMs(patch.activeTurnStartedAt)
          : prevTurnTimes?.activeTurnStartedAt,
      lastTurnEndedAt:
        'lastTurnEndedAt' in patch
          ? readPositiveTimeMs(patch.lastTurnEndedAt)
          : prevTurnTimes?.lastTurnEndedAt,
    };
    if (
      nextTurnTimes.activeTurnStartedAt !== undefined ||
      nextTurnTimes.lastTurnEndedAt !== undefined
    ) {
      ctx.threadTurnTimes.set(key, nextTurnTimes);
    } else {
      ctx.threadTurnTimes.delete(key);
    }
    const prevDeadline = ctx.errorAttentionDeadlines.get(key);
    const reconciled =
      prevDeadline?.lastLegacyReceiptAtMs !== undefined
        ? reconcileLegacySessionErrorDeadline(prevDeadline, nextTurnTimes)
        : undefined;
    if (reconciled && reconciled !== prevDeadline) {
      const now = ctx.nowFn();
      setErrorAttentionDeadline(ctx, key, reconciled, now);
      const inFlight = ctx.inFlightThreadActivity.get(key);
      if (inFlight?.hasOrdinaryErrorAttention && inFlight.ordinaryErrorDeadline === prevDeadline) {
        inFlight.ordinaryErrorDeadline = reconciled;
      }
      if (
        currentThread &&
        reconciled.expiresAtMs > now &&
        currentThread.status === 'active' &&
        !currentThread.running &&
        !currentThread.needsYou &&
        !isExemptErrorAttentionThread(currentThread) &&
        !ctx.failedWorktreeThreads.has(key) &&
        (ctx.liveInteractions.get(key)?.size ?? 0) === 0
      ) {
        setPendingCountKind(ctx, key, 'attention');
        ctx.cache.set(key, {
          ...currentThread,
          pendingInteractionCount: Math.max(1, currentThread.pendingInteractionCount),
          needsYou: true,
          hasError: true,
          unreadAttention: true,
          waitingOn: 'user',
        });
        ctx.liveTouchedThreads.add(key);
        changed = true;
      }
    }
  }
  return changed;
}

export function applyRemotePush(ctx: ThreadAggregatorContext, push: DecodedRemotePush): boolean {
  if (isRunnerMetaInvalidation(push)) {
    invalidateRunnerMeta(ctx, push.deviceId);
    return true;
  }
  switch (push.kind) {
    case 'task-tags-changed':
      return applyRunnerTagCatalog(ctx, push.deviceId, push.tags);
    case 'session-activity':
      return applySessionActivityPush(ctx, push);
    case 'interaction-request':
      return applyInteractionRequestPush(ctx, push.deviceId, push.threadId, push.requestId);
    case 'interaction-dismissed':
      return applyInteractionDismissedPush(ctx, push.deviceId, push.threadId, push.requestId);
    case 'session-patched':
      return push.threadId
        ? applySessionPatchedPush(ctx, push.deviceId, push.threadId, push.patch, push.status)
        : false;
    case 'message-created': {
      const thread = ctx.cache.get(push.threadId);
      if (!thread) return false;
      const nextMessageCount =
        typeof thread.messageCount === 'number' ? thread.messageCount + 1 : undefined;
      if (!push.preview && nextMessageCount === undefined) return false;
      ctx.cache.set(push.threadId, {
        ...thread,
        ...(push.preview ? { preview: push.preview } : {}),
        ...(nextMessageCount !== undefined ? { messageCount: nextMessageCount } : {}),
      });
      ctx.liveTouchedThreads.add(push.threadId);
      return true;
    }
    default:
      return false;
  }
}
