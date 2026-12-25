import { normalizeTaskTags, reconcileTaskTags, type TaskTag } from '@cindy/maker-shared';
import { isTeammateProjectPath } from '@cindy/maker-shared/teammate-project';
import { withoutRunningPluginPagePhase } from '../../pluginPageActivity';
import { parseThreadKey } from '../../threadKey';
import type { BuddyProfile, RunnerProjectOption, UnifiedThread } from '../../types';
import { makeBuddyKey } from '../buddies';
import type { CachedRunnerAliases } from '../localCache';
import {
  buildHostProjectKey,
  collapseWorktreeDir,
  extractProjectBasename,
  projectComparisonKey,
} from '../projectNaming';
import { clearLivePatchesForRunner, recordLivePatch } from './livePatches';
import {
  applyResolvedProjectDisplay,
  isLocalControllerNotReadyError,
  resolveWaitingOn,
} from './normalize';
import {
  clearInFlightThreadActivityForRunner,
  clearLiveInteractionsForRunner,
  clearRunnerCachedInteractionMeta,
  clearThreadInteractionTracking,
  expediteRunnerBackoffOnRecovery,
  invalidateRunnerMeta,
} from './state';
import type {
  AggregatorCacheHydration,
  LiveSessionFieldPatch,
  LocalThreadPatch,
  ThreadAggregatorContext,
} from './types';

function hydrateBuddyEntry(
  ctx: ThreadAggregatorContext,
  buddy: BuddyProfile,
  runnerNames?: ReadonlyMap<string, string>,
): boolean {
  const bKey = makeBuddyKey(buddy.executorId, buddy.botId);
  if (ctx.buddyCache.has(bKey)) return false;
  const { readMarks: _readMarks, ...persistedBuddy } = buddy;
  ctx.buddyCache.set(bKey, {
    ...persistedBuddy,
    id: bKey,
    executorName: runnerNames?.get(buddy.executorId) ?? buddy.executorName,
    executorOnline: false,
    running: false,
    needsYou: false,
    hasNonCanonicalAttention: false,
    sessionIds: [...buddy.sessionIds],
  });
  return true;
}

