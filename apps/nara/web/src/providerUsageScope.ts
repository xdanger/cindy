import { createContext, useCallback, useEffect, useRef, useSyncExternalStore } from 'react';
import {
  EMPTY_USAGE_SNAPSHOT,
  sameUsageRunners,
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

interface CachedProjection {
  store: ProviderUsageStore;
  base: ProviderUsageSnapshot;
  accountScope: string;
  runners: UsageRunner[];
  snapshot: ProviderUsageSnapshot;
}

export function useProviderUsageOf(
  connect: ProviderUsageConnector | null,
  runners: readonly UsageRunner[],
  accountScope: string,
): ProviderUsageSnapshot {
  const storeEntryRef = useRef<{ connect: ProviderUsageConnector; store: ProviderUsageStore } | null>(null);
  const projectionRef = useRef<CachedProjection | null>(null);
  const desiredRef = useRef({ runners, accountScope });
  const hasOnlineRunner = runners.some((runner) => runner.online);

  useEffect(() => {
    desiredRef.current = { runners, accountScope };
  }, [runners, accountScope]);

  const subscribe = useCallback(
    (listener: () => void) => {
      if (!connect) {
        storeEntryRef.current = null;
        projectionRef.current = null;
        return () => {};
      }
      const store = connect();
      storeEntryRef.current = { connect, store };
      store.setAccountScope(desiredRef.current.accountScope);
      store.setRunners(desiredRef.current.runners);
      const unsubscribe = store.subscribe(listener);
      return () => {
        unsubscribe();
        if (storeEntryRef.current?.store === store) {
          storeEntryRef.current = null;
        }
        projectionRef.current = null;
      };
    },
    [connect],
  );

  const getSnapshot = useCallback((): ProviderUsageSnapshot => {
    if (!connect) {
      projectionRef.current = null;
      return EMPTY_USAGE_SNAPSHOT;
    }
    const entry = storeEntryRef.current;
    const store = entry && entry.connect === connect ? entry.store : (connect.peek?.() ?? null);
    if (!store || store.getAccountScope() !== accountScope) {
      projectionRef.current = null;
      return hasOnlineRunner ? LOADING_USAGE_SNAPSHOT : EMPTY_USAGE_SNAPSHOT;
    }
    const base = store.getSnapshot();
    if (store.matchesRunners(runners)) {
      projectionRef.current = null;
      return base;
    }
    const cached = projectionRef.current;
    if (
      cached &&
      cached.store === store &&
      cached.base === base &&
      cached.accountScope === accountScope &&
      sameUsageRunners(cached.runners, runners)
    ) {
      return cached.snapshot;
    }
    const clonedRunners = runners.map((runner) => ({
      deviceId: runner.deviceId,
      name: runner.name,
      online: runner.online,
    }));
    const projected = store.projectSnapshot(clonedRunners);
    projectionRef.current = { store, base, accountScope, runners: clonedRunners, snapshot: projected };
    return projected;
  }, [connect, accountScope, runners, hasOnlineRunner]);

  const snapshot = useSyncExternalStore(subscribe, getSnapshot);

  useEffect(() => {
    const entry = storeEntryRef.current;
    if (!entry || entry.connect !== connect) return;
    entry.store.setAccountScope(accountScope);
    entry.store.setRunners(runners);
    projectionRef.current = null;
  }, [connect, accountScope, runners]);

  return snapshot;
}
