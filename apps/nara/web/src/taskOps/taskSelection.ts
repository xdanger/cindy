import { useSyncExternalStore } from 'react';

export interface TaskSelectionState {
  readonly ids: ReadonlySet<string>;
  readonly anchor: string | null;
}

let state: TaskSelectionState | null = null;
const listeners = new Set<() => void>();

function publish(next: TaskSelectionState | null): void {
  if (next === state) return;
  state = next;
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function rangeBetween(
  order: readonly string[],
  anchor: string | null,
  target: string,
): string[] {
  const from = anchor ? order.indexOf(anchor) : -1;
  const to = order.indexOf(target);
  if (to < 0) return [];
  if (from < 0) return [target];
  return order.slice(Math.min(from, to), Math.max(from, to) + 1);
}

export const taskSelection = {
  read: (): TaskSelectionState | null => state,
  start(id?: string | null): void {
    publish({ ids: new Set(id ? [id] : []), anchor: id ?? null });
  },
  toggle(id: string): void {
    const ids = new Set(state?.ids ?? []);
    if (!ids.delete(id)) ids.add(id);
    publish({ ids, anchor: id });
  },
  extendTo(id: string, order: readonly string[]): void {
    const anchor = state?.anchor ?? null;
    const ids = new Set(state?.ids ?? []);
    for (const entry of rangeBetween(order, anchor, id)) ids.add(entry);
    publish({ ids, anchor: anchor && order.includes(anchor) ? anchor : id });
  },
  replace(ids: Iterable<string>): void {
    publish({ ids: new Set(ids), anchor: null });
  },
  stop(): void {
    publish(null);
  },
};

export function useTaskSelection(): TaskSelectionState | null {
  return useSyncExternalStore(subscribe, taskSelection.read, () => null);
}
