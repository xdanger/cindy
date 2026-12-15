import {
  cancelInFlightUsageReads,
  clearUnsupportedModelAutoRefreshForDevice,
  invalidateAllUnsupportedModelAutoRefresh,
  invalidateRunnerModelAutoRefreshForDevice,
  observeRunnerPresenceForModelAutoRefresh,
  observeRunnerVersionsForModelAutoRefresh,
  parseBotGroupViewKey,
  resetRunnerModelAutoRefresh,
  subscribeBotGroupViewOnLeader,
  unsubscribeBotGroupViewOnLeader,
} from './runners';
import type { BrowserRuntimeContext } from './context';
import type { BrowserNaraRuntimeOptions } from './helpers';
import { markHostTurnPushAccepted, readRemotePush } from '../remoteEvents';
import {
  PR_REFS_CHANGED_CHANNEL,
  PR_STATUS_CHANGED_CHANNEL,
  type Topic,
} from '@cindy/device-link';
import { invalidateAccountStores, invalidateAllAccountStores } from '../../scopedStorage';
import { resolveAuthCacheScope } from '../localCache';
import { TabSyncHub } from '../tabSyncHub';
import { isUnscopedAuthRpcMethod, type NaraRpcSchema } from '../rpcContract';
import type { NaraRuntimeEvent } from '../runtimeContract';
import { parseThreadKey } from '../../threadKey';
import { threadDraftSync } from '../../draftSync';
import { newThreadDraftStore } from '../../newThreadDraftStore';
import { clearRichAnswerViewState } from '../../richAnswerStore';
import {
  clearThreadPrStatusCache,
  extractDataOwnerIdFromScope,
  observePrPushRuntimeEvent,
  observePrReadRuntimeEvent,
  runWhileSuppressingPrReadEvent,
  setPrPushAuthScope,
  subscribeAllPrRefsInvalidations,
} from '../../threadPrStatusCache';
import { clearDevicePrRefsPrewarm, invalidateSessionPrRefsPrewarm } from './projects';
import { draftCloudSocket } from '../../draftCloudSocket';
import {
  evictSlashCommandCacheForDevice,
  notifySlashCommandReconnect,
  resetSlashCommandCache,
} from '../../slashCommands';
import {
  markClaudeSessionRouteStaleForThread,
  observeThreadUsageRuntimeEvent,
  resetThreadUsageCache,
} from '../../threadUsageCache';

