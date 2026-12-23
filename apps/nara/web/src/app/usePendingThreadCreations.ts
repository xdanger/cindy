import {
  useCallback,
  useRef,
  useState,
  type MutableRefObject,
} from 'react';
import { api } from '../api';
import type { StashedDraftAttachment } from '../composerState';
import type { MessageKey } from '../i18n';
import { randomUuid } from '../net/browserCrypto';
import { isUncertainDeliveryError } from '../net/tabSyncHub';
import {
  buildOptimisticThread,
  buildOptimisticUserMessage,
  resendFirstMessage,
  upsertPushedMessage,
  withoutFirstMessage,
  type NewThreadDraftRestore,
  type NewThreadDraftSubmission,
  type PendingThreadCreation,
} from '../pendingThreadCreation';
import {
  dropOutboxFiles,
  isLocalAttachment,
  listOutbox,
  moveOutbox,
  outboxFiles,
  putOutboxEntry,
  type OutboxEntry,
} from '../outbox';
import {
  ifConversationIdle,
  isLinkError,
  kickOutbox,
  outboxNotReady,
  readFilesToRestore,
  withConversationLock,
  withdrawOutboxEntry,
} from '../outboxRunner';
import {
  readStoredCreations,
  settledStoredCreations,
  storeCreationsPatch,
} from '../pendingCreationStore';
import type { ThreadNotificationTracker } from '../pwa';
import { extractCacheScope } from '../scopedStorage';
import type { SlashCommandRange } from '../slashCommands';
import { EMPTY_STREAMING } from '../streamingReconcile';
import { makeThreadKey, parseThreadKey } from '../threadKey';
import type { ThreadSessionStore } from '../threadSessionStore';
import type { UnifiedThread } from '../types';
import { NewThreadModal, synthesizeDeepLinkThread } from './lazyViews';
import type { AppSharedState } from './types';
import type { useActiveThreadSession } from './useActiveThreadSession';
import type { useAppRouting, useRouteThreadReconciliation } from './useAppRouting';
import type { useThreadsAndSchedulesSync } from './useThreadsAndSchedulesSync';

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
      storeCreationsPatch(shared.authScopeKeyRef.current, patch);
      api.publishPendingCreationsPatch(patch);
    },
    [shared],
  );

  const waitWithFirstMessage = useCallback(
    (threadId: string, outcome: { uncertain: boolean; sessionCreated: boolean }): boolean => {
      const scope = extractCacheScope(shared.authScopeKeyRef.current);
      const creation = pendingCreationsRef.current[threadId];
      if (!scope || !creation?.optimisticMessage) return false;
      const { payload, draftFiles, clientId, createdAt, executorId } = creation;
      updatePendingCreations((prev) => ({
        ...prev,
        [threadId]: {
          ...creation,
          payload: withoutFirstMessage(payload),
          draftFiles: undefined,
          optimisticMessage: null,
          status: 'waiting',
          sessionCreated: outcome.sessionCreated,
          uncertainTimeout: false,
          error: null,
        },
      }));
      putOutboxEntry(
        scope,
        threadId,
        {
          clientId,
          state: 'waiting',
          createdAt,
          text: payload.prompt ?? '',
          attachments: [...(payload.attachments ?? [])],
          deviceId: executorId,
          reason: '',
          ...(outcome.uncertain ? { uncertain: true } : {}),
        },
        { first: true, files: draftFiles?.map(({ file, uploaded }) => ({ file, uploaded })) },
      );
      kickOutbox(scope, threadId);
      return true;
    },
    [shared, updatePendingCreations],
  );

  const restoreCreations = useCallback(
    (authScopeKey: string) => {
      const mirrored = authScopeKey ? api.peekPendingCreations() : {};
      const next = authScopeKey
        ? { ...settledStoredCreations(authScopeKey), ...mirrored }
        : mirrored;
      pendingCreationsRef.current = next;
      setPendingCreationsById(next);
      const scope = extractCacheScope(authScopeKey);
      if (!scope) return;
      for (const [threadId, creation] of Object.entries(readStoredCreations(authScopeKey))) {
        if (next[threadId]) continue;
        ifConversationIdle(scope, threadId, () => {
          if (
            shared.authScopeKeyRef.current !== authScopeKey ||
            pendingCreationsRef.current[threadId] ||
            !readStoredCreations(authScopeKey)[threadId]
          ) {
            return;
          }
          pendingCreationsRef.current = { ...pendingCreationsRef.current, [threadId]: creation };
          const { sessionCreated } = creation;
          if (!waitWithFirstMessage(threadId, { uncertain: true, sessionCreated })) {
            updatePendingCreations(({ [threadId]: _interrupted, ...rest }) => rest);
          }
        });
      }
    },
    [shared, updatePendingCreations, waitWithFirstMessage],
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
    waitWithFirstMessage,
    restoreCreations,
    settleRetainedCreation,
  };
}

