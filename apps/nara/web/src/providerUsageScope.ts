import { createContext, useEffect, useSyncExternalStore } from 'react';
import {
  EMPTY_USAGE_SNAPSHOT,
  type ProviderUsageSnapshot,
  type ProviderUsageStore,
  type UsageRunner,
} from './providerUsageStore';

export interface ProviderUsageScope {
  runners: readonly UsageRunner[];
  accountScope: string;
  connect: () => ProviderUsageStore;
}

export const ProviderUsageScopeContext = createContext<ProviderUsageScope | null>(null);

const noSubscription = () => () => {};
const emptySnapshot = () => EMPTY_USAGE_SNAPSHOT;

export function useProviderUsageOf(
  connect: (() => ProviderUsageStore) | null,
  runners: readonly UsageRunner[],
  accountScope: string,
): ProviderUsageSnapshot {
  const active = connect ? connect() : null;
  useEffect(() => {
    if (!active) return;
    active.setAccountScope(accountScope);
    active.setRunners(runners);
  }, [active, accountScope, runners]);
  return useSyncExternalStore(active?.subscribe ?? noSubscription, active?.getSnapshot ?? emptySnapshot);
}