export function createRuntimeTabHub(
  runtime: BrowserRuntimeContext,
  opts: BrowserNaraRuntimeOptions,
): TabSyncHub<NaraRuntimeEvent, NaraRpcSchema> {
  return new TabSyncHub<NaraRuntimeEvent, NaraRpcSchema>({
    leader: runtime.tabLeader,
    channelName: opts.hubChannelName,
    handleRpc: (method, args, ctx) => runtime.handleHubRpc(method, args, ctx),
    onRemoteEvent: (event, meta) => runtime.handleRemoteHubEvent(event, meta),
    onLeaderReady: (leaderTabId) => {
      void runtime.syncFromLeader('leader-ready', leaderTabId);
    },
    onLeaderConfirmed: (leaderTabId, info) => {
      if (!runtime.isFollowerProxy()) return;
      const overflowed = info?.bufferOverflowed === true;
      const replacementConfirmed = info?.replacementConfirmed === true;
      if (overflowed) {
        runtime.overflowRecoveryLeaderTabId = leaderTabId;
        runtime.clearOverflowRecoveryRetry(true);
        runtime.threadMessagesMemCache.clear();
        runtime.speculativeThreadKeys.clear();
        runtime.localTranscriptReadEpoch += 1;
      } else if (
        runtime.overflowRecoveryLeaderTabId !== null &&
        runtime.overflowRecoveryLeaderTabId !== leaderTabId
      ) {
        runtime.overflowRecoveryLeaderTabId = null;
        runtime.clearOverflowRecoveryRetry(true);
      }
      const needsSync =
        overflowed || replacementConfirmed || runtime.pendingLeaderSyncTabId === leaderTabId;
      if (!runtime.hasCompletedInitialBootstrap) {
        if (needsSync) {
          const prevSame = runtime.deferredLeaderConfirm?.leaderTabId === leaderTabId;
          runtime.deferredLeaderConfirm = {
            leaderTabId,
            overflowed: overflowed || (prevSame && runtime.deferredLeaderConfirm!.overflowed),
          };
        }
        return;
      }
      if (overflowed) {
        runtime.pendingLeaderSyncTabId = null;
        void runtime.runOverflowRecoverySync(leaderTabId);
      } else if (needsSync) {
        runtime.pendingLeaderSyncTabId = null;
        void runtime.syncFromLeader('leader-elected', leaderTabId);
      }
    },
    onThreadSubscriptionDiff: ({ added, removed }) => {
      if (!runtime.auth.getState().authenticated) return;
      for (const threadId of added) {
        void runtime.subscribeThreadRemoteDeduped(threadId).catch(() => undefined);
      }
      for (const threadId of removed) {
        markClaudeSessionRouteStaleForThread(threadId);
        runtime.confirmedThreadSubscriptions.delete(threadId);
        runtime.validatedOlderAnchors.delete(threadId);
        runtime.pendingOfflineRevalidations.delete(threadId);
        runtime.dropLiveGeneration(threadId);
        const parsed = parseThreadKey(threadId);
        if (!parsed) continue;
        void runtime.controller
          .unsubscribe(parsed.executorId, [`session:${parsed.sessionId}` as Topic])
          .catch(() => undefined);
      }
    },
    onConfigRetainDiff: ({ added, removed }) => {
      if (!runtime.auth.getState().authenticated) return;
      for (const deviceId of added) {
        if (!deviceId || runtime.leaderConfigRetainers.has(deviceId)) continue;
        void runtime.controller.subscribe?.(deviceId, ['sessions'])?.catch(() => undefined);
        runtime.leaderConfigRetainers.set(deviceId, runtime.deviceConfigs.retainDevice(deviceId));
      }
      for (const deviceId of removed) {
        const release = runtime.leaderConfigRetainers.get(deviceId);
        if (release) {
          runtime.leaderConfigRetainers.delete(deviceId);
          release();
        }
      }
    },
    onBotGroupViewDiff: ({ added, removed }) => {
      if (!runtime.auth.getState().authenticated) return;
      for (const viewKey of added) {
        subscribeBotGroupViewOnLeader(runtime, viewKey);
      }
      for (const viewKey of removed) {
        unsubscribeBotGroupViewOnLeader(runtime, viewKey);
      }
    },
    onPeerForegroundResume: () => {
      if (!runtime.auth.getState().authenticated) return;
      runtime.controller.notifyForegroundResume?.();
    },
    getAccountScope: () => runtime.activeScope ?? runtime.getCurrentScope(),
    getAccountScopeGeneration: () => runtime.scopeGeneration,
    isUnscopedRpcMethod: isUnscopedAuthRpcMethod,
  });
}

