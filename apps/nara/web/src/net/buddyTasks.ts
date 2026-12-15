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
import { getThreadRecencyTimestamp } from '../threadFilters';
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
      hasUnreadCompletion,
    },
    activityAtMs: getThreadRecencyTimestamp(thread),
  };
}

export function buildDispatchedTasksByBuddy(
  buddies: readonly BuddyProfile[],
  threads: readonly UnifiedThread[],
  nowMs: number = Date.now(),
): Map<string, BuddyDispatchedTaskItem[]> {
  const result = new Map<string, BuddyDispatchedTaskItem[]>();
  if (buddies.length === 0 || threads.length === 0) return result;

  const byMemberKey = new Map<string, string>();
  const byFolderKey = new Map<string, string>();
  const buddyIdsByBotId = new Map<string, Set<string>>();
  const personalThreadIdsByBuddy = new Map<string, Set<string>>();

  for (const buddy of buddies) {
    personalThreadIdsByBuddy.set(buddy.id, buildBuddyPersonalThreadIds(buddy));
    for (const member of buddyMembers(buddy)) {
      const memberKey = `${member.executorId}::${member.botId}`;
      if (!byMemberKey.has(memberKey)) byMemberKey.set(memberKey, buddy.id);
      const folder = teammateFolderName(member.botId);
      if (folder) {
        const folderKey = `${member.executorId}::${folder}`;
        if (!byFolderKey.has(folderKey)) byFolderKey.set(folderKey, buddy.id);
      }
      const set = buddyIdsByBotId.get(member.botId) ?? new Set<string>();
      set.add(buddy.id);
      buddyIdsByBotId.set(member.botId, set);
    }
  }

  const byUniqueBotId = new Map<string, string>();
  for (const [botId, ids] of buddyIdsByBotId) {
    if (ids.size === 1) {
      const only = ids.values().next().value;
      if (only) byUniqueBotId.set(botId, only);
    }
  }

  const resolveOwnerBuddyId = (thread: UnifiedThread): string | null => {
    const isBotOwnedTask =
      thread.source?.toLowerCase() === 'bot' &&
      Boolean(thread.companionRole && BOT_OWNED_TASK_ROLES.has(thread.companionRole));
    const isCollabLead = thread.companionRole === 'collab' && thread.orcaRole !== 'worker';
    if ((isBotOwnedTask || isCollabLead) && thread.companionId) {
      return (
        byMemberKey.get(`${thread.executorId}::${thread.companionId}`) ??
        byUniqueBotId.get(thread.companionId) ??
        null
      );
    }

    const folder = teammateFolderOfProjectPath(
      sessionProjectDirectory({ projectDir: thread.projectDir, workingDir: thread.workingDir }),
    );
    if (folder !== null) {
      const folderOwner = byFolderKey.get(`${thread.executorId}::${folder}`);
      if (folderOwner) return folderOwner;
    }

    const createdByBotId = thread.createdBySession?.botId;
    if (createdByBotId) {
      const originDeviceId = thread.createdBySession?.deviceId ?? thread.executorId;
      const exact = byMemberKey.get(`${originDeviceId}::${createdByBotId}`);
      if (exact) return exact;
      if (!thread.createdBySession?.deviceId) {
        return byUniqueBotId.get(createdByBotId) ?? null;
      }
    }

    return null;
  };

  const projectedThreads = projectSidebarThreadsWithOrca(threads, 'active');
  const candidatesByBuddy = new Map<string, PartnerTaskInput<BuddyTaskSessionAdapter>[]>();

  for (const thread of projectedThreads) {
    if (thread.status !== 'active' || thread.orcaRole === 'worker') continue;
    if (isBuddyPersonalThread(thread)) continue;

    const ownerBuddyId = resolveOwnerBuddyId(thread);
    if (!ownerBuddyId) continue;
    if (personalThreadIdsByBuddy.get(ownerBuddyId)?.has(thread.id)) continue;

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
        isRunning: item.isRunning,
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