export function hydrateFromCache(
  ctx: ThreadAggregatorContext,
  input: AggregatorCacheHydration,
): boolean {
  let hydrated = false;

  for (const thread of input.threads ?? []) {
    if (!thread?.id || !thread.executorId) continue;
    if (thread.isBuddyThread) {
      if (ctx.liveSyncedBuddyRunners.has(thread.executorId)) continue;
    } else if (ctx.liveSyncedStatuses.has(`${thread.executorId}::${thread.status}`)) {
      continue;
    }
    if (ctx.liveTouchedThreads.has(thread.id) || ctx.cache.has(thread.id)) continue;
    const {
      runningActivityAt: _runningActivityAt,
      autoRunStartedAtMs: _autoRunStartedAtMs,
      activityCompletionToken: _activityCompletionToken,
      hasError: _hasError,
      autoContinuePending: _autoContinuePending,
      pluginPageActivityPhase: _pluginPageActivityPhase,
      ...persistedThread
    } = thread;
    ctx.cache.set(thread.id, {
      ...persistedThread,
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
    const metaUntouched = (ctx.runnerMetaVersion.get(rm.deviceId) ?? 0) === 0;
    if (
      metaUntouched &&
      !ctx.liveSyncedAliasRunners.has(rm.deviceId) &&
      rm.projectAliases &&
      !ctx.runnerAliasesCache.has(rm.deviceId)
    ) {
      ctx.runnerAliasesCache.set(rm.deviceId, {
        platform: rm.projectAliases.platform || 'darwin',
        aliases: new Map(rm.projectAliases.aliases),
        icons: new Map(rm.projectAliases.icons ?? []),
      });
      hydrated = true;
    }
    if (
      metaUntouched &&
      !ctx.liveSyncedWorkdirRunners.has(rm.deviceId) &&
      Array.isArray(rm.recentWorkdirs) &&
      !ctx.runnerRecentWorkdirsCache.has(rm.deviceId)
    ) {
      ctx.runnerRecentWorkdirsCache.set(rm.deviceId, [...rm.recentWorkdirs]);
      hydrated = true;
    }
    if (!ctx.liveSyncedBuddyRunners.has(rm.deviceId)) {
      for (const buddy of rm.buddies ?? []) {
        if (!buddy?.executorId || !buddy.botId) continue;
        if (ctx.liveSyncedBuddyRunners.has(buddy.executorId)) continue;
        if (hydrateBuddyEntry(ctx, buddy, input.runnerNames)) {
          hydrated = true;
        }
      }
    }
  }

  for (const buddy of input.buddies ?? []) {
    if (!buddy?.executorId || !buddy.botId) continue;
    if (ctx.liveSyncedBuddyRunners.has(buddy.executorId)) continue;
    if (runnersWithPersistedBuddyRoster.has(buddy.executorId)) continue;
    if (buddy.memberKeys && buddy.memberKeys.length > 1) continue;
    if (hydrateBuddyEntry(ctx, buddy, input.runnerNames)) {
      hydrated = true;
    }
  }

  return hydrated;
}

export function peekRunnerProjectAliases(
  ctx: ThreadAggregatorContext,
  deviceId: string,
): CachedRunnerAliases | null {
  const aliases = ctx.runnerAliasesCache.get(deviceId);
  if (!aliases) return null;
  return {
    platform: aliases.platform,
    aliases: [...aliases.aliases.entries()],
    ...(aliases.icons.size > 0 ? { icons: [...aliases.icons.entries()] } : {}),
  };
}

export function exportRunnerMeta(
  ctx: ThreadAggregatorContext,
  deviceId: string,
): {
  projectAliases?: CachedRunnerAliases;
  recentWorkdirs?: string[];
  buddies?: BuddyProfile[];
} {
  const aliases = ctx.liveSyncedAliasRunners.has(deviceId)
    ? ctx.runnerAliasesCache.get(deviceId)
    : undefined;
  const recentWorkdirs = ctx.liveSyncedWorkdirRunners.has(deviceId)
    ? ctx.runnerRecentWorkdirsCache.get(deviceId)
    : undefined;
  const buddies = ctx.liveSyncedBuddyRunners.has(deviceId)
    ? [...ctx.buddyCache.values()]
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

export function expireBackoffCooldownForErrorCode(
  ctx: ThreadAggregatorContext,
  errorCode: string,
  predicate?: (deviceId: string) => boolean,
): string[] {
  const normalized = errorCode.trim().toUpperCase();
  if (!normalized) return [];
  const now = ctx.nowFn();
  const expired: string[] = [];
  for (const [deviceId, entry] of ctx.runnerBackoff.entries()) {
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
    ctx.runnerCooldownOverrideEpoch += 1;
  }
  return expired;
}

export function invalidateRunningProgressBaseline(
  ctx: ThreadAggregatorContext,
  deviceId?: string,
): void {
  if (deviceId) {
    ctx.runnerBaselineEpoch.set(deviceId, (ctx.runnerBaselineEpoch.get(deviceId) ?? 0) + 1);
    ctx.runnerSyncedPresenceEpoch.delete(deviceId);
    const keyPrefix = `${deviceId}::`;
    for (const key of ctx.lastRunningProgressFingerprint.keys()) {
      if (key.startsWith(keyPrefix)) {
        ctx.lastRunningProgressFingerprint.delete(key);
      }
    }
    return;
  }
  ctx.globalRunningBaselineEpoch += 1;
  ctx.runnerSyncedPresenceEpoch.clear();
  ctx.lastRunningProgressFingerprint.clear();
}

export function markExecutorOnline(
  ctx: ThreadAggregatorContext,
  deviceId: string,
  online: boolean,
  opts?: { becameConnectable?: boolean; remoteControlDisabled?: boolean },
): void {
  const prevOnline = ctx.lastConnectable.get(deviceId);
  ctx.lastConnectable.set(deviceId, online);
  if (!online || opts?.becameConnectable === true || (prevOnline === false && online)) {
    ctx.runnerPresenceEpoch.set(deviceId, (ctx.runnerPresenceEpoch.get(deviceId) ?? 0) + 1);
    if (!online) {
      if (opts?.remoteControlDisabled === true) {
        ctx.runnerControlDisabledEpoch.set(
          deviceId,
          (ctx.runnerControlDisabledEpoch.get(deviceId) ?? 0) + 1,
        );
        ctx.runnerBackoff.delete(deviceId);
      }
    } else {
      expediteRunnerBackoffOnRecovery(ctx, deviceId);
    }
    invalidateRunnerMeta(ctx, deviceId);
    clearLivePatchesForRunner(ctx, deviceId);
    clearLiveInteractionsForRunner(ctx, deviceId);
    clearInFlightThreadActivityForRunner(ctx, deviceId);
    if (!online) {
      ctx.runnerSyncedPresenceEpoch.delete(deviceId);
    }
    const keyPrefix = `${deviceId}::`;
    for (const key of ctx.lastRunningProgressFingerprint.keys()) {
      if (key.startsWith(keyPrefix)) {
        ctx.lastRunningProgressFingerprint.delete(key);
      }
    }
  }
  for (const [key, thread] of ctx.cache.entries()) {
    if (thread.executorId !== deviceId) continue;
    if (!online) {
      const { runningActivityAt: _runningActivityAt, autoRunStartedAtMs: _autoRunStartedAtMs, ...rest } =
        withoutRunningPluginPagePhase(thread);
      ctx.cache.set(key, {
        ...rest,
        executorOnline: false,
        running: false,
      });
    } else if (!thread.executorOnline) {
      ctx.cache.set(key, {
        ...thread,
        executorOnline: true,
      });
    }
  }
  for (const buddy of ctx.buddyCache.values()) {
    if (buddy.executorId === deviceId) {
      buddy.executorOnline = online;
      if (!online) buddy.running = false;
    }
  }
}

export function renameRunner(ctx: ThreadAggregatorContext, deviceId: string, name: string): void {
  for (const runner of ctx.lastDirectorySnapshot?.runners ?? []) {
    if (runner.deviceId === deviceId) {
      runner.name = name;
    }
  }
  for (const thread of ctx.cache.values()) {
    if (thread.executorId === deviceId) {
      thread.executorName = name;
    }
  }
  for (const buddy of ctx.buddyCache.values()) {
    if (buddy.executorId === deviceId) {
      buddy.executorName = name;
    }
  }
}

export function removeRunner(ctx: ThreadAggregatorContext, deviceId: string): void {
  ctx.runnerPresenceEpoch.set(deviceId, (ctx.runnerPresenceEpoch.get(deviceId) ?? 0) + 1);
  ctx.runnerControlDisabledEpoch.set(
    deviceId,
    (ctx.runnerControlDisabledEpoch.get(deviceId) ?? 0) + 1,
  );
  if (ctx.lastDirectorySnapshot) {
    ctx.lastDirectorySnapshot.runners = ctx.lastDirectorySnapshot.runners.filter(
      (runner) => runner.deviceId !== deviceId,
    );
  }
  for (const [key, thread] of ctx.cache) {
    if (thread.executorId === deviceId) {
      ctx.cache.delete(key);
    }
  }
  clearLiveInteractionsForRunner(ctx, deviceId);
  clearRunnerCachedInteractionMeta(ctx, deviceId);
  clearInFlightThreadActivityForRunner(ctx, deviceId);
  for (const [key, buddy] of ctx.buddyCache) {
    if (buddy.executorId === deviceId) ctx.buddyCache.delete(key);
  }
  for (const map of [
    ctx.runnerBackoff,
    ctx.runnerMetaBackoff,
    ctx.runnerMetaFreshUntil,
    ctx.runnerMetaVersion,
    ctx.lastConnectable,
    ctx.runnerBaselineEpoch,
    ctx.runnerBaselineWriteSeq,
    ctx.runnerSyncedPresenceEpoch,
    ctx.runnerAliasesCache,
    ctx.runnerRecentWorkdirsCache,
    ctx.runnerMaxSyncedLimit,
  ] as Map<string, unknown>[]) {
    map.delete(deviceId);
  }
  for (const status of ['active', 'archived'] as const) {
    ctx.runnerMaxSyncedLimit.delete(`${deviceId}::${status}`);
  }
}

function buildLocalLiveFieldPatch(
  ctx: ThreadAggregatorContext,
  patch: LocalThreadPatch,
  thread: UnifiedThread | undefined,
): LiveSessionFieldPatch {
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
          ? new Date(ctx.nowFn()).toISOString()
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
  return liveFields;
}

export function applyLocalThreadPatch(
  ctx: ThreadAggregatorContext,
  threadId: string,
  patch: LocalThreadPatch,
): UnifiedThread | null {
  const parsed = parseThreadKey(threadId);
  if (!parsed) return null;
  const thread = ctx.cache.get(threadId);
  const liveFields = buildLocalLiveFieldPatch(ctx, patch, thread);
  const hasLiveFields = Object.keys(liveFields).length > 0;
  const activityAt =
    patch.status === 'active' &&
    typeof patch.updatedAt === 'number' &&
    Number.isFinite(patch.updatedAt) &&
    patch.updatedAt > 0
      ? patch.updatedAt
      : undefined;
  if (patch.status !== undefined || hasLiveFields || activityAt !== undefined) {
    recordLivePatch(ctx, parsed.executorId, threadId, {
      ...(patch.status !== undefined ? { status: patch.status } : {}),
      ...(activityAt !== undefined ? { activityAt } : {}),
      ...(hasLiveFields ? { fields: liveFields } : {}),
    });
  }
  if (patch.status === 'deleted') {
    ctx.cache.delete(threadId);
    clearThreadInteractionTracking(ctx, threadId);
    ctx.inFlightThreadActivity.delete(threadId);
    ctx.liveTouchedThreads.add(threadId);
    for (const [bKey, buddy] of ctx.buddyCache) {
      const touchesCanonical = buddy.canonicalThreadId === threadId;
      const touchesMember = buddy.memberThreadIds?.includes(threadId) ?? false;
      const touchesSession =
        buddy.executorId === parsed.executorId && buddy.sessionIds.includes(parsed.sessionId);
      if (!touchesCanonical && !touchesMember && !touchesSession) continue;
      ctx.buddyCache.set(bKey, {
        ...buddy,
        ...(touchesCanonical ? { canonicalThreadId: null, canonicalSessionId: null } : {}),
        ...(touchesMember && buddy.memberThreadIds
          ? { memberThreadIds: buddy.memberThreadIds.filter((id) => id !== threadId) }
          : {}),
        ...(touchesSession
          ? { sessionIds: buddy.sessionIds.filter((sid) => sid !== parsed.sessionId) }
          : {}),
      });
    }
    return null;
  }
  if (!thread) return null;
  if (patch.status === 'active' || patch.status === 'archived') {
    thread.status = patch.status;
    if (patch.status === 'active') {
      thread.archivedAt = 'archivedAt' in patch ? (patch.archivedAt ?? null) : null;
      if (typeof patch.updatedAt === 'number' && patch.updatedAt > thread.updatedAt) {
        thread.updatedAt = patch.updatedAt;
      }
    }
    if (patch.status === 'archived') {
      delete thread.runningActivityAt;
      delete thread.autoRunStartedAtMs;
      ctx.lastRunningProgressFingerprint.delete(threadId);
      ctx.confirmedManualUnreadByThread.delete(threadId);
    }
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
    applyResolvedProjectDisplay(thread, ctx.runnerAliasesCache.get(parsed.executorId));
  }
  if (liveFields.tags !== undefined) {
    thread.tags = liveFields.tags;
  }
  ctx.liveTouchedThreads.add(threadId);
  return { ...thread };
}

export function applyRunnerTagCatalog(
  ctx: ThreadAggregatorContext,
  deviceId: string,
  catalog: readonly TaskTag[],
): boolean {
  let changed = false;
  for (const [key, thread] of ctx.cache.entries()) {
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
      recordLivePatch(ctx, deviceId, key, { fields: { tags: next } });
      ctx.liveTouchedThreads.add(key);
      changed = true;
    }
  }
  return changed;
}

export function applySessionTags(
  ctx: ThreadAggregatorContext,
  threadId: string,
  tags: readonly TaskTag[],
): boolean {
  const parsed = parseThreadKey(threadId);
  const thread = ctx.cache.get(threadId);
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
    recordLivePatch(ctx, parsed.executorId, threadId, { fields: { tags: next } });
  }
  ctx.liveTouchedThreads.add(threadId);
  return true;
}

export function getRunnerProjectOptions(
  ctx: ThreadAggregatorContext,
  deviceId: string,
  extraWorkdirs: readonly string[] = [],
): RunnerProjectOption[] {
  const aliases = ctx.runnerAliasesCache.get(deviceId);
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
  for (const dir of ctx.runnerRecentWorkdirsCache.get(deviceId) ?? []) addPath(dir);
  for (const thread of ctx.cache.values()) {
    if (thread.executorId !== deviceId || thread.remoteHostId || thread.isBuddyThread) continue;
    if (thread.workspaceKind === 'dialogue') continue;
    addPath(thread.projectDir ?? thread.workingDir);
  }
  return [...seen.values()];
}
