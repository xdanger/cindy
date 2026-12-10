import { useCallback, useMemo, type MutableRefObject } from 'react';
import type { UnsentInputMutation } from '@cindy/device-link';
import { isQueueEffectivelyPaused } from '@cindy/maker-shared/queue';
import { api } from '../api';
import type { NaraSerializedAttachment } from '../attachments';
import { isUncertainDeliveryError } from '../net/tabSyncHub';
import type { PendingThreadCreation } from '../pendingThreadCreation';
import type { SharedPermissionMode } from '../permissionMode';
import type { ThreadNotificationTracker } from '../pwa';
import type { SlashCommandRange } from '../slashCommands';
import {
  createSharedThreadInputActions,
  dismissPendingInteraction,
  shouldOptimisticallyDropInteraction,
  type SessionModelField,
  type ThreadSessionStore,
} from '../threadSessionStore';
import type {
  SwitchThreadModelPayload,
  ThreadInputProjection,
  ThreadModelSwitchIntent,
  UnifiedThread,
} from '../types';
import type { createUnarchiveAfterSend } from '../unarchiveAfterSend';
import type { createUnsentRetryTracker } from '../unsentRetryTracker';
import type { AppSharedState } from './types';

export interface UseActiveThreadCommandsParams {
  activeThread: UnifiedThread | null;
  store: ThreadSessionStore;
  shared: AppSharedState;
  getSessionModelPatchRev: (threadId: string) => number;
  getSessionModelFieldRev: (threadId: string, field: SessionModelField) => number;
  applySessionModelFieldsToThread: (
    targetThreadId: string,
    rawPatch: Record<string, unknown> | null | undefined,
    opts?: { authoritative?: boolean; readStartedAtRev?: number; freshRead?: true },
  ) => void;
  modelSwitchIntentsByThreadRef: MutableRefObject<Map<string, ThreadModelSwitchIntent | null>>;
  modelIntentRevisionRef: MutableRefObject<number>;
  pendingCreationsRef: MutableRefObject<Record<string, PendingThreadCreation>>;
  notificationTrackerRef: MutableRefObject<ThreadNotificationTracker>;
  unarchiveAfterSend: ReturnType<typeof createUnarchiveAfterSend>;
  unsentRetryTracker: ReturnType<typeof createUnsentRetryTracker>;
  findLatestThread: (threadId: string) => UnifiedThread | null;
  clearAwaitingTurnStart: () => void;
  armAwaitingTurnStart: (threadId: string) => void;
  loadMessagesForThread: (
    threadId: string,
    reason?: string,
    opts?: { silent?: boolean; forceReplace?: boolean },
  ) => Promise<void>;
  scheduleThreadsSync: (
    reason: string,
    immediate?: boolean,
    onlyRunnerIds?: readonly string[] | null,
  ) => void;
}

export function useActiveThreadCommands({
  activeThread,
  store,
  shared,
  getSessionModelPatchRev,
  getSessionModelFieldRev,
  applySessionModelFieldsToThread,
  modelSwitchIntentsByThreadRef,
  modelIntentRevisionRef,
  pendingCreationsRef,
  notificationTrackerRef,
  unarchiveAfterSend,
  unsentRetryTracker,
  findLatestThread,
  clearAwaitingTurnStart,
  armAwaitingTurnStart,
  loadMessagesForThread,
  scheduleThreadsSync,
}: UseActiveThreadCommandsParams) {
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
      const isActiveAtStart = store.getTargetThreadId() === targetId;
      const startIntentRev = isActiveAtStart
        ? ++modelIntentRevisionRef.current
        : modelIntentRevisionRef.current;
      const pendingIntent =
        modelSwitchIntentsByThreadRef.current.get(targetId) ??
        (isActiveAtStart ? store.getSnapshot().modelSwitchIntent : null);
      const res = await api.switchThreadModel(targetId, payload, {
        current: currentSnapshot,
        pendingIntent,
      });
      if (res.superseded) {
        return res;
      }
      modelSwitchIntentsByThreadRef.current.set(targetId, res.intent);
      if (
        store.getTargetThreadId() === targetId &&
        (!isActiveAtStart || modelIntentRevisionRef.current === startIntentRev)
      ) {
        store.patch({ modelSwitchIntent: res.intent });
      }
      const hostAlreadyPatched =
        res.hostPatchedDuringSwitch === true ||
        getSessionModelPatchRev(targetId) !== startPatchRev;
      if (!res.deferred && res.kind !== 'noop' && !hostAlreadyPatched) {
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
                    effort: payload.effort ?? null,
                    fastMode: payload.fastMode ?? false,
                  }),
          },
          { authoritative: true },
        );
      }
      return res;
    },
    [
      activeThread,
      applySessionModelFieldsToThread,
      getSessionModelPatchRev,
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
    async (confirmedRecoveryClientId: string | null) => {
      const thread = activeThread;
      if (!thread) return;
      const targetId = thread.id;
      const revBefore = store.liveRevision;
      const proj = await api.retryThreadInputError(targetId, confirmedRecoveryClientId);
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
