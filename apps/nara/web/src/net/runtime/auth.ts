import type { BrowserRuntimeContext } from './context';
import { DISCOVER_SSO_RPC_TIMEOUT_MS } from './constants';
import { createRuntimeError } from './helpers';
import { translateRuntime } from '../../i18n/runtimeBridge';
import type { AuthRegion, ProviderConfig, SocialProvider } from '@cindy/auth-client';
import {
  beginModelNameCacheSignOut,
  clearScopedModelNameCache,
  endModelNameCacheSignOut,
} from '../../modelNameCache';
import {
  beginThreadProjectFilterSignOut,
  clearScopedThreadProjectFilters,
  endThreadProjectFilterSignOut,
} from '../../threadFilters';
import { resolveAuthCacheScope, type CacheInvalidationSnapshot } from '../localCache';
import type { CloudAuthContext } from '../runtimeContract';
import { threadDraftSync } from '../../draftSync';
import { newThreadDraftStore } from '../../newThreadDraftStore';
import { clearRichAnswerViewState } from '../../richAnswerStore';
import { clearThreadPrStatusCache } from '../../threadPrStatusCache';
import { draftCloudSocket, makeDraftScopeFromAuth } from '../../draftCloudSocket';
import { resetSlashCommandCache } from '../../slashCommands';
import type { AppStateResponse, PendingSsoLogin, SsoDiscovery } from '../../types';

export function clearBackgroundAuthRetry(runtime: BrowserRuntimeContext, resetAttempt = false): void {
  if (runtime.backgroundAuthRetryTimer !== null) {
    clearTimeout(runtime.backgroundAuthRetryTimer);
    runtime.backgroundAuthRetryTimer = null;
  }
  if (resetAttempt) {
    runtime.backgroundAuthRetryAttempt = 0;
  }
}

export function scheduleBackgroundAuthRetry(runtime: BrowserRuntimeContext): void {
  if (
    runtime.disposed ||
    runtime.tabLeader.getState() !== 'leader' ||
    !runtime.auth.getState().authenticated ||
    !runtime.auth.isSessionCachedOnly()
  ) {
    runtime.clearBackgroundAuthRetry(true);
    return;
  }
  runtime.clearBackgroundAuthRetry(false);
  const backoffMs = Math.min(60_000, 5_000 * 2 ** Math.min(runtime.backgroundAuthRetryAttempt, 4));
  const retryAfterMs = runtime.auth.getRefreshRetryAfterMs();
  const delayMs = Math.max(backoffMs, retryAfterMs);
  runtime.backgroundAuthRetryAttempt += 1;
  runtime.backgroundAuthRetryTimer = setTimeout(() => {
    runtime.backgroundAuthRetryTimer = null;
    if (
      runtime.disposed ||
      runtime.tabLeader.getState() !== 'leader' ||
      !runtime.auth.getState().authenticated ||
      !runtime.auth.isSessionCachedOnly() ||
      runtime.backgroundAuthRestorePromise
    ) {
      return;
    }
    runtime.startBackgroundAuthRestore(
      runtime.activeScope ?? runtime.getCurrentScope(),
      runtime.localCache.snapshotInvalidationState(),
    );
  }, delayMs);
}