export function bindCacheInvalidation(runtime: BrowserRuntimeContext): () => void {
  return runtime.localCache.onScopeInvalidated((invalidatedScope) => {
    if (runtime.isRestoringSession) {
      if (invalidatedScope === null) {
        runtime.invalidatedAllDuringRestore = true;
      } else {
        runtime.invalidatedDuringRestore.add(invalidatedScope);
      }
    }
    const currentScope = runtime.activeScope ?? runtime.getCurrentScope();
    if (invalidatedScope === null || (currentScope !== null && invalidatedScope === currentScope)) {
      runtime.authInvalidationGen += 1;
      draftCloudSocket.disconnect();
      if (currentScope) {
        threadDraftSync.clearScope(currentScope);
        newThreadDraftStore.clearScope(currentScope);
        invalidateAccountStores(currentScope, { onlyIfStale: true });
        clearRichAnswerViewState();
        clearThreadPrStatusCache();
      }
      runtime.scopeGeneration += 1;
      runtime.activeScope = null;
      runtime.hydrationPromise = null;
      runtime.mirroredAppState = null;
      runtime.mirroredAppStateLeaderTabId = null;
      runtime.latestRemoteIssue = null;
      runtime.latestRemoteController = null;
      runtime.tabHub.clearAccountScopedSubscriptions({ markBoundary: Boolean(currentScope) });
      runtime.releaseAllLeaderConfigRetainers();
      runtime.inFlightListThreads.clear();
      runtime.aggregator.clear();
      runtime.clearMemoryCaches();
      void runtime.controller.stop();
      const emitted = runtime.auth.clearLocalSession();
      if (!emitted) {
        runtime.emitLocal({
          type: 'auth',
          data: { ...runtime.auth.getState(), authenticated: false, user: null },
        });
      }
    }
    if (invalidatedScope === null) {
      if (runtime.activeScope === null) {
        invalidateAllAccountStores({ onlyIfStale: true });
      }
      void runtime.localCache.purgeAllFromStorage(() => runtime.activeScope === null);
    } else {
      if (runtime.activeScope !== invalidatedScope) {
        invalidateAccountStores(invalidatedScope, { onlyIfStale: true });
      }
      void runtime.localCache.purgeScopeFromStorage(
        invalidatedScope,
        () => runtime.activeScope !== invalidatedScope,
      );
    }
  });
}

export function bindWindowFlushAndAuthRetry(runtime: BrowserRuntimeContext): void {
  if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
    const onFlush = () => {
      void runtime.localCache.flushPendingWrites();
    };
    const maybeRetryCachedAuth = () => {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
      if (
        !runtime.disposed &&
        runtime.hasCompletedInitialBootstrap &&
        runtime.tabLeader.getState() === 'leader' &&
        runtime.auth.getState().authenticated &&
        runtime.auth.isSessionCachedOnly() &&
        !runtime.backgroundAuthRestorePromise
      ) {
        runtime.backgroundAuthRetryAttempt = 0;
        if (runtime.auth.getRefreshRetryAfterMs() > 0) {
          runtime.scheduleBackgroundAuthRetry();
        } else {
          runtime.startBackgroundAuthRestore(
            runtime.activeScope ?? runtime.getCurrentScope(),
            runtime.localCache.snapshotInvalidationState(),
          );
        }
      }
    };
    const expireErrorAttentionOnWake = () => {
      if (runtime.disposed || runtime.tabLeader.getState() !== 'leader') return;
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
      runtime.aggregator.expireStaleErrorAttention();
    };
    const onVisibilityChange = () => {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') {
        onFlush();
      } else {
        expireErrorAttentionOnWake();
        maybeRetryCachedAuth();
      }
    };
    window.addEventListener('blur', onFlush);
    window.addEventListener('focus', expireErrorAttentionOnWake);
    window.addEventListener('pagehide', onFlush);
    window.addEventListener('online', maybeRetryCachedAuth);
    if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
      document.addEventListener('visibilitychange', onVisibilityChange);
    }
    runtime.flushListenersDispose = () => {
      window.removeEventListener('blur', onFlush);
      window.removeEventListener('focus', expireErrorAttentionOnWake);
      window.removeEventListener('pagehide', onFlush);
      window.removeEventListener('online', maybeRetryCachedAuth);
      if (typeof document !== 'undefined' && typeof document.removeEventListener === 'function') {
        document.removeEventListener('visibilitychange', onVisibilityChange);
      }
    };
  }
}

