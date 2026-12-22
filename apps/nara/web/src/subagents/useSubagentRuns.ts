import { useEffect, useSyncExternalStore } from 'react';
import { api } from '../api';
import { subagentRunMatchesAlias, type SubagentRun } from './subagentModel';
import { EMPTY_SUBAGENT_RUNS, SubagentRunsStore, type SubagentRunsSnapshot } from './subagentStore';

const MAX_KEPT_STORES = 12;
const stores = new Map<string, SubagentRunsStore>();

export function subagentRunsStore(threadId: string): SubagentRunsStore {
  const known = stores.get(threadId);
  if (known) {
    stores.delete(threadId);
    stores.set(threadId, known);
    return known;
  }
  const store = new SubagentRunsStore(api, threadId);
  stores.set(threadId, store);
  if (stores.size > MAX_KEPT_STORES) stores.delete(stores.keys().next().value!);
  return store;
}

const subscribeNothing = () => () => undefined;
const readEmpty = () => EMPTY_SUBAGENT_RUNS;

export function useSubagentRunFor(threadId: string, alias: string, enabled: boolean): SubagentRun | null {
  const store = subagentRunsStore(threadId);
  return useSyncExternalStore(enabled ? store.subscribe : subscribeNothing, () =>
    enabled
      ? (store.getSnapshot().runs.find((run) => subagentRunMatchesAlias(run, alias)) ?? null)
      : null,
  );
}

export function useSubagentRuns(
  threadId: string,
  { enabled, watching = false }: { enabled: boolean; watching?: boolean },
): SubagentRunsSnapshot {
  const store = subagentRunsStore(threadId);
  const snapshot = useSyncExternalStore(
    enabled ? store.subscribe : subscribeNothing,
    enabled ? store.getSnapshot : readEmpty,
  );
  useEffect(() => (enabled && watching ? store.watch() : undefined), [store, enabled, watching]);
  return snapshot;
}
