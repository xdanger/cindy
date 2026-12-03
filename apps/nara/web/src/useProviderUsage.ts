import { useEffect, useSyncExternalStore } from 'react';
import { api } from './api';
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
    readDevice: (deviceId) => api.readProviderUsage(deviceId),
    readOverview: (deviceId) => api.readUsageOverview(deviceId),
    now: () => Date.now(),
  });
  let accountKey: string | null | undefined;
  const offEvents = api.subscribeEvents((event) => {
    if (event.type === 'remote-push') {
      const push = event.data as { deviceId?: unknown; channel?: unknown };
      if (typeof push.deviceId === 'string' && typeof push.channel === 'string' && isUsagePushChannel(push.channel)) {
        created.notifyChanged(push.deviceId);
      }
    } else if (event.type === 'auth') {
      const next = event.data.authenticated ? (event.data.user?.id ?? null) : null;
      if (accountKey !== undefined && accountKey !== next) created.reset();
      accountKey = next;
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

/** Provider quotas and the 30-day summary across the account's runners, refreshed silently. */
export function useProviderUsage(runners: readonly UsageRunner[]): ProviderUsageSnapshot {
  const active = ensureStore();
  useEffect(() => {
    active.setRunners(runners);
  }, [active, runners]);
  return useSyncExternalStore(active.subscribe, active.getSnapshot);
}
