import type { BrowserRuntimeContext } from './context';
import { createRuntimeError } from './helpers';
import type { Topic } from '@cindy/device-link';
import { resolveAuthCacheScope } from '../localCache';
import type { RpcCallOptions } from '../tabSyncHub';
import { isUnscopedAuthRpcMethod, type NaraRpcMethod, type NaraRpcSchema } from '../rpcContract';
import { parseThreadKey } from '../../threadKey';
import type { SyncProvenance } from '../../types';

export function clearConfirmedSubscriptionsForDevice(runtime: BrowserRuntimeContext, deviceId: string): void {
  const prefix = `${deviceId}::`;
  for (const key of [...runtime.confirmedThreadSubscriptions]) {
    if (key.startsWith(prefix)) {
      runtime.confirmedThreadSubscriptions.delete(key);
    }
  }
}

export function releaseAllLeaderConfigRetainers(runtime: BrowserRuntimeContext): void {
  for (const release of runtime.leaderConfigRetainers.values()) {
    try {
      release();
    } catch {
    }
  }
  runtime.leaderConfigRetainers.clear();
}

export function subscribeThreadRemoteDeduped(runtime: BrowserRuntimeContext, threadId: string, opts?: { force?: boolean }): Promise<void> {
  if (!opts?.force && runtime.confirmedThreadSubscriptions.has(threadId)) {
    return Promise.resolve();
  }
  const startGen = runtime.scopeGeneration;
  const startTerm = runtime.leadershipTerm;
  const inflightKey = `${startTerm}:${startGen}:${threadId}`;
  const existing = runtime.inFlightThreadSubscribes.get(inflightKey);
  if (existing) return existing;
  const parsed = parseThreadKey(threadId);
  if (!parsed) return Promise.reject(new Error('Invalid thread id'));
  let work: Promise<void> | null = null;
  work = runtime.controller
    .subscribe(parsed.executorId, ['sessions', `session:${parsed.sessionId}` as Topic], {
      force: true,
    })
    .then(() => {
      if (
        runtime.leadershipTerm === startTerm &&
        runtime.scopeGeneration === startGen &&
        runtime.tabLeader.getState() === 'leader' &&
        runtime.tabHub.isThreadSubscribed(threadId)
      ) {
        runtime.confirmedThreadSubscriptions.add(threadId);
      }
    })
    .finally(() => {
      if (runtime.inFlightThreadSubscribes.get(inflightKey) === work) {
        runtime.inFlightThreadSubscribes.delete(inflightKey);
      }
    });
  runtime.inFlightThreadSubscribes.set(inflightKey, work);
  return work;
}

export function resubscribeAllHubPeers(runtime: BrowserRuntimeContext): void {
  if (!runtime.auth.getState().authenticated) return;
  runtime.confirmedThreadSubscriptions.clear();
  for (const threadId of runtime.tabHub.getAllSubscribedThreads()) {
    void runtime.subscribeThreadRemoteDeduped(threadId, { force: true }).catch(() => undefined);
  }
  for (const deviceId of runtime.tabHub.getAllRetainedConfigDevices()) {
    if (!deviceId || runtime.leaderConfigRetainers.has(deviceId)) continue;
    void runtime.controller.subscribe?.(deviceId, ['sessions'])?.catch(() => undefined);
    runtime.leaderConfigRetainers.set(deviceId, runtime.deviceConfigs.retainDevice(deviceId));
  }
}

