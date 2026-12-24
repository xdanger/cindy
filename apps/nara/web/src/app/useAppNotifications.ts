import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type Dispatch,
  type MutableRefObject,
  type SetStateAction,
} from 'react';
import { api } from '../api';
import { formatInteractionNotificationSummary } from '../components/InteractionCard';
import type { MessageKey } from '../i18n';
import {
  NOTIFICATIONS_ENABLED_KEY,
  ThreadNotificationTracker,
  closeAllNotifications,
  closeThreadNotifications,
  detectPwaEnvironment,
  getDeferredInstallPrompt,
  getNotificationCapability,
  readNotificationsEnabled,
  registerNaraServiceWorker,
  requestAndEnableNotifications,
  showNaraNotification,
  subscribeInstallPrompt,
  triggerPwaInstall,
  updateAppBadge,
  writeNotificationsEnabled,
  type NotificationCapability,
  type NotificationDispatchContext,
  type NotificationOpenPayload,
  type PwaEnvironment,
} from '../pwa';
import {
  READ_RECEIPT_DWELL_MS,
  READ_RECEIPT_TAIL_SLACK_PX,
  ReadReceiptGate,
  UNCONFIRMED_CLEAR_RECONCILE_MS,
} from '../readReceipt';
import { formatNaraUrl, parseNaraUrl, type NaraRoute } from '../router';
import {
  getNaraShellHost,
  isUnattendedSwapPending,
  onUserInteractionAfterUnattendedSwap,
  restoreUiHandover,
} from '../shellHost';
import { THREAD_CHAT_TAB_ID, type ThreadTabsMap } from '../threadTabs';
import { countsTowardAppBadge } from '../orcaWorkerActivity';
import { pluginPageAttentionPhase, type PluginPageAttentionPhase } from '../pluginPageActivity';
import { hasBlockingPendingInteraction } from '../threadMarkRead';
import type { ThreadSessionStore } from '../threadSessionStore';
import type { BuddyProfile, InteractionRequest, UnifiedThread } from '../types';
import type { AppSharedState } from './types';
import type { useActiveThreadSession } from './useActiveThreadSession';
import type { useAppRouting } from './useAppRouting';

export interface UseAppNotificationsParams {
  authScopeKeyRef: MutableRefObject<string>;
  tabLeadershipRef: MutableRefObject<'leader' | 'standby'>;
  routeRef: MutableRefObject<NaraRoute>;
  threadTabsRef: MutableRefObject<ThreadTabsMap>;
  getActiveThreadId: () => string | null;
  threadsRef: MutableRefObject<UnifiedThread[]>;
  buddiesRef: MutableRefObject<BuddyProfile[]>;
  orcaWorkerViewRef: MutableRefObject<{ leadThreadId: string; workerThreadId: string | null } | null>;
  orcaRosterWorkerThreadIdsRef: MutableRefObject<ReadonlySet<string>>;
  tRef: MutableRefObject<(key: MessageKey, params?: Record<string, string | number>) => string>;
  setAccountOpen: Dispatch<SetStateAction<boolean>>;
  setMobileDrawerOpen: Dispatch<SetStateAction<boolean>>;
  navigate: (route: NaraRoute, replace?: boolean) => void;
}

