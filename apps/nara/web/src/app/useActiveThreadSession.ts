import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type MutableRefObject,
} from 'react';
import { replayLivePlanRewrites } from '../agentPlan';
import { api } from '../api';
import {
  historyAfterBoundary,
  hasMessageAfterBoundary,
  sideChatCreatedAtOf,
  sideChatHistoryBoundary,
} from '../sideChatHistory';
import type { ThreadWorkDetailRef, ThreadWorkDetailsResult } from '../net/runtimeContract';
import type { MessageKey } from '../i18n';
import {
  extractSessionClearedAt,
  findOldestMessageCursor,
  mergeFreshLatestPage,
  mergeOlderMessages,
  unwrapMessages,
} from '../messageOrder';
import {
  LAST_BUDDY_STORAGE_KEY,
  pickPrimaryThreadForBuddy,
  reconcileBuddyAttentionAfterTerminalThreadPatch,
} from '../net/buddies';
import {
  AUTHORITATIVE_DEEP_LINK_MISSING_KEY,
  isAuthoritativelyUnavailableResponse,
} from '../net/channelErrors';
import {
  extractSessionUsageFromRecord,
  sameSessionUsage,
} from '../net/threadLiveState';
import {
  isPendingCreationConfirmedByMessage,
  isCreationRunning,
  mergeMessagesWithPendingCreation,
  type PendingThreadCreation,
} from '../pendingThreadCreation';
import {
  hasRunningTurn,
  isPluginPageThread,
  pluginPageAttentionPhase,
  type PluginPageAttentionPhase,
} from '../pluginPageActivity';
import { closeThreadNotifications } from '../pwa';
import type { ReadReceiptGate } from '../readReceipt';
import { TRANSCRIPT_TRIM_KEEP_MESSAGES, TRANSCRIPT_TRIM_MIN_MESSAGES } from '../responsive';
import type { NaraRoute } from '../router';
import { EMPTY_STREAMING, reconcileStreamingWithMessages } from '../streamingReconcile';
import { pushSyncRun } from '../syncDiagnostics';
import { isThreadOnDevice } from '../threadKey';
import {
  SessionModelFieldRevisions,
  type SessionModelField,
  type ThreadSessionStore,
} from '../threadSessionStore';
import {
  THREAD_CHAT_TAB_ID,
  getThreadTabsState,
  resolveActiveThreadTabId,
  type ThreadTabsMap,
} from '../threadTabs';
import type {
  BuddyProfile,
  RawMessage,
  ThreadModelSwitchIntent,
  UnifiedThread,
} from '../types';
import { buildBuddyCanonicalStub } from './lazyViews';
import type { AppSharedState } from './types';

export interface UseActiveThreadSessionParams {
  store: ThreadSessionStore;
  shared: AppSharedState;
  threads: UnifiedThread[];
  deepLinkThread: UnifiedThread | null;
  route: NaraRoute;
  routeRef: MutableRefObject<NaraRoute>;
  threadTabsByThread: ThreadTabsMap;
  threadTabsRef: MutableRefObject<ThreadTabsMap>;
  navigate: (
    requested: NaraRoute,
    replace?: boolean,
    opts?: { preserveHash?: boolean; hash?: string; exactLine?: boolean },
  ) => void;
  getViewedThreadId: () => string | null;
  setThreadActiveAttention: (
    threadKey: string,
    needsAttention: boolean,
    options?: { removed?: boolean },
  ) => void;
  setPluginPageAttentionPhase?: (
    threadKey: string,
    phase: PluginPageAttentionPhase | undefined,
  ) => void;
  tRef: MutableRefObject<(key: MessageKey, params?: Record<string, string | number>) => string>;
  readReceiptGateRef: MutableRefObject<ReadReceiptGate>;
  pendingCreationsRef: MutableRefObject<Record<string, PendingThreadCreation>>;
  updatePendingCreations: (
    updater: (
      prev: Record<string, PendingThreadCreation>,
    ) => Record<string, PendingThreadCreation>,
  ) => void;
}