export async function handlePromotedToLeader(runtime: BrowserRuntimeContext): Promise<void> {
  if (runtime.promotionPromise) return runtime.promotionPromise;
  let work: Promise<void> | null = null;
  work = (async () => {
    try {
      runtime.discardUnopenedTranscripts();
      runtime.auth.syncRegionFromStorage(
        runtime.mirroredAppState?.auth.region,
        runtime.mirroredAppState?.auth.skipSessionRestore ? { skipSessionRestore: true } : undefined,
      );
      let startedBgRestore = false;
      if (!runtime.auth.getState().authenticated) {
        runtime.invalidatedAllDuringRestore = false;
        runtime.invalidatedDuringRestore.clear();
        const snap = runtime.localCache.snapshotInvalidationState();
        const hydrated = runtime.auth.hydratePersistedSession();
        if (hydrated?.authenticated) {
          const scope = resolveAuthCacheScope(hydrated);
          if (scope && (scope !== runtime.activeScope || scope !== runtime.activeMediaScope)) {
            await runtime.activateScope(scope);
          }
          if (runtime.tabLeader.getState() !== 'leader') return;
          runtime.startBackgroundAuthRestore(scope, snap);
          startedBgRestore = true;
        } else {
          runtime.isRestoringSession = true;
          runtime.restoreInvalidationSnapshot = snap;
          try {
            await runtime.runTrackedLeaderOp(() => runtime.auth.restoreSession());
          } finally {
            runtime.isRestoringSession = false;
            runtime.restoreInvalidationSnapshot = null;
          }
        }
      }
      if (runtime.tabLeader.getState() !== 'leader') return;
      runtime.mirroredAppState = null;
      runtime.mirroredAppStateLeaderTabId = null;
      runtime.latestRemoteIssue = null;
      runtime.latestRemoteController = null;
      if (runtime.auth.getState().authenticated) {
        const scope = runtime.getCurrentScope();
        if (scope && (scope !== runtime.activeScope || scope !== runtime.activeMediaScope)) {
          await runtime.activateScope(scope);
        }
        if (!runtime.auth.isSessionCachedOnly()) {
          void runtime.controller.start();
          runtime.resubscribeAllHubPeers();
          runtime.emit({ type: 'threads-changed', data: { reason: 'leader-failover' } });
        } else if (!startedBgRestore && !runtime.backgroundAuthRestorePromise) {
          runtime.startBackgroundAuthRestore(scope, runtime.localCache.snapshotInvalidationState());
        }
      }
      runtime.tabHub.announceLeaderReady();
      runtime.syncDraftCloudSocket();
    } finally {
      if (runtime.promotionPromise === work) {
        runtime.promotionPromise = null;
      }
    }
  })();
  runtime.promotionPromise = work;
  return work;
}

export function isFollowerProxy(runtime: BrowserRuntimeContext): boolean {
  return runtime.tabLeader.getState() === 'standby' && runtime.tabHub.hasChannel();
}

export async function runTrackedLeaderOp<T>(runtime: BrowserRuntimeContext, fn: () => Promise<T>): Promise<T> {
  runtime.activeLeaderOps += 1;
  try {
    return await fn();
  } finally {
    runtime.activeLeaderOps = Math.max(0, runtime.activeLeaderOps - 1);
    if (runtime.activeLeaderOps === 0 && runtime.leaderOpDrainWaiters.length > 0) {
      const waiters = runtime.leaderOpDrainWaiters.splice(0);
      for (const resolve of waiters) resolve();
    }
  }
}

function waitForLocalLeaderOpsIdle(runtime: BrowserRuntimeContext, timeoutMs: number): Promise<boolean> {
  if (runtime.activeLeaderOps === 0) return Promise.resolve(true);
  return new Promise<boolean>((resolve) => {
    let settled = false;
    const finish = (drained: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const idx = runtime.leaderOpDrainWaiters.indexOf(onDrained);
      if (idx >= 0) runtime.leaderOpDrainWaiters.splice(idx, 1);
      resolve(drained);
    };
    const onDrained = () => finish(true);
    const timer = setTimeout(() => finish(runtime.activeLeaderOps === 0), timeoutMs);
    runtime.leaderOpDrainWaiters.push(onDrained);
  });
}

export async function waitForActiveLeaderWorkToDrain(runtime: BrowserRuntimeContext, timeoutMs = 15_000): Promise<boolean> {
  if (runtime.auth.hasActivePendingLogin() || runtime.auth.getRefreshRetryAfterMs() > 0) return false;
  const deadline = Date.now() + timeoutMs;
  while (
    runtime.activeLeaderOps > 0 ||
    runtime.tabHub.hasActiveRpcs() ||
    runtime.auth.hasRefreshInFlight()
  ) {
    if (runtime.auth.hasActivePendingLogin() || runtime.auth.getRefreshRetryAfterMs() > 0) return false;
    const remaining = deadline - Date.now();
    if (remaining <= 0) return false;
    if (runtime.activeLeaderOps > 0) {
      await waitForLocalLeaderOpsIdle(runtime, remaining);
    } else if (runtime.auth.hasRefreshInFlight()) {
      await runtime.auth.waitForRefreshInFlight(remaining);
    } else {
      await runtime.tabHub.waitForActiveRpcsToDrain(remaining);
    }
  }
  return !runtime.auth.hasActivePendingLogin() && runtime.auth.getRefreshRetryAfterMs() <= 0;
}