export function useAppNotifications({
  authScopeKeyRef,
  tabLeadershipRef,
  routeRef,
  threadTabsRef,
  getActiveThreadId,
  threadsRef,
  buddiesRef,
  orcaWorkerViewRef,
  orcaRosterWorkerThreadIdsRef,
  tRef,
  setAccountOpen,
  setMobileDrawerOpen,
  navigate,
}: UseAppNotificationsParams) {
  const [pwaEnv, setPwaEnv] = useState<PwaEnvironment>(() => detectPwaEnvironment());
  const [hasInstallPrompt, setHasInstallPrompt] = useState<boolean>(() =>
    Boolean(getDeferredInstallPrompt()),
  );
  const [notificationsEnabled, setNotificationsEnabled] = useState<boolean>(() =>
    readNotificationsEnabled(),
  );
  const [notificationCapability, setNotificationCapability] = useState<NotificationCapability>(() =>
    getNotificationCapability(detectPwaEnvironment()),
  );
  const notificationsEnabledRef = useRef(notificationsEnabled);
  notificationsEnabledRef.current = notificationsEnabled;
  const notificationCapabilityRef = useRef(notificationCapability);
  notificationCapabilityRef.current = notificationCapability;
  const notificationTrackerRef = useRef<ThreadNotificationTracker>(new ThreadNotificationTracker());
  const activeAttentionThreadIdsRef = useRef<Set<string>>(new Set());
  const baseAttentionThreadIdsRef = useRef<Set<string>>(new Set());
  const pluginPagePhasesRef = useRef<Map<string, PluginPageAttentionPhase>>(new Map());
  const questionAttentionThreadIdsRef = useRef<Set<string>>(new Set());
  const [activeAttentionCount, setActiveAttentionCount] = useState(0);
  const readReceiptGateRef = useRef(new ReadReceiptGate());
  const workerReadReceiptGateRef = useRef(new ReadReceiptGate());
  const [readReceiptTick, setReadReceiptTick] = useState(0);

  const getRouteChatThreadId = useCallback((): string | null => {
    const cur = routeRef.current;
    let candidateId: string | null = null;
    if (cur.kind === 'threads') {
      if (cur.tabId && cur.tabId !== THREAD_CHAT_TAB_ID) return null;
      candidateId = cur.threadId ?? null;
    } else if (cur.kind === 'buddy') {
      if (cur.tabId && cur.tabId !== THREAD_CHAT_TAB_ID) return null;
      candidateId = cur.threadId ?? getActiveThreadId() ?? null;
    }
    if (!candidateId) return null;
    const tabsEntry = threadTabsRef.current[candidateId];
    if (tabsEntry && tabsEntry.activeTabId !== THREAD_CHAT_TAB_ID) return null;
    return candidateId;
  }, [getActiveThreadId, routeRef, threadTabsRef]);

  const getViewedThreadId = useCallback((): string | null => {
    const workerView = orcaWorkerViewRef.current;
    const cur = routeRef.current;
    if (workerView && (cur.kind === 'threads' || cur.kind === 'buddy')) {
      const routeThreadId = cur.threadId ?? (cur.kind === 'buddy' ? getActiveThreadId() : null);
      if (routeThreadId === workerView.leadThreadId) return workerView.workerThreadId;
    }
    return getRouteChatThreadId();
  }, [getActiveThreadId, getRouteChatThreadId, orcaWorkerViewRef, routeRef]);

  const syncActiveAttentionSnapshot = useCallback(
    (items: readonly UnifiedThread[], buddyList?: readonly BuddyProfile[]) => {
      const next = new Set<string>();
      const nextQuestions = new Set<string>();
      const nextPhases = new Map<string, PluginPageAttentionPhase>();
      for (const item of items) {
        const phase = item.isBuddyThread ? undefined : pluginPageAttentionPhase(item);
        if (phase) nextPhases.set(item.id, phase);
        if (!item.isBuddyThread && countsTowardAppBadge(item, orcaRosterWorkerThreadIdsRef.current)) {
          next.add(item.id);
          if (hasBlockingPendingInteraction(item)) {
            nextQuestions.add(item.id);
          }
        }
      }
      for (const buddy of buddyList ?? buddiesRef.current) {
        if (buddy.needsYou) {
          next.add(buddy.canonicalThreadId ?? `buddy:${buddy.id}`);
        }
      }
      baseAttentionThreadIdsRef.current = next;
      pluginPagePhasesRef.current = nextPhases;
      const effective = new Set(next);
      for (const [threadId, phase] of nextPhases) {
        if (phase === 'running') effective.delete(threadId);
        else effective.add(threadId);
      }
      activeAttentionThreadIdsRef.current = effective;
      questionAttentionThreadIdsRef.current = nextQuestions;
      setActiveAttentionCount(effective.size);
    },
    [buddiesRef, orcaRosterWorkerThreadIdsRef],
  );

  const refreshActiveAttention = useCallback((threadKey: string) => {
    const phase = pluginPagePhasesRef.current.get(threadKey);
    const wanted =
      phase === undefined
        ? baseAttentionThreadIdsRef.current.has(threadKey)
        : phase === 'needs-interaction';
    const set = activeAttentionThreadIdsRef.current;
    if (set.has(threadKey) === wanted) return;
    if (wanted) set.add(threadKey);
    else set.delete(threadKey);
    setActiveAttentionCount(set.size);
  }, []);

  const setPluginPageAttentionPhase = useCallback(
    (threadKey: string, phase: PluginPageAttentionPhase | undefined) => {
      if (phase) pluginPagePhasesRef.current.set(threadKey, phase);
      else pluginPagePhasesRef.current.delete(threadKey);
      refreshActiveAttention(threadKey);
    },
    [refreshActiveAttention],
  );

  const forgetRunningPluginPages = useCallback(
    (isOffline: (threadKey: string) => boolean) => {
      for (const [threadKey, phase] of [...pluginPagePhasesRef.current]) {
        if (phase === 'running' && isOffline(threadKey)) {
          setPluginPageAttentionPhase(threadKey, undefined);
        }
      }
    },
    [setPluginPageAttentionPhase],
  );

  const setThreadActiveAttention = useCallback(
    (
      threadKey: string,
      needsAttention: boolean,
      options?: { openQuestion?: boolean; removed?: boolean },
    ) => {
      if (options?.removed) pluginPagePhasesRef.current.delete(threadKey);
      const set = baseAttentionThreadIdsRef.current;
      const questions = questionAttentionThreadIdsRef.current;
      const had = set.has(threadKey);
      if (needsAttention) {
        if (options?.openQuestion === true) {
          questions.add(threadKey);
        } else if (options?.openQuestion === false || !had) {
          questions.delete(threadKey);
        }
        set.add(threadKey);
      } else {
        questions.delete(threadKey);
        set.delete(threadKey);
      }
      refreshActiveAttention(threadKey);
    },
    [refreshActiveAttention],
  );

  const clearActiveAttention = useCallback(() => {
    activeAttentionThreadIdsRef.current.clear();
    baseAttentionThreadIdsRef.current.clear();
    pluginPagePhasesRef.current.clear();
    questionAttentionThreadIdsRef.current.clear();
    setActiveAttentionCount(0);
  }, []);

  const handleOpenNotification = useCallback(
    (payload: NotificationOpenPayload) => {
      if (payload.accountScope && payload.accountScope !== authScopeKeyRef.current) {
        return;
      }
      try {
        const parsedUrl = new URL(payload.url, window.location.origin);
        const nextRoute = parseNaraUrl(parsedUrl.pathname, parsedUrl.search);
        setAccountOpen(false);
        setMobileDrawerOpen(false);
        navigate(nextRoute);
      } catch {
        undefined;
      }
      if (payload.threadId) {
        void closeThreadNotifications(payload.threadId);
      }
    },
    [authScopeKeyRef, navigate, setAccountOpen, setMobileDrawerOpen],
  );

  const handleOpenNotificationRef = useRef(handleOpenNotification);
  handleOpenNotificationRef.current = handleOpenNotification;

  useEffect(() => {
    const refreshPwaState = () => {
      const nextEnv = detectPwaEnvironment();
      setPwaEnv(nextEnv);
      setHasInstallPrompt(Boolean(getDeferredInstallPrompt()));
      const nextCap = getNotificationCapability(nextEnv);
      setNotificationCapability(nextCap);
      if (nextCap === 'denied') {
        writeNotificationsEnabled(false);
        setNotificationsEnabled(false);
      }
    };

    const unregisterSw = registerNaraServiceWorker((payload) => {
      handleOpenNotificationRef.current(payload);
    });
    const unsubscribeInstall = subscribeInstallPrompt(refreshPwaState);

    const onStorage = (event: StorageEvent) => {
      if (event.key === NOTIFICATIONS_ENABLED_KEY) {
        setNotificationsEnabled(readNotificationsEnabled());
      }
    };
    const onFocusOrVisible = () => {
      refreshPwaState();
      const viewedId = getViewedThreadId();
      if (document.visibilityState === 'visible' && viewedId) {
        void closeThreadNotifications(viewedId);
      }
    };

    window.addEventListener('storage', onStorage);
    window.addEventListener('focus', onFocusOrVisible);
    document.addEventListener('visibilitychange', onFocusOrVisible);

    return () => {
      unregisterSw();
      unsubscribeInstall();
      window.removeEventListener('storage', onStorage);
      window.removeEventListener('focus', onFocusOrVisible);
      document.removeEventListener('visibilitychange', onFocusOrVisible);
    };
  }, [getViewedThreadId]);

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

  const handleToggleNotifications = useCallback(async (next: boolean) => {
    const env = detectPwaEnvironment();
    setPwaEnv(env);
    if (!next) {
      writeNotificationsEnabled(false);
      setNotificationsEnabled(false);
      setNotificationCapability(getNotificationCapability(env));
      void closeAllNotifications();
      updateAppBadge(0);
      return;
    }
    const result = await requestAndEnableNotifications(env);
    setNotificationsEnabled(result.enabled);
    setNotificationCapability(result.capability);
  }, []);

  const handleTestNotification = useCallback(async () => {
    const scope = authScopeKeyRef.current;
    await showNaraNotification(
      {
        kind: 'test',
        threadId: 'test',
        url: '/settings/general',
        title: tRef.current('settings.general.notificationsTestTitle'),
        body: tRef.current('settings.general.notificationsTestBody'),
        tag: 'nara-test-notification',
        requireInteraction: false,
        accountScope: scope || null,
      },
      (payload) => handleOpenNotificationRef.current(payload),
      () => authScopeKeyRef.current === scope && notificationsEnabledRef.current,
    );
  }, [authScopeKeyRef, tRef]);

  const handleInstallApp = useCallback(async () => {
    await triggerPwaInstall();
    const nextEnv = detectPwaEnvironment();
    setPwaEnv(nextEnv);
    setHasInstallPrompt(Boolean(getDeferredInstallPrompt()));
    setNotificationCapability(getNotificationCapability(nextEnv));
  }, []);

  const getNotificationContext = useCallback((): NotificationDispatchContext => {
    const env = detectPwaEnvironment();
    const permission = getNotificationCapability(env);
    return {
      enabled: notificationsEnabledRef.current,
      permission,
      tabLeadership: tabLeadershipRef.current,
      isVisible: typeof document === 'undefined' ? true : document.visibilityState === 'visible',
      hasFocus: typeof document === 'undefined' ? true : document.hasFocus(),
      viewedThreadId: getViewedThreadId(),
    };
  }, [getViewedThreadId, tabLeadershipRef]);

  const resolveThreadNotificationMeta = useCallback(
    (threadKey: string) => {
      const thread = threadsRef.current.find((item) => item.id === threadKey);
      const buddy =
        buddiesRef.current.find((b) => b.canonicalThreadId === threadKey) ??
        (thread?.isBuddyThread && thread.companionId
          ? buddiesRef.current.find(
              (b) =>
                b.botId === thread.companionId ||
                b.id === `${thread.executorId}::${thread.companionId}`,
            )
          : undefined);
      const title =
        thread?.title?.trim() ||
        buddy?.name?.trim() ||
        tRef.current('notifications.fallbackThreadTitle');
      const url = buddy
        ? formatNaraUrl({ kind: 'buddy', buddyId: buddy.id, threadId: threadKey })
        : formatNaraUrl({ kind: 'threads', statusMode: 'active', threadId: threadKey });
      return { title, url };
    },
    [buddiesRef, tRef, threadsRef],
  );

  const formatInteractionNotificationBody = useCallback(
    (request: InteractionRequest): string =>
      formatInteractionNotificationSummary(request, tRef.current),
    [tRef],
  );

  return {
    pwaEnv,
    hasInstallPrompt,
    notificationsEnabled,
    notificationsEnabledRef,
    notificationCapability,
    notificationCapabilityRef,
    notificationTrackerRef,
    activeAttentionThreadIdsRef,
    questionAttentionThreadIdsRef,
    activeAttentionCount,
    setActiveAttentionCount,
    clearActiveAttention,
    readReceiptGateRef,
    workerReadReceiptGateRef,
    readReceiptTick,
    setReadReceiptTick,
    getRouteChatThreadId,
    getViewedThreadId,
    syncActiveAttentionSnapshot,
    setThreadActiveAttention,
    setPluginPageAttentionPhase,
    forgetRunningPluginPages,
    handleOpenNotificationRef,
    handleToggleNotifications,
    handleTestNotification,
    handleInstallApp,
    getNotificationContext,
    resolveThreadNotificationMeta,
    formatInteractionNotificationBody,
  };
}

