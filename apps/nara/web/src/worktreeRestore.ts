export type WorktreeRestoreState =
  | { state: 'none' }
  | { state: 'missing' | 'pending'; worktreePath: string };

export interface WorktreeRestoreResult {
  ok: boolean;
  snapshotApplied: boolean;
  reason: string | null;
}

export function parseWorktreeRestoreState(raw: unknown): WorktreeRestoreState {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { state: 'none' };
  const row = raw as Record<string, unknown>;
  const worktreePath = typeof row.worktreePath === 'string' ? row.worktreePath : '';
  if (!worktreePath) return { state: 'none' };
  if (row.state === 'restorable') {
    return row.autoRestoreFailed === false ? { state: 'none' } : { state: 'missing', worktreePath };
  }
  if (row.state === 'present' && row.hasSnapshot === true) {
    return { state: 'pending', worktreePath };
  }
  return { state: 'none' };
}

export function worktreeNameOf(path: string): string {
  return path.split(/[\\/]/).filter(Boolean).pop() ?? path;
}

export function parseWorktreeRestoreResult(raw: unknown): WorktreeRestoreResult {
  const row = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  return {
    ok: row.ok === true,
    snapshotApplied: row.snapshotApplied !== false,
    reason: typeof row.reason === 'string' ? row.reason : null,
  };
}
