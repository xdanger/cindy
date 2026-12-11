import { normalizeTaskTags } from '@cindy/maker-shared';
import { sideChatCreatedAtOf } from '../../sideChatHistory';
import { parseThreadTaskMove } from '../../taskMoveRecord';
import { makeThreadKey, parseOrcaRemoteLead } from '../../threadKey';
import { isClearableUnreadActivity } from '../../threadMarkRead';
import type { RunnerDevice, UnifiedThread } from '../../types';
import {
  buildHostProjectKey,
  collapseWorktreeDir,
  extractProjectBasename,
  projectComparisonKey,
  resolveRunnerProjectNames,
} from '../projectNaming';
import {
  getPendingLivePatchForRead,
  pruneLivePatchesForRunner,
  shouldPreservePatchedRow,
} from './livePatches';
import {
  asFastMode,
  asIsoTimestampOrNull,
  asNonBlankStringOrNull,
  asTimestamp,
  asTrimmedStringOrNull,
  extractActiveSessionId,
  extractPreview,
  extractSessionActivityTimestamp,
  extractSessionId,
  isAutomationRow,
  isRecord,
  resolveWaitingOn,
  stripLegacySchedulePrefix,
  unwrapArray,
} from './normalize';
import { clearThreadCachedInteractionMeta } from './state';
import type {
  ActiveSessionMeta,
  InFlightThreadActivity,
  ParsedProjectAliases,
  PendingCountKind,
  PreparedSessionRow,
  ThreadAggregatorContext,
  ThreadStatus,
} from './types';

function reconcileInteractionState(
  activeMeta: ActiveSessionMeta | undefined,
  liveCount: number,
  inFlight: InFlightThreadActivity | undefined,
  activitySeqBeforeFetch: number,
): {
  pendingInteractionCount: number;
  needsYou: boolean;
  pendingCountKind: PendingCountKind | null;
  worktreeProvisioningFailed: boolean;
} {
  const preservesWorktreeFailure = Boolean(activeMeta?.worktreeProvisioningFailed);
  const clearsAttentionOnly =
    inFlight !== undefined && inFlight.clearAttentionOnlySeq > activitySeqBeforeFetch;
  const activeAttentionCleared =
    clearsAttentionOnly && activeMeta?.pendingCountKind === 'attention' && !preservesWorktreeFailure;
  const activeCount = activeAttentionCleared ? 0 : (activeMeta?.pendingCount ?? 0);
  const activeKind = activeAttentionCleared ? null : (activeMeta?.pendingCountKind ?? null);
  const activeNeedsYou = activeAttentionCleared ? false : Boolean(activeMeta?.needsYou);
  const hasNewerInteraction =
    inFlight !== undefined &&
    inFlight.hasInteractionState &&
    inFlight.interactionSeq > activitySeqBeforeFetch;
  if (!hasNewerInteraction) {
    const pendingInteractionCount = Math.max(activeCount, liveCount);
    return {
      pendingInteractionCount,
      needsYou: pendingInteractionCount > 0 || activeNeedsYou,
      pendingCountKind: liveCount > 0 ? null : activeKind,
      worktreeProvisioningFailed: preservesWorktreeFailure,
    };
  }
  const matchingLowers = inFlight.interactionLowerWindows.filter(
    (window) => activitySeqBeforeFetch >= window.minStartSeq && window.seq > activitySeqBeforeFetch,
  );
  if (matchingLowers.length > 0) {
    const hasPhaseClear = matchingLowers.some((window) => window.kind === 'phase-clear');
    const hasCompletedClear = matchingLowers.some((window) => window.kind === 'completed-clear');
    const worktreeFloor = preservesWorktreeFailure && activeNeedsYou ? 1 : 0;
    const snapshotMinRemaining = hasPhaseClear
      ? 0
      : hasCompletedClear
        ? worktreeFloor
        : Math.max(worktreeFloor, activeCount - matchingLowers.length);
    const pendingInteractionCount = Math.max(
      inFlight.pendingInteractionCount,
      snapshotMinRemaining,
      liveCount,
    );
    return {
      pendingInteractionCount,
      needsYou: inFlight.needsYou || pendingInteractionCount > 0,
      pendingCountKind:
        liveCount > 0
          ? null
          : snapshotMinRemaining > inFlight.pendingInteractionCount
            ? hasCompletedClear && preservesWorktreeFailure
              ? 'attention'
              : activeKind
            : inFlight.pendingCountKind,
      worktreeProvisioningFailed: preservesWorktreeFailure && !hasPhaseClear,
    };
  }
  const pendingInteractionCount = Math.max(inFlight.pendingInteractionCount, activeCount, liveCount);
  const pendingCountKind: PendingCountKind | null =
    liveCount > 0
      ? null
      : activeCount > inFlight.pendingInteractionCount
        ? activeKind
        : activeCount === inFlight.pendingInteractionCount &&
            activeMeta !== undefined &&
            !activeAttentionCleared &&
            activeKind === null
          ? null
          : inFlight.pendingCountKind;
  return {
    pendingInteractionCount,
    needsYou: inFlight.needsYou || pendingInteractionCount > 0 || activeNeedsYou,
    pendingCountKind,
    worktreeProvisioningFailed: preservesWorktreeFailure,
  };
}