export interface UsePrimaryReadReceiptsAndBadgeParams {
  shared: AppSharedState;
  store: ThreadSessionStore;
  routing: ReturnType<typeof useAppRouting>;
  session: ReturnType<typeof useActiveThreadSession>;
  notifications: ReturnType<typeof useAppNotifications>;
  bootstrapped: boolean;
  tabLeadership: 'leader' | 'standby';
  authenticated: boolean;
  chatCovered: boolean;
  chatCoveredRef: MutableRefObject<boolean>;
  orcaWorkerViewOpen?: boolean;
  readyPluginPageThreadId?: string | null;
  readyPluginPageThreadIdRef?: MutableRefObject<string | null>;
  onStaleReceipt?: (executorId: string) => void;
}

export function usePrimaryReadReceiptsAndBadge({
  shared,
  store,
  routing,
  session,
  notifications,
  bootstrapped,
  tabLeadership,
  authenticated,
  chatCovered,
  chatCoveredRef,
  orcaWorkerViewOpen = false,
  readyPluginPageThreadId = null,
  readyPluginPageThreadIdRef,
  onStaleReceipt,
}: UsePrimaryReadReceiptsAndBadgeParams) {
  const { leadPaneHiddenByCollabRef, threadsRef, deepLinkThreadRef } = shared;
  const { historyLoadsInFlight } = store;
  const { route, threadTabsByThread } = routing;
  const { hasRenderedMessages, snapshot } = session;
  const {
    threadId: activeThreadId,
    loadingMessages,
    historyLoadsRev,
    freshHistoryThreadId,
    freshHistoryRev,
  } = snapshot;
  const {
    notificationsEnabled,
    notificationCapability,
    activeAttentionCount,
    readReceiptGateRef,
    workerReadReceiptGateRef,
    readReceiptTick,
    setReadReceiptTick,
    getRouteChatThreadId,
    getViewedThreadId,
  } = notifications;
  useEffect(() => {
    const viewedId = getViewedThreadId();
    if (viewedId && typeof document !== 'undefined' && document.visibilityState === 'visible') {
      void closeThreadNotifications(viewedId);
    }
  }, [route, activeThreadId, threadTabsByThread, getViewedThreadId]);

  useEffect(() => {
    const host = getNaraShellHost();
    const handover = host?.pendingHandover;
    if (!host || !handover) return;
    if (!hasRenderedMessages || loadingMessages) return;
    const raf = requestAnimationFrame(() => {
      if (host.pendingHandover !== handover) return;
      if (restoreUiHandover(document, handover)) {
        host.pendingHandover = null;
      }
    });
    return () => cancelAnimationFrame(raf);
  }, [activeThreadId, hasRenderedMessages, loadingMessages]);

  const onStaleReceiptRef = useRef(onStaleReceipt);
  onStaleReceiptRef.current = onStaleReceipt;
  const orcaWorkerViewOpenRef = useRef(orcaWorkerViewOpen);
  orcaWorkerViewOpenRef.current = orcaWorkerViewOpen;
  const unconfirmedClearTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const reconciledUnconfirmedKeyRef = useRef<string | null>(null);
  useEffect(
    () => () => {
      if (unconfirmedClearTimerRef.current !== null) {
        clearTimeout(unconfirmedClearTimerRef.current);
        unconfirmedClearTimerRef.current = null;
      }
    },
    [],
  );
  const renderedViewedId = orcaWorkerViewOpen ? null : getRouteChatThreadId();
  const renderedViewedThread = renderedViewedId
    ? (threadsRef.current.find((t) => t.id === renderedViewedId) ??
      (deepLinkThreadRef?.current?.id === renderedViewedId ? deepLinkThreadRef.current : undefined))
    : undefined;
  const viewedCompletionToken = renderedViewedThread?.activityCompletionToken ?? null;
  const currentUnconfirmedKey =
    renderedViewedId && viewedCompletionToken
      ? `${renderedViewedId}\0${viewedCompletionToken}`
      : null;
  if (
    reconciledUnconfirmedKeyRef.current !== null &&
    reconciledUnconfirmedKeyRef.current !== currentUnconfirmedKey
  ) {
    reconciledUnconfirmedKeyRef.current = null;
  }

  useEffect(() => {
    const gate = readReceiptGateRef.current;
    const viewedId = orcaWorkerViewOpen ? null : getRouteChatThreadId();
    const viewedThread = viewedId
      ? (threadsRef.current.find((t) => t.id === viewedId) ??
        (deepLinkThreadRef?.current?.id === viewedId ? deepLinkThreadRef.current : undefined))
      : undefined;
    const isPluginPage = viewedThread?.source === 'plugin-page';
    const scroller = isPluginPage
      ? null
      : (document.querySelector<HTMLElement>('.nara-thread-primary-pane .nara-thread-scroll') ??
        document.querySelector<HTMLElement>('.nara-thread-scroll'));
    const isContentVisible = () => {
      if (chatCoveredRef.current || leadPaneHiddenByCollabRef.current) return false;
      if (isPluginPage) {
        return viewedId !== null && readyPluginPageThreadIdRef?.current === viewedId;
      }
      return (
        scroller !== null &&
        scroller.clientHeight > 0 &&
        scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight <=
          READ_RECEIPT_TAIL_SLACK_PX
      );
    };
    const contentVisible = isContentVisible();
    const unattendedSwap = isUnattendedSwapPending();
    const contentReady = isPluginPage
      ? viewedId !== null && viewedId === activeThreadId && contentVisible
      : viewedId !== null &&
        viewedId === activeThreadId &&
        viewedId === freshHistoryThreadId &&
        hasRenderedMessages &&
        !loadingMessages &&
        !historyLoadsInFlight.has(viewedId) &&
        contentVisible;
    const threadId = gate.next({
      threadId: viewedId,
      visible: document.visibilityState === 'visible' && !unattendedSwap,
      focused: document.hasFocus(),
      contentReady,
      needsAttention: Boolean(viewedThread?.needsYou),
      completionToken: viewedThread?.activityCompletionToken ?? null,
    });
    if (!threadId) {
      const retryDelay = gate.pendingRetryDelay();
      const wakeTimer =
        retryDelay === null
          ? undefined
          : setTimeout(() => setReadReceiptTick((n) => n + 1), retryDelay);
      const watchScroll = Boolean(!isPluginPage && viewedId && scroller && !contentVisible);
      const onScroll = () => {
        if (isContentVisible()) setReadReceiptTick((n) => n + 1);
      };
      if (watchScroll) scroller?.addEventListener('scroll', onScroll, { passive: true });
      const unsubUnattended = unattendedSwap
        ? onUserInteractionAfterUnattendedSwap(() => setReadReceiptTick((n) => n + 1))
        : undefined;
      return () => {
        clearTimeout(wakeTimer);
        if (watchScroll) scroller?.removeEventListener('scroll', onScroll);
        unsubUnattended?.();
      };
    }
    let retryTimer: ReturnType<typeof setTimeout> | undefined;
    const dwellTimer = setTimeout(() => {
      if (!isContentVisible()) {
        setReadReceiptTick((n) => n + 1);
        return;
      }
      if (gate.isManualUnreadHeld(threadId)) return;
      gate.begin(threadId);
      const settle = (delivered: boolean) => {
        const retryDelay = gate.settle(threadId, delivered);
        if (retryDelay !== null) {
          retryTimer = setTimeout(() => setReadReceiptTick((n) => n + 1), retryDelay);
        }
      };
      const stillReading = () =>
        gate.isCurrent(threadId) &&
        !gate.isManualUnreadHeld(threadId) &&
        document.visibilityState === 'visible' &&
        !isUnattendedSwapPending() &&
        document.hasFocus() &&
        isContentVisible();
      const latestViewedThread =
        threadsRef.current.find((t) => t.id === threadId) ??
        (deepLinkThreadRef?.current?.id === threadId ? deepLinkThreadRef.current : undefined);
      const expectedCompletionToken = latestViewedThread?.activityCompletionToken ?? undefined;
      api.clearThreadAttention(threadId, stillReading, expectedCompletionToken).then(
        (result) => {
          const stillActiveVisit =
            gate.isCurrent(threadId) &&
            !orcaWorkerViewOpenRef.current &&
            getRouteChatThreadId() === threadId;
          if (result === 'stale-token') {
            if (stillActiveVisit && unconfirmedClearTimerRef.current !== null) {
              clearTimeout(unconfirmedClearTimerRef.current);
              unconfirmedClearTimerRef.current = null;
            }
            const refreshedThread =
              threadsRef.current.find((t) => t.id === threadId) ??
              (deepLinkThreadRef?.current?.id === threadId ? deepLinkThreadRef.current : undefined);
            const refreshedToken = refreshedThread?.activityCompletionToken ?? null;
            if (refreshedToken && refreshedToken !== (expectedCompletionToken ?? null)) {
              gate.settle(threadId, true);
              gate.observeResult(threadId, refreshedToken);
              setReadReceiptTick((n) => n + 1);
              return;
            }
            if (stillActiveVisit && refreshedThread?.executorId) {
              onStaleReceiptRef.current?.(refreshedThread.executorId);
            }
            settle(false);
            return;
          }
          settle(true);
          if (
            stillActiveVisit &&
            (result === 'unconfirmed' || (result === true && expectedCompletionToken))
          ) {
            const reconcileKey = `${threadId}\0${expectedCompletionToken ?? ''}`;
            if (reconciledUnconfirmedKeyRef.current !== reconcileKey) {
              if (unconfirmedClearTimerRef.current !== null) {
                clearTimeout(unconfirmedClearTimerRef.current);
              }
              unconfirmedClearTimerRef.current = setTimeout(() => {
                unconfirmedClearTimerRef.current = null;
                if (gate.isManualUnreadHeld(threadId)) return;
                if (orcaWorkerViewOpenRef.current || getRouteChatThreadId() !== threadId) return;
                const currentThread =
                  threadsRef.current.find((t) => t.id === threadId) ??
                  (deepLinkThreadRef?.current?.id === threadId
                    ? deepLinkThreadRef.current
                    : undefined);
                if (
                  currentThread?.unreadAttention === true &&
                  (currentThread.activityCompletionToken ?? null) ===
                    (expectedCompletionToken ?? null)
                ) {
                  reconciledUnconfirmedKeyRef.current = reconcileKey;
                  onStaleReceiptRef.current?.(currentThread.executorId);
                }
              }, UNCONFIRMED_CLEAR_RECONCILE_MS);
            }
          }
        },
        () => settle(false),
      );
    }, READ_RECEIPT_DWELL_MS);
    return () => {
      clearTimeout(dwellTimer);
      clearTimeout(retryTimer);
    };
  }, [
    route,
    activeThreadId,
    threadTabsByThread,
    getRouteChatThreadId,
    hasRenderedMessages,
    loadingMessages,
    historyLoadsRev,
    historyLoadsInFlight,
    freshHistoryThreadId,
    freshHistoryRev,
    readyPluginPageThreadId,
    readyPluginPageThreadIdRef,
    chatCovered,
    chatCoveredRef,
    orcaWorkerViewOpen,
    leadPaneHiddenByCollabRef,
    threadsRef,
    readReceiptGateRef,
    workerReadReceiptGateRef,
    readReceiptTick,
    setReadReceiptTick,
    viewedCompletionToken,
  ]);

  useEffect(() => {
    if (!bootstrapped || tabLeadership !== 'leader') return;
    if (authenticated && notificationsEnabled && notificationCapability === 'granted') {
      updateAppBadge(activeAttentionCount);
    } else {
      updateAppBadge(0);
    }
  }, [
    bootstrapped,
    tabLeadership,
    authenticated,
    notificationsEnabled,
    notificationCapability,
    activeAttentionCount,
  ]);
}
