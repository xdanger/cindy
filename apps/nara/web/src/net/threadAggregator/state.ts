import {
  resolveSessionErrorAttentionDeadline,
  type SessionErrorAttentionDeadline,
} from '@cindy/maker-shared/session-activity';
import { withoutRunningPluginPagePhase } from '../../pluginPageActivity';
import type { BuddyProfile, RunnerDevice, RunnerSyncError, UnifiedThread } from '../../types';
import { mergeBuddiesAcrossRunners } from '../buddies';
import {
  computeThreadCounts,
  isExemptErrorAttentionThread,
  MAX_LIVE_PATCH_ENTRIES,
  PRESENCE_RECOVERY_PROBE_COOLDOWN_MS,
  readPositiveTimeMs,
  resolveThreadWaitingOn,
  sortUnifiedThreads,
} from './normalize';
import type {
  BrowserThreadAggregatorOptions,
  SyncAllDetailedResult,
  ThreadAggregatorContext,
  ThreadControllerPort,
  ThreadStatus,
} from './types';

export function createThreadAggregatorContext(
  controller: ThreadControllerPort,
  nowFn: () => number,
  options?: BrowserThreadAggregatorOptions,
): ThreadAggregatorContext {
  return {
    controller,
    nowFn,
    options,
    cache: new Map(),
    buddyCache: new Map(),
    pendingMigratedAliases: new Map(),
    liveInteractions: new Map(),
    lastKnownInteractionIds: new Map(),
    recentDismissedInteractions: new Set(),
    pendingCountKind: new Map(),
    failedWorktreeThreads: new Set(),
    errorAttentionDeadlines: new Map(),
    pendingErrorExpiryKeys: new Set(),
    threadTurnTimes: new Map(),
    errorAttentionExpiryTimer: null,
    errorAttentionExpirySuspended: false,
    disposed: false,
    runnerBackoff: new Map(),
    runnerMetaBackoff: new Map(),
    runnerMetaFreshUntil: new Map(),
    runnerMetaVersion: new Map(),
    lastConnectable: new Map(),
    runnerPresenceEpoch: new Map(),
    runnerControlDisabledEpoch: new Map(),
    runnerBaselineEpoch: new Map(),
    runnerBaselineWriteSeq: new Map(),
    runnerSyncedPresenceEpoch: new Map(),
    lastRunningProgressFingerprint: new Map(),
    runnerAliasesCache: new Map(),
    runnerRecentWorkdirsCache: new Map(),
    liveSyncedStatuses: new Set(),
    liveSyncedAliasRunners: new Set(),
    liveSyncedWorkdirRunners: new Set(),
    liveSyncedBuddyRunners: new Set(),
    liveTouchedThreads: new Set(),
    liveSessionPatches: new Map(),
    inFlightThreadActivity: new Map(),
    confirmedManualUnreadByThread: new Map(),
    lastActivityPushSeqByThread: new Map(),
    inFlightRunnerSyncCounts: new Map(),
    runnerAppliedSeqByLimit: new Map(),
    inFlightRunnerLimits: new Map(),
    runnerMaxSyncedLimit: new Map(),
    threadWriteSeq: new Map(),
    pendingForceRefreshKeys: new Map(),
    pendingGlobalForceByStatus: new Map(),
    lastForcedRunnerAttemptSeq: new Map(),
    generationChangeWaiters: new Set(),
    nextRunnerSyncSeq: 0,
    globalRunningBaselineEpoch: 0,
    runnerCooldownOverrideEpoch: 0,
    directorySnapshotSeq: 0,
    lastDirectorySnapshot: null,
    patchPushSeq: 0,
    activityPushSeq: 0,
    generation: 0,
    scopeGeneration: 0,
  };
}

export function invalidateRunnerMeta(ctx: ThreadAggregatorContext, deviceId: string): void {
  ctx.runnerMetaVersion.set(deviceId, (ctx.runnerMetaVersion.get(deviceId) ?? 0) + 1);
  ctx.runnerMetaFreshUntil.delete(deviceId);
  ctx.runnerMetaBackoff.delete(deviceId);
}

