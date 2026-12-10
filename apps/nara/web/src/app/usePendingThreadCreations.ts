import {
  useCallback,
  useRef,
  useState,
  type MutableRefObject,
} from 'react';
import { api } from '../api';
import type { MessageKey } from '../i18n';
import { randomUuid } from '../net/browserCrypto';
import { isUncertainDeliveryError } from '../net/tabSyncHub';
import {
  buildOptimisticThread,
  buildOptimisticUserMessage,
  type NewThreadDraftRestore,
  type NewThreadDraftSubmission,
  type PendingThreadCreation,
} from '../pendingThreadCreation';
import type { ThreadNotificationTracker } from '../pwa';
import type { NaraRoute } from '../router';
import { EMPTY_STREAMING } from '../streamingReconcile';
import { makeThreadKey, parseThreadKey } from '../threadKey';
import type { ThreadSessionStore } from '../threadSessionStore';
import type { UnifiedThread } from '../types';
import { NewThreadModal, synthesizeDeepLinkThread } from './lazyViews';
import type { AppSharedState } from './types';
import type { ReconciledDirectorySnapshot } from './useThreadsAndSchedulesSync';

export function usePendingCreationsState(shared: AppSharedState) {
  const [newThreadOpen, setNewThreadOpen] = useState(false);
  const [newThreadModalMounted, setNewThreadModalMounted] = useState(false);
  if (newThreadOpen && !newThreadModalMounted) {
    setNewThreadModalMounted(true);
  } else if (!newThreadOpen && newThreadModalMounted && !NewThreadModal.isLoaded()) {
    setNewThreadModalMounted(false);
  }
  const [newThreadExecutorId, setNewThreadExecutorId] = useState<string | null>(null);
  const [newThreadWorkingDir, setNewThreadWorkingDir] = useState<string | null>(null);
  const [newThreadRestoreDraft, setNewThreadRestoreDraft] = useState<NewThreadDraftRestore | null>(
    null,
  );
  const restoreDraftNonceRef = useRef(1);
  const newThreadOpenRef = useRef(newThreadOpen);
  newThreadOpenRef.current = newThreadOpen;

  const [pendingCreationsById, setPendingCreationsById] = useState<
    Record<string, PendingThreadCreation>
  >({});
  const pendingCreationsRef = useRef<Record<string, PendingThreadCreation>>({});
  pendingCreationsRef.current = pendingCreationsById;

  const updatePendingCreations = useCallback(
    (
      updater: (
        prev: Record<string, PendingThreadCreation>,
      ) => Record<string, PendingThreadCreation>,
    ) => {
      const prev = pendingCreationsRef.current;
      const next = updater(prev);
      pendingCreationsRef.current = next;
      setPendingCreationsById(next);
      const patch: Record<string, PendingThreadCreation | null> = {};
      for (const id of Object.keys(prev)) {
        if (!(id in next)) patch[id] = null;
      }
      for (const [id, entry] of Object.entries(next)) {
        if (prev[id] !== entry) patch[id] = entry;
      }
      api.publishPendingCreationsPatch(patch);
    },
    [],
  );

  const settleRetainedCreation = useCallback(
    (threadId: string, pending: PendingThreadCreation) => {
      updatePendingCreations((prev) => {
        if (prev[threadId] !== pending) return prev;
        const next = { ...prev };
        delete next[threadId];
        return next;
      });
      if (shared.statusModeRef.current === 'active') {
        shared.setThreads((prev) => {
          if (prev.some((item) => item.id === threadId)) return prev;
          const next = [{ ...pending.optimisticThread, running: false }, ...prev];
          shared.threadsRef.current = next;
          return next;
        });
      }
    },
    [shared, updatePendingCreations],
  );

  return {
    newThreadOpen,
    setNewThreadOpen,
    newThreadOpenRef,
    newThreadModalMounted,
    newThreadExecutorId,
    setNewThreadExecutorId,
    newThreadWorkingDir,
    setNewThreadWorkingDir,
    newThreadRestoreDraft,
    setNewThreadRestoreDraft,
    restoreDraftNonceRef,
    pendingCreationsById,
    setPendingCreationsById,
    pendingCreationsRef,
    updatePendingCreations,
    settleRetainedCreation,
  };
}

