export interface BuddyNumberTarget {
  key: string;
}

export interface TaskNumberTarget {
  threadId: string;
  buddyId: string | null;
}

interface NumberTargetMap {
  buddy: BuddyNumberTarget;
  task: TaskNumberTarget;
}

export type NumberTargetKind = keyof NumberTargetMap;

interface Slot<T> {
  items: readonly T[];
  activate: ((item: T) => void) | null;
  pending: { index: number; expiresAt: number } | null;
}

const PENDING_PRESS_MS = 2000;

const slots: { [K in NumberTargetKind]: Slot<NumberTargetMap[K]> } = {
  buddy: { items: [], activate: null, pending: null },
  task: { items: [], activate: null, pending: null },
};

export function publishNumberTargets<K extends NumberTargetKind>(
  kind: K,
  items: readonly NumberTargetMap[K][],
  activate: (item: NumberTargetMap[K]) => void,
): () => void {
  const slot = slots[kind] as Slot<NumberTargetMap[K]>;
  slot.items = items;
  slot.activate = activate;
  const pending = slot.pending;
  if (pending && items.length > 0) {
    slot.pending = null;
    const item = items[pending.index];
    if (item && Date.now() <= pending.expiresAt) queueMicrotask(() => activate(item));
  }
  return () => {
    if (slot.activate !== activate) return;
    slot.activate = null;
    slot.items = [];
  };
}

export type NumberTargetPress = 'activated' | 'empty' | 'awaiting-sidebar';

export function pressNumberTarget(kind: NumberTargetKind, index: number): NumberTargetPress {
  const slot = slots[kind] as Slot<NumberTargetMap[NumberTargetKind]>;
  const activate = slot.activate;
  if (!activate) {
    slot.pending = { index, expiresAt: Date.now() + PENDING_PRESS_MS };
    return 'awaiting-sidebar';
  }
  slot.pending = null;
  const item = slot.items[index];
  if (!item) return 'empty';
  activate(item);
  return 'activated';
}

export function hasNumberTarget(kind: NumberTargetKind, index: number): boolean {
  const slot = slots[kind];
  return !slot.activate || index < slot.items.length;
}

export function listNumberTargets<K extends NumberTargetKind>(
  kind: K,
): readonly NumberTargetMap[K][] {
  return slots[kind].items as readonly NumberTargetMap[K][];
}

export function resetNumberTargets(): void {
  slots.buddy = { items: [], activate: null, pending: null };
  slots.task = { items: [], activate: null, pending: null };
}

export function listDisplayedTopLevelThreads<T>({
  pinnedThreads,
  unpinnedThreads,
  projectGroups,
  collapsedGroups,
  statusMode,
}: {
  pinnedThreads: readonly T[];
  unpinnedThreads: readonly T[];
  projectGroups: readonly { key: string; threads: readonly T[] }[] | null;
  collapsedGroups: ReadonlySet<string>;
  statusMode: 'active' | 'archived';
}): T[] {
  const out: T[] = [];
  if (!collapsedGroups.has('section:pinned')) out.push(...pinnedThreads);
  if (projectGroups) {
    for (const group of projectGroups) {
      if (!collapsedGroups.has(`project:${group.key}`)) out.push(...group.threads);
    }
  } else if (
    !collapsedGroups.has(statusMode === 'archived' ? 'section:archived' : 'section:threads')
  ) {
    out.push(...unpinnedThreads);
  }
  return out;
}