export function notifyGenerationChanged(ctx: ThreadAggregatorContext): void {
  for (const notify of [...ctx.generationChangeWaiters]) {
    notify();
  }
}

function executorIdOfThreadKey(key: string): string | null {
  const sep = key.indexOf('::');
  return sep > 0 ? key.slice(0, sep) : null;
}

export function clearInFlightThreadActivityForRunner(
  ctx: ThreadAggregatorContext,
  deviceId: string,
): void {
  for (const [key, entry] of ctx.inFlightThreadActivity.entries()) {
    if (entry.deviceId === deviceId) {
      ctx.inFlightThreadActivity.delete(key);
    }
  }
}

const MAX_ERROR_ATTENTION_TIMER_MS = 2_147_483_647;

export function resolveMonotonicErrorAttentionDeadline(
  evidence: { occurredAtMs?: unknown; turnStartedAtMs?: unknown },
  previous: SessionErrorAttentionDeadline | undefined,
  nowMs: number,
): SessionErrorAttentionDeadline {
  const incomingOccurredAtMs = readPositiveTimeMs(evidence.occurredAtMs);
  if (
    previous?.occurredAtMs !== undefined &&
    incomingOccurredAtMs !== undefined &&
    incomingOccurredAtMs < previous.occurredAtMs
  ) {
    return previous;
  }
  return resolveSessionErrorAttentionDeadline(evidence, previous, nowMs);
}

function pruneOverflowUncachedErrorDeadlines(ctx: ThreadAggregatorContext): void {
  const maxEntries = ctx.cache.size + MAX_LIVE_PATCH_ENTRIES;
  if (ctx.errorAttentionDeadlines.size <= maxEntries) return;
  for (const allowPending of [false, true]) {
    for (const key of ctx.errorAttentionDeadlines.keys()) {
      if (ctx.errorAttentionDeadlines.size <= maxEntries) return;
      if (ctx.cache.has(key)) continue;
      if (!allowPending && ctx.pendingErrorExpiryKeys.has(key)) continue;
      ctx.errorAttentionDeadlines.delete(key);
      ctx.pendingErrorExpiryKeys.delete(key);
      ctx.threadTurnTimes.delete(key);
    }
  }
}

export function clearErrorAttentionExpiryTimer(ctx: ThreadAggregatorContext): void {
  if (ctx.errorAttentionExpiryTimer === null) return;
  clearTimeout(ctx.errorAttentionExpiryTimer);
  ctx.errorAttentionExpiryTimer = null;
}

export function suspendErrorAttentionExpiry(ctx: ThreadAggregatorContext): void {
  ctx.errorAttentionExpirySuspended = true;
  clearErrorAttentionExpiryTimer(ctx);
}

export function resumeErrorAttentionExpiry(ctx: ThreadAggregatorContext): string[] {
  ctx.errorAttentionExpirySuspended = false;
  return expireStaleErrorAttention(ctx);
}

export function clearErrorAttentionState(ctx: ThreadAggregatorContext): void {
  ctx.errorAttentionDeadlines.clear();
  ctx.pendingErrorExpiryKeys.clear();
  ctx.threadTurnTimes.clear();
  clearErrorAttentionExpiryTimer(ctx);
}

export function disposeThreadAggregatorContext(ctx: ThreadAggregatorContext): void {
  ctx.disposed = true;
  clearErrorAttentionExpiryTimer(ctx);
  cancelInFlightSyncs(ctx);
}

export function scheduleErrorAttentionExpiryTimer(ctx: ThreadAggregatorContext): void {
  clearErrorAttentionExpiryTimer(ctx);
  if (ctx.disposed || ctx.errorAttentionExpirySuspended || ctx.pendingErrorExpiryKeys.size === 0) {
    return;
  }
  const now = ctx.nowFn();
  let earliest = Number.POSITIVE_INFINITY;
  for (const key of [...ctx.pendingErrorExpiryKeys]) {
    const deadline = ctx.errorAttentionDeadlines.get(key);
    if (!deadline) {
      ctx.pendingErrorExpiryKeys.delete(key);
      continue;
    }
    if (deadline.expiresAtMs < earliest) earliest = deadline.expiresAtMs;
  }
  if (!Number.isFinite(earliest)) return;
  const delay = Math.min(MAX_ERROR_ATTENTION_TIMER_MS, Math.max(0, earliest - now));
  ctx.errorAttentionExpiryTimer = setTimeout(() => {
    ctx.errorAttentionExpiryTimer = null;
    expireStaleErrorAttention(ctx);
  }, delay);
}

