import { registerAccountStoreInvalidator } from '../scopedStorage';

export interface CleanupRunnerSnapshot {
  deviceId: string;
  online: boolean;
  remoteControlEnabled: boolean;
}

let liveAuthScopeKey: string | null = null;
let liveCleanupEpoch = 0;
const liveOnlineRunnerIds = new Set<string>();

registerAccountStoreInvalidator('memory:nara.pluginCleanupScope', (scope) => {
  if (
    scope === null ||
    (liveAuthScopeKey !== null && liveAuthScopeKey.startsWith(`${scope}:`))
  ) {
    liveCleanupEpoch += 1;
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
  const nextScope = authScopeKey === 'signed-out' ? null : authScopeKey;
  if (nextScope !== liveAuthScopeKey) {
    liveCleanupEpoch += 1;
    liveAuthScopeKey = nextScope;
  }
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
  const nextScope = authScopeKey === 'signed-out' ? null : authScopeKey;
  if (nextScope === null) {
    if (liveAuthScopeKey !== null) {
      liveCleanupEpoch += 1;
      liveAuthScopeKey = null;
    }
    liveOnlineRunnerIds.clear();
    return;
  }
  if (liveAuthScopeKey !== nextScope) {
    liveCleanupEpoch += 1;
    liveAuthScopeKey = nextScope;
    liveOnlineRunnerIds.clear();
  }
  if (online) {
    liveOnlineRunnerIds.add(runnerId);
  } else {
    liveOnlineRunnerIds.delete(runnerId);
  }
}

export function capturePluginCleanupEpoch(): number {
  return liveCleanupEpoch;
}

export function canRunPluginCleanup(
  expectedAuthScopeKey: string,
  runnerId: string,
  expectedEpoch: number,
): boolean {
  return (
    expectedAuthScopeKey !== 'signed-out' &&
    liveCleanupEpoch === expectedEpoch &&
    liveAuthScopeKey === expectedAuthScopeKey &&
    liveOnlineRunnerIds.has(runnerId)
  );
}