export interface UsePendingThreadCreationsParams {
  shared: AppSharedState;
  store: ThreadSessionStore;
  state: ReturnType<typeof usePendingCreationsState>;
  session: ReturnType<typeof useActiveThreadSession>;
  sync: ReturnType<typeof useThreadsAndSchedulesSync>;
  routing: ReturnType<typeof useAppRouting>;
  routeActions: ReturnType<typeof useRouteThreadReconciliation>;
  t: (key: MessageKey, params?: Record<string, string | number>) => string;
  notificationTrackerRef: MutableRefObject<ThreadNotificationTracker>;
  noticeRef?: MutableRefObject<(message: string) => void>;
}

export function usePendingThreadCreations({
  shared,
  store,
  state,
  session,
  sync,
  routing,
  routeActions,
  t,
  notificationTrackerRef,
  noticeRef,
}: UsePendingThreadCreationsParams) {
  const {
    messageLoadSeqRef,
    threadOpenEpochRef,
    pendingSubscribeThreadIdRef,
    subscribedThreadIdRef,
    resetOlderMessagesState,
    resetInputProjection,
    subscribeActiveThread,
    loadMessagesForThread,
    openThread,
  } = session;
  const { scheduleThreadsSync, applyFullRunnerDirectorySnapshot } = sync;
  const { navigate } = routing;
  const { leaveActiveThread } = routeActions;
  const {
    pendingCreationsRef,
    updatePendingCreations,
    waitWithFirstMessage,
    settleRetainedCreation,
    restoreDraftNonceRef,
    setNewThreadExecutorId,
    setNewThreadWorkingDir,
    setNewThreadRestoreDraft,
    setNewThreadOpen,
  } = state;

  const finishCreation = useCallback(
    (threadId: string, resolvedThreadId: string, entry: PendingThreadCreation) => {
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
      const outboxScope = extractCacheScope(shared.authScopeKeyRef.current);
      if (outboxScope && resolvedThreadId !== threadId) {
        moveOutbox(outboxScope, threadId, resolvedThreadId, entry.clientId);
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
    },
    [
      loadMessagesForThread,
      navigate,
      scheduleThreadsSync,
      shared,
      store,
      subscribeActiveThread,
      subscribedThreadIdRef,
      updatePendingCreations,
    ],
  );

  const runPendingCreation = useCallback(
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
            await resendFirstMessage(api, entry);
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
          if (entry.payload.worktree && res.workspace !== 'worktree') {
            noticeRef?.current(t('taskWorktree.ranInFolder'));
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

        finishCreation(threadId, resolvedThreadId, entry);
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

        if (
          !isCancelledByStop &&
          actualThreadId === threadId &&
          (isUncertainTimeout || isLinkError(err)) &&
          waitWithFirstMessage(threadId, {
            uncertain: entry.uncertainTimeout || isUncertainTimeout,
            sessionCreated,
          })
        ) {
          if (store.getTargetThreadId() === threadId) {
            store.batch(() => {
              store.updateMessages((prev) =>
                prev.filter((m) => m.clientId !== entry.clientId || Boolean(m.id)),
              );
              store.patch({ inTurn: false });
            });
          }
          return;
        }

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
      finishCreation,
      leaveActiveThread,
      navigate,
      pendingCreationsRef,
      scheduleThreadsSync,
      shared,
      store,
      subscribeActiveThread,
      subscribedThreadIdRef,
      noticeRef,
      t,
      updatePendingCreations,
      waitWithFirstMessage,
    ],
  );

  const runPendingThreadCreation = useCallback(
    (threadId: string): Promise<void> => {
      const scope = extractCacheScope(shared.authScopeKeyRef.current);
      return scope
        ? withConversationLock(scope, threadId, () => runPendingCreation(threadId))
        : runPendingCreation(threadId);
    },
    [runPendingCreation, shared],
  );

  const createFromOutbox = useCallback(
    async (
      threadId: string,
      message: OutboxEntry,
      resolved: { text: string; slashCommandRanges?: SlashCommandRange[] },
    ): Promise<void> => {
      const startScope = shared.authScopeKeyRef.current;
      const shown = pendingCreationsRef.current[threadId];
      const creation = shown ?? readStoredCreations(startScope)[threadId];
      if (creation?.status !== 'waiting') throw outboxNotReady();
      if (!shown) updatePendingCreations((prev) => ({ ...prev, [threadId]: creation }));
      const { clientId, attachments } = message;
      const payload = {
        ...creation.payload,
        ...(resolved.text ? { prompt: resolved.text } : {}),
        ...(attachments.length > 0 ? { attachments } : {}),
        ...(resolved.slashCommandRanges ? { slashCommandRanges: resolved.slashCommandRanges } : {}),
        clientId,
      };
      let resolvedThreadId = creation.createdThreadId ?? threadId;
      try {
        if (creation.sessionCreated) {
          await resendFirstMessage(api, { threadId: resolvedThreadId, clientId, payload });
        } else {
          const res = await api.createThread({ ...payload, sessionId: creation.sessionId });
          resolvedThreadId = res.threadId || threadId;
          if (payload.worktree && res.workspace !== 'worktree') {
            noticeRef?.current(t('taskWorktree.ranInFolder'));
          }
        }
      } catch (err) {
        const created = (err as { createdThread?: { threadId: string } } | null)?.createdThread;
        if (created && shared.authScopeKeyRef.current === startScope) {
          updatePendingCreations((prev) =>
            prev[threadId]
              ? {
                  ...prev,
                  [threadId]: {
                    ...prev[threadId],
                    sessionCreated: true,
                    ...(created.threadId !== threadId ? { createdThreadId: created.threadId } : {}),
                  },
                }
              : prev,
          );
        }
        throw err;
      }
      if (shared.authScopeKeyRef.current !== startScope) return;
      if (!pendingCreationsRef.current[threadId]) {
        if (
          store.getTargetThreadId() === resolvedThreadId &&
          subscribedThreadIdRef.current !== resolvedThreadId &&
          shared.controllerStatusRef.current === 'online'
        ) {
          void subscribeActiveThread(resolvedThreadId, subscribedThreadIdRef.current);
        }
        return;
      }
      const optimisticMessage = buildOptimisticUserMessage({
        clientId,
        prompt: resolved.text,
        attachments,
        slashCommandRanges: resolved.slashCommandRanges,
      });
      if (store.getTargetThreadId() === threadId && optimisticMessage) {
        store.batch(() => {
          store.updateMessages((prev) => upsertPushedMessage(prev, optimisticMessage));
          store.patch({ inTurn: true });
        });
      }
      notificationTrackerRef.current.markRunning(resolvedThreadId);
      finishCreation(threadId, resolvedThreadId, { ...creation, clientId, optimisticMessage });
    },
    [
      finishCreation,
      noticeRef,
      notificationTrackerRef,
      pendingCreationsRef,
      shared,
      store,
      subscribeActiveThread,
      subscribedThreadIdRef,
      t,
      updatePendingCreations,
    ],
  );

  const confirmWaitingCreation = useCallback(
    (threadId: string) => {
      const creation = pendingCreationsRef.current[threadId];
      if (creation?.status === 'waiting') settleRetainedCreation(threadId, creation);
    },
    [pendingCreationsRef, settleRetainedCreation],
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
      const runner = shared.runnersRef.current.find((r) => r.deviceId === draft.executorId);
      const reachable =
        shared.controllerStatusRef.current === 'online' &&
        (!runner || (runner.online && runner.remoteControlEnabled));

      updatePendingCreations((prev) => ({ ...prev, [threadId]: entry }));
      const waits =
        (!reachable || Boolean(draft.attachments?.some(isLocalAttachment))) &&
        waitWithFirstMessage(threadId, { uncertain: false, sessionCreated: false });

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
      const running = Boolean(optimisticMessage) && !waits;
      const initialMsgs = optimisticMessage && running ? [optimisticMessage] : [];
      store.batch(() => {
        store.setThreadId(threadId);
        resetOlderMessagesState(false, null);
        resetInputProjection();
        store.patch({
          messages: initialMsgs,
          pendingInteractions: [],
          streaming: EMPTY_STREAMING,
          inTurn: running,
          loadingMessages: false,
        });
      });
      if (running) {
        notificationTrackerRef.current.markRunning(threadId);
      }
      navigate({ kind: 'threads', statusMode: 'active', threadId });

      if (!waits) void runPendingThreadCreation(threadId);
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
      waitWithFirstMessage,
    ],
  );

  const takeUnsentMessages = useCallback(
    (threadId: string): readonly OutboxEntry[] => {
      const scope = extractCacheScope(shared.authScopeKeyRef.current);
      if (!scope) return [];
      return listOutbox(scope, threadId).flatMap(
        ({ clientId }) => withdrawOutboxEntry(scope, threadId, clientId) ?? [],
      );
    },
    [shared],
  );

  const handleEditPendingCreation = useCallback(
    (threadId: string) => {
      const entry = pendingCreationsRef.current[threadId];
      if (!entry) return;
      const scope = extractCacheScope(shared.authScopeKeyRef.current) ?? '';
      const kept = scope && !entry.sessionCreated ? listOutbox(scope, threadId) : [];
      const files = [
        ...(entry.draftFiles ?? []),
        ...kept.flatMap((message) => (message.state === 'withdrawn' ? [] : outboxFiles(message))),
      ];
      const restore = (local: readonly StashedDraftAttachment[]) => {
        if (pendingCreationsRef.current[threadId] !== entry) return;
        const unsent = entry.sessionCreated ? [] : takeUnsentMessages(threadId);
        dropOutboxFiles(scope, local);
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
        const attachments = [...files, ...local];
        restoreDraftNonceRef.current += 1;
        setNewThreadExecutorId(entry.executorId);
        setNewThreadWorkingDir(null);
        setNewThreadRestoreDraft({
          nonce: restoreDraftNonceRef.current,
          executorId: entry.executorId,
          workingDir: entry.payload.workingDir,
          prompt:
            [entry.payload.prompt, ...unsent.map(({ text }) => text)]
              .filter((text) => text?.trim())
              .join('\n\n') || undefined,
          modelSelection: entry.modelSelection,
          permissionMode: entry.payload.permissionMode ?? null,
          worktree: entry.payload.worktree,
          planMode: entry.payload.planMode,
          attachments: attachments.length > 0 ? attachments : undefined,
          keepProtected:
            entry.uncertainTimeout ||
            local.length > 0 ||
            unsent.some(({ uncertain }) => uncertain === true),
          error: entry.error,
        });
        setNewThreadOpen(true);
      };
      if (kept.some(({ attachments }) => attachments.some(isLocalAttachment))) {
        void Promise.all(
          kept.map((message) => readFilesToRestore(scope, threadId, message)),
        ).then((local) => {
          if (local.every((found) => found !== null)) restore(local.flat());
        });
      } else {
        restore([]);
      }
    },
    [
      shared,
      takeUnsentMessages,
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
      const discardFiles = () => {
        if (entry.uncertainTimeout) return;
        for (const att of entry.payload.attachments ?? []) {
          void api.discardUploadedAttachment(att);
        }
      };
      const scope = extractCacheScope(shared.authScopeKeyRef.current);
      const othersWait =
        entry.status === 'error' &&
        !entry.sessionCreated &&
        scope !== null &&
        listOutbox(scope, threadId).some(({ state }) => state !== 'withdrawn');
      if (othersWait) {
        discardFiles();
        updatePendingCreations((prev) => ({
          ...prev,
          [threadId]: {
            ...entry,
            payload: withoutFirstMessage(entry.payload),
            draftFiles: undefined,
            optimisticMessage: null,
            status: 'waiting',
            uncertainTimeout: false,
            error: null,
          },
        }));
        if (store.getTargetThreadId() === threadId) {
          store.updateMessages((prev) => prev.filter((m) => m.clientId !== entry.clientId));
        }
        kickOutbox(scope, threadId);
        return;
      }
      if (entry.status === 'waiting' && entry.sessionCreated) {
        settleRetainedCreation(threadId, entry);
        return;
      }
      updatePendingCreations((prev) => {
        if (!prev[threadId]) return prev;
        const next = { ...prev };
        delete next[threadId];
        return next;
      });
      discardFiles();
      if (!entry.sessionCreated) {
        leaveActiveThread(threadId, null);
      } else if (store.getTargetThreadId() === threadId) {
        store.updateMessages((prev) =>
          prev.filter((m) => m.clientId !== entry.clientId || Boolean(m.id)),
        );
      }
    },
    [
      leaveActiveThread,
      pendingCreationsRef,
      settleRetainedCreation,
      shared,
      store,
      updatePendingCreations,
    ],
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
        { id: res.sessionId, status: 'active' },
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
    createFromOutbox,
    confirmWaitingCreation,
    handleSubmitNewThreadDraft,
    handleEditPendingCreation,
    handleDismissPendingCreation,
    handleThreadCreated,
  };
}