export function setErrorAttentionDeadline(
  ctx: ThreadAggregatorContext,
  key: string,
  deadline: SessionErrorAttentionDeadline,
  now: number = ctx.nowFn(),
): void {
  const prev = ctx.errorAttentionDeadlines.get(key);
  const hadPending = ctx.pendingErrorExpiryKeys.has(key);
  if (!ctx.cache.has(key)) {
    ctx.errorAttentionDeadlines.delete(key);
  }
  ctx.errorAttentionDeadlines.set(key, deadline);
  const hasPending = deadline.expiresAtMs > now;
  if (hasPending) {
    ctx.pendingErrorExpiryKeys.add(key);
  } else {
    ctx.pendingErrorExpiryKeys.delete(key);
  }
  pruneOverflowUncachedErrorDeadlines(ctx);
  if (
    prev?.expiresAtMs !== deadline.expiresAtMs ||
    hadPending !== hasPending ||
    (ctx.pendingErrorExpiryKeys.size > 0 && ctx.errorAttentionExpiryTimer === null)
  ) {
    scheduleErrorAttentionExpiryTimer(ctx);
  }
}

export function deleteErrorAttentionDeadline(ctx: ThreadAggregatorContext, key: string): void {
  const removedDeadline = ctx.errorAttentionDeadlines.delete(key);
  const removedPending = ctx.pendingErrorExpiryKeys.delete(key);
  if (!ctx.cache.has(key)) {
    ctx.threadTurnTimes.delete(key);
  }
  if (removedDeadline || removedPending) {
    scheduleErrorAttentionExpiryTimer(ctx);
  }
}

export function isErrorAttentionExpired(ctx: ThreadAggregatorContext, key: string): boolean {
  const deadline = ctx.errorAttentionDeadlines.get(key);
  return deadline !== undefined && deadline.expiresAtMs <= ctx.nowFn();
}

function clearExpiredErrorAttentionOnThread(
  ctx: ThreadAggregatorContext,
  key: string,
  now: number,
): boolean {
  const thread = ctx.cache.get(key);
  if (!thread) return true;
  if (isExemptErrorAttentionThread(thread)) return false;
  if (ctx.failedWorktreeThreads.has(key)) return false;
  if ((ctx.liveInteractions.get(key)?.size ?? 0) > 0) return false;
  const pendingKind =
    ctx.pendingCountKind.get(key) ?? (thread.unreadAttention === true ? 'attention' : null);
  if (thread.pendingInteractionCount > 0 && pendingKind !== 'attention') return false;
  const nextWaitingOn =
    thread.waitingOn === 'user' ? resolveThreadWaitingOn(thread, false, now) : thread.waitingOn;
  if (
    !thread.needsYou &&
    !thread.hasError &&
    thread.unreadAttention !== true &&
    thread.pendingInteractionCount === 0 &&
    thread.waitingOn === nextWaitingOn
  ) {
    return false;
  }
  ctx.pendingCountKind.delete(key);
  ctx.lastKnownInteractionIds.delete(key);
  const { hasError: _hasError, ...rest } = thread;
  ctx.cache.set(key, {
    ...rest,
    pendingInteractionCount: 0,
    needsYou: false,
    unreadAttention: false,
    activityCompletionToken: null,
    waitingOn: nextWaitingOn,
  });
  ctx.liveTouchedThreads.add(key);
  return true;
}