export function startBackgroundAuthRestore(
  runtime: BrowserRuntimeContext,
  expectedScope: string | null,
  snapshot: CacheInvalidationSnapshot | null,
): void {
  if (runtime.disposed || runtime.backgroundAuthRestorePromise || runtime.isFollowerProxy()) {
    return;
  }
  runtime.clearBackgroundAuthRetry(false);
  runtime.isRestoringSession = true;
  runtime.restoreInvalidationSnapshot = snapshot ?? runtime.localCache.snapshotInvalidationState();
  const startRegion = runtime.auth.getRegion();
  let work: Promise<void> | null = null;
  work = (async () => {
    try {
      await runtime.runTrackedLeaderOp(() => runtime.auth.restoreSession());
      if (runtime.disposed) return;
      if (runtime.auth.getRegion() !== startRegion) {
        if (!runtime.auth.getState().authenticated) {
          runtime.inFlightListThreads.clear();
          if (!runtime.auth.hasPersistedSession()) {
            runtime.scopeGeneration += 1;
            runtime.activeScope = null;
            runtime.hydrationPromise = null;
            runtime.aggregator.clear();
            runtime.clearMemoryCaches();
          } else {
            runtime.aggregator.cancelInFlightSyncs();
          }
          void runtime.controller.stop();
        }
        return;
      }
      if (runtime.auth.getState().authenticated) {
        const restoredScope = runtime.getCurrentScope();
        if (runtime.wasRestoredScopeInvalidated(restoredScope)) {
          runtime.clearBackgroundAuthRetry(true);
          runtime.inFlightListThreads.clear();
          runtime.scopeGeneration += 1;
          runtime.hydrationPromise = null;
          runtime.aggregator.clear();
          runtime.clearMemoryCaches();
          void runtime.controller.stop();
          const emitted = runtime.auth.clearLocalSession();
          if (!emitted) {
            runtime.activeScope = null;
            runtime.emit({
              type: 'auth',
              data: { ...runtime.auth.getState(), authenticated: false, user: null },
            });
          }
          return;
        }
        if (
          restoredScope &&
          (restoredScope !== runtime.activeScope || restoredScope !== runtime.activeMediaScope)
        ) {
          await runtime.activateScope(restoredScope);
        }
        if (!runtime.auth.isSessionCachedOnly() && runtime.tabLeader.getState() === 'leader') {
          runtime.clearBackgroundAuthRetry(true);
          void runtime.controller.start();
          runtime.tabHub.announceLeaderReady();
        }
      } else if (expectedScope && runtime.tabLeader.getState() === 'leader') {
        runtime.clearBackgroundAuthRetry(true);
        runtime.inFlightListThreads.clear();
        if (!runtime.auth.hasPersistedSession()) {
          runtime.scopeGeneration += 1;
          runtime.activeScope = null;
          runtime.hydrationPromise = null;
          runtime.aggregator.clear();
          runtime.clearMemoryCaches();
        } else {
          runtime.aggregator.cancelInFlightSyncs();
        }
        void runtime.controller.stop();
        runtime.tabHub.announceLeaderReady();
      }
    } catch {
    } finally {
      runtime.isRestoringSession = false;
      runtime.restoreInvalidationSnapshot = null;
      runtime.invalidatedAllDuringRestore = false;
      runtime.invalidatedDuringRestore.clear();
      if (runtime.backgroundAuthRestorePromise === work) {
        runtime.backgroundAuthRestorePromise = null;
      }
      if (
        !runtime.disposed &&
        runtime.auth.getRegion() === startRegion &&
        runtime.tabLeader.getState() === 'leader' &&
        runtime.auth.getState().authenticated &&
        runtime.auth.isSessionCachedOnly()
      ) {
        runtime.scheduleBackgroundAuthRetry();
      }
    }
  })();
  runtime.backgroundAuthRestorePromise = work;
}

