import { BuddyCreation } from './components/BuddyCreation';
import { useBuddyCreation } from './useBuddyCreation';
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type CSSProperties,
} from 'react';
import { AlertCircle, AlertTriangle, Loader2, Settings2, Users } from 'lucide-react';
import { canConfirmLegacyDeviceLink } from './agentNetPrompt';
import { api } from './api';
import {
  resolveServerConnectionState,
  type RecentPresenceSnapshot,
} from './components/AccountAvatarButton';
import { HomeView } from './components/HomeView';
import {
  InternalLinkCatalogProvider,
  createInternalLinkCatalog,
} from './components/InternalLinkChip';
import type { DesktopSidebarChromeProps } from './components/DesktopSidebarChrome';
import { SidebarToggleButton } from './components/MobileDrawerChrome';
import { NaraLinkNavigationProvider } from './components/NaraLink';
import { NewsButton } from './components/NewsButton';
import { OrcaLeadMenu } from './components/OrcaLeadMenu';
import { syncTagCatalogAuthScope } from './components/ThreadContextMenu';
import { disposeMcpAppRuntime, syncMcpAppAuthState } from './mcpApps/mcpAppRuntime';
import { OutboxCountsContext, sumUnsent } from './components/OutboxMark';
import type { ThreadRightSidebarController } from './components/ThreadRightSidebar';
import type { SidebarFilter } from './components/ThreadSidebar';
import { ThreadView } from './components/ThreadView';
import { BotGroupChatView } from './components/botGroups/BotGroupChatView';
import {
  resolveBotGroupRunningState,
  resolveBotGroupUnreadInfo,
  type UnifiedBotGroup,
} from './net/botGroups';
import { useBotGroups } from './useBotGroups';
import type { ThreadViewProps } from './components/thread/types';
import type { WebPluginAuthIdentity } from './net/pluginOauthClient';
import { useDismissableLayer } from './components/useDismissableLayer';
import { deviceRemovedNoticeKey, isAgentNetDegradedIssue } from './controllerIssueDiagnostic';
import { diagnosticsReporter, type DiagnosticsReporterStatus } from './diagnosticsReporter';
import {
  ExecutorPresenceContext,
  INITIAL_PRESENCE_CHECK,
  PRESENCE_CHECK_GRACE_MS,
  expirePresenceCheck,
  resolveExecutorPresence,
} from './executorPresence';
import { formatUserCacheScope, syncAccountCacheScope } from './accountCacheReset';
import { resolveAutomationsNavSignal, resolveThreadsNavSignal } from './navSignals';
import { useI18n, type MessageKey } from './i18n';
import { isImeComposing } from './ime';
import { clearAllInteractionDrafts } from './interactionQuestionModel';
import { withdrawnQuestionStore } from './withdrawnQuestionStore';
import { preloadLazyViews } from './lazyView';
import {
  ArchivedThreadLookupContext,
  BuddyLookupContext,
  KnownThreadLookupContext,
} from './messageLinks';
import {
  BUILTIN_CINDY_BUDDY_ID,
  LAST_BUDDY_STORAGE_KEY,
  isBuddyMainThread,
  listThreadsForBuddy,
  pickDefaultBuddy,
  removeBuddyMemberFromList,
} from './net/buddies';
import { isBuddyPersonalThread } from './net/buddyTasks';
import { projectSidebarThreadsWithOrca } from './orca';
import { groupConversationId, useOutboxCounts } from './outbox';
import { isCreationRunning, mergeThreadsWithPendingCreations } from './pendingThreadCreation';
import { projectDeviceId } from './projects';
import { ViewerAccountContext } from './viewerAccount';
import { ProviderUsageScopeContext, useProviderUsageWarm } from './providerUsageScope';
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
import type { ListReadState } from './listReadState';
import { selectableRunners } from './runnerSelection';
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
import { projectPluginPageThread, projectPluginPageThreads } from './pluginPageActivity';
import { formatPluginAuthScopeKey, syncPluginCleanupContext } from './plugins/pluginCleanupScope';
import { createUnsentRetryTracker } from './unsentRetryTracker';
import { useProjectOrders } from './useProjectOrders';
import { useProjects } from './useProjects';
import { connectProviderUsage, usageAccountScope, usageRunnersOf } from './useProviderUsage';
import { AccountMenu } from './app/AccountMenu';
import { AppModals } from './app/AppModals';
import { AppIconRail, AppSidebarSwitch } from './app/AppSidebarSwitch';
import {
  AppLoadingShell,
  AutomationDetailView,
  AutomationEditor,
  LAZY_VIEWS,
  LoginView,
  MAX_THREADS_PER_RUNNER,
  OrcaWorkerPane,
  PluginPageView,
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
import { useBuddyReadReports } from './app/useBuddyReadReports';
import { useAppPreferences } from './app/useAppPreferences';
import { useAppRouting, useRouteThreadReconciliation } from './app/useAppRouting';
import { useBackLayer } from './app/useBackLayer';
import { useOrcaCollab } from './app/useOrcaCollab';
import {
  usePendingCreationsState,
  usePendingThreadCreations,
} from './app/usePendingThreadCreations';
import { useOutboxDelivery } from './app/useOutboxDelivery';
import { useRuntimeEvents } from './app/useRuntimeEvents';
import { useBulkTaskActions } from './app/useBulkTaskActions';
import { useThreadActions } from './app/useThreadActions';
import { useThreadsAndSchedulesSync } from './app/useThreadsAndSchedulesSync';

const NO_ONLINE_RUNNERS: ReadonlySet<string> = new Set();

function SubscribedThreadView({
  sessionStore,
  ...props
}: Omit<ThreadViewProps, 'streaming' | 'liveGeneration' | 'telemetrySource' | 'sessionUsage'> & {
  sessionStore: ThreadSessionStore;
}) {
  const live = useSyncExternalStore(sessionStore.subscribe, sessionStore.getSnapshot);
  const sessionUsage =
    live.sessionUsage?.threadId === props.activeThread.id ? live.sessionUsage.usage : null;
  return (
    <ThreadView
      {...props}
      streaming={live.streaming}
      telemetrySource={sessionStore.telemetrySource}
      sessionUsage={sessionUsage}
    />
  );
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
  const [readyPluginPageThreadId, setReadyPluginPageThreadId] = useState<string | null>(null);
  const readyPluginPageThreadIdRef = useRef<string | null>(null);
  readyPluginPageThreadIdRef.current = readyPluginPageThreadId;
  const handlePluginPageReady = useCallback((threadId: string, ready: boolean) => {
    setReadyPluginPageThreadId((prev) => (ready ? threadId : prev === threadId ? null : prev));
  }, []);
  useLayoutEffect(() => {
    if (auth) syncMcpAppAuthState(auth);
  }, [auth]);
  useEffect(() => () => disposeMcpAppRuntime(), []);
  const authScopeKey = auth?.authenticated
    ? `${auth.region}:${auth.user?.id ?? ''}:${auth.user?.orgId ?? ''}`
    : '';
  const threadDraftScope =
    auth?.authenticated && auth.user?.id ? `${auth.region}:${auth.user.id}` : '';
  const pluginAuthIdentity = useMemo<WebPluginAuthIdentity | null>(
    () =>
      auth?.authenticated && auth.user?.id && auth.deviceId
        ? { deviceId: auth.deviceId, region: auth.region, userId: auth.user.id }
        : null,
    [auth?.authenticated, auth?.deviceId, auth?.region, auth?.user?.id],
  );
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
  const [commandPaletteOpen, setCommandPaletteOpen] = useState(false);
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

  const [baseThreads, setThreads] = useState<UnifiedThread[]>([]);
  const threads = useMemo(() => projectPluginPageThreads(baseThreads), [baseThreads]);
  const threadsRef = useRef<UnifiedThread[]>(baseThreads);
  threadsRef.current = baseThreads;
  const [schedules, setSchedules] = useState<UnifiedSchedule[]>([]);
  const [schedulesLoading, setSchedulesLoading] = useState(false);
  const [schedulesSyncedOnce, setSchedulesSyncedOnce] = useState(false);
  const [scheduleListState, setScheduleListState] = useState<ListReadState>('loading');
  const [deviceListState, setDeviceListState] = useState<ListReadState>('loading');
  const [failedScheduleRunnerIds, setFailedScheduleRunnerIds] = useState<Set<string>>(
    () => new Set(),
  );
  const [buddies, setBuddies] = useState<BuddyProfile[]>([]);
  const buddiesRef = useRef<BuddyProfile[]>(buddies);
  buddiesRef.current = buddies;
  const [activeBuddyId, setActiveBuddyId] = useState<string | null>(() => {
    const initial = readCurrentRoute();
    if (initial.kind === 'buddy' || initial.kind === 'buddy-settings') return initial.buddyId;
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
  const [baseDeepLinkThread, setDeepLinkThread] = useState<UnifiedThread | null>(null);
  const deepLinkThreadRef = useRef<UnifiedThread | null>(baseDeepLinkThread);
  deepLinkThreadRef.current = baseDeepLinkThread;
  const deepLinkThread = useMemo(
    () => (baseDeepLinkThread ? projectPluginPageThread(baseDeepLinkThread) : null),
    [baseDeepLinkThread],
  );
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
  const mainSurfaceRef = useRef<HTMLElement | null>(null);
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
      setScheduleListState,
      setDeviceListState,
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
      setCommandPaletteOpen,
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
    orcaRosterWorkerThreadIdsRef,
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
    setThreadActiveAttention: notifications.setThreadActiveAttention,
    setPluginPageAttentionPhase: notifications.setPluginPageAttentionPhase,
    tRef,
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
    setCommandPaletteOpen(false);
    setSearchOpen(false);
    setSearchQuery('');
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
      connect: connectProviderUsage,
    }),
    [runners, accountUsageScope],
  );
  useProviderUsageWarm(
    auth?.authenticated && tabLeadership === 'leader' ? connectProviderUsage : null,
    providerUsageScope.runners,
    accountUsageScope,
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

  const userCacheScope = formatUserCacheScope(auth);
  const prevAuthScopeKeyRef = useRef<string>(authScopeKey);
  useEffect(() => {
    const prevScope = prevAuthScopeKeyRef.current;
    prevAuthScopeKeyRef.current = authScopeKey;
    syncAccountCacheScope(authScopeKey, userCacheScope);
    syncTagCatalogAuthScope(authScopeKey);
    pendingState.restoreCreations(authScopeKey);
    notifications.notificationTrackerRef.current.clear();
    notifications.clearActiveAttention();
    if (prevScope !== authScopeKey) {
      clearAllInteractionDrafts();
      withdrawnQuestionStore.clear();
      deepLinkThreadRef.current = null;
      setDeepLinkThread(null);
      setDeepLinkUnavailableId(null);
      deepLinkInFlightRef.current.clear();
      deepLinkFailedKeyRef.current.clear();
      deepLinkCacheCheckedRef.current.clear();
      session.clearThreadSessionState(authScopeKey ? `${authScopeKey}\0${userCacheScope}` : '');
    }
    if (prevScope && prevScope !== authScopeKey) {
      void closeAllNotifications();
      updateAppBadge(0);
    }
  }, [
    authScopeKey,
    userCacheScope,
    notifications.clearActiveAttention,
    notifications.notificationTrackerRef,
    pendingState.restoreCreations,
    session.clearThreadSessionState,
  ]);

  const bootstrap = useCallback(async () => {
    try {
      const state = await api.getState();
      authRef.current = state.auth;
      const nextScope = state.auth.authenticated
        ? `${state.auth.region}:${state.auth.user?.id ?? ''}:${state.auth.user?.orgId ?? ''}`
        : '';
      authScopeKeyRef.current = nextScope;
      syncAccountCacheScope(nextScope, formatUserCacheScope(state.auth));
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

  const leaveDeletedThreadRef = useRef<
    (targetThreadId: string, buddyFallback?: UnifiedThread | null) => void
  >(() => undefined);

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
    leaveDeletedThreadRef,
  });

  const threadById = useMemo(() => {
    const map = new Map<string, UnifiedThread>(threads.map((item) => [item.id, item]));
    for (const entry of Object.values(pendingState.pendingCreationsById)) {
      if (!map.has(entry.threadId)) {
        map.set(entry.threadId, {
          ...entry.optimisticThread,
          running: isCreationRunning(entry),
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
  const includeArchivedOrcaWorkers =
    statusMode === 'archived' && searchOpen && searchQuery.trim().length > 0;
  const nonBuddyThreads = useMemo(
    () =>
      projectSidebarThreadsWithOrca(
        applyScheduleBindingsToThreads(
          mergeThreadsWithPendingCreations(
            threads.filter((item) =>
              statusMode === 'archived'
                ? item.status === 'archived' && !isBuddyPersonalThread(item)
                : !item.isBuddyThread,
            ),
            pendingState.pendingCreationsById,
            statusMode,
          ),
          scheduleIndex,
        ),
        statusMode,
        includeArchivedOrcaWorkers ? { includeArchivedWorkers: true } : undefined,
      ),
    [threads, pendingState.pendingCreationsById, statusMode, scheduleIndex, includeArchivedOrcaWorkers],
  );
  const buddySidebarThreads = useMemo(() => {
    if (!deepLinkThread || threads.some((item) => item.id === deepLinkThread.id)) return threads;
    const runner = runners.find((r) => r.deviceId === deepLinkThread.executorId);
    const enriched = runner
      ? {
          ...deepLinkThread,
          executorName: runner.name || deepLinkThread.executorName,
          executorOnline: Boolean(runner.online && runner.remoteControlEnabled),
        }
      : deepLinkThread;
    return [...threads, enriched];
  }, [threads, deepLinkThread, runners]);
  const effectiveBackgroundRoute = resolveBackgroundWorkspaceRoute(
    routing.route,
    routing.backgroundRoute,
    statusMode,
  );
  const workspaceNavSection: 'buddy' | 'threads' | 'automations' | 'projects' =
    effectiveBackgroundRoute.kind === 'buddy' || effectiveBackgroundRoute.kind === 'bot-group'
      ? 'buddy'
      : effectiveBackgroundRoute.kind === 'automations'
        ? 'automations'
        : effectiveBackgroundRoute.kind === 'projects'
          ? 'projects'
          : 'threads';
  const activeBotGroupId =
    effectiveBackgroundRoute.kind === 'bot-group' ? effectiveBackgroundRoute.groupId : null;
  const activeBotGroupPreferredDeviceId =
    effectiveBackgroundRoute.kind === 'bot-group'
      ? (effectiveBackgroundRoute.deviceId ?? null)
      : null;
  const botGroupsState = useBotGroups({
    authenticated: Boolean(auth?.authenticated),
    accountScope: authScopeKey || null,
    runners,
  });
  const activeBotGroup = useMemo(
    () =>
      activeBotGroupId
        ? (botGroupsState.groups.find((g) => g.id === activeBotGroupId) ?? null)
        : null,
    [activeBotGroupId, botGroupsState.groups],
  );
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
  const creation = useBuddyCreation(
    authScopeKey,
    locale,
    runners,
    buddies,
    effectiveBackgroundRoute.kind === 'buddy' ? activeThreadId : null,
    () => {
      void sync.runThreadsSyncNow('buddy-created', undefined, undefined, true);
    },
  );
  const [retryBusy, setRetryBusy] = useState(false);
  const [newProjectOpen, setNewProjectOpen] = useState(false);

  useEffect(() => {
    if (workspaceNavSection === 'buddy') {
      if (statusMode !== 'active') {
        setStatusMode('active');
        return;
      }
      if (limitPerRunnerRef.current < MAX_THREADS_PER_RUNNER) sync.showOlderThreads('buddy');
      return;
    }
    if (workspaceNavSection !== 'projects') return;
    if (statusMode !== 'active') {
      setStatusMode('active');
      return;
    }
    if (limitPerRunnerRef.current < MAX_THREADS_PER_RUNNER) sync.showOlderThreads('projects');
  }, [workspaceNavSection, statusMode, sync.showOlderThreads]);

  const activeBuddy = useMemo(() => {
    if (effectiveBackgroundRoute.kind === 'buddy') {
      const fromRoute = resolveBuddyFromRoute(effectiveBackgroundRoute.buddyId, creation.roster);
      if (fromRoute) return fromRoute;
    }
    return activeBuddyId
      ? (buddies.find((b) => b.id === activeBuddyId) ?? null)
      : (buddies[0] ?? null);
  }, [effectiveBackgroundRoute, activeBuddyId, buddies, creation.roster]);
  const preparingBuddy =
    effectiveBackgroundRoute.kind === 'buddy' &&
    activeBuddy &&
    (!effectiveBackgroundRoute.threadId ||
      isBuddyMainThread(activeBuddy, effectiveBackgroundRoute.threadId))
      ? creation.stages[activeBuddy.id]
      : undefined;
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
    for (const member of activeBuddy.migratedMemberKeys ?? []) {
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

  const activeThreadIdForOrca = activeThread?.id ?? null;
  const setOrcaModalMode = orca.setOrcaModalMode;
  const handleEnableOrcaTeam = useCallback(() => {
    if (!activeThreadIdForOrca) return;
    setOrcaModalMode({ kind: 'start', leadThreadId: activeThreadIdForOrca });
  }, [activeThreadIdForOrca, setOrcaModalMode]);

  const onlineRunnerIds = useMemo(
    () => new Set(runners.filter((r) => r.online && r.remoteControlEnabled).map((r) => r.deviceId)),
    [runners],
  );
  const onlineRunnerCount = onlineRunnerIds.size;
  useBuddyReadReports(
    authScopeKey ? `${authScopeKey}\0${userCacheScope}` : '',
    buddies,
    controller?.status === 'online' ? onlineRunnerIds : NO_ONLINE_RUNNERS,
  );
  const canCreateThread = selectableRunners(runners).length > 0;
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
    shared,
    routing,
    prefs,
    session,
    authenticated: Boolean(auth?.authenticated),
    effectiveBackgroundRoute,
    buddies,
    threads,
    runners,
    onlineRunnerSignature,
    threadById,
    activeBuddyId,
    statusMode,
    lastThreadsSyncAt: syncDiag.lastThreadsSyncAt,
    getActiveThreadId,
    setActiveThreadIdDirect,
    setLoadingMessages: setLoadingMessagesDirect,
  });
  leaveDeletedThreadRef.current = (targetThreadId, buddyFallback) => {
    routeActions.leaveActiveThread(targetThreadId, buddyFallback, { replace: true });
  };

  const [homeComposerHost, setHomeComposerHost] = useState<HTMLElement | null>(null);
  const [homeComposerMounted, setHomeComposerMounted] = useState(false);
  if (homeComposerHost && !homeComposerMounted) setHomeComposerMounted(true);
  const [homeComposerFocus, setHomeComposerFocus] = useState(0);
  const homeComposerHostRef = useRef(homeComposerHost);
  homeComposerHostRef.current = homeComposerHost;
  const { isMobile: isMobileLayout } = prefs;
  const focusHomeComposer = useCallback(() => {
    if (!homeComposerHostRef.current || isMobileLayout) return false;
    setHomeComposerFocus((request) => request + 1);
    return true;
  }, [isMobileLayout]);

  const lifecycle = useAppLifecycle({
    shared,
    store: sessionStore,
    prefs,
    routing,
    routeActions,
    session,
    pendingState,
    authenticated: Boolean(auth?.authenticated),
    locale,
    isMac,
    pwaEnv: notifications.pwaEnv,
    syncStatusKnownRef,
    activeBuddy,
    activeBuddyId,
    buddies,
    threadById,
    focusHomeComposer,
  });

  useEffect(() => {
    if (!bootstrapped || lifecycle.versionUpdate.updateAvailable) return;
    return preloadLazyViews(LAZY_VIEWS);
  }, [bootstrapped, lifecycle.versionUpdate.updateAvailable]);

  const surfaceCovered =
    (prefs.isMobile && prefs.mobileDrawerOpen) ||
    pendingState.newThreadOpen ||
    commandPaletteOpen ||
    accountOpen ||
    lifecycle.activeAnnouncement !== null ||
    routing.isOverlayOpen ||
    (prefs.isMobile ? prefs.mobileDrawerOpen && searchOpen : searchOpen);
  const orcaWorkerCovered =
    surfaceCovered || orca.orcaModalMode !== null || orca.orcaEndCollabLeadId !== null;
  const visibleRightSidebarThread = orca.orcaWorkerViewOpen
    ? orca.orcaWorkerViewThread
    : activeThread;
  const paletteActiveThread =
    !routing.isOverlayOpen &&
    effectiveBackgroundRoute.kind !== 'plugin-page' &&
    workspaceNavSection !== 'projects' &&
    workspaceNavSection !== 'automations'
      ? visibleRightSidebarThread
      : null;
  const canShowThreadRightSidebar = Boolean(
    effectiveBackgroundRoute.kind !== 'plugin-page' &&
      workspaceNavSection !== 'projects' &&
      workspaceNavSection !== 'automations' &&
      visibleRightSidebarThread &&
      visibleRightSidebarThread.source !== 'plugin-page',
  );
  const activeRightSidebarPaneCovered = orca.orcaWorkerViewOpen
    ? orcaWorkerCovered
    : routing.isOverlayOpen;
  const mobileRightDrawerActive =
    prefs.isMobile &&
    prefs.mobileRightDrawerOpen &&
    canShowThreadRightSidebar &&
    !activeRightSidebarPaneCovered;

  shellSwipeBlockedRef.current =
    pendingState.newThreadOpen ||
    commandPaletteOpen ||
    accountOpen ||
    lifecycle.activeAnnouncement !== null ||
    routing.isOverlayOpen ||
    mobileRightDrawerActive;

  const creationNoticeRef = useRef<(message: string) => void>(() => undefined);
  const pendingActions = usePendingThreadCreations({
    noticeRef: creationNoticeRef,
    shared,
    store: sessionStore,
    state: pendingState,
    session,
    sync,
    routing,
    routeActions,
    t,
    notificationTrackerRef: notifications.notificationTrackerRef,
  });

  const actions = useThreadActions({
    shared,
    store: sessionStore,
    prefs,
    routing,
    routeActions,
    session,
    sync,
    pendingState,
    pendingActions,
    orca,
    notifications,
    authScopeKey,
    threadDraftScope,
    threads,
    deepLinkThread,
    activeBuddy,
    activeThread,
    threadById,
    runners,
    scheduleIndex,
    setActiveAnnouncementSlug: lifecycle.setActiveAnnouncementSlug,
    t,
    tp,
  });

  creationNoticeRef.current = actions.showToast;
  const outboxCounts = useOutboxCounts(threadDraftScope);
  useOutboxDelivery({
    threadScope: threadDraftScope,
    groupScope: authScopeKey,
    controllerOnline: controller?.status === 'online',
    onlineRunnerIds,
    threadById,
    pendingState,
    createFromOutbox: pendingActions.createFromOutbox,
    dismissCreation: pendingActions.handleDismissPendingCreation,
    groups: botGroupsState.groups,
    unarchiveAfterSend: actions.unarchiveAfterSend,
    locale,
    showToast: actions.showToast,
    t,
  });
  const bulk = useBulkTaskActions({
    shared,
    authScopeKey,
    actions,
    isPendingCreation: (threadId) => Boolean(pendingState.pendingCreationsRef.current[threadId]),
    sidebarThreads: orca.sidebarThreads,
    t,
    tp,
  });

  const commands = useActiveThreadCommands({
    activeThread,
    store: sessionStore,
    shared,
    session,
    sync,
    pendingState,
    actions,
    notificationTrackerRef: notifications.notificationTrackerRef,
    unsentRetryTracker,
    readReceiptGateRef: notifications.readReceiptGateRef,
    setReadReceiptTick: notifications.setReadReceiptTick,
  });

  const chatCovered = surfaceCovered || mobileRightDrawerActive;

  useEffect(() => {
    if (
      prefs.isMobile &&
      prefs.mobileRightDrawerOpen &&
      (!canShowThreadRightSidebar || activeRightSidebarPaneCovered || accountOpen || routing.isOverlayOpen)
    ) {
      prefs.setMobileRightDrawerOpen(false);
    }
  }, [
    accountOpen,
    activeRightSidebarPaneCovered,
    canShowThreadRightSidebar,
    prefs.isMobile,
    prefs.mobileRightDrawerOpen,
    prefs.setMobileRightDrawerOpen,
    routing.isOverlayOpen,
  ]);

  const rightSidebarController = useMemo<ThreadRightSidebarController>(
    () => ({
      open: prefs.rightSidebarOpen,
      setOpen: prefs.setRightSidebarOpen,
      width: prefs.rightSidebarWidth,
      resizing: prefs.resizingRightSidebar,
      startResize: prefs.startRightSidebarResize,
      resetWidth: prefs.resetRightSidebarWidth,
      handleResizerKeyDown: prefs.handleRightSidebarResizerKeyDown,
      shortcutLabel: prefs.displayShortcuts.toggleRightSidebar,
    }),
    [
      prefs.displayShortcuts.toggleRightSidebar,
      prefs.handleRightSidebarResizerKeyDown,
      prefs.resetRightSidebarWidth,
      prefs.resizingRightSidebar,
      prefs.rightSidebarOpen,
      prefs.rightSidebarWidth,
      prefs.setRightSidebarOpen,
      prefs.startRightSidebarResize,
    ],
  );
  const chatCoveredRef = useRef(chatCovered);
  chatCoveredRef.current = chatCovered;

  usePrimaryReadReceiptsAndBadge({
    shared,
    store: sessionStore,
    routing,
    session,
    notifications,
    bootstrapped,
    tabLeadership,
    authenticated: Boolean(auth?.authenticated),
    chatCovered,
    chatCoveredRef,
    orcaWorkerViewOpen: orca.orcaWorkerViewOpen,
    readyPluginPageThreadId,
    readyPluginPageThreadIdRef,
    onStaleReceipt: (executorId) =>
      sync.scheduleThreadsSync('stale-read-receipt', true, [executorId]),
  });

  useDismissableLayer({
    enabled: accountOpen,
    closeOnBack: !routing.isOverlayOpen,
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

  useBackLayer(
    bootstrapped && Boolean(auth?.authenticated) && prefs.isMobile && prefs.mobileDrawerOpen,
    () => prefs.setMobileDrawerOpen(false),
  );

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
      if (executorId === null && workingDir === null && focusHomeComposer()) return;
      pendingState.setNewThreadExecutorId(executorId);
      pendingState.setNewThreadWorkingDir(workingDir);
      pendingState.setNewThreadOpen(true);
    },
    [
      focusHomeComposer,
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

  const handleSelectBotGroup = useCallback(
    (group: UnifiedBotGroup) => {
      if (prefs.isMobile) {
        prefs.setMobileDrawerOpen(false);
      }
      routing.navigate({ kind: 'bot-group', groupId: group.id });
    },
    [prefs.isMobile, prefs.setMobileDrawerOpen, routing],
  );

  const handleOpenBuddySettings = useCallback(
    (buddy: BuddyProfile, preferredDeviceId?: string) => {
      if (prefs.isMobile) {
        prefs.setMobileDrawerOpen(false);
      }
      const members =
        buddy.memberKeys && buddy.memberKeys.length > 0
          ? buddy.memberKeys
          : [{ executorId: buddy.executorId, botId: buddy.botId }];
      const matchedPreferred = preferredDeviceId
        ? members.find((member) => member.executorId === preferredDeviceId)?.executorId
        : undefined;
      const shouldPinDevice =
        buddy.id === BUILTIN_CINDY_BUDDY_ID || members.length > 1 || Boolean(matchedPreferred);
      const pinnedDeviceId = shouldPinDevice
        ? (matchedPreferred ?? buddy.executorId)
        : undefined;
      routing.navigate({
        kind: 'buddy-settings',
        buddyId: buddy.id,
        section: 'profile',
        ...(pinnedDeviceId ? { deviceId: pinnedDeviceId } : {}),
      });
    },
    [prefs.isMobile, prefs.setMobileDrawerOpen, routing.navigate],
  );

  const handleBuddyDeleted = useCallback(
    (deletedBuddyId: string, deletedDeviceId: string, deletedBotId: string) => {
      const remaining = removeBuddyMemberFromList(
        buddiesRef.current,
        threadsRef.current,
        runnersRef.current,
        deletedBuddyId,
        deletedDeviceId,
        deletedBotId,
      );
      const remainingThreads = threadsRef.current.filter(
        (t) => !(t.executorId === deletedDeviceId && t.companionId === deletedBotId),
      );
      threadsRef.current = remainingThreads;
      setThreads(remainingThreads);
      buddiesRef.current = remaining;
      setBuddies(remaining);
      sync.scheduleThreadsSync('buddy-deleted', true);
      const nextBuddy =
        remaining.find((entry) => entry.id === deletedBuddyId) ?? pickDefaultBuddy(remaining);
      if (nextBuddy) {
        session.selectBuddy(nextBuddy, {
          availableThreads: remainingThreads,
          replaceHistory: true,
        });
      } else {
        setActiveBuddyId(null);
        routing.navigate({ kind: 'threads', statusMode: statusModeRef.current }, true);
      }
    },
    [routing.navigate, session.selectBuddy, sync.scheduleThreadsSync],
  );

  const handleSelectThreadsNav = useCallback(() => {
    prefs.setSidebarOpen(true);
    if (workspaceNavSection === 'buddy') {
      requestAnimationFrame(() => (document.querySelector<HTMLElement>('.nara-thread-list .nara-thread-row') ?? document.querySelector<HTMLElement>('.nara-thread-list'))?.focus());
      return;
    }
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
  }, [prefs.setSidebarOpen,workspaceNavSection, activeThreadId, routing.navigate, routing.threadTabsRef, statusMode, threadById]);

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
    setCommandPaletteOpen(false);
    setSearchOpen(false);
    setSearchQuery('');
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
    sync.resetScheduleSyncState(true);
    session.clearThreadSessionState('', { force: true });
    setDeviceListState('loading');
    session.subscribedThreadIdRef.current = null;
    session.pendingSubscribeThreadIdRef.current = null;
    diagnosticsReporter.clearPendingQueue();
    clearAllInteractionDrafts();
    withdrawnQuestionStore.clear();
    syncAccountCacheScope('', '');
    lastControllerIssueSigRef.current = null;
    setLogs([]);
    setSyncDiag(INITIAL_SYNC_DIAGNOSTICS);
    await bootstrap();
  }, [
    actions.showToast,
    bootstrap,
    prefs.isMobile,
    prefs.setMobileDrawerOpen,
    session.clearThreadSessionState,
    session.pendingSubscribeThreadIdRef,
    session.subscribedThreadIdRef,
    signingOut,
    sync.cleanSyncedStatusesRef,
    sync.liveSyncedStatusesRef,
    sync.resetScheduleSyncState,
    t,
  ]);

  const internalLinkCatalog = useMemo(
    () =>
      createInternalLinkCatalog({
        statusMode,
        lookupLiveThread: actions.lookupKnownThread,
        threadById,
        getCachedThreads: (status) =>
          projectPluginPageThreads(api.getCachedThreads(status)?.threads ?? []),
        threads,
        activeOrcaRoster:
          orca.activeIsOrcaLead && activeThread
            ? { leadThreadId: activeThread.id, workers: orca.orcaTeam.workers }
            : null,
        buddies,
        schedules,
        projects: projectsPage.projects,
        projectCatalogs: projectsPage.catalogs,
        runners,
        threadTabsByThread: routing.threadTabsByThread,
      }),
    [
      statusMode,
      actions.lookupKnownThread,
      threadById,
      threads,
      orca.activeIsOrcaLead,
      activeThread,
      orca.orcaTeam.workers,
      buddies,
      schedules,
      projectsPage.projects,
      projectsPage.catalogs,
      runners,
      routing.threadTabsByThread,
    ],
  );

  syncPluginCleanupContext(formatPluginAuthScopeKey(auth), runners);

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
          const nextScope = state.auth.authenticated
            ? `${state.auth.region}:${state.auth.user?.id ?? ''}:${state.auth.user?.orgId ?? ''}`
            : '';
          authScopeKeyRef.current = nextScope;
          syncAccountCacheScope(nextScope, formatUserCacheScope(state.auth));
          setAuth(state.auth);
          setController(state.controller);
        }}
        onAuthenticated={() => void bootstrap()}
      />
    );
  }

  const threadsNeedsYouCount = orca.sidebarThreads.filter((th) => th.needsYou).length;
  const buddiesNeedsYouCount = buddies.filter((b) => b.needsYou).length;
  const botGroupsNeedsYouCount = botGroupsState.groups.filter((g) => {
    if (g.id === activeBotGroupId) return false;
    const detail = botGroupsState.detailByGroupId[g.id];
    if (detail?.archived || detail?.dissolvedAt || detail?.notificationMode === 'none') return false;
    const unread = resolveBotGroupUnreadInfo(g, botGroupsState.readStateByGroupId[g.id], detail);
    const run = resolveBotGroupRunningState(g, detail);
    return (unread.unread && !unread.muted) || run.awaiting;
  }).length;
  const botGroupsRunning = botGroupsState.groups.some((g) => {
    const detail = botGroupsState.detailByGroupId[g.id];
    if (detail?.archived || detail?.dissolvedAt || detail?.notificationMode === 'none') return false;
    return resolveBotGroupRunningState(g, detail).running;
  });
  const totalNeedsYouCount = threadsNeedsYouCount + buddiesNeedsYouCount + botGroupsNeedsYouCount;
  const automationsAlertCount = schedules.filter((s) => s.unreadFailedCount > 0).length;
  const automationsRunningCount = schedules.filter((s) => s.running).length;
  const activeThreadSchedules = activeThread
    ? getSchedulesForThread(activeThread, scheduleIndex)
    : [];
  const requestedScheduleId =
    effectiveBackgroundRoute.kind === 'automations'
      ? (effectiveBackgroundRoute.scheduleId ?? null)
      : null;
  const automationSource =
    effectiveBackgroundRoute.kind === 'automations' && effectiveBackgroundRoute.view
      ? {
          scheduleId: effectiveBackgroundRoute.scheduleId,
          templateId: effectiveBackgroundRoute.templateId,
          deviceId: effectiveBackgroundRoute.deviceId,
          copyId: effectiveBackgroundRoute.copyId,
          threadId: effectiveBackgroundRoute.threadId,
        }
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
  const withShortcut = (plain: MessageKey, labelled: MessageKey, shortcut: string) =>
    shortcut ? t(labelled, { shortcut }) : t(plain);
  const threadsRailTitle = withShortcut(
    'nav.threads',
    'nav.threadsWithShortcut',
    prefs.displayShortcuts.goThreads,
  );
  const automationsRailTitle = withShortcut(
    'nav.automations',
    'nav.automationsWithShortcut',
    prefs.displayShortcuts.goAutomations,
  );
  const projectsMenuTitle = withShortcut(
    'nav.projects',
    'nav.projectsWithShortcut',
    prefs.displayShortcuts.goProjects,
  );
  const statusMenuTitle = `${withShortcut('nav.status', 'nav.statusWithShortcut', prefs.displayShortcuts.goStatus)} · ${
    activeSyncErrors > 0
      ? t('account.statusBadgeError', { count: activeSyncErrors })
      : t('account.statusBadgeOnline', { count: onlineRunnerCount })
  }`;
  const preferencesMenuTitle = withShortcut(
    'settings.title',
    'nav.preferencesWithShortcut',
    prefs.displayShortcuts.openPreferences,
  );
  const routeTargetThreadId =
    effectiveBackgroundRoute.kind === 'threads' || effectiveBackgroundRoute.kind === 'buddy'
      ? (effectiveBackgroundRoute.threadId ?? null)
      : null;
  const isResolvingDeepLink =
    Boolean(routeTargetThreadId) && !activeThread && deepLinkUnavailableId !== routeTargetThreadId;

  const activeThreadBuddy =
    activeThread && isBuddyPersonalThread(activeThread)
      ? workspaceNavSection === 'buddy' && activeBuddy
        ? activeBuddy
        : (buddies.find(
            (b) =>
              b.canonicalThreadId === activeThread.id ||
              b.memberThreadIds?.includes(activeThread.id) ||
              (activeThread.companionId &&
                (b.memberKeys ?? [{ executorId: b.executorId, botId: b.botId }]).some(
                  (m) =>
                    m.executorId === activeThread.executorId &&
                    m.botId === activeThread.companionId,
                )),
          ) ?? null)
      : null;

  const activeThreadBuddySettingsAction = activeThreadBuddy ? (
    <button
      type="button"
      className="nara-icon-btn"
      onClick={() => handleOpenBuddySettings(activeThreadBuddy, activeThread?.executorId)}
      title={t('buddy.settings.open')}
      aria-label={t('buddy.settings.openFor', { name: activeThreadBuddy.name })}
    >
      <Settings2 size={14} strokeWidth={1.85} />
    </button>
  ) : undefined;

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

  const activeThreadHeaderExtraAction =
    activeThreadBuddySettingsAction && activeThreadCollabHeaderAction ? (
      <>
        {activeThreadBuddySettingsAction}
        {activeThreadCollabHeaderAction}
      </>
    ) : (
      activeThreadBuddySettingsAction ?? activeThreadCollabHeaderAction
    );

  const sidebarToggleControl =
    prefs.isMobile ? (
      <SidebarToggleButton
        needsYouCount={totalNeedsYouCount}
        unsent={sumUnsent(
          outboxCounts,
          (id) =>
            id !== (activeBotGroupId ? groupConversationId(activeBotGroupId) : activeThreadId),
        )}
        shortcutLabel={prefs.displayShortcuts.toggleSidebar}
        onClick={() => prefs.setSidebarOpen(true)}
      />
    ) : undefined;

  const renderNewsButton = (placement: 'rail' | 'drawer' | 'footer') => (
    <NewsButton
      key={placement === 'drawer' && !prefs.mobileDrawerOpen ? 'drawer-closed' : placement}
      announcements={lifecycle.allAnnouncements}
      seenSlugs={lifecycle.seenAnnouncementSlugs}
      placement={placement}
      onSeen={lifecycle.handleSeenAnnouncement}
      onOpen={lifecycle.handleOpenAnnouncement}
    />
  );

  const threadsSectionNeedsYou =
    threadsNeedsYouCount > 0 || buddies.some((b) => b.needsYou) || botGroupsNeedsYouCount > 0;
  const threadsSectionRunning =
    orca.sidebarThreads.some((th) => th.running) || buddies.some((b) => b.running) || botGroupsRunning;
  const totalUnsent = sumUnsent(outboxCounts);
  const atHome = effectiveBackgroundRoute.kind === 'threads' && !routeTargetThreadId && !activeThread;

  const desktopChrome: DesktopSidebarChromeProps | undefined = prefs.isMobile
    ? undefined
    : {
        section:
          workspaceNavSection === 'automations' || workspaceNavSection === 'projects'
            ? workspaceNavSection
            : 'threads',
        atHome,
        working: threadsSectionRunning,
        canCreateThread,
        newThreadShortcut: prefs.displayShortcuts.newThread,
        toggleSidebarShortcut: prefs.displayShortcuts.toggleSidebar,
        signals: {
          threads: resolveThreadsNavSignal({
            unsent: totalUnsent,
            needsYou: threadsSectionNeedsYou,
            running: threadsSectionRunning,
          }),
          automations: resolveAutomationsNavSignal({
            alertCount: automationsAlertCount,
            runningCount: automationsRunningCount,
          }),
        },
        navTitles: {
          threads: threadsRailTitle,
          automations: automationsRailTitle,
        },
        newsSlot: renderNewsButton('footer'),
        initials,
        accountAvatarUrl: auth.user?.avatarUrl ?? null,
        accountDisplayName: auth.user?.displayName || t('account.menu'),
        accountOpen,
        accountTriggerRef,
        serverConnectionState,
        onlineRunnerCount: avatarOnlineRunnerCount,
        partialSyncWarning: connectionAlert === 'warn',
        updateNotice: lifecycle.versionUpdate.noticeVisible
          ? {
              updating: lifecycle.versionUpdate.updating,
              shortcutLabel: lifecycle.reloadShortcutLabel,
              onTrigger: lifecycle.handleTriggerReload,
            }
          : null,
        onHome: () => {
          routing.navigate({ kind: 'threads', statusMode: 'active' });
          setHomeComposerFocus((request) => request + 1);
        },
        onNewThread: () => openNewThread(null, null),
        onNavigate: (section) => {
          if (section === 'threads') handleSelectThreadsNav();
          else routing.navigate({ kind: section });
        },
        onToggleSidebar: () => prefs.setSidebarOpen(false),
        onToggleAccount: () => setAccountOpen((v) => !v),
      };

  const sidebarContent = (
    <AppSidebarSwitch
      creation={creation}
      shared={shared}
      routing={routing}
      prefs={prefs}
      lifecycle={lifecycle}
      orca={orca}
      pendingState={pendingState}
      session={session}
      sync={sync}
      actions={actions}
      bulk={bulk}
      workspaceNavSection={workspaceNavSection}
      buddies={creation.roster}
      botGroups={botGroupsState.groups}
      botGroupDetails={botGroupsState.detailByGroupId}
      botGroupReads={botGroupsState.readStateByGroupId}
      botGroupsNeedsYou={botGroupsNeedsYouCount > 0}
      botGroupsRunning={botGroupsRunning}
      activeGroupId={activeBotGroupId}
      activeBuddy={activeBuddy}
      threads={threads}
      authScopeKey={authScopeKey}
      buddySidebarThreads={buddySidebarThreads}
      runners={runners}
      nonBuddyThreads={nonBuddyThreads}
      activeThreadId={activeThreadId}
      activeThreadTabId={activeThreadTabId}
      projectOrders={projectOrders}
      projectsPage={projectsPage}
      selectedProjectId={selectedProjectId}
      schedules={schedules}
      scheduleIndex={scheduleIndex}
      selectedAutomationId={selectedAutomation?.id ?? requestedScheduleId}
      scheduleListState={scheduleListState}
      statusMode={statusMode}
      filter={filter}
      onSetFilter={setFilter}
      searchOpen={searchOpen}
      searchQuery={searchQuery}
      syncDiag={syncDiag}
      loadingStatusSwitch={loadingStatusSwitch}
      canCreateThread={canCreateThread}
      onlineRunnerIds={onlineRunnerIds}
      limitPerRunner={limitPerRunner}
      initials={initials}
      accountAvatarUrl={auth.user?.avatarUrl ?? null}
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
      desktopChrome={desktopChrome}
      onSelectThreadsNav={handleSelectThreadsNav}
      onSelectBotGroup={handleSelectBotGroup}
      onOpenBuddySettings={handleOpenBuddySettings}
      onOpenNewThread={openNewThread}
      onOpenNewProject={() => setNewProjectOpen(true)}
      onSelectSearchResult={(target) => {
        const existing = threadById.get(target.threadId);
        const existingStatusMode = existing?.status === 'archived' ? 'archived' : 'active';
        if (existing && (existing.isBuddyThread || existingStatusMode === statusModeRef.current)) {
          void session.openThread(
            existing,
            existing.isBuddyThread ? 'buddy' : 'threads',
            target.hash ? { hash: target.hash } : undefined,
          );
        } else {
          routing.navigate(
            {
              kind: 'threads',
              statusMode: target.statusMode,
              threadId: target.threadId,
            },
            false,
            target.hash ? { hash: target.hash } : undefined,
          );
        }
        if (prefs.isMobile) prefs.setMobileDrawerOpen(false);
      }}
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

  const openProjectsFromAccount = () => {
    setAccountOpen(false);
    if (prefs.isMobile) {
      setSearchQuery('');
      setSearchOpen(false);
      prefs.setMobileDrawerOpen(true);
    }
    routing.navigate({ kind: 'projects' });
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
      projectsMenuTitle={projectsMenuTitle}
      projectsActive={workspaceNavSection === 'projects' && !routing.isOverlayOpen}
      statusMenuTitle={statusMenuTitle}
      preferencesMenuTitle={preferencesMenuTitle}
      signingOut={signingOut}
      onThemeChange={prefs.handleThemeChange}
      onOpenProjects={openProjectsFromAccount}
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
        <BuddyLookupContext.Provider value={buddies}>
        <ViewerAccountContext.Provider value={auth?.user?.id ?? null}>
          <KnownThreadLookupContext.Provider value={actions.lookupKnownThread}>
            <InternalLinkCatalogProvider catalog={internalLinkCatalog}>
              <ExecutorPresenceContext.Provider value={resolvePresence}>
              <OutboxCountsContext.Provider value={outboxCounts}>
            <ProviderUsageScopeContext.Provider value={providerUsageScope}>
              <div
                className={`nara-shell ${prefs.isMobile ? 'is-mobile' : 'is-desktop'} ${!prefs.isMobile && prefs.desktopSidebarOpen ? 'has-sidebar' : ''} ${prefs.resizingSidebar || prefs.resizingRightSidebar ? 'is-resizing' : ''}`}
                style={shellStyle}
                onTouchStart={prefs.handleShellTouchStart}
                onTouchEnd={prefs.handleShellTouchEnd}
              >
                {!prefs.isMobile && !routing.isOverlayOpen && (
                  <button
                    type="button"
                    className="nara-skip-link"
                    onClick={() => mainSurfaceRef.current?.focus({ preventScroll: true })}
                  >
                    {t('threadBar.skip')}
                  </button>
                )}
                {!prefs.isMobile && !prefs.desktopSidebarOpen && (
                  <AppIconRail
                    routing={routing}
                    prefs={prefs}
                    lifecycle={lifecycle}
                    buddies={buddies}
                    botGroupsNeedsYou={botGroupsNeedsYouCount > 0}
                    botGroupsRunning={botGroupsRunning}
                    workspaceNavSection={workspaceNavSection}
                    threadsRailTitle={threadsRailTitle}
                    automationsRailTitle={automationsRailTitle}
                    automationsAlertCount={automationsAlertCount}
                    automationsRunningCount={automationsRunningCount}
                    canCreateThread={canCreateThread}
                    newsNode={renderNewsButton('rail')}
                    accountTriggerRef={accountTriggerRef}
                    initials={initials}
                    accountAvatarUrl={auth.user?.avatarUrl ?? null}
                    accountDisplayName={auth.user?.displayName || t('account.menu')}
                    accountOpen={accountOpen}
                    serverConnectionState={serverConnectionState}
                    avatarOnlineRunnerCount={avatarOnlineRunnerCount}
                    connectionAlert={connectionAlert}
                    threadsNeedsYou={threadsNeedsYouCount > 0}
                    threadsRunning={orca.sidebarThreads.some(th => th.running)}
                    onSelectThreads={handleSelectThreadsNav}
                    onNewThread={() => openNewThread(null, null)}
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
                  inert={
                    (prefs.isMobile && prefs.mobileDrawerOpen) ||
                    mobileRightDrawerActive ||
                    routing.isOverlayOpen
                  }
                >
                  <main ref={mainSurfaceRef} tabIndex={-1} className="nara-main-surface">
                    {controller?.issue?.kind === 'device-removed' && (
                      <div
                        className={`nara-device-removed-banner is-global${
                          isAgentNetDegradedIssue(controller.issue) ? ' is-warn' : ''
                        }`}
                        role="alert"
                      >
                        <div className="nara-device-removed-body">
                          <AlertTriangle size={14} aria-hidden="true" />
                          <span>{t(deviceRemovedNoticeKey(controller.issue))}</span>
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
                    {effectiveBackgroundRoute.kind === 'plugin-page' ? (
                      <PluginPageView
                        runnerId={effectiveBackgroundRoute.runnerId}
                        pluginId={effectiveBackgroundRoute.pluginId}
                        surface={effectiveBackgroundRoute.surface}
                        runners={runners}
                        authScopeKey={authScopeKey}
                        covered={
                          routing.isOverlayOpen ||
                          (prefs.isMobile && prefs.mobileDrawerOpen) ||
                          pendingState.newThreadOpen ||
                          commandPaletteOpen ||
                          newProjectOpen || !!creation.kind ||
                          accountOpen ||
                          lifecycle.activeAnnouncement !== null ||
                          (actions.threadModal !== null &&
                            actions.findThreadById(actions.threadModal.threadId) !== null) ||
                          actions.runningMovePrompt !== null ||
                          orca.orcaModalMode !== null ||
                          orca.orcaEndCollabLeadId !== null
                        }
                        leadingControl={sidebarToggleControl}
                        onOpenPluginSettings={(runnerId, pluginId) =>
                          routing.navigate({
                            kind: 'settings',
                            section: 'plugins',
                            runnerId,
                            pluginId,
                          })
                        }
                        onSwitchSurface={(runnerId, pluginId, surface) =>
                          routing.navigate({ kind: 'plugin-page', runnerId, pluginId, surface })
                        }
                        onOpenTask={(threadId) =>
                          routing.navigate({ kind: 'threads', statusMode: 'active', threadId })
                        }
                        onBackToPlugins={() =>
                          routing.navigate({ kind: 'settings', section: 'plugins' })
                        }
                        onToast={actions.showToast}
                      />
                    ) : activeBotGroupId ? (
                      <BotGroupChatView
                        authenticated={Boolean(auth?.authenticated)}
                        accountScope={authScopeKey || null}
                        groupId={activeBotGroupId}
                        preferredDeviceId={activeBotGroupPreferredDeviceId}
                        unifiedGroup={activeBotGroup}
                        buddies={buddies}
                        runners={runners}
                        sendMode={prefs.sendMode}
                        allowMarkRead={
                          !routing.isOverlayOpen && !(prefs.isMobile && prefs.mobileDrawerOpen)
                        }
                        isMobile={prefs.isMobile}
                        leadingControl={sidebarToggleControl}
                        onDetailLoaded={botGroupsState.recordGroupDetail}
                        onReadRecorded={botGroupsState.recordGroupRead}
                        selfName={auth?.user?.displayName}
                        onToast={actions.showToast}
                      />
                    ) : workspaceNavSection === 'projects' ? (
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
                        onArchiveFinished={(project) =>
                          void bulk.openProjectArchive({
                            deviceId: project.deviceId,
                            directory: project.dir,
                            name: project.name,
                          })
                        }
                        onChanged={projectsPage.reload}
                      />
                    ) : workspaceNavSection === 'automations' && automationSource ? (
                      <AutomationEditor
                        source={automationSource}
                        schedules={schedules}
                        threads={threads}
                        runners={runners}
                        accountScope={authScopeKey}
                        isMobile={prefs.isMobile}
                        leadingControl={sidebarToggleControl}
                        onDone={(scheduleId) =>
                          routing.navigate({ kind: 'automations', ...(scheduleId ? { scheduleId } : {}) })
                        }
                      />
                    ) : workspaceNavSection === 'automations' ? (
                      <AutomationDetailView
                        runners={runners}
                        onCreate={(template) =>
                          routing.navigate({ kind: 'automations', view: 'new', ...template })
                        }
                        onEdit={(schedule) =>
                          routing.navigate({ kind: 'automations', view: 'edit', scheduleId: schedule.id })
                        }
                        onDuplicate={(schedule) =>
                          routing.navigate({ kind: 'automations', view: 'new', copyId: schedule.id })
                        }
                        schedules={schedules}
                        onSelectSchedule={(schedule) =>
                          routing.navigate({ kind: 'automations', scheduleId: schedule.id })
                        }
                        schedule={selectedAutomation}
                        scheduleNotFound={selectedAutomationNotFound}
                        listState={scheduleListState}
                        loading={
                          schedulesLoading &&
                          ((scheduleListState === 'loading' && !schedulesSyncedOnce) ||
                            (Boolean(requestedScheduleId) && !selectedAutomation))
                        }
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
                    ) : preparingBuddy && activeBuddy ? (
                      <div className="nara-home-shell">
                        {sidebarToggleControl && <div className="nara-home-topbar">{sidebarToggleControl}</div>}
                        <div className="nara-home nara-buddy-preparation" role="status">
                          {preparingBuddy === 'preparing' && <span className="nara-working-light" />}
                          <p>
                            {t(preparingBuddy === 'preparing' ? 'buddy.create.preparing' : 'buddy.create.failed', {
                              name: activeBuddy.name,
                            })}
                          </p>
                          {preparingBuddy === 'failed' && (
                            <button
                              className="nara-btn-primary"
                              disabled={retryBusy}
                              onClick={async () => {
                                setRetryBusy(true);
                                try {
                                  await creation.retry(activeBuddy);
                                } catch {
                                  actions.showToast(t('buddy.settings.err.unavailableNow'), 'error');
                                } finally {
                                  setRetryBusy(false);
                                }
                              }}
                            >
                              {t('newThread.retry')}
                            </button>
                          )}
                        </div>
                      </div>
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
                            authIdentity={pluginAuthIdentity}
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
                            backgroundToolWait={
                              snap.backgroundToolWait?.threadId === activeThread.id
                                ? snap.backgroundToolWait.status
                                : null
                            }
                            awaitingTurnStart={snap.awaitingTurnStart}
                            loadingMessages={snap.loadingMessages}
                            historyFresh={snap.freshHistoryThreadId === activeThread.id}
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
                              mobileRightDrawerActive ||
                              pendingState.newThreadOpen ||
                              newProjectOpen || !!creation.kind ||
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
                            headerExtraAction={activeThreadHeaderExtraAction}
                            rightSidebar={rightSidebarController}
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
                            onConfirmPendingCreation={() =>
                              pendingActions.confirmWaitingCreation(activeThread.id)
                            }
                            onDismissPendingCreation={
                              pendingState.pendingCreationsById[activeThread.id]
                                ? () => pendingActions.handleDismissPendingCreation(activeThread.id)
                                : undefined
                            }
                            onNewThread={
                              canCreateThread ? () => openNewThread(null, null) : undefined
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
                            onPluginPageReady={handlePluginPageReady}
                            canEnableOrcaTeam={orca.canStartOrcaCollab}
                            orcaTeamActive={orca.activeIsOrcaLead}
                            onEnableOrcaTeam={orca.canStartOrcaCollab ? handleEnableOrcaTeam : undefined}
                            onToast={actions.showToast}
                          />
                        </div>
                        {orca.orcaWorkerViewOpen && (
                          <OrcaWorkerPane
                            accountScope={threadDraftScope}
                            authIdentity={pluginAuthIdentity}
                            leadThread={activeThread}
                            worker={orca.orcaTeam.selectedWorker}
                            workerThread={orca.orcaWorkerViewThread}
                            teamThreads={orca.activeLeadWorkerThreads}
                            pending={orca.orcaWorkerPending}
                            threadById={threadById}
                            runners={runners}
                            controllerOnline={controller?.status === 'online'}
                            legacyTransportConfirmed={legacyTransportConfirmed}
                            dismissedAgentNetDevices={prefs.dismissedAgentNetDevices}
                            onDismissAgentNetPrompt={prefs.handleDismissAgentNetPrompt}
                            isMobile={prefs.isMobile}
                            covered={orcaWorkerCovered}
                            chatCovered={orcaWorkerCovered || mobileRightDrawerActive}
                            sendMode={prefs.sendMode}
                            shortcuts={{
                              sendMessage: prefs.displayShortcuts.sendMessage,
                              closeTab: prefs.displayShortcuts.closeTab,
                            }}
                            shortcutBindings={prefs.shortcutBindings}
                            leadingControl={sidebarToggleControl}
                            rightSidebar={rightSidebarController}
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
                            readReceiptGateRef={notifications.workerReadReceiptGateRef}
                            onStaleReceipt={(executorId) =>
                              sync.scheduleThreadsSync('stale-read-receipt', true, [executorId])
                            }
                          />
                        )}
                      </div>
                    ) : (
                      <HomeView
                        threads={orca.sidebarThreads}
                        schedules={schedules}
                        runners={runners}
                        buddies={buddies}
                        onlineRunnerCount={onlineRunnerCount}
                        leadingControl={sidebarToggleControl}
                        composerSlotRef={setHomeComposerHost}
                        canCreateThread={canCreateThread}
                        onNewThread={() => openNewThread(null, null)}
                        onOpenThread={(thread) => void session.openThread(thread, 'threads')}
                        onOpenSchedule={(schedule) =>
                          routing.navigate({ kind: 'automations', scheduleId: schedule.id })
                        }
                        onOpenAutomations={() => routing.navigate({ kind: 'automations' })}
                        onOpenRunners={() => routing.navigate({ kind: 'status', tab: 'devices' })}
                      />
                    )}
                  </main>
                </div>

                {creation.kind && (
                  <BuddyCreation
                    key={authScopeKey}
                    kind={creation.kind}
                    targets={creation.targets}
                    buddies={buddies}
                    runners={runners}
                    onClose={creation.close}
                    onCreated={(result) => {
                      if (authScopeKey !== authScopeKeyRef.current) return;
                      creation.close();
                      setSearchQuery('');
                      setSearchOpen(false);
                      prefs.setMobileDrawerOpen(false);
                      if (result.kind === 'group') {
                        void botGroupsState.refreshGroups([result.deviceId]);
                        routing.navigate({kind: 'bot-group', groupId: result.id, deviceId: result.deviceId});
                      } else {
                        session.selectBuddy(creation.register(result));
                      }
                    }}
                  />
                )}
                <AppModals
                  creationActions={creation.actions}
                  shared={shared}
                  routing={routing}
                  prefs={prefs}
                  notifications={notifications}
                  lifecycle={lifecycle}
                  orca={orca}
                  pendingState={pendingState}
                  pendingActions={pendingActions}
                  actions={actions}
                  bulk={bulk}
                  sync={sync}
                  auth={auth}
                  authScopeKey={authScopeKey}
                  activeThread={activeThread}
                  activeThreadBusyOrError={Boolean(
                    activeThread &&
                      session.snapshot.threadId === activeThread.id &&
                      (session.snapshot.inTurn ||
                        session.snapshot.pendingInteractions.length > 0 ||
                        Boolean(session.snapshot.inputProjection?.error)),
                  )}
                  buddies={buddies}
                  runners={runners}
                  threads={threads}
                  controller={controller}
                  credentialStorageMode={credentialStorageMode}
                  logs={logs}
                  syncDiag={syncDiag}
                  deviceListState={deviceListState}
                  diagnosticsStatus={diagnosticsStatus}
                  legacyTransportConfirmed={legacyTransportConfirmed}
                  rejoiningDevice={rejoiningDevice}
                  rejoinDeviceError={rejoinDeviceError}
                  installHintKind={installHintKind}
                  newProjectOpen={newProjectOpen}
                  setNewProjectOpen={setNewProjectOpen}
                  projectsPage={projectsPage}
                  selectedProjectId={selectedProjectId}
                  onRejoinDevice={handleRejoinDevice}
                  onRenameRunner={handleRenameRunner}
                  onBuddyDeleted={handleBuddyDeleted}
                  onForceSync={() => {
                    const work = () =>
                      sync.runThreadsSyncNow('debug:manual', undefined, undefined, true);
                    void (sync.syncSchedulerRef.current
                      ? sync.syncSchedulerRef.current.trackExternal(work)
                      : work());
                  }}
                  homeComposer={{
                    host: homeComposerHost,
                    mounted: homeComposerMounted,
                    focusRequest: homeComposerFocus,
                  }}
                  onCloseNewThread={closeNewThread}
                  commandPaletteOpen={commandPaletteOpen}
                  paletteActiveThread={paletteActiveThread}
                  isMac={isMac}
                  statusMode={statusMode}
                  activeBuddyId={activeBuddyId}
                  canToggleRightSidebar={canShowThreadRightSidebar}
                  canCreateThread={canCreateThread}
                  canCloseFeatureTab={Boolean(
                    paletteActiveThread &&
                      paletteActiveThread.id === activeThread?.id &&
                      activeThreadTabId !== THREAD_CHAT_TAB_ID,
                  )}
                  canRenameActiveThread={Boolean(
                    paletteActiveThread &&
                      !prefs.isMobile &&
                      prefs.sidebarOpen &&
                      !searchOpen &&
                      workspaceNavSection === 'threads' &&
                      actions.sidebarThreadOrderRef.current?.includes(paletteActiveThread.id),
                  )}
                  onCloseCommandPalette={() => setCommandPaletteOpen(false)}
                  onPaletteOpenThread={(th) => {
                    if (prefs.isMobile) prefs.setMobileDrawerOpen(false);
                    const targetStatusMode = th.status === 'archived' ? 'archived' : 'active';
                    if (th.isBuddyThread) {
                      void session.openThread(th, 'buddy');
                    } else if (
                      threadById.has(th.id) &&
                      targetStatusMode === statusModeRef.current
                    ) {
                      void session.openThread(th, 'threads');
                    } else {
                      routing.navigate({
                        kind: 'threads',
                        statusMode: targetStatusMode,
                        threadId: th.id,
                      });
                    }
                  }}
                  paletteGroups={botGroupsState.groups}
                  onPaletteGroup={handleSelectBotGroup}
                  onPaletteBuddySettings={handleOpenBuddySettings}
                  onPaletteSelectBuddy={(buddy) => {
                    session.selectBuddy(buddy);
                    if (prefs.isMobile) prefs.setMobileDrawerOpen(false);
                  }}
                  onPaletteNewThread={() => openNewThread(null, null)}
                  onPaletteOpenSearch={() => {
                    if (!['buddy', 'bot-group', 'threads'].includes(routing.routeRef.current.kind)) {
                      routing.navigate({ kind: 'threads', statusMode: statusModeRef.current });
                    }
                    prefs.setSidebarOpen(true);
                    setSearchOpen(true);
                    window.requestAnimationFrame(() => {
                      document
                        .querySelector<HTMLInputElement>(
                          '.nara-mobile-search-input, .nara-search-input',
                        )
                        ?.focus();
                    });
                  }}
                  onPaletteGoThreads={handleSelectThreadsNav}
                  onPaletteCloseFeatureTab={() => {
                    if (activeThread && activeThreadTabId !== THREAD_CHAT_TAB_ID) {
                      routeActions.handleCloseFeatureTab(activeThreadTabId);
                    }
                  }}
                />
              </div>
            </ProviderUsageScopeContext.Provider>
              </OutboxCountsContext.Provider>
              </ExecutorPresenceContext.Provider>
            </InternalLinkCatalogProvider>
          </KnownThreadLookupContext.Provider>
        </ViewerAccountContext.Provider>
        </BuddyLookupContext.Provider>
      </ArchivedThreadLookupContext.Provider>
    </NaraLinkNavigationProvider>
  );
}
