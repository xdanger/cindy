import { hasRunningTurn } from '../pluginPageActivity';
import type { UnifiedThread, WorktreeRemovalPreflight } from '../types';

export type BulkTaskAction = 'archive' | 'restore' | 'read' | 'pin' | 'unpin';

export type BulkTaskReason =
  | 'offline'
  | 'starting'
  | 'running'
  | 'queued'
  | 'subagents'
  | 'background'
  | 'goal'
  | 'waiting'
  | 'changes'
  | 'unchecked'
  | 'automation'
  | 'attached'
  | 'pinned'
  | 'changed'
  | 'unsupported'
  | 'failed';

export interface BulkTaskIssue {
  id: string;
  title: string;
  reason: BulkTaskReason;
  detail?: string;
}

export interface BulkTaskReport {
  action: BulkTaskAction;
  done: string[];
  issues: BulkTaskIssue[];
}

export interface BulkTaskProgress {
  done: number;
  total: number;
}

export type BulkStepResult = 'done' | { reason: BulkTaskReason; detail?: string };

export type ThreadArchiveInspection = {
  preflight: WorktreeRemovalPreflight;
  boundScheduleCount: number;
  schedulesChecked: boolean;
};

export function readArchiveBlock(
  thread: Pick<
    UnifiedThread,
    'executorOnline' | 'running' | 'source' | 'autoContinuePending' | 'orcaWorkers' | 'pendingInteractionCount'
  >,
  opts: { pendingCreation: boolean },
): BulkTaskReason | null {
  if (opts.pendingCreation) return 'starting';
  if (!thread.executorOnline) return 'offline';
  if (
    hasRunningTurn(thread) ||
    thread.autoContinuePending === true ||
    thread.orcaWorkers?.some((worker) => worker.running)
  ) {
    return 'running';
  }
  if (
    thread.pendingInteractionCount > 0 ||
    thread.orcaWorkers?.some((worker) => worker.pendingInteractionCount > 0)
  ) {
    return 'waiting';
  }
  return null;
}

export function readWorktreeBlock(preflight: WorktreeRemovalPreflight): BulkTaskReason | null {
  if (preflight === 'clean') return null;
  return preflight === 'unknown' || preflight === 'timed-out' ? 'unchecked' : 'changes';
}

export function readUnlistedBlock(
  threadId: string,
  activeScheduleTargets: ReadonlySet<string> | null,
): BulkTaskReason | null {
  if (activeScheduleTargets === null) return 'unchecked';
  return activeScheduleTargets.has(threadId) ? 'automation' : null;
}

export function readInspectionBlock(inspection: ThreadArchiveInspection): BulkTaskReason | null {
  return (
    readWorktreeBlock(inspection.preflight) ??
    (inspection.boundScheduleCount > 0
      ? 'automation'
      : inspection.schedulesChecked
        ? null
        : 'unchecked')
  );
}

export async function runBulkTasks<T extends { id: string; title: string }>(input: {
  action: BulkTaskAction;
  items: readonly T[];
  step: (item: T) => Promise<BulkStepResult>;
  isCurrent: () => boolean;
  onProgress?: (progress: BulkTaskProgress, settled: { id: string; result: BulkStepResult }) => void;
}): Promise<BulkTaskReport | null> {
  const report: BulkTaskReport = { action: input.action, done: [], issues: [] };
  let settled = 0;
  for (const item of input.items) {
    if (!input.isCurrent()) return null;
    let result: BulkStepResult;
    try {
      result = await input.step(item);
    } catch {
      result = { reason: 'failed' };
    }
    if (!input.isCurrent()) return null;
    if (result === 'done') report.done.push(item.id);
    else report.issues.push({ id: item.id, title: item.title, ...result });
    settled += 1;
    input.onProgress?.({ done: settled, total: input.items.length }, { id: item.id, result });
  }
  return report;
}
