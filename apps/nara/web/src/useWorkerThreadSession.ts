/**
 * Independent live conversation state hook for a secondary (Orca Worker) thread pane.
 *
 * Mirrors the primary thread lifecycle in `App.tsx` (cache-first messages, concurrent
 * subscription without displacing Lead, live streaming snapshots, pending interactions,
 * queued input projection, older pagination, send/abort/model-switch) while remaining
 * strictly scoped to `workerThread.id`.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { SESSION_SYNC_CHANNEL, type UnsentInputMutation } from '@cindy/device-link';
import { isQueueEffectivelyPaused } from '@cindy/maker-shared/queue';
import { api } from './api';
import { settlesMakerTurn, type ModelRetryProgress } from './modelRetry';
import type { LiveGeneration } from './liveGeneration';
import {
  INPUT_RETAINED_UNSENT_ERROR_CODE,
  normalizeInputProjection,
  shouldAcceptInputProjection,
} from './net/browserRuntime';
import type { NaraSerializedAttachment } from './attachments';
import {
  applyHistoryWorkPatchToMessages,
  HISTORY_VIEW_CHANGED_CHANNEL,
  HISTORY_WORK_PATCH_CHANNEL,
  HISTORY_WORK_ROLE,
  isHistoryWorkPatch,
  isMessageCoveredByHistoryWork,
  type HistoryWorkReference,
} from './historyView';
import { applyLivePlanRewrite, replayLivePlanRewrites, type LivePlanRewrite } from './agentPlan';
import {
  applyRevalidatedOlderPage,
  extractDeletedMessageIds,
  extractSessionClearedAt,
  mergeFreshLatestPage,
  parseMessageTimestamp,
  removeDeletedMessages,
  unwrapMessages,
} from './messageOrder';
import { upsertPushedMessage } from './pendingThreadCreation';
import { READ_RECEIPT_DWELL_MS, READ_RECEIPT_TAIL_SLACK_PX, ReadReceiptGate } from './readReceipt';
import type { SlashCommandRange } from './slashCommands';
import {
  applyStreamingText,
  EMPTY_STREAMING,
  reconcileStreamingOnAssistantMessage,
  type StreamingState,
} from './streamingReconcile';
import {
  applyTurnCostPatchToMessages,
  buildTurnCostAgentMetaPatch,
} from './transcriptModel';
import type {
  InteractionRequest,
  PendingInteractionEntry,
  QueuedInputItem,
  RawMessage,
  SwitchThreadModelPayload,
  SwitchThreadModelResult,
  ThreadInputProjection,
  ThreadModelSwitchIntent,
  UnifiedThread,
} from './types';

function normalizeModelSwitchIntent(raw: unknown): ThreadModelSwitchIntent | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Record<string, unknown>;
  if (typeof obj.targetAgentKind !== 'string' || typeof obj.model !== 'string') return null;
  return raw as ThreadModelSwitchIntent;
}

function classifyActivityPhase(phase: string): 'running' | 'interaction' | 'completed' | 'error' | 'other' {
  const lower = phase.toLowerCase();
  if (lower === 'running' || lower === 'streaming' || lower === 'tool' || lower === 'thinking') {
    return 'running';
  }
  if (lower === 'needs-interaction' || lower === 'awaiting_interaction' || lower === 'interaction') {
    return 'interaction';
  }
  if (lower === 'completed' || lower === 'done' || lower === 'idle') return 'completed';
  if (lower === 'error' || lower === 'failed') return 'error';
  return 'other';
}

export interface UseWorkerThreadSessionResult {
  messages: RawMessage[];
  streaming: StreamingState;
  pendingInteractions: PendingInteractionEntry[];
  pendingInteractionsKnown: boolean;
  inputProjection: ThreadInputProjection | null;
  modelSwitchIntent: ThreadModelSwitchIntent | null;
  inTurn: boolean;
  modelRetry: ModelRetryProgress | null;
  liveGeneration: LiveGeneration | null;
  awaitingTurnStart: boolean;
  loadingMessages: boolean;
  historyFresh: boolean;
  hasMoreOlder: boolean;
  loadingOlder: boolean;
  onLoadOlder: (opts?: { beforeApply?: () => void }) => Promise<{
    loadedCount: number;
    hasMoreOlder: boolean;
    cacheExhaustedOffline?: boolean;
    failed?: boolean;
  }>;
  onLoadWorkDetails: (
    ref: HistoryWorkReference & { revision?: string },
    opts?: { signal?: AbortSignal; after?: string },
  ) => Promise<{ messages: RawMessage[]; complete: boolean; nextCursor?: string | null }>;
  workDetailsInvalidationRev: number;
  onTrimToRecentWindow: () => void;
  onRegisterScrollAnchorCapture: (capture: (() => void) | null) => void;
  onSend: (
    text: string,
    mode: 'send' | 'steer' | 'enqueue',
    attachments?: readonly NaraSerializedAttachment[],
    opts?: { clientId?: string; slashCommandRanges?: readonly SlashCommandRange[] },
  ) => Promise<void>;
  onAbort: () => Promise<void>;
  onResumeQueue: () => Promise<void>;
  onRetryInputError: (confirmedRecoveryClientId: string | null) => Promise<void>;
  onClearInputError: () => Promise<void>;
  onCancelAutoContinue: () => Promise<void>;
  onRemoveQueuedInput: (clientId: string) => Promise<void>;
  onMoveQueuedInput: (clientId: string, anchorId: string, direction: 'up' | 'down') => Promise<void>;
  onMutateUnsentInput: (mutation: UnsentInputMutation) => Promise<void>;
  onWithdrawQueuedInput: (
    threadId: string,
    clientId: string,
    opts?: { hadEditLock?: boolean },
  ) => Promise<{ removed: boolean; inputProjection: ThreadInputProjection | null }>;
  onGetQueuedInputReceipt: (
    threadId: string,
    clientId: string,
    opts?: { hadEditLock?: boolean; sinceTimestamp?: number },
  ) => Promise<{
    state: 'removed' | 'accepted' | 'pending' | 'unknown';
    inputProjection: ThreadInputProjection | null;
  }>;
  onSetQueuedInputEditLock: (
    threadId: string,
    clientId: string,
    locked: boolean,
  ) => Promise<ThreadInputProjection | null>;
  onSteerQueuedInput: (item: QueuedInputItem) => Promise<boolean>;
  onResolveInteraction: (requestId: string, decision: unknown) => Promise<void>;
  onSwitchModel: (
    threadId: string,
    payload: SwitchThreadModelPayload,
  ) => Promise<SwitchThreadModelResult>;
}

const EMPTY_WORKER_MESSAGES: RawMessage[] = [];

export function useWorkerThreadSession({
  workerThread,
  enabled,
  controllerOnline,
  covered = false,
  onToast,
}: {
  workerThread: UnifiedThread | null;
  enabled: boolean;
  controllerOnline: boolean;
  covered?: boolean;
  onToast?: (message: string, kind?: 'info' | 'error') => void;
}): UseWorkerThreadSessionResult {
  const threadId = enabled && workerThread ? workerThread.id : null;
  const workerNeedsAttention = Boolean(enabled && workerThread?.needsYou);
  const threadRef = useRef<UnifiedThread | null>(workerThread);
  threadRef.current = workerThread;
  const threadIdRef = useRef<string | null>(threadId);
  threadIdRef.current = threadId;
  const coveredRef = useRef(covered);
  coveredRef.current = covered;

  const [hydratedThreadId, setHydratedThreadId] = useState<string | null>(null);
  const hydratedThreadIdRef = useRef<string | null>(null);
  hydratedThreadIdRef.current = hydratedThreadId;
  const [messages, setMessages] = useState<RawMessage[]>([]);
  const isHydratedForThread = Boolean(threadId && hydratedThreadId === threadId);
  const effectiveMessages = isHydratedForThread ? messages : EMPTY_WORKER_MESSAGES;
  const messagesRef = useRef<RawMessage[]>([]);
  messagesRef.current = effectiveMessages;

  const [streaming, setStreaming] = useState<StreamingState>(EMPTY_STREAMING);
  const [pendingInteractions, setPendingInteractions] = useState<PendingInteractionEntry[]>([]);
  const [pendingInteractionsKnown, setPendingInteractionsKnown] = useState(true);
  const [inputProjection, setInputProjection] = useState<ThreadInputProjection | null>(null);
  const inputProjectionRef = useRef<ThreadInputProjection | null>(null);
  inputProjectionRef.current = inputProjection;
  const applyInputProjection = useCallback(
    (targetThreadId: string, next: ThreadInputProjection | null): boolean => {
      if (threadIdRef.current !== targetThreadId || !next) return false;
      if (!shouldAcceptInputProjection(inputProjectionRef.current, next)) return false;
      inputProjectionRef.current = next;
      setInputProjection(next);
      return true;
    },
    [],
  );
  const [modelSwitchIntent, setModelSwitchIntent] = useState<ThreadModelSwitchIntent | null>(null);
  const [inTurn, setInTurn] = useState(false);
  const [modelRetry, setModelRetry] = useState<ModelRetryProgress | null>(null);
  const [liveGeneration, setLiveGeneration] = useState<LiveGeneration | null>(null);
  const [awaitingTurnStart, setAwaitingTurnStart] = useState(false);
  const [loadingMessages, setLoadingMessages] = useState(false);
  const [hasMoreOlder, setHasMoreOlder] = useState(false);
  const effectiveHasMoreOlder = isHydratedForThread ? hasMoreOlder : false;
  const hasMoreOlderRef = useRef(false);
  hasMoreOlderRef.current = effectiveHasMoreOlder;
  const [loadingOlder, setLoadingOlder] = useState(false);

  const clearedAtRef = useRef<number | null>(null);
  const loadSeqRef = useRef(0);
  const liveRevisionRef = useRef(0);
  // Plan rewrites of the running turn, kept so a history read that started before one of them
  // cannot put the older plan back.
  const livePlanRewritesRef = useRef<LivePlanRewrite[]>([]);
  const prevSubscribedIdRef = useRef<string | null>(null);
  const captureScrollAnchorRef = useRef<(() => void) | null>(null);
  const awaitingTimerRef = useRef<number | null>(null);
  const readReceiptGateRef = useRef(new ReadReceiptGate());
  const [readReceiptTick, setReadReceiptTick] = useState(0);
  const [freshHistoryThreadId, setFreshHistoryThreadId] = useState<string | null>(null);
  const [freshHistoryRev, setFreshHistoryRev] = useState(0);
  const historyLoadsInFlightRef = useRef(new Map<string, number>());
  const pendingHistoryRefreshRef = useRef<string | null>(null);
  const loadMessagesRef = useRef<
    ((targetId: string, opts?: { silent?: boolean; forceReplace?: boolean }) => Promise<void>) | null
  >(null);
  const [historyLoadsRev, setHistoryLoadsRev] = useState(0);
  const [workDetailsInvalidationRev, setWorkDetailsInvalidationRev] = useState(0);

  const clearAwaitingTurnStart = useCallback(() => {
    if (awaitingTimerRef.current !== null) {
      window.clearTimeout(awaitingTimerRef.current);
      awaitingTimerRef.current = null;
    }
    setAwaitingTurnStart(false);
  }, []);

  const loadMessages = useCallback(
    async (targetId: string, opts?: { silent?: boolean; forceReplace?: boolean }) => {
      const seq = ++loadSeqRef.current;
      const revAtStart = liveRevisionRef.current;
      if (pendingHistoryRefreshRef.current === targetId) {
        pendingHistoryRefreshRef.current = null;
      }
      historyLoadsInFlightRef.current.set(
        targetId,
        (historyLoadsInFlightRef.current.get(targetId) ?? 0) + 1,
      );
      setHistoryLoadsRev((n) => n + 1);
      if (!opts?.silent) {
        setLoadingMessages(true);
      }
      try {
        const res = await api.getThreadMessages(targetId, 80);
        if (threadIdRef.current !== targetId || loadSeqRef.current !== seq) return;
        const fresh = replayLivePlanRewrites(
          unwrapMessages(res.messages),
          livePlanRewritesRef.current,
          targetId,
          revAtStart,
        );
        const prevClearedAt = clearedAtRef.current;
        const freshClearedAt = extractSessionClearedAt(res.session);
        clearedAtRef.current = freshClearedAt;
        const freshHasMore = Boolean(res.hasMoreOlder);
        if (opts?.forceReplace) {
          messagesRef.current = fresh;
          setMessages(fresh);
          setHasMoreOlder(freshHasMore);
        } else {
          const merged = mergeFreshLatestPage({
            prevMessages: messagesRef.current,
            prevHasMoreOlder: hasMoreOlderRef.current,
            prevClearedAt,
            freshPage: fresh,
            freshHasMoreOlder: freshHasMore,
            freshClearedAt,
          });
          messagesRef.current = merged.messages;
          setMessages(merged.messages);
          setHasMoreOlder(merged.hasMoreOlder);
        }
        setFreshHistoryThreadId(targetId);
        setFreshHistoryRev((n) => n + 1);
        // Preserve newer live state if streaming/activity/interaction events arrived mid-read.
        if (liveRevisionRef.current === revAtStart) {
          const latestLive = api.peekThreadLiveState(targetId);
          if (latestLive) {
            setInTurn(latestLive.inTurn);
            if (latestLive.inTurn) clearAwaitingTurnStart();
            setPendingInteractions(latestLive.pendingInteractions);
            setPendingInteractionsKnown(true);
            if (latestLive.inputProjection) {
              applyInputProjection(targetId, latestLive.inputProjection);
            }
          } else {
            if (Array.isArray(res.pendingInteractions)) {
              setPendingInteractions(res.pendingInteractions);
              setPendingInteractionsKnown(true);
            }
            if (typeof res.inTurn === 'boolean') {
              setInTurn(res.inTurn);
              if (res.inTurn) clearAwaitingTurnStart();
            }
          }
        }
        void api
          .getThreadInputProjection(targetId)
          .then((proj) => {
            if (threadIdRef.current === targetId && liveRevisionRef.current === revAtStart) {
              if (proj) {
                applyInputProjection(targetId, proj);
              } else if (!inputProjectionRef.current) {
                inputProjectionRef.current = null;
                setInputProjection(null);
              }
            }
          })
          .catch(() => undefined);
      } catch {
        // Keep cached messages visible if runner is temporarily offline/unreachable.
      } finally {
        const remaining = (historyLoadsInFlightRef.current.get(targetId) ?? 1) - 1;
        if (remaining <= 0) {
          historyLoadsInFlightRef.current.delete(targetId);
        } else {
          historyLoadsInFlightRef.current.set(targetId, remaining);
        }
        setHistoryLoadsRev((n) => n + 1);
        if (threadIdRef.current === targetId && loadSeqRef.current === seq) {
          setLoadingMessages(false);
        }
        if (remaining <= 0 && pendingHistoryRefreshRef.current === targetId) {
          const tabHidden =
            typeof document !== 'undefined' && document.visibilityState === 'hidden';
          if (!tabHidden && threadIdRef.current === targetId) {
            pendingHistoryRefreshRef.current = null;
            void loadMessagesRef.current?.(targetId, { silent: true });
          }
        }
      }
    },
    [clearAwaitingTurnStart],
  );
  loadMessagesRef.current = loadMessages;

  const scheduleCoalescedHistoryRefresh = useCallback(
    (targetId: string) => {
      if (threadIdRef.current !== targetId) return;
      const tabHidden =
        typeof document !== 'undefined' && document.visibilityState === 'hidden';
      if (tabHidden || (historyLoadsInFlightRef.current.get(targetId) ?? 0) > 0) {
        pendingHistoryRefreshRef.current = targetId;
        return;
      }
      void loadMessages(targetId, { silent: true });
    },
    [loadMessages],
  );

  // Flush any worker history invalidation deferred while the browser tab was hidden.
  useEffect(() => {
    if (typeof document === 'undefined') return;
    const onVisibilityChange = () => {
      if (document.visibilityState === 'hidden') return;
      const activeId = threadIdRef.current;
      if (!activeId || pendingHistoryRefreshRef.current !== activeId) return;
      if ((historyLoadsInFlightRef.current.get(activeId) ?? 0) > 0) return;
      pendingHistoryRefreshRef.current = null;
      void loadMessagesRef.current?.(activeId, { silent: true });
    };
    document.addEventListener('visibilitychange', onVisibilityChange);
    return () => {
      document.removeEventListener('visibilitychange', onVisibilityChange);
    };
  }, []);

  const workerAvailable = Boolean(controllerOnline && workerThread?.executorOnline);

  // Hydrate cached / live snapshot immediately whenever the active worker thread changes
  useEffect(() => {
    pendingHistoryRefreshRef.current = null;
    setFreshHistoryThreadId(null);
    if (!threadId) {
      setHydratedThreadId(null);
      hydratedThreadIdRef.current = null;
      setMessages([]);
      messagesRef.current = [];
      setStreaming(EMPTY_STREAMING);
      setPendingInteractions([]);
      setPendingInteractionsKnown(true);
      inputProjectionRef.current = null;
      setInputProjection(null);
      setModelSwitchIntent(null);
      setInTurn(false);
      setModelRetry(null);
      setLiveGeneration(null);
      clearAwaitingTurnStart();
      setLoadingMessages(false);
      setHasMoreOlder(false);
      setLoadingOlder(false);
      clearedAtRef.current = null;
      return;
    }

    const mem = api.peekCachedThreadMessages(threadId);
    const live = api.peekThreadLiveState(threadId);
    const initialMsgs = mem ? unwrapMessages(mem.messages) : [];
    setHydratedThreadId(threadId);
    hydratedThreadIdRef.current = threadId;
    messagesRef.current = initialMsgs;
    setMessages(initialMsgs);
    setHasMoreOlder(Boolean(mem?.hasMoreOlder));
    clearedAtRef.current = extractSessionClearedAt(mem?.session);
    setStreaming(live?.streaming ?? EMPTY_STREAMING);
    setPendingInteractions(live?.pendingInteractions ?? mem?.pendingInteractions ?? []);
    setPendingInteractionsKnown(true);
    const initialProj = live?.inputProjection ?? null;
    inputProjectionRef.current = initialProj;
    setInputProjection(initialProj);
    setInTurn(live?.inTurn ?? mem?.inTurn ?? Boolean(threadRef.current?.running));
    setModelRetry(live?.modelRetry ?? null);
    setLiveGeneration(live?.generation ?? null);
    clearAwaitingTurnStart();
    setModelSwitchIntent(null);

    let cancelled = false;
    if (!mem) {
      void api.getCachedThreadMessages(threadId).then((cached) => {
        if (cancelled || threadIdRef.current !== threadId || !cached) return;
        if (messagesRef.current.length === 0) {
          const rows = unwrapMessages(cached.messages);
          messagesRef.current = rows;
          setMessages(rows);
          setHasMoreOlder(Boolean(cached.hasMoreOlder));
        }
      });
    }

    return () => {
      cancelled = true;
    };
  }, [threadId, clearAwaitingTurnStart]);

  // Subscribe and rehydrate from the worker's runner whenever the target thread changes
  // or its execution device comes back online.
  useEffect(() => {
    const prevId = prevSubscribedIdRef.current;
    if (!threadId) {
      if (prevId) {
        prevSubscribedIdRef.current = null;
        void api.unsubscribeThread(prevId).catch(() => undefined);
      }
      return;
    }

    let cancelled = false;
    prevSubscribedIdRef.current = threadId;
    if (workerAvailable) {
      void api.subscribeThread(threadId, prevId && prevId !== threadId ? prevId : null).catch(() => undefined);
      void loadMessages(threadId, { silent: messagesRef.current.length > 0 });
      void api
        .getThreadModelSwitchIntent(threadId)
        .then((intent) => {
          if (!cancelled && threadIdRef.current === threadId) {
            setModelSwitchIntent(intent);
          }
        })
        .catch(() => undefined);
    } else if (prevId && prevId !== threadId) {
      void api.unsubscribeThread(prevId).catch(() => undefined);
    }

    return () => {
      cancelled = true;
    };
  }, [threadId, workerAvailable, loadMessages]);

  // Re-evaluate worker read receipts when window focus or tab visibility changes
  useEffect(() => {
    const onFocusOrVisible = () => {
      readReceiptGateRef.current.resetRetries();
      setReadReceiptTick((n) => n + 1);
    };
    window.addEventListener('focus', onFocusOrVisible);
    window.addEventListener('blur', onFocusOrVisible);
    document.addEventListener('visibilitychange', onFocusOrVisible);
    return () => {
      window.removeEventListener('focus', onFocusOrVisible);
      window.removeEventListener('blur', onFocusOrVisible);
      document.removeEventListener('visibilitychange', onFocusOrVisible);
    };
  }, []);

  const hasRenderedMessages = messages.length > 0;
  // Read receipt: clear unread attention on the worker's executing device once the visible
  // collaboration pane has rendered fresh history and the user is at the tail.
  useEffect(() => {
    const gate = readReceiptGateRef.current;
    const scroller = document.querySelector<HTMLElement>('.nara-orca-worker-pane .nara-thread-scroll');
    const isTailVisible = () =>
      !coveredRef.current &&
      scroller !== null &&
      scroller.clientHeight > 0 &&
      scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight <= READ_RECEIPT_TAIL_SLACK_PX;
    const tailVisible = isTailVisible();
    const targetId = gate.next({
      threadId,
      visible: typeof document !== 'undefined' && document.visibilityState === 'visible',
      focused: typeof document !== 'undefined' && document.hasFocus(),
      contentReady:
        threadId !== null &&
        threadId === freshHistoryThreadId &&
        hasRenderedMessages &&
        !loadingMessages &&
        !historyLoadsInFlightRef.current.has(threadId) &&
        tailVisible,
      needsAttention: workerNeedsAttention,
    });
    if (!targetId) {
      const retryDelay = gate.pendingRetryDelay();
      const wakeTimer =
        retryDelay === null
          ? undefined
          : setTimeout(() => setReadReceiptTick((n) => n + 1), retryDelay);
      const watchScroll = Boolean(threadId && scroller && !tailVisible);
      const onScroll = () => {
        if (isTailVisible()) setReadReceiptTick((n) => n + 1);
      };
      if (watchScroll) scroller?.addEventListener('scroll', onScroll, { passive: true });
      return () => {
        clearTimeout(wakeTimer);
        if (watchScroll) scroller?.removeEventListener('scroll', onScroll);
      };
    }
    let retryTimer: ReturnType<typeof setTimeout> | undefined;
    const dwellTimer = setTimeout(() => {
      if (!isTailVisible()) {
        setReadReceiptTick((n) => n + 1);
        return;
      }
      gate.begin(targetId);
      const settle = (delivered: boolean) => {
        const retryDelay = gate.settle(targetId, delivered);
        if (retryDelay !== null) {
          retryTimer = setTimeout(() => setReadReceiptTick((n) => n + 1), retryDelay);
        }
      };
      const stillReading = () =>
        gate.isCurrent(targetId) &&
        document.visibilityState === 'visible' &&
        document.hasFocus() &&
        isTailVisible();
      api.clearThreadAttention(targetId, stillReading).then(
        () => settle(true),
        () => settle(false),
      );
    }, READ_RECEIPT_DWELL_MS);
    return () => {
      clearTimeout(dwellTimer);
      clearTimeout(retryTimer);
    };
  }, [
    threadId,
    workerNeedsAttention,
    hasRenderedMessages,
    loadingMessages,
    historyLoadsRev,
    freshHistoryThreadId,
    freshHistoryRev,
    covered,
    readReceiptTick,
  ]);

  // Feed thread-list attention transitions into the worker gate (covers missed live activity pushes)
  useEffect(() => {
    if (!threadId) return;
    if (readReceiptGateRef.current.observeAttention(threadId, workerNeedsAttention)) {
      setReadReceiptTick((n) => n + 1);
    }
  }, [threadId, workerNeedsAttention]);

  // Ensure secondary subscription is always cleaned up on unmount
  useEffect(() => {
    return () => {
      clearAwaitingTurnStart();
      const last = prevSubscribedIdRef.current;
      if (last) {
        prevSubscribedIdRef.current = null;
        void api.unsubscribeThread(last).catch(() => undefined);
      }
    };
  }, [clearAwaitingTurnStart]);

  // Listen for live updates scoped strictly to this worker thread
  useEffect(() => {
    return api.subscribeEvents((event) => {
      const activeId = threadIdRef.current;
      if (!activeId) return;

      if (event.type === 'tab-leadership' && event.data === 'leader') {
        void api.subscribeThread(activeId).catch(() => undefined);
        void loadMessages(activeId, { silent: true });
        return;
      }

      if (event.type === 'thread-live-generation-cleared') {
        if (event.data.threadIds.includes(activeId)) setLiveGeneration(null);
        return;
      }

      if (event.type === 'thread-live-state') {
        const snap = event.data;
        if (snap.threadId !== activeId) return;
        liveRevisionRef.current += 1;
        setStreaming(snap.streaming);
        setInTurn(snap.inTurn);
        setModelRetry(snap.modelRetry ?? null);
        setLiveGeneration(snap.generation ?? null);
        if (
          snap.inTurn ||
          snap.streaming.text ||
          snap.streaming.thinking ||
          snap.streaming.tools.length > 0
        ) {
          clearAwaitingTurnStart();
        }
        setPendingInteractions(snap.pendingInteractions);
        setPendingInteractionsKnown(true);
        if (snap.inputProjection) {
          applyInputProjection(activeId, snap.inputProjection);
        }
        return;
      }

      if (event.type === 'thread-history-revalidated') {
        const reval = event.data;
        if (reval.threadId !== activeId) return;
        const applied = applyRevalidatedOlderPage(messagesRef.current, reval);
        if (!applied) return;
        captureScrollAnchorRef.current?.();
        messagesRef.current = applied.messages;
        setMessages(applied.messages);
        if (applied.syncHasMoreOlder) {
          setHasMoreOlder(applied.hasMoreOlder);
        }
        return;
      }

      if (event.type !== 'remote-push') return;
      const push = event.data as {
        deviceId?: string;
        channel?: string;
        payload?: Record<string, unknown>;
      };
      const deviceId = push.deviceId;
      const channel = push.channel;
      const payload = push.payload;
      if (!deviceId || !channel || !payload) return;

      if (channel === 'usage:message-turn-cost') {
        const parsed = buildTurnCostAgentMetaPatch(payload);
        if (parsed && `${deviceId}::${parsed.sessionId}` === activeId) {
          setMessages((prev) => {
            const patched = applyTurnCostPatchToMessages(prev, parsed.clientId, parsed.patch);
            if (patched) {
              messagesRef.current = patched;
              return patched;
            }
            return prev;
          });
        }
        return;
      }

      const sessionId = typeof payload.sessionId === 'string' ? payload.sessionId : null;
      const threadKey = sessionId ? `${deviceId}::${sessionId}` : null;
      if (threadKey !== activeId) return;

      if (channel === 'local-db:sessions:patched') {
        const patch =
          payload.patch && typeof payload.patch === 'object'
            ? (payload.patch as Record<string, unknown>)
            : null;
        if (patch && 'agentSwitchIntent' in patch) {
          setModelSwitchIntent(normalizeModelSwitchIntent(patch.agentSwitchIntent));
        }
        if (patch && 'clearedAt' in patch) {
          const nextClearedAt = parseMessageTimestamp(patch.clearedAt);
          if (nextClearedAt !== clearedAtRef.current) {
            clearedAtRef.current = nextClearedAt;
            setHasMoreOlder(false);
            const surviving =
              nextClearedAt !== null
                ? messagesRef.current.filter((m) => {
                    const ts = parseMessageTimestamp(m.createdAt);
                    return ts !== null && ts > nextClearedAt;
                  })
                : messagesRef.current;
            messagesRef.current = surviving;
            setMessages(surviving);
            void loadMessages(activeId, { silent: true, forceReplace: true });
          }
        }
        return;
      }

      if (channel === 'local-db:sessions:activity') {
        liveRevisionRef.current += 1;
        const phase = typeof payload.phase === 'string' ? payload.phase : '';
        const classified = classifyActivityPhase(phase);
        const running = classified === 'running';
        clearAwaitingTurnStart();
        setInTurn(running);
        const attention = typeof payload.attention === 'boolean' ? payload.attention : undefined;
        const completionToken =
          typeof payload.completionToken === 'string' && payload.completionToken.trim()
            ? payload.completionToken.trim()
            : undefined;
        const listNeedsAttention = classified === 'interaction' || attention === true;
        const attentionRose =
          (listNeedsAttention || attention === false || classified !== 'other') &&
          readReceiptGateRef.current.observeAttention(activeId, listNeedsAttention);
        const newResult =
          completionToken !== undefined &&
          readReceiptGateRef.current.observeResult(activeId, completionToken);
        if (attentionRose || newResult) {
          setReadReceiptTick((n) => n + 1);
        }
        return;
      }

      if (channel === SESSION_SYNC_CHANNEL) {
        liveRevisionRef.current += 1;
        const ev =
          payload.event && typeof payload.event === 'object'
            ? (payload.event as { type?: string; data?: Record<string, unknown> })
            : null;
        const persistId =
          typeof payload.persistId === 'string' && payload.persistId.trim()
            ? payload.persistId.trim()
            : null;
        if (ev?.type === 'text' && typeof ev.data?.text === 'string') {
          const snapshotText = ev.data.text;
          setStreaming((prev) =>
            applyStreamingText(prev, { chunk: snapshotText, full: true, persistId }),
          );
          const stillRunning = ev.data.isFinal !== true;
          clearAwaitingTurnStart();
          setInTurn(stillRunning);
        } else if (payload.resyncRequired === true) {
          setStreaming(EMPTY_STREAMING);
        }
        if (payload.resyncRequired === true) {
          void loadMessages(activeId, { silent: true });
        }
        return;
      }

      if (channel === 'maker:interaction-request' && payload.request) {
        liveRevisionRef.current += 1;
        const req = payload.request as InteractionRequest;
        setPendingInteractions((prev) => {
          const idx = prev.findIndex((x) => (x.request?.requestId ?? x.requestId) === req.requestId);
          if (idx < 0) return [...prev, { request: req }];
          return prev.map((x, i) => (i === idx ? { request: req } : x));
        });
        setPendingInteractionsKnown(true);
        return;
      }

      if (channel === 'maker:interaction-dismissed' && typeof payload.requestId === 'string') {
        liveRevisionRef.current += 1;
        const reqId = payload.requestId;
        setPendingInteractions((prev) =>
          prev.filter((x) => (x.request?.requestId ?? x.requestId) !== reqId),
        );
        return;
      }

      if (channel === 'maker:input:projection') {
        liveRevisionRef.current += 1;
        const normalized = normalizeInputProjection(payload);
        if (normalized && applyInputProjection(activeId, normalized)) {
          if (normalized.turnInProgress === false) {
            clearAwaitingTurnStart();
            setInTurn(false);
          }
        }
        return;
      }

      if (channel === 'local-db:messages:deleted') {
        const deletedIds = extractDeletedMessageIds(payload);
        const hasFoldedWork = messagesRef.current.some((m) => m.role === HISTORY_WORK_ROLE);
        if (hasFoldedWork) {
          setWorkDetailsInvalidationRev((n) => n + 1);
        }
        if (deletedIds.size > 0 && !hasFoldedWork) {
          const filtered = removeDeletedMessages(messagesRef.current, deletedIds);
          if (filtered !== messagesRef.current) {
            messagesRef.current = filtered;
            setMessages(filtered);
          }
          void loadMessages(activeId, { silent: true });
        } else {
          if (deletedIds.size > 0) {
            const filtered = removeDeletedMessages(messagesRef.current, deletedIds);
            if (filtered !== messagesRef.current) {
              messagesRef.current = filtered;
              setMessages(filtered);
            }
          }
          void loadMessages(activeId, { silent: true, forceReplace: true });
        }
        return;
      }

      if (channel === HISTORY_WORK_PATCH_CHANNEL && isHistoryWorkPatch(payload)) {
        const applied = applyHistoryWorkPatchToMessages(messagesRef.current, payload);
        if (applied.matched) {
          messagesRef.current = applied.messages;
          setMessages(applied.messages);
        } else {
          scheduleCoalescedHistoryRefresh(activeId);
        }
        return;
      }

      if (channel === HISTORY_VIEW_CHANGED_CHANNEL) {
        scheduleCoalescedHistoryRefresh(activeId);
        return;
      }

      if (channel === 'local-db:messages:created' && payload.message) {
        const msg = payload.message as RawMessage;
        setMessages((prev) => {
          if (isMessageCoveredByHistoryWork(msg, prev)) return prev;
          const next = upsertPushedMessage(prev, msg);
          messagesRef.current = next;
          return next;
        });
        if (msg.role === 'assistant') {
          setStreaming((prev) => reconcileStreamingOnAssistantMessage(prev, msg));
        }
        return;
      }

      if (channel === 'maker:event' && payload.event) {
        liveRevisionRef.current += 1;
        const ev = payload.event as { type?: string; turnScope?: unknown; data?: Record<string, unknown> };
        if (ev.type === 'tool_use') {
          const data = ev.data;
          if (data && (data.name ?? data.toolName) === 'update_plan') {
            const toolUseId = data.toolUseId ?? data.id ?? data.callId;
            livePlanRewritesRef.current = [
              ...livePlanRewritesRef.current.filter(
                (held) =>
                  held.threadId === activeId &&
                  (held.event.toolUseId ?? held.event.id ?? held.event.callId) !== toolUseId,
              ),
              { threadId: activeId, rev: liveRevisionRef.current, event: data },
            ];
          }
          setMessages((prev) => {
            const next = applyLivePlanRewrite(prev, data) as RawMessage[];
            messagesRef.current = next;
            return next;
          });
        }
        if (settlesMakerTurn(ev)) {
          livePlanRewritesRef.current = [];
          clearAwaitingTurnStart();
          void loadMessages(activeId, { silent: true });
        }
      }
    });
  }, [loadMessages, scheduleCoalescedHistoryRefresh, clearAwaitingTurnStart]);

  const onLoadOlder = useCallback(
    async (opts?: { beforeApply?: () => void }) => {
      const activeId = threadIdRef.current;
      if (
        !activeId ||
        hydratedThreadIdRef.current !== activeId ||
        loadingOlder ||
        messagesRef.current.length === 0
      ) {
        return { loadedCount: 0, hasMoreOlder: effectiveHasMoreOlder };
      }
      const oldest = messagesRef.current[0];
      if (!oldest) return { loadedCount: 0, hasMoreOlder: false };
      const canHitRemote = Boolean(controllerOnline && threadRef.current?.executorOnline);
      setLoadingOlder(true);
      try {
        const res = await api.loadOlderThreadMessages(activeId, {
          beforeId: oldest.id,
          beforeTs: parseMessageTimestamp(oldest.createdAt) ?? undefined,
          beforeRowid: typeof oldest.rowid === 'number' ? oldest.rowid : undefined,
          limit: 50,
          clearedAt: clearedAtRef.current,
          cacheOnly: !canHitRemote,
        });
        if (threadIdRef.current !== activeId) {
          return { loadedCount: 0, hasMoreOlder: false };
        }
        const olderRows = unwrapMessages(res.messages);
        if (!canHitRemote && olderRows.length === 0 && res.hasMoreOlder) {
          return { loadedCount: 0, hasMoreOlder: true, cacheExhaustedOffline: true };
        }
        if (olderRows.length > 0) {
          opts?.beforeApply?.();
          setMessages((prev) => {
            const seen = new Set(prev.map((m) => m.id ?? m.clientId));
            const uniqueOlder = olderRows.filter((m) => !seen.has(m.id ?? m.clientId));
            const next = [...uniqueOlder, ...prev];
            messagesRef.current = next;
            return next;
          });
        }
        setHasMoreOlder(Boolean(res.hasMoreOlder));
        return {
          loadedCount: olderRows.length,
          hasMoreOlder: Boolean(res.hasMoreOlder),
        };
      } catch {
        return { loadedCount: 0, hasMoreOlder: effectiveHasMoreOlder, failed: true };
      } finally {
        setLoadingOlder(false);
      }
    },
    [controllerOnline, effectiveHasMoreOlder, loadingOlder],
  );

  const onTrimToRecentWindow = useCallback(() => {
    if (messagesRef.current.length <= 120) return;
    const trimmed = messagesRef.current.slice(-80);
    messagesRef.current = trimmed;
    setMessages(trimmed);
    setHasMoreOlder(true);
  }, []);

  const onRegisterScrollAnchorCapture = useCallback((capture: (() => void) | null) => {
    captureScrollAnchorRef.current = capture;
  }, []);

  const onSend = useCallback(
    async (
      text: string,
      mode: 'send' | 'steer' | 'enqueue',
      attachments?: readonly NaraSerializedAttachment[],
      opts?: { clientId?: string; slashCommandRanges?: readonly SlashCommandRange[] },
    ) => {
      const activeId = threadIdRef.current;
      if (!activeId) return;
      if (mode === 'send' && !inTurn) {
        setAwaitingTurnStart(true);
        if (awaitingTimerRef.current !== null) window.clearTimeout(awaitingTimerRef.current);
        awaitingTimerRef.current = window.setTimeout(() => {
          setAwaitingTurnStart(false);
          awaitingTimerRef.current = null;
        }, 12_000);
      }
      try {
        const res = await api.sendMessage(activeId, text, mode, attachments ?? [], opts);
        if (res.inputProjection) {
          applyInputProjection(activeId, res.inputProjection);
          const current = threadIdRef.current === activeId ? inputProjectionRef.current : null;
          if (current && (isQueueEffectivelyPaused(current) || current.error)) {
            clearAwaitingTurnStart();
          }
        }
      } catch (err) {
        clearAwaitingTurnStart();
        if ((err as { code?: unknown } | null)?.code !== INPUT_RETAINED_UNSENT_ERROR_CODE) {
          onToast?.(err instanceof Error ? err.message : String(err), 'error');
        }
        throw err;
      }
    },
    [inTurn, applyInputProjection, clearAwaitingTurnStart, onToast],
  );

  const onAbort = useCallback(async () => {
    const activeId = threadIdRef.current;
    if (!activeId) return;
    const res = await api.abortThread(activeId);
    clearAwaitingTurnStart();
    if (res.inputProjection) {
      applyInputProjection(activeId, res.inputProjection);
    }
  }, [applyInputProjection, clearAwaitingTurnStart]);

  const onResumeQueue = useCallback(async () => {
    const activeId = threadIdRef.current;
    if (!activeId) return;
    const proj = await api.resumeThreadQueue(activeId);
    if (proj) applyInputProjection(activeId, proj);
  }, [applyInputProjection]);

  const onRetryInputError = useCallback(async (confirmedRecoveryClientId: string | null) => {
    const activeId = threadIdRef.current;
    if (!activeId) return;
    const proj = await api.retryThreadInputError(activeId, confirmedRecoveryClientId);
    if (proj) applyInputProjection(activeId, proj);
  }, [applyInputProjection]);

  const onClearInputError = useCallback(async () => {
    const activeId = threadIdRef.current;
    if (!activeId) return;
    const proj = await api.clearThreadInputError(activeId);
    if (proj) applyInputProjection(activeId, proj);
  }, [applyInputProjection]);

  const onCancelAutoContinue = useCallback(async () => {
    const activeId = threadIdRef.current;
    if (!activeId) return;
    const proj = await api.cancelThreadAutoContinue(activeId);
    if (proj) applyInputProjection(activeId, proj);
  }, [applyInputProjection]);

  const onRemoveQueuedInput = useCallback(async (clientId: string) => {
    const activeId = threadIdRef.current;
    if (!activeId) return;
    const proj = await api.removeQueuedInput(activeId, clientId);
    if (proj) applyInputProjection(activeId, proj);
  }, [applyInputProjection]);

  const onMoveQueuedInput = useCallback(async (clientId: string, anchorId: string, direction: 'up' | 'down') => {
    const activeId = threadIdRef.current;
    if (!activeId) return;
    const proj = await api.moveQueuedInput(activeId, clientId, anchorId, direction);
    if (proj) applyInputProjection(activeId, proj);
  }, [applyInputProjection]);

  const onMutateUnsentInput = useCallback(async (mutation: UnsentInputMutation) => {
    const activeId = threadIdRef.current;
    if (!activeId) return;
    const proj = await api.mutateUnsentInput(activeId, mutation);
    if (proj) applyInputProjection(activeId, proj);
  }, [applyInputProjection]);

  const onWithdrawQueuedInput = useCallback(
    async (targetThreadId: string, clientId: string, opts?: { hadEditLock?: boolean }) => {
      const res = await api.withdrawQueuedInput(targetThreadId, clientId, opts);
      if (res.inputProjection) {
        applyInputProjection(targetThreadId, res.inputProjection);
      }
      return res;
    },
    [applyInputProjection],
  );

  const onGetQueuedInputReceipt = useCallback(
    (targetThreadId: string, clientId: string, opts?: { hadEditLock?: boolean; sinceTimestamp?: number }) =>
      api.getQueuedInputReceipt(targetThreadId, clientId, opts),
    [],
  );

  const onSetQueuedInputEditLock = useCallback(
    async (targetThreadId: string, clientId: string, locked: boolean) => {
      const proj = await api.setQueuedInputEditLock(targetThreadId, clientId, locked);
      if (proj) applyInputProjection(targetThreadId, proj);
      return proj;
    },
    [applyInputProjection],
  );

  const onSteerQueuedInput = useCallback(async (item: QueuedInputItem) => {
    const activeId = threadIdRef.current;
    if (!activeId) return false;
    const res = await api.steerQueuedInput(activeId, {
      clientId: item.clientId,
      text: item.text,
      files: item.files,
      slashCommandRanges: item.slashCommandRanges,
    });
    if (res.inputProjection) {
      applyInputProjection(activeId, res.inputProjection);
    }
    return res.steered;
  }, [applyInputProjection]);

  const onResolveInteraction = useCallback(
    async (requestId: string, decision: unknown) => {
      const th = threadRef.current;
      if (!th) return;
      await api.resolveInteraction(th.executorId, requestId, decision);
      // Plugin setup cards are owned by host revision/dismissal pushes; never drop optimistically.
      const decisionKind =
        decision && typeof decision === 'object'
          ? (decision as { kind?: unknown }).kind
          : undefined;
      if (decisionKind !== 'plugin_setup') {
        setPendingInteractions((prev) =>
          prev.filter((x) => (x.request?.requestId ?? x.requestId) !== requestId),
        );
      }
    },
    [],
  );

  const onLoadWorkDetails = useCallback(
    async (
      ref: HistoryWorkReference & { revision?: string },
      opts?: { signal?: AbortSignal; after?: string },
    ): Promise<{ messages: RawMessage[]; complete: boolean; nextCursor?: string | null }> => {
      const activeId = threadIdRef.current;
      if (!activeId) return { messages: [], complete: true, nextCursor: null };
      return api.loadThreadWorkDetails(activeId, ref, opts);
    },
    [],
  );

  const onSwitchModel = useCallback(
    async (targetThreadId: string, payload: SwitchThreadModelPayload) => {
      const res = await api.switchThreadModel(targetThreadId, payload, {
        pendingIntent: modelSwitchIntent,
      });
      if (threadIdRef.current === targetThreadId) {
        setModelSwitchIntent(res.intent ?? null);
      }
      return res;
    },
    [modelSwitchIntent],
  );

  return {
    messages: effectiveMessages,
    streaming,
    pendingInteractions,
    pendingInteractionsKnown,
    inputProjection,
    modelSwitchIntent,
    inTurn,
    modelRetry,
    liveGeneration,
    awaitingTurnStart,
    loadingMessages,
    historyFresh: Boolean(threadId && freshHistoryThreadId === threadId),
    hasMoreOlder: effectiveHasMoreOlder,
    loadingOlder,
    onLoadOlder,
    onLoadWorkDetails,
    workDetailsInvalidationRev,
    onTrimToRecentWindow,
    onRegisterScrollAnchorCapture,
    onSend,
    onAbort,
    onResumeQueue,
    onRetryInputError,
    onClearInputError,
    onCancelAutoContinue,
    onRemoveQueuedInput,
    onMoveQueuedInput,
    onMutateUnsentInput,
    onWithdrawQueuedInput,
    onGetQueuedInputReceipt,
    onSetQueuedInputEditLock,
    onSteerQueuedInput,
    onResolveInteraction,
    onSwitchModel,
  };
}
