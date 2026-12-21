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
}

const NO_TARGETS: readonly never[] = [];
const listeners = new Set<() => void>();

const slots: { [K in NumberTargetKind]: Slot<NumberTargetMap[K]> } = {
  buddy: { items: NO_TARGETS, activate: null },
  task: { items: NO_TARGETS, activate: null },
};

function setSlot<K extends NumberTargetKind>(kind: K, next: Slot<NumberTargetMap[K]>): void {
  (slots[kind] as Slot<NumberTargetMap[K]>) = next;
  for (const listener of listeners) listener();
}

export function publishNumberTargets<K extends NumberTargetKind>(
  kind: K,
  items: readonly NumberTargetMap[K][],
  activate: (item: NumberTargetMap[K]) => void,
): () => void {
  setSlot(kind, { items, activate });
  return () => {
    if (slots[kind].activate === activate) setSlot(kind, { items: NO_TARGETS, activate: null });
  };
}

export type NumberTargetPress = 'activated' | 'empty' | 'hidden';

export function pressNumberTarget(kind: NumberTargetKind, index: number): NumberTargetPress {
  const slot = slots[kind] as Slot<NumberTargetMap[NumberTargetKind]>;
  if (!slot.activate) return 'hidden';
  const item = slot.items[index];
  if (!item) return 'empty';
  slot.activate(item);
  return 'activated';
}

export function listNumberTargets<K extends NumberTargetKind>(
  kind: K,
): readonly NumberTargetMap[K][] {
  return slots[kind].items as readonly NumberTargetMap[K][];
}

export function subscribeNumberTargets(listener: () => void): () => void {
  listeners.add(listener);
  return () => void listeners.delete(listener);
}

export function resetNumberTargets(): void {
  setSlot('buddy', { items: NO_TARGETS, activate: null });
  setSlot('task', { items: NO_TARGETS, activate: null });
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