export async function bootstrap(runtime: BrowserRuntimeContext): Promise<AppStateResponse> {
  if (!runtime.initPromise) {
    runtime.isRestoringSession = true;
    runtime.invalidatedAllDuringRestore = false;
    runtime.invalidatedDuringRestore.clear();
    runtime.restoreInvalidationSnapshot = runtime.localCache.snapshotInvalidationState();
    runtime.initPromise = (async () => {
      runtime.tabLeader.start();
      runtime.tabHub.start();
      const initialLeadership = await runtime.tabLeader.waitForInitialElection();
      runtime.emitLocal({ type: 'tab-leadership', data: initialLeadership });

      if (initialLeadership === 'standby' && runtime.tabHub.hasChannel()) {
        runtime.isRestoringSession = false;
        const synced = await runtime.syncFromLeader('bootstrap');
        if (synced) {
          runtime.restoreInvalidationSnapshot = null;
          runtime.invalidatedAllDuringRestore = false;
          runtime.invalidatedDuringRestore.clear();
          return;
        }
        if (runtime.tabLeader.getState() !== 'leader') {
          runtime.restoreInvalidationSnapshot = null;
          runtime.invalidatedAllDuringRestore = false;
          runtime.invalidatedDuringRestore.clear();
          return;
        }
        runtime.isRestoringSession = true;
      }

      const hydrated = runtime.auth.hydratePersistedSession();
      if (hydrated?.authenticated) {
        const hydratedScope = resolveAuthCacheScope(hydrated);
        if (runtime.wasRestoredScopeInvalidated(hydratedScope)) {
          runtime.isRestoringSession = false;
          runtime.invalidatedAllDuringRestore = false;
          runtime.invalidatedDuringRestore.clear();
          runtime.restoreInvalidationSnapshot = null;
          runtime.aggregator.clear();
          runtime.clearMemoryCaches();
          void runtime.controller.stop();
          const emitted = runtime.auth.clearLocalSession();
          if (!emitted) {
            runtime.emit({
              type: 'auth',
              data: { ...runtime.auth.getState(), authenticated: false, user: null },
            });
          }
          return;
        }
        const activatePromise = runtime.activateScope(hydratedScope);
        const bgSnapshot = runtime.restoreInvalidationSnapshot;
        const isLeaderBeforeHydration =
          runtime.tabLeader.getState() === 'leader' && !runtime.isFollowerProxy();
        if (
          isLeaderBeforeHydration &&
          runtime.controller.hasValidCachedAgentNetCertificate(hydrated.region, hydrated.user?.id ?? null)
        ) {
          void runtime.controller.start();
        }
        if (isLeaderBeforeHydration) {
          runtime.startBackgroundAuthRestore(hydratedScope, bgSnapshot);
        }
        await activatePromise;
        if (runtime.isFollowerProxy()) {
          runtime.isRestoringSession = false;
          runtime.restoreInvalidationSnapshot = null;
          return;
        }
        if (runtime.tabLeader.getState() === 'leader') {
          runtime.tabHub.announceLeaderReady();
        }
        return;
      }

      if (runtime.isFollowerProxy()) {
        runtime.isRestoringSession = false;
        runtime.restoreInvalidationSnapshot = null;
        return;
      }
      try {
        await runtime.runTrackedLeaderOp(() => runtime.auth.restoreSession());
      } finally {
        runtime.isRestoringSession = false;
      }
      if (runtime.auth.getState().authenticated) {
        const restoredScope = runtime.getCurrentScope();
        if (runtime.wasRestoredScopeInvalidated(restoredScope)) {
          runtime.invalidatedAllDuringRestore = false;
          runtime.invalidatedDuringRestore.clear();
          runtime.restoreInvalidationSnapshot = null;
          runtime.aggregator.clear();
          runtime.clearMemoryCaches();
          void runtime.controller.stop();
          const emitted = runtime.auth.clearLocalSession();
          if (!emitted) {
            runtime.emit({
              type: 'auth',
              data: { ...runtime.auth.getState(), authenticated: false, user: null },
            });
          }
          return;
        }
        runtime.restoreInvalidationSnapshot = null;
        runtime.invalidatedAllDuringRestore = false;
        runtime.invalidatedDuringRestore.clear();
        if (runtime.tabLeader.getState() === 'leader') {
          void runtime.controller.start();
          runtime.tabHub.announceLeaderReady();
        }
        await runtime.activateScope(restoredScope);
      } else {
        runtime.restoreInvalidationSnapshot = null;
        runtime.invalidatedAllDuringRestore = false;
        runtime.invalidatedDuringRestore.clear();
        if (runtime.tabLeader.getState() === 'leader') {
          runtime.tabHub.announceLeaderReady();
        }
      }
    })()
      .then(async () => {
        runtime.hasCompletedInitialBootstrap = true;
        if (runtime.deferredLeaderConfirm && runtime.isFollowerProxy()) {
          const deferred = runtime.deferredLeaderConfirm;
          runtime.deferredLeaderConfirm = null;
          if (runtime.tabLeader.getLeaderTabId() === deferred.leaderTabId) {
            if (deferred.overflowed) {
              runtime.threadMessagesMemCache.clear();
              runtime.speculativeThreadKeys.clear();
              runtime.localTranscriptReadEpoch += 1;
            }
            if (runtime.pendingLeaderSyncTabId === deferred.leaderTabId) {
              runtime.pendingLeaderSyncTabId = null;
            }
            if (deferred.overflowed) {
              await runtime.runOverflowRecoverySync(deferred.leaderTabId);
            } else {
              await runtime.syncFromLeader('leader-elected', deferred.leaderTabId);
            }
          }
        }
      })
      .catch((err) => {
      runtime.isRestoringSession = false;
      runtime.restoreInvalidationSnapshot = null;
      runtime.invalidatedAllDuringRestore = false;
      runtime.invalidatedDuringRestore.clear();
      runtime.initPromise = null;
      throw err;
    });
  }
  await runtime.initPromise;
  const currentScope = runtime.getCurrentScope();
  if (
    currentScope &&
    (currentScope !== runtime.activeScope || currentScope !== runtime.activeMediaScope)
  ) {
    await runtime.activateScope(currentScope);
  }
  runtime.syncDraftCloudSocket();
  return runtime.getStateSnapshot();
}