export function bindTabLeadershipEvents(runtime: BrowserRuntimeContext): void {
  runtime.tabLeader.onChange((leadership) => {
    runtime.leadershipTerm += 1;
    if (leadership === 'leader') {
      runtime.pendingLeaderSyncTabId = null;
      runtime.deferredLeaderConfirm = null;
      runtime.overflowRecoveryLeaderTabId = null;
      runtime.clearOverflowRecoveryRetry(true);
    }
    if (runtime.hasCompletedInitialBootstrap && leadership === 'leader') {
      runtime.emitLocal({ type: 'status', data: runtime.controller.getStatusSnapshot() });
    }
    runtime.emitLocal({ type: 'tab-leadership', data: leadership });
    if (leadership !== 'leader') {
      runtime.clearBackgroundAuthRetry(true);
      runtime.confirmedThreadSubscriptions.clear();
      runtime.inFlightThreadSubscribes.clear();
      runtime.releaseAllLeaderConfigRetainers();
      runtime.inFlightListThreads.clear();
      runtime.prewarmedPrRefs.clear();
      runtime.inFlightPrRefsPrewarm.clear();
      cancelInFlightUsageReads(runtime);
      resetRunnerModelAutoRefresh(runtime);
      resetSlashCommandCache();
      resetThreadUsageCache();
      runtime.aggregator.cancelInFlightSyncs();
      runtime.aggregator.suspendErrorAttentionExpiry();
      draftCloudSocket.setSession(null);
      void runtime.controller.stop({ preserveMediaCache: true });
      return;
    }
    runtime.aggregator.resumeErrorAttentionExpiry();
    if (!runtime.hasCompletedInitialBootstrap) return;
    void runtime.handlePromotedToLeader();
  });
}

export function bindAuthEvents(runtime: BrowserRuntimeContext): void {
  runtime.auth.onChange((state) => {
    if (state.authenticated && runtime.isRestoringSession) {
      const candidateScope = resolveAuthCacheScope(state);
      if (runtime.wasRestoredScopeInvalidated(candidateScope)) {
        runtime.auth.clearLocalSession();
        return;
      }
    }
    runtime.mirroredAppState = null;
    runtime.mirroredAppStateLeaderTabId = null;
    runtime.latestRemoteIssue = null;
    runtime.latestRemoteController = null;
    const nextScope = state.authenticated ? resolveAuthCacheScope(state) : null;
    if (state.authenticated) {
      setPrPushAuthScope(nextScope);
      if (nextScope && (nextScope !== runtime.activeScope || nextScope !== runtime.activeMediaScope)) {
        if (runtime.activeScope && runtime.activeScope !== nextScope) {
          resetSlashCommandCache();
          resetThreadUsageCache();
        }
        if (
          runtime.activeScope &&
          runtime.activeScope !== nextScope &&
          runtime.tabLeader.getState() === 'leader'
        ) {
          runtime.confirmedThreadSubscriptions.clear();
          runtime.releaseAllLeaderConfigRetainers();
          runtime.controller.clearLogs();
          void runtime.controller.stop();
        }
        void runtime.activateScope(nextScope);
      }
    } else if (!runtime.auth.hasPersistedSession()) {
      runtime.scopeActivationSeq += 1;
      runtime.pendingScopeActivation = null;
      runtime.activeMediaScope = null;
      runtime.clearMediaCaches();
    }
    runtime.emit({ type: 'auth', data: state });
    if (state.authenticated) {
      if (!runtime.auth.isSessionCachedOnly()) {
        runtime.clearBackgroundAuthRetry(true);
      }
      if (runtime.tabLeader.getState() === 'leader' && !runtime.isRestoringSession) {
        if (!runtime.auth.isSessionCachedOnly()) {
          void runtime.controller.start();
        }
        runtime.tabHub.announceLeaderReady();
      }
    } else {
      runtime.clearBackgroundAuthRetry(true);
      runtime.authInvalidationGen += 1;
      const prevScope = runtime.activeScope;
      const definitiveLogout = !runtime.auth.hasPersistedSession();
      runtime.confirmedThreadSubscriptions.clear();
      runtime.releaseAllLeaderConfigRetainers();
      runtime.inFlightListThreads.clear();
      runtime.prewarmedPrRefs.clear();
      runtime.inFlightPrRefsPrewarm.clear();
      cancelInFlightUsageReads(runtime);
      resetRunnerModelAutoRefresh(runtime);
      resetSlashCommandCache();
      resetThreadUsageCache();
      if (definitiveLogout) {
        runtime.scopeGeneration += 1;
        runtime.activeScope = null;
        runtime.hydrationPromise = null;
        runtime.tabHub.clearAccountScopedSubscriptions({ markBoundary: Boolean(prevScope) });
        runtime.aggregator.clear();
        runtime.clearMemoryCaches();
        void runtime.controller.stop();
        draftCloudSocket.disconnect();
        clearThreadPrStatusCache();
        if (prevScope) {
          threadDraftSync.clearScope(prevScope);
          newThreadDraftStore.clearScope(prevScope);
          invalidateAccountStores(prevScope);
          clearRichAnswerViewState();
          void runtime.localCache.clearScope(prevScope);
        }
      } else {
        setPrPushAuthScope(null);
        runtime.aggregator.cancelInFlightSyncs();
        void runtime.controller.stop();
      }
    }
    runtime.syncDraftCloudSocket();
  });
}

