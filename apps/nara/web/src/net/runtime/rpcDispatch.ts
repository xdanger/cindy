import type { BrowserRuntimeContext } from './context';
import { createRuntimeError, sanitizePendingCreationsForBroadcast } from './helpers';
import { translateRuntime } from '../../i18n/runtimeBridge';
import type { Topic } from '@cindy/device-link';
import { cloneExecutorComposerPrefs } from '../localCache';
import type { RpcHandlerContext } from '../tabSyncHub';
import {
  createRpcDispatcher,
  createSharedNaraRpcHandlers,
  fetchMediaAsBlob,
  isUnscopedAuthRpcMethod,
  type NaraRpcSchema,
} from '../rpcContract';
import { isAccountScopeTarget, type FullSyncStatePayload } from '../runtimeContract';
import { markClaudeSessionRouteStaleForThread } from '../../threadUsageCache';
import { parseThreadKey } from '../../threadKey';
import { parseSettingsNavigationTarget } from '@cindy/maker-shared/settings-navigation';
import type { ThreadsResponse } from '../../types';

export function createHubRpcDispatcher(runtime: BrowserRuntimeContext): (
  method: string,
  args: unknown[],
  ctx: RpcHandlerContext,
) => Promise<unknown> {
  const fetchControllerMediaBlob = (
    [deviceId, url, opts]: NaraRpcSchema['fetchRemoteMediaBlob']['args'],
    ctx: RpcHandlerContext,
  ) =>
    fetchMediaAsBlob(
      runtime.controller.fetchRemoteMedia.bind(runtime.controller),
      deviceId,
      url,
      opts,
      ctx?.signal,
    );

  return createRpcDispatcher<NaraRpcSchema>({
    ...createSharedNaraRpcHandlers(runtime.facade),
    getFullSyncState: async () => {
      if (runtime.initPromise) {
        await runtime.initPromise.catch(() => undefined);
      }
      const payload: FullSyncStatePayload = {
        state: runtime.getStateSnapshot(),
        liveSnapshots: runtime.liveThreads.exportAll(),
        hostTurns: runtime.liveThreads.exportHostTurns(),
        deviceConfigs: runtime.deviceConfigs.exportAllSnapshots(),
        pendingCreations: sanitizePendingCreationsForBroadcast(runtime.mirroredPendingCreations),
        cachedRunners: runtime.cachedRunners.map((r) => ({ ...r })),
        scopePrefs: runtime.cachedScopePrefs ? { ...runtime.cachedScopePrefs } : null,
        executorPrefs: [...runtime.cachedExecutorPrefs.entries()].map(([id, p]) => [
          id,
          cloneExecutorComposerPrefs(p),
        ]),
      };
      return payload;
    },
    logoutScoped: ([rawScope, rawInvalidationSig]) => {
      const expectedScope =
        typeof rawScope === 'string' && rawScope.trim() ? rawScope.trim() : null;
      const expectedInvalidationSig =
        typeof rawInvalidationSig === 'string' ? rawInvalidationSig : null;
      const currentScope = runtime.activeScope ?? runtime.getCurrentScope();
      const currentInvalidationSig =
        runtime.localCache.getPersistedInvalidationSignature(currentScope);
      if (
        expectedScope !== currentScope ||
        (expectedInvalidationSig !== null && expectedInvalidationSig !== currentInvalidationSig)
      ) {
        throw createRuntimeError('Account scope changed before RPC dispatch', {
          code: 'ACCOUNT_SCOPE_CHANGED',
          uncertainDelivery: false,
        });
      }
      return runtime.logout();
    },
    logout: () => {
      if (runtime.tabHub.hasCrossedAccountBoundary()) {
        throw createRuntimeError('Account scope changed before RPC dispatch', {
          code: 'ACCOUNT_SCOPE_CHANGED',
          uncertainDelivery: false,
        });
      }
      return runtime.logout();
    },
    listThreads: async (args, ctx) => {
      const startTerm = runtime.leadershipTerm;
      const [status, limit, executorId, force, onlyRunnerIds, rawExpectedScope] = args;
      const hasExpectedScope = args.length >= 6;
      const expectedScope =
        typeof rawExpectedScope === 'string' && rawExpectedScope.trim()
          ? rawExpectedScope.trim()
          : null;
      const currentLeaderScope = () => runtime.activeScope ?? runtime.getCurrentScope();
      const isUnverifiedLegacyAfterBoundary = () =>
        !hasExpectedScope && runtime.tabHub.hasCrossedAccountBoundary();
      const isScopeMismatch = () => hasExpectedScope && currentLeaderScope() !== expectedScope;
      const buildLegacyScopeError = () =>
        createRuntimeError(translateRuntime('runtime.errSessionExpired'), {
          code: 'ACCOUNT_SCOPE_CHANGED',
          uncertainDelivery: false,
        });
      const buildLeaderScopeReset = (): ThreadsResponse => ({
        threads: [],
        buddies: [],
        counts: { total: 0, running: 0, needsYou: 0 },
        runners: [],
        errors: [],
        unhealthyRunners: [],
        directoryConfirmed: false,
        directoryComplete: false,
        runnersUnresolved: true,
        cancelled: true,
        cancelledByScopeReset: true,
        authoritative: false,
      });
      if (isUnverifiedLegacyAfterBoundary()) {
        throw buildLegacyScopeError();
      }
      if (isScopeMismatch()) {
        return buildLeaderScopeReset();
      }
      const res = await runtime.listThreadsForCaller(
        status,
        limit,
        executorId,
        force,
        ctx.fromTabId,
        onlyRunnerIds,
      );
      if (isUnverifiedLegacyAfterBoundary()) {
        throw buildLegacyScopeError();
      }
      if (isScopeMismatch()) {
        return buildLeaderScopeReset();
      }
      if (
        res.cancelled &&
        !res.cancelledByScopeReset &&
        (ctx?.signal?.aborted ||
          runtime.tabLeader.getState() !== 'leader' ||
          runtime.leadershipTerm !== startTerm)
      ) {
        throw createRuntimeError('Tab leader changed while request was in flight', {
          code: 'LEADER_CHANGED',
          uncertainDelivery: false,
        });
      }
      return { ...res, accountScope: currentLeaderScope() };
    },
    getThreadMessages: ([threadId, limit], ctx) =>
      runtime.getThreadMessagesForCaller(threadId, limit, ctx.fromTabId),
    subscribeThreadForPeer: async (args, ctx) => {
      const [threadId, rawExpectedScope] = args;
      const hasExpectedScope = args.length >= 2;
      const expectedScope = hasExpectedScope ? (rawExpectedScope ?? null) : undefined;
      const currentScope = runtime.activeScope ?? runtime.getCurrentScope();
      if (
        (hasExpectedScope && expectedScope !== currentScope) ||
        (!hasExpectedScope && runtime.tabHub.hasCrossedAccountBoundary())
      ) {
        throw createRuntimeError('Account scope changed before thread subscription', {
          code: 'ACCOUNT_SCOPE_CHANGED',
          uncertainDelivery: false,
        });
      }
      const startGen = runtime.scopeGeneration;
      const startSubTerm = runtime.leadershipTerm;
      const classifyInFlightChange = (): Error | null => {
        if (runtime.scopeGeneration !== startGen) {
          return createRuntimeError('Account scope changed during thread subscription', {
            code: 'ACCOUNT_SCOPE_CHANGED',
            uncertainDelivery: false,
          });
        }
        if (runtime.tabLeader.getState() !== 'leader' || runtime.leadershipTerm !== startSubTerm) {
          return createRuntimeError('Tab leader changed while request was in flight', {
            code: 'LEADER_CHANGED',
            uncertainDelivery: false,
          });
        }
        if (ctx?.signal?.aborted) {
          return createRuntimeError('Aborted', {
            name: 'AbortError',
            code: 'ABORTED',
            uncertainDelivery: false,
          });
        }
        return null;
      };
      runtime.creationOnlySubscriptions.delete(threadId);
      try {
        await runtime.subscribeThreadRemoteDeduped(threadId);
      } catch (err) {
        const transitionErr = classifyInFlightChange();
        if (transitionErr) {
          throw transitionErr;
        }
        throw err;
      }
      const transitionErr = classifyInFlightChange();
      if (transitionErr) {
        throw transitionErr;
      }
      return {
        liveSnapshot: runtime.liveThreads.getSnapshot(threadId),
        accountScope: currentScope,
      };
    },
    unsubscribeOrphanThread: async ([threadId]) => {
      if (
        runtime.creationOnlySubscriptions.delete(threadId) &&
        !runtime.tabHub.isThreadSubscribed(threadId)
      ) {
        runtime.confirmedThreadSubscriptions.delete(threadId);
        markClaudeSessionRouteStaleForThread(threadId);
        runtime.validatedOlderAnchors.delete(threadId);
        runtime.pendingOfflineRevalidations.delete(threadId);
        runtime.dropLiveGeneration(threadId);
        const parsed = parseThreadKey(threadId);
        if (parsed) {
          await runtime.controller
            .unsubscribe(parsed.executorId, [`session:${parsed.sessionId}` as Topic])
            .catch(() => undefined);
        }
      }
      return null;
    },
    uploadAttachment: ([deviceId, file, rpcOpts], ctx) =>
      runtime.controller.uploadAttachment(deviceId, file, {
        signal: ctx.signal,
        onProgress: ctx.onProgress,
        ...(rpcOpts?.preserveOriginal ? { preserveOriginal: true } : {}),
      }),
    fetchRemoteMediaBlob: fetchControllerMediaBlob,
    fetchRemoteMediaBlobBounded: fetchControllerMediaBlob,
    navigateDeviceSettings: ([rawTarget]) => {
      const target = parseSettingsNavigationTarget(rawTarget);
      if (!target) throw new Error('Invalid settings target');
      return runtime.facade.navigateDeviceSettings(target);
    },
    deleteRunner: ([deviceId, scopeArg]) => {
      if (!isAccountScopeTarget(scopeArg)) {
        throw createRuntimeError('Delete request is missing its account', {
          code: 'INVALID_PARAMS',
        });
      }
      return runtime.deleteRunner(deviceId, {
        region: scopeArg.region,
        userId: scopeArg.userId,
      });
    },
    rejoinDevice: ([scopeArg], ctx) => {
      const expectedScope = isAccountScopeTarget(scopeArg)
        ? { region: scopeArg.region, userId: scopeArg.userId }
        : undefined;
      return runtime.rejoinDevice(expectedScope, { signal: ctx?.signal });
    },
    publishPendingCreationsPatch: ([patch, senderTabId], ctx) => {
      runtime.applyPendingCreationPatchOnLeader(patch, senderTabId || ctx.fromTabId);
      return { ok: true };
    },
  });
}

