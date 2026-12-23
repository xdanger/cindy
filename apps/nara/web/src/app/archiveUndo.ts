import { managedWorktreeBaseRepo } from '@cindy/maker-shared/worktree-paths';
import type { UnifiedThread } from '../types';
import type { WorktreeRestoreResult, WorktreeRestoreState } from '../worktreeRestore';

export interface ArchivedTask {
  id: string;
  thread: UnifiedThread | null;
  hasWorktree: boolean;
}

export interface ArchiveUndoReport {
  restored: string[];
  failed: string[];
  withoutWorktree: string[];
}

export function archivedTaskOf(thread: UnifiedThread): ArchivedTask {
  return {
    id: thread.id,
    thread,
    hasWorktree: Boolean(thread.workingDir && managedWorktreeBaseRepo(thread.workingDir)),
  };
}

export function canUndoArchive(thread: Pick<UnifiedThread, 'orcaRole'>): boolean {
  return thread.orcaRole !== 'worker';
}

export async function undoArchive(
  tasks: readonly ArchivedTask[],
  deps: {
    unarchive: (task: ArchivedTask) => Promise<boolean>;
    restoreWorktree: (threadId: string) => Promise<WorktreeRestoreResult>;
    readWorktree: (threadId: string) => Promise<WorktreeRestoreState>;
    isCurrent: () => boolean;
  },
): Promise<ArchiveUndoReport | null> {
  const report: ArchiveUndoReport = { restored: [], failed: [], withoutWorktree: [] };
  for (const task of tasks) {
    if (!deps.isCurrent()) return null;
    const restored = await deps.unarchive(task).catch(() => false);
    if (!deps.isCurrent()) return null;
    if (!restored) {
      report.failed.push(task.id);
      continue;
    }
    report.restored.push(task.id);
    if (!task.hasWorktree) continue;
    const worktree = await deps.restoreWorktree(task.id).catch(() => null);
    if (worktree?.ok && worktree.snapshotApplied) continue;
    if (worktree?.reason === 'gone') {
      report.withoutWorktree.push(task.id);
      continue;
    }
    const state = await deps.readWorktree(task.id).catch(() => null);
    if (state?.state !== 'none') report.withoutWorktree.push(task.id);
  }
  return deps.isCurrent() ? report : null;
}
