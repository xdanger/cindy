import { createContext, useCallback, useEffect, useRef, useSyncExternalStore } from 'react';
import {
  EMPTY_USAGE_SNAPSHOT,
  type ProviderUsageSnapshot,
  type ProviderUsageStore,
  type UsageRunner,
} from './providerUsageStore';

export type ProviderUsageConnector = (() => ProviderUsageStore) & {
  peek?: () => ProviderUsageStore | null;
};

export interface ProviderUsageScope {
  runners: readonly UsageRunner[];
  accountScope: string;
  connect: ProviderUsageConnector;
}

export const ProviderUsageScopeContext = createContext<ProviderUsageScope | null>(null);

const LOADING_USAGE_SNAPSHOT: ProviderUsageSnapshot = {
  ...EMPTY_USAGE_SNAPSHOT,
  loading: true,
  hasOnlineRunner: true,
};

export function useProviderUsageOf(
  connect: ProviderUsageConnector | null,
  runners: readonly UsageRunner[],
  accountScope: string,
): ProviderUsageSnapshot {
  const storeEntryRef = useRef<{ connect: ProviderUsageConnector; store: ProviderUsageStore } | null>(null);
  const desiredRef = useRef({ runners, accountScope });
  const hasOnlineRunner = runners.some((runner) => runner.online);

  useEffect(() => {
    desiredRef.current = { runners, accountScope };
  }, [runners, accountScope]);

  const subscribe = useCallback(
    (listener: () => void) => {
      if (!connect) {
        storeEntryRef.current = null;
        return () => {};
      }
      const store = connect();
      storeEntryRef.current = { connect, store };
      store.setAccountScope(desiredRef.current.accountScope);
      store.setRunners(desiredRef.current.runners);
      return store.subscribe(listener);
    },
    [connect],
  );

  const getSnapshot = useCallback((): ProviderUsageSnapshot => {
    if (!connect) return EMPTY_USAGE_SNAPSHOT;
    const entry = storeEntryRef.current;
    const connectedStore = entry && entry.connect === connect ? entry.store : null;
    const store = connectedStore ?? connect.peek?.() ?? null;
    if (
      !store ||
      store.getAccountScope() !== accountScope ||
      (!connectedStore && !store.matchesRunners(runners))
    ) {
      return hasOnlineRunner ? LOADING_USAGE_SNAPSHOT : EMPTY_USAGE_SNAPSHOT;
    }
    return store.getSnapshot();
  }, [connect, accountScope, runners, hasOnlineRunner]);

  const snapshot = useSyncExternalStore(subscribe, getSnapshot);

  useEffect(() => {
    const entry = storeEntryRef.current;
    if (!entry || entry.connect !== connect) return;
    entry.store.setAccountScope(accountScope);
    entry.store.setRunners(runners);
  }, [connect, accountScope, runners]);

  return snapshot;
}
