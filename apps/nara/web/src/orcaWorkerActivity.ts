import type { UnifiedThread } from './types';

export function isOrcaWorkerActivityThread(
  threadKey: string,
  thread: Pick<UnifiedThread, 'orcaRole' | 'orcaLeadSessionId' | 'orcaRemoteLead'> | null | undefined,
  rosterWorkerThreadIds: ReadonlySet<string>,
): boolean {
  if (rosterWorkerThreadIds.has(threadKey)) return true;
  if (!thread) return false;
  if (thread.orcaRole === 'worker') return true;
  if (thread.orcaRole !== 'lead' && thread.orcaLeadSessionId) return true;
  return thread.orcaRemoteLead != null && thread.orcaRemoteLead.releasedAt == null;
}

export function countsTowardAppBadge(
  thread: Pick<
    UnifiedThread,
    'id' | 'needsYou' | 'unreadAttention' | 'hasError' | 'orcaRole' | 'orcaLeadSessionId' | 'orcaRemoteLead'
  >,
  rosterWorkerThreadIds: ReadonlySet<string>,
): boolean {
  if (!thread.needsYou) return false;
  if (thread.unreadAttention !== true || thread.hasError) return true;
  return !isOrcaWorkerActivityThread(thread.id, thread, rosterWorkerThreadIds);
}

export type ActivityBadgeDecision = 'count' | 'clear' | 'keep' | 'lookup';

export function decideActivityBadge(activity: {
  needsAttention: boolean;
  clearsAttention: boolean;
  unreadOnly: boolean;
  orcaWorker: boolean;
  knownThread: boolean;
  knownBuddy: boolean;
  openQuestion: boolean;
}): ActivityBadgeDecision {
  if (!activity.needsAttention) return activity.clearsAttention ? 'clear' : 'keep';
  if (!activity.unreadOnly) return 'count';
  if (activity.orcaWorker) return !activity.knownThread && activity.openQuestion ? 'keep' : 'clear';
  return activity.knownThread || activity.knownBuddy ? 'count' : 'lookup';
}

export function isSidebarOnlyActivity(params: {
  orcaWorker: boolean;
  knownThread: boolean;
  attention: boolean | undefined;
  fromOrcaWorkerActivityHost: boolean;
}): boolean {
  if (params.orcaWorker) return true;
  return !params.knownThread && params.fromOrcaWorkerActivityHost && params.attention === false;
}

export function notifiableActivityDescriptor<T>(descriptor: T | null, sidebarOnly: boolean): T | null {
  return sidebarOnly ? null : descriptor;
}