export function syncDraftCloudSocket(runtime: BrowserRuntimeContext): void {
  const isLeader = runtime.tabLeader.getState() === 'leader';
  if (!isLeader) {
    draftCloudSocket.setSession(null);
    return;
  }
  const resolved = makeDraftScopeFromAuth(runtime.auth.getState());
  if (!resolved) {
    draftCloudSocket.setSession(null);
    return;
  }
  draftCloudSocket.setSession({
    scope: resolved.scope,
    threadScope: resolved.threadScope,
    region: resolved.region,
    isLeader: true,
  });
}

export async function getCloudAuthContext(
  runtime: BrowserRuntimeContext,
  opts?: {
      forceRefresh?: boolean;
    },
): Promise<CloudAuthContext | null> {
  if (!runtime.isFollowerProxy() && !runtime.auth.getState().authenticated) {
    await runtime.facade.bootstrap().catch(() => undefined);
  }
  return runtime.runOrProxy(
    'getDiagnosticsAuthContext',
    [opts],
    async () => {
      if (!runtime.auth.getState().authenticated) {
        await runtime.facade.bootstrap().catch(() => undefined);
      }
      if (!runtime.auth.getState().authenticated) return null;
      const region = runtime.auth.getRegion();
      if (region !== 'cn' && region !== 'global') return null;
      const token = opts?.forceRefresh
        ? await runtime.auth.refreshAccessToken()
        : await runtime.auth.getAccessToken();
      if (!token || !runtime.auth.getState().authenticated) return null;
      return { token, region, accountScope: runtime.getCurrentScope() };
    },
    { retryOnFailover: true },
  );
}

export function getStateSnapshot(runtime: BrowserRuntimeContext): AppStateResponse {
  if (runtime.mirroredAppState && runtime.isFollowerProxy()) {
    return runtime.mirroredAppState;
  }
  const endpoints = runtime.auth.getPublicEndpoints();
  return {
    auth: runtime.auth.getState(),
    controller: runtime.controller.getStatusSnapshot(),
    credentialStorageMode: 'browser',
    endpoints: {
      region: runtime.auth.getRegion(),
      authApiBaseUrl: endpoints.authApiBaseUrl,
      agentNetApiBaseUrl: endpoints.agentNetApiBaseUrl,
      deviceLinkApiBaseUrl: endpoints.deviceLinkApiBaseUrl,
    },
  };
}