export function indexActiveSessions(rawActive: unknown): Map<string, ActiveSessionMeta> {
  const activeBySession = new Map<string, ActiveSessionMeta>();
  for (const row of unwrapArray(rawActive)) {
    const sid = extractActiveSessionId(row);
    if (!sid) continue;
    const phase = typeof row.activityPhase === 'string' ? row.activityPhase : '';
    const running = Boolean(row.isTurnRunning) || phase === 'running';
    const hasExplicitPendingCount =
      typeof row.pendingInteractionCount === 'number' && row.pendingInteractionCount > 0;
    const interactionPending =
      phase === 'needs-interaction' ||
      Boolean(row.hasPendingInteraction) ||
      Boolean(row.waitingForApproval) ||
      phase === 'waiting_approval' ||
      phase === 'waiting_input' ||
      phase === 'needs_input' ||
      hasExplicitPendingCount;
    const needsInteraction = interactionPending || Boolean(row.activityAttention);
    const worktreeProvisioningFailed = row.worktreeProvisioningStatus === 'failed';
    const pendingCount = hasExplicitPendingCount
      ? Math.max(row.pendingInteractionCount as number, 1)
      : needsInteraction
        ? 1
        : 0;
    const pendingCountKind: PendingCountKind | null =
      !needsInteraction || hasExplicitPendingCount
        ? null
        : interactionPending
          ? 'synthesized'
          : 'attention';
    activeBySession.set(sid, {
      running,
      needsYou: pendingCount > 0 || needsInteraction,
      unreadAttention: isClearableUnreadActivity(
        running ? 'running' : phase,
        row.activityAttention === true && !worktreeProvisioningFailed,
        Boolean(row.hasPendingInteraction) ||
          Boolean(row.waitingForApproval) ||
          hasExplicitPendingCount,
      ),
      pendingCount,
      pendingCountKind,
      worktreeProvisioningFailed,
    });
  }
  return activeBySession;
}

function prepareRunnerSessions(
  ctx: ThreadAggregatorContext,
  params: {
    runner: RunnerDevice;
    status: ThreadStatus;
    sessionRows: readonly Record<string, unknown>[];
    botIdBySession: ReadonlyMap<string, string>;
    patchSeqBeforeFetch: number;
    hadPriorInFlightSync: boolean;
    reconcileNow: number;
  },
): PreparedSessionRow[] {
  const prepared: PreparedSessionRow[] = [];
  for (const row of params.sessionRows) {
    const sid = extractSessionId(row);
    if (!sid) continue;
    const key = makeThreadKey(params.runner.deviceId, sid);
    const prev = ctx.cache.get(key);
    const livePatch = getPendingLivePatchForRead(
      ctx,
      key,
      params.patchSeqBeforeFetch,
      params.hadPriorInFlightSync,
      params.reconcileNow,
    );
    if (livePatch?.status === 'deleted') continue;
    let updatedAt = extractSessionActivityTimestamp(row, prev?.updatedAt ?? 0);
    if (livePatch?.activityAt != null && updatedAt < livePatch.activityAt) {
      updatedAt = livePatch.activityAt;
    }
    const createdAt = asTimestamp(row.createdAt, prev?.createdAt ?? updatedAt);
    const workingDir = asTrimmedStringOrNull(row.workingDir);
    const companion = isRecord(row.companion) ? row.companion : null;
    const companionId =
      asTrimmedStringOrNull(companion?.id) || params.botIdBySession.get(sid) || null;
    const isBuddyThread =
      Boolean(companionId) ||
      (typeof row.source === 'string' && row.source.toLowerCase() === 'bot');
    const patchedStatus = livePatch ? livePatch.status : null;
    const patchedFields = livePatch ? livePatch.fields : null;
    if (!isBuddyThread && patchedStatus !== null && patchedStatus !== params.status) continue;
    const effectiveWorkingDir =
      patchedFields && 'workingDir' in patchedFields
        ? (patchedFields.workingDir ?? null)
        : workingDir;
    const workspaceKind =
      patchedFields && 'workspaceKind' in patchedFields
        ? (patchedFields.workspaceKind ?? null)
        : asTrimmedStringOrNull(row.workspaceKind);
    const rawProjectDir =
      workspaceKind === 'dialogue'
        ? null
        : patchedFields && 'projectDir' in patchedFields
          ? (patchedFields.projectDir ?? null)
          : asTrimmedStringOrNull(row.projectDir) ||
            asTrimmedStringOrNull(companion?.taskProjectDir) ||
            effectiveWorkingDir;
    const projectDir = collapseWorktreeDir(rawProjectDir);
    const remoteHostId = asTrimmedStringOrNull(row.remoteHostId);
    const orcaRole =
      patchedFields && patchedFields.orcaRole !== undefined
        ? patchedFields.orcaRole
        : asTrimmedStringOrNull(row.orcaRole);
    prepared.push({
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
      orcaRole,
      patchedStatus,
      patchedFields,
    });
  }
  return prepared;
}

