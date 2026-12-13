import { useCallback, useMemo, type MutableRefObject } from 'react';
import type { UnsentInputMutation } from '@cindy/device-link';
import { isQueueEffectivelyPaused } from '@cindy/maker-shared/queue';
import { api } from '../api';
import type { NaraSerializedAttachment } from '../attachments';
import { isUncertainDeliveryError } from '../net/tabSyncHub';
import type { SharedPermissionMode } from '../permissionMode';
import type { ThreadNotificationTracker } from '../pwa';
import type { SlashCommandRange } from '../slashCommands';
import {
  createSharedThreadInputActions,
  dismissPendingInteraction,
  shouldOptimisticallyDropInteraction,
  type ThreadSessionStore,
} from '../threadSessionStore';
import type {
  SwitchThreadModelPayload,
  ThreadInputProjection,
  UnifiedThread,
} from '../types';
import type { createUnsentRetryTracker } from '../unsentRetryTracker';
import type { AppSharedState } from './types';
import type { useActiveThreadSession } from './useActiveThreadSession';
import type { usePendingCreationsState } from './usePendingThreadCreations';
import type { useThreadActions } from './useThreadActions';
import type { useThreadsAndSchedulesSync } from './useThreadsAndSchedulesSync';

export interface UseActiveThreadCommandsParams {
  activeThread: UnifiedThread | null;
  store: ThreadSessionStore;
  shared: AppSharedState;
  session: ReturnType<typeof useActiveThreadSession>;
  sync: ReturnType<typeof useThreadsAndSchedulesSync>;
  pendingState: ReturnType<typeof usePendingCreationsState>;
  actions: ReturnType<typeof useThreadActions>;
  notificationTrackerRef: MutableRefObject<ThreadNotificationTracker>;
  unsentRetryTracker: ReturnType<typeof createUnsentRetryTracker>;
}