export function bindControllerEvents(runtime: BrowserRuntimeContext): () => void {
  const unsubPrRefsInvalidation = subscribeAllPrRefsInvalidations((deviceId, sessionId) => {
    if (runtime.disposed) return;
    invalidateSessionPrRefsPrewarm(runtime, deviceId, sessionId);
  });
  runtime.controller.onEvent((ev) => {
    if (ev.type === 'compat-legacy-online') {
      runtime.aggregator.expireBackoffCooldownForErrorCode('NOT_CONNECTED', (deviceId) =>
        runtime.controller.isPeerUsingCompatibilityRelay(deviceId),
      );
      return;
    }
    let outboundEvent = ev;
    if (ev.type === 'remote-push') {
      const rawPush =
        ev.data && typeof ev.data === 'object' ? (ev.data as Record<string, unknown>) : null;
      const rawChannel = typeof rawPush?.channel === 'string' ? rawPush.channel : '';
      if (rawChannel === PR_STATUS_CHANGED_CHANNEL || rawChannel === PR_REFS_CHANGED_CHANNEL) {
        const ownerId = extractDataOwnerIdFromScope(
          runtime.activeScope ?? runtime.getCurrentScope(),
        );
        const prPush = observePrPushRuntimeEvent(ev, ownerId);
        if (!prPush.accepted) return;
        runWhileSuppressingPrReadEvent(ev, () => runtime.emit(ev));
        return;
      }
      const push = readRemotePush(ev.data);
      if (push) {
        const changed = runtime.aggregator.applyRemotePush(push);
        if (
          push.kind === 'session-activity' &&
          push.classified === 'error' &&
          push.attention === true
        ) {
          const raw =
            ev.data && typeof ev.data === 'object' ? (ev.data as Record<string, unknown>) : null;
          const rawPayload =
            raw?.payload && typeof raw.payload === 'object'
              ? (raw.payload as Record<string, unknown>)
              : null;
          if (raw && rawPayload) {
            if (runtime.aggregator.isErrorAttentionExpired(push.threadId)) {
              outboundEvent = {
                ...ev,
                data: {
                  ...raw,
                  payload: { ...rawPayload, attention: false },
                },
              };
            } else if ('lastActivityAtMs' in rawPayload) {
              const nextPayload = { ...rawPayload };
              delete nextPayload.lastActivityAtMs;
              outboundEvent = {
                ...ev,
                data: {
                  ...raw,
                  payload: nextPayload,
                },
              };
            }
          }
        } else if (push.kind === 'session-activity' && push.classified === 'running') {
          const raw =
            ev.data && typeof ev.data === 'object' ? (ev.data as Record<string, unknown>) : null;
          const rawPayload =
            raw?.payload && typeof raw.payload === 'object'
              ? (raw.payload as Record<string, unknown>)
              : null;
          if (raw && rawPayload) {
            const cachedThread = runtime.aggregator.getCachedThread(push.threadId);
            const resolvedRunningAt = cachedThread?.runningActivityAt;
            if (resolvedRunningAt !== undefined && push.lastActivityAtMs !== resolvedRunningAt) {
              outboundEvent = {
                ...ev,
                data: {
                  ...raw,
                  payload: { ...rawPayload, lastActivityAtMs: resolvedRunningAt },
                },
              };
            } else if (
              cachedThread !== undefined &&
              resolvedRunningAt === undefined &&
              'lastActivityAtMs' in rawPayload
            ) {
              const nextPayload = { ...rawPayload };
              delete nextPayload.lastActivityAtMs;
              outboundEvent = {
                ...ev,
                data: {
                  ...raw,
                  payload: nextPayload,
                },
              };
            }
          }
        }
        runtime.applyRemotePushToLocalCache(push, changed);
        runtime.deviceConfigs.handleRemotePush(push);
        if (push.kind === 'remote-resources-changed' && push.collectionId) {
          runtime.emit({
            type: 'remote-resources-changed',
            data: {
              deviceId: push.deviceId,
              collectionId: push.collectionId,
              ...(push.revision ? { revision: push.revision } : {}),
              ...(push.resourceRefs ? { resourceRefs: push.resourceRefs } : {}),
            },
          });
        }
        if (push.kind === 'providers-changed' || push.kind === 'subscription-accounts-changed') {
          runtime.invalidateUsageProviderList(push.deviceId);
        }
        const { snapshot: liveSnap, stale } = runtime.liveThreads.applyRemotePushResult(push);
        if (stale) return;
        if (push.kind === 'maker-event') {
          markHostTurnPushAccepted(push);
        }
        if (liveSnap) {
          runtime.emitLocal({ type: 'thread-live-state', data: liveSnap });
        }
      }
    } else if (ev.type === 'devices' && ev.data && typeof ev.data === 'object') {
      const snap = ev.data as {
        runners?: import('../../types').RunnerDevice[];
        directoryConfirmed?: boolean;
        directoryComplete?: boolean;
      };
      if (Array.isArray(snap.runners) && snap.directoryConfirmed !== false) {
        runtime.aggregator.applyDirectoryRunners?.(
          snap.runners,
          snap.directoryComplete !== false,
        );
        observeRunnerVersionsForModelAutoRefresh(runtime, snap.runners);
      }
    } else if (ev.type === 'presence' && ev.data && typeof ev.data === 'object') {
      const snap = ev.data as {
        deviceId?: string;
        online?: boolean;
        remoteControlEnabled?: boolean;
        busy?: boolean;
        becameConnectable?: boolean;
        appVersion?: string | null;
      };
      if (snap.deviceId) {
        const connectable = Boolean(snap.online && snap.remoteControlEnabled);
        const becameConnectable = Boolean(snap.becameConnectable);
        const explicitControlOff = Boolean(snap.online) && snap.remoteControlEnabled === false;
        if (!connectable || becameConnectable) {
          runtime.clearConfirmedSubscriptionsForDevice(snap.deviceId);
        }
        runtime.aggregator.markExecutorOnline(snap.deviceId, connectable, {
          becameConnectable,
          remoteControlDisabled: explicitControlOff,
        });
        runtime.deviceConfigs.handleDevicePresence(snap.deviceId, connectable, becameConnectable);
        observeRunnerPresenceForModelAutoRefresh(runtime, snap.deviceId, connectable, snap.appVersion);
        if (!connectable || becameConnectable) {
          runtime.invalidateUsageProviderList(snap.deviceId);
          invalidateRunnerModelAutoRefreshForDevice(runtime, snap.deviceId);
          evictSlashCommandCacheForDevice(snap.deviceId, {
            bumpGeneration: !connectable,
            shouldRefetch: becameConnectable,
          });
        }
        if (!connectable) {
          runtime.clearValidatedAnchorsForDevice(snap.deviceId);
          runtime.dropLiveGenerations(snap.deviceId);
        } else if (becameConnectable) {
          runtime.flushPendingOfflineRevalidationsForDevice(snap.deviceId);
          for (const viewKey of runtime.tabHub?.getAllBotGroupViews() ?? []) {
            const parsed = parseBotGroupViewKey(viewKey);
            if (parsed?.deviceId === snap.deviceId) {
              subscribeBotGroupViewOnLeader(runtime, viewKey);
            }
          }
        }
        runtime.cachedRunners = runtime.cachedRunners.map((r) =>
          r.deviceId === snap.deviceId
            ? {
                ...r,
                online: Boolean(snap.online),
                remoteControlEnabled:
                  typeof snap.remoteControlEnabled === 'boolean'
                    ? snap.remoteControlEnabled
                    : r.remoteControlEnabled,
                busy: typeof snap.busy === 'boolean' ? snap.busy : r.busy,
                ...(typeof snap.appVersion === 'string' && snap.appVersion.trim()
                  ? { appVersion: snap.appVersion.trim() }
                  : {}),
                rttMs: snap.online ? r.rttMs : null,
              }
            : r,
        );
      }
    } else if (ev.type === 'link-closed' && ev.data && typeof ev.data === 'object') {
      const closedDeviceId = (ev.data as { deviceId?: unknown }).deviceId;
      if (typeof closedDeviceId === 'string' && closedDeviceId) {
        runtime.clearConfirmedSubscriptionsForDevice(closedDeviceId);
        runtime.aggregator.invalidateRunningProgressBaseline?.(closedDeviceId);
        runtime.deviceConfigs.handleLinkClosed(closedDeviceId);
        runtime.invalidateUsageProviderList(closedDeviceId);
        invalidateRunnerModelAutoRefreshForDevice(runtime, closedDeviceId);
        evictSlashCommandCacheForDevice(closedDeviceId, {
          bumpGeneration: true,
          shouldRefetch: false,
        });
        runtime.clearValidatedAnchorsForDevice(closedDeviceId);
        runtime.dropLiveGenerations(closedDeviceId);
        runtime.cachedRunners = runtime.cachedRunners.map((r) =>
          r.deviceId === closedDeviceId ? { ...r, linked: false, rttMs: null } : r,
        );
      }
    } else if (ev.type === 'link-accept' && ev.data && typeof ev.data === 'object') {
      const acceptedDeviceId = (ev.data as { deviceId?: unknown }).deviceId;
      if (typeof acceptedDeviceId === 'string' && acceptedDeviceId) {
        runtime.deviceConfigs.handleLinkAccepted(acceptedDeviceId);
        clearUnsupportedModelAutoRefreshForDevice(runtime, acceptedDeviceId);
        evictSlashCommandCacheForDevice(acceptedDeviceId, {
          bumpGeneration: false,
          shouldRefetch: true,
        });
      }
    } else if (ev.type === 'status' && ev.data && typeof ev.data === 'object') {
      const nextStatus = (ev.data as { status?: string }).status;
      if (nextStatus !== 'online') {
        runtime.confirmedThreadSubscriptions.clear();
        invalidateAllUnsupportedModelAutoRefresh(runtime);
        resetSlashCommandCache();
        runtime.aggregator.invalidateRunningProgressBaseline?.();
        runtime.dropLiveGenerations();
        if (runtime.cachedRunners.some((r) => r.rttMs !== null)) {
          runtime.cachedRunners = runtime.cachedRunners.map((r) =>
            r.rttMs !== null ? { ...r, rttMs: null } : r,
          );
        }
      } else {
        notifySlashCommandReconnect();
        if (runtime.tabLeader.getState() === 'leader') {
          runtime.resubscribeAllHubPeers();
        }
      }
    }
    if (ev.type === 'link-accept' || ev.type === 'link-closed' || ev.type === 'presence') {
      observeThreadUsageRuntimeEvent(ev);
      const deviceId = (ev.data as { deviceId?: unknown } | null)?.deviceId;
      if (observePrReadRuntimeEvent(ev) && typeof deviceId === 'string' && deviceId) {
        clearDevicePrRefsPrewarm(runtime, deviceId);
      }
      runWhileSuppressingPrReadEvent(ev, () => runtime.emit(ev));
      return;
    }
    if (ev.type === 'status') {
      observeThreadUsageRuntimeEvent(ev);
      observePrReadRuntimeEvent(ev);
      runWhileSuppressingPrReadEvent(ev, () => runtime.emit(outboundEvent));
      return;
    }
    if (ev.type === 'remote-push') {
      observeThreadUsageRuntimeEvent(ev);
    }
    runtime.emit(outboundEvent);
  });
  return unsubPrRefsInvalidation;
}
