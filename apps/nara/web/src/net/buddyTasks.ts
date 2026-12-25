import { taskSnoozeUntil } from '@cindy/maker-shared/live-task-priority';
import {
  classifyPartnerTaskList,
  type PartnerTaskInput,
  type PartnerTaskSessionLike,
  type PartnerTaskStatus,
} from '@cindy/maker-shared/partner-workspace-tasks';
import { teammateFolderName, teammateFolderOfProjectPath } from '@cindy/maker-shared/teammate-project';
import { sessionProjectDirectory } from '@cindy/maker-shared/worktree-paths';
import { projectSidebarThreadsWithOrca } from '../orca';
import { getThreadRecencyTimestamp, isThreadAutoRunInBackground } from '../threadFilters';
import { makeThreadKey } from '../threadKey';
import type { BuddyProfile, UnifiedThread } from '../types';
import { isTeammateTaskRole } from './threadAggregator/normalize';

export const BUDDY_DISPATCHED_TASKS_COLLAPSED_LIMIT = 3;

export interface BuddyDispatchedTaskItem {
  thread: UnifiedThread;
  status: PartnerTaskStatus;
  unreadDone: boolean;
  isRunning: boolean;
  activityAtMs: number;
}

interface BuddyTaskSessionAdapter extends PartnerTaskSessionLike {
  thread: UnifiedThread;
}

const PERSONAL_COMPANION_ROLES: ReadonlySet<string> = new Set(['canonical', 'history', 'thread']);
const BOT_OWNED_TASK_ROLES: ReadonlySet<string> = new Set(['routine', 'channel', 'group']);

export function isBuddyPersonalThread(
  thread: Pick<UnifiedThread, 'companionRole' | 'source' | 'isBuddyThread'>,
): boolean {
  if (thread.companionRole && PERSONAL_COMPANION_ROLES.has(thread.companionRole)) {
    return true;
  }
  const isBotSource = thread.source?.toLowerCase() === 'bot';
  return (isBotSource || Boolean(thread.isBuddyThread)) && !isTeammateTaskRole(thread.companionRole);
}

function buddyMembers(buddy: BuddyProfile): Array<{ executorId: string; botId: string }> {
  return [
    ...(buddy.memberKeys ?? [{ executorId: buddy.executorId, botId: buddy.botId }]),
    ...(buddy.migratedMemberKeys ?? []),
  ];
}

function buildBuddyPersonalThreadIds(buddy: BuddyProfile): Set<string> {
  const ids = new Set<string>(buddy.memberThreadIds ?? []);
  if (buddy.canonicalThreadId) ids.add(buddy.canonicalThreadId);
  for (const cid of buddy.canonicalThreadIds ?? []) ids.add(cid);
  for (const sid of buddy.sessionIds) {
    ids.add(makeThreadKey(buddy.executorId, sid));
  }
  return ids;
}

function toPartnerTaskInput(thread: UnifiedThread): PartnerTaskInput<BuddyTaskSessionAdapter> {
  const workers = thread.orcaWorkers ?? [];
  const isRunning =
    thread.executorOnline && (thread.running || thread.autoContinuePending === true);
  const workerHasPendingInteraction = workers.some(
    (w) => w.needsYou && w.unreadAttention !== true && w.hasError !== true,
  );
  const workerHasError = workers.some(
    (w) =>
      !(w.executorOnline && (w.running || w.autoContinuePending === true)) && w.hasError === true,
  );
  const workerHasUnreadCompletion = workers.some(
    (w) =>
      !(w.executorOnline && (w.running || w.autoContinuePending === true)) &&
      w.hasError !== true &&
      w.unreadAttention === true,
  );
  const hasError = !isRunning && (thread.hasError === true || workerHasError);
  const hasUnreadCompletion =
    !isRunning && !hasError && (thread.unreadAttention === true || workerHasUnreadCompletion);
  const hasPendingInteraction =
    (!hasError && thread.needsYou && thread.unreadAttention !== true) ||
    workerHasPendingInteraction;
  const lastActivityAt =
    Number.isFinite(thread.updatedAt) && thread.updatedAt > 0
      ? new Date(thread.updatedAt).toISOString()
      : null;

  return {
    session: {
      id: thread.id,
      thread,
      deviceLinkDeviceId: thread.executorId,
      status: thread.status,
      orcaRole: thread.orcaRole ?? null,
      source: thread.source ?? null,
      companion: thread.companionId
        ? {
            id: thread.companionId,
            ...(thread.companionRole ? { role: thread.companionRole } : {}),
          }
        : null,
      projectDir: thread.projectDir,
      workingDir: thread.workingDir,
      pinnedAt: thread.pinnedAt ?? null,
      snoozedUntil: thread.snoozedUntil ?? null,
      snoozedAt: thread.snoozedAt ?? null,
      userSendAt: thread.userSendAt ?? null,
      lastActivityAt,
      inboxHandledAt: thread.inboxHandledAt,
      imInboxBound: thread.imInboxBound,
      interruptedTurnStartedAt: thread.interruptedTurnStartedAt ?? null,
      autoContinuePending: thread.executorOnline ? (thread.autoContinuePending ?? null) : null,
      archivedAt: thread.archivedAt ?? null,
    },
    signals: {
      hasPendingInteraction,
      hasError,
      isRunning,
      ...(isRunning && thread.autoRunStartedAtMs !== undefined
        ? { autoRunStartedAtMs: thread.autoRunStartedAtMs }
        : {}),
      hasUnreadCompletion,
    },
    activityAtMs: getThreadRecencyTimestamp(thread),
  };
}

