import { api } from './api';
import { readRemotePush } from './net/remoteEvents';
import { providerUsageCache } from './providerUsageCache';
import type { AuthState, RunnerDevice } from './types';
import {
  ProviderUsageStore,
  isUsagePushChannel,
  type ProviderUsageSnapshot,
  type UsageRunner,
} from './providerUsageStore';
import { useProviderUsageOf, type ProviderUsageConnector } from './providerUsageScope';

function usageConnector(): ProviderUsageConnector {
  let store: ProviderUsageStore | null = null;
  let release: (() => void) | null = null;
  const connect: ProviderUsageConnector = () => {
    if (store) return store;
    const created = new ProviderUsageStore({
      readDevice: (deviceId, signal) => api.readProviderUsage(deviceId, signal),
      readOverview: (deviceId, signal) => api.readUsageOverview(deviceId, signal),
      cache: providerUsageCache,
      now: () => Date.now(),
    });
    const offEvents = api.subscribeEvents((event) => {
      if (event.type === 'remote-push') {
        const push = readRemotePush(event.data);
        if (push && isUsagePushChannel(push.channel)) {
          created.notifyChanged(push.deviceId);
        }
      } else if (event.type === 'auth') {
        created.setAccountScope(usageAccountScope(event.data));
      } else if (event.type === 'runner-removed') {
        created.forgetDevice(event.data.deviceId);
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
  };
  connect.peek = () => store;
  return connect;
}

export const connectProviderUsage = usageConnector();

export function usageRunnersOf(runners: readonly RunnerDevice[]): UsageRunner[] {
  return runners
    .filter((runner) => !runner.isSelf && runner.remoteControlEnabled)
    .map((runner) => ({ deviceId: runner.deviceId, name: runner.name, online: runner.online }));
}

export function usageAccountScope(auth: AuthState | null): string {
  return auth?.authenticated ? `${auth.region}:${auth.user?.id ?? ''}:${auth.user?.orgId ?? ''}` : '';
}

export function useProviderUsage(
  runners: readonly UsageRunner[],
  accountScope: string,
): ProviderUsageSnapshot {
  return useProviderUsageOf(connectProviderUsage, runners, accountScope);
}