export function useActiveThreadSession({
  store,
  shared,
  threads,
  deepLinkThread,
  route,
  routeRef,
  threadTabsByThread,
  threadTabsRef,
  navigate,
  getViewedThreadId,
  setThreadActiveAttention,
  setPluginPageAttentionPhase,
  tRef,
  readReceiptGateRef,
  pendingCreationsRef,
  updatePendingCreations,
}: UseActiveThreadSessionParams) {
  const snapshot = useSyncExternalStore(store.subscribe, store.getStructuralSnapshot);
  const [modelFieldRevisions] = useState(() => new SessionModelFieldRevisions());

  const loadingOlderThreadRef = useRef<string | null>(null);
  const olderLoadSeqRef = useRef(0);
  const cancelOlderLoadRef = useRef<(() => void) | null>(null);
  const olderSpinnerTimerRef = useRef<number | null>(null);
  const olderPagesLoadedRef = useRef(false);
  const captureScrollAnchorRef = useRef<(() => void) | null>(null);
  const modelSwitchIntentsByThreadRef = useRef<Map<string, ThreadModelSwitchIntent | null>>(
    new Map(),
  );
  const modelIntentUpdateRevByThreadRef = useRef<Map<string, number>>(new Map());
  const nextModelIntentUpdateSeqRef = useRef(0);
  const modelIntentRevisionRef = useRef(0);
  const clearedSessionScopeRef = useRef<string | null>(null);
  const deferredForgetThreadIdsRef = useRef<Set<string>>(new Set());
  const awaitingTurnStartTimerRef = useRef<number | null>(null);
  const sideChatCreatedAtByThreadRef = useRef(new Map<string, number>());
  const messageLoadSeqRef = useRef<number>(0);
  const threadOpenEpochRef = useRef<number>(0);
  const needsThreadResubscribeRef = useRef<boolean>(false);
  const pendingSubscribeThreadIdRef = useRef<string | null>(null);
  const subscribedThreadIdRef = useRef<string | null>(null);
  const pendingHistoryRefreshRef = useRef<{ threadId: string; reason: string } | null>(null);
  const loadMessagesForThreadRef = useRef<
    | ((
        threadId: string,
        reason?: string,
        opts?: { silent?: boolean; forceReplace?: boolean },
      ) => Promise<void>)
    | null
  >(null);

  const registerScrollAnchorCapture = useCallback((fn: (() => void) | null) => {
    captureScrollAnchorRef.current = fn;
  }, []);

  const clearAwaitingTurnStart = useCallback(() => {
    if (awaitingTurnStartTimerRef.current !== null) {
      window.clearTimeout(awaitingTurnStartTimerRef.current);
      awaitingTurnStartTimerRef.current = null;
    }
    store.patch({ awaitingTurnStart: false });
  }, [store]);

  const clearOlderSpinnerTimer = useCallback(() => {
    if (olderSpinnerTimerRef.current !== null) {
      window.clearTimeout(olderSpinnerTimerRef.current);
      olderSpinnerTimerRef.current = null;
    }
  }, []);

  const cancelInFlightOlderLoad = useCallback(() => {
    clearOlderSpinnerTimer();
    olderLoadSeqRef.current += 1;
    loadingOlderThreadRef.current = null;
    const cancel = cancelOlderLoadRef.current;
    cancelOlderLoadRef.current = null;
    cancel?.();
    store.patch({ loadingOlder: false });
  }, [clearOlderSpinnerTimer, store]);

  const resetOlderMessagesState = useCallback(
    (nextHasMore = false, nextClearedAt: number | null = null) => {
      clearOlderSpinnerTimer();
      olderPagesLoadedRef.current = false;
      olderLoadSeqRef.current += 1;
      loadingOlderThreadRef.current = null;
      const cancel = cancelOlderLoadRef.current;
      cancelOlderLoadRef.current = null;
      cancel?.();
      store.clearedAt = nextClearedAt;
      store.patch({ hasMoreOlder: nextHasMore, loadingOlder: false });
    },
    [clearOlderSpinnerTimer, store],
  );

  useEffect(() => {
    return () => {
      if (awaitingTurnStartTimerRef.current !== null) {
        window.clearTimeout(awaitingTurnStartTimerRef.current);
        awaitingTurnStartTimerRef.current = null;
      }
      if (olderSpinnerTimerRef.current !== null) {
        window.clearTimeout(olderSpinnerTimerRef.current);
        olderSpinnerTimerRef.current = null;
      }
      const cancel = cancelOlderLoadRef.current;
      cancelOlderLoadRef.current = null;
      cancel?.();
    };
  }, []);

  useEffect(() => {
    const activeThreadId = snapshot.threadId;
    if (!activeThreadId || !snapshot.streaming.settling) return;
    const fallbackTimer = window.setTimeout(() => {
      if (
        store.getTargetThreadId() === activeThreadId &&
        store.getSnapshot().streaming.settling
      ) {
        if ((store.historyLoadsInFlight.get(activeThreadId) ?? 0) > 0) {
          pendingHistoryRefreshRef.current = {
            threadId: activeThreadId,
            reason: 'maker:settle-fallback',
          };
        } else {
          void loadMessagesForThreadRef.current?.(activeThreadId, 'maker:settle-fallback', {
            silent: true,
          });
        }
      }
    }, 1200);
    const hardClearTimer = window.setTimeout(() => {
      if (
        store.getTargetThreadId() === activeThreadId &&
        store.getSnapshot().streaming.settling
      ) {
        store.updateStreaming((prev) => (prev.settling ? EMPTY_STREAMING : prev));
      }
    }, 3500);
    return () => {
      window.clearTimeout(fallbackTimer);
      window.clearTimeout(hardClearTimer);
    };
  }, [snapshot.threadId, snapshot.streaming.settling, store]);

  useEffect(() => {
    if (
      pendingHistoryRefreshRef.current &&
      pendingHistoryRefreshRef.current.threadId !== snapshot.threadId
    ) {
      pendingHistoryRefreshRef.current = null;
    }
  }, [snapshot.threadId]);

  const resetInputProjection = useCallback(() => {
    modelIntentRevisionRef.current += 1;
    store.batch(() => {
      store.patch({ inputProjection: null, modelSwitchIntent: null });
      clearAwaitingTurnStart();
    });
  }, [clearAwaitingTurnStart, store]);

  const clearActiveThreadView = useCallback(() => {
    messageLoadSeqRef.current += 1;
    store.batch(() => {
      store.setThreadId(null);
      resetOlderMessagesState(false, null);
      resetInputProjection();
      store.patch({
        messages: [],
        pendingInteractions: [],
        streaming: EMPTY_STREAMING,
        inTurn: false,
        loadingMessages: false,
      });
    });
  }, [resetInputProjection, resetOlderMessagesState, store]);

  const rememberSideChatCreatedAt = useCallback(
    (threadId: string, session: Record<string, unknown> | null | undefined): number | undefined => {
      const createdAt = sideChatCreatedAtOf(session);
      if (createdAt !== undefined) sideChatCreatedAtByThreadRef.current.set(threadId, createdAt);
      return createdAt;
    },
    [],
  );

  const getThreadModelIntentRev = useCallback(
    (threadId: string) => modelIntentUpdateRevByThreadRef.current.get(threadId) ?? 0,
    [],
  );

  const bumpThreadModelIntentRev = useCallback((threadId: string) => {
    const next = ++nextModelIntentUpdateSeqRef.current;
    modelIntentUpdateRevByThreadRef.current.set(threadId, next);
    return next;
  }, []);

  const getSessionModelPatchRev = useCallback(
    (threadId: string) => modelFieldRevisions.getPatchRev(threadId),
    [modelFieldRevisions],
  );

  const getSessionModelFieldRev = useCallback(
    (threadId: string, field: SessionModelField) => modelFieldRevisions.getFieldRev(threadId, field),
    [modelFieldRevisions],
  );

  const hasInFlightSessionRead = useCallback(
    (threadId: string) =>
      (store.historyLoadsInFlight.get(threadId) ?? 0) > 0 ||
      Boolean(shared.deepLinkInFlightRef?.current.has(threadId)),
    [shared.deepLinkInFlightRef, store],
  );

  const purgeThreadSessionState = useCallback(
    (threadId: string) => {
      deferredForgetThreadIdsRef.current.delete(threadId);
      modelFieldRevisions.delete(threadId);
      modelSwitchIntentsByThreadRef.current.delete(threadId);
      modelIntentUpdateRevByThreadRef.current.delete(threadId);
      sideChatCreatedAtByThreadRef.current.delete(threadId);
    },
    [modelFieldRevisions],
  );

  const flushDeferredThreadSessionForget = useCallback(
    (threadId: string) => {
      if (
        deferredForgetThreadIdsRef.current.has(threadId) &&
        !hasInFlightSessionRead(threadId)
      ) {
        purgeThreadSessionState(threadId);
      }
    },
    [hasInFlightSessionRead, purgeThreadSessionState],
  );

  const forgetThreadSessionState = useCallback(
    (threadId: string) => {
      if (store.getTargetThreadId() === threadId) {
        modelIntentRevisionRef.current += 1;
      }
      if (
        (store.getTargetThreadId() === threadId &&
          (store.historyLoadsInFlight.get(threadId) ?? 0) > 0) ||
        Boolean(shared.deepLinkInFlightRef?.current.has(threadId))
      ) {
        deferredForgetThreadIdsRef.current.add(threadId);
        return;
      }
      purgeThreadSessionState(threadId);
    },
    [purgeThreadSessionState, shared.deepLinkInFlightRef, store],
  );

  const forgetDeviceSessionState = useCallback(
    (deviceId: string) => {
      const protectedThreadIds = new Set<string>();
      const targetId = store.getTargetThreadId();
      if (targetId && isThreadOnDevice(targetId, deviceId)) {
        modelIntentRevisionRef.current += 1;
        if ((store.historyLoadsInFlight.get(targetId) ?? 0) > 0) {
          protectedThreadIds.add(targetId);
        }
      }
      for (const threadId of shared.deepLinkInFlightRef?.current ?? []) {
        if (isThreadOnDevice(threadId, deviceId)) {
          protectedThreadIds.add(threadId);
        }
      }
      for (const threadId of protectedThreadIds) {
        deferredForgetThreadIdsRef.current.add(threadId);
      }
      modelFieldRevisions.deleteDevice(deviceId, protectedThreadIds);
      for (const key of modelSwitchIntentsByThreadRef.current.keys()) {
        if (!protectedThreadIds.has(key) && isThreadOnDevice(key, deviceId)) {
          modelSwitchIntentsByThreadRef.current.delete(key);
        }
      }
      for (const key of modelIntentUpdateRevByThreadRef.current.keys()) {
        if (!protectedThreadIds.has(key) && isThreadOnDevice(key, deviceId)) {
          modelIntentUpdateRevByThreadRef.current.delete(key);
        }
      }
      for (const key of sideChatCreatedAtByThreadRef.current.keys()) {
        if (!protectedThreadIds.has(key) && isThreadOnDevice(key, deviceId)) {
          sideChatCreatedAtByThreadRef.current.delete(key);
        }
      }
    },
    [modelFieldRevisions, shared.deepLinkInFlightRef, store],
  );

  const clearThreadSessionState = useCallback(
    (resetKey?: string, opts?: { force?: boolean }) => {
      if (
        !opts?.force &&
        resetKey !== undefined &&
        clearedSessionScopeRef.current === resetKey
      ) {
        return;
      }
      clearedSessionScopeRef.current = resetKey ?? null;
      deferredForgetThreadIdsRef.current.clear();
      modelFieldRevisions.clear();
      modelSwitchIntentsByThreadRef.current.clear();
      modelIntentUpdateRevByThreadRef.current.clear();
      modelIntentRevisionRef.current += 1;
      sideChatCreatedAtByThreadRef.current.clear();
    },
    [modelFieldRevisions],
  );

  const applySessionModelFieldsToThread = useCallback(
    (
      targetThreadId: string,
      rawPatch: Record<string, unknown> | null | undefined,
      opts?: {
        authoritative?: boolean;
        readStartedAtRev?: number;
        freshRead?: true;
        sessionKnown?: boolean;
      },
    ) => {
      const sideChatCreatedAt =
        rawPatch && typeof rawPatch === 'object'
          ? rememberSideChatCreatedAt(targetThreadId, rawPatch)
          : undefined;
      const patchThread = modelFieldRevisions.preparePatch(targetThreadId, rawPatch, {
        ...opts,
        sideChatCreatedAt,
      });
      if (!patchThread) return;
      shared.threadsRef.current = shared.threadsRef.current.map((item) => patchThread(item));
      if (shared.deepLinkThreadRef.current && shared.deepLinkThreadRef.current.id === targetThreadId) {
        shared.deepLinkThreadRef.current = patchThread(shared.deepLinkThreadRef.current);
      }
      if (shared.activeThreadRef.current && shared.activeThreadRef.current.id === targetThreadId) {
        shared.activeThreadRef.current = patchThread(shared.activeThreadRef.current);
      }
      shared.setThreads((prev) => {
        let anyChanged = false;
        const next = prev.map((item) => {
          const updated = patchThread(item);
          if (updated !== item) anyChanged = true;
          return updated;
        });
        return anyChanged ? next : prev;
      });
      shared.setDeepLinkThread((prev) => (prev ? patchThread(prev) : prev));
      if (opts?.freshRead) {
        const read =
          shared.threadsRef.current.find((item) => item.id === targetThreadId) ??
          (shared.deepLinkThreadRef.current?.id === targetThreadId
            ? shared.deepLinkThreadRef.current
            : null);
        if (read && isPluginPageThread(read)) {
          setPluginPageAttentionPhase?.(targetThreadId, pluginPageAttentionPhase(read));
        }
      }
    },
    [modelFieldRevisions, rememberSideChatCreatedAt, setPluginPageAttentionPhase, shared],
  );

  const subscribeActiveThread = useCallback(
    (threadId: string, prevSubId?: string | null) => {
      const previous = prevSubId ?? subscribedThreadIdRef.current;
      const prevToUnsub = previous && previous !== threadId ? previous : undefined;
      if (prevToUnsub && subscribedThreadIdRef.current === prevToUnsub) {
        subscribedThreadIdRef.current = null;
      }
      return api
        .subscribeThread(threadId, prevToUnsub)
        .then(() => {
          if (store.getTargetThreadId() !== threadId) {
            if (subscribedThreadIdRef.current !== threadId) {
              void api.unsubscribeThread(threadId).catch(() => undefined);
            }
            return;
          }
          subscribedThreadIdRef.current = threadId;
          if (pendingSubscribeThreadIdRef.current === threadId) {
            pendingSubscribeThreadIdRef.current = null;
          }
        })
        .catch(() => {
          if (store.getTargetThreadId() === threadId) {
            pendingSubscribeThreadIdRef.current = threadId;
          }
        });
    },
    [store],
  );

  const loadMessagesForThread = useCallback(
    async (
      threadId: string,
      reason = 'open',
      opts?: { silent?: boolean; forceReplace?: boolean },
    ) => {
      if (store.getTargetThreadId() !== threadId) return;
      const pendingBeforeLoad = pendingCreationsRef.current[threadId];
      if (pendingBeforeLoad && !pendingBeforeLoad.sessionCreated) return;
      const silent = opts?.silent ?? false;
      const forceReplace = opts?.forceReplace ?? false;
      const startRev = store.liveRevision;
      const startedSettling = Boolean(store.getSnapshot().streaming.settling);
      const startAuthScope = shared.authScopeKeyRef.current;
      const startAuthSessionGen = shared.authSessionGenRef.current;
      const loadSeq = ++messageLoadSeqRef.current;
      const runId = shared.diagSeqRef.current++;
      const startedAt = Date.now();
      const shortId = threadId.split('::')[1]?.slice(0, 8) ?? threadId.slice(0, 8);
      const diagReason = `${reason} · ${shortId}`;
      if (pendingHistoryRefreshRef.current?.threadId === threadId) {
        pendingHistoryRefreshRef.current = null;
      }
      store.batch(() => {
        if (!silent) {
          store.patch({ loadingMessages: true });
        }
        store.beginHistoryLoad(threadId);
      });
      shared.setSyncDiag((prev) =>
        pushSyncRun(prev, {
          id: runId,
          target: 'messages',
          reason: diagReason,
          startedAt,
          finishedAt: null,
          durationMs: null,
          outcome: 'running',
        }),
      );
      try {
        if (
          reason === 'open' ||
          reason === 'visibility' ||
          reason === 'sync:subscribe' ||
          reason === 'leader:resubscribe' ||
          reason === 'status:resubscribe' ||
          reason === 'presence:subscribe' ||
          reason === 'session-sync:resync' ||
          reason === 'awaiting-turn-timeout' ||
          ((reason === 'maker:status-idle' || reason === 'maker:done' || reason === 'maker:error') &&
            store.getSnapshot().inputProjection === null)
        ) {
          void api
            .getThreadInputProjection(threadId)
            .then((proj) => {
              const accepted = store.applyInputProjection(threadId, proj);
              if (accepted && proj?.turnInProgress === false) {
                clearAwaitingTurnStart();
              }
            })
            .catch(() => undefined);
          const startIntentRev = modelIntentRevisionRef.current;
          void api
            .getThreadModelSwitchIntent(threadId)
            .then((intent) => {
              if (
                store.getTargetThreadId() === threadId &&
                modelIntentRevisionRef.current === startIntentRev
              ) {
                modelSwitchIntentsByThreadRef.current.set(threadId, intent);
                store.patch({ modelSwitchIntent: intent });
              }
            })
            .catch(() => undefined);
        }
        const startModelPatchRev = modelFieldRevisions.getPatchRev(threadId);
        const data = await api.getThreadMessages(threadId, 80);
        const finishedAt = Date.now();
        if (
          shared.authSessionGenRef.current !== startAuthSessionGen ||
          shared.authScopeKeyRef.current !== startAuthScope ||
          !shared.authRef.current?.authenticated
        ) {
          shared.setSyncDiag((prev) =>
            prev.runs.some((r) => r.id === runId)
              ? pushSyncRun(prev, {
                  id: runId,
                  target: 'messages',
                  reason: diagReason,
                  startedAt,
                  finishedAt,
                  durationMs: finishedAt - startedAt,
                  outcome: 'stale-dropped',
                })
              : prev,
          );
          return;
        }
        if (store.getTargetThreadId() !== threadId || loadSeq !== messageLoadSeqRef.current) {
          shared.setSyncDiag((prev) =>
            pushSyncRun(prev, {
              id: runId,
              target: 'messages',
              reason: diagReason,
              startedAt,
              finishedAt,
              durationMs: finishedAt - startedAt,
              outcome: 'stale-dropped',
            }),
          );
          return;
        }
        if (isAuthoritativelyUnavailableResponse(data) && !pendingCreationsRef.current[threadId]) {
          if (subscribedThreadIdRef.current === threadId) {
            subscribedThreadIdRef.current = null;
            void api.unsubscribeThread(threadId).catch(() => undefined);
          }
          if (pendingSubscribeThreadIdRef.current === threadId) {
            pendingSubscribeThreadIdRef.current = null;
          }
          const remaining = shared.threadsRef.current.filter((item) => item.id !== threadId);
          if (remaining.length !== shared.threadsRef.current.length) {
            shared.threadsRef.current = remaining;
            shared.setThreads(remaining);
          }
          if (shared.deepLinkThreadRef.current?.id === threadId) {
            shared.deepLinkThreadRef.current = null;
          }
          shared.setDeepLinkThread((prev) => (prev?.id === threadId ? null : prev));
          const activeThreadsById = new Map<string, UnifiedThread>(
            (api.getCachedThreads('active')?.threads ?? [])
              .filter((item) => item.id !== threadId)
              .map((item) => [item.id, item]),
          );
          if (shared.statusModeRef.current === 'active') {
            for (const item of shared.threadsRef.current) {
              activeThreadsById.set(item.id, item);
            }
          }
          setThreadActiveAttention(threadId, false, { removed: true });
          void closeThreadNotifications(threadId);
          const reconciled = reconcileBuddyAttentionAfterTerminalThreadPatch(
            shared.buddiesRef.current,
            [...activeThreadsById.values()],
            threadId,
          );
          if (reconciled.changed) {
            for (const upd of reconciled.badgeUpdates) {
              setThreadActiveAttention(upd.key, upd.needsAttention);
            }
            shared.buddiesRef.current = reconciled.buddies;
            shared.setBuddies(reconciled.buddies);
          }
          const savedRoute = api.getLastScopePrefs()?.lastViewedRoute;
          if (
            (savedRoute?.kind === 'threads' || savedRoute?.kind === 'buddy') &&
            savedRoute.threadId === threadId
          ) {
            void api.saveScopePrefs({ lastViewedRoute: null });
          }
          shared.deepLinkFailedKeyRef.current.set(threadId, AUTHORITATIVE_DEEP_LINK_MISSING_KEY);
          shared.setDeepLinkUnavailableId(threadId);
          purgeThreadSessionState(threadId);
          clearActiveThreadView();
          shared.setSyncDiag((prev) =>
            pushSyncRun(prev, {
              id: runId,
              target: 'messages',
              reason: diagReason,
              startedAt,
              finishedAt,
              durationMs: finishedAt - startedAt,
              outcome: 'error',
              error: tRef.current('route.threadUnavailableTitle'),
            }),
          );
          return;
        }
        const rawList = unwrapMessages(data.messages);
        let pendingNow: PendingThreadCreation | undefined = pendingCreationsRef.current[threadId];
        if (pendingNow && rawList.some((m) => isPendingCreationConfirmedByMessage(pendingNow!, m))) {
          const confirmed = pendingNow;
          pendingNow = undefined;
          updatePendingCreations((prev) => {
            if (!prev[threadId]) return prev;
            const next = { ...prev };
            delete next[threadId];
            return next;
          });
          if (shared.statusModeRef.current === 'active') {
            shared.setThreads((prev) => {
              if (prev.some((item) => item.id === threadId)) return prev;
              const next = [{ ...confirmed.optimisticThread, running: Boolean(data.inTurn) }, ...prev];
              shared.threadsRef.current = next;
              return next;
            });
          }
        }
        const currentSnap = store.getSnapshot();
        const prevCursorId = findOldestMessageCursor(currentSnap.messages)?.beforeId ?? null;
        const prevClearedAt = store.clearedAt;
        const freshClearedAt = extractSessionClearedAt(data.session);
        const freshHasMore = Boolean(data.hasMoreOlder);
        const reconciled = forceReplace
          ? { messages: rawList, hasMoreOlder: freshHasMore, preservedOlder: false }
          : mergeFreshLatestPage({
              prevMessages: currentSnap.messages,
              prevHasMoreOlder: currentSnap.hasMoreOlder,
              prevClearedAt,
              freshPage: rawList,
              freshHasMoreOlder: freshHasMore,
              freshClearedAt,
            });
        const nextMessages = replayLivePlanRewrites(
          mergeMessagesWithPendingCreation(reconciled.messages, pendingNow),
          store.livePlanRewrites,
          threadId,
          startRev,
        );
        const nextCursorId = findOldestMessageCursor(nextMessages)?.beforeId ?? null;
        const nextInTurn =
          Boolean(data.inTurn) ||
          Boolean(pendingNow && isCreationRunning(pendingNow));
        store.freshRevision += 1;
        readReceiptGateRef.current.resetRetries();
        store.clearedAt = freshClearedAt;
        const olderCursorInvalidated =
          prevClearedAt !== freshClearedAt ||
          !reconciled.hasMoreOlder ||
          (prevCursorId !== null && nextCursorId !== prevCursorId);
        if (data.session) {
          applySessionModelFieldsToThread(threadId, data.session, {
            readStartedAtRev: startModelPatchRev,
            freshRead: true,
            sessionKnown: data.sessionKnown,
          });
        }
        store.batch(() => {
          store.markFreshHistory(threadId);
          if (olderCursorInvalidated) {
            cancelInFlightOlderLoad();
          }
          const liveUsageNow = api.peekThreadLiveState(threadId)?.sessionUsage;
          const prevUsage =
            currentSnap.sessionUsage?.threadId === threadId ? currentSnap.sessionUsage.usage : undefined;
          const nextUsageVal =
            liveUsageNow ?? extractSessionUsageFromRecord(data.session, prevUsage) ?? prevUsage ?? null;
          const nextSessionUsage = !nextUsageVal
            ? null
            : currentSnap.sessionUsage?.threadId === threadId &&
                sameSessionUsage(currentSnap.sessionUsage.usage, nextUsageVal)
              ? currentSnap.sessionUsage
              : { threadId, usage: nextUsageVal };
          store.patch({
            hasMoreOlder: reconciled.hasMoreOlder,
            messages: nextMessages,
            pendingInteractions: Array.isArray(data.pendingInteractions)
              ? data.pendingInteractions
              : [],
            pendingInteractionsKnown: data.pendingInteractionsKnown !== false,
            sessionUsage: nextSessionUsage,
          });
          const preserveUnpersistedSettling =
            reason === 'maker:done' || reason === 'maker:status-idle';
          const isTerminalClearReason =
            reason === 'maker:settle-fallback' ||
            reason === 'maker:error' ||
            reason === 'maker:aborted';
          if (store.liveRevision === startRev) {
            store.patch({ inTurn: nextInTurn });
            if (nextInTurn) {
              clearAwaitingTurnStart();
            } else {
              const snapNow = store.getSnapshot();
              const keepAwaiting =
                snapNow.awaitingTurnStart &&
                (reason === 'post-send' || reason === 'queue-resume' || reason === 'input-retry') &&
                snapNow.inputProjection?.turnInProgress === true;
              if (!keepAwaiting) {
                clearAwaitingTurnStart();
                store.markInputProjectionTurnIdle(threadId);
              }
            }
            store.updateStreaming((prev) =>
              reconcileStreamingWithMessages(prev, nextMessages, nextInTurn, {
                preserveUnpersistedSettling,
              }),
            );
          } else {
            store.updateStreaming((prev) => {
              const latestInTurn = store.getSnapshot().inTurn;
              if (prev.settling && !latestInTurn) {
                return reconcileStreamingWithMessages(prev, nextMessages, false, {
                  preserveUnpersistedSettling:
                    preserveUnpersistedSettling || (!startedSettling && !isTerminalClearReason),
                });
              }
              return reconcileStreamingWithMessages(prev, nextMessages, true);
            });
          }
        });
        shared.setSyncDiag((prev) =>
          pushSyncRun(prev, {
            id: runId,
            target: 'messages',
            reason: diagReason,
            startedAt,
            finishedAt,
            durationMs: finishedAt - startedAt,
            outcome: 'ok',
            messageCount: nextMessages.length,
          }),
        );
      } catch (err) {
        const finishedAt = Date.now();
        if (
          shared.authSessionGenRef.current !== startAuthSessionGen ||
          shared.authScopeKeyRef.current !== startAuthScope ||
          !shared.authRef.current?.authenticated
        ) {
          shared.setSyncDiag((prev) =>
            prev.runs.some((r) => r.id === runId)
              ? pushSyncRun(prev, {
                  id: runId,
                  target: 'messages',
                  reason: diagReason,
                  startedAt,
                  finishedAt,
                  durationMs: finishedAt - startedAt,
                  outcome: 'stale-dropped',
                })
              : prev,
          );
          return;
        }
        const message = err instanceof Error ? err.message : String(err);
        if (store.getSnapshot().freshHistoryThreadId === threadId) {
          store.patch({ freshHistoryThreadId: null });
        }
        shared.appendLog({ at: finishedAt, level: 'error', message: `加载消息失败: ${message}` });
        shared.setSyncDiag((prev) =>
          pushSyncRun(prev, {
            id: runId,
            target: 'messages',
            reason: diagReason,
            startedAt,
            finishedAt,
            durationMs: finishedAt - startedAt,
            outcome: 'error',
            error: message,
          }),
        );
      } finally {
        let loadsLeft = 0;
        store.batch(() => {
          loadsLeft = store.endHistoryLoad(threadId);
          if (store.getTargetThreadId() === threadId && loadSeq === messageLoadSeqRef.current) {
            store.patch({ loadingMessages: false });
          }
        });
        if (loadsLeft <= 0) {
          if (deferredForgetThreadIdsRef.current.has(threadId)) {
            flushDeferredThreadSessionForget(threadId);
            if (pendingHistoryRefreshRef.current?.threadId === threadId) {
              pendingHistoryRefreshRef.current = null;
            }
            return;
          }
          const pending = pendingHistoryRefreshRef.current;
          if (
            pending &&
            pending.threadId === threadId &&
            store.getTargetThreadId() === threadId &&
            !(typeof document !== 'undefined' && document.visibilityState === 'hidden') &&
            getViewedThreadId() === threadId
          ) {
            pendingHistoryRefreshRef.current = null;
            if (
              pending.reason === 'maker:settle-fallback' &&
              !store.getSnapshot().streaming.settling
            ) {
              return;
            }
            void loadMessagesForThreadRef.current?.(threadId, pending.reason, { silent: true });
          }
        }
      }
    },
    [
      applySessionModelFieldsToThread,
      cancelInFlightOlderLoad,
      clearAwaitingTurnStart,
      clearActiveThreadView,
      flushDeferredThreadSessionForget,
      getViewedThreadId,
      modelFieldRevisions,
      pendingCreationsRef,
      purgeThreadSessionState,
      readReceiptGateRef,
      setThreadActiveAttention,
      shared,
      store,
      tRef,
      updatePendingCreations,
    ],
  );
  loadMessagesForThreadRef.current = loadMessagesForThread;

  const isChatTranscriptVisibleFor = useCallback(
    (threadId: string): boolean => {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') {
        return false;
      }
      return getViewedThreadId() === threadId;
    },
    [getViewedThreadId],
  );

  const scheduleCoalescedHistoryRefresh = useCallback(
    (threadId: string, reason: string) => {
      if (store.getTargetThreadId() !== threadId) return;
      if (
        !isChatTranscriptVisibleFor(threadId) ||
        (store.historyLoadsInFlight.get(threadId) ?? 0) > 0
      ) {
        pendingHistoryRefreshRef.current = { threadId, reason };
        return;
      }
      void loadMessagesForThread(threadId, reason, { silent: true });
    },
    [isChatTranscriptVisibleFor, loadMessagesForThread, store],
  );

  const reconcileHistoryOnTurnEnd = useCallback(
    (threadId: string, reason: string) => {
      if (shared.orcaWorkerViewRef.current?.leadThreadId === threadId) {
        scheduleCoalescedHistoryRefresh(threadId, reason);
        return;
      }
      void loadMessagesForThread(threadId, reason, { silent: true });
    },
    [loadMessagesForThread, scheduleCoalescedHistoryRefresh, shared.orcaWorkerViewRef],
  );

  useEffect(() => {
    const activeId = snapshot.threadId;
    if (!activeId || !isChatTranscriptVisibleFor(activeId)) return;
    const pending = pendingHistoryRefreshRef.current;
    if (!pending || pending.threadId !== activeId) return;
    if ((store.historyLoadsInFlight.get(activeId) ?? 0) > 0) return;
    pendingHistoryRefreshRef.current = null;
    void loadMessagesForThread(activeId, pending.reason, { silent: true });
  }, [
    route,
    snapshot.threadId,
    threadTabsByThread,
    isChatTranscriptVisibleFor,
    loadMessagesForThread,
    store,
  ]);

  const handleLoadOlderMessages = useCallback(
    async (opts?: {
      beforeApply?: () => void;
    }): Promise<{
      loadedCount: number;
      hasMoreOlder: boolean;
      cacheExhaustedOffline?: boolean;
      failed?: boolean;
      cancelled?: boolean;
    }> => {
      const targetThreadId = store.getTargetThreadId();
      const currentSnap = store.getSnapshot();
      if (!targetThreadId || !currentSnap.hasMoreOlder) {
        return { loadedCount: 0, hasMoreOlder: false };
      }
      if (loadingOlderThreadRef.current === targetThreadId) {
        return { loadedCount: 0, hasMoreOlder: currentSnap.hasMoreOlder };
      }
      const cursor = findOldestMessageCursor(currentSnap.messages);
      if (!cursor) {
        store.patch({ hasMoreOlder: false });
        return { loadedCount: 0, hasMoreOlder: false };
      }
      const activeT =
        (shared.activeThreadRef.current?.id === targetThreadId
          ? shared.activeThreadRef.current
          : null) ??
        shared.threadsRef.current.find((t) => t.id === targetThreadId) ??
        (shared.deepLinkThreadRef.current?.id === targetThreadId
          ? shared.deepLinkThreadRef.current
          : null);
      const sideChatBoundary = sideChatHistoryBoundary(activeT, sideChatCreatedAtByThreadRef.current);
      if (historyAfterBoundary(currentSnap.messages, sideChatBoundary).reachedBoundary) {
        return { loadedCount: 0, hasMoreOlder: false };
      }
      const canHitRemote =
        shared.controllerStatusRef.current === 'online' && Boolean(activeT?.executorOnline);

      const loadSeq = ++olderLoadSeqRef.current;
      loadingOlderThreadRef.current = targetThreadId;
      clearOlderSpinnerTimer();
      olderSpinnerTimerRef.current = window.setTimeout(() => {
        olderSpinnerTimerRef.current = null;
        if (
          store.getTargetThreadId() === targetThreadId &&
          loadingOlderThreadRef.current === targetThreadId &&
          olderLoadSeqRef.current === loadSeq
        ) {
          store.patch({ loadingOlder: true });
        }
      }, 120);

      const cancelledToken = Symbol('older-load-cancelled');
      let cancelLoad!: () => void;
      const cancelledPromise = new Promise<typeof cancelledToken>((resolve) => {
        cancelLoad = () => resolve(cancelledToken);
      });
      cancelOlderLoadRef.current = cancelLoad;
      const request = api.loadOlderThreadMessages(targetThreadId, {
        beforeId: cursor.beforeId,
        beforeTs: cursor.beforeTs,
        beforeRowid: cursor.beforeRowid,
        limit: 80,
        clearedAt: store.clearedAt,
        cacheOnly: !canHitRemote,
      });
      void request.catch(() => undefined);

      try {
        const res = await Promise.race([request, cancelledPromise]);
        if (
          res === cancelledToken ||
          store.getTargetThreadId() !== targetThreadId ||
          olderLoadSeqRef.current !== loadSeq
        ) {
          return {
            loadedCount: 0,
            hasMoreOlder: store.getSnapshot().hasMoreOlder,
            cancelled: true,
          };
        }
        if (!canHitRemote && res.messages.length === 0 && res.hasMoreOlder) {
          return {
            loadedCount: 0,
            hasMoreOlder: true,
            cacheExhaustedOffline: true,
          };
        }
        const { merged, addedCount } = mergeOlderMessages(res.messages, store.getSnapshot().messages);
        const nextHasMore = addedCount === 0 ? false : res.hasMoreOlder;
        if (addedCount > 0) {
          opts?.beforeApply?.();
          olderPagesLoadedRef.current = true;
          store.patch({ hasMoreOlder: nextHasMore, messages: merged });
        } else {
          store.patch({ hasMoreOlder: nextHasMore });
        }
        return {
          loadedCount: addedCount,
          hasMoreOlder:
            nextHasMore && !historyAfterBoundary(merged, sideChatBoundary).reachedBoundary,
        };
      } catch (err) {
        if (store.getTargetThreadId() === targetThreadId && olderLoadSeqRef.current === loadSeq) {
          const message = err instanceof Error ? err.message : String(err);
          shared.appendLog({
            at: Date.now(),
            level: 'warn',
            message: `加载更早消息失败: ${message}`,
          });
        }
        return {
          loadedCount: 0,
          hasMoreOlder: store.getSnapshot().hasMoreOlder,
          failed: true,
        };
      } finally {
        if (cancelOlderLoadRef.current === cancelLoad) {
          cancelOlderLoadRef.current = null;
        }
        if (loadingOlderThreadRef.current === targetThreadId && olderLoadSeqRef.current === loadSeq) {
          clearOlderSpinnerTimer();
          loadingOlderThreadRef.current = null;
          store.patch({ loadingOlder: false });
        }
      }
    },
    [clearOlderSpinnerTimer, shared, store],
  );

  const handleLoadWorkDetails = useCallback(
    async (
      ref: ThreadWorkDetailRef,
      opts?: { signal?: AbortSignal; after?: string },
    ): Promise<ThreadWorkDetailsResult> => {
      const targetThreadId = store.getTargetThreadId();
      if (!targetThreadId) return { messages: [], complete: true, nextCursor: null };
      const page = await api.loadThreadWorkDetails(targetThreadId, ref, opts);
      const boundary = sideChatHistoryBoundary(
        shared.activeThreadRef.current?.id === targetThreadId
          ? shared.activeThreadRef.current
          : null,
        sideChatCreatedAtByThreadRef.current,
      );
      return { ...page, messages: historyAfterBoundary(page.messages, boundary).messages };
    },
    [shared.activeThreadRef, store],
  );

  const handleTrimToRecentWindow = useCallback(() => {
    const targetThreadId = store.getTargetThreadId();
    if (!targetThreadId || loadingOlderThreadRef.current === targetThreadId) return;
    store.trimMessages(TRANSCRIPT_TRIM_MIN_MESSAGES, TRANSCRIPT_TRIM_KEEP_MESSAGES);
  }, [store]);

  const armAwaitingTurnStart = useCallback(
    (targetThreadId: string) => {
      if (store.getTargetThreadId() !== targetThreadId) return;
      if (awaitingTurnStartTimerRef.current !== null) {
        window.clearTimeout(awaitingTurnStartTimerRef.current);
      }
      store.patch({ awaitingTurnStart: true });
      awaitingTurnStartTimerRef.current = window.setTimeout(() => {
        awaitingTurnStartTimerRef.current = null;
        if (store.getTargetThreadId() !== targetThreadId || !store.getSnapshot().awaitingTurnStart) {
          return;
        }
        store.patch({ awaitingTurnStart: false });
        void loadMessagesForThread(targetThreadId, 'awaiting-turn-timeout', { silent: true });
      }, 15_000);
    },
    [loadMessagesForThread, store],
  );

  const openThread = useCallback(
    async (
      thread: UnifiedThread,
      targetNav?: 'buddy' | 'threads',
      opts?: {
        syncUrl?: boolean;
        replaceHistory?: boolean;
        hash?: string;
        buddyId?: string;
        prefetchedData?: Awaited<ReturnType<typeof api.getThreadMessages>>;
        prefetchedModelPatchRev?: number;
      },
    ) => {
      const prevId = store.getTargetThreadId();
      const sameThread = prevId === thread.id;
      const isOffline = shared.controllerStatusRef.current !== 'online';
      if (!sameThread && prevId) {
        void api.flushCache();
      }
      if (!sameThread) {
        store.liveRevision += 1;
        threadOpenEpochRef.current += 1;
        pendingSubscribeThreadIdRef.current = null;
      }
      const openRev = store.liveRevision;
      const openEpoch = threadOpenEpochRef.current;
      const startFreshRev = store.freshRevision;
      const openSeq =
        sameThread && isOffline && !opts?.prefetchedData
          ? messageLoadSeqRef.current
          : ++messageLoadSeqRef.current;
      shared.setDeepLinkUnavailableId(null);

      let hasImmediateCache = false;
      const pendingForThread = pendingCreationsRef.current[thread.id];
      const liveSnapshot = api.peekThreadLiveState(thread.id);
      let shouldReadIndexedDbCache = false;

      store.batch(() => {
        store.setThreadId(thread.id);
        if (!sameThread) {
          store.patch({ freshHistoryThreadId: null });
        }
        const initialUsage =
          liveSnapshot?.sessionUsage ??
          (sameThread && store.getSnapshot().sessionUsage?.threadId === thread.id
            ? store.getSnapshot().sessionUsage!.usage
            : undefined);
        store.patch({
          modelRetry: liveSnapshot?.modelRetry
            ? { threadId: thread.id, progress: liveSnapshot.modelRetry }
            : null,
          backgroundToolWait: liveSnapshot?.backgroundToolWait
            ? { threadId: thread.id, status: liveSnapshot.backgroundToolWait }
            : null,
          liveGeneration: liveSnapshot?.generation
            ? { threadId: thread.id, generation: liveSnapshot.generation }
            : null,
          sessionUsage: initialUsage ? { threadId: thread.id, usage: initialUsage } : null,
        });
        if (!sameThread) {
          store.patch({ pendingInteractionsKnown: false });
          if (!opts?.prefetchedData) {
            const warmedByPrefetch = api.hasUnopenedThreadPrefetch(thread.id);
            const memCached = api.peekCachedThreadMessages(thread.id);
            if (pendingForThread && !memCached) {
              hasImmediateCache = true;
              const optimisticList = mergeMessagesWithPendingCreation([], pendingForThread);
              resetOlderMessagesState(false, null);
              resetInputProjection();
              if (liveSnapshot?.inputProjection) {
                store.applyInputProjection(thread.id, liveSnapshot.inputProjection);
              }
              store.patch({
                messages: optimisticList,
                pendingInteractions: liveSnapshot?.pendingInteractions ?? [],
                streaming: liveSnapshot?.streaming ?? EMPTY_STREAMING,
                inTurn:
                  Boolean(liveSnapshot?.inTurn) ||
                  isCreationRunning(pendingForThread),
                loadingMessages: false,
              });
            } else if (memCached) {
              hasImmediateCache = true;
              if (warmedByPrefetch && memCached.session) {
                applySessionModelFieldsToThread(thread.id, memCached.session, {
                  readStartedAtRev: 0,
                });
              }
              rememberSideChatCreatedAt(thread.id, memCached.session);
              const unwrappedCached = unwrapMessages(memCached.messages);
              const cachedMsgs = mergeMessagesWithPendingCreation(unwrappedCached, pendingForThread);
              const cachedHasMore =
                memCached.hasMoreOlder !== undefined
                  ? memCached.hasMoreOlder
                  : unwrappedCached.length >= 80;
              resetOlderMessagesState(cachedHasMore, extractSessionClearedAt(memCached.session));
              resetInputProjection();
              if (liveSnapshot?.inputProjection) {
                store.applyInputProjection(thread.id, liveSnapshot.inputProjection);
              }
              const cachedUsage =
                liveSnapshot?.sessionUsage ?? extractSessionUsageFromRecord(memCached.session);
              store.patch({
                messages: cachedMsgs,
                pendingInteractions:
                  liveSnapshot && liveSnapshot.pendingInteractions.length > 0
                    ? liveSnapshot.pendingInteractions
                    : Array.isArray(memCached.pendingInteractions)
                      ? memCached.pendingInteractions
                      : [],
                streaming: liveSnapshot?.streaming ?? EMPTY_STREAMING,
                ...(cachedUsage
                  ? { sessionUsage: { threadId: thread.id, usage: cachedUsage } }
                  : {}),
                inTurn:
                  Boolean(liveSnapshot?.inTurn) ||
                  Boolean(memCached.inTurn) ||
                  Boolean(pendingForThread && isCreationRunning(pendingForThread)),
                loadingMessages: false,
              });
            } else {
              resetOlderMessagesState(false, null);
              resetInputProjection();
              if (liveSnapshot?.inputProjection) {
                store.applyInputProjection(thread.id, liveSnapshot.inputProjection);
              }
              store.patch({
                messages: [],
                pendingInteractions: liveSnapshot?.pendingInteractions ?? [],
                streaming: liveSnapshot?.streaming ?? EMPTY_STREAMING,
                inTurn: Boolean(liveSnapshot?.inTurn) || hasRunningTurn(thread),
                ...(isOffline ? { loadingMessages: true } : {}),
              });
              shouldReadIndexedDbCache = true;
            }
          } else {
            resetOlderMessagesState(false, null);
            resetInputProjection();
            if (liveSnapshot?.inputProjection) {
              store.applyInputProjection(thread.id, liveSnapshot.inputProjection);
            }
            store.patch({
              messages: [],
              pendingInteractions: liveSnapshot?.pendingInteractions ?? [],
              streaming: liveSnapshot?.streaming ?? EMPTY_STREAMING,
              inTurn: Boolean(liveSnapshot?.inTurn) || hasRunningTurn(thread),
            });
          }
        }
      });

      if (shouldReadIndexedDbCache) {
        void api
          .getCachedThreadMessages(thread.id)
          .then((cached) => {
            if (
              store.getTargetThreadId() !== thread.id ||
              threadOpenEpochRef.current !== openEpoch ||
              store.freshRevision !== startFreshRev ||
              store.liveRevision !== openRev
            ) {
              return;
            }
            if (cached) {
              if (cached.session) {
                applySessionModelFieldsToThread(thread.id, cached.session);
              }
              const unwrappedCached = unwrapMessages(cached.messages);
              const cachedHasMore =
                cached.hasMoreOlder !== undefined
                  ? cached.hasMoreOlder
                  : unwrappedCached.length >= 80;
              const liveSnap = api.peekThreadLiveState(thread.id);
              const cachedUsage =
                liveSnap?.sessionUsage ?? extractSessionUsageFromRecord(cached.session);
              store.batch(() => {
                resetOlderMessagesState(cachedHasMore, extractSessionClearedAt(cached.session));
                store.patch({
                  messages: unwrappedCached,
                  pendingInteractions: Array.isArray(cached.pendingInteractions)
                    ? cached.pendingInteractions
                    : [],
                  ...(cachedUsage
                    ? { sessionUsage: { threadId: thread.id, usage: cachedUsage } }
                    : {}),
                  inTurn: Boolean(cached.inTurn) || Boolean(liveSnap?.inTurn),
                  loadingMessages: false,
                });
              });
            } else if (isOffline) {
              store.patch({ loadingMessages: false });
            }
          })
          .catch(() => {
            if (
              isOffline &&
              store.getTargetThreadId() === thread.id &&
              threadOpenEpochRef.current === openEpoch
            ) {
              store.patch({ loadingMessages: false });
            }
          });
      }

      if (opts?.syncUrl !== false) {
        const curRoute = routeRef.current;
        const rememberedTabId = resolveActiveThreadTabId(
          getThreadTabsState(threadTabsRef.current, thread.id),
        );
        const targetTabId =
          rememberedTabId !== THREAD_CHAT_TAB_ID && !opts?.hash ? rememberedTabId : undefined;
        const resolvedNav = targetNav ?? (thread.isBuddyThread ? 'buddy' : 'threads');
        if (resolvedNav === 'buddy') {
          const matchingBuddy =
            shared.buddiesRef.current.find(
              (b) =>
                b.canonicalThreadId === thread.id ||
                b.memberThreadIds?.includes(thread.id) ||
                (b.executorId === thread.executorId && b.sessionIds.includes(thread.sessionId)) ||
                (thread.companionId != null &&
                  ((b.executorId === thread.executorId && b.botId === thread.companionId) ||
                    b.memberKeys?.some(
                      (m) => m.executorId === thread.executorId && m.botId === thread.companionId,
                    ))),
            ) ?? null;
          const explicitBuddy = opts?.buddyId
            ? (shared.buddiesRef.current.find((b) => b.id === opts.buddyId) ?? null)
            : null;
          const targetBuddy = explicitBuddy ?? matchingBuddy;
          const targetBuddyId =
            opts?.buddyId ??
            matchingBuddy?.id ??
            (curRoute.kind === 'buddy' ? curRoute.buddyId : shared.activeBuddyIdRef.current) ??
            'buddy:cindy';
          if (targetBuddy && shared.activeBuddyIdRef.current !== targetBuddy.id) {
            shared.setActiveBuddyId(targetBuddy.id);
            try {
              localStorage.setItem(LAST_BUDDY_STORAGE_KEY, targetBuddy.id);
            } catch {
              undefined;
            }
          }
          navigate(
            {
              kind: 'buddy',
              buddyId: targetBuddyId,
              threadId: thread.id,
              ...(targetTabId ? { tabId: targetTabId } : {}),
            },
            opts?.replaceHistory ?? false,
            opts?.hash ? { hash: opts.hash } : undefined,
          );
        } else {
          navigate(
            {
              kind: 'threads',
              statusMode: thread.status === 'archived' ? 'archived' : 'active',
              threadId: thread.id,
              ...(targetTabId ? { tabId: targetTabId } : {}),
            },
            opts?.replaceHistory ?? false,
            opts?.hash ? { hash: opts.hash } : undefined,
          );
        }
      }

      const releasePreviousSubscription = () => {
        const prevSub = subscribedThreadIdRef.current;
        if (prevSub && prevSub !== thread.id) {
          subscribedThreadIdRef.current = null;
          void api.unsubscribeThread(prevSub).catch(() => undefined);
        }
      };

      if (opts?.prefetchedData) {
        store.freshRevision += 1;
        if (opts.prefetchedData.session) {
          applySessionModelFieldsToThread(thread.id, opts.prefetchedData.session, {
            readStartedAtRev: opts.prefetchedModelPatchRev,
            freshRead: true,
            sessionKnown: opts.prefetchedData.sessionKnown,
          });
        }
        const nextMessages = unwrapMessages(opts.prefetchedData.messages);
        const nextInTurn = Boolean(opts.prefetchedData.inTurn);
        const prefetchedHasMore =
          opts.prefetchedData.hasMoreOlder !== undefined
            ? opts.prefetchedData.hasMoreOlder
            : nextMessages.length >= 80;
        store.batch(() => {
          resetOlderMessagesState(
            prefetchedHasMore,
            extractSessionClearedAt(opts.prefetchedData!.session),
          );
          store.patch({
            freshHistoryThreadId: thread.id,
            messages: nextMessages,
            pendingInteractions: Array.isArray(opts.prefetchedData!.pendingInteractions)
              ? opts.prefetchedData!.pendingInteractions
              : [],
            pendingInteractionsKnown: opts.prefetchedData!.pendingInteractionsKnown !== false,
            loadingMessages: false,
          });
          if (store.liveRevision === openRev && messageLoadSeqRef.current === openSeq) {
            store.patch({ inTurn: nextInTurn });
            store.updateStreaming((prev) =>
              reconcileStreamingWithMessages(prev, nextMessages, nextInTurn),
            );
          }
        });
        void api
          .getThreadInputProjection(thread.id)
          .then((proj) => store.applyInputProjection(thread.id, proj))
          .catch(() => undefined);
        const startIntentRev = modelIntentRevisionRef.current;
        void api
          .getThreadModelSwitchIntent(thread.id)
          .then((intent) => {
            if (
              store.getTargetThreadId() === thread.id &&
              modelIntentRevisionRef.current === startIntentRev
            ) {
              modelSwitchIntentsByThreadRef.current.set(thread.id, intent);
              store.patch({ modelSwitchIntent: intent });
            }
          })
          .catch(() => undefined);
        if (thread.executorOnline && shared.controllerStatusRef.current === 'online') {
          await subscribeActiveThread(thread.id, subscribedThreadIdRef.current ?? prevId);
        } else {
          releasePreviousSubscription();
          pendingSubscribeThreadIdRef.current = thread.id;
        }
        return;
      }

      if (isOffline) {
        releasePreviousSubscription();
        needsThreadResubscribeRef.current = true;
        pendingSubscribeThreadIdRef.current = thread.id;
        return;
      }

      if (pendingForThread && !pendingForThread.sessionCreated) {
        releasePreviousSubscription();
        pendingSubscribeThreadIdRef.current = thread.id;
        return;
      }

      if (thread.executorOnline) {
        await subscribeActiveThread(thread.id, subscribedThreadIdRef.current ?? prevId);
      } else {
        releasePreviousSubscription();
        pendingSubscribeThreadIdRef.current = thread.id;
      }
      if (store.getTargetThreadId() !== thread.id || messageLoadSeqRef.current !== openSeq) {
        return;
      }
      await loadMessagesForThread(thread.id, 'open', { silent: sameThread || hasImmediateCache });
    },
    [
      applySessionModelFieldsToThread,
      loadMessagesForThread,
      navigate,
      pendingCreationsRef,
      rememberSideChatCreatedAt,
      resetInputProjection,
      resetOlderMessagesState,
      routeRef,
      shared,
      store,
      subscribeActiveThread,
      threadTabsRef,
    ],
  );

  const selectBuddy = useCallback(
    (
      buddy: BuddyProfile,
      { availableThreads, replaceHistory = false, openChat = false }: {
        availableThreads?: UnifiedThread[];
        replaceHistory?: boolean;
        openChat?: boolean;
      } = {},
    ) => {
      shared.setActiveBuddyId(buddy.id);
      shared.setDeepLinkUnavailableId(null);
      try {
        localStorage.setItem(LAST_BUDDY_STORAGE_KEY, buddy.id);
      } catch {
        undefined;
      }
      const pool = availableThreads ?? shared.threadsRef.current;
      let primary = pickPrimaryThreadForBuddy(pool, buddy);
      if (!primary || (openChat && primary.id !== buddy.canonicalThreadId)) {
        primary = buildBuddyCanonicalStub(buddy) ?? primary;
      }
      if (primary) {
        const rememberedTabId = resolveActiveThreadTabId(
          getThreadTabsState(threadTabsRef.current, primary.id),
        );
        const targetTabId =
          !openChat && rememberedTabId !== THREAD_CHAT_TAB_ID ? rememberedTabId : undefined;
        navigate(
          {
            kind: 'buddy',
            buddyId: buddy.id,
            threadId: primary.id,
            ...(targetTabId ? { tabId: targetTabId } : {}),
          },
          replaceHistory,
        );
        void openThread(primary, 'buddy', { syncUrl: false, buddyId: buddy.id });
      } else {
        clearActiveThreadView();
        navigate({ kind: 'buddy', buddyId: buddy.id }, replaceHistory);
      }
    },
    [clearActiveThreadView, navigate, openThread, shared, threadTabsRef],
  );

  const hasRenderedMessages = useMemo(() => {
    if (snapshot.messages.length === 0) return false;
    const viewed = snapshot.threadId
      ? (threads.find((t) => t.id === snapshot.threadId) ??
        (deepLinkThread?.id === snapshot.threadId ? deepLinkThread : null) ?? {
          id: snapshot.threadId,
        })
      : null;
    return hasMessageAfterBoundary(
      snapshot.messages,
      sideChatHistoryBoundary(viewed, sideChatCreatedAtByThreadRef.current),
    );
  }, [snapshot.messages, snapshot.threadId, threads, deepLinkThread]);

  return {
    store,
    snapshot,
    hasRenderedMessages,
    olderPagesLoadedRef,
    captureScrollAnchorRef,
    modelSwitchIntentsByThreadRef,
    modelIntentRevisionRef,
    getThreadModelIntentRev,
    bumpThreadModelIntentRev,
    sideChatCreatedAtByThreadRef,
    messageLoadSeqRef,
    threadOpenEpochRef,
    needsThreadResubscribeRef,
    pendingSubscribeThreadIdRef,
    subscribedThreadIdRef,
    loadMessagesForThreadRef,
    registerScrollAnchorCapture,
    clearAwaitingTurnStart,
    cancelInFlightOlderLoad,
    resetOlderMessagesState,
    resetInputProjection,
    clearActiveThreadView,
    forgetThreadSessionState,
    forgetDeviceSessionState,
    flushDeferredThreadSessionForget,
    clearThreadSessionState,
    getSessionModelPatchRev,
    getSessionModelFieldRev,
    applySessionModelFieldsToThread,
    subscribeActiveThread,
    loadMessagesForThread,
    scheduleCoalescedHistoryRefresh,
    reconcileHistoryOnTurnEnd,
    handleLoadOlderMessages,
    handleLoadWorkDetails,
    handleTrimToRecentWindow,
    armAwaitingTurnStart,
    openThread,
    selectBuddy,
  };
}
