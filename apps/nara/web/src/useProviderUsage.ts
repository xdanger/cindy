import { useEffect, useSyncExternalStore } from 'react';
import { api } from './api';
import type { AuthState } from './types';
import {
  ProviderUsageStore,
  isUsagePushChannel,
  type ProviderUsageSnapshot,
  type UsageRunner,
} from './providerUsageStore';

let store: ProviderUsageStore | null = null;
let release: (() => void) | null = null;

/**
 * The page-lifetime store plus its listeners (tab visibility, runner change notifications,
 * account changes). They are attached with the first page and released together with the
 * retained readings, so a notification during the retention window still marks them stale.
 */
function ensureStore(): ProviderUsageStore {
  if (store) return store;
  const created = new ProviderUsageStore({
    readDevice: (deviceId, signal) => api.readProviderUsage(deviceId, signal),
    readOverview: (deviceId, signal) => api.readUsageOverview(deviceId, signal),
    now: () => Date.now(),
  });
  const offEvents = api.subscribeEvents((event) => {
    if (event.type === 'remote-push') {
      const push = event.data as { deviceId?: unknown; channel?: unknown };
      if (typeof push.deviceId === 'string' && typeof push.channel === 'string' && isUsagePushChannel(push.channel)) {
        created.notifyChanged(push.deviceId);
      }
    } else if (event.type === 'auth') {
      created.setAccountScope(usageAccountScope(event.data));
    }
  });
  const onVisibility = () => created.setVisible(document.visibilityState === 'visible');
  document.addEventListener('visibilitychange', onVisibility);
  onVisibility();
  release = () => {
    offEvents();
    document.removeEventListener('visibilitychange', onVisibility);
    if (store === created) {
      store = null;
      release = null;
    }
  };
  created.onRelease = () => release?.();
  store = created;
  return created;
}

/** One key per signed-in identity; empty when signed out. */
export function usageAccountScope(auth: AuthState | null): string {
  return auth?.authenticated ? `${auth.region}:${auth.user?.id ?? ''}:${auth.user?.orgId ?? ''}` : '';
}

/**
 * Provider quotas and the 30-day summary across the account's runners, refreshed silently.
 * `accountScope` names whose data is on screen, so readings taken for another identity are
 * dropped even when the change happened before this page first mounted.
 */
export function useProviderUsage(
  runners: readonly UsageRunner[],
  accountScope: string,
): ProviderUsageSnapshot {
  const active = ensureStore();
  useEffect(() => {
    active.setAccountScope(accountScope);
    active.setRunners(runners);
  }, [active, accountScope, runners]);
  return useSyncExternalStore(active.subscribe, active.getSnapshot);
}