export async function setRegion(
  runtime: BrowserRuntimeContext,
  region: AuthRegion,
  opts?: { skipSessionRestore?: boolean },
): Promise<AppStateResponse> {
  return runtime.runOrProxy('setRegion', [region, opts], async () => {
    runtime.clearBackgroundAuthRetry(true);
    const hadActiveScope = Boolean(runtime.activeScope ?? runtime.getCurrentScope());
    if (runtime.activeScope) {
      await runtime.localCache.flushPendingWrites(runtime.activeScope);
    }
    runtime.scopeGeneration += 1;
    resetSlashCommandCache();
    runtime.activeScope = null;
    runtime.hydrationPromise = null;
    runtime.tabHub.clearAccountScopedSubscriptions({ markBoundary: hadActiveScope });
    runtime.releaseAllLeaderConfigRetainers();
    runtime.aggregator.clear();
    runtime.controller.clearLogs();
    runtime.clearMemoryCaches();
    await runtime.controller.stop();
    await runtime.auth.setRegion(region, opts);
    if (runtime.auth.getState().authenticated) {
      if (runtime.tabLeader.getState() === 'leader') {
        void runtime.controller.start();
      }
      await runtime.activateScope(runtime.getCurrentScope());
    }
    return runtime.getStateSnapshot();
  });
}

export function getProviders(runtime: BrowserRuntimeContext): Promise<ProviderConfig> {
  return runtime.runOrProxy('getProviders', [], () => runtime.auth.getProviders(), {
    retryOnFailover: true,
  });
}

export function startSocial(runtime: BrowserRuntimeContext, provider: SocialProvider): Promise<PendingSsoLogin> {
  return runtime.runOrProxy('startSocial', [provider], () => runtime.auth.startSocialLogin(provider));
}

export function discoverSso(runtime: BrowserRuntimeContext, org: string): Promise<SsoDiscovery> {
  return runtime.runOrProxy('discoverSso', [org], () => runtime.auth.discoverSso(org), {
    retryOnFailover: true,
    timeoutMs: DISCOVER_SSO_RPC_TIMEOUT_MS,
  });
}

export function startSso(
  runtime: BrowserRuntimeContext,
  org: string,
  connectionId?: string,
  discovery?: SsoDiscovery,
): Promise<PendingSsoLogin> {
  return runtime.runOrProxy('startSso', [org, connectionId, discovery], () =>
    runtime.auth.startSsoLogin({ org, connectionId, discovery }),
  );
}

export function getSsoStatus(runtime: BrowserRuntimeContext, loginId: string): Promise<PendingSsoLogin> {
  return runtime.runOrProxy('getSsoStatus', [loginId], async () => {
    const pending = runtime.auth.getPendingLogin(loginId);
    if (!pending) throw new Error(translateRuntime('runtime.errSessionExpired'));
    return pending;
  });
}

export function requestCode(
  runtime: BrowserRuntimeContext,
  kind: 'email' | 'phone',
  identifier: string,
  captchaToken?: string,
): Promise<void> {
  return runtime.runOrProxy('requestCode', [kind, identifier, captchaToken], () =>
    runtime.auth.requestVerificationCode(kind, identifier, captchaToken),
  );
}

export function verifyCode(runtime: BrowserRuntimeContext, kind: 'email' | 'phone', identifier: string, code: string): Promise<PendingSsoLogin> {
  return runtime.runOrProxy('verifyCode', [kind, identifier, code], () =>
    runtime.auth.verifyLoginCode(kind, identifier, code),
  );
}

export function selectAccount(runtime: BrowserRuntimeContext, loginId: string, accountId: string): Promise<PendingSsoLogin> {
  return runtime.runOrProxy('selectAccount', [loginId, accountId], () =>
    runtime.auth.selectAccount(loginId, accountId),
  );
}

export function requestSsoCode(runtime: BrowserRuntimeContext, loginId: string): Promise<void> {
  return runtime.runOrProxy('requestSsoCode', [loginId], () =>
    runtime.auth.requestSsoVerificationCode(loginId),
  );
}

export function verifySsoCode(runtime: BrowserRuntimeContext, loginId: string, code: string): Promise<PendingSsoLogin> {
  return runtime.runOrProxy('verifySsoCode', [loginId, code], () =>
    runtime.auth.verifySsoCode(loginId, code),
  );
}