export interface UsePendingThreadCreationsParams {
  shared: AppSharedState;
  store: ThreadSessionStore;
  state: ReturnType<typeof usePendingCreationsState>;
  t: (key: MessageKey, params?: Record<string, string | number>) => string;
  messageLoadSeqRef: MutableRefObject<number>;
  threadOpenEpochRef: MutableRefObject<number>;
  pendingSubscribeThreadIdRef: MutableRefObject<string | null>;
  subscribedThreadIdRef: MutableRefObject<string | null>;
  notificationTrackerRef: MutableRefObject<ThreadNotificationTracker>;
  resetOlderMessagesState: (nextHasMore?: boolean, nextClearedAt?: number | null) => void;
  resetInputProjection: () => void;
  subscribeActiveThread: (threadId: string, prevSubId?: string | null) => Promise<void>;
  loadMessagesForThread: (
    threadId: string,
    reason?: string,
    opts?: { silent?: boolean; forceReplace?: boolean },
  ) => Promise<void>;
  openThread: (thread: UnifiedThread, targetNav?: 'buddy' | 'threads') => Promise<void>;
  leaveActiveThread: (targetThreadId: string, buddyFallback?: UnifiedThread | null) => void;
  scheduleThreadsSync: (
    reason: string,
    immediate?: boolean,
    onlyRunnerIds?: readonly string[] | null,
  ) => void;
  applyFullRunnerDirectorySnapshot: (
    res: ReconciledDirectorySnapshot,
    syncOnlineEpoch: number,
    syncPresenceEpoch: number,
  ) => void;
  navigate: (route: NaraRoute, replace?: boolean) => void;
}