export function expireStaleErrorAttention(ctx: ThreadAggregatorContext): string[] {
  clearErrorAttentionExpiryTimer(ctx);
  if (ctx.disposed || ctx.errorAttentionExpirySuspended) return [];
  const now = ctx.nowFn();
  const expiredIds: string[] = [];
  for (const key of [...ctx.pendingErrorExpiryKeys]) {
    const deadline = ctx.errorAttentionDeadlines.get(key);
    if (!deadline) {
      ctx.pendingErrorExpiryKeys.delete(key);
      continue;
    }
    if (deadline.expiresAtMs > now) continue;
    ctx.pendingErrorExpiryKeys.delete(key);
    if (clearExpiredErrorAttentionOnThread(ctx, key, now)) {
      expiredIds.push(key);
    }
  }
  scheduleErrorAttentionExpiryTimer(ctx);
  if (expiredIds.length > 0) {
    ctx.options?.onErrorAttentionExpired?.(expiredIds);
  }
  return expiredIds;
}

export const MAX_CONFIRMED_MANUAL_UNREAD_ENTRIES = 256;
const MAX_LAST_ACTIVITY_PUSH_SEQ_ENTRIES = 512;

export function setConfirmedManualUnread(
  ctx: ThreadAggregatorContext,
  key: string,
  token: string,
): void {
  ctx.confirmedManualUnreadByThread.delete(key);
  ctx.confirmedManualUnreadByThread.set(key, token);
  while (ctx.confirmedManualUnreadByThread.size > MAX_CONFIRMED_MANUAL_UNREAD_ENTRIES) {
    const oldest = ctx.confirmedManualUnreadByThread.keys().next().value;
    if (oldest === undefined) break;
    ctx.confirmedManualUnreadByThread.delete(oldest);
  }
}

export function setLastActivityPushSeq(
  ctx: ThreadAggregatorContext,
  key: string,
  seq: number,
): void {
  ctx.lastActivityPushSeqByThread.delete(key);
  ctx.lastActivityPushSeqByThread.set(key, seq);
  while (ctx.lastActivityPushSeqByThread.size > MAX_LAST_ACTIVITY_PUSH_SEQ_ENTRIES) {
    const oldest = ctx.lastActivityPushSeqByThread.keys().next().value;
    if (oldest === undefined) break;
    ctx.lastActivityPushSeqByThread.delete(oldest);
  }
}

export function clearThreadCachedInteractionMeta(
  ctx: ThreadAggregatorContext,
  key: string,
  options?: { preserveErrorReplay?: boolean; preserveManualUnread?: boolean },
): void {
  ctx.pendingCountKind.delete(key);
  ctx.failedWorktreeThreads.delete(key);
  ctx.lastKnownInteractionIds.delete(key);
  ctx.lastRunningProgressFingerprint.delete(key);
  const retainedManualUnread = options?.preserveManualUnread
    ? ctx.confirmedManualUnreadByThread.get(key)
    : undefined;
  if (retainedManualUnread !== undefined) {
    setConfirmedManualUnread(ctx, key, retainedManualUnread);
  } else {
    ctx.confirmedManualUnreadByThread.delete(key);
  }
  ctx.lastActivityPushSeqByThread.delete(key);
  const retainedDeadline = options?.preserveErrorReplay
    ? ctx.errorAttentionDeadlines.get(key)
    : undefined;
  if (retainedDeadline) {
    ctx.errorAttentionDeadlines.delete(key);
    ctx.errorAttentionDeadlines.set(key, retainedDeadline);
    const removedPending = ctx.pendingErrorExpiryKeys.delete(key);
    pruneOverflowUncachedErrorDeadlines(ctx);
    if (removedPending) {
      scheduleErrorAttentionExpiryTimer(ctx);
    }
  } else {
    ctx.threadTurnTimes.delete(key);
    deleteErrorAttentionDeadline(ctx, key);
  }
  const dismissPrefix = `${key}\0`;
  for (const entry of ctx.recentDismissedInteractions) {
    if (entry.startsWith(dismissPrefix)) {
      ctx.recentDismissedInteractions.delete(entry);
    }
  }
}

export function clearThreadInteractionTracking(ctx: ThreadAggregatorContext, key: string): void {
  ctx.liveInteractions.delete(key);
  clearThreadCachedInteractionMeta(ctx, key);
}