export async function logout(runtime: BrowserRuntimeContext): Promise<void> {
  const originScopeGen = runtime.scopeGeneration;
  const originScope = runtime.activeScope ?? runtime.getCurrentScope();
  const originInvalidationSig = runtime.localCache.getPersistedInvalidationSignature(originScope);
  const followerScope = runtime.isFollowerProxy() ? originScope : null;
  const assertLogoutScopeIntact = (): void => {
    if (
      runtime.scopeGeneration !== originScopeGen ||
      (runtime.activeScope ?? runtime.getCurrentScope()) !== originScope ||
      runtime.localCache.getPersistedInvalidationSignature(originScope) !== originInvalidationSig
    ) {
      throw createRuntimeError('Account scope changed before RPC dispatch', {
        code: 'ACCOUNT_SCOPE_CHANGED',
        uncertainDelivery: false,
      });
    }
  };
  const localLogout = async (): Promise<void> => {
    if (runtime.isFollowerProxy()) {
      throw createRuntimeError('Tab leader changed before logout', {
        code: 'LEADER_CHANGED_BEFORE_DISPATCH',
        uncertainDelivery: false,
      });
    }
    runtime.clearBackgroundAuthRetry(true);
    const prevScope = runtime.activeScope ?? runtime.getCurrentScope();
    if (prevScope) {
      beginThreadProjectFilterSignOut(prevScope);
      beginModelNameCacheSignOut(prevScope);
    }
    try {
      runtime.scopeGeneration += 1;
      resetSlashCommandCache();
      runtime.activeScope = null;
      runtime.hydrationPromise = null;
      runtime.mirroredAppState = null;
      runtime.mirroredAppStateLeaderTabId = null;
      runtime.tabHub.clearAccountScopedSubscriptions({ markBoundary: Boolean(prevScope) });
      runtime.releaseAllLeaderConfigRetainers();
      runtime.aggregator.clear();
      runtime.controller.clearLogs();
      runtime.clearMemoryCaches();
      draftCloudSocket.disconnect();
      if (prevScope) {
        threadDraftSync.clearScope(prevScope);
        newThreadDraftStore.clearScope(prevScope);
        clearScopedThreadProjectFilters(prevScope);
        clearScopedModelNameCache(prevScope);
        clearRichAnswerViewState();
        clearThreadPrStatusCache();
      }
      const clearScopePromise = prevScope ? runtime.localCache.clearScope(prevScope) : null;
      const authLogoutPromise = runtime.auth.logout();
      const [clearResult, authResult] = await Promise.allSettled([
        clearScopePromise ?? Promise.resolve(),
        authLogoutPromise,
      ]);
      if (clearResult.status === 'rejected') {
        throw clearResult.reason;
      }
      if (authResult.status === 'rejected') {
        throw authResult.reason;
      }
    } finally {
      if (prevScope) {
        endThreadProjectFilterSignOut(prevScope);
        endModelNameCacheSignOut(prevScope);
      }
    }
  };
  const initialLeaderTabId = runtime.tabLeader.getLeaderTabId();
  let attemptedLeaderTabId: string | null = null;
  const proxyScopedLogout = (captureLeader: boolean) =>
    runtime.runOrProxy(
      'logoutScoped',
      [originScope, originInvalidationSig],
      localLogout,
      captureLeader
        ? {
            onLeaderId: (leaderTabId) => {
              attemptedLeaderTabId = leaderTabId;
            },
          }
        : undefined,
    );
  const proxyScopedLogoutAfterHandoff = () =>
    proxyScopedLogout(false).catch((retryErr) => {
      const retryCode =
        retryErr && typeof retryErr === 'object'
          ? (retryErr as { code?: unknown }).code
          : undefined;
      if (retryCode === 'UNKNOWN_RPC') {
        throw createRuntimeError('Reload older tabs to finish signing out', {
          code: 'LOGOUT_HANDOFF_UNAVAILABLE',
          uncertainDelivery: false,
        });
      }
      throw retryErr;
    });
  try {
    await proxyScopedLogout(true);
  } catch (err) {
    const code = err && typeof err === 'object' ? (err as { code?: unknown }).code : undefined;
    const preDispatch =
      err && typeof err === 'object'
        ? (err as { uncertainDelivery?: unknown }).uncertainDelivery === false
        : false;
    if (code === 'LEADER_CHANGED_BEFORE_DISPATCH' && preDispatch) {
      assertLogoutScopeIntact();
      const nextRole = await runtime.tabHub
        .waitForLeader(undefined, { excludeLeaderTabId: runtime.tabLeader.tabId })
        .catch(() => null);
      assertLogoutScopeIntact();
      if (nextRole === 'leader') {
        if (runtime.promotionPromise) await runtime.promotionPromise;
        assertLogoutScopeIntact();
        if (runtime.isFollowerProxy()) {
          await proxyScopedLogoutAfterHandoff();
        } else {
          await runtime.runTrackedLeaderOp(localLogout);
        }
      } else if (nextRole === 'follower') {
        await proxyScopedLogoutAfterHandoff();
      } else {
        throw err;
      }
    } else if (code === 'UNKNOWN_RPC') {
      assertLogoutScopeIntact();
      const excludeLeaderTabId = attemptedLeaderTabId ?? initialLeaderTabId;
      const currentLeaderId = runtime.tabLeader.getLeaderTabId();
      let nextRole: 'leader' | 'follower' | null = null;
      if (!runtime.isFollowerProxy()) {
        nextRole = 'leader';
      } else if (excludeLeaderTabId && currentLeaderId && currentLeaderId !== excludeLeaderTabId) {
        nextRole = 'follower';
      } else if (runtime.tabLeader.requestUpgradeHandoff()) {
        nextRole = await runtime.tabHub
          .waitForLeader(22_000, excludeLeaderTabId ? { excludeLeaderTabId } : undefined)
          .catch(() => null);
      } else {
        const afterLeaderId = runtime.tabLeader.getLeaderTabId();
        if (!runtime.isFollowerProxy()) {
          nextRole = 'leader';
        } else if (excludeLeaderTabId && afterLeaderId && afterLeaderId !== excludeLeaderTabId) {
          nextRole = 'follower';
        }
      }
      assertLogoutScopeIntact();
      if (nextRole === 'leader') {
        if (runtime.promotionPromise) await runtime.promotionPromise;
        assertLogoutScopeIntact();
        if (runtime.isFollowerProxy()) {
          await proxyScopedLogoutAfterHandoff();
        } else {
          await runtime.runTrackedLeaderOp(localLogout);
        }
      } else if (nextRole === 'follower') {
        await proxyScopedLogoutAfterHandoff();
      } else {
        throw createRuntimeError('Reload older tabs to finish signing out', {
          code: 'LOGOUT_HANDOFF_UNAVAILABLE',
          uncertainDelivery: false,
        });
      }
    } else {
      throw err;
    }
  }
  if (followerScope) {
    runtime.auth.syncRegionFromStorage(
      runtime.mirroredAppState?.auth.region,
      runtime.mirroredAppState?.auth.skipSessionRestore ? { skipSessionRestore: true } : undefined,
    );
    if (!runtime.auth.hasPersistedSession()) {
      if (runtime.activeScope === followerScope) {
        runtime.scopeGeneration += 1;
        runtime.activeScope = null;
        runtime.hydrationPromise = null;
        runtime.tabHub.clearAccountScopedSubscriptions({ markBoundary: true });
        runtime.aggregator.clear();
        runtime.clearMemoryCaches();
        threadDraftSync.clearScope(followerScope);
      }
      clearScopedThreadProjectFilters(followerScope);
      clearScopedModelNameCache(followerScope);
      await runtime.localCache.purgeScopeFromStorage(
        followerScope,
        () => !runtime.auth.hasPersistedSession() && runtime.activeScope !== followerScope,
      );
    }
  }
}
