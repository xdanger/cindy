import { getThreadRecencyTimestamp } from './threadFilters';
import type { UnifiedThread } from './types';

export type AttentionKind = 'awaiting' | 'error' | 'unreadDone';

export function attentionKind(thread: UnifiedThread): AttentionKind {
  if (thread.pendingInteractionCount > 0 || thread.waitingOn === 'user') return 'awaiting';
  if (thread.hasError) return 'error';
  return 'unreadDone';
}

const ATTENTION_RANK: Record<AttentionKind, number> = { awaiting: 0, error: 1, unreadDone: 2 };
const RECENT_LIMIT = 8;

export interface HomeDesk {
  attention: UnifiedThread[];
  running: UnifiedThread[];
  recent: UnifiedThread[];
}

export function buildHomeDesk(threads: readonly UnifiedThread[]): HomeDesk {
  const live = threads.filter((thread) => thread.status !== 'archived');
  const byRecency = (a: UnifiedThread, b: UnifiedThread) =>
    getThreadRecencyTimestamp(b) - getThreadRecencyTimestamp(a);
  const attention = live
    .filter((thread) => thread.needsYou)
    .sort(
      (a, b) =>
        ATTENTION_RANK[attentionKind(a)] - ATTENTION_RANK[attentionKind(b)] || byRecency(a, b),
    );
  const running = live.filter((thread) => thread.running && !thread.needsYou).sort(byRecency);
  const recent = live
    .filter((thread) => !thread.needsYou && !thread.running)
    .sort(byRecency)
    .slice(0, RECENT_LIMIT);
  return { attention, running, recent };
}