export type BuddyTaskThreadLike = Pick<
  UnifiedThread,
  | 'id'
  | 'executorId'
  | 'source'
  | 'companionId'
  | 'companionRole'
  | 'isBuddyThread'
  | 'orcaRole'
  | 'orcaRemoteLead'
  | 'projectDir'
  | 'workingDir'
  | 'createdBySession'
>;

export interface BuddyOwnerResolver {
  resolveBuddy(thread: BuddyTaskThreadLike): BuddyProfile | null;
  resolveCreatorBuddy(thread: BuddyTaskThreadLike): BuddyProfile | null;
  resolveBuddyId(thread: BuddyTaskThreadLike): string | null;
}

function isOrcaWorkerThread(
  thread: Pick<UnifiedThread, 'orcaRole' | 'orcaRemoteLead'>,
): boolean {
  return (
    thread.orcaRole === 'worker' ||
    (thread.orcaRemoteLead != null && thread.orcaRemoteLead.releasedAt == null)
  );
}

export function createBuddyOwnerResolver(
  buddies: readonly BuddyProfile[],
): BuddyOwnerResolver {
  if (buddies.length === 0) {
    return {
      resolveBuddy: () => null,
      resolveCreatorBuddy: () => null,
      resolveBuddyId: () => null,
    };
  }

  const byMemberKey = new Map<string, BuddyProfile>();
  const byFolderKey = new Map<string, BuddyProfile>();
  const buddiesByBotId = new Map<string, Map<string, BuddyProfile>>();
  const personalThreadIdsByBuddy = new Map<string, Set<string>>();

  for (const buddy of buddies) {
    personalThreadIdsByBuddy.set(buddy.id, buildBuddyPersonalThreadIds(buddy));
    for (const member of buddyMembers(buddy)) {
      const memberKey = `${member.executorId}::${member.botId}`;
      if (!byMemberKey.has(memberKey)) byMemberKey.set(memberKey, buddy);
      const folder = teammateFolderName(member.botId);
      if (folder) {
        const folderKey = `${member.executorId}::${folder}`;
        if (!byFolderKey.has(folderKey)) byFolderKey.set(folderKey, buddy);
      }
      const map = buddiesByBotId.get(member.botId) ?? new Map<string, BuddyProfile>();
      if (!map.has(buddy.id)) map.set(buddy.id, buddy);
      buddiesByBotId.set(member.botId, map);
    }
  }

  const byUniqueBotId = new Map<string, BuddyProfile>();
  for (const [botId, map] of buddiesByBotId) {
    if (map.size === 1) {
      const only = map.values().next().value;
      if (only) byUniqueBotId.set(botId, only);
    }
  }

  const hasExplicitCompanionOwner = (thread: BuddyTaskThreadLike): boolean => {
    const isBotOwnedTask =
      thread.source?.toLowerCase() === 'bot' &&
      Boolean(thread.companionRole && BOT_OWNED_TASK_ROLES.has(thread.companionRole));
    const isCollabLead = thread.companionRole === 'collab' && thread.orcaRole !== 'worker';
    return (isBotOwnedTask || isCollabLead) && Boolean(thread.companionId);
  };

  const resolveCompanionOwner = (thread: BuddyTaskThreadLike): BuddyProfile | null => {
    const companionId = thread.companionId;
    if (!companionId) return null;
    return (
      byMemberKey.get(`${thread.executorId}::${companionId}`) ??
      byUniqueBotId.get(companionId) ??
      null
    );
  };

  const resolveWorkspaceFolder = (thread: BuddyTaskThreadLike): BuddyProfile | null => {
    const folder = teammateFolderOfProjectPath(
      sessionProjectDirectory({ projectDir: thread.projectDir, workingDir: thread.workingDir }),
    );
    if (folder !== null) {
      return byFolderKey.get(`${thread.executorId}::${folder}`) ?? null;
    }
    return null;
  };

  const resolveCreatedBy = (thread: BuddyTaskThreadLike): BuddyProfile | null => {
    const createdByBotId = thread.createdBySession?.botId;
    if (!createdByBotId) return null;
    const originDeviceId = thread.createdBySession?.deviceId ?? thread.executorId;
    const exact = byMemberKey.get(`${originDeviceId}::${createdByBotId}`);
    if (exact) return exact;
    if (!thread.createdBySession?.deviceId) {
      return byUniqueBotId.get(createdByBotId) ?? null;
    }
    return null;
  };

  const finalizeCandidate = (
    thread: BuddyTaskThreadLike,
    candidate: BuddyProfile | null,
  ): BuddyProfile | null => {
    if (!candidate) return null;
    if (personalThreadIdsByBuddy.get(candidate.id)?.has(thread.id)) return null;
    return candidate;
  };

  const resolveBuddy = (thread: BuddyTaskThreadLike): BuddyProfile | null => {
    if (thread.orcaRole === 'worker' || isBuddyPersonalThread(thread)) return null;
    if (hasExplicitCompanionOwner(thread)) {
      return finalizeCandidate(thread, resolveCompanionOwner(thread));
    }
    return finalizeCandidate(
      thread,
      resolveWorkspaceFolder(thread) ?? resolveCreatedBy(thread),
    );
  };

  const resolveCreatorBuddy = (thread: BuddyTaskThreadLike): BuddyProfile | null => {
    if (isOrcaWorkerThread(thread) || isBuddyPersonalThread(thread)) return null;
    if (hasExplicitCompanionOwner(thread)) {
      return finalizeCandidate(thread, resolveCompanionOwner(thread));
    }
    if (thread.createdBySession) {
      return finalizeCandidate(thread, resolveCreatedBy(thread));
    }
    return finalizeCandidate(thread, resolveWorkspaceFolder(thread));
  };

  return {
    resolveBuddy,
    resolveCreatorBuddy,
    resolveBuddyId: (thread) => resolveBuddy(thread)?.id ?? null,
  };
}