export function useActiveThreadCommands({
  activeThread,
  store,
  shared,
  session,
  sync,
  pendingState,
  actions,
  notificationTrackerRef,
  unsentRetryTracker,
}: UseActiveThreadCommandsParams) {
  const {
    getSessionModelPatchRev,
    getSessionModelFieldRev,
    applySessionModelFieldsToThread,
    modelSwitchIntentsByThreadRef,
    modelIntentRevisionRef,
    getThreadModelIntentRev,
    bumpThreadModelIntentRev,
    clearAwaitingTurnStart,
    armAwaitingTurnStart,
    loadMessagesForThread,
  } = session;
  const { scheduleThreadsSync } = sync;
  const { pendingCreationsRef } = pendingState;
  const { unarchiveAfterSend, findLatestThread } = actions;
  const sharedInputActions = useMemo(
    () =>
      createSharedThreadInputActions(
        () => shared.activeThreadRef.current?.id ?? null,
        store.applyInputProjection,
      ),
    [shared.activeThreadRef, store],
  );

  const pinArchivedThreadIfViewing = useCallback(
    (targetId: string, threadAtSend: UnifiedThread, sameSession: () => boolean) => {
      if (
        sameSession() &&
        threadAtSend.status === 'archived' &&
        shared.statusModeRef.current === 'archived' &&
        store.getTargetThreadId() === targetId &&
        shared.deepLinkThreadRef.current?.id !== targetId
      ) {
        const pinned = findLatestThread(targetId) ?? threadAtSend;
        shared.deepLinkThreadRef.current = pinned;
        shared.setDeepLinkThread(pinned);
      }
    },
    [findLatestThread, shared, store],
  );

  const handleSetPermissionMode = useCallback(
    async (targetId: string, nextMode: SharedPermissionMode) => {
      const startPermRev = getSessionModelFieldRev(targetId, 'permissionMode');
      const res = await api.setThreadPermissionMode(targetId, nextMode);
      const hostAlreadyPatched =
        res.hostPatchedDuringSwitch === true ||
        getSessionModelFieldRev(targetId, 'permissionMode') !== startPermRev;
      if (!hostAlreadyPatched) {
        applySessionModelFieldsToThread(
          targetId,
          { permissionMode: nextMode },
          { authoritative: true },
        );
      }
    },
    [applySessionModelFieldsToThread, getSessionModelFieldRev],
  );

  const handleSwitchModel = useCallback(
    async (targetId: string, payload: SwitchThreadModelPayload) => {
      const currentSnapshot =
        (shared.activeThreadRef.current?.id === targetId ? shared.activeThreadRef.current : null) ??
        shared.threadsRef.current.find((item) => item.id === targetId) ??
        (shared.deepLinkThreadRef.current?.id === targetId
          ? shared.deepLinkThreadRef.current
          : null) ??
        (activeThread?.id === targetId ? activeThread : undefined);
      const startPatchRev = getSessionModelPatchRev(targetId);
      const startRouteRevs = {
        model: getSessionModelFieldRev(targetId, 'model'),
        providerId: getSessionModelFieldRev(targetId, 'providerId'),
        agentDeviceId: getSessionModelFieldRev(targetId, 'agentDeviceId'),
        agentKind: getSessionModelFieldRev(targetId, 'agentKind'),
      };
      const startEffortRev = getSessionModelFieldRev(targetId, 'effort');
      const startFastModeRev = getSessionModelFieldRev(targetId, 'fastMode');
      const isActiveAtStart = store.getTargetThreadId() === targetId;
      const startThreadIntentRev = bumpThreadModelIntentRev(targetId);
      if (isActiveAtStart) {
        modelIntentRevisionRef.current += 1;
      }
      const pendingIntent =
        modelSwitchIntentsByThreadRef.current.get(targetId) ??
        (isActiveAtStart ? store.getSnapshot().modelSwitchIntent : null);
      const res = await api.switchThreadModel(targetId, payload, {
        current: currentSnapshot,
        pendingIntent,
      });
      const activeTarget = store.getTargetThreadId() === targetId;
      const newerIntentForTarget = getThreadModelIntentRev(targetId) !== startThreadIntentRev;
      if (res.superseded) {
        if (res.intentReconciled && !newerIntentForTarget) {
          modelSwitchIntentsByThreadRef.current.set(targetId, res.intent);
          if (activeTarget) {
            modelIntentRevisionRef.current += 1;
            store.patch({ modelSwitchIntent: res.intent });
          }
        }
        if (res.authoritativeState) {
          applySessionModelFieldsToThread(
            targetId,
            res.authoritativeState as Record<string, unknown>,
            { authoritative: true },
          );
        }
        return res;
      }
      if (!newerIntentForTarget) {
        modelSwitchIntentsByThreadRef.current.set(targetId, res.intent);
        if (activeTarget) {
          modelIntentRevisionRef.current += 1;
          store.patch({ modelSwitchIntent: res.intent });
        }
      }
      const localPatchChanged = getSessionModelPatchRev(targetId) !== startPatchRev;
      const localRoutePatchChanged =
        getSessionModelFieldRev(targetId, 'model') !== startRouteRevs.model ||
        getSessionModelFieldRev(targetId, 'providerId') !== startRouteRevs.providerId ||
        getSessionModelFieldRev(targetId, 'agentDeviceId') !== startRouteRevs.agentDeviceId ||
        getSessionModelFieldRev(targetId, 'agentKind') !== startRouteRevs.agentKind;
      const isModelOrAgentSwitch = res.kind === 'set-model' || res.kind === 'switch-agent';
      const hostAlreadyPatched =
        res.hostPatchedDuringSwitch === true ||
        (isModelOrAgentSwitch ? localRoutePatchChanged : localPatchChanged);
      if (!res.deferred && res.kind !== 'noop') {
        if (res.authoritativeState) {
          applySessionModelFieldsToThread(
            targetId,
            res.authoritativeState as Record<string, unknown>,
            { authoritative: true },
          );
        } else if (!hostAlreadyPatched) {
          applySessionModelFieldsToThread(
            targetId,
            {
              ...(res.kind === 'set-effort'
                ? { effort: payload.effort ?? null }
                : res.kind === 'set-fast-mode'
                  ? { fastMode: payload.fastMode ?? false }
                  : {
                      agentKind:
                        payload.targetAgentKind === 'claude-code' ? 'cc' : payload.targetAgentKind,
                      model: payload.model,
                      providerId: payload.providerId ?? null,
                      ...(res.kind === 'switch-agent' && payload.agentDeviceId !== undefined
                        ? { agentDeviceId: payload.agentDeviceId }
                        : {}),
                      ...(getSessionModelFieldRev(targetId, 'effort') === startEffortRev
                        ? { effort: payload.effort ?? null }
                        : {}),
                      ...(getSessionModelFieldRev(targetId, 'fastMode') === startFastModeRev
                        ? { fastMode: payload.fastMode ?? false }
                        : {}),
                    }),
            },
            { authoritative: true },
          );
        }
      }
      const latestThread =
        (shared.activeThreadRef.current?.id === targetId ? shared.activeThreadRef.current : null) ??
        shared.threadsRef.current.find((item) => item.id === targetId) ??
        (shared.deepLinkThreadRef.current?.id === targetId
          ? shared.deepLinkThreadRef.current
          : null);
      if (isModelOrAgentSwitch && newerIntentForTarget) {
        const latestIntent =
          (activeTarget ? store.getSnapshot().modelSwitchIntent : null) ??
          (modelSwitchIntentsByThreadRef.current.has(targetId)
            ? (modelSwitchIntentsByThreadRef.current.get(targetId) ?? null)
            : null);
        if (latestIntent?.preparation === 'failed') {
          return { ...res, superseded: true, intent: latestIntent };
        }
        if (latestIntent) {
          return {
            ...res,
            hostPatchedDuringSwitch: true,
            authoritativeRoute: {
              model: latestIntent.model,
              providerId: latestIntent.providerId ?? null,
              agentDeviceId:
                latestIntent.agentDeviceId !== undefined
                  ? latestIntent.agentDeviceId
                  : (latestThread?.agentDeviceId ?? null),
              agentKind: latestIntent.targetAgentKind,
            },
          };
        }
        if (res.deferred) {
          const authoritativeRoute = latestThread
            ? {
                model: latestThread.model ?? null,
                providerId: latestThread.providerId ?? null,
                agentDeviceId: latestThread.agentDeviceId ?? null,
                agentKind: latestThread.agentKind ?? null,
              }
            : res.authoritativeRoute;
          return {
            ...res,
            hostPatchedDuringSwitch: true,
            ...(authoritativeRoute ? { authoritativeRoute } : {}),
          };
        }
      }
      if (res.deferred && isModelOrAgentSwitch) {
        if (res.hostPatchedDuringSwitch && res.intent && res.intent.preparation !== 'failed') {
          return {
            ...res,
            authoritativeRoute: {
              model: res.intent.model,
              providerId: res.intent.providerId ?? null,
              agentDeviceId:
                res.intent.agentDeviceId !== undefined
                  ? res.intent.agentDeviceId
                  : (latestThread?.agentDeviceId ?? null),
              agentKind: res.intent.targetAgentKind,
            },
          };
        }
        return res;
      }
      if (!hostAlreadyPatched || !isModelOrAgentSwitch) {
        return res;
      }
      const authoritativeRoute =
        localRoutePatchChanged && latestThread
          ? {
              model: latestThread.model ?? null,
              providerId: latestThread.providerId ?? null,
              agentDeviceId: latestThread.agentDeviceId ?? null,
              agentKind: latestThread.agentKind ?? null,
            }
          : res.authoritativeRoute;
      return {
        ...res,
        hostPatchedDuringSwitch: true,
        ...(authoritativeRoute ? { authoritativeRoute } : {}),
      };
    },
    [
      activeThread,
      applySessionModelFieldsToThread,
      bumpThreadModelIntentRev,
      getSessionModelFieldRev,
      getSessionModelPatchRev,
      getThreadModelIntentRev,
      modelIntentRevisionRef,
      modelSwitchIntentsByThreadRef,
      shared.activeThreadRef,
      shared.deepLinkThreadRef,
      shared.threadsRef,
      store,
    ],
  );

  const handleSend = useCallback(
    async (
      text: string,
      mode: 'send' | 'steer' | 'enqueue',
      attachments?: readonly NaraSerializedAttachment[],
      opts?: { clientId?: string; slashCommandRanges?: readonly SlashCommandRange[] },
    ) => {
      const threadAtSend = activeThread;
      if (!threadAtSend) return;
      const targetId = threadAtSend.id;
      const wasInTurn = store.getSnapshot().inTurn;
      const revBeforeSend = store.liveRevision;
      const archiveRevisionAtSend = unarchiveAfterSend.revisionOf(targetId);
      const scopeAtSend = shared.authScopeKeyRef.current;
      const sessionGenAtSend = shared.authSessionGenRef.current;
      const sameSession = () =>
        shared.authScopeKeyRef.current === scopeAtSend &&
        shared.authSessionGenRef.current === sessionGenAtSend;
      const res = await api.sendMessage(targetId, text, mode, attachments, opts);
      pinArchivedThreadIfViewing(targetId, threadAtSend, sameSession);
      void unarchiveAfterSend.afterSendAccepted(threadAtSend, archiveRevisionAtSend, sameSession);
      const liveEventArrivedDuringSend = store.liveRevision !== revBeforeSend;
      store.liveRevision += 1;
      const accepted = res.inputProjection
        ? store.applyInputProjection(targetId, res.inputProjection)
        : store.getTargetThreadId() === targetId;
      if (accepted) {
        const rejectedOrPaused = Boolean(
          res.inputProjection &&
            (isQueueEffectivelyPaused(res.inputProjection) || res.inputProjection.error),
        );
        if (rejectedOrPaused) {
          clearAwaitingTurnStart();
        } else {
          notificationTrackerRef.current.markRunning(targetId);
          if (!wasInTurn && !store.getSnapshot().inTurn && !liveEventArrivedDuringSend) {
            armAwaitingTurnStart(targetId);
          }
        }
      }
      setTimeout(() => void loadMessagesForThread(targetId, 'post-send', { silent: true }), 600);
    },
    [
      activeThread,
      armAwaitingTurnStart,
      clearAwaitingTurnStart,
      loadMessagesForThread,
      notificationTrackerRef,
      pinArchivedThreadIfViewing,
      shared.authScopeKeyRef,
      shared.authSessionGenRef,
      store,
      unarchiveAfterSend,
    ],
  );

  const handleAbort = useCallback(async () => {
    const thread = activeThread;
    if (!thread) return;
    const targetId = thread.id;
    const pendingBefore = pendingCreationsRef.current[targetId];
    try {
      const res = await api.abortThread(targetId);
      const accepted = res.inputProjection
        ? store.applyInputProjection(targetId, res.inputProjection)
        : store.getTargetThreadId() === targetId;
      if (accepted) {
        store.batch(() => {
          clearAwaitingTurnStart();
          const stillRunning = Boolean(res.inputProjection?.turnInProgress);
          store.patch({ inTurn: stillRunning });
          if (!stillRunning) {
            store.markInputProjectionTurnIdle(targetId);
          }
        });
      }
    } catch (err) {
      const errCode =
        err && typeof err === 'object' ? (err as { code?: unknown }).code : undefined;
      const errMsg = err instanceof Error ? err.message : String(err);
      const isNotFound =
        errCode === 'NOT_FOUND' || /\bnot[\s_-]?found\b|session.*not\s+exist/i.test(errMsg);
      const pendingNow = pendingCreationsRef.current[targetId] ?? pendingBefore;
      if (
        isNotFound &&
        pendingNow &&
        pendingNow.status === 'creating' &&
        !pendingNow.sessionCreated
      ) {
        if (store.getTargetThreadId() === targetId) {
          store.batch(() => {
            clearAwaitingTurnStart();
            store.patch({ inTurn: false });
            store.markInputProjectionTurnIdle(targetId);
          });
        }
        return;
      }
      throw err;
    }
  }, [activeThread, clearAwaitingTurnStart, pendingCreationsRef, store]);

  const handleResumeQueue = useCallback(async () => {
    const thread = activeThread;
    if (!thread) return;
    const targetId = thread.id;
    const revBefore = store.liveRevision;
    const proj = await api.resumeThreadQueue(targetId);
    const liveEventArrived = store.liveRevision !== revBefore;
    const accepted = proj ? store.applyInputProjection(targetId, proj) : false;
    if (
      accepted &&
      proj &&
      !isQueueEffectivelyPaused(proj) &&
      !proj.error &&
      !store.getSnapshot().inTurn &&
      !liveEventArrived
    ) {
      armAwaitingTurnStart(targetId);
    }
    setTimeout(() => void loadMessagesForThread(targetId, 'queue-resume', { silent: true }), 600);
  }, [activeThread, armAwaitingTurnStart, loadMessagesForThread, store]);

  const handleRetryInputError = useCallback(
    async (confirmedRecoveryClientId: string | null, expectedTailRecoveryId?: string) => {
      const thread = activeThread;
      if (!thread) return;
      const targetId = thread.id;
      const revBefore = store.liveRevision;
      const proj = await api.retryThreadInputError(
        targetId,
        confirmedRecoveryClientId,
        expectedTailRecoveryId,
      );
      const liveEventArrived = store.liveRevision !== revBefore;
      const accepted = proj ? store.applyInputProjection(targetId, proj) : false;
      const supersededWhileIdle =
        expectedTailRecoveryId !== undefined &&
        proj !== null &&
        proj.turnInProgress === false &&
        proj.pendingQueue.length === 0 &&
        !proj.hasHiddenQueuedInput;
      if (
        accepted &&
        proj &&
        !supersededWhileIdle &&
        !isQueueEffectivelyPaused(proj) &&
        !proj.error &&
        !store.getSnapshot().inTurn &&
        !liveEventArrived
      ) {
        armAwaitingTurnStart(targetId);
      }
      setTimeout(() => void loadMessagesForThread(targetId, 'input-retry', { silent: true }), 600);
    },
    [activeThread, armAwaitingTurnStart, loadMessagesForThread, store],
  );

  const handleMutateUnsentInput = useCallback(
    async (mutation: UnsentInputMutation) => {
      const threadAtSend = activeThread;
      if (!threadAtSend) return;
      const targetId = threadAtSend.id;
      const archiveRevisionAtSend = unarchiveAfterSend.revisionOf(targetId);
      const scopeAtSend = shared.authScopeKeyRef.current;
      const sessionGenAtSend = shared.authSessionGenRef.current;
      const sameSession = () =>
        shared.authScopeKeyRef.current === scopeAtSend &&
        shared.authSessionGenRef.current === sessionGenAtSend;
      const retryTracking =
        mutation.action === 'retry'
          ? unsentRetryTracker.begin(targetId, mutation, () => {
              pinArchivedThreadIfViewing(targetId, threadAtSend, sameSession);
              void unarchiveAfterSend.afterSendAccepted(
                threadAtSend,
                archiveRevisionAtSend,
                sameSession,
              );
            })
          : null;
      let proj: ThreadInputProjection | null;
      try {
        proj = await api.mutateUnsentInput(targetId, mutation);
      } catch (err) {
        if (!isUncertainDeliveryError(err)) retryTracking?.cancel();
        throw err;
      }
      store.applyInputProjection(targetId, proj);
      retryTracking?.settle(
        proj,
        store.getTargetThreadId() === targetId &&
          store.getSnapshot().messages.some((m) => Boolean(m.id) && m.clientId === mutation.clientId),
      );
    },
    [
      activeThread,
      pinArchivedThreadIfViewing,
      shared.authScopeKeyRef,
      shared.authSessionGenRef,
      store,
      unarchiveAfterSend,
      unsentRetryTracker,
    ],
  );

  const handleResolveInteraction = useCallback(
    async (requestId: string, decision: unknown) => {
      const thread = activeThread;
      if (!thread) return;
      await api.resolveInteraction(thread.executorId, requestId, decision);
      if (shouldOptimisticallyDropInteraction(decision)) {
        store.updatePendingInteractions((prev) => dismissPendingInteraction(prev, requestId));
      }
      scheduleThreadsSync('interaction-resolved', true, [thread.executorId]);
    },
    [activeThread, scheduleThreadsSync, store],
  );

  return {
    handleSetPermissionMode,
    handleSwitchModel,
    handleSend,
    handleAbort,
    handleResumeQueue,
    handleRetryInputError,
    handleClearInputError: sharedInputActions.onClearInputError,
    handleCancelAutoContinue: sharedInputActions.onCancelAutoContinue,
    handleRemoveQueuedInput: sharedInputActions.onRemoveQueuedInput,
    handleMoveQueuedInput: sharedInputActions.onMoveQueuedInput,
    handleMutateUnsentInput,
    handleWithdrawQueuedInput: sharedInputActions.onWithdrawQueuedInput,
    handleGetQueuedInputReceipt: sharedInputActions.onGetQueuedInputReceipt,
    handleSetQueuedInputEditLock: sharedInputActions.onSetQueuedInputEditLock,
    handleSteerQueuedInput: sharedInputActions.onSteerQueuedInput,
    handleResolveInteraction,
  };
}
