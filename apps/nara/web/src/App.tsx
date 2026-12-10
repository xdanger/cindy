import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type CSSProperties,
} from 'react';
import { AlertCircle, AlertTriangle, Loader2, Users } from 'lucide-react';
import { canConfirmLegacyDeviceLink } from './agentNetPrompt';
import { api } from './api';
import {
  resolveServerConnectionState,
  type RecentPresenceSnapshot,
} from './components/AccountAvatarButton';
import { HomeView } from './components/HomeView';
import { SidebarToggleButton } from './components/MobileDrawerChrome';
import { NaraLinkNavigationProvider } from './components/NaraLink';
import { NewsButton } from './components/NewsButton';
import { OrcaLeadMenu } from './components/OrcaLeadMenu';
import { syncTagCatalogAuthScope } from './components/ThreadContextMenu';
import type { SidebarFilter } from './components/ThreadSidebar';
import { ThreadView } from './components/ThreadView';
import type { ThreadViewProps } from './components/thread/types';
import { useDismissableLayer } from './components/useDismissableLayer';
import { diagnosticsReporter, type DiagnosticsReporterStatus } from './diagnosticsReporter';
import {
  ExecutorPresenceContext,
  INITIAL_PRESENCE_CHECK,
  PRESENCE_CHECK_GRACE_MS,
  expirePresenceCheck,
  resolveExecutorPresence,
} from './executorPresence';
import { useI18n } from './i18n';
import { isImeComposing } from './ime';
import { clearAllInteractionDrafts } from './interactionQuestionModel';
import { preloadLazyViews } from './lazyView';
import { ArchivedThreadLookupContext, KnownThreadLookupContext } from './messageLinks';
import {
  BUILTIN_CINDY_BUDDY_ID,
  LAST_BUDDY_STORAGE_KEY,
  listThreadsForBuddy,
} from './net/buddies';
import { projectSidebarThreadsWithOrca } from './orca';
import { mergeThreadsWithPendingCreations } from './pendingThreadCreation';
import { projectDeviceId } from './projects';
import { ProviderUsageScopeContext } from './providerUsageScope';
import {
  closeAllNotifications,
  resolveInstallHintKind,
  updateAppBadge,
} from './pwa';
import {
  SIDEBAR_MAX_WIDTH,
  SIDEBAR_MIN_WIDTH,
} from './responsive';
import {
  isOverlayRoute,
  readCurrentRoute,
  resolveBackgroundWorkspaceRoute,
  resolveBuddyFromRoute,
  type ThreadUrlAnchorContext,
} from './router';
import {
  applyScheduleBindingsToThreads,
  buildThreadScheduleIndex,
  getSchedulesForThread,
} from './schedules';
import { detectIsMac } from './shortcuts';
import { historyAfterBoundary, sideChatHistoryBoundary } from './sideChatHistory';
import {
  INITIAL_SYNC_DIAGNOSTICS,
  createHeartbeatBackoffState,
  getActiveSyncErrorCount,
  type SyncDiagnosticsState,
} from './syncDiagnostics';
import { parseThreadKey } from './threadKey';
import { LiveInteractionIds } from './threadMarkRead';
import { ThreadSessionStore } from './threadSessionStore';
import {
  EMPTY_THREAD_TABS_STATE,
  THREAD_CHAT_TAB_ID,
  getThreadTabsState,
  resolveActiveThreadTabId,
} from './threadTabs';
import type {
  AuthState,
  BuddyProfile,
  ControllerStatus,
  LogEntry,
  RunnerDevice,
  UnifiedSchedule,
  UnifiedThread,
} from './types';
import { createUnsentRetryTracker } from './unsentRetryTracker';
import { useProjectOrders } from './useProjectOrders';
import { useProjects } from './useProjects';
import { connectModelPickerUsage, usageAccountScope, usageRunnersOf } from './useProviderUsage';
import { AccountMenu } from './app/AccountMenu';
import { AppModals } from './app/AppModals';
import { AppIconRail, AppSidebarSwitch } from './app/AppSidebarSwitch';
import {
  AppLoadingShell,
  AutomationDetailView,
  LAZY_VIEWS,
  LoginView,
  MAX_THREADS_PER_RUNNER,
  OrcaWorkerPane,
  ProjectsView,
  buildBuddyCanonicalStub,
} from './app/lazyViews';
import type { AppSharedState } from './app/types';
import { useActiveThreadCommands } from './app/useActiveThreadCommands';
import { useActiveThreadSession } from './app/useActiveThreadSession';
import { useAppLifecycle } from './app/useAppLifecycle';
import {
  useAppNotifications,
  usePrimaryReadReceiptsAndBadge,
} from './app/useAppNotifications';
import { useAppPreferences } from './app/useAppPreferences';
import { useAppRouting, useRouteThreadReconciliation } from './app/useAppRouting';
import { useOrcaCollab } from './app/useOrcaCollab';
import {
  usePendingCreationsState,
  usePendingThreadCreations,
} from './app/usePendingThreadCreations';
import { useRuntimeEvents } from './app/useRuntimeEvents';
import { useThreadActions } from './app/useThreadActions';
import { useThreadsAndSchedulesSync } from './app/useThreadsAndSchedulesSync';

function SubscribedThreadView({
  sessionStore,
  ...props
}: Omit<ThreadViewProps, 'streaming' | 'liveGeneration'> & {
  sessionStore: ThreadSessionStore;
}) {
  const live = useSyncExternalStore(sessionStore.subscribe, sessionStore.getSnapshot);
  const liveGeneration =
    live.liveGeneration?.threadId === props.activeThread.id
      ? live.liveGeneration.generation
      : null;
  return <ThreadView {...props} streaming={live.streaming} liveGeneration={liveGeneration} />;
}

