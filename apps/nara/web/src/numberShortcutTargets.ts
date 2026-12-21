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

const slots: { [K in NumberTargetKind]: Slot<NumberTargetMap[K]> } = {
  buddy: { items: [], activate: null },
  task: { items: [], activate: null },
};

export function publishNumberTargets<K extends NumberTargetKind>(
  kind: K,
  items: readonly NumberTargetMap[K][],
  activate: (item: NumberTargetMap[K]) => void,
): () => void {
  const slot = slots[kind] as Slot<NumberTargetMap[K]>;
  slot.items = items;
  slot.activate = activate;
  return () => {
    if (slot.activate === activate) slot.activate = null;
  };
}

export type NumberTargetResolution<T> =
  | { state: 'live'; run: () => void }
  | { state: 'remembered'; item: T }
  | { state: 'empty' }
  | { state: 'unknown' };

export function resolveNumberTarget<K extends NumberTargetKind>(
  kind: K,
  index: number,
  stillShown: (item: NumberTargetMap[K]) => boolean = () => true,
): NumberTargetResolution<NumberTargetMap[K]> {
  const slot = slots[kind] as Slot<NumberTargetMap[K]>;
  const item = slot.items[index];
  const activate = slot.activate;
  if (activate) return item ? { state: 'live', run: () => activate(item) } : { state: 'empty' };
  if (slot.items.length === 0 || !slot.items.every(stillShown)) return { state: 'unknown' };
  return item ? { state: 'remembered', item } : { state: 'empty' };
}

export function listNumberTargets<K extends NumberTargetKind>(
  kind: K,
): readonly NumberTargetMap[K][] {
  return slots[kind].items as readonly NumberTargetMap[K][];
}

export function resetNumberTargets(): void {
  slots.buddy = { items: [], activate: null };
  slots.task = { items: [], activate: null };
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

export function splitNumberTargetKey(key: string): [kind: string, id: string] {
  const separator = key.indexOf(':');
  return [key.slice(0, separator), key.slice(separator + 1)];
}