export function recordConfirmedManualUnread(
  ctx: ThreadAggregatorContext,
  threadKey: string,
  completionToken?: string,
  seqBeforeRpc?: number,
): void {
  const token = completionToken?.trim() ?? '';
  const lastPushSeq = ctx.lastActivityPushSeqByThread.get(threadKey) ?? 0;
  if (seqBeforeRpc !== undefined && lastPushSeq > seqBeforeRpc) {
    const existing = ctx.confirmedManualUnreadByThread.get(threadKey);
    if (existing === undefined || (token && existing !== token)) {
      return;
    }
  }
  setConfirmedManualUnread(ctx, threadKey, token);
  const cached = ctx.cache.get(threadKey);
  if (
    cached &&
    cached.status === 'active' &&
    !cached.running &&
    !(cached.pendingInteractionCount > 0 && cached.unreadAttention !== true)
  ) {
    ctx.pendingCountKind.set(threadKey, 'attention');
    ctx.cache.set(threadKey, {
      ...cached,
      unreadAttention: true,
      needsYou: true,
      waitingOn: 'user',
      pendingInteractionCount: Math.max(1, cached.pendingInteractionCount),
      ...(token ? { activityCompletionToken: token } : {}),
    });
    ctx.liveTouchedThreads.add(threadKey);
  }
}

export function clearConfirmedManualUnread(
  ctx: ThreadAggregatorContext,
  threadKey: string,
  expectedCompletionToken?: string | null,
): void {
  const current = ctx.confirmedManualUnreadByThread.get(threadKey);
  if (current === undefined) return;
  const expected = expectedCompletionToken?.trim() || null;
  if (current && (!expected || expected !== current)) {
    return;
  }
  ctx.confirmedManualUnreadByThread.delete(threadKey);
}

export function clearRunnerCachedInteractionMeta(
  ctx: ThreadAggregatorContext,
  deviceId: string,
): void {
  const keyPrefix = `${deviceId}::`;
  for (const key of ctx.pendingCountKind.keys()) {
    if (key.startsWith(keyPrefix)) {
      ctx.pendingCountKind.delete(key);
    }
  }
  for (const key of ctx.failedWorktreeThreads) {
    if (key.startsWith(keyPrefix)) {
      ctx.failedWorktreeThreads.delete(key);
    }
  }
  for (const key of ctx.lastKnownInteractionIds.keys()) {
    if (key.startsWith(keyPrefix)) {
      ctx.lastKnownInteractionIds.delete(key);
    }
  }
  for (const key of ctx.lastRunningProgressFingerprint.keys()) {
    if (key.startsWith(keyPrefix)) {
      ctx.lastRunningProgressFingerprint.delete(key);
    }
  }
  for (const key of ctx.confirmedManualUnreadByThread.keys()) {
    if (key.startsWith(keyPrefix)) {
      ctx.confirmedManualUnreadByThread.delete(key);
    }
  }
  for (const key of ctx.lastActivityPushSeqByThread.keys()) {
    if (key.startsWith(keyPrefix)) {
      ctx.lastActivityPushSeqByThread.delete(key);
    }
  }
  for (const entry of ctx.recentDismissedInteractions) {
    if (entry.startsWith(keyPrefix)) {
      ctx.recentDismissedInteractions.delete(entry);
    }
  }
  for (const key of ctx.threadTurnTimes.keys()) {
    if (key.startsWith(keyPrefix)) {
      ctx.threadTurnTimes.delete(key);
    }
  }
  let removedDeadline = false;
  for (const key of ctx.errorAttentionDeadlines.keys()) {
    if (key.startsWith(keyPrefix)) {
      ctx.errorAttentionDeadlines.delete(key);
      ctx.pendingErrorExpiryKeys.delete(key);
      removedDeadline = true;
    }
  }
  for (const key of ctx.pendingErrorExpiryKeys) {
    if (key.startsWith(keyPrefix)) {
      ctx.pendingErrorExpiryKeys.delete(key);
      removedDeadline = true;
    }
  }
  if (removedDeadline) {
    scheduleErrorAttentionExpiryTimer(ctx);
  }
}

export function clearLiveInteractionsForRunner(
  ctx: ThreadAggregatorContext,
  deviceId: string,
): void {
  const keyPrefix = `${deviceId}::`;
  for (const key of ctx.liveInteractions.keys()) {
    if (key.startsWith(keyPrefix)) {
      ctx.liveInteractions.delete(key);
    }
  }
}

