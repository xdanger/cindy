import { useCallback, useMemo, type Dispatch, type MutableRefObject, type SetStateAction } from 'react';
import type { UnsentInputMutation } from '@cindy/device-link';
import { isQueueEffectivelyPaused } from '@cindy/maker-shared/queue';
import { api } from '../api';
import type { NaraSerializedAttachment } from '../attachments';
import { isUncertainDeliveryError } from '../net/tabSyncHub';
import type { SharedPermissionMode } from '../permissionMode';
import type { ThreadNotificationTracker } from '../pwa';
import type { ReadReceiptGate } from '../readReceipt';
import type { SlashCommandRange } from '../slashCommands';
import {
  createSharedThreadInputActions,
  dismissPendingInteraction,
  shouldOptimisticallyDropInteraction,
  type ThreadSessionStore,
} from '../threadSessionStore';
import type {
  AuthoritativeThreadModelState,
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

const AUTHORITATIVE_MODEL_STATE_FIELDS = [
  'agentKind',
  'model',
  'providerId',
  'agentDeviceId',
  'effort',
  'fastMode',
] as const;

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
  readReceiptGateRef?: MutableRefObject<ReadReceiptGate>;
  setReadReceiptTick?: Dispatch<SetStateAction<number>>;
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
  readReceiptGateRef,
  setReadReceiptTick,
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
      const startFieldRevs = {
        agentKind: getSessionModelFieldRev(targetId, 'agentKind'),
        model: getSessionModelFieldRev(targetId, 'model'),
        providerId: getSessionModelFieldRev(targetId, 'providerId'),
        agentDeviceId: getSessionModelFieldRev(targetId, 'agentDeviceId'),
        effort: getSessionModelFieldRev(targetId, 'effort'),
        fastMode: getSessionModelFieldRev(targetId, 'fastMode'),
      };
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
      const filterUnchangedAuthoritativeState = (
        state: AuthoritativeThreadModelState,
      ): AuthoritativeThreadModelState | null => {
        const filtered: AuthoritativeThreadModelState = {};
        let hasAny = false;
        for (const field of AUTHORITATIVE_MODEL_STATE_FIELDS) {
          if (!(field in state) || state[field] === undefined) continue;
          if (getSessionModelFieldRev(targetId, field) !== startFieldRevs[field]) {
            continue;
          }
          hasAny = true;
          if (field === 'fastMode') {
            filtered.fastMode = state.fastMode;
          } else {
            filtered[field] = state[field];
          }
        }
        return hasAny ? filtered : null;
      };
      const localRoutePatchChanged =
        getSessionModelFieldRev(targetId, 'model') !== startFieldRevs.model ||
        getSessionModelFieldRev(targetId, 'providerId') !== startFieldRevs.providerId ||
        getSessionModelFieldRev(targetId, 'agentDeviceId') !== startFieldRevs.agentDeviceId ||
        getSessionModelFieldRev(targetId, 'agentKind') !== startFieldRevs.agentKind;
      const readLatestThread = () =>
        (shared.activeThreadRef.current?.id === targetId ? shared.activeThreadRef.current : null) ??
        shared.threadsRef.current.find((item) => item.id === targetId) ??
        (shared.deepLinkThreadRef.current?.id === targetId
          ? shared.deepLinkThreadRef.current
          : null);
      const filteredAuthoritative = res.authoritativeState
        ? filterUnchangedAuthoritativeState(res.authoritativeState)
        : null;
      const sanitizedRes = res.authoritativeState
        ? { ...res, authoritativeState: filteredAuthoritative ?? undefined }
        : res;
      if (sanitizedRes.superseded) {
        if (sanitizedRes.intentReconciled && !newerIntentForTarget) {
          modelSwitchIntentsByThreadRef.current.set(targetId, sanitizedRes.intent);
          if (activeTarget) {
            modelIntentRevisionRef.current += 1;
            store.patch({ modelSwitchIntent: sanitizedRes.intent });
          }
        }
        if (filteredAuthoritative) {
          applySessionModelFieldsToThread(
            targetId,
            filteredAuthoritative as Record<string, unknown>,
            { authoritative: true },
          );
        }
        const latestThread = localRoutePatchChanged ? readLatestThread() : null;
        const authoritativeRoute =
          localRoutePatchChanged && latestThread
            ? {
                model: latestThread.model ?? null,
                providerId: latestThread.providerId ?? null,
                agentDeviceId: latestThread.agentDeviceId ?? null,
                agentKind: latestThread.agentKind ?? null,
              }
            : sanitizedRes.authoritativeRoute;
        return {
          ...sanitizedRes,
          ...(localRoutePatchChanged ? { hostPatchedDuringSwitch: true } : {}),
          ...(authoritativeRoute ? { authoritativeRoute } : {}),
        };
      }
      if (!newerIntentForTarget) {
        modelSwitchIntentsByThreadRef.current.set(targetId, sanitizedRes.intent);
        if (activeTarget) {
          modelIntentRevisionRef.current += 1;
          store.patch({ modelSwitchIntent: sanitizedRes.intent });
        }
      }
      const localPatchChanged = getSessionModelPatchRev(targetId) !== startPatchRev;
      const isModelOrAgentSwitch =
        sanitizedRes.kind === 'set-model' || sanitizedRes.kind === 'switch-agent';
      const hostAlreadyPatched =
        sanitizedRes.hostPatchedDuringSwitch === true ||
        (isModelOrAgentSwitch ? localRoutePatchChanged : localPatchChanged);
      if (!sanitizedRes.deferred && sanitizedRes.kind !== 'noop') {
        if (res.authoritativeState) {
          if (filteredAuthoritative) {
            applySessionModelFieldsToThread(
              targetId,
              filteredAuthoritative as Record<string, unknown>,
              { authoritative: true },
            );
          }
        } else if (!hostAlreadyPatched) {
          applySessionModelFieldsToThread(
            targetId,
            {
              ...(sanitizedRes.kind === 'set-effort'
                ? { effort: payload.effort ?? null }
                : sanitizedRes.kind === 'set-fast-mode'
                  ? { fastMode: payload.fastMode ?? false }
                  : {
                      agentKind:
                        payload.targetAgentKind === 'claude-code' ? 'cc' : payload.targetAgentKind,
                      model: payload.model,
                      providerId: payload.providerId ?? null,
                      ...(sanitizedRes.kind === 'switch-agent' && payload.agentDeviceId !== undefined
                        ? { agentDeviceId: payload.agentDeviceId }
                        : {}),
                      ...(getSessionModelFieldRev(targetId, 'effort') === startFieldRevs.effort
                        ? { effort: payload.effort ?? null }
                        : {}),
                      ...(getSessionModelFieldRev(targetId, 'fastMode') === startFieldRevs.fastMode
                        ? { fastMode: payload.fastMode ?? false }
                        : {}),
                    }),
            },
            { authoritative: true },
          );
        }
      }
      const latestThread = readLatestThread();
      if (isModelOrAgentSwitch && newerIntentForTarget) {
        const latestIntent =
          (activeTarget ? store.getSnapshot().modelSwitchIntent : null) ??
          (modelSwitchIntentsByThreadRef.current.has(targetId)
            ? (modelSwitchIntentsByThreadRef.current.get(targetId) ?? null)
            : null);
        if (latestIntent?.preparation === 'failed') {
          return { ...sanitizedRes, superseded: true, intent: latestIntent };
        }
        if (latestIntent) {
          return {
            ...sanitizedRes,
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
        if (sanitizedRes.deferred) {
          const authoritativeRoute = latestThread
            ? {
                model: latestThread.model ?? null,
                providerId: latestThread.providerId ?? null,
                agentDeviceId: latestThread.agentDeviceId ?? null,
                agentKind: latestThread.agentKind ?? null,
              }
            : sanitizedRes.authoritativeRoute;
          return {
            ...sanitizedRes,
            hostPatchedDuringSwitch: true,
            ...(authoritativeRoute ? { authoritativeRoute } : {}),
          };
        }
      }
      if (sanitizedRes.deferred && isModelOrAgentSwitch) {
        if (
          sanitizedRes.hostPatchedDuringSwitch &&
          sanitizedRes.intent &&
          sanitizedRes.intent.preparation !== 'failed'
        ) {
          return {
            ...sanitizedRes,
            authoritativeRoute: {
              model: sanitizedRes.intent.model,
              providerId: sanitizedRes.intent.providerId ?? null,
              agentDeviceId:
                sanitizedRes.intent.agentDeviceId !== undefined
                  ? sanitizedRes.intent.agentDeviceId
                  : (latestThread?.agentDeviceId ?? null),
              agentKind: sanitizedRes.intent.targetAgentKind,
            },
          };
        }
        return sanitizedRes;
      }
      if (!hostAlreadyPatched || !isModelOrAgentSwitch) {
        return sanitizedRes;
      }
      const authoritativeRoute =
        localRoutePatchChanged && latestThread
          ? {
              model: latestThread.model ?? null,
              providerId: latestThread.providerId ?? null,
              agentDeviceId: latestThread.agentDeviceId ?? null,
              agentKind: latestThread.agentKind ?? null,
            }
          : sanitizedRes.authoritativeRoute;
      return {
        ...sanitizedRes,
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
      const sameTarget = store.getTargetThreadId() === targetId;
      const accepted = res.inputProjection
        ? store.applyInputProjection(targetId, res.inputProjection)
        : sameTarget;
      const effectiveProjection = sameTarget
        ? (store.getSnapshot().inputProjection ?? res.inputProjection ?? null)
        : (res.inputProjection ?? null);
      const rejectedOrPaused = Boolean(
        effectiveProjection &&
          (isQueueEffectivelyPaused(effectiveProjection) || effectiveProjection.error),
      );
      if (sameTarget && !rejectedOrPaused) {
        if (readReceiptGateRef?.current.releaseManualUnreadHold(targetId, { oweIfAttention: true })) {
          setReadReceiptTick?.((n) => n + 1);
        }
      }
      if (accepted) {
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
      readReceiptGateRef,
      setReadReceiptTick,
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