export function App() {
  const { t, tp, locale } = useI18n();
  const tRef = useRef(t);
  tRef.current = t;
  const isMac = useMemo(detectIsMac, []);

  const [sessionStore] = useState(() => new ThreadSessionStore(false));
  const [liveInteractionIds] = useState(() => new LiveInteractionIds());
  const [unsentRetryTracker] = useState(createUnsentRetryTracker);

  const [bootstrapped, setBootstrapped] = useState(false);
  const [auth, setAuth] = useState<AuthState | null>(null);
  const authScopeKey = auth?.authenticated
    ? `${auth.region}:${auth.user?.id ?? ''}:${auth.user?.orgId ?? ''}`
    : '';
  const threadDraftScope =
    auth?.authenticated && auth.user?.id ? `${auth.region}:${auth.user.id}` : '';
  const authRef = useRef<AuthState | null>(auth);
  authRef.current = auth;
  const authScopeKeyRef = useRef(authScopeKey);
  authScopeKeyRef.current = authScopeKey;
  const authSessionGenRef = useRef(0);
  const signingOutScopeRef = useRef<string | null>(null);

  const [controller, setController] = useState<ControllerStatus | null>(null);
  const controllerStatusRef = useRef<string | null>(null);
  controllerStatusRef.current = controller?.status ?? null;
  const [rejoiningDevice, setRejoiningDevice] = useState(false);
  const [rejoinDeviceError, setRejoinDeviceError] = useState<string | null>(null);
  const rejoinDeviceBusyRef = useRef(false);
  const lastControllerIssueSigRef = useRef<string | null>(null);
  const [credentialStorageMode, setCredentialStorageMode] = useState<string>('unknown');
  const [logs, setLogs] = useState<LogEntry[]>([]);
  const appendLog = useCallback((entry: LogEntry) => {
    setLogs((prev) => [...prev.slice(-149), entry]);
  }, []);

  const [searchOpen, setSearchOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');
  const [filter, setFilter] = useState<SidebarFilter>('all');
  const [statusMode, setStatusMode] = useState<'active' | 'archived'>(() => {
    const initial = readCurrentRoute();
    return initial.kind === 'threads' ? initial.statusMode : 'active';
  });
  const statusModeRef = useRef<'active' | 'archived'>(statusMode);
  statusModeRef.current = statusMode;
  const [limitPerRunner, setLimitPerRunner] = useState(80);
  const limitPerRunnerRef = useRef<number>(limitPerRunner);
  limitPerRunnerRef.current = limitPerRunner;
  const [loadingStatusSwitch, setLoadingStatusSwitch] = useState(false);

  const [threads, setThreads] = useState<UnifiedThread[]>([]);
  const threadsRef = useRef<UnifiedThread[]>(threads);
  threadsRef.current = threads;
  const [schedules, setSchedules] = useState<UnifiedSchedule[]>([]);
  const [schedulesLoading, setSchedulesLoading] = useState(false);
  const [schedulesSyncedOnce, setSchedulesSyncedOnce] = useState(false);
  const [failedScheduleRunnerIds, setFailedScheduleRunnerIds] = useState<Set<string>>(
    () => new Set(),
  );
  const [buddies, setBuddies] = useState<BuddyProfile[]>([]);
  const buddiesRef = useRef<BuddyProfile[]>(buddies);
  buddiesRef.current = buddies;
  const [activeBuddyId, setActiveBuddyId] = useState<string | null>(() => {
    const initial = readCurrentRoute();
    if (initial.kind === 'buddy') return initial.buddyId;
    const saved = localStorage.getItem(LAST_BUDDY_STORAGE_KEY);
    return saved && saved.trim() ? saved.trim() : null;
  });
  const activeBuddyIdRef = useRef<string | null>(activeBuddyId);
  activeBuddyIdRef.current = activeBuddyId;

  const [runners, setRunners] = useState<RunnerDevice[]>([]);
  const runnersRef = useRef<RunnerDevice[]>(runners);
  runnersRef.current = runners;
  const [runnersFresh, setRunnersFresh] = useState(false);
  const [runnersDirectoryComplete, setRunnersDirectoryComplete] = useState(false);
  const runnersFreshRef = useRef(false);
  const setRunnersFreshTracked = useCallback((next: boolean, directoryComplete?: boolean) => {
    runnersFreshRef.current = next;
    setRunnersFresh(next);
    if (!next) {
      setRunnersDirectoryComplete(false);
    } else if (directoryComplete !== undefined) {
      setRunnersDirectoryComplete(directoryComplete);
    }
  }, []);
  const [liveOnlineDeviceIds, setLiveOnlineDeviceIds] = useState<Set<string>>(() => new Set());
  const [presenceCheck, setPresenceCheck] = useState(INITIAL_PRESENCE_CHECK);
  const onlineEpochRef = useRef(0);
  const presenceEpochRef = useRef(0);
  const directoryEvidenceEpochRef = useRef(0);
  const recentPresenceByDeviceRef = useRef<Map<string, RecentPresenceSnapshot>>(new Map());

  const [syncDiag, setSyncDiag] = useState<SyncDiagnosticsState>(INITIAL_SYNC_DIAGNOSTICS);
  const diagSeqRef = useRef<number>(1);
  const [diagnosticsStatus, setDiagnosticsStatus] = useState<DiagnosticsReporterStatus>(() =>
    diagnosticsReporter.getStatus(),
  );
  const [tabLeadership, setTabLeadership] = useState<'leader' | 'standby'>(() =>
    api.getTabLeadership(),
  );
  const tabLeadershipRef = useRef<'leader' | 'standby'>(tabLeadership);
  tabLeadershipRef.current = tabLeadership;

  const activeThreadRef = useRef<UnifiedThread | null>(null);
  const [deepLinkThread, setDeepLinkThread] = useState<UnifiedThread | null>(null);
  const deepLinkThreadRef = useRef<UnifiedThread | null>(deepLinkThread);
  deepLinkThreadRef.current = deepLinkThread;
  const [deepLinkUnavailableId, setDeepLinkUnavailableId] = useState<string | null>(null);
  const deepLinkInFlightRef = useRef<Set<string>>(new Set());
  const deepLinkCacheCheckedRef = useRef<Set<string>>(new Set());
  const deepLinkFailedKeyRef = useRef<Map<string, string>>(new Map());
  const orcaWorkerViewRef = useRef<{ leadThreadId: string; workerThreadId: string | null } | null>(
    null,
  );
  const orcaRosterWorkerThreadIdsRef = useRef<ReadonlySet<string>>(new Set());
  const leadPaneHiddenByCollabRef = useRef(false);

  const [accountOpen, setAccountOpen] = useState(false);
  const [signingOut, setSigningOut] = useState(false);
  const accountMenuRef = useRef<HTMLDivElement | null>(null);
  const accountTriggerRef = useRef<HTMLButtonElement | null>(null);
  const mobileAccountTriggerRef = useRef<HTMLButtonElement | null>(null);
  const mobileDrawerRef = useRef<HTMLDivElement | null>(null);
  const lastFocusedBeforeDrawerRef = useRef<HTMLElement | null>(null);
  const prevAccountOpenRef = useRef<boolean>(false);
  const shellSwipeBlockedRef = useRef<boolean>(false);

  const shared = useMemo<AppSharedState>(
    () => ({
      authRef,
      setAuth,
      authScopeKeyRef,
      authSessionGenRef,
      controllerStatusRef,
      setController,
      setRejoinDeviceError,
      lastControllerIssueSigRef,
      setLogs,
      appendLog,
      statusModeRef,
      setStatusMode,
      limitPerRunnerRef,
      setLimitPerRunner,
      setLoadingStatusSwitch,
      threadsRef,
      setThreads,
      buddiesRef,
      setBuddies,
      activeBuddyIdRef,
      setActiveBuddyId,
      runnersRef,
      setRunners,
      runnersFreshRef,
      setRunnersDirectoryComplete,
      setRunnersFreshTracked,
      setLiveOnlineDeviceIds,
      setPresenceCheck,
      onlineEpochRef,
      presenceEpochRef,
      directoryEvidenceEpochRef,
      recentPresenceByDeviceRef,
      setSchedules,
      setSchedulesLoading,
      setSchedulesSyncedOnce,
      setFailedScheduleRunnerIds,
      setSyncDiag,
      diagSeqRef,
      tabLeadershipRef,
      setTabLeadership,
      deepLinkThreadRef,
      setDeepLinkThread,
      setDeepLinkUnavailableId,
      deepLinkInFlightRef,
      deepLinkCacheCheckedRef,
      deepLinkFailedKeyRef,
      activeThreadRef,
      orcaWorkerViewRef,
      orcaRosterWorkerThreadIdsRef,
      leadPaneHiddenByCollabRef,
      setAccountOpen,
      setSearchOpen,
      setSearchQuery,
    }),
    [appendLog, setRunnersFreshTracked],
  );

  const getActiveThreadId = useCallback(() => sessionStore.getTargetThreadId(), [sessionStore]);
  const setActiveThreadIdDirect = useCallback(
    (threadId: string | null) => sessionStore.setThreadId(threadId),
    [sessionStore],
  );
  const setLoadingMessagesDirect = useCallback(
    (loading: boolean) => sessionStore.patch({ loadingMessages: loading }),
    [sessionStore],
  );

  const routing = useAppRouting({
    authScopeKey,
    authScopeKeyRef,
    deepLinkFailedKeyRef,
    deepLinkCacheCheckedRef,
    setActiveThreadIdDirect,
    setDeepLinkUnavailableId,
    setStatusMode,
    setActiveBuddyId,
  });

  const prefs = useAppPreferences({
    authScopeKey,
    authScopeKeyRef,
    isMac,
    routeRef: routing.routeRef,
    signingOutScopeRef,
    shellSwipeBlockedRef,
    setAccountOpen,
  });

  const prevMobileDrawerOpenRef = useRef<boolean>(prefs.mobileDrawerOpen);

  const notifications = useAppNotifications({
    authScopeKeyRef,
    tabLeadershipRef,
    routeRef: routing.routeRef,
    threadTabsRef: routing.threadTabsRef,
    getActiveThreadId,
    threadsRef,
    buddiesRef,
    orcaWorkerViewRef,
    tRef,
    setAccountOpen,
    setMobileDrawerOpen: prefs.setMobileDrawerOpen,
    navigate: routing.navigate,
  });

  const pendingState = usePendingCreationsState(shared);

  const session = useActiveThreadSession({
    store: sessionStore,
    shared,
    threads,
    deepLinkThread,
    route: routing.route,
    routeRef: routing.routeRef,
    threadTabsByThread: routing.threadTabsByThread,
    threadTabsRef: routing.threadTabsRef,
    navigate: routing.navigate,
    getViewedThreadId: notifications.getViewedThreadId,
    readReceiptGateRef: notifications.readReceiptGateRef,
    pendingCreationsRef: pendingState.pendingCreationsRef,
    updatePendingCreations: pendingState.updatePendingCreations,
  });
  const activeThreadId = session.snapshot.threadId;

  const sync = useThreadsAndSchedulesSync({
    shared,
    getActiveThreadId,
    pendingSubscribeThreadIdRef: session.pendingSubscribeThreadIdRef,
    subscribeActiveThread: session.subscribeActiveThread,
    loadMessagesForThreadRef: session.loadMessagesForThreadRef,
    notificationTrackerRef: notifications.notificationTrackerRef,
    syncActiveAttentionSnapshot: notifications.syncActiveAttentionSnapshot,
  });

  const legacyTransportConfirmed = canConfirmLegacyDeviceLink(
    controller,
    runnersFresh && runnersDirectoryComplete,
  );
  const syncStatusKnownRef = useRef(false);
  syncStatusKnownRef.current = syncDiag.lastThreadsSyncAt !== null && !loadingStatusSwitch;

  useEffect(() => {
    setRejoinDeviceError(null);
  }, [authScopeKey]);

  const handleRejoinDevice = useCallback(async () => {
    if (rejoinDeviceBusyRef.current) return;
    const scopeAtStart = authScopeKeyRef.current;
    const expectedScope =
      auth?.authenticated && auth.user?.id
        ? { region: auth.region, userId: auth.user.id }
        : undefined;
    rejoinDeviceBusyRef.current = true;
    setRejoiningDevice(true);
    setRejoinDeviceError(null);
    try {
      await api.rejoinDevice(expectedScope);
    } catch (error) {
      if (authScopeKeyRef.current !== scopeAtStart) return;
      const code =
        error && typeof error === 'object' ? (error as { code?: unknown }).code : undefined;
      if (code === 'DEVICE_REJOIN_BUSY' || code === 'SESSION_CHANGED') return;
      setRejoinDeviceError(
        code === 'DEVICE_REJOIN_UNSUPPORTED'
          ? t('status.deviceRemoved.unsupported')
          : t('status.deviceRemoved.failed'),
      );
    } finally {
      rejoinDeviceBusyRef.current = false;
      setRejoiningDevice(false);
    }
  }, [auth, t]);

  useEffect(() => {
    if (presenceCheck.expired) return;
    const epoch = presenceCheck.epoch;
    const timer = window.setTimeout(
      () => setPresenceCheck((prev) => expirePresenceCheck(prev, epoch)),
      PRESENCE_CHECK_GRACE_MS,
    );
    return () => window.clearTimeout(timer);
  }, [presenceCheck.epoch, presenceCheck.expired]);

  const resolvePresence = useCallback(
    (executorId: string, executorOnline: boolean) =>
      resolveExecutorPresence(presenceCheck, executorId, executorOnline),
    [presenceCheck],
  );
  const accountUsageScope = usageAccountScope(auth);
  const providerUsageScope = useMemo(
    () => ({
      runners: usageRunnersOf(runners),
      accountScope: accountUsageScope,
      connect: connectModelPickerUsage,
    }),
    [runners, accountUsageScope],
  );

  useEffect(() => {
    const unsent = session.snapshot.inputProjection?.unsentInputs;
    if (!activeThreadId || !unsent?.length) return;
    const retained = new Set(unsent.map((entry) => entry.item.clientId));
    sessionStore.updateMessages((prev) => {
      const withoutPlaceholders = prev.filter(
        (m) => Boolean(m.id) || !m.clientId || !retained.has(m.clientId),
      );
      return withoutPlaceholders.length === prev.length ? prev : withoutPlaceholders;
    });
    const pending = pendingState.pendingCreationsById[activeThreadId];
    if (pending && retained.has(pending.clientId)) {
      pendingState.settleRetainedCreation(activeThreadId, pending);
    }
  }, [
    activeThreadId,
    pendingState.pendingCreationsById,
    pendingState.settleRetainedCreation,
    session.snapshot.inputProjection,
    sessionStore,
  ]);

  useEffect(() => {
    if (!activeThreadId) return;
    unsentRetryTracker.settle(activeThreadId, session.snapshot.inputProjection, (clientId) =>
      session.snapshot.messages.some((m) => Boolean(m.id) && m.clientId === clientId),
    );
  }, [
    activeThreadId,
    session.snapshot.inputProjection,
    session.snapshot.messages,
    unsentRetryTracker,
  ]);

  const prevAuthScopeKeyRef = useRef<string>(authScopeKey);
  useEffect(() => {
    const prevScope = prevAuthScopeKeyRef.current;
    prevAuthScopeKeyRef.current = authScopeKey;
    syncTagCatalogAuthScope(authScopeKey);
    const nextPending = authScopeKey ? api.peekPendingCreations() : {};
    pendingState.pendingCreationsRef.current = nextPending;
    pendingState.setPendingCreationsById(nextPending);
    notifications.notificationTrackerRef.current.clear();
    notifications.activeAttentionThreadIdsRef.current.clear();
    notifications.setActiveAttentionCount(0);
    if (prevScope !== authScopeKey) {
      clearAllInteractionDrafts();
      deepLinkThreadRef.current = null;
      setDeepLinkThread(null);
      setDeepLinkUnavailableId(null);
      deepLinkInFlightRef.current.clear();
      deepLinkFailedKeyRef.current.clear();
      deepLinkCacheCheckedRef.current.clear();
      session.sideChatCreatedAtByThreadRef.current.clear();
    }
    if (prevScope && prevScope !== authScopeKey) {
      void closeAllNotifications();
      updateAppBadge(0);
    }
  }, [
    authScopeKey,
    notifications.activeAttentionThreadIdsRef,
    notifications.notificationTrackerRef,
    notifications.setActiveAttentionCount,
    pendingState.pendingCreationsRef,
    pendingState.setPendingCreationsById,
    session.sideChatCreatedAtByThreadRef,
  ]);

  const bootstrap = useCallback(async () => {
    try {
      const state = await api.getState();
      authRef.current = state.auth;
      authScopeKeyRef.current = state.auth.authenticated
        ? `${state.auth.region}:${state.auth.user?.id ?? ''}:${state.auth.user?.orgId ?? ''}`
        : '';
      setAuth(state.auth);
      setController(state.controller);
      controllerStatusRef.current = state.controller?.status ?? null;
      setCredentialStorageMode(state.credentialStorageMode);
      if (state.controller?.recentLogs) {
        setLogs(state.controller.recentLogs);
      }
      const leadership = api.getTabLeadership();
      setTabLeadership(leadership);
      tabLeadershipRef.current = leadership;
      if (state.auth.authenticated) {
        sync.applyHydratedThreadsSnapshot(statusModeRef.current);
      }
      setBootstrapped(true);
      if (state.auth.authenticated && state.controller?.status === 'online') {
        sync.scheduleThreadsSync('bootstrap', true);
        if (!sync.schedulesInFlightRef.current && !sync.schedulesLiveSyncedRef.current) {
          sync.scheduleSchedulesSync(true);
        }
      }
    } catch {
      setBootstrapped(true);
    }
  }, [
    sync.applyHydratedThreadsSnapshot,
    sync.scheduleSchedulesSync,
    sync.scheduleThreadsSync,
    sync.schedulesInFlightRef,
    sync.schedulesLiveSyncedRef,
  ]);

  const lastHydratedScopeKeyRef = useRef<string>(threadDraftScope);
  useEffect(() => {
    const prevScope = lastHydratedScopeKeyRef.current;
    lastHydratedScopeKeyRef.current = threadDraftScope;
    if (prevScope && threadDraftScope && prevScope !== threadDraftScope) {
      sync.applyHydratedThreadsSnapshot(statusModeRef.current);
    }
  }, [threadDraftScope, sync.applyHydratedThreadsSnapshot]);

  useEffect(() => {
    void bootstrap();
  }, [bootstrap]);

  const prevStatusModeRef = useRef<'active' | 'archived'>(statusMode);
  useEffect(() => {
    if (prevStatusModeRef.current !== statusMode) {
      prevStatusModeRef.current = statusMode;
      if (authRef.current?.authenticated) {
        sync.threadsSyncSeqRef.current += 1;
        const cached = api.getCachedThreads(statusMode);
        if (cached !== null) {
          setThreads(cached.threads);
          setLoadingStatusSwitch(false);
        } else {
          setThreads([]);
          setLoadingStatusSwitch(controllerStatusRef.current === 'online');
        }
        sync.scheduleThreadsSync(`status-mode:${statusMode}`, true);
      }
    }
  }, [statusMode, sync.scheduleThreadsSync, sync.threadsSyncSeqRef]);

  useEffect(() => {
    if (!auth?.authenticated) return;
    const onVisible = () => {
      if (document.visibilityState !== 'visible') return;
      sync.heartbeatBackoffRef.current = createHeartbeatBackoffState();
      sync.scheduleThreadsSync('visibility:visible');
      sync.scheduleSchedulesSync(false);
      const curId = sessionStore.getTargetThreadId();
      if (curId) {
        const curThread = threadsRef.current.find((item) => item.id === curId);
        if (curThread?.executorOnline) {
          void session.loadMessagesForThread(curId, 'visibility', { silent: true });
        }
      }
    };
    const onOnline = () => {
      sync.heartbeatBackoffRef.current = createHeartbeatBackoffState();
      sync.scheduleThreadsSync('network:online');
    };
    document.addEventListener('visibilitychange', onVisible);
    window.addEventListener('online', onOnline);
    const heartbeat = window.setInterval(() => {
      if (
        document.visibilityState === 'visible' &&
        tabLeadershipRef.current === 'leader' &&
        !sync.syncSchedulerRef.current?.isFullSyncBusy()
      ) {
        sync.scheduleThreadsSync('heartbeat:30s');
      }
    }, 30_000);
    return () => {
      document.removeEventListener('visibilitychange', onVisible);
      window.removeEventListener('online', onOnline);
      window.clearInterval(heartbeat);
    };
  }, [
    auth?.authenticated,
    session.loadMessagesForThread,
    sessionStore,
    sync.heartbeatBackoffRef,
    sync.scheduleSchedulesSync,
    sync.scheduleThreadsSync,
    sync.syncSchedulerRef,
  ]);

  useEffect(() => {
    const unsubStatus = diagnosticsReporter.subscribeStatus(setDiagnosticsStatus);
    setDiagnosticsStatus(diagnosticsReporter.getStatus());
    return unsubStatus;
  }, []);

  useRuntimeEvents({
    shared,
    store: sessionStore,
    liveInteractionIds,
    unsentRetryTracker,
    tRef,
    threadTabsRef: routing.threadTabsRef,
    setThreadTabsByThread: routing.setThreadTabsByThread,
    session,
    sync,
    notifications,
    pending: pendingState,
  });

  const threadById = useMemo(() => {
    const map = new Map<string, UnifiedThread>(threads.map((item) => [item.id, item]));
    for (const entry of Object.values(pendingState.pendingCreationsById)) {
      if (!map.has(entry.threadId)) {
        map.set(entry.threadId, {
          ...entry.optimisticThread,
          running: entry.status !== 'error' && Boolean(entry.optimisticMessage),
        });
      }
    }
    if (deepLinkThread && !map.has(deepLinkThread.id)) {
      const runner = runners.find((r) => r.deviceId === deepLinkThread.executorId);
      map.set(
        deepLinkThread.id,
        runner
          ? {
              ...deepLinkThread,
              executorName: runner.name || deepLinkThread.executorName,
              executorOnline: Boolean(runner.online && runner.remoteControlEnabled),
            }
          : deepLinkThread,
      );
    }
    for (const buddy of buddies) {
      if (buddy.canonicalThreadId && !map.has(buddy.canonicalThreadId)) {
        const stub = buildBuddyCanonicalStub(buddy);
        if (stub) map.set(stub.id, stub);
      }
    }
    return map;
  }, [threads, buddies, deepLinkThread, pendingState.pendingCreationsById, runners]);

  const scheduleIndex = useMemo(() => buildThreadScheduleIndex(schedules), [schedules]);
  const nonBuddyThreads = useMemo(
    () =>
      projectSidebarThreadsWithOrca(
        applyScheduleBindingsToThreads(
          mergeThreadsWithPendingCreations(
            threads.filter((item) => !item.isBuddyThread),
            pendingState.pendingCreationsById,
            statusMode,
          ),
          scheduleIndex,
        ),
        statusMode,
      ),
    [threads, pendingState.pendingCreationsById, statusMode, scheduleIndex],
  );
  const effectiveBackgroundRoute = resolveBackgroundWorkspaceRoute(
    routing.route,
    routing.backgroundRoute,
    statusMode,
  );
  const workspaceNavSection: 'buddy' | 'threads' | 'automations' | 'projects' =
    effectiveBackgroundRoute.kind === 'buddy'
      ? 'buddy'
      : effectiveBackgroundRoute.kind === 'automations'
        ? 'automations'
        : effectiveBackgroundRoute.kind === 'projects'
          ? 'projects'
          : 'threads';
  const selectedProjectId =
    effectiveBackgroundRoute.kind === 'projects'
      ? (effectiveBackgroundRoute.projectId ?? null)
      : null;
  const projectOrders = useProjectOrders(runners, authScopeKey);
  const projectsPage = useProjects({
    enabled: workspaceNavSection === 'projects',
    scope: authScopeKey,
    runners,
    threads,
    threadLimit: limitPerRunner,
  });
  const [newProjectOpen, setNewProjectOpen] = useState(false);

  useEffect(() => {
    if (workspaceNavSection !== 'projects') return;
    if (statusMode !== 'active') {
      setStatusMode('active');
      return;
    }
    if (limitPerRunnerRef.current < MAX_THREADS_PER_RUNNER) sync.showOlderThreads('projects');
  }, [workspaceNavSection, statusMode, sync.showOlderThreads]);

  const activeBuddy = useMemo(() => {
    if (effectiveBackgroundRoute.kind === 'buddy') {
      const fromRoute = resolveBuddyFromRoute(effectiveBackgroundRoute.buddyId, buddies);
      if (fromRoute) return fromRoute;
    }
    return activeBuddyId
      ? (buddies.find((b) => b.id === activeBuddyId) ?? null)
      : (buddies[0] ?? null);
  }, [effectiveBackgroundRoute, activeBuddyId, buddies]);
  const activeBuddyThreads = useMemo(
    () => (activeBuddy ? listThreadsForBuddy(threads, activeBuddy) : []),
    [threads, activeBuddy],
  );
  const activeThread = activeThreadId ? (threadById.get(activeThreadId) ?? null) : null;
  activeThreadRef.current = activeThread;

  const activeSideChatBoundary = sideChatHistoryBoundary(
    activeThread,
    session.sideChatCreatedAtByThreadRef.current,
  );
  const visibleHistory = useMemo(
    () => historyAfterBoundary(session.snapshot.messages, activeSideChatBoundary),
    [session.snapshot.messages, activeSideChatBoundary],
  );
  const primaryThreadUrlAnchorContext = useMemo<ThreadUrlAnchorContext | undefined>(() => {
    if (
      !activeThread ||
      effectiveBackgroundRoute.kind !== 'buddy' ||
      effectiveBackgroundRoute.threadId ||
      !activeBuddy
    ) {
      return undefined;
    }
    const belongsToActiveBuddy =
      Boolean(activeThread.isBuddyThread) &&
      (activeBuddyThreads.some((item) => item.id === activeThread.id) ||
        activeThread.companionId === activeBuddy.botId ||
        (activeBuddy.memberKeys ?? []).some(
          (m) => m.executorId === activeThread.executorId && m.botId === activeThread.companionId,
        ));
    if (!belongsToActiveBuddy) return undefined;
    const ids = new Set<string>([activeBuddy.id]);
    if (activeBuddy.id === BUILTIN_CINDY_BUDDY_ID || activeBuddy.templateId === 'cindy') {
      ids.add(BUILTIN_CINDY_BUDDY_ID);
      ids.add('cindy');
    }
    for (const member of activeBuddy.memberKeys ?? []) {
      ids.add(`${member.executorId}::${member.botId}`);
    }
    return { buddyRouteIds: [...ids] };
  }, [activeThread, effectiveBackgroundRoute, activeBuddy, activeBuddyThreads]);

  const activeThreadTabsState = activeThread
    ? getThreadTabsState(routing.threadTabsByThread, activeThread.id)
    : EMPTY_THREAD_TABS_STATE;
  const routeTabIdForActiveThread =
    activeThread &&
    (effectiveBackgroundRoute.kind === 'threads' || effectiveBackgroundRoute.kind === 'buddy') &&
    effectiveBackgroundRoute.threadId === activeThread.id
      ? (effectiveBackgroundRoute.tabId ?? THREAD_CHAT_TAB_ID)
      : undefined;
  const activeThreadTabId = resolveActiveThreadTabId(
    activeThreadTabsState,
    routeTabIdForActiveThread,
  );
  const routeWorkerIdForActiveThread =
    activeThread &&
    (effectiveBackgroundRoute.kind === 'threads' || effectiveBackgroundRoute.kind === 'buddy') &&
    effectiveBackgroundRoute.threadId === activeThread.id
      ? effectiveBackgroundRoute.workerId
      : undefined;

  const orca = useOrcaCollab({
    authenticated: Boolean(auth?.authenticated),
    controllerStatus: controller?.status,
    activeThread,
    statusMode,
    isOverlayOpen: routing.isOverlayOpen,
    routeWorkerIdForActiveThread,
    threadsRef,
    threadById,
    nonBuddyThreads,
    runners,
    leadPaneHiddenByCollabRef,
    orcaRosterWorkerThreadIdsRef,
    orcaWorkerViewRef,
    setReadReceiptTick: notifications.setReadReceiptTick,
    getViewedThreadId: notifications.getViewedThreadId,
    syncActiveThreadWorkerInUrl: routing.syncActiveThreadWorkerInUrl,
    navigate: routing.navigate,
  });

  const onlineRunnerIds = useMemo(
    () => new Set(runners.filter((r) => r.online && r.remoteControlEnabled).map((r) => r.deviceId)),
    [runners],
  );
  const onlineRunnerCount = onlineRunnerIds.size;
  const onlineRunnerSignature = useMemo(
    () =>
      runners
        .filter((r) => r.online && r.remoteControlEnabled)
        .map((r) => r.deviceId)
        .sort()
        .join(','),
    [runners],
  );

  const routeActions = useRouteThreadReconciliation({
    authenticated: Boolean(auth?.authenticated),
    authScopeKeyRef,
    route: routing.route,
    routeRef: routing.routeRef,
    backgroundRouteRef: routing.backgroundRouteRef,
    effectiveBackgroundRoute,
    buddies,
    threads,
    runners,
    onlineRunnerSignature,
    threadById,
    activeBuddyId,
    setActiveBuddyId,
    statusMode,
    statusModeRef,
    setStatusMode,
    isMobile: prefs.isMobile,
    setMobileDrawerOpen: prefs.setMobileDrawerOpen,
    lastThreadsSyncAt: syncDiag.lastThreadsSyncAt,
    threadTabsRef: routing.threadTabsRef,
    updateThreadTabs: routing.updateThreadTabs,
    navigate: routing.navigate,
    syncActiveThreadTabInUrl: routing.syncActiveThreadTabInUrl,
    getActiveThreadId,
    setActiveThreadIdDirect,
    clearActiveThreadView: session.clearActiveThreadView,
    setLoadingMessages: setLoadingMessagesDirect,
    getSessionModelPatchRev: session.getSessionModelPatchRev,
    applySessionModelFieldsToThread: session.applySessionModelFieldsToThread,
    subscribedThreadIdRef: session.subscribedThreadIdRef,
    pendingSubscribeThreadIdRef: session.pendingSubscribeThreadIdRef,
    deepLinkThreadRef,
    setDeepLinkThread,
    setDeepLinkUnavailableId,
    deepLinkInFlightRef,
    deepLinkCacheCheckedRef,
    deepLinkFailedKeyRef,
    openThread: session.openThread,
  });

  const lifecycle = useAppLifecycle({
    authenticated: Boolean(auth?.authenticated),
    authRef,
    locale,
    isMac,
    isMobile: prefs.isMobile,
    pwaEnv: notifications.pwaEnv,
    store: sessionStore,
    olderPagesLoadedRef: session.olderPagesLoadedRef,
    syncStatusKnownRef,
    isRecordingShortcutRef: prefs.isRecordingShortcutRef,
    newThreadOpenRef: pendingState.newThreadOpenRef,
    pendingCreationsRef: pendingState.pendingCreationsRef,
    buddiesRef,
    threadsRef,
    routeRef: routing.routeRef,
    statusModeRef,
    threadTabsRef: routing.threadTabsRef,
    themeRef: prefs.themeRef,
    shortcutBindings: prefs.shortcutBindings,
    setSidebarOpen: prefs.setSidebarOpen,
    setMobileDrawerOpen: prefs.setMobileDrawerOpen,
    setAccountOpen,
    setSearchOpen,
    setNewThreadOpen: pendingState.setNewThreadOpen,
    setNewThreadExecutorId: pendingState.setNewThreadExecutorId,
    setNewThreadWorkingDir: pendingState.setNewThreadWorkingDir,
    activeBuddy,
    activeBuddyId,
    buddies,
    threadById,
    selectBuddy: session.selectBuddy,
    navigate: routing.navigate,
    closeOverlayPanel: routing.closeOverlayPanel,
    handleCloseFeatureTab: routeActions.handleCloseFeatureTab,
    handleThemeChange: prefs.handleThemeChange,
  });

  useEffect(() => {
    if (!bootstrapped || lifecycle.versionUpdate.updateAvailable) return;
    return preloadLazyViews(LAZY_VIEWS);
  }, [bootstrapped, lifecycle.versionUpdate.updateAvailable]);

  shellSwipeBlockedRef.current =
    pendingState.newThreadOpen ||
    accountOpen ||
    lifecycle.activeAnnouncement !== null ||
    routing.isOverlayOpen;

  const pendingActions = usePendingThreadCreations({
    shared,
    store: sessionStore,
    state: pendingState,
    t,
    messageLoadSeqRef: session.messageLoadSeqRef,
    threadOpenEpochRef: session.threadOpenEpochRef,
    pendingSubscribeThreadIdRef: session.pendingSubscribeThreadIdRef,
    subscribedThreadIdRef: session.subscribedThreadIdRef,
    notificationTrackerRef: notifications.notificationTrackerRef,
    resetOlderMessagesState: session.resetOlderMessagesState,
    resetInputProjection: session.resetInputProjection,
    subscribeActiveThread: session.subscribeActiveThread,
    loadMessagesForThread: session.loadMessagesForThread,
    openThread: session.openThread,
    leaveActiveThread: routeActions.leaveActiveThread,
    scheduleThreadsSync: sync.scheduleThreadsSync,
    applyFullRunnerDirectorySnapshot: sync.applyFullRunnerDirectorySnapshot,
    navigate: routing.navigate,
  });

  const actions = useThreadActions({
    shared,
    store: sessionStore,
    authScopeKey,
    threadDraftScope,
    isMobile: prefs.isMobile,
    threads,
    deepLinkThread,
    activeBuddy,
    activeThread,
    activeLeadWorkerThreads: orca.activeLeadWorkerThreads,
    sidebarThreads: orca.sidebarThreads,
    threadById,
    runners,
    orcaWorkers: orca.orcaTeam.workers,
    scheduleIndex,
    pendingCreationsRef: pendingState.pendingCreationsRef,
    routeRef: routing.routeRef,
    threadTabsRef: routing.threadTabsRef,
    fragmentScrollCleanupRef: routing.fragmentScrollCleanupRef,
    updateThreadTabs: routing.updateThreadTabs,
    navigate: routing.navigate,
    setMobileDrawerOpen: prefs.setMobileDrawerOpen,
    setActiveAnnouncementSlug: lifecycle.setActiveAnnouncementSlug,
    setNewThreadOpen: pendingState.setNewThreadOpen,
    setNewThreadExecutorId: pendingState.setNewThreadExecutorId,
    setNewThreadWorkingDir: pendingState.setNewThreadWorkingDir,
    openThread: session.openThread,
    leaveActiveThread: routeActions.leaveActiveThread,
    handleLoadOlderMessages: session.handleLoadOlderMessages,
    handleThreadCreated: pendingActions.handleThreadCreated,
    scheduleThreadsSync: sync.scheduleThreadsSync,
    scheduleSchedulesSync: sync.scheduleSchedulesSync,
    t,
    tp,
  });

  const commands = useActiveThreadCommands({
    activeThread,
    store: sessionStore,
    shared,
    getSessionModelPatchRev: session.getSessionModelPatchRev,
    getSessionModelFieldRev: session.getSessionModelFieldRev,
    applySessionModelFieldsToThread: session.applySessionModelFieldsToThread,
    modelSwitchIntentsByThreadRef: session.modelSwitchIntentsByThreadRef,
    modelIntentRevisionRef: session.modelIntentRevisionRef,
    pendingCreationsRef: pendingState.pendingCreationsRef,
    notificationTrackerRef: notifications.notificationTrackerRef,
    unarchiveAfterSend: actions.unarchiveAfterSend,
    unsentRetryTracker,
    findLatestThread: actions.findLatestThread,
    clearAwaitingTurnStart: session.clearAwaitingTurnStart,
    armAwaitingTurnStart: session.armAwaitingTurnStart,
    loadMessagesForThread: session.loadMessagesForThread,
    scheduleThreadsSync: sync.scheduleThreadsSync,
  });

  const chatCovered =
    (prefs.isMobile && prefs.mobileDrawerOpen) ||
    pendingState.newThreadOpen ||
    accountOpen ||
    lifecycle.activeAnnouncement !== null ||
    routing.isOverlayOpen ||
    searchOpen;
  const chatCoveredRef = useRef(chatCovered);
  chatCoveredRef.current = chatCovered;

  usePrimaryReadReceiptsAndBadge({
    bootstrapped,
    tabLeadership,
    authenticated: Boolean(auth?.authenticated),
    notificationsEnabled: notifications.notificationsEnabled,
    notificationCapability: notifications.notificationCapability,
    activeAttentionCount: notifications.activeAttentionCount,
    route: routing.route,
    activeThreadId,
    threadTabsByThread: routing.threadTabsByThread,
    hasRenderedMessages: session.hasRenderedMessages,
    loadingMessages: session.snapshot.loadingMessages,
    historyLoadsRev: session.snapshot.historyLoadsRev,
    historyLoadsInFlight: sessionStore.historyLoadsInFlight,
    freshHistoryThreadId: session.snapshot.freshHistoryThreadId,
    freshHistoryRev: session.snapshot.freshHistoryRev,
    chatCovered,
    chatCoveredRef,
    leadPaneHiddenByCollabRef,
    threadsRef,
    readReceiptGateRef: notifications.readReceiptGateRef,
    readReceiptTick: notifications.readReceiptTick,
    setReadReceiptTick: notifications.setReadReceiptTick,
    getRouteChatThreadId: notifications.getRouteChatThreadId,
    getViewedThreadId: notifications.getViewedThreadId,
  });

  useDismissableLayer({
    enabled: accountOpen,
    refs: [accountMenuRef, accountTriggerRef, mobileAccountTriggerRef],
    escapeTarget: 'document',
    ignoreDefaultPrevented: true,
    preventEscapeDefault: false,
    stopEscapePropagation: false,
    onPointerDownOutside: () => setAccountOpen(false),
    onEscapeKeyDown: (e) => {
      if (
        pendingState.newThreadOpenRef.current ||
        lifecycle.activeAnnouncementRef.current !== null ||
        isOverlayRoute(routing.routeRef.current)
      ) {
        return;
      }
      e.preventDefault();
      e.stopPropagation();
      setAccountOpen(false);
    },
  });

  useEffect(() => {
    if (prefs.isMobile && !prefs.mobileDrawerOpen) {
      setAccountOpen(false);
    }
  }, [prefs.isMobile, prefs.mobileDrawerOpen]);

  useEffect(() => {
    const wasOpen = prevAccountOpenRef.current;
    prevAccountOpenRef.current = accountOpen;
    if (accountOpen) {
      const raf = window.requestAnimationFrame(() => {
        const menu = accountMenuRef.current;
        if (!menu || menu.contains(document.activeElement)) return;
        const firstFocusable = menu.querySelector<HTMLElement>(
          'button:not([disabled]), [tabindex]:not([tabindex="-1"])',
        );
        (firstFocusable ?? menu).focus();
      });
      return () => window.cancelAnimationFrame(raf);
    }
    if (wasOpen && (!prefs.isMobile || prefs.mobileDrawerOpen)) {
      const trigger = prefs.isMobile ? mobileAccountTriggerRef.current : accountTriggerRef.current;
      const raf = window.requestAnimationFrame(() => {
        const active = document.activeElement;
        if (
          trigger &&
          trigger.isConnected &&
          (!active || active === document.body || active === mobileDrawerRef.current)
        ) {
          trigger.focus();
        }
      });
      return () => window.cancelAnimationFrame(raf);
    }
  }, [accountOpen, prefs.isMobile, prefs.mobileDrawerOpen]);

  useEffect(() => {
    if (!prefs.isMobile || !prefs.mobileDrawerOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (isImeComposing(e)) return;
      if (e.key !== 'Escape' || e.defaultPrevented) return;
      if (
        pendingState.newThreadOpen ||
        accountOpen ||
        lifecycle.activeAnnouncement !== null ||
        routing.isOverlayOpen
      ) {
        return;
      }
      if (searchOpen) {
        setSearchQuery('');
        setSearchOpen(false);
        return;
      }
      prefs.setMobileDrawerOpen(false);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [
    prefs.isMobile,
    prefs.mobileDrawerOpen,
    prefs.setMobileDrawerOpen,
    pendingState.newThreadOpen,
    accountOpen,
    lifecycle.activeAnnouncement,
    routing.isOverlayOpen,
    searchOpen,
  ]);

  useEffect(() => {
    const wasOpen = prevMobileDrawerOpenRef.current;
    prevMobileDrawerOpenRef.current = prefs.mobileDrawerOpen;
    if (!prefs.isMobile || !auth?.authenticated) return;

    if (prefs.mobileDrawerOpen) {
      const active = document.activeElement;
      if (
        !wasOpen &&
        active instanceof HTMLElement &&
        active !== document.body &&
        !mobileDrawerRef.current?.contains(active)
      ) {
        lastFocusedBeforeDrawerRef.current = active;
      }
      const raf = window.requestAnimationFrame(() => {
        const drawer = mobileDrawerRef.current;
        if (!drawer) return;
        const searchInput = drawer.querySelector<HTMLInputElement>('.nara-mobile-search-input');
        if (searchInput) {
          searchInput.focus();
          return;
        }
        if (!drawer.contains(document.activeElement)) {
          drawer.focus();
        }
      });
      return () => window.cancelAnimationFrame(raf);
    }

    if (wasOpen) {
      const prev = lastFocusedBeforeDrawerRef.current;
      lastFocusedBeforeDrawerRef.current = null;
      if (
        prev &&
        prev.isConnected &&
        lifecycle.activeAnnouncementRef.current === null &&
        !pendingState.newThreadOpenRef.current
      ) {
        window.requestAnimationFrame(() => {
          if (
            lifecycle.activeAnnouncementRef.current === null &&
            !pendingState.newThreadOpenRef.current &&
            prev.isConnected
          ) {
            prev.focus();
          }
        });
      }
    }
  }, [
    prefs.isMobile,
    prefs.mobileDrawerOpen,
    auth?.authenticated,
    lifecycle.activeAnnouncementRef,
    pendingState.newThreadOpenRef,
  ]);

  const openNewThread = useCallback(
    (executorId: string | null = null, workingDir: string | null = null) => {
      pendingState.setNewThreadExecutorId(executorId);
      pendingState.setNewThreadWorkingDir(workingDir);
      pendingState.setNewThreadOpen(true);
    },
    [
      pendingState.setNewThreadExecutorId,
      pendingState.setNewThreadOpen,
      pendingState.setNewThreadWorkingDir,
    ],
  );

  const closeNewThread = useCallback(() => {
    pendingState.setNewThreadOpen(false);
    pendingState.setNewThreadExecutorId(null);
    pendingState.setNewThreadWorkingDir(null);
    pendingState.setNewThreadRestoreDraft(null);
  }, [
    pendingState.setNewThreadExecutorId,
    pendingState.setNewThreadOpen,
    pendingState.setNewThreadRestoreDraft,
    pendingState.setNewThreadWorkingDir,
  ]);

  const handleSelectThreadsNav = useCallback(() => {
    const currentNonBuddyId =
      activeThreadId && !threadById.get(activeThreadId)?.isBuddyThread ? activeThreadId : undefined;
    const rememberedTabId = currentNonBuddyId
      ? resolveActiveThreadTabId(getThreadTabsState(routing.threadTabsRef.current, currentNonBuddyId))
      : THREAD_CHAT_TAB_ID;
    routing.navigate({
      kind: 'threads',
      statusMode,
      threadId: currentNonBuddyId,
      ...(currentNonBuddyId && rememberedTabId !== THREAD_CHAT_TAB_ID
        ? { tabId: rememberedTabId }
        : {}),
    });
  }, [activeThreadId, routing.navigate, routing.threadTabsRef, statusMode, threadById]);

  const handleRenameRunner = useCallback(
    async (deviceId: string, name: string) => {
      const applyRenamedToUi = (targetId: string, nextName: string) => {
        setRunners((prev) =>
          prev.map((r) => (r.deviceId === targetId ? { ...r, name: nextName } : r)),
        );
        setThreads((prev) =>
          prev.map((th) => (th.executorId === targetId ? { ...th, executorName: nextName } : th)),
        );
        setSchedules((prev) =>
          prev.map((s) => (s.executorId === targetId ? { ...s, executorName: nextName } : s)),
        );
        const cached = api.getCachedThreads(statusMode);
        if (cached?.buddies) {
          setBuddies(cached.buddies);
        } else {
          setBuddies((prev) =>
            prev.map((b) => {
              if (b.executorId !== targetId) return b;
              const extraCount = (b.memberKeys?.length ?? 1) - 1;
              return {
                ...b,
                executorName: extraCount > 0 ? `${nextName} (+${extraCount})` : nextName,
              };
            }),
          );
        }
      };
      try {
        const renamed = await api.renameRunner(deviceId, name);
        applyRenamedToUi(renamed.deviceId, renamed.name);
      } catch (error) {
        if (
          error &&
          typeof error === 'object' &&
          (error as { code?: unknown }).code === 'RENAME_PARTIAL' &&
          typeof (error as { appliedName?: unknown }).appliedName === 'string'
        ) {
          applyRenamedToUi(deviceId, (error as { appliedName: string }).appliedName);
        }
        throw error;
      }
    },
    [statusMode],
  );

  const handleSignOut = useCallback(async () => {
    if (signingOut) return;
    setSigningOut(true);
    const originSignOutScope = authScopeKeyRef.current || null;
    const originAuthSessionGen = authSessionGenRef.current;
    signingOutScopeRef.current = originSignOutScope;
    try {
      await api.logout();
    } catch (err) {
      const code = err && typeof err === 'object' ? (err as { code?: unknown }).code : undefined;
      if (code === 'ACCOUNT_SCOPE_CHANGED') {
        setAccountOpen(false);
        if (prefs.isMobile) prefs.setMobileDrawerOpen(false);
        return;
      }
      diagnosticsReporter.record({
        level: 'warn',
        category: 'runtime-error',
        code: typeof code === 'string' ? code : 'LOGOUT_FAILED',
        message: err instanceof Error ? err.message : String(err),
      });
      actions.showToast(
        code === 'LOGOUT_HANDOFF_UNAVAILABLE'
          ? t('account.signOutReloadOtherTabs')
          : t('account.signOutFailed'),
        'error',
      );
      return;
    } finally {
      signingOutScopeRef.current = null;
      setSigningOut(false);
    }
    setAccountOpen(false);
    if (prefs.isMobile) prefs.setMobileDrawerOpen(false);
    if (
      authScopeKeyRef.current &&
      (authSessionGenRef.current !== originAuthSessionGen ||
        authScopeKeyRef.current !== originSignOutScope)
    ) {
      return;
    }
    sync.liveSyncedStatusesRef.current.clear();
    sync.cleanSyncedStatusesRef.current.clear();
    sync.schedulesLiveSyncedRef.current = false;
    setSchedulesSyncedOnce(false);
    session.subscribedThreadIdRef.current = null;
    session.pendingSubscribeThreadIdRef.current = null;
    diagnosticsReporter.clearPendingQueue();
    clearAllInteractionDrafts();
    lastControllerIssueSigRef.current = null;
    setLogs([]);
    setSyncDiag(INITIAL_SYNC_DIAGNOSTICS);
    await bootstrap();
  }, [
    actions.showToast,
    bootstrap,
    prefs.isMobile,
    prefs.setMobileDrawerOpen,
    session.pendingSubscribeThreadIdRef,
    session.subscribedThreadIdRef,
    signingOut,
    sync.cleanSyncedStatusesRef,
    sync.liveSyncedStatusesRef,
    sync.schedulesLiveSyncedRef,
    t,
  ]);

  if (!bootstrapped) {
    return <AppLoadingShell />;
  }

  if (!auth?.authenticated) {
    return (
      <LoginView
        region={auth?.region ?? 'global'}
        onRegionChange={async (next, opts) => {
          sync.liveSyncedStatusesRef.current.clear();
          sync.cleanSyncedStatusesRef.current.clear();
          sync.resetScheduleSyncState(true);
          const state = await api.setRegion(next, opts);
          authRef.current = state.auth;
          setAuth(state.auth);
          setController(state.controller);
        }}
        onAuthenticated={() => void bootstrap()}
      />
    );
  }

  const threadsNeedsYouCount = orca.sidebarThreads.filter((th) => th.needsYou).length;
  const buddiesNeedsYouCount = buddies.filter((b) => b.needsYou).length;
  const totalNeedsYouCount = threadsNeedsYouCount + buddiesNeedsYouCount;
  const automationsAlertCount = schedules.filter((s) => s.unreadFailedCount > 0).length;
  const automationsRunningCount = schedules.filter((s) => s.running).length;
  const activeThreadSchedules = activeThread
    ? getSchedulesForThread(activeThread, scheduleIndex)
    : [];
  const requestedScheduleId =
    effectiveBackgroundRoute.kind === 'automations'
      ? (effectiveBackgroundRoute.scheduleId ?? null)
      : null;
  const requestedScheduleExecutorId = requestedScheduleId
    ? (parseThreadKey(requestedScheduleId)?.executorId ?? null)
    : null;
  const selectedAutomation =
    effectiveBackgroundRoute.kind === 'automations' && requestedScheduleId
      ? (schedules.find((s) => s.id === requestedScheduleId) ?? null)
      : null;
  const selectedAutomationNotFound =
    effectiveBackgroundRoute.kind === 'automations' &&
    Boolean(requestedScheduleId) &&
    !selectedAutomation &&
    schedulesSyncedOnce &&
    !schedulesLoading &&
    !(requestedScheduleExecutorId && failedScheduleRunnerIds.has(requestedScheduleExecutorId));

  const initials = (auth.user?.displayName || auth.user?.email || 'N').slice(0, 2).toUpperCase();
  const activeSyncErrors = getActiveSyncErrorCount(syncDiag);
  const connectionAlert: 'offline' | 'warn' | null =
    controller?.status !== 'online' ? 'offline' : activeSyncErrors > 0 ? 'warn' : null;
  const avatarOnlineRunnerCount = runnersFresh ? onlineRunnerCount : liveOnlineDeviceIds.size;
  const serverConnectionState = resolveServerConnectionState(
    controller?.status,
    avatarOnlineRunnerCount,
    runnersFresh || liveOnlineDeviceIds.size > 0,
  );
  const installHintKind = resolveInstallHintKind(notifications.pwaEnv, notifications.hasInstallPrompt);
  const threadsRailTitle = t('nav.threadsWithShortcut', {
    shortcut: prefs.displayShortcuts.goThreads,
  });
  const automationsRailTitle = t('nav.automationsWithShortcut', {
    shortcut: prefs.displayShortcuts.goAutomations,
  });
  const projectsRailTitle = t('nav.projectsWithShortcut', {
    shortcut: prefs.displayShortcuts.goProjects,
  });
  const statusMenuTitle = `${t('nav.statusWithShortcut', { shortcut: prefs.displayShortcuts.goStatus })} · ${
    activeSyncErrors > 0
      ? t('account.statusBadgeError', { count: activeSyncErrors })
      : t('account.statusBadgeOnline', { count: onlineRunnerCount })
  }`;
  const preferencesMenuTitle = t('nav.preferencesWithShortcut', {
    shortcut: prefs.displayShortcuts.openPreferences,
  });
  const routeTargetThreadId =
    effectiveBackgroundRoute.kind === 'threads' || effectiveBackgroundRoute.kind === 'buddy'
      ? (effectiveBackgroundRoute.threadId ?? null)
      : null;
  const isResolvingDeepLink =
    Boolean(routeTargetThreadId) && !activeThread && deepLinkUnavailableId !== routeTargetThreadId;

  const activeThreadCollabHeaderAction = activeThread?.taskMove ? undefined : orca.activeIsOrcaLead &&
    activeThread ? (
    <OrcaLeadMenu
      isMobile={prefs.isMobile}
      canAddWorker={orca.orcaLeadOnline && !orca.orcaAtWorkerLimit}
      workerLimit={orca.orcaAtWorkerLimit ? orca.orcaTeam.settings.workerHardLimit : null}
      onAddWorker={() => orca.setOrcaModalMode({ kind: 'create', leadThreadId: activeThread.id })}
      onEndCollab={() => orca.setOrcaEndCollabLeadId(activeThread.id)}
    />
  ) : orca.canStartOrcaCollab && activeThread ? (
    <button
      type="button"
      className="nara-icon-btn"
      onClick={() => orca.setOrcaModalMode({ kind: 'start', leadThreadId: activeThread.id })}
      title={t('orca.action.start')}
      aria-label={t('orca.action.start')}
    >
      <Users size={14} strokeWidth={1.85} />
    </button>
  ) : undefined;

  const sidebarToggleControl =
    prefs.isMobile || !prefs.sidebarOpen ? (
      <SidebarToggleButton
        needsYouCount={totalNeedsYouCount}
        shortcutLabel={prefs.displayShortcuts.toggleSidebar}
        onClick={() => prefs.setSidebarOpen(true)}
      />
    ) : undefined;

  const renderNewsButton = (placement: 'rail' | 'drawer') => (
    <NewsButton
      key={placement === 'drawer' && !prefs.mobileDrawerOpen ? 'drawer-closed' : placement}
      announcements={lifecycle.allAnnouncements}
      seenSlugs={lifecycle.seenAnnouncementSlugs}
      placement={placement}
      onSeen={lifecycle.handleSeenAnnouncement}
      onOpen={lifecycle.handleOpenAnnouncement}
    />
  );

  const sidebarContent = (
    <AppSidebarSwitch
      navSection={routing.navSection}
      workspaceNavSection={workspaceNavSection}
      buddies={buddies}
      activeBuddy={activeBuddy}
      activeBuddyId={activeBuddyId}
      activeBuddyThreads={activeBuddyThreads}
      threads={threads}
      nonBuddyThreads={nonBuddyThreads}
      sidebarThreads={orca.sidebarThreads}
      activeThreadId={activeThreadId}
      orcaWorkerViewThread={orca.orcaWorkerViewThread}
      projectOrders={projectOrders}
      projectsPage={projectsPage}
      selectedProjectId={selectedProjectId}
      schedules={schedules}
      scheduleIndex={scheduleIndex}
      selectedAutomationId={selectedAutomation?.id ?? requestedScheduleId}
      schedulesLoading={schedulesLoading}
      schedulesSyncedOnce={schedulesSyncedOnce}
      statusMode={statusMode}
      filter={filter}
      filters={prefs.filters}
      searchOpen={searchOpen}
      searchQuery={searchQuery}
      syncDiag={syncDiag}
      loadingStatusSwitch={loadingStatusSwitch}
      onlineRunnerCount={onlineRunnerCount}
      onlineRunnerIds={onlineRunnerIds}
      limitPerRunner={limitPerRunner}
      displayShortcuts={prefs.displayShortcuts}
      isMobile={prefs.isMobile}
      initials={initials}
      accountTitle={auth.user?.displayName || t('account.menu')}
      accountOpen={accountOpen}
      mobileAccountTriggerRef={mobileAccountTriggerRef}
      connectionAlert={connectionAlert}
      serverConnectionState={serverConnectionState}
      avatarOnlineRunnerCount={avatarOnlineRunnerCount}
      threadsNeedsYouCount={threadsNeedsYouCount}
      automationsAlertCount={automationsAlertCount}
      automationsRunningCount={automationsRunningCount}
      drawerNewsSlot={renderNewsButton('drawer')}
      versionUpdate={lifecycle.versionUpdate}
      reloadShortcutLabel={lifecycle.reloadShortcutLabel}
      threadContextMenu={actions.threadContextMenu}
      renamingThreadId={actions.renamingThreadId}
      pendingCreationsById={pendingState.pendingCreationsById}
      sidebarThreadOrderRef={actions.sidebarThreadOrderRef}
      threadTabsByThread={routing.threadTabsByThread}
      onTriggerReload={lifecycle.handleTriggerReload}
      onSelectBuddy={session.selectBuddy}
      onSelectThreadsNav={handleSelectThreadsNav}
      onSetSidebarOpen={prefs.setSidebarOpen}
      onSetMobileDrawerOpen={prefs.setMobileDrawerOpen}
      onSetAccountOpen={setAccountOpen}
      onSetSearchOpen={setSearchOpen}
      onSetSearchQuery={setSearchQuery}
      onSetFilter={setFilter}
      onFiltersChange={prefs.handleFiltersChange}
      onSetStatusMode={setStatusMode}
      onShowOlderThreads={sync.showOlderThreads}
      onOpenThread={session.openThread}
      onOpenOrcaWorker={actions.openOrcaWorker}
      onOpenNewThread={openNewThread}
      onOpenNewProject={() => setNewProjectOpen(true)}
      onQuickArchiveToggle={actions.handleQuickArchiveToggle}
      onSetThreadContextMenu={actions.setThreadContextMenu}
      onSetRenamingThreadId={actions.setRenamingThreadId}
      onCommitRenameThread={actions.handleCommitRenameThread}
      onShowToast={actions.showToast}
      onNavigate={routing.navigate}
    />
  );

  const openOverlayFromAccount = (
    target: Parameters<typeof routing.navigate>[0],
    clearSearchOnMobile = false,
  ) => {
    setAccountOpen(false);
    pendingState.setNewThreadOpen(false);
    pendingState.setNewThreadExecutorId(null);
    pendingState.setNewThreadWorkingDir(null);
    if (prefs.isMobile) {
      if (clearSearchOnMobile) {
        setSearchQuery('');
        setSearchOpen(false);
      }
      prefs.setMobileDrawerOpen(false);
    }
    routing.navigate(target);
  };

  const accountMenuElement = accountOpen ? (
    <AccountMenu
      menuRef={accountMenuRef}
      isMobile={prefs.isMobile}
      auth={auth}
      controller={controller}
      theme={prefs.theme}
      navSection={routing.navSection}
      activeSyncErrors={activeSyncErrors}
      onlineRunnerCount={onlineRunnerCount}
      displayShortcuts={prefs.displayShortcuts}
      statusMenuTitle={statusMenuTitle}
      preferencesMenuTitle={preferencesMenuTitle}
      signingOut={signingOut}
      onThemeChange={prefs.handleThemeChange}
      onOpenStatus={() => openOverlayFromAccount({ kind: 'status', tab: routing.statusTab }, true)}
      onOpenUsage={() => openOverlayFromAccount({ kind: 'usage' })}
      onOpenSettings={() => openOverlayFromAccount({ kind: 'settings', section: 'general' })}
      onSignOut={handleSignOut}
    />
  ) : null;

  const shellStyle = !prefs.isMobile
    ? ({ '--sidebar-width': `${prefs.sidebarWidth}px` } as CSSProperties)
    : undefined;
  const snap = session.snapshot;

  return (
    <NaraLinkNavigationProvider onNavigate={actions.handleNavigateInternalLink}>
      <ArchivedThreadLookupContext.Provider value={actions.isKnownArchivedThread}>
        <KnownThreadLookupContext.Provider value={actions.lookupKnownThread}>
          <ExecutorPresenceContext.Provider value={resolvePresence}>
            <ProviderUsageScopeContext.Provider value={providerUsageScope}>
              <div
                className={`nara-shell ${prefs.isMobile ? 'is-mobile' : 'is-desktop'} ${prefs.resizingSidebar ? 'is-resizing' : ''}`}
                style={shellStyle}
                onTouchStart={prefs.handleShellTouchStart}
                onTouchEnd={prefs.handleShellTouchEnd}
              >
                {!prefs.isMobile && (
                  <AppIconRail
                    isOverlayOpen={routing.isOverlayOpen}
                    buddies={buddies}
                    workspaceNavSection={workspaceNavSection}
                    activeBuddy={activeBuddy}
                    displayShortcuts={prefs.displayShortcuts}
                    threadsRailTitle={threadsRailTitle}
                    automationsRailTitle={automationsRailTitle}
                    projectsRailTitle={projectsRailTitle}
                    automationsAlertCount={automationsAlertCount}
                    automationsRunningCount={automationsRunningCount}
                    onlineRunnerCount={onlineRunnerCount}
                    versionUpdate={lifecycle.versionUpdate}
                    reloadShortcutLabel={lifecycle.reloadShortcutLabel}
                    newsNode={renderNewsButton('rail')}
                    accountTriggerRef={accountTriggerRef}
                    initials={initials}
                    accountDisplayName={auth.user?.displayName || t('account.menu')}
                    accountOpen={accountOpen}
                    serverConnectionState={serverConnectionState}
                    avatarOnlineRunnerCount={avatarOnlineRunnerCount}
                    connectionAlert={connectionAlert}
                    resolvePresence={resolvePresence}
                    onSelectBuddy={session.selectBuddy}
                    onSelectThreads={handleSelectThreadsNav}
                    onSelectAutomations={() => routing.navigate({ kind: 'automations' })}
                    onSelectProjects={() => routing.navigate({ kind: 'projects' })}
                    onNewThread={() => openNewThread(null, null)}
                    onTriggerReload={lifecycle.handleTriggerReload}
                    onToggleAccount={() => setAccountOpen((v) => !v)}
                  />
                )}

                {!prefs.isMobile && accountMenuElement}

                {prefs.isMobile ? (
                  <>
                    <div
                      className={`nara-mobile-scrim ${prefs.mobileDrawerOpen ? 'is-open' : ''}`}
                      aria-hidden="true"
                      onClick={() => {
                        setAccountOpen(false);
                        prefs.setMobileDrawerOpen(false);
                      }}
                    />
                    <div
                      ref={mobileDrawerRef}
                      tabIndex={-1}
                      className={`nara-mobile-drawer ${prefs.mobileDrawerOpen ? 'is-open' : ''}`}
                      role="dialog"
                      aria-modal={prefs.mobileDrawerOpen}
                      aria-hidden={!prefs.mobileDrawerOpen}
                      aria-label={t('nav.primary')}
                      inert={!prefs.mobileDrawerOpen}
                    >
                      {sidebarContent}
                      {accountMenuElement}
                    </div>
                  </>
                ) : (
                  prefs.desktopSidebarOpen && (
                    <div className="nara-desktop-sidebar-shell" inert={routing.isOverlayOpen}>
                      {sidebarContent}
                      <div
                        className={`nara-sidebar-resizer ${prefs.resizingSidebar ? 'is-active' : ''}`}
                        role="separator"
                        tabIndex={0}
                        aria-orientation="vertical"
                        aria-valuenow={prefs.sidebarWidth}
                        aria-valuemin={SIDEBAR_MIN_WIDTH}
                        aria-valuemax={SIDEBAR_MAX_WIDTH}
                        aria-label={t('sidebar.resize')}
                        title={t('sidebar.resize')}
                        onPointerDown={prefs.startSidebarResize}
                        onDoubleClick={prefs.resetSidebarWidth}
                        onKeyDown={prefs.handleSidebarResizerKeyDown}
                      />
                    </div>
                  )
                )}

                <div
                  className="nara-main-wrap"
                  inert={(prefs.isMobile && prefs.mobileDrawerOpen) || routing.isOverlayOpen}
                >
                  <main className="nara-main-surface">
                    {controller?.issue?.kind === 'device-removed' && (
                      <div className="nara-device-removed-banner is-global" role="alert">
                        <div className="nara-device-removed-body">
                          <AlertTriangle size={14} aria-hidden="true" />
                          <span>
                            {controller.issue.detail === 'agent-net-rejoin-unavailable'
                              ? t('status.deviceRemoved.partialNotice')
                              : t('status.deviceRemoved.notice')}
                          </span>
                        </div>
                        <button
                          type="button"
                          className="nara-device-removed-btn"
                          disabled={rejoiningDevice}
                          onClick={() => void handleRejoinDevice()}
                        >
                          {rejoiningDevice && (
                            <Loader2 size={12} className="nara-spin" aria-hidden="true" />
                          )}
                          <span>
                            {rejoiningDevice
                              ? t('status.deviceRemoved.rejoining')
                              : t('status.deviceRemoved.rejoin')}
                          </span>
                        </button>
                        {rejoinDeviceError && (
                          <div className="nara-device-removed-error">{rejoinDeviceError}</div>
                        )}
                      </div>
                    )}
                    {workspaceNavSection === 'projects' ? (
                      <ProjectsView
                        projects={projectsPage.projects}
                        selectedProjectId={selectedProjectId}
                        selectedDevice={projectsPage.deviceState(
                          projectDeviceId(selectedProjectId ?? '') ?? '',
                        )}
                        loading={projectsPage.loading}
                        canCreate={projectsPage.canCreate}
                        isMobile={prefs.isMobile}
                        leadingControl={sidebarToggleControl}
                        onShowOverview={() => routing.navigate({ kind: 'projects' })}
                        onSelectProject={(project) =>
                          routing.navigate({ kind: 'projects', projectId: project.id })
                        }
                        onNewProject={() => setNewProjectOpen(true)}
                        onOpenThread={(threadId) =>
                          routing.navigate({ kind: 'threads', statusMode: 'active', threadId })
                        }
                        onNewThread={(project) => {
                          if (!onlineRunnerIds.has(project.deviceId)) return;
                          openNewThread(project.deviceId, project.dir);
                        }}
                        onChanged={projectsPage.reload}
                      />
                    ) : workspaceNavSection === 'automations' ? (
                      <AutomationDetailView
                        schedule={selectedAutomation}
                        scheduleNotFound={selectedAutomationNotFound}
                        loading={schedulesLoading && !schedulesSyncedOnce}
                        allowMarkRead={Boolean(requestedScheduleId) && !routing.isOverlayOpen}
                        isMobile={prefs.isMobile}
                        leadingControl={sidebarToggleControl}
                        onTogglePause={actions.handleToggleSchedulePause}
                        onRunNow={actions.handleRunScheduleNow}
                        onDelete={actions.handleDeleteSchedule}
                        onMarkRead={actions.handleMarkScheduleRunsRead}
                        onScheduleHydrated={actions.handleScheduleHydrated}
                        onLatestRunLoaded={actions.handleLatestRunLoaded}
                        onOpenThread={actions.handleOpenThreadById}
                        onBackToList={() => routing.navigate({ kind: 'automations' })}
                      />
                    ) : isResolvingDeepLink ? (
                      <div className="nara-home-shell">
                        {sidebarToggleControl && (
                          <div className="nara-home-topbar">{sidebarToggleControl}</div>
                        )}
                        <div className="nara-home">
                          <div className="nara-empty-muted">{t('route.loadingTarget')}</div>
                        </div>
                      </div>
                    ) : deepLinkUnavailableId &&
                      deepLinkUnavailableId === routeTargetThreadId &&
                      !activeThread ? (
                      <div className="nara-home-shell">
                        {sidebarToggleControl && (
                          <div className="nara-home-topbar">{sidebarToggleControl}</div>
                        )}
                        <div className="nara-home">
                          <div className="nara-route-fallback">
                            <AlertCircle size={18} style={{ color: 'var(--nara-amber)' }} />
                            <div className="nara-route-fallback-title">
                              {t('route.threadUnavailableTitle')}
                            </div>
                            <div className="nara-route-fallback-desc">
                              {t('route.threadUnavailableDesc')}
                            </div>
                            <button
                              type="button"
                              className="nara-btn-secondary"
                              style={{ height: 32, padding: '0 12px', fontSize: 12.5, marginTop: 4 }}
                              onClick={() => {
                                setDeepLinkUnavailableId(null);
                                routing.navigate({ kind: 'threads', statusMode: 'active' });
                              }}
                            >
                              {t('route.backToThreads')}
                            </button>
                          </div>
                        </div>
                      </div>
                    ) : activeThread ? (
                      <div className="nara-thread-split">
                        <div
                          className="nara-thread-primary-pane"
                          style={orca.orcaWorkerViewOpen ? { display: 'none' } : undefined}
                        >
                          <SubscribedThreadView
                            sessionStore={sessionStore}
                            accountScope={threadDraftScope}
                            urlAnchorContext={primaryThreadUrlAnchorContext}
                            featureTabs={activeThreadTabsState.tabs}
                            activeTabId={activeThreadTabId}
                            activeThread={activeThread}
                            messages={visibleHistory.messages}
                            pendingInteractions={snap.pendingInteractions}
                            pendingInteractionsKnown={snap.pendingInteractionsKnown}
                            inputProjection={snap.inputProjection}
                            modelSwitchIntent={snap.modelSwitchIntent}
                            pendingCreation={pendingState.pendingCreationsById[activeThread.id] ?? null}
                            inTurn={snap.inTurn}
                            modelRetry={
                              snap.modelRetry?.threadId === activeThread.id
                                ? snap.modelRetry.progress
                                : null
                            }
                            awaitingTurnStart={snap.awaitingTurnStart}
                            loadingMessages={snap.loadingMessages}
                            hasMoreOlder={snap.hasMoreOlder && !visibleHistory.reachedBoundary}
                            loadingOlder={snap.loadingOlder}
                            canLoadOlderRemote={
                              controller?.status === 'online' && activeThread.executorOnline
                            }
                            onLoadOlder={session.handleLoadOlderMessages}
                            onLoadWorkDetails={session.handleLoadWorkDetails}
                            workDetailsInvalidationRev={snap.workDetailsInvalidationRev}
                            onTrimToRecentWindow={session.handleTrimToRecentWindow}
                            onRegisterScrollAnchorCapture={session.registerScrollAnchorCapture}
                            isMobile={prefs.isMobile}
                            covered={routing.isOverlayOpen || orca.orcaWorkerViewOpen}
                            panelCovered={
                              routing.isOverlayOpen ||
                              orca.orcaWorkerViewOpen ||
                              (prefs.isMobile && prefs.mobileDrawerOpen) ||
                              pendingState.newThreadOpen ||
                              newProjectOpen ||
                              accountOpen ||
                              lifecycle.activeAnnouncement !== null ||
                              (actions.threadModal !== null &&
                                actions.findThreadById(actions.threadModal.threadId) !== null) ||
                              actions.runningMovePrompt !== null ||
                              orca.orcaModalMode !== null ||
                              orca.orcaEndCollabLeadId !== null
                            }
                            chatHidden={
                              chatCovered ||
                              orca.orcaWorkerViewOpen ||
                              actions.threadModal !== null ||
                              actions.runningMovePrompt !== null ||
                              orca.orcaModalMode !== null ||
                              orca.orcaEndCollabLeadId !== null
                            }
                            leadingControl={sidebarToggleControl}
                            headerExtraAction={activeThreadCollabHeaderAction}
                            executorDevice={
                              runners.find((r) => r.deviceId === activeThread.executorId) ?? null
                            }
                            knownDevices={runners}
                            executorHasSyncError={syncDiag.lastRunnerErrors.some(
                              (e) => e.executorId === activeThread.executorId,
                            )}
                            legacyTransportConfirmed={legacyTransportConfirmed}
                            agentNetPromptDismissed={prefs.dismissedAgentNetDevices.has(
                              activeThread.executorId,
                            )}
                            onDismissAgentNetPrompt={prefs.handleDismissAgentNetPrompt}
                            onOpenDeviceStatus={(tab) => routing.navigate({ kind: 'status', tab })}
                            shortcuts={{
                              newThread: prefs.displayShortcuts.newThread,
                              sendMessage: prefs.displayShortcuts.sendMessage,
                              closeTab: prefs.displayShortcuts.closeTab,
                            }}
                            shortcutBindings={prefs.shortcutBindings}
                            sendMode={prefs.sendMode}
                            defaultPermissionMode={prefs.defaultPermissionMode}
                            onSetPermissionMode={commands.handleSetPermissionMode}
                            onSelectTab={routeActions.handleSelectThreadTab}
                            onCloseTab={routeActions.handleCloseFeatureTab}
                            onOpenFeatureTab={routeActions.handleOpenFeatureTab}
                            onEditPendingCreation={
                              pendingState.pendingCreationsById[activeThread.id]
                                ? () => pendingActions.handleEditPendingCreation(activeThread.id)
                                : undefined
                            }
                            onRetryPendingCreation={
                              pendingState.pendingCreationsById[activeThread.id]
                                ? () => void pendingActions.runPendingThreadCreation(activeThread.id)
                                : undefined
                            }
                            onDismissPendingCreation={
                              pendingState.pendingCreationsById[activeThread.id]
                                ? () => pendingActions.handleDismissPendingCreation(activeThread.id)
                                : undefined
                            }
                            onNewThread={
                              onlineRunnerCount > 0 ? () => openNewThread(null, null) : undefined
                            }
                            onSwitchModel={commands.handleSwitchModel}
                            onSend={commands.handleSend}
                            onAbort={commands.handleAbort}
                            onResumeQueue={commands.handleResumeQueue}
                            onRetryInputError={commands.handleRetryInputError}
                            onClearInputError={commands.handleClearInputError}
                            onCancelAutoContinue={commands.handleCancelAutoContinue}
                            onRemoveQueuedInput={commands.handleRemoveQueuedInput}
                            onMoveQueuedInput={commands.handleMoveQueuedInput}
                            onMutateUnsentInput={commands.handleMutateUnsentInput}
                            onWithdrawQueuedInput={commands.handleWithdrawQueuedInput}
                            onGetQueuedInputReceipt={commands.handleGetQueuedInputReceipt}
                            onSetQueuedInputEditLock={commands.handleSetQueuedInputEditLock}
                            onSteerQueuedInput={commands.handleSteerQueuedInput}
                            onArchiveToggle={async () => {
                              await actions.handleRequestArchiveToggle(activeThread);
                            }}
                            onResolveInteraction={commands.handleResolveInteraction}
                            threadSchedules={activeThreadSchedules}
                            onToggleSchedulePause={actions.handleToggleSchedulePause}
                            onRunScheduleNow={actions.handleRunScheduleNow}
                            onDeleteSchedule={actions.handleDeleteSchedule}
                            onOpenAutomation={actions.handleOpenAutomation}
                            onOpenAutomationById={actions.handleOpenAutomationById}
                            onOpenMessageSender={actions.handleOpenMessageSender}
                            resolveMessageSenderHome={actions.resolveSenderHome}
                            onScheduleHydrated={actions.handleScheduleHydrated}
                            buddyId={workspaceNavSection === 'buddy' ? (activeBuddy?.id ?? null) : null}
                            forkingMessageClientId={actions.forkingMessageClientId}
                            onForkMessage={actions.handleOpenForkMessageModal}
                            onDeleteMessage={actions.handleOpenDeleteMessageModal}
                            onLoadMessageAroundClientId={actions.handleLoadMessageAroundClientId}
                            onToast={actions.showToast}
                          />
                        </div>
                        {orca.orcaWorkerViewOpen && (
                          <OrcaWorkerPane
                            accountScope={threadDraftScope}
                            leadThread={activeThread}
                            worker={orca.orcaTeam.selectedWorker}
                            workerThread={orca.orcaWorkerViewThread}
                            pending={orca.orcaWorkerPending}
                            threadById={threadById}
                            runners={runners}
                            controllerOnline={controller?.status === 'online'}
                            legacyTransportConfirmed={legacyTransportConfirmed}
                            dismissedAgentNetDevices={prefs.dismissedAgentNetDevices}
                            onDismissAgentNetPrompt={prefs.handleDismissAgentNetPrompt}
                            isMobile={prefs.isMobile}
                            covered={
                              chatCovered ||
                              orca.orcaModalMode !== null ||
                              orca.orcaEndCollabLeadId !== null
                            }
                            sendMode={prefs.sendMode}
                            shortcuts={{
                              sendMessage: prefs.displayShortcuts.sendMessage,
                              closeTab: prefs.displayShortcuts.closeTab,
                            }}
                            shortcutBindings={prefs.shortcutBindings}
                            leadingControl={sidebarToggleControl}
                            onBackToLead={(hash) =>
                              void session.openThread(
                                activeThread,
                                'threads',
                                hash ? { hash } : undefined,
                              )
                            }
                            onOpenMessageSender={actions.handleOpenMessageSender}
                            onOpenEditWorker={(worker) =>
                              orca.setOrcaModalMode({
                                kind: 'edit',
                                leadThreadId: activeThread.id,
                                worker,
                              })
                            }
                            onArchiveWorker={(targetLeadId, worker) =>
                              orca.orcaTeam.archiveWorker(targetLeadId, worker.workerId)
                            }
                            onOpenDeviceStatus={(tab) => routing.navigate({ kind: 'status', tab })}
                            onToast={actions.showToast}
                          />
                        )}
                      </div>
                    ) : (
                      <HomeView
                        onlineRunnerCount={onlineRunnerCount}
                        newThreadShortcut={prefs.displayShortcuts.newThread}
                        leadingControl={sidebarToggleControl}
                        onNewThread={() => openNewThread(null, null)}
                        onOpenRunners={() => routing.navigate({ kind: 'status', tab: 'devices' })}
                      />
                    )}
                  </main>
                </div>

                <AppModals
                  auth={auth}
                  authScopeKey={authScopeKey}
                  authScopeKeyRef={authScopeKeyRef}
                  authSessionGenRef={authSessionGenRef}
                  route={routing.route}
                  statusTab={routing.statusTab}
                  settingsSection={routing.settingsSection}
                  activeThread={activeThread}
                  runners={runners}
                  threads={threads}
                  controller={controller}
                  credentialStorageMode={credentialStorageMode}
                  logs={logs}
                  syncDiag={syncDiag}
                  diagnosticsStatus={diagnosticsStatus}
                  legacyTransportConfirmed={legacyTransportConfirmed}
                  rejoiningDevice={rejoiningDevice}
                  rejoinDeviceError={rejoinDeviceError}
                  onRejoinDevice={handleRejoinDevice}
                  onOpenAgentNetSettings={actions.handleOpenAgentNetSettingsFromStatus}
                  onRenameRunner={handleRenameRunner}
                  onRefreshRunners={sync.handleRefreshRunners}
                  onForceSync={() => {
                    const work = () =>
                      sync.runThreadsSyncNow('debug:manual', undefined, undefined, true);
                    void (sync.syncSchedulerRef.current
                      ? sync.syncSchedulerRef.current.trackExternal(work)
                      : work());
                  }}
                  onSetSyncDiag={setSyncDiag}
                  orcaModalMode={orca.orcaModalMode}
                  setOrcaModalMode={orca.setOrcaModalMode}
                  orcaEndCollabLeadId={orca.orcaEndCollabLeadId}
                  setOrcaEndCollabLeadId={orca.setOrcaEndCollabLeadId}
                  orcaTeam={orca.orcaTeam}
                  theme={prefs.theme}
                  palette={prefs.palette}
                  textSize={prefs.textSize}
                  colorBlind={prefs.colorBlind}
                  shortcutBindings={prefs.shortcutBindings}
                  shortcutOverrides={prefs.shortcutOverrides}
                  displayShortcuts={prefs.displayShortcuts}
                  allowPwaShortcutAliases={lifecycle.allowPwaShortcutAliases}
                  sendMode={prefs.sendMode}
                  defaultPermissionMode={prefs.defaultPermissionMode}
                  notificationsEnabled={notifications.notificationsEnabled}
                  notificationCapability={notifications.notificationCapability}
                  versionUpdate={lifecycle.versionUpdate}
                  installHintKind={installHintKind}
                  onChangeSendMode={prefs.handleChangeSendMode}
                  onChangeDefaultPermissionMode={prefs.handleChangeDefaultPermissionMode}
                  onThemeChange={prefs.handleThemeChange}
                  onPaletteChange={prefs.handlePaletteChange}
                  onTextSizeChange={prefs.handleTextSizeChange}
                  onColorBlindChange={prefs.handleColorBlindChange}
                  onToggleNotifications={notifications.handleToggleNotifications}
                  onTestNotification={notifications.handleTestNotification}
                  onToggleAutoReload={lifecycle.handleToggleAutoReload}
                  onInstallApp={notifications.handleInstallApp}
                  onUpdateShortcut={prefs.handleUpdateShortcut}
                  onResetShortcut={prefs.handleResetShortcut}
                  onResetAllShortcuts={prefs.handleResetAllShortcuts}
                  onRecordingChange={prefs.handleRecordingChange}
                  newProjectOpen={newProjectOpen}
                  setNewProjectOpen={setNewProjectOpen}
                  projectsPage={projectsPage}
                  selectedProjectId={selectedProjectId}
                  newThreadModalMounted={pendingState.newThreadModalMounted}
                  newThreadOpen={pendingState.newThreadOpen}
                  newThreadExecutorId={pendingState.newThreadExecutorId}
                  newThreadWorkingDir={pendingState.newThreadWorkingDir}
                  newThreadRestoreDraft={pendingState.newThreadRestoreDraft}
                  onDraftBusyChange={lifecycle.handleNewThreadDraftBusyChange}
                  onConsumeRestoreDraft={() => pendingState.setNewThreadRestoreDraft(null)}
                  onCloseNewThread={closeNewThread}
                  onThreadCreated={pendingActions.handleThreadCreated}
                  onSubmitNewThreadDraft={pendingActions.handleSubmitNewThreadDraft}
                  activeAnnouncement={lifecycle.activeAnnouncement}
                  onCloseAnnouncement={lifecycle.handleCloseAnnouncement}
                  threadContextMenu={actions.threadContextMenu}
                  setThreadContextMenu={actions.setThreadContextMenu}
                  threadModal={actions.threadModal}
                  setThreadModal={actions.setThreadModal}
                  setRenamingThreadId={actions.setRenamingThreadId}
                  findThreadById={actions.findThreadById}
                  markReadUnsupportedKeys={actions.markReadUnsupportedKeys}
                  onMarkThreadRead={actions.handleMarkThreadRead}
                  onTogglePinThread={actions.handleTogglePinThread}
                  onSnoozeThread={actions.handleSnoozeThread}
                  onThreadTagsChanged={actions.handleThreadTagsChanged}
                  onCopyThreadLink={actions.handleCopyThreadLink}
                  onOpenThreadInNewTab={actions.handleOpenThreadInNewTab}
                  onCopyShareInvite={actions.handleCopyShareInvite}
                  onMoveThreadToProject={actions.handleMoveThreadToProject}
                  onRequestArchiveToggle={actions.handleRequestArchiveToggle}
                  onRequestDeleteThread={actions.handleRequestDeleteThread}
                  onExecuteDeleteThread={actions.executeDeleteThread}
                  onExecuteArchiveThread={actions.executeArchiveThread}
                  describeArchiveFailure={actions.describeArchiveFailure}
                  deleteSchedulesAfterArchive={actions.deleteSchedulesAfterArchive}
                  onExecuteForkThread={actions.executeForkThread}
                  onExecuteDeleteMessage={actions.executeDeleteMessage}
                  runningMovePrompt={actions.runningMovePrompt}
                  onRunningMoveChoice={actions.handleRunningMoveChoice}
                  taskMoveNotices={actions.taskMoveNotices}
                  toastNotice={actions.toastNotice}
                  onScheduleThreadsSync={sync.scheduleThreadsSync}
                  onShowToast={actions.showToast}
                  onNavigate={routing.navigate}
                  onCloseOverlayPanel={routing.closeOverlayPanel}
                />
              </div>
            </ProviderUsageScopeContext.Provider>
          </ExecutorPresenceContext.Provider>
        </KnownThreadLookupContext.Provider>
      </ArchivedThreadLookupContext.Provider>
    </NaraLinkNavigationProvider>
  );
}