export function cancelInFlightSyncs(ctx: ThreadAggregatorContext): void {
  ctx.generation += 1;
  ctx.inFlightThreadActivity.clear();
  ctx.inFlightRunnerSyncCounts.clear();
  ctx.inFlightRunnerLimits.clear();
  notifyGenerationChanged(ctx);
}

export function clearThreadAggregatorContext(ctx: ThreadAggregatorContext): void {
  ctx.generation += 1;
  ctx.scopeGeneration += 1;
  ctx.cache.clear();
  ctx.buddyCache.clear();
  ctx.pendingMigratedAliases.clear();
  ctx.liveInteractions.clear();
  ctx.lastKnownInteractionIds.clear();
  ctx.recentDismissedInteractions.clear();
  ctx.pendingCountKind.clear();
  ctx.failedWorktreeThreads.clear();
  clearErrorAttentionState(ctx);
  ctx.runnerBackoff.clear();
  ctx.runnerMetaBackoff.clear();
  ctx.runnerMetaFreshUntil.clear();
  ctx.runnerMetaVersion.clear();
  ctx.lastConnectable.clear();
  ctx.runnerPresenceEpoch.clear();
  ctx.runnerControlDisabledEpoch.clear();
  ctx.runnerBaselineEpoch.clear();
  ctx.runnerBaselineWriteSeq.clear();
  ctx.runnerSyncedPresenceEpoch.clear();
  ctx.lastRunningProgressFingerprint.clear();
  ctx.runnerAliasesCache.clear();
  ctx.runnerRecentWorkdirsCache.clear();
  ctx.liveSyncedStatuses.clear();
  ctx.liveSyncedAliasRunners.clear();
  ctx.liveSyncedWorkdirRunners.clear();
  ctx.liveSyncedBuddyRunners.clear();
  ctx.liveTouchedThreads.clear();
  ctx.liveSessionPatches.clear();
  ctx.inFlightThreadActivity.clear();
  ctx.confirmedManualUnreadByThread.clear();
  ctx.lastActivityPushSeqByThread.clear();
  ctx.inFlightRunnerSyncCounts.clear();
  ctx.nextRunnerSyncSeq = 0;
  ctx.globalRunningBaselineEpoch = 0;
  ctx.runnerCooldownOverrideEpoch = 0;
  ctx.runnerAppliedSeqByLimit.clear();
  ctx.inFlightRunnerLimits.clear();
  ctx.runnerMaxSyncedLimit.clear();
  ctx.threadWriteSeq.clear();
  ctx.pendingForceRefreshKeys.clear();
  ctx.pendingGlobalForceByStatus.clear();
  ctx.lastForcedRunnerAttemptSeq.clear();
  ctx.directorySnapshotSeq = 0;
  ctx.lastDirectorySnapshot = null;
  ctx.patchPushSeq = 0;
  ctx.activityPushSeq = 0;
  notifyGenerationChanged(ctx);
}

export function getCachedBuddies(
  ctx: ThreadAggregatorContext,
  executorId?: string | null,
): BuddyProfile[] {
  return mergeBuddiesAcrossRunners(
    [...ctx.buddyCache.values()].filter((b) => !executorId || b.executorId === executorId),
  );
}

export function getCachedSnapshot(
  ctx: ThreadAggregatorContext,
  status: ThreadStatus = 'active',
  executorId?: string | null,
): UnifiedThread[] {
  return sortUnifiedThreads(
    [...ctx.cache.values()].filter(
      (t) =>
        (t.status === status || t.isBuddyThread) && (!executorId || t.executorId === executorId),
    ),
  );
}