export async function handleHubRpc(runtime: BrowserRuntimeContext, method: string, args: unknown[], ctx: RpcHandlerContext): Promise<unknown> {
  const startTerm = runtime.leadershipTerm;
  if (runtime.promotionPromise) {
    await runtime.promotionPromise;
  }
  if (runtime.tabLeader.getState() !== 'leader' || runtime.leadershipTerm !== startTerm) {
    throw createRuntimeError('Tab leader changed before dispatch', {
      code: 'LEADER_CHANGED_BEFORE_DISPATCH',
      uncertainDelivery: false,
    });
  }
  if (ctx?.signal?.aborted) {
    throw createRuntimeError('Aborted', {
      name: 'AbortError',
      code: 'ABORTED',
      uncertainDelivery: false,
    });
  }
  const isUnscopedAuthRpc = isUnscopedAuthRpcMethod(method);
  if (!isUnscopedAuthRpc && method !== 'listThreads') {
    const currentScope = runtime.activeScope ?? runtime.getCurrentScope();
    const hasMethodExplicitScope =
      (method === 'logoutScoped' && args.length >= 2) ||
      (method === 'subscribeThreadForPeer' && args.length >= 2) ||
      (method === 'deleteRunner' && isAccountScopeTarget(args[1])) ||
      (method === 'rejoinDevice' && isAccountScopeTarget(args[0])) ||
      (method === 'saveScopePrefs' &&
        typeof args[1] === 'string' &&
        args[1].trim().length > 0) ||
      (method === 'saveExecutorComposerPrefs' &&
        typeof args[2] === 'string' &&
        args[2].trim().length > 0);
    if (ctx?.hasAccountScope && ctx.accountScope !== currentScope) {
      throw createRuntimeError('Account scope changed before RPC dispatch', {
        code: 'ACCOUNT_SCOPE_CHANGED',
        uncertainDelivery: false,
      });
    }
    if (
      runtime.tabHub.hasCrossedAccountBoundary() &&
      !ctx?.hasOriginAccountScope &&
      !hasMethodExplicitScope
    ) {
      throw createRuntimeError('Account scope changed before RPC dispatch', {
        code: 'ACCOUNT_SCOPE_CHANGED',
        uncertainDelivery: false,
      });
    }
  }
  return runtime.dispatchHubRpc(method, args, ctx);
}