export function requireThreadKey(runtime: BrowserRuntimeContext, threadId: string): { executorId: string; sessionId: string } {
  const parsed = parseThreadKey(threadId);
  if (!parsed) throw new Error('Invalid thread id');
  return parsed;
}

export function invokeOnThread<K extends NaraRpcMethod>(
  runtime: BrowserRuntimeContext,
  method: K,
  args: NaraRpcSchema[K]['args'],
  threadId: string,
  channel: string,
  buildPayload: (sessionId: string) => unknown[],
  opts?: {
        timeoutMs?: number;
        invokeTimeoutMs?: number;
        retryOnFailover?: boolean;
      },
): Promise<NaraRpcSchema[K]['result']> {
  const parsed = runtime.requireThreadKey(threadId);
  return runtime.runOrProxy(
    method,
    args,
    () =>
      runtime.controller.invoke<NaraRpcSchema[K]['result']>(
        parsed.executorId,
        channel,
        buildPayload(parsed.sessionId),
        opts?.invokeTimeoutMs !== undefined ? { timeoutMs: opts.invokeTimeoutMs } : undefined,
      ),
    opts,
  );
}

export async function runOrProxy<K extends NaraRpcMethod>(
  runtime: BrowserRuntimeContext,
  method: K,
  args: NaraRpcSchema[K]['args'],
  localFn: () => Promise<NaraRpcSchema[K]['result']>,
  opts?: Omit<RpcCallOptions, 'onLeaderResolved'> & {
        retryOnFailover?: boolean;
        shouldRetry?: () => boolean;
        onAttempt?: (provenance: SyncProvenance) => void;
        onLeaderId?: (leaderTabId: string | null) => void;
      },
): Promise<NaraRpcSchema[K]['result']> {
  type T = NaraRpcSchema[K]['result'];
  const scopedRpc = !isUnscopedAuthRpcMethod(method);
  const originScopeGen = runtime.scopeGeneration;
  const originScope = runtime.activeScope ?? runtime.getCurrentScope();
  let retryAfterUncertainAttempt = false;
  const isOriginScopeIntact = (): boolean =>
    !scopedRpc ||
    (runtime.scopeGeneration === originScopeGen &&
      (runtime.activeScope ?? runtime.getCurrentScope()) === originScope);
  const assertOriginScopeIntact = (): void => {
    if (!isOriginScopeIntact()) {
      throw createRuntimeError('Account scope changed before RPC dispatch', {
        code: 'ACCOUNT_SCOPE_CHANGED',
        uncertainDelivery: retryAfterUncertainAttempt,
      });
    }
  };
  const runLocal = async (): Promise<T> => {
    assertOriginScopeIntact();
    if (runtime.promotionPromise) await runtime.promotionPromise;
    assertOriginScopeIntact();
    if (opts?.shouldRetry && !opts.shouldRetry()) {
      throw createRuntimeError('Tab leader changed while request was in flight', {
        code: 'LEADER_CHANGED',
        uncertainDelivery: false,
      });
    }
    if (opts?.retryOnFailover && runtime.isFollowerProxy()) {
      throw createRuntimeError('Tab leader changed while request was in flight', {
        code: 'LEADER_CHANGED',
        uncertainDelivery: false,
      });
    }
    opts?.onAttempt?.({ tabRole: 'leader' });
    return runtime.runTrackedLeaderOp(localFn);
  };
  const runProxy = (): Promise<T> => {
    assertOriginScopeIntact();
    const callPromise =
      !opts?.onAttempt && !opts?.onLeaderId
        ? runtime.tabHub.callRpc(method, args, opts)
        : (() => {
            opts.onAttempt?.({
              tabRole: 'standby',
              leaderBuildVersion: runtime.tabLeader.getLeaderBuildVersion() ?? 'unknown',
            });
            return runtime.tabHub.callRpc(method, args, {
              ...opts,
              onLeaderResolved: ({ leaderTabId, leaderBuildVersion }) => {
                opts.onLeaderId?.(leaderTabId);
                opts.onAttempt?.({
                  tabRole: 'standby',
                  leaderBuildVersion: leaderBuildVersion ?? 'unknown',
                });
              },
            });
          })();
    return callPromise.catch((proxyErr) => {
      const proxyCode =
        proxyErr && typeof proxyErr === 'object'
          ? (proxyErr as { code?: unknown }).code
          : undefined;
      if (proxyCode === 'ACCOUNT_SCOPE_CHANGED') {
        if (retryAfterUncertainAttempt) {
          (proxyErr as { uncertainDelivery?: boolean }).uncertainDelivery = true;
        }
        if (isOriginScopeIntact()) {
          runtime.triggerScopeMismatchSync();
        }
      }
      throw proxyErr;
    });
  };
  const runLocalOrFailover = async (): Promise<T> => {
    try {
      return await runLocal();
    } catch (localErr) {
      const localCode =
        localErr && typeof localErr === 'object'
          ? (localErr as { code?: unknown }).code
          : undefined;
      const preDispatch =
        localErr && typeof localErr === 'object'
          ? (localErr as { uncertainDelivery?: unknown }).uncertainDelivery === false
          : false;
      if (
        opts?.retryOnFailover &&
        localCode === 'LEADER_CHANGED' &&
        preDispatch &&
        runtime.isFollowerProxy() &&
        (!opts?.shouldRetry || opts.shouldRetry())
      ) {
        assertOriginScopeIntact();
        const nextRole = await runtime.tabHub
          .waitForLeader(undefined, { excludeLeaderTabId: runtime.tabLeader.tabId })
          .catch(() => null);
        assertOriginScopeIntact();
        if (opts?.shouldRetry && !opts.shouldRetry()) {
          throw localErr;
        }
        if (nextRole === 'leader') {
          return runLocal();
        }
        if (nextRole === 'follower') {
          return runProxy();
        }
      }
      throw localErr;
    }
  };
  if (runtime.tabLeader.isLegacyLeader()) {
    const nextState = await runtime.tabLeader.claimFromLegacy().catch(() => runtime.tabLeader.getState());
    assertOriginScopeIntact();
    if (nextState === 'leader') {
      return runLocalOrFailover();
    }
  }
  if (!runtime.isFollowerProxy()) {
    return runLocalOrFailover();
  }
  try {
    return await runProxy();
  } catch (err) {
    const code = err && typeof err === 'object' ? (err as { code?: unknown }).code : undefined;
    if (code === 'PROMOTED_TO_LEADER') {
      assertOriginScopeIntact();
      if (opts?.shouldRetry && !opts.shouldRetry()) {
        throw err;
      }
      return runLocalOrFailover();
    }
    if (
      code === 'LEADER_CHANGED_BEFORE_DISPATCH' ||
      (code === 'LEADER_CHANGED' && opts?.retryOnFailover)
    ) {
      if (
        err &&
        typeof err === 'object' &&
        (err as { uncertainDelivery?: unknown }).uncertainDelivery === true
      ) {
        retryAfterUncertainAttempt = true;
      }
      assertOriginScopeIntact();
      if (opts?.shouldRetry && !opts.shouldRetry()) {
        throw err;
      }
      const attemptedLeaderTabId =
        err &&
        typeof err === 'object' &&
        typeof (err as { attemptedLeaderTabId?: unknown }).attemptedLeaderTabId === 'string'
          ? (err as { attemptedLeaderTabId: string }).attemptedLeaderTabId
          : null;
      const attemptedLeaderTerm =
        err &&
        typeof err === 'object' &&
        typeof (err as { attemptedLeaderTerm?: unknown }).attemptedLeaderTerm === 'number'
          ? (err as { attemptedLeaderTerm: number }).attemptedLeaderTerm
          : undefined;
      const attemptedElectionSeq =
        err &&
        typeof err === 'object' &&
        typeof (err as { attemptedElectionSeq?: unknown }).attemptedElectionSeq === 'number'
          ? (err as { attemptedElectionSeq: number }).attemptedElectionSeq
          : undefined;
      const role = await runtime.tabHub
        .waitForLeader(
          undefined,
          attemptedLeaderTabId
            ? {
                excludeLeaderTabId: attemptedLeaderTabId,
                ...(attemptedLeaderTerm !== undefined
                  ? { excludeLeaderTerm: attemptedLeaderTerm }
                  : {}),
                ...(attemptedElectionSeq !== undefined
                  ? { excludeElectionSeq: attemptedElectionSeq }
                  : {}),
              }
            : undefined,
        )
        .catch(() => null);
      assertOriginScopeIntact();
      if (opts?.shouldRetry && !opts.shouldRetry()) {
        throw err;
      }
      if (role === 'leader') {
        return runLocalOrFailover();
      }
      if (role === 'follower') {
        return runProxy();
      }
    }
    throw err;
  }
}