export function buildDispatchedTasksByBuddy(
  buddies: readonly BuddyProfile[],
  threads: readonly UnifiedThread[],
  nowMs: number = Date.now(),
): Map<string, BuddyDispatchedTaskItem[]> {
  const result = new Map<string, BuddyDispatchedTaskItem[]>();
  if (buddies.length === 0 || threads.length === 0) return result;

  const ownerResolver = createBuddyOwnerResolver(buddies);
  const projectedThreads = projectSidebarThreadsWithOrca(threads, 'active');
  const candidatesByBuddy = new Map<string, PartnerTaskInput<BuddyTaskSessionAdapter>[]>();

  for (const thread of projectedThreads) {
    if (thread.status !== 'active') continue;
    const ownerBuddyId = ownerResolver.resolveBuddyId(thread);
    if (!ownerBuddyId) continue;

    const list = candidatesByBuddy.get(ownerBuddyId) ?? [];
    list.push(toPartnerTaskInput(thread));
    candidatesByBuddy.set(ownerBuddyId, list);
  }

  for (const [buddyId, inputs] of candidatesByBuddy) {
    const summary = classifyPartnerTaskList(inputs, nowMs);
    if (summary.sidebarTasks.length === 0) continue;
    result.set(
      buddyId,
      summary.sidebarTasks.map((item) => ({
        thread: item.session.thread,
        status: item.status,
        unreadDone: item.unreadDone,
        isRunning:
          item.isRunning ||
          (item.status === 'pending' && isThreadAutoRunInBackground(item.session.thread)),
        activityAtMs: item.activityAtMs,
      })),
    );
  }

  return result;
}

export function nextBuddyTaskSnoozeExpiryMs(
  threads: readonly UnifiedThread[],
  nowMs: number,
): number | null {
  let soonest: number | null = null;
  for (const thread of threads) {
    if (thread.status !== 'active' || !thread.snoozedUntil) continue;
    const until = taskSnoozeUntil({
      snoozedUntil: thread.snoozedUntil,
      snoozedAt: thread.snoozedAt ?? null,
      userSendAt: thread.userSendAt ?? null,
    });
    if (until > nowMs && (soonest === null || until < soonest)) {
      soonest = until;
    }
  }
  return soonest;
}