function buildUnifiedThread(
  ctx: ThreadAggregatorContext,
  params: {
    runner: RunnerDevice;
    status: ThreadStatus;
    item: PreparedSessionRow;
    activeBySession: ReadonlyMap<string, ActiveSessionMeta>;
    activitySeqBeforeFetch: number;
    parsedAliases: ParsedProjectAliases;
    projectNames: ReadonlyMap<string, string>;
  },
): { thread: UnifiedThread; pendingCountKind: PendingCountKind | null; worktreeProvisioningFailed: boolean } {
  const {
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
    orcaRole,
    patchedStatus,
    patchedFields,
  } = params.item;
  const activeMeta = params.activeBySession.get(sid);
  const liveCount = ctx.liveInteractions.get(key)?.size ?? 0;
  const inFlight = ctx.inFlightThreadActivity.get(key);
  const hasNewerRunning =
    inFlight !== undefined && inFlight.runningSeq > params.activitySeqBeforeFetch;
  const hasNewerUnread =
    inFlight !== undefined && inFlight.unreadAttentionSeq > params.activitySeqBeforeFetch;
  const running = hasNewerRunning ? Boolean(inFlight.running) : (activeMeta?.running ?? false);
  const { pendingInteractionCount, needsYou, pendingCountKind, worktreeProvisioningFailed } =
    reconcileInteractionState(activeMeta, liveCount, inFlight, params.activitySeqBeforeFetch);
  const compKey = projectDir
    ? projectComparisonKey(buildHostProjectKey(projectDir, remoteHostId), params.parsedAliases.platform)
    : null;
  const projectName =
    (compKey ? params.projectNames.get(compKey) : null) ?? extractProjectBasename(projectDir);
  const rawUnreadAttention = hasNewerUnread
    ? inFlight.unreadAttention
    : activeMeta?.unreadAttention && liveCount === 0
      ? true
      : undefined;
  const unreadAttention =
    activeMeta?.worktreeProvisioningFailed &&
    inFlight?.lastUnreadPhase === 'error' &&
    rawUnreadAttention === true
      ? undefined
      : rawUnreadAttention;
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
      : asNonBlankStringOrNull(row.pinnedAt);
  const effectivePinned =
    patchedFields && 'pinnedAt' in patchedFields
      ? effectivePinnedAt !== null
      : Boolean(row.pinned ?? row.isPinned ?? row.pinnedAt);
  const effectiveSnoozedUntil =
    patchedFields && 'snoozedUntil' in patchedFields
      ? (patchedFields.snoozedUntil ?? null)
      : asNonBlankStringOrNull(row.snoozedUntil);
  const effectiveSnoozedAt =
    patchedFields && 'snoozedAt' in patchedFields
      ? (patchedFields.snoozedAt ?? null)
      : asNonBlankStringOrNull(row.snoozedAt);
  const effectiveUserSendAt =
    patchedFields && 'userSendAt' in patchedFields
      ? (patchedFields.userSendAt ?? null)
      : asIsoTimestampOrNull(row.userSendAt);
  const effectiveTags =
    patchedFields && patchedFields.tags !== undefined
      ? patchedFields.tags
      : 'tags' in row
        ? normalizeTaskTags(row.tags)
        : (prev?.tags ?? []);

  const modelGroupRouteName = asTrimmedStringOrNull(row.modelGroupRouteName);

  const thread: UnifiedThread = {
    id: key,
    sessionId: sid,
    executorId: params.runner.deviceId,
    executorName: params.runner.name,
    executorOnline: true,
    title: effectiveTitle,
    preview: extractPreview(row) ?? prev?.preview ?? null,
    workingDir,
    projectDir,
    projectName,
    projectIcon: (compKey && params.parsedAliases.icons.get(compKey)) || null,
    companionId,
    isBuddyThread,
    agentKind: asNonBlankStringOrNull(row.agentKind),
    model: asNonBlankStringOrNull(row.model),
    providerId: asTrimmedStringOrNull(row.providerId),
    ...(modelGroupRouteName ? { modelGroupRouteName } : {}),
    agentDeviceId: asTrimmedStringOrNull(row.agentDeviceId),
    effort: asTrimmedStringOrNull(row.effort),
    fastMode: asFastMode(row.fastMode),
    permissionMode: asTrimmedStringOrNull(row.permissionMode),
    remoteHostId,
    source: asTrimmedStringOrNull(row.source),
    workspaceKind,
    orcaRole,
    orcaLeadSessionId:
      patchedFields && patchedFields.orcaLeadSessionId !== undefined
        ? patchedFields.orcaLeadSessionId
        : asTrimmedStringOrNull(row.orcaLeadSessionId),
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
            : params.status,
    pinned: effectivePinned,
    pinnedAt: effectivePinnedAt,
    snoozedUntil: effectiveSnoozedUntil,
    snoozedAt: effectiveSnoozedAt,
    userSendAt: effectiveUserSendAt,
    tags: effectiveTags,
    running,
    needsYou,
    ...(unreadAttention !== undefined ? { unreadAttention } : {}),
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
  return { thread, pendingCountKind, worktreeProvisioningFailed };
}

function pruneRunnerCachedThreads(
  ctx: ThreadAggregatorContext,
  params: {
    deviceId: string;
    status: ThreadStatus;
    seenIds: ReadonlySet<string>;
    myRunnerSyncSeq: number;
    maxSyncedLimit: number;
    effectiveLimit: number;
    rawSessionCount: number;
    fetchedBuddyRows: boolean;
    hasWiderConcurrentRead: boolean;
    patchSeqBeforeFetch: number;
    hadPriorInFlightSync: boolean;
    reconcileNow: number;
  },
): void {
  const preserveRow = (key: string): boolean =>
    shouldPreservePatchedRow(
      ctx,
      key,
      params.status,
      params.patchSeqBeforeFetch,
      params.hadPriorInFlightSync,
      params.reconcileNow,
    );
  const canPruneOrdinaryRows =
    !params.hasWiderConcurrentRead &&
    (params.effectiveLimit >= params.maxSyncedLimit || params.rawSessionCount === 0);
  for (const [key, cached] of ctx.cache.entries()) {
    if (cached.executorId !== params.deviceId || params.seenIds.has(key)) continue;
    if ((ctx.threadWriteSeq.get(key) ?? 0) > params.myRunnerSyncSeq) continue;
    if (preserveRow(key)) continue;
    if (cached.isBuddyThread) {
      if (params.fetchedBuddyRows) {
        ctx.cache.delete(key);
        clearThreadCachedInteractionMeta(ctx, key);
        ctx.threadWriteSeq.set(key, params.myRunnerSyncSeq);
      }
    } else if (cached.status === params.status && (canPruneOrdinaryRows || cached.pinned)) {
      ctx.cache.delete(key);
      clearThreadCachedInteractionMeta(ctx, key);
      ctx.threadWriteSeq.set(key, params.myRunnerSyncSeq);
    }
  }
  if (!canPruneOrdinaryRows) {
    const retentionCap = Math.max(params.maxSyncedLimit, params.effectiveLimit);
    const overflowCandidates: UnifiedThread[] = [];
    for (const cached of ctx.cache.values()) {
      if (
        cached.executorId !== params.deviceId ||
        cached.isBuddyThread ||
        cached.pinned ||
        cached.status !== params.status
      ) {
        continue;
      }
      overflowCandidates.push(cached);
    }
    if (overflowCandidates.length > retentionCap) {
      overflowCandidates.sort(
        (a, b) =>
          Number(params.seenIds.has(b.id)) - Number(params.seenIds.has(a.id)) ||
          b.updatedAt - a.updatedAt,
      );
      for (const evict of overflowCandidates.slice(retentionCap)) {
        if ((ctx.threadWriteSeq.get(evict.id) ?? 0) > params.myRunnerSyncSeq) continue;
        if (preserveRow(evict.id)) continue;
        ctx.cache.delete(evict.id);
        clearThreadCachedInteractionMeta(ctx, evict.id);
      }
    }
  }
}

export function reconcileRunnerThreads(
  ctx: ThreadAggregatorContext,
  params: {
    runner: RunnerDevice;
    status: ThreadStatus;
    syncKey: string;
    sessionRows: readonly Record<string, unknown>[];
    rawSessionCount: number;
    activeBySession: ReadonlyMap<string, ActiveSessionMeta>;
    parsedAliases: ParsedProjectAliases;
    persistentDirs: readonly string[];
    botIdBySession: ReadonlyMap<string, string>;
    fetchedBuddyRows: boolean;
    myRunnerSyncSeq: number;
    effectiveLimit: number;
    hasWiderConcurrentRead: boolean;
    patchSeqBeforeFetch: number;
    activitySeqBeforeFetch: number;
    hadPriorInFlightSync: boolean;
    reconcileNow: number;
    isSoleRunnerSync: boolean;
  },
): void {
  const preparedSessions = prepareRunnerSessions(ctx, {
    runner: params.runner,
    status: params.status,
    sessionRows: params.sessionRows,
    botIdBySession: params.botIdBySession,
    patchSeqBeforeFetch: params.patchSeqBeforeFetch,
    hadPriorInFlightSync: params.hadPriorInFlightSync,
    reconcileNow: params.reconcileNow,
  });
  const projectNames = resolveRunnerProjectNames({
    platform: params.parsedAliases.platform,
    aliases: params.parsedAliases.aliases,
    persistentDirs: [...params.persistentDirs],
    sessions: preparedSessions
      .filter((s) => s.orcaRole !== 'worker')
      .map((s) => ({
        projectDir: s.projectDir,
        remoteHostId: s.remoteHostId,
        createdAt: s.createdAt,
      })),
  });
  const seenIds = new Set<string>();
  for (const item of preparedSessions) {
    seenIds.add(item.key);
    const { thread, pendingCountKind, worktreeProvisioningFailed } = buildUnifiedThread(ctx, {
      runner: params.runner,
      status: params.status,
      item,
      activeBySession: params.activeBySession,
      activitySeqBeforeFetch: params.activitySeqBeforeFetch,
      parsedAliases: params.parsedAliases,
      projectNames,
    });
    const existingWriteSeq = ctx.threadWriteSeq.get(item.key) ?? 0;
    if (existingWriteSeq <= params.myRunnerSyncSeq) {
      ctx.cache.set(item.key, thread);
      ctx.threadWriteSeq.set(item.key, params.myRunnerSyncSeq);
      if (pendingCountKind !== null) {
        ctx.pendingCountKind.set(item.key, pendingCountKind);
      } else {
        ctx.pendingCountKind.delete(item.key);
      }
      if (worktreeProvisioningFailed) {
        ctx.failedWorktreeThreads.add(item.key);
      } else {
        ctx.failedWorktreeThreads.delete(item.key);
      }
      if (thread.pendingInteractionCount === 0) {
        ctx.lastKnownInteractionIds.delete(item.key);
      }
    }
  }

  const maxSyncedLimit = ctx.runnerMaxSyncedLimit.get(params.syncKey) ?? 0;
  ctx.runnerMaxSyncedLimit.set(params.syncKey, Math.max(maxSyncedLimit, params.effectiveLimit));
  let appliedLimits = ctx.runnerAppliedSeqByLimit.get(params.syncKey);
  if (!appliedLimits) {
    appliedLimits = new Map();
    ctx.runnerAppliedSeqByLimit.set(params.syncKey, appliedLimits);
  }
  appliedLimits.set(
    params.effectiveLimit,
    Math.max(appliedLimits.get(params.effectiveLimit) ?? 0, params.myRunnerSyncSeq),
  );
  pruneRunnerCachedThreads(ctx, {
    deviceId: params.runner.deviceId,
    status: params.status,
    seenIds,
    myRunnerSyncSeq: params.myRunnerSyncSeq,
    maxSyncedLimit,
    effectiveLimit: params.effectiveLimit,
    rawSessionCount: params.rawSessionCount,
    fetchedBuddyRows: params.fetchedBuddyRows,
    hasWiderConcurrentRead: params.hasWiderConcurrentRead,
    patchSeqBeforeFetch: params.patchSeqBeforeFetch,
    hadPriorInFlightSync: params.hadPriorInFlightSync,
    reconcileNow: params.reconcileNow,
  });
  if (params.isSoleRunnerSync) {
    pruneLivePatchesForRunner(
      ctx,
      params.runner.deviceId,
      params.patchSeqBeforeFetch,
      params.reconcileNow,
    );
  }
}
