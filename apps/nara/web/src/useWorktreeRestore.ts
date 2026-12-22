import { useCallback, useEffect, useRef, useState } from 'react';
import { api } from './api';
import type { WorktreeRestoreState } from './worktreeRestore';

export type WorktreeRestoreNotice = Exclude<WorktreeRestoreState, { state: 'none' }>;
export type WorktreeRestoreOutcome = 'restored' | 'pending' | 'failed';

const DISMISSED_KEY = 'nara:worktree-restore-dismissed:v1';
const DISMISSED_LIMIT = 100;

export const worktreeNoticeSignature = (threadId: string, notice: WorktreeRestoreNotice) =>
  `${threadId}\n${notice.state}\n${notice.worktreePath}`;

function readDismissed(): string[] {
  try {
    const parsed: unknown = JSON.parse(localStorage.getItem(DISMISSED_KEY) ?? '[]');
    return Array.isArray(parsed) ? parsed.filter((item) => typeof item === 'string') : [];
  } catch {
    return [];
  }
}

function rememberDismissed(signature: string): void {
  try {
    const next = [...readDismissed().filter((item) => item !== signature), signature];
    localStorage.setItem(DISMISSED_KEY, JSON.stringify(next.slice(-DISMISSED_LIMIT)));
  } catch {
    return;
  }
}

export function useWorktreeRestore({
  threadId,
  enabled,
  onOutcome,
}: {
  threadId: string;
  enabled: boolean;
  onOutcome: (outcome: WorktreeRestoreOutcome) => void;
}) {
  const [notice, setNotice] = useState<WorktreeRestoreNotice | null>(null);
  const [restoring, setRestoring] = useState(false);
  const threadRef = useRef(threadId);
  threadRef.current = threadId;

  const check = useCallback(async () => {
    const state = await api.getWorktreeRestoreState(threadId);
    if (threadRef.current !== threadId) return;
    const visible =
      state.state !== 'none' &&
      !readDismissed().includes(worktreeNoticeSignature(threadId, state));
    setNotice(visible ? state : null);
  }, [threadId]);

  useEffect(() => {
    setNotice(null);
    setRestoring(false);
    if (enabled) void check().catch(() => undefined);
  }, [check, enabled]);

  const restore = useCallback(async () => {
    setRestoring(true);
    let outcome: WorktreeRestoreOutcome = 'failed';
    try {
      const result = await api.restoreThreadWorktree(threadId);
      outcome = !result.ok ? 'failed' : result.snapshotApplied ? 'restored' : 'pending';
    } catch {
      outcome = 'failed';
    }
    if (threadRef.current !== threadId) return;
    setRestoring(false);
    onOutcome(outcome);
    if (outcome === 'restored') setNotice(null);
    else await check().catch(() => undefined);
  }, [check, onOutcome, threadId]);

  const dismiss = useCallback(() => {
    if (notice) rememberDismissed(worktreeNoticeSignature(threadId, notice));
    setNotice(null);
  }, [notice, threadId]);

  return { notice, restoring, restore, dismiss };
}
