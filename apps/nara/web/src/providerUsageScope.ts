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

const storeRunnerDemands = new WeakMap<
  ProviderUsageStore,
  Map<symbol, readonly UsageRunner[]>
>();

function syncStoreRunnerUnion(store: ProviderUsageStore): void {
  const demands = storeRunnerDemands.get(store);
  if (!demands || demands.size === 0) return;
  const byId = new Map<string, UsageRunner>();
  for (const list of demands.values()) {
    for (const runner of list) {
      const existing = byId.get(runner.deviceId);
      if (!existing || (!existing.online && runner.online)) {
        byId.set(runner.deviceId, runner);
      }
    }
  }
  store.setRunners([...byId.values()]);
}

function setSubscriberRunners(
  store: ProviderUsageStore,
  token: symbol,
  runners: readonly UsageRunner[],
): void {
  let demands = storeRunnerDemands.get(store);
  if (!demands) {
    demands = new Map();
    storeRunnerDemands.set(store, demands);
  }
  demands.set(token, runners);
  syncStoreRunnerUnion(store);
}

function clearSubscriberRunners(store: ProviderUsageStore, token: symbol): void {
  const demands = storeRunnerDemands.get(store);
  if (!demands) return;
  demands.delete(token);
  if (demands.size === 0) {
    storeRunnerDemands.delete(store);
    return;
  }
  syncStoreRunnerUnion(store);
}

export function useProviderUsageOf(
  connect: ProviderUsageConnector | null,
  runners: readonly UsageRunner[],
  accountScope: string,
  opts?: { overview?: boolean },
): ProviderUsageSnapshot {
  const wantsOverview = opts?.overview !== false;
  const storeEntryRef = useRef<{
    connect: ProviderUsageConnector;
    store: ProviderUsageStore;
    token: symbol;
  } | null>(null);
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
      const token = Symbol('provider-usage-subscriber');
      storeEntryRef.current = { connect, store, token };
      store.setAccountScope(desiredRef.current.accountScope);
      setSubscriberRunners(store, token, desiredRef.current.runners);
      const unsubscribe = store.subscribe(listener, { overview: wantsOverview });
      return () => {
        unsubscribe();
        clearSubscriberRunners(store, token);
        if (storeEntryRef.current?.token === token) {
          storeEntryRef.current = null;
        }
        projectionRef.current = null;
      };
    },
    [connect, wantsOverview],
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
    setSubscriberRunners(entry.store, entry.token, runners);
    projectionRef.current = null;
  }, [connect, accountScope, runners]);

  return snapshot;
}

const noopListener = () => undefined;

export function useProviderUsageWarm(
  connect: ProviderUsageConnector | null,
  runners: readonly UsageRunner[],
  accountScope: string,
): void {
  const entryRef = useRef<{
    connect: ProviderUsageConnector;
    store: ProviderUsageStore;
    token: symbol;
  } | null>(null);
  const desiredRef = useRef({ runners, accountScope });
  desiredRef.current = { runners, accountScope };

  useEffect(() => {
    if (!connect) {
      entryRef.current = null;
      return;
    }
    const store = connect();
    const token = Symbol('provider-usage-warm');
    entryRef.current = { connect, store, token };
    store.setAccountScope(desiredRef.current.accountScope);
    setSubscriberRunners(store, token, desiredRef.current.runners);
    const unsubscribe = store.subscribe(noopListener, { overview: true });
    return () => {
      unsubscribe();
      clearSubscriberRunners(store, token);
      if (entryRef.current?.token === token) {
        entryRef.current = null;
      }
    };
  }, [connect]);

  useEffect(() => {
    const entry = entryRef.current;
    if (!entry || entry.connect !== connect) return;
    entry.store.setAccountScope(accountScope);
    setSubscriberRunners(entry.store, entry.token, runners);
  }, [connect, accountScope, runners]);
}
