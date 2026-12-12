import { registerAccountStoreInvalidator } from '../scopedStorage';

export interface CleanupRunnerSnapshot {
  deviceId: string;
  online: boolean;
  remoteControlEnabled: boolean;
}

let liveAuthScopeKey: string | null = null;
const liveOnlineRunnerIds = new Set<string>();

registerAccountStoreInvalidator('memory:nara.pluginCleanupScope', (scope, onlyIfStale) => {
  if (onlyIfStale) return;
  if (
    scope === null ||
    (liveAuthScopeKey !== null && liveAuthScopeKey.startsWith(`${scope}:`))
  ) {
    liveAuthScopeKey = null;
    liveOnlineRunnerIds.clear();
  }
});

export function formatPluginAuthScopeKey(
  auth?: {
    authenticated?: boolean;
    region?: string;
    user?: { id?: string } | null;
    deviceId?: string | null;
  } | null,
): string {
  return auth?.authenticated
    ? `${auth.region ?? ''}:${auth.user?.id ?? ''}:${auth.deviceId ?? ''}`
    : 'signed-out';
}

export function syncPluginCleanupContext(
  authScopeKey: string,
  runners?: readonly CleanupRunnerSnapshot[] | null,
): void {
  liveAuthScopeKey = authScopeKey === 'signed-out' ? null : authScopeKey;
  liveOnlineRunnerIds.clear();
  if (liveAuthScopeKey !== null && Array.isArray(runners)) {
    for (const runner of runners) {
      if (runner.online && runner.remoteControlEnabled) {
        liveOnlineRunnerIds.add(runner.deviceId);
      }
    }
  }
}

export function syncPluginCleanupRunner(
  authScopeKey: string,
  runnerId: string,
  online: boolean,
): void {
  if (authScopeKey === 'signed-out') {
    liveAuthScopeKey = null;
    liveOnlineRunnerIds.clear();
    return;
  }
  if (liveAuthScopeKey !== authScopeKey) {
    liveAuthScopeKey = authScopeKey;
    liveOnlineRunnerIds.clear();
  }
  if (online) {
    liveOnlineRunnerIds.add(runnerId);
  } else {
    liveOnlineRunnerIds.delete(runnerId);
  }
}

export function canRunPluginCleanup(expectedAuthScopeKey: string, runnerId: string): boolean {
  return (
    expectedAuthScopeKey !== 'signed-out' &&
    liveAuthScopeKey === expectedAuthScopeKey &&
    liveOnlineRunnerIds.has(runnerId)
  );
}