export function usePendingThreadCreations({
  shared,
  store,
  state,
  t,
  messageLoadSeqRef,
  threadOpenEpochRef,
  pendingSubscribeThreadIdRef,
  subscribedThreadIdRef,
  notificationTrackerRef,
  resetOlderMessagesState,
  resetInputProjection,
  subscribeActiveThread,
  loadMessagesForThread,
  openThread,
  leaveActiveThread,
  scheduleThreadsSync,
  applyFullRunnerDirectorySnapshot,
  navigate,
}: UsePendingThreadCreationsParams) {
  const {
    pendingCreationsRef,
    updatePendingCreations,
    restoreDraftNonceRef,
    setNewThreadExecutorId,
    setNewThreadWorkingDir,
    setNewThreadRestoreDraft,
    setNewThreadOpen,
  } = state;

  const runPendingThreadCreation = useCallback(
    async (threadId: string) => {
      const startScope = shared.authScopeKeyRef.current;
      const entry = pendingCreationsRef.current[threadId];
      if (!entry) return;
      const isSamePending = () =>
        shared.authScopeKeyRef.current === startScope &&
        pendingCreationsRef.current[threadId]?.clientId === entry.clientId;

      updatePendingCreations((prev) => {
        const cur = prev[threadId];
        if (!cur) return prev;
        return {
          ...prev,
          [threadId]: {
            ...cur,
            status: cur.sessionCreated ? 'sending' : 'creating',
            error: null,
          },
        };
      });
      if (store.getTargetThreadId() === threadId && entry.optimisticMessage) {
        store.patch({ inTurn: true });
      }

      try {
        let resolvedThreadId = threadId;
        if (entry.sessionCreated) {
          if (entry.optimisticMessage) {
            await api.sendMessage(
              threadId,
              entry.payload.prompt ?? '',
              'send',
              entry.payload.attachments ?? [],
              {
                clientId: entry.clientId,
                ...(entry.payload.slashCommandRanges
                  ? { slashCommandRanges: entry.payload.slashCommandRanges }
                  : {}),
              },
            );
          }
        } else {
          const res = await api.createThread({
            ...entry.payload,
            sessionId: entry.sessionId,
            ...(entry.optimisticMessage ? { clientId: entry.clientId } : {}),
          });
          if (res.threadId && res.threadId !== threadId) {
            resolvedThreadId = res.threadId;
          }
        }
        if (shared.authScopeKeyRef.current !== startScope) return;
        const stillPending = pendingCreationsRef.current[threadId]?.clientId === entry.clientId;
        if (!stillPending) {
          if (store.getTargetThreadId() === resolvedThreadId) {
            if (
              subscribedThreadIdRef.current !== resolvedThreadId &&
              shared.controllerStatusRef.current === 'online'
            ) {
              void subscribeActiveThread(resolvedThreadId, subscribedThreadIdRef.current);
            }
          } else if (
            entry.optimisticMessage &&
            subscribedThreadIdRef.current !== resolvedThreadId &&
            shared.controllerStatusRef.current === 'online'
          ) {
            void api.unsubscribeThread(resolvedThreadId).catch(() => undefined);
          }
          return;
        }

        const finalizedThread: UnifiedThread = {
          ...entry.optimisticThread,
          id: resolvedThreadId,
          sessionId:
            resolvedThreadId === threadId
              ? entry.sessionId
              : parseThreadKey(resolvedThreadId)?.sessionId ?? entry.sessionId,
          running: Boolean(entry.optimisticMessage),
        };
        if (shared.statusModeRef.current === 'active') {
          shared.setThreads((prev) => {
            if (prev.some((item) => item.id === finalizedThread.id)) return prev;
            const next = [finalizedThread, ...prev];
            shared.threadsRef.current = next;
            return next;
          });
        }
        updatePendingCreations((prev) => {
          if (!prev[threadId]) return prev;
          const next = { ...prev };
          delete next[threadId];
          return next;
        });

        if (store.getTargetThreadId() === threadId) {
          if (resolvedThreadId !== threadId) {
            store.setThreadId(resolvedThreadId);
            navigate(
              { kind: 'threads', statusMode: 'active', threadId: resolvedThreadId },
              true,
            );
          }
          if (shared.controllerStatusRef.current === 'online') {
            void subscribeActiveThread(resolvedThreadId, subscribedThreadIdRef.current);
          }
          setTimeout(
            () => void loadMessagesForThread(resolvedThreadId, 'post-send', { silent: true }),
            500,
          );
        } else if (
          entry.optimisticMessage &&
          subscribedThreadIdRef.current !== resolvedThreadId &&
          shared.controllerStatusRef.current === 'online'
        ) {
          void api.unsubscribeThread(resolvedThreadId).catch(() => undefined);
        }
        scheduleThreadsSync('thread-created', true, [finalizedThread.executorId]);
      } catch (err) {
        if (shared.authScopeKeyRef.current !== startScope) return;
        const createdThread =
          err && typeof err === 'object'
            ? (err as { createdThread?: { threadId: string; executorId: string; sessionId: string } })
                .createdThread
            : undefined;
        const actualThreadId = createdThread?.threadId || threadId;
        if (!isSamePending()) {
          if (
            createdThread &&
            store.getTargetThreadId() !== actualThreadId &&
            subscribedThreadIdRef.current !== actualThreadId &&
            shared.controllerStatusRef.current === 'online'
          ) {
            void api.unsubscribeThread(actualThreadId).catch(() => undefined);
          } else if (
            (createdThread || entry.sessionCreated) &&
            store.getTargetThreadId() === actualThreadId &&
            subscribedThreadIdRef.current !== actualThreadId &&
            shared.controllerStatusRef.current === 'online'
          ) {
            void subscribeActiveThread(actualThreadId, subscribedThreadIdRef.current);
          }
          return;
        }
        const msg = err instanceof Error ? err.message : String(err);
        const isCancelledByStop = Boolean(
          err && typeof err === 'object' && (err as { code?: unknown }).code === 'CANCELLED_BY_STOP',
        );
        const isUncertainTimeout = isUncertainDeliveryError(err);
        const sessionCreated = entry.sessionCreated || Boolean(createdThread);

        if (isCancelledByStop) {
          updatePendingCreations((prev) => {
            if (!prev[threadId]) return prev;
            const next = { ...prev };
            delete next[threadId];
            return next;
          });
          if (!entry.uncertainTimeout && entry.payload.attachments?.length) {
            for (const att of entry.payload.attachments) {
              void api.discardUploadedAttachment(att);
            }
          }
          if (sessionCreated) {
            const stoppedThread: UnifiedThread = {
              ...entry.optimisticThread,
              id: actualThreadId,
              sessionId: createdThread?.sessionId || entry.sessionId,
              running: false,
            };
            if (shared.statusModeRef.current === 'active') {
              shared.setThreads((prev) => {
                if (prev.some((item) => item.id === stoppedThread.id)) return prev;
                const next = [stoppedThread, ...prev];
                shared.threadsRef.current = next;
                return next;
              });
            }
            if (store.getTargetThreadId() === threadId) {
              if (actualThreadId !== threadId) {
                store.setThreadId(actualThreadId);
                navigate({ kind: 'threads', statusMode: 'active', threadId: actualThreadId }, true);
              }
              store.batch(() => {
                store.updateMessages((prev) =>
                  prev.filter((m) => m.clientId !== entry.clientId || Boolean(m.id)),
                );
                store.patch({ inTurn: false });
              });
              if (shared.controllerStatusRef.current === 'online') {
                void subscribeActiveThread(actualThreadId, subscribedThreadIdRef.current);
              }
            } else if (
              subscribedThreadIdRef.current !== actualThreadId &&
              shared.controllerStatusRef.current === 'online'
            ) {
              void api.unsubscribeThread(actualThreadId).catch(() => undefined);
            }
            scheduleThreadsSync('thread-created-stopped', true, [
              createdThread?.executorId || entry.optimisticThread.executorId,
            ]);
          } else {
            if (store.getTargetThreadId() === threadId) {
              store.patch({ inTurn: false });
            }
            leaveActiveThread(threadId, null);
          }
          return;
        }

        updatePendingCreations((prev) => {
          const cur = prev[threadId];
          if (!cur) return prev;
          const next = { ...prev };
          if (actualThreadId !== threadId) {
            delete next[threadId];
          }
          next[actualThreadId] = {
            ...cur,
            threadId: actualThreadId,
            sessionId: createdThread?.sessionId || cur.sessionId,
            optimisticThread: {
              ...cur.optimisticThread,
              id: actualThreadId,
              sessionId: createdThread?.sessionId || cur.sessionId,
              running: false,
            },
            status: 'error',
            sessionCreated,
            uncertainTimeout: cur.uncertainTimeout || isUncertainTimeout,
            error: msg,
          };
          return next;
        });
        if (store.getTargetThreadId() === threadId) {
          if (actualThreadId !== threadId) {
            store.setThreadId(actualThreadId);
            navigate({ kind: 'threads', statusMode: 'active', threadId: actualThreadId }, true);
          }
          store.patch({ inTurn: false });
          if (
            sessionCreated &&
            subscribedThreadIdRef.current !== actualThreadId &&
            shared.controllerStatusRef.current === 'online'
          ) {
            void subscribeActiveThread(actualThreadId, subscribedThreadIdRef.current);
          }
        } else if (
          sessionCreated &&
          subscribedThreadIdRef.current !== actualThreadId &&
          shared.controllerStatusRef.current === 'online'
        ) {
          void api.unsubscribeThread(actualThreadId).catch(() => undefined);
        }
        if (sessionCreated) {
          scheduleThreadsSync('thread-created-partial', true, [
            createdThread?.executorId || entry.optimisticThread.executorId,
          ]);
        }
      }
    },
    [
      leaveActiveThread,
      loadMessagesForThread,
      navigate,
      pendingCreationsRef,
      scheduleThreadsSync,
      shared,
      store,
      subscribeActiveThread,
      subscribedThreadIdRef,
      updatePendingCreations,
    ],
  );

  const handleSubmitNewThreadDraft = useCallback(
    (draft: NewThreadDraftSubmission) => {
      const now = Date.now();
      const sessionId = randomUuid();
      const threadId = makeThreadKey(draft.executorId, sessionId);
      const clientId = draft.clientId?.trim() || randomUuid();
      const { runnerName, projectName, modelSelection, draftFiles, ...payload } = draft;
      const optimisticThread = buildOptimisticThread({
        threadId,
        sessionId,
        executorId: draft.executorId,
        executorName: runnerName,
        workingDir: draft.workingDir,
        projectName,
        agentKind: draft.agentKind,
        model: draft.model,
        providerId: draft.providerId,
        agentDeviceId: draft.agentDeviceId,
        effort: draft.effort,
        fastMode: draft.fastMode,
        permissionMode: draft.permissionMode ?? null,
        prompt: draft.prompt,
        attachments: draft.attachments,
        slashCommandRanges: draft.slashCommandRanges,
        fallbackTitle: t('newThread.title'),
        now,
      });
      const optimisticMessage = buildOptimisticUserMessage({
        clientId,
        prompt: draft.prompt,
        attachments: draft.attachments,
        slashCommandRanges: draft.slashCommandRanges,
        now,
      });
      const entry: PendingThreadCreation = {
        threadId,
        executorId: draft.executorId,
        sessionId,
        clientId,
        payload,
        modelSelection,
        draftFiles,
        optimisticThread,
        optimisticMessage,
        status: 'creating',
        sessionCreated: false,
        uncertainTimeout: false,
        error: null,
        createdAt: now,
      };

      updatePendingCreations((prev) => ({ ...prev, [threadId]: entry }));

      const prevId = store.getTargetThreadId();
      if (prevId && prevId !== threadId) {
        void api.flushCache();
        const prevSub = subscribedThreadIdRef.current;
        if (prevSub && prevSub !== threadId) {
          subscribedThreadIdRef.current = null;
          void api.unsubscribeThread(prevSub).catch(() => undefined);
        }
      }
      shared.setStatusMode('active');
      shared.statusModeRef.current = 'active';
      store.liveRevision += 1;
      threadOpenEpochRef.current += 1;
      messageLoadSeqRef.current += 1;
      pendingSubscribeThreadIdRef.current = null;
      shared.setDeepLinkUnavailableId(null);
      const initialMsgs = optimisticMessage ? [optimisticMessage] : [];
      store.batch(() => {
        store.setThreadId(threadId);
        resetOlderMessagesState(false, null);
        resetInputProjection();
        store.patch({
          messages: initialMsgs,
          pendingInteractions: [],
          streaming: EMPTY_STREAMING,
          inTurn: Boolean(optimisticMessage),
          loadingMessages: false,
        });
      });
      if (optimisticMessage) {
        notificationTrackerRef.current.markRunning(threadId);
      }
      navigate({ kind: 'threads', statusMode: 'active', threadId });

      void runPendingThreadCreation(threadId);
    },
    [
      messageLoadSeqRef,
      navigate,
      notificationTrackerRef,
      pendingSubscribeThreadIdRef,
      resetInputProjection,
      resetOlderMessagesState,
      runPendingThreadCreation,
      shared,
      store,
      subscribedThreadIdRef,
      t,
      threadOpenEpochRef,
      updatePendingCreations,
    ],
  );

  const handleEditPendingCreation = useCallback(
    (threadId: string) => {
      const entry = pendingCreationsRef.current[threadId];
      if (!entry) return;
      updatePendingCreations((prev) => {
        if (!prev[threadId]) return prev;
        const next = { ...prev };
        delete next[threadId];
        return next;
      });
      if (!entry.sessionCreated) {
        leaveActiveThread(threadId, null);
      } else if (store.getTargetThreadId() === threadId) {
        store.updateMessages((prev) =>
          prev.filter((m) => m.clientId !== entry.clientId || Boolean(m.id)),
        );
      }
      restoreDraftNonceRef.current += 1;
      setNewThreadExecutorId(entry.executorId);
      setNewThreadWorkingDir(null);
      setNewThreadRestoreDraft({
        nonce: restoreDraftNonceRef.current,
        executorId: entry.executorId,
        workingDir: entry.payload.workingDir,
        prompt: entry.payload.prompt,
        modelSelection: entry.modelSelection,
        permissionMode: entry.payload.permissionMode ?? null,
        attachments: entry.draftFiles,
        keepProtected: entry.uncertainTimeout,
        error: entry.error,
      });
      setNewThreadOpen(true);
    },
    [
      leaveActiveThread,
      pendingCreationsRef,
      restoreDraftNonceRef,
      setNewThreadExecutorId,
      setNewThreadOpen,
      setNewThreadRestoreDraft,
      setNewThreadWorkingDir,
      store,
      updatePendingCreations,
    ],
  );

  const handleDismissPendingCreation = useCallback(
    (threadId: string) => {
      const entry = pendingCreationsRef.current[threadId];
      if (!entry) return;
      updatePendingCreations((prev) => {
        if (!prev[threadId]) return prev;
        const next = { ...prev };
        delete next[threadId];
        return next;
      });
      if (!entry.uncertainTimeout && entry.payload.attachments?.length) {
        for (const att of entry.payload.attachments) {
          void api.discardUploadedAttachment(att);
        }
      }
      if (!entry.sessionCreated) {
        leaveActiveThread(threadId, null);
      } else if (store.getTargetThreadId() === threadId) {
        store.updateMessages((prev) =>
          prev.filter((m) => m.clientId !== entry.clientId || Boolean(m.id)),
        );
      }
    },
    [leaveActiveThread, pendingCreationsRef, store, updatePendingCreations],
  );

  const handleThreadCreated = useCallback(
    async (
      res: { threadId: string; executorId: string; sessionId: string },
      originAuthScope?: string,
      originAuthSessionGen?: number,
    ) => {
      const startAuthScope = originAuthScope ?? shared.authScopeKeyRef.current;
      const startAuthSessionGen = originAuthSessionGen ?? shared.authSessionGenRef.current;
      if (
        shared.authSessionGenRef.current !== startAuthSessionGen ||
        shared.authScopeKeyRef.current !== startAuthScope ||
        !shared.authRef.current?.authenticated
      ) {
        return;
      }
      shared.setStatusMode('active');
      const syncOnlineEpoch = shared.onlineEpochRef.current;
      const syncPresenceEpoch = shared.presenceEpochRef.current;
      const refreshed = await api.listThreads('active', 80).catch(() => null);
      if (
        refreshed?.cancelledByScopeReset ||
        shared.authSessionGenRef.current !== startAuthSessionGen ||
        shared.authScopeKeyRef.current !== startAuthScope ||
        !shared.authRef.current?.authenticated
      ) {
        return;
      }
      if (refreshed && !refreshed.cancelled) {
        shared.setThreads(refreshed.threads);
        applyFullRunnerDirectorySnapshot(refreshed, syncOnlineEpoch, syncPresenceEpoch);
        const created = refreshed.threads.find((th) => th.id === res.threadId);
        if (created) {
          await openThread(created, 'threads');
          return;
        }
      }
      const fallback = synthesizeDeepLinkThread(
        res.threadId,
        null,
        refreshed?.runners ?? shared.runnersRef.current,
      );
      if (fallback) {
        shared.setDeepLinkThread(fallback);
        await openThread(fallback, 'threads');
      } else {
        navigate({ kind: 'threads', statusMode: 'active', threadId: res.threadId });
      }
    },
    [applyFullRunnerDirectorySnapshot, navigate, openThread, shared],
  );

  return {
    runPendingThreadCreation,
    handleSubmitNewThreadDraft,
    handleEditPendingCreation,
    handleDismissPendingCreation,
    handleThreadCreated,
  };
}