export function buildSupersededSyncResult(
  ctx: ThreadAggregatorContext,
  status: ThreadStatus,
  targetExecutorId: string | null,
  preserveSameScopeCache: boolean,
): SyncAllDetailedResult {
  const threads = preserveSameScopeCache ? getCachedSnapshot(ctx, status, targetExecutorId) : [];
  const buddies = preserveSameScopeCache ? getCachedBuddies(ctx, targetExecutorId) : [];
  const runners = preserveSameScopeCache
    ? (ctx.lastDirectorySnapshot?.runners
        .filter((r) => !targetExecutorId || r.deviceId === targetExecutorId)
        .map((r) => ({ ...r })) ?? [])
    : [];
  return {
    response: {
      threads,
      buddies,
      counts: computeThreadCounts(threads),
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

export function expediteRunnerBackoffOnRecovery(
  ctx: ThreadAggregatorContext,
  deviceId: string,
): boolean {
  const entry = ctx.runnerBackoff.get(deviceId);
  if (!entry) return false;
  const now = ctx.nowFn();
  if (now - entry.lastFailedAt < PRESENCE_RECOVERY_PROBE_COOLDOWN_MS) {
    return false;
  }
  if (entry.nextRetryAt > now) {
    entry.nextRetryAt = 0;
    ctx.runnerCooldownOverrideEpoch += 1;
    return true;
  }
  return false;
}

export function clearOfflineRunnerState(
  ctx: ThreadAggregatorContext,
  runnerById: ReadonlyMap<string, RunnerDevice>,
  isAbsentOffline: (deviceId: string) => boolean,
): void {
  const isOfflineOrRemoved = (id: string): boolean => {
    const runner = runnerById.get(id);
    return (!runner && isAbsentOffline(id)) || Boolean(runner && (!runner.online || !runner.remoteControlEnabled));
  };
  for (const runner of runnerById.values()) {
    if (runner.online && !runner.remoteControlEnabled) {
      ctx.runnerControlDisabledEpoch.set(
        runner.deviceId,
        (ctx.runnerControlDisabledEpoch.get(runner.deviceId) ?? 0) + 1,
      );
    }
  }
  const shouldClearBackoff = (id: string): boolean => {
    const runner = runnerById.get(id);
    return (
      (!runner && isAbsentOffline(id)) ||
      Boolean(runner && runner.online && !runner.remoteControlEnabled)
    );
  };
  for (const id of [...ctx.runnerBackoff.keys()]) {
    if (shouldClearBackoff(id)) {
      ctx.runnerBackoff.delete(id);
    }
  }
  for (const id of [...ctx.runnerMetaBackoff.keys()]) {
    if (isOfflineOrRemoved(id)) {
      ctx.runnerMetaBackoff.delete(id);
    }
  }
  for (const id of [...ctx.runnerMetaFreshUntil.keys()]) {
    if (isOfflineOrRemoved(id)) {
      ctx.runnerMetaFreshUntil.delete(id);
    }
  }
  for (const key of [...ctx.pendingForceRefreshKeys.keys()]) {
    const sep = key.lastIndexOf('::');
    const id = sep > 0 ? key.slice(0, sep) : key;
    if (isOfflineOrRemoved(id)) {
      ctx.pendingForceRefreshKeys.delete(key);
    }
  }
  for (const key of [...ctx.liveInteractions.keys()]) {
    const id = executorIdOfThreadKey(key);
    if (id && isOfflineOrRemoved(id)) {
      ctx.liveInteractions.delete(key);
    }
  }
  for (const [key, entry] of [...ctx.inFlightThreadActivity.entries()]) {
    if (isOfflineOrRemoved(entry.deviceId)) {
      ctx.inFlightThreadActivity.delete(key);
    }
  }
  for (const key of [...ctx.lastRunningProgressFingerprint.keys()]) {
    const id = executorIdOfThreadKey(key);
    if (id && isOfflineOrRemoved(id)) {
      ctx.lastRunningProgressFingerprint.delete(key);
    }
  }
}

export function syncDirectoryRunnerConnectability(
  ctx: ThreadAggregatorContext,
  runnerById: ReadonlyMap<string, RunnerDevice>,
  isAbsentOffline: (deviceId: string) => boolean,
): void {
  const seenDeviceIds = new Set<string>(runnerById.keys());
  for (const id of ctx.lastConnectable.keys()) seenDeviceIds.add(id);
  for (const id of ctx.inFlightRunnerSyncCounts.keys()) seenDeviceIds.add(id);
  for (const id of ctx.runnerSyncedPresenceEpoch.keys()) seenDeviceIds.add(id);
  for (const thread of ctx.cache.values()) seenDeviceIds.add(thread.executorId);
  for (const buddy of ctx.buddyCache.values()) seenDeviceIds.add(buddy.executorId);

  for (const deviceId of seenDeviceIds) {
    const runner = runnerById.get(deviceId);
    const prevConnectable = ctx.lastConnectable.get(deviceId);
    if (runner) {
      const nextConnectable = runner.online && runner.remoteControlEnabled;
      if (nextConnectable !== prevConnectable) {
        ctx.lastConnectable.set(deviceId, nextConnectable);
        if (!nextConnectable) {
          ctx.runnerPresenceEpoch.set(deviceId, (ctx.runnerPresenceEpoch.get(deviceId) ?? 0) + 1);
          ctx.runnerSyncedPresenceEpoch.delete(deviceId);
        } else if (prevConnectable === false) {
          ctx.runnerPresenceEpoch.set(deviceId, (ctx.runnerPresenceEpoch.get(deviceId) ?? 0) + 1);
          expediteRunnerBackoffOnRecovery(ctx, deviceId);
        }
      }
    } else if (isAbsentOffline(deviceId) && prevConnectable !== false) {
      ctx.lastConnectable.set(deviceId, false);
      ctx.runnerPresenceEpoch.set(deviceId, (ctx.runnerPresenceEpoch.get(deviceId) ?? 0) + 1);
      ctx.runnerSyncedPresenceEpoch.delete(deviceId);
    }
  }
}

export function syncCachedEntitiesOnlineState(
  ctx: ThreadAggregatorContext,
  runnerById: ReadonlyMap<string, RunnerDevice>,
  isAbsentOffline: (deviceId: string) => boolean,
): void {
  for (const [key, thread] of ctx.cache.entries()) {
    const runner = runnerById.get(thread.executorId);
    if (runner) {
      const nextOnline = runner.online && runner.remoteControlEnabled;
      if (!nextOnline) {
        const { runningActivityAt: _runningActivityAt, autoRunStartedAtMs: _autoRunStartedAtMs, ...rest } =
          withoutRunningPluginPagePhase(thread);
        ctx.cache.set(key, {
          ...rest,
          executorName: runner.name,
          executorOnline: false,
          running: false,
        });
      } else if (!thread.executorOnline || thread.executorName !== runner.name) {
        ctx.cache.set(key, {
          ...thread,
          executorName: runner.name,
          executorOnline: true,
        });
      }
    } else if (isAbsentOffline(thread.executorId)) {
      const { runningActivityAt: _runningActivityAt, autoRunStartedAtMs: _autoRunStartedAtMs, ...rest } =
        withoutRunningPluginPagePhase(thread);
      ctx.cache.set(key, {
        ...rest,
        executorOnline: false,
        running: false,
      });
    }
  }
  for (const buddy of ctx.buddyCache.values()) {
    const runner = runnerById.get(buddy.executorId);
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

export function collectUnhealthyRunners(
  ctx: ThreadAggregatorContext,
  params: {
    runnerById: ReadonlyMap<string, RunnerDevice>;
    targetExecutorId: string | null;
    now: number;
    excludeRunnerIds?: ReadonlySet<string>;
  },
): RunnerSyncError[] {
  const unhealthyRunners: RunnerSyncError[] = [];
  for (const [id, existingBackoff] of ctx.runnerBackoff.entries()) {
    if (params.excludeRunnerIds?.has(id)) continue;
    if (params.targetExecutorId && id !== params.targetExecutorId) continue;
    const runner = params.runnerById.get(id);
    if (
      runner
        ? !runner.online || !runner.remoteControlEnabled
        : ctx.lastConnectable.get(id) === false
    ) {
      continue;
    }
    unhealthyRunners.push({
      executorId: id,
      executorName: runner?.name ?? existingBackoff.executorName,
      error: existingBackoff.lastError,
      ...(existingBackoff.lastErrorCode ? { errorCode: existingBackoff.lastErrorCode } : {}),
      ...(params.now < existingBackoff.nextRetryAt ? { retryAt: existingBackoff.nextRetryAt } : {}),
    });
  }
  return unhealthyRunners;
}
