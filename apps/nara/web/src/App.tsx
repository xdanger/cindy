import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
  type TouchEvent as ReactTouchEvent,
} from 'react';
import { SESSION_SYNC_CHANNEL, type SharedTaskHostState } from '@cindy/device-link';
import { normalizeTaskTags, reconcileTaskTags, type TaskTag } from '@cindy/maker-shared';
import {
  Activity,
  Gauge,
  AlertCircle,
  AlertTriangle,
  Clock,
  Folders,
  Laptop,
  Loader2,
  LogOut,
  MessageSquare,
  Moon,
  Settings,
  ShieldCheck,
  SquarePen,
  Sun,
  Users,
  X,
} from 'lucide-react';
import { OverlayPanelModal } from './components/OverlayPanelModal';
import { api } from './api';
import { randomUuid } from './net/browserCrypto';
import {
  normalizeThreadModelSwitchIntent,
  shouldAcceptInputProjection,
} from './net/browserRuntime';
import { normalizeInputProjection } from './inputProjection';
import {
  collapseWorktreeDir,
  resolveWorkdirDisplayName,
  toProjectAliasMap,
} from './net/projectNaming';
import { isUncertainDeliveryError } from './net/tabSyncHub';
import {
  buildOptimisticThread,
  buildOptimisticUserMessage,
  isPendingCreationConfirmedByMessage,
  mergeMessagesWithPendingCreation,
  mergeThreadsWithPendingCreations,
  upsertPushedMessage,
  type NewThreadDraftRestore,
  type NewThreadDraftSubmission,
  type PendingThreadCreation,
} from './pendingThreadCreation';
import { READ_RECEIPT_DWELL_MS, READ_RECEIPT_TAIL_SLACK_PX, ReadReceiptGate } from './readReceipt';
import {
  getNaraShellHost,
  isUnattendedSwapPending,
  onUserInteractionAfterUnattendedSwap,
  restoreUiHandover,
} from './shellHost';
import { formatThreadDisplayTitle, useI18n, type SupportedLocale } from './i18n';
import type {
  AuthState,
  BuddyProfile,
  ControllerStatus,
  InteractionRequest,
  LogEntry,
  PendingInteractionEntry,
  RawMessage,
  RemotePushEvent,
  RunnerDevice,
  RunScheduleNowResult,
  ScheduleRunEntry,
  SwitchThreadModelPayload,
  ThreadInputProjection,
  ThreadModelSwitchIntent,
  UnifiedSchedule,
  UnifiedThread,
  WorktreeRemovalPreflight,
} from './types';
import {
  applyScheduleBindingsToThreads,
  buildThreadScheduleIndex,
  getSchedulesForThread,
} from './schedules';
import {
  AccountAvatarButton,
  reconcileRunnersWithNewerPresence,
  resolveServerConnectionState,
  type RecentPresenceSnapshot,
} from './components/AccountAvatarButton';
import { ThreadSidebar, type SidebarFilter } from './components/ThreadSidebar';
import { BuddySidebar } from './components/BuddySidebar';
import { BuddyAvatar } from './components/BuddyAvatar';
import {
  ThreadContextMenu,
  syncTagCatalogAuthScope,
  updateCachedTagCatalog,
} from './components/ThreadContextMenu';
import { threadDraftSync } from './draftSync';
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
  applyTurnCostPatchToMessages,
  buildTurnCostAgentMetaPatch,
} from './transcriptModel';
import {
  buildThreadShareUrl,
  copyTextToClipboard,
  isDirtyWorktreePreflight,
} from './threadContextMenuModel';
import {
  canMarkThreadRead,
  LiveInteractionIds,
  markReadSupportKey,
  nextUnreadAttention,
} from './threadMarkRead';
import { parseRowKey, pickThreadAfterRemoval } from './threadRemovalNavigation';
import {
  applyThreadFilterStorageEvent,
  areThreadFiltersEqual,
  diffThreadFilters,
  GROUP_BY_PROJECT_STORAGE_KEY,
  loadThreadFilters,
  readThreadFilterInvalidationGenerations,
  saveThreadFiltersPatch,
  threadProjectFilterStorageKey,
  TIME_RANGE_STORAGE_KEY,
  WAITING_ON_STORAGE_KEY,
  type ThreadFilterInvalidationGenerations,
  type ThreadFiltersState,
} from './threadFilters';
import { formatInteractionNotificationSummary } from './components/InteractionCard';
import { clearAllInteractionDrafts } from './interactionQuestionModel';
import {
  isRemoteDesktopPaneLoaded,
  preloadRemoteDesktopPane,
  ThreadView,
  type StreamingState,
} from './components/ThreadView';
import { endsMakerTurn, settlesMakerTurn, type ModelRetryProgress } from './modelRetry';
import type { LiveGeneration } from './liveGeneration';
import type { OrcaWorkerModalMode } from './components/OrcaWorkerModal';
import { orcaWorkerSlotState } from '@cindy/maker-shared/orca-team';
import { navigateRemoteSettings } from '@cindy/maker-shared/settings-navigation';
import {
  buildAgentNetSettingsTarget,
  canConfirmLegacyDeviceLink,
  dismissAgentNetPromptDevice,
  isAgentNetPromptStorageEvent,
  isCompleteDirectorySnapshot,
  readDismissedAgentNetPromptDevices,
} from './agentNetPrompt';
import { isQueueEffectivelyPaused } from '@cindy/maker-shared/queue';
import { OrcaLeadMenu } from './components/OrcaLeadMenu';
import {
  attachOrcaWorkers,
  buildRosterWorkerThreads,
  listSyncedWorkerThreads,
  isOrcaLeadThread,
  isOrcaWorkerThread,
  parseOrcaRemoteLead,
  projectSidebarThreadsWithOrca,
  resolveOrcaLeadThreadKeyForWorker,
  resolveMessageSenderHome,
  resolveMessageSenderTarget,
  resolveWorkerViewThread,
} from './orca';
import {
  isOrcaWorkerActivityThread,
  isSidebarOnlyActivity,
  notifiableActivityDescriptor,
} from './orcaWorkerActivity';
import {
  ORCA_WORKER_ARCHIVE_REFUSAL_KEYS,
  OrcaWorkerArchiveKeptError,
  setThreadArchiveStatus,
} from './orcaWorkerArchive';
import { createUnarchiveAfterSend } from './unarchiveAfterSend';
import { createUnsentRetryTracker } from './unsentRetryTracker';
import {
  checkArchiveBoundSchedule,
  collectArchiveBoundSchedules,
  deleteArchiveBoundSchedules,
  listArchiveScheduleExecutorIds,
  listArchiveWorkerThreadIds,
  readArchiveScheduleIndex,
  keepCurrentWorkerSchedules,
  readLeadRosterWorkerIds,
  type ArchiveBoundSchedule,
} from './archiveBoundSchedules';
import type { MessageSender } from '@cindy/maker-shared/message-sender';
import { useOrcaTeam } from './useOrcaTeam';
import {
  applyStreamingText,
  applyStreamingThinking,
  applyStreamingToolUse,
  EMPTY_STREAMING,
  reconcileStreamingOnAssistantMessage,
  reconcileStreamingWithMessages,
} from './streamingReconcile';
import {
  extractDeletedMessageIds,
  extractSessionClearedAt,
  findOldestMessageCursor,
  applyRevalidatedOlderPage,
  mergeFreshLatestPage,
  mergeOlderMessages,
  parseMessageTimestamp,
  removeDeletedMessages,
  unwrapMessages,
} from './messageOrder';
import {
  hasMessageAfterBoundary,
  historyAfterBoundary,
  sideChatCreatedAtOf,
  sideChatHistoryBoundary,
} from './sideChatHistory';
import { HomeView } from './components/HomeView';
import {
  COLOR_BLIND_STORAGE_KEY,
  PALETTE_STORAGE_KEY,
  TEXT_SIZE_STORAGE_KEY,
  THEME_STORAGE_KEY,
  applyAppleDeviceToRoot,
  applyColorBlindToRoot,
  applyPaletteToRoot,
  applyTextSizeToRoot,
  getColorPalette,
  persistColorBlind,
  persistColorPalette,
  persistTextSize,
  persistThemeMode,
  readColorBlind,
  readColorPalette,
  readTextSize,
  readThemeMode,
  type ColorPaletteId,
  type TextSize,
} from './appearance';
import { isRichAnswerLoaded, preloadRichAnswer } from './components/AssistantBody';
import { lazyView, preloadLazyViews } from './lazyView';
import { projectDeviceId } from './projects';
import { useProjects } from './useProjects';
import { useProjectOrders } from './useProjectOrders';
import { UpdateNoticeButton } from './components/UpdateNoticeButton';
import { NewsButton } from './components/NewsButton';
import { AnnouncementModal } from './components/AnnouncementModal';
import { NaraLinkNavigationProvider } from './components/NaraLink';
import {
  ExecutorPresenceContext,
  INITIAL_PRESENCE_CHECK,
  PRESENCE_CHECK_GRACE_MS,
  expirePresenceCheck,
  newerPresenceEvidence,
  noteDirectory,
  notePresence,
  resetPresenceCheck,
  resolveBuddyPresence,
  resolveExecutorPresence,
  restartPresenceCheck,
} from './executorPresence';
import { isImeComposing } from './ime';
import { SidebarToggleButton, type MobileDrawerChromeProps } from './components/MobileDrawerChrome';
import {
  SIDEBAR_DEFAULT_WIDTH,
  SIDEBAR_MAX_WIDTH,
  SIDEBAR_MIN_WIDTH,
  TRANSCRIPT_TRIM_KEEP_MESSAGES,
  TRANSCRIPT_TRIM_MIN_MESSAGES,
  clampSidebarWidth,
  classifyDrawerSwipe,
  computeNextSidebarWidthForKey,
  isInsideHorizontalScroller,
  loadSidebarWidth,
  saveSidebarWidth,
  shouldAutoOpenMobileDrawer,
  useIsMobileViewport,
  useMobileViewportLock,
} from './responsive';
import {
  BUILTIN_CINDY_BUDDY_ID,
  LAST_BUDDY_STORAGE_KEY,
  listThreadsForBuddy,
  pickDefaultBuddy,
  pickPrimaryThreadForBuddy,
  reconcileBuddyAttentionAfterTerminalThreadPatch,
} from './net/buddies';
import { makeThreadKey, parseThreadKey } from './threadKey';
import { parseThreadTaskMove } from './taskMoveRecord';
import { forgetWorkMemory } from './turnFold';
import {
  formatNaraUrl,
  isOverlayRoute,
  isWorkspaceRoute,
  parseBackgroundWorkspaceUrl,
  parseNaraUrl,
  readCurrentRoute,
  readOverlayHistoryMeta,
  resolveBackgroundWorkspaceRoute,
  resolveBuddyFromRoute,
  resolveDefaultHomeRoute,
  routesEqual,
  scrollToDomFragment,
  writeRouteToHistory,
  type InternalNaraLink,
  type NaraHistoryState,
  type NaraRoute,
  type SettingsSection,
  type StatusTab,
  type ThreadUrlAnchorContext,
  type WorkspaceRoute,
} from './router';
import {
  NOTIFICATIONS_ENABLED_KEY,
  ThreadNotificationTracker,
  classifyActivityPhase,
  closeAllNotifications,
  closeThreadNotifications,
  detectPwaEnvironment,
  getDeferredInstallPrompt,
  getNotificationCapability,
  readNotificationsEnabled,
  registerNaraServiceWorker,
  requestAndEnableNotifications,
  resolveInstallHintKind,
  showNaraNotification,
  subscribeInstallPrompt,
  supportsStandaloneWindowShortcuts,
  syncThemeColorMeta,
  triggerPwaInstall,
  updateAppBadge,
  writeNotificationsEnabled,
  type NotificationCapability,
  type NotificationDispatchContext,
  type NotificationOpenPayload,
  type PwaEnvironment,
  type ThemeMode,
} from './pwa';
import {
  EMPTY_THREAD_TABS_STATE,
  THREAD_CHAT_TAB_ID,
  closeThreadFeatureTab,
  getThreadTabsState,
  loadThreadTabsMap,
  openThreadFeatureTab,
  parseFeatureTabFromId,
  persistThreadTabsEntry,
  resolveActiveThreadTabId,
  selectThreadTab,
  type ThreadFeatureTab,
  type ThreadTabsMap,
} from './threadTabs';
import { fileTabLine, withFileTabLine, withRememberedFileLine } from './filePreview';
import { ArchivedThreadLookupContext, KnownThreadLookupContext } from './messageLinks';
import { ProviderUsageScopeContext } from './providerUsageScope';
import { connectModelPickerUsage, usageAccountScope, usageRunnersOf } from './useProviderUsage';
import {
  SEND_MODE_STORAGE_KEY,
  detectIsMac,
  formatShortcutForDisplay,
  isComposerSendMode,
  isEditableEventTarget,
  loadComposerSendMode,
  loadShortcutOverrides,
  matchGlobalShortcutAction,
  matchesShortcut,
  resolveShortcutBindings,
  saveComposerSendMode,
  saveShortcutOverrides,
  type ComposerSendMode,
  type ShortcutActionId,
  type ShortcutOverrides,
} from './shortcuts';
import {
  DEFAULT_PERMISSION_MODE,
  defaultPermissionModeStorageKey,
  loadDefaultPermissionMode,
  normalizeDefaultPermissionMode,
  saveDefaultPermissionMode,
  type DefaultPermissionMode,
  type SharedPermissionMode,
} from './permissionMode';
import {
  CoalescedSyncScheduler,
  INITIAL_SYNC_DIAGNOSTICS,
  advanceHeartbeatTick,
  createHeartbeatBackoffState,
  getActiveSyncErrorCount,
  isCleanThreadsSyncResult,
  mergePartialRunners,
  pushSyncRun,
  pushTraceEvent,
  recordHeartbeatDirectoryOutcome,
  resolveThreadsSyncOutcome,
  shouldSkipScheduledThreadsSync,
  shouldSyncOnAuthEvent,
  shouldSyncOnLinkClosed,
  type HeartbeatBackoffState,
  type SyncDiagnosticsState,
} from './syncDiagnostics';
import {
  classifySyncErrorCode,
  diagnosticsReporter,
  type DiagnosticsReporterStatus,
} from './diagnosticsReporter';
import { buildControllerIssueDiagnostic } from './controllerIssueDiagnostic';
import {
  createVersionUpdateController,
  getCurrentBuildVersion,
  readAutoReloadOnUpdate,
  writeAutoReloadOnUpdate,
  type VersionUpdateController,
  type VersionUpdateState,
} from './versionUpdate';
import {
  ANNOUNCEMENTS_SEEN_KEY,
  fetchAnnouncementsManifest,
  loadSeenAnnouncementSlugs,
  persistSeenAnnouncementSlug,
  type NaraAnnouncement,
} from './announcements';
import {
  TaskMoveMembers,
  cancelAllTaskMoves,
  cancelTaskMove,
  isThreadTurnRunning,
  moveTaskAfterTurn,
  moveTaskNow,
  taskMoveMemberIds,
  taskMoveTargetName,
  type RunningTaskMoveChoice,
  type RunningTaskMoveNotice,
  type TaskMoveMemberState,
} from './runningTaskMove';

function AppLoadingShell() {
  const { t } = useI18n();
  return (
    <div className="nara-login-shell">
      <div className="nara-empty-muted">{t('app.loading')}</div>
    </div>
  );
}

/**
 * The scrim a settings or status overlay draws, shown while the overlay's chunk loads: the
 * workspace behind is already inert, so the click that opened it needs an answer and a way back.
 */
function OverlayLoadingScrim({ onClose }: { onClose: () => void }) {
  // The overlay's own Escape handling arrives with its chunk.
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.isComposing) return;
      event.preventDefault();
      onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [onClose]);
  return (
    <div
      className="nara-modal-backdrop nara-overlay-panel-backdrop"
      role="presentation"
      onClick={onClose}
    />
  );
}

// Screens that are not part of the first paint for a signed-in user load as separate chunks
// (`lazyView.ts`), which keeps the main UI chunk small. Each renders nothing until its chunk
// arrives, except the sign-in page (a whole screen, shows the loading shell) and the overlays
// (show their scrim).
const LoginView = lazyView(
  () => import('./components/LoginView'),
  (mod) => mod.LoginView,
  { fallback: <AppLoadingShell /> },
);
const NewThreadModal = lazyView(
  () => import('./components/NewThreadModal'),
  (mod) => mod.NewThreadModal,
);
const SettingsView = lazyView(
  () => import('./components/SettingsView'),
  (mod) => mod.SettingsView,
  { fallback: (props) => <OverlayLoadingScrim onClose={props.onClose} /> },
);
const UsageSettings = lazyView(
  () => import('./components/UsageSettings'),
  (mod) => mod.UsageSettings,
);
const StatusView = lazyView(
  () => import('./components/StatusView'),
  (mod) => mod.StatusView,
  { fallback: (props) => <OverlayLoadingScrim onClose={props.onClose} /> },
);
const AutomationsSidebar = lazyView(
  () => import('./components/AutomationsSidebar'),
  (mod) => mod.AutomationsSidebar,
);
const AutomationDetailView = lazyView(
  () => import('./components/AutomationDetailView'),
  (mod) => mod.AutomationDetailView,
);
const ProjectsSidebar = lazyView(
  () => import('./components/ProjectsSidebar'),
  (mod) => mod.ProjectsSidebar,
);
const ProjectsView = lazyView(() => import('./components/ProjectsView'), (mod) => mod.ProjectsView);
const NewProjectModal = lazyView(
  () => import('./components/NewProjectModal'),
  (mod) => mod.NewProjectModal,
);
const loadOrcaWorkerPane = () => import('./components/OrcaWorkerPane');
const OrcaWorkerPane = lazyView(loadOrcaWorkerPane, (mod) => mod.OrcaWorkerPane);
const OrcaEndCollabConfirm = lazyView(loadOrcaWorkerPane, (mod) => mod.OrcaEndCollabConfirm);
const OrcaWorkerModal = lazyView(
  () => import('./components/OrcaWorkerModal'),
  (mod) => mod.OrcaWorkerModal,
);
const loadThreadActionModals = () => import('./components/ThreadActionModals');
const DeleteMessageConfirmModal = lazyView(
  loadThreadActionModals,
  (mod) => mod.DeleteMessageConfirmModal,
);
const ForkSessionConfirmModal = lazyView(
  loadThreadActionModals,
  (mod) => mod.ForkSessionConfirmModal,
);
const ThreadArchiveConfirmModal = lazyView(
  loadThreadActionModals,
  (mod) => mod.ThreadArchiveConfirmModal,
);
const ThreadCustomSnoozeModal = lazyView(
  loadThreadActionModals,
  (mod) => mod.ThreadCustomSnoozeModal,
);
const ThreadDeleteConfirmModal = lazyView(
  loadThreadActionModals,
  (mod) => mod.ThreadDeleteConfirmModal,
);
const ThreadShareModal = lazyView(loadThreadActionModals, (mod) => mod.ThreadShareModal);
const RunningTaskMoveModal = lazyView(
  loadThreadActionModals,
  (mod) => mod.RunningTaskMoveModal,
);
const ThreadTagManagerModal = lazyView(
  loadThreadActionModals,
  (mod) => mod.ThreadTagManagerModal,
);

const EMPTY_THREADS: UnifiedThread[] = [];
/** The most threads a device is asked for; the sidebar starts with fewer. */
const MAX_THREADS_PER_RUNNER = 200;

/** Idle preload order: what a signed-in user is most likely to open first comes first. */
const LAZY_VIEWS = [
  { preload: preloadRichAnswer, isLoaded: isRichAnswerLoaded },
  { preload: preloadRemoteDesktopPane, isLoaded: isRemoteDesktopPaneLoaded },
  NewThreadModal,
  ThreadShareModal,
  OrcaWorkerPane,
  OrcaWorkerModal,
  SettingsView,
  UsageSettings,
  StatusView,
  AutomationsSidebar,
  AutomationDetailView,
  ProjectsSidebar,
  ProjectsView,
  NewProjectModal,
  LoginView,
];

type NavSection = 'buddy' | 'threads' | 'automations' | 'projects' | 'status' | 'settings' | 'usage';

function buildBuddyCanonicalStub(buddy: BuddyProfile): UnifiedThread | null {
  if (!buddy.canonicalThreadId || !buddy.canonicalSessionId) return null;
  return {
    id: buddy.canonicalThreadId,
    sessionId: buddy.canonicalSessionId,
    executorId: buddy.executorId,
    executorName: buddy.executorName,
    executorOnline: buddy.executorOnline,
    title: buddy.name,
    preview: buddy.description,
    workingDir: null,
    projectDir: null,
    projectName: buddy.name,
    companionId: buddy.botId,
    isBuddyThread: true,
    agentKind: null,
    model: null,
    status: 'active',
    pinned: false,
    running: buddy.running,
    needsYou: buddy.needsYou,
    waitingOn: buddy.needsYou ? 'user' : 'none',
    pendingInteractionCount: 0,
    createdAt: buddy.lastActivityAt || Date.now(),
    updatedAt: buddy.lastActivityAt || Date.now(),
  };
}

function synthesizeDeepLinkThread(
  threadId: string,
  session: Record<string, unknown> | null,
  runners: readonly RunnerDevice[],
): UnifiedThread | null {
  const parsed = parseThreadKey(threadId);
  if (!parsed) return null;
  const runner = runners.find((r) => r.deviceId === parsed.executorId);
  const title =
    (typeof session?.title === 'string' && session.title.trim()) ||
    (typeof session?.name === 'string' && session.name.trim()) ||
    parsed.sessionId.slice(0, 12);
  const workingDir = typeof session?.workingDir === 'string' && session.workingDir.trim() ? session.workingDir.trim() : null;
  const rawProjectDir =
    (typeof session?.projectDir === 'string' && session.projectDir.trim()) || workingDir;
  const projectDir = collapseWorktreeDir(rawProjectDir);
  const remoteHostId =
    typeof session?.remoteHostId === 'string' && session.remoteHostId.trim()
      ? session.remoteHostId.trim()
      : null;
  const cachedAliases = api.peekCachedRunnerProjectAliases(parsed.executorId);
  const parsedAliases = toProjectAliasMap(cachedAliases, runner?.platform || 'darwin');
  const projectName = projectDir
    ? resolveWorkdirDisplayName(projectDir, {
        aliases: parsedAliases.aliases,
        platform: parsedAliases.platform,
        remoteHostId,
      })
    : null;
  const status = session?.status === 'archived' ? 'archived' : 'active';
  const now = Date.now();
  return {
    id: threadId,
    sessionId: parsed.sessionId,
    executorId: parsed.executorId,
    executorName: runner?.name ?? parsed.executorId.slice(0, 8),
    executorOnline: Boolean(runner?.online && runner?.remoteControlEnabled),
    title,
    preview: null,
    workingDir,
    projectDir,
    projectName,
    remoteHostId,
    agentKind: typeof session?.agentKind === 'string' ? session.agentKind : null,
    model: typeof session?.model === 'string' ? session.model : null,
    providerId:
      typeof session?.providerId === 'string' && session.providerId.trim()
        ? session.providerId.trim()
        : null,
    orcaRole:
      typeof session?.orcaRole === 'string' && session.orcaRole.trim()
        ? session.orcaRole.trim()
        : null,
    orcaLeadSessionId:
      typeof session?.orcaLeadSessionId === 'string' && session.orcaLeadSessionId.trim()
        ? session.orcaLeadSessionId.trim()
        : null,
    orcaRemoteLead: parseOrcaRemoteLead(session?.orcaRemoteLead),
    source: typeof session?.source === 'string' && session.source.trim() ? session.source.trim() : null,
    taskMove: parseThreadTaskMove(session?.taskMove),
    sideChatCreatedAt: sideChatCreatedAtOf(session),
    status,
    pinned: Boolean(session?.pinned),
    running: false,
    needsYou: false,
    waitingOn: 'none',
    pendingInteractionCount: 0,
    createdAt: parseMessageTimestamp(session?.createdAt) ?? now,
    updatedAt: parseMessageTimestamp(session?.updatedAt) ?? now,
  };
}

export function App() {
  const { t, tp, locale } = useI18n();
  const isMac = useMemo(detectIsMac, []);
  const [bootstrapped, setBootstrapped] = useState(false);
  const [auth, setAuth] = useState<AuthState | null>(null);
  const authScopeKey = auth?.authenticated
    ? `${auth.region}:${auth.user?.id ?? ''}:${auth.user?.orgId ?? ''}`
    : '';
  const threadDraftScope =
    auth?.authenticated && auth.user?.id ? `${auth.region}:${auth.user.id}` : '';
  const authScopeKeyRef = useRef(authScopeKey);
  authScopeKeyRef.current = authScopeKey;
  const authSessionGenRef = useRef(0);
  const [controller, setController] = useState<ControllerStatus | null>(null);
  const [rejoiningDevice, setRejoiningDevice] = useState(false);
  const [rejoinDeviceError, setRejoinDeviceError] = useState<string | null>(null);
  const rejoinDeviceBusyRef = useRef(false);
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
  const [credentialStorageMode, setCredentialStorageMode] = useState<string>('unknown');
  const [logs, setLogs] = useState<LogEntry[]>([]);

  const [route, setRoute] = useState<NaraRoute>(readCurrentRoute);
  const routeRef = useRef<NaraRoute>(route);
  routeRef.current = route;
  const [backgroundRoute, setBackgroundRoute] = useState<WorkspaceRoute>(() => {
    const initial = readCurrentRoute();
    const initialMeta =
      typeof window !== 'undefined' ? readOverlayHistoryMeta(window.history.state) : null;
    const restoredBg = initialMeta ? parseBackgroundWorkspaceUrl(initialMeta.backgroundUrl) : null;
    return resolveBackgroundWorkspaceRoute(initial, restoredBg);
  });
  const backgroundRouteRef = useRef<WorkspaceRoute>(backgroundRoute);
  backgroundRouteRef.current = backgroundRoute;

  const isOverlayOpen = isOverlayRoute(route);
  const navSection: NavSection =
    route.kind === 'buddy'
      ? 'buddy'
      : route.kind === 'automations'
        ? 'automations'
        : route.kind === 'projects'
          ? 'projects'
          : route.kind === 'status'
          ? 'status'
          : route.kind === 'settings'
            ? 'settings'
            : route.kind === 'usage'
              ? 'usage'
              : 'threads';
  const statusTab: StatusTab = route.kind === 'status' ? route.tab : 'devices';
  const settingsSection: SettingsSection = route.kind === 'settings' ? route.section : 'general';

  const isMobile = useIsMobileViewport();
  useMobileViewportLock();
  const [desktopSidebarOpen, setDesktopSidebarOpen] = useState(true);
  const [mobileDrawerOpen, setMobileDrawerOpen] = useState(() =>
    shouldAutoOpenMobileDrawer(readCurrentRoute()),
  );
  const [sidebarWidth, setSidebarWidth] = useState<number>(loadSidebarWidth);
  const [resizingSidebar, setResizingSidebar] = useState(false);
  const prevIsMobileRef = useRef<boolean>(isMobile);
  const touchStartRef = useRef<{ x: number; y: number } | null>(null);

  const sidebarOpen = isMobile ? mobileDrawerOpen : desktopSidebarOpen;
  const setSidebarOpen = useCallback(
    (next: boolean | ((prev: boolean) => boolean)) => {
      if (isMobile) {
        setMobileDrawerOpen(next);
      } else {
        setDesktopSidebarOpen(next);
      }
    },
    [isMobile],
  );

  // When resizing across the 767px breakpoint into mobile, avoid leaving the drawer stuck over active content.
  useEffect(() => {
    const prev = prevIsMobileRef.current;
    prevIsMobileRef.current = isMobile;
    if (!prev && isMobile) {
      setMobileDrawerOpen(shouldAutoOpenMobileDrawer(routeRef.current));
      setAccountOpen(false);
    }
  }, [isMobile]);

  const [searchOpen, setSearchOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');
  const [filter, setFilter] = useState<SidebarFilter>('all');
  const [filtersState, setFiltersState] = useState<{
    scope: string;
    filters: ThreadFiltersState;
  }>(() => ({
    scope: authScopeKey,
    filters: loadThreadFilters(authScopeKey),
  }));
  const filters =
    filtersState.scope === authScopeKey
      ? filtersState.filters
      : loadThreadFilters(authScopeKey);
  const filtersRef = useRef(filters);
  filtersRef.current = filters;
  const signingOutScopeRef = useRef<string | null>(null);
  const filterSessionGenRef = useRef<{
    scope: string;
    gens: ThreadFilterInvalidationGenerations;
  }>({
    scope: authScopeKey,
    gens: readThreadFilterInvalidationGenerations(authScopeKey),
  });
  if (filterSessionGenRef.current.scope !== authScopeKey) {
    filterSessionGenRef.current = {
      scope: authScopeKey,
      gens: readThreadFilterInvalidationGenerations(authScopeKey),
    };
  }
  const [statusMode, setStatusMode] = useState<'active' | 'archived'>(() =>
    route.kind === 'threads' ? route.statusMode : 'active',
  );
  const [limitPerRunner, setLimitPerRunner] = useState(80);

  const [threads, setThreads] = useState<UnifiedThread[]>([]);
  const [schedules, setSchedules] = useState<UnifiedSchedule[]>([]);
  const [schedulesLoading, setSchedulesLoading] = useState(false);
  const [schedulesSyncedOnce, setSchedulesSyncedOnce] = useState(false);
  const schedulesLiveSyncedRef = useRef(false);
  const [failedScheduleRunnerIds, setFailedScheduleRunnerIds] = useState<Set<string>>(() => new Set());
  const scheduleSyncTimerRef = useRef<number | null>(null);
  const schedulesInFlightRef = useRef(false);
  const schedulesRunIdRef = useRef(0);
  const schedulesActiveRunIdRef = useRef<number | null>(null);
  const pendingScheduleSyncAllRef = useRef(false);
  const pendingScheduleSyncDevicesRef = useRef<Set<string>>(new Set());
  const [buddies, setBuddies] = useState<BuddyProfile[]>([]);
  const [activeBuddyId, setActiveBuddyId] = useState<string | null>(() => {
    if (route.kind === 'buddy') return route.buddyId;
    const saved = localStorage.getItem(LAST_BUDDY_STORAGE_KEY);
    return saved && saved.trim() ? saved.trim() : null;
  });
  const [runners, setRunners] = useState<RunnerDevice[]>([]);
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
  const [dismissedAgentNetDevices, setDismissedAgentNetDevices] = useState<Set<string>>(() =>
    readDismissedAgentNetPromptDevices(authScopeKey),
  );
  useEffect(() => {
    setDismissedAgentNetDevices(readDismissedAgentNetPromptDevices(authScopeKey));
    if (!authScopeKey || typeof window === 'undefined') return;
    const onStorage = (event: StorageEvent) => {
      if (!isAgentNetPromptStorageEvent(event, authScopeKey)) return;
      setDismissedAgentNetDevices(readDismissedAgentNetPromptDevices(authScopeKey));
    };
    window.addEventListener('storage', onStorage);
    return () => window.removeEventListener('storage', onStorage);
  }, [authScopeKey]);
  const handleDismissAgentNetPrompt = useCallback(
    (deviceId: string) => {
      setDismissedAgentNetDevices((prev) =>
        dismissAgentNetPromptDevice(authScopeKeyRef.current, deviceId, prev),
      );
    },
    [],
  );
  const legacyTransportConfirmed = canConfirmLegacyDeviceLink(
    controller,
    runnersFresh && runnersDirectoryComplete,
  );
  const [liveOnlineDeviceIds, setLiveOnlineDeviceIds] = useState<Set<string>>(() => new Set());
  const [presenceCheck, setPresenceCheck] = useState(INITIAL_PRESENCE_CHECK);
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
    () => ({ runners: usageRunnersOf(runners), accountScope: accountUsageScope, connect: connectModelPickerUsage }),
    [runners, accountUsageScope],
  );
  const onlineEpochRef = useRef(0);
  const presenceEpochRef = useRef(0);
  const directoryEvidenceEpochRef = useRef(0);
  const recentPresenceByDeviceRef = useRef<Map<string, RecentPresenceSnapshot>>(new Map());
  const [syncDiag, setSyncDiag] = useState<SyncDiagnosticsState>(INITIAL_SYNC_DIAGNOSTICS);
  const [tabLeadership, setTabLeadership] = useState<'leader' | 'standby'>(() => api.getTabLeadership());
  const tabLeadershipRef = useRef<'leader' | 'standby'>(tabLeadership);
  tabLeadershipRef.current = tabLeadership;

  const [threadTabsByThread, setThreadTabsByThread] = useState<ThreadTabsMap>({});
  const threadTabsRef = useRef<ThreadTabsMap>(threadTabsByThread);
  threadTabsRef.current = threadTabsByThread;
  const [activeThreadId, setActiveThreadId] = useState<string | null>(null);
  const activeThreadRef = useRef<UnifiedThread | null>(null);
  const [deepLinkThread, setDeepLinkThread] = useState<UnifiedThread | null>(null);
  const deepLinkThreadRef = useRef<UnifiedThread | null>(deepLinkThread);
  deepLinkThreadRef.current = deepLinkThread;
  const [deepLinkUnavailableId, setDeepLinkUnavailableId] = useState<string | null>(null);
  const deepLinkInFlightRef = useRef<Set<string>>(new Set());
  const deepLinkCacheCheckedRef = useRef<Set<string>>(new Set());
  const deepLinkFailedKeyRef = useRef<Map<string, string>>(new Map());

  const [messages, setMessages] = useState<RawMessage[]>([]);
  const messagesRef = useRef<RawMessage[]>(messages);
  messagesRef.current = messages;
  const [hasMoreOlderMessages, setHasMoreOlderMessages] = useState(false);
  const hasMoreOlderRef = useRef(false);
  const [loadingOlderMessages, setLoadingOlderMessages] = useState(false);
  const loadingOlderThreadRef = useRef<string | null>(null);
  const olderLoadSeqRef = useRef(0);
  const olderSpinnerTimerRef = useRef<number | null>(null);
  const activeSessionClearedAtRef = useRef<number | null>(null);
  const captureScrollAnchorRef = useRef<(() => void) | null>(null);
  const registerScrollAnchorCapture = useCallback((fn: (() => void) | null) => {
    captureScrollAnchorRef.current = fn;
  }, []);
  const [pendingInteractions, setPendingInteractions] = useState<PendingInteractionEntry[]>([]);
  const [pendingInteractionsKnown, setPendingInteractionsKnown] = useState(false);
  const [inputProjection, setInputProjection] = useState<ThreadInputProjection | null>(null);
  const inputProjectionRef = useRef<ThreadInputProjection | null>(null);
  const [modelSwitchIntent, setModelSwitchIntent] = useState<ThreadModelSwitchIntent | null>(null);
  const modelSwitchIntentRef = useRef<ThreadModelSwitchIntent | null>(null);
  modelSwitchIntentRef.current = modelSwitchIntent;
  const modelSwitchIntentsByThreadRef = useRef<Map<string, ThreadModelSwitchIntent | null>>(new Map());
  const modelIntentRevisionRef = useRef(0);
  const sessionModelPatchRevRef = useRef<Map<string, number>>(new Map());
  const sessionModelFieldRevRef = useRef<Map<string, Map<string, number>>>(new Map());
  const [inTurn, setInTurn] = useState(false);
  const [liveModelRetry, setLiveModelRetry] = useState<{ threadId: string; progress: ModelRetryProgress } | null>(null);
  const [liveGeneration, setLiveGeneration] = useState<{ threadId: string; generation: LiveGeneration } | null>(null);
  const [awaitingTurnStart, setAwaitingTurnStart] = useState(false);
  const awaitingTurnStartRef = useRef(false);
  awaitingTurnStartRef.current = awaitingTurnStart;
  const awaitingTurnStartTimerRef = useRef<number | null>(null);

  const clearAwaitingTurnStart = useCallback(() => {
    if (awaitingTurnStartTimerRef.current !== null) {
      window.clearTimeout(awaitingTurnStartTimerRef.current);
      awaitingTurnStartTimerRef.current = null;
    }
    awaitingTurnStartRef.current = false;
    setAwaitingTurnStart(false);
  }, []);

  const clearOlderSpinnerTimer = useCallback(() => {
    if (olderSpinnerTimerRef.current !== null) {
      window.clearTimeout(olderSpinnerTimerRef.current);
      olderSpinnerTimerRef.current = null;
    }
  }, []);

  // Older pages live only in this component's message window; a remount reopens the recent one.
  const olderPagesLoadedRef = useRef(false);
  const resetOlderMessagesState = useCallback(
    (nextHasMore = false, nextClearedAt: number | null = null) => {
      clearOlderSpinnerTimer();
      olderPagesLoadedRef.current = false;
      olderLoadSeqRef.current += 1;
      loadingOlderThreadRef.current = null;
      hasMoreOlderRef.current = nextHasMore;
      activeSessionClearedAtRef.current = nextClearedAt;
      setHasMoreOlderMessages(nextHasMore);
      setLoadingOlderMessages(false);
    },
    [clearOlderSpinnerTimer],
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
    };
  }, []);

  const resetInputProjection = useCallback(() => {
    inputProjectionRef.current = null;
    setInputProjection(null);
    modelIntentRevisionRef.current += 1;
    modelSwitchIntentRef.current = null;
    setModelSwitchIntent(null);
    clearAwaitingTurnStart();
  }, [clearAwaitingTurnStart]);

  const sideChatCreatedAtByThreadRef = useRef(new Map<string, number>());
  const rememberSideChatCreatedAt = useCallback(
    (threadId: string, session: Record<string, unknown> | null | undefined): number | undefined => {
      const createdAt = sideChatCreatedAtOf(session);
      if (createdAt !== undefined) sideChatCreatedAtByThreadRef.current.set(threadId, createdAt);
      return createdAt;
    },
    [],
  );
  const applySessionModelFieldsToThread = useCallback(
    (
      targetThreadId: string,
      rawPatch: Record<string, unknown> | null | undefined,
      opts?: { authoritative?: boolean; readStartedAtRev?: number; freshRead?: true },
    ) => {
      if (!rawPatch || typeof rawPatch !== 'object') return;
      const patch: Record<string, unknown> =
        opts?.freshRead && !('taskMove' in rawPatch) ? { ...rawPatch, taskMove: null } : rawPatch;
      const modelFields = [
        'agentKind',
        'model',
        'providerId',
        'agentDeviceId',
        'effort',
        'fastMode',
        'permissionMode',
        'remoteHostId',
        'source',
        'taskMove',
      ] as const;
      const presentFields = modelFields.filter((field) => field in patch);
      const sideChatCreatedAt = rememberSideChatCreatedAt(targetThreadId, patch);
      if (presentFields.length === 0 && sideChatCreatedAt === undefined) return;

      let fieldRevs = sessionModelFieldRevRef.current.get(targetThreadId);
      if (opts?.authoritative) {
        const nextRev = (sessionModelPatchRevRef.current.get(targetThreadId) ?? 0) + 1;
        sessionModelPatchRevRef.current.set(targetThreadId, nextRev);
        if (!fieldRevs) {
          fieldRevs = new Map();
          sessionModelFieldRevRef.current.set(targetThreadId, fieldRevs);
        }
        for (const field of presentFields) {
          fieldRevs.set(field, nextRev);
        }
      }

      const canApplyField = (field: (typeof modelFields)[number]): boolean => {
        if (!(field in patch)) return false;
        if (opts?.readStartedAtRev === undefined || !fieldRevs) return true;
        return (fieldRevs.get(field) ?? 0) <= opts.readStartedAtRev;
      };

      const patchThread = (t: UnifiedThread): UnifiedThread => {
        if (t.id !== targetThreadId) return t;
        const next: UnifiedThread = { ...t };
        let changed = false;
        if (canApplyField('agentKind')) {
          const val =
            typeof patch.agentKind === 'string' && patch.agentKind.trim()
              ? patch.agentKind.trim()
              : null;
          if (next.agentKind !== val) {
            next.agentKind = val;
            changed = true;
          }
        }
        if (canApplyField('model')) {
          const val =
            typeof patch.model === 'string' && patch.model.trim() ? patch.model.trim() : null;
          if (next.model !== val) {
            next.model = val;
            changed = true;
          }
        }
        if (canApplyField('providerId')) {
          const val =
            typeof patch.providerId === 'string' && patch.providerId.trim()
              ? patch.providerId.trim()
              : null;
          if ((next.providerId ?? null) !== val) {
            next.providerId = val;
            changed = true;
          }
        }
        if (canApplyField('agentDeviceId')) {
          const val =
            typeof patch.agentDeviceId === 'string' && patch.agentDeviceId.trim()
              ? patch.agentDeviceId.trim()
              : null;
          if ((next.agentDeviceId ?? null) !== val) {
            next.agentDeviceId = val;
            changed = true;
          }
        }
        if (canApplyField('effort')) {
          const val =
            typeof patch.effort === 'string' && patch.effort.trim() ? patch.effort.trim() : null;
          if ((next.effort ?? null) !== val) {
            next.effort = val;
            changed = true;
          }
        }
        if (canApplyField('fastMode')) {
          const val =
            patch.fastMode === true || patch.fastMode === 'ultrafast' ? patch.fastMode : false;
          if ((next.fastMode ?? false) !== val) {
            next.fastMode = val;
            changed = true;
          }
        }
        if (canApplyField('permissionMode')) {
          const val =
            typeof patch.permissionMode === 'string' && patch.permissionMode.trim()
              ? patch.permissionMode.trim()
              : null;
          if ((next.permissionMode ?? null) !== val) {
            next.permissionMode = val;
            changed = true;
          }
        }
        if (canApplyField('remoteHostId')) {
          const val =
            typeof patch.remoteHostId === 'string' && patch.remoteHostId.trim()
              ? patch.remoteHostId.trim()
              : null;
          if ((next.remoteHostId ?? null) !== val) {
            next.remoteHostId = val;
            changed = true;
          }
        }
        if (canApplyField('source')) {
          const val =
            typeof patch.source === 'string' && patch.source.trim() ? patch.source.trim() : null;
          if ((next.source ?? null) !== val) {
            next.source = val;
            changed = true;
          }
        }
        if (canApplyField('taskMove')) {
          const val = parseThreadTaskMove(patch.taskMove);
          if (JSON.stringify(next.taskMove ?? null) !== JSON.stringify(val)) {
            next.taskMove = val;
            changed = true;
          }
        }
        if (sideChatCreatedAt !== undefined && next.sideChatCreatedAt !== sideChatCreatedAt) {
          next.sideChatCreatedAt = sideChatCreatedAt;
          changed = true;
        }
        return changed ? next : t;
      };
      // Synchronously update refs so queued model switches drained before React commits
      // never plan against a stale pre-switch snapshot.
      threadsRef.current = threadsRef.current.map((item) => patchThread(item));
      if (deepLinkThreadRef.current && deepLinkThreadRef.current.id === targetThreadId) {
        deepLinkThreadRef.current = patchThread(deepLinkThreadRef.current);
      }
      if (activeThreadRef.current && activeThreadRef.current.id === targetThreadId) {
        activeThreadRef.current = patchThread(activeThreadRef.current);
      }
      setThreads((prev) => {
        let anyChanged = false;
        const next = prev.map((item) => {
          const updated = patchThread(item);
          if (updated !== item) anyChanged = true;
          return updated;
        });
        return anyChanged ? next : prev;
      });
      setDeepLinkThread((prev) => (prev ? patchThread(prev) : prev));
    },
    [rememberSideChatCreatedAt],
  );

  const markInputProjectionTurnIdle = useCallback((targetThreadId: string) => {
    if (activeThreadIdRef.current !== targetThreadId) return;
    const cur = inputProjectionRef.current;
    if (!cur || cur.turnInProgress !== true) return;
    const next: ThreadInputProjection = { ...cur, turnInProgress: false };
    inputProjectionRef.current = next;
    setInputProjection(next);
  }, []);

  const applyInputProjection = useCallback(
    (targetThreadId: string, next: ThreadInputProjection | null): boolean => {
      if (activeThreadIdRef.current !== targetThreadId || !next) return false;
      if (!shouldAcceptInputProjection(inputProjectionRef.current, next)) return false;
      inputProjectionRef.current = next;
      setInputProjection(next);
      return true;
    },
    [],
  );
  const [streaming, setStreaming] = useState<StreamingState>(EMPTY_STREAMING);
  const [loadingMessages, setLoadingMessages] = useState(false);
  const [loadingStatusSwitch, setLoadingStatusSwitch] = useState(false);

  const [newThreadOpen, setNewThreadOpen] = useState(false);
  // The modal mounts on first open and, once its chunk has arrived, stays mounted like before.
  // Mounting it closed at startup would fetch the chunk during first paint; keeping it mounted
  // after it was closed mid-load would let a failed fetch interrupt whatever the user moved on to.
  const [newThreadModalMounted, setNewThreadModalMounted] = useState(false);
  if (newThreadOpen && !newThreadModalMounted) {
    setNewThreadModalMounted(true);
  } else if (!newThreadOpen && newThreadModalMounted && !NewThreadModal.isLoaded()) {
    setNewThreadModalMounted(false);
  }
  const [newThreadExecutorId, setNewThreadExecutorId] = useState<string | null>(null);
  const [newThreadWorkingDir, setNewThreadWorkingDir] = useState<string | null>(null);
  const [newThreadRestoreDraft, setNewThreadRestoreDraft] = useState<NewThreadDraftRestore | null>(null);
  const restoreDraftNonceRef = useRef(1);
  const [accountOpen, setAccountOpen] = useState(false);
  const [signingOut, setSigningOut] = useState(false);
  const accountMenuRef = useRef<HTMLDivElement | null>(null);
  const accountTriggerRef = useRef<HTMLButtonElement | null>(null);
  const mobileAccountTriggerRef = useRef<HTMLButtonElement | null>(null);
  const mobileDrawerRef = useRef<HTMLDivElement | null>(null);
  const lastFocusedBeforeDrawerRef = useRef<HTMLElement | null>(null);
  const prevMobileDrawerOpenRef = useRef<boolean>(mobileDrawerOpen);
  const prevAccountOpenRef = useRef<boolean>(false);
  const [theme, setTheme] = useState<ThemeMode>(() => readThemeMode());
  const themeRef = useRef(theme);
  themeRef.current = theme;
  const [palette, setPalette] = useState<ColorPaletteId>(() => readColorPalette());
  const [textSize, setTextSize] = useState<TextSize>(() => readTextSize());
  const [colorBlind, setColorBlind] = useState<boolean>(() => readColorBlind());
  const [pwaEnv, setPwaEnv] = useState<PwaEnvironment>(() => detectPwaEnvironment());
  const [hasInstallPrompt, setHasInstallPrompt] = useState<boolean>(() => Boolean(getDeferredInstallPrompt()));
  const [notificationsEnabled, setNotificationsEnabled] = useState<boolean>(() => readNotificationsEnabled());
  const [diagnosticsStatus, setDiagnosticsStatus] = useState<DiagnosticsReporterStatus>(() =>
    diagnosticsReporter.getStatus(),
  );
  const lastControllerIssueSigRef = useRef<string | null>(null);
  const [notificationCapability, setNotificationCapability] = useState<NotificationCapability>(() =>
    getNotificationCapability(detectPwaEnvironment()),
  );
  const notificationsEnabledRef = useRef(notificationsEnabled);
  notificationsEnabledRef.current = notificationsEnabled;
  const notificationCapabilityRef = useRef(notificationCapability);
  notificationCapabilityRef.current = notificationCapability;
  const notificationTrackerRef = useRef<ThreadNotificationTracker>(new ThreadNotificationTracker());
  const activeAttentionThreadIdsRef = useRef<Set<string>>(new Set());
  const [activeAttentionCount, setActiveAttentionCount] = useState(0);
  const orcaRosterWorkerThreadIdsRef = useRef<ReadonlySet<string>>(new Set());
  const tRef = useRef(t);
  tRef.current = t;
  const [shortcutOverrides, setShortcutOverrides] = useState<ShortcutOverrides>(loadShortcutOverrides);
  const shortcutBindings = useMemo(() => resolveShortcutBindings(shortcutOverrides), [shortcutOverrides]);
  const [sendMode, setSendMode] = useState<ComposerSendMode>(loadComposerSendMode);
  const [defaultPermissionMode, setDefaultPermissionMode] = useState<DefaultPermissionMode>(
    DEFAULT_PERMISSION_MODE,
  );
  const isRecordingShortcutRef = useRef(false);

  // Version update prompt & opt-in guarded auto-reload
  const [versionUpdate, setVersionUpdate] = useState<VersionUpdateState>(() => ({
    currentVersion: getCurrentBuildVersion(),
    latestVersion: null,
    updateAvailable: false,
    noticeVisible: false,
    updating: false,
    prewarmed: false,
    lastCheckedAt: null,
    autoReloadEnabled: readAutoReloadOnUpdate(
      typeof window !== 'undefined' ? window.localStorage : null,
    ),
  }));
  const versionControllerRef = useRef<VersionUpdateController | null>(null);
  // Bumped when a deploy shipped new content without new bundles, so announcements are re-read.
  const [announcementsReloadTick, setAnnouncementsReloadTick] = useState(0);

  // Unread release announcements stack & lightweight reader modal (keyed by locale so stale copy never mixes on switch)
  const [announcementsByLocale, setAnnouncementsByLocale] = useState<
    Partial<Record<SupportedLocale, NaraAnnouncement[]>>
  >({});
  const allAnnouncements = useMemo(
    () => announcementsByLocale[locale] ?? [],
    [announcementsByLocale, locale],
  );
  const [seenAnnouncementSlugs, setSeenAnnouncementSlugs] = useState<Set<string>>(() =>
    loadSeenAnnouncementSlugs(typeof window !== 'undefined' ? window.localStorage : null),
  );
  const [activeAnnouncementSlug, setActiveAnnouncementSlug] = useState<string | null>(null);
  const activeAnnouncement = useMemo(
    () =>
      activeAnnouncementSlug
        ? (allAnnouncements.find((item) => item.slug === activeAnnouncementSlug) ?? null)
        : null,
    [activeAnnouncementSlug, allAnnouncements],
  );
  const newThreadOpenRef = useRef(newThreadOpen);
  newThreadOpenRef.current = newThreadOpen;
  const newThreadDraftBusyRef = useRef(false);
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
      // Broadcast only the per-thread delta so concurrent creations in two windows merge cleanly.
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
  const prevAuthScopeKeyRef = useRef<string>(authScopeKey);
  useEffect(() => {
    const prevScope = prevAuthScopeKeyRef.current;
    prevAuthScopeKeyRef.current = authScopeKey;
    syncTagCatalogAuthScope(authScopeKey);
    const nextPending = authScopeKey ? api.peekPendingCreations() : {};
    pendingCreationsRef.current = nextPending;
    setPendingCreationsById(nextPending);
    notificationTrackerRef.current.clear();
    activeAttentionThreadIdsRef.current.clear();
    setActiveAttentionCount(0);
    // Always drop synthesized deep-link fallback state on any account/region boundary change
    // so cached task metadata from a prior account can never leak into a newly signed-in account.
    if (prevScope !== authScopeKey) {
      clearAllInteractionDrafts();
      setThreadContextMenu(null);
      setThreadModal(null);
      setRenamingThreadId(null);
      deepLinkThreadRef.current = null;
      setDeepLinkThread(null);
      setDeepLinkUnavailableId(null);
      deepLinkInFlightRef.current.clear();
      deepLinkFailedKeyRef.current.clear();
      deepLinkCacheCheckedRef.current.clear();
      sideChatCreatedAtByThreadRef.current.clear();
    }
    // Only retire shared SW notifications when an established signed-in account is actually left.
    if (prevScope && prevScope !== authScopeKey) {
      void closeAllNotifications();
      updateAppBadge(0);
    }
  }, [authScopeKey]);
  const activeAnnouncementRef = useRef(activeAnnouncement);
  activeAnnouncementRef.current = activeAnnouncement;
  const inTurnRef = useRef(inTurn);
  inTurnRef.current = inTurn;
  const streamingRef = useRef(streaming);
  streamingRef.current = streaming;
  const pendingInteractionsRef = useRef(pendingInteractions);
  const [liveInteractionIds] = useState(() => new LiveInteractionIds());
  pendingInteractionsRef.current = pendingInteractions;
  const syncStatusKnownRef = useRef(false);
  syncStatusKnownRef.current = syncDiag.lastThreadsSyncAt !== null && !loadingStatusSwitch;

  const updateThreadTabs = useCallback(
    (threadId: string, updater: (prev: ThreadTabsMap) => ThreadTabsMap) => {
      const prev = threadTabsRef.current;
      const next = updater(prev);
      if (next === prev) return next;
      threadTabsRef.current = next;
      setThreadTabsByThread(next);
      const scope = authScopeKeyRef.current;
      if (scope) {
        persistThreadTabsEntry(scope, threadId, next[threadId]);
      }
      return next;
    },
    [],
  );

  const navigate = useCallback(
    (
      requested: NaraRoute,
      replace = false,
      opts?: { preserveHash?: boolean; hash?: string; exactLine?: boolean },
    ) => {
      const next = opts?.exactLine ? requested : withRememberedFileLine(requested, threadTabsRef.current);
      const prevRoute = routeRef.current;
      routeRef.current = next;
      let effectiveReplace = replace;
      let historyState: NaraHistoryState | null | undefined;
      if (isWorkspaceRoute(next)) {
        backgroundRouteRef.current = next;
        setBackgroundRoute((prev) => (routesEqual(prev, next) ? prev : next));
        historyState = null;
      } else if (isOverlayRoute(next)) {
        const existingMeta =
          typeof window !== 'undefined' ? readOverlayHistoryMeta(window.history.state) : null;
        const alreadyInOverlay = isOverlayRoute(prevRoute);
        // Keep one history entry per overlay session so switching tabs/sections updates the
        // shareable URL without stacking Back steps, and persist the backdrop route on the entry.
        if (alreadyInOverlay) {
          effectiveReplace = true;
        }
        const openedInApp = alreadyInOverlay
          ? existingMeta?.openedInApp ?? false
          : isWorkspaceRoute(prevRoute);
        const search = typeof window !== 'undefined' ? window.location.search : '';
        const backgroundUrl =
          alreadyInOverlay && existingMeta?.backgroundUrl
            ? existingMeta.backgroundUrl
            : formatNaraUrl(backgroundRouteRef.current, search);
        historyState = { naraOverlay: { openedInApp, backgroundUrl } };
      }
      deepLinkFailedKeyRef.current.clear();
      deepLinkCacheCheckedRef.current.clear();
      setRoute((prev) => (routesEqual(prev, next) ? prev : next));
      writeRouteToHistory(next, effectiveReplace, historyState, opts);
    },
    [],
  );

  const closeOverlayPanel = useCallback(() => {
    if (!isOverlayRoute(routeRef.current)) return;
    const meta =
      typeof window !== 'undefined' ? readOverlayHistoryMeta(window.history.state) : null;
    if (meta?.openedInApp && typeof window !== 'undefined' && window.history.length > 1) {
      window.history.back();
      return;
    }
    navigate(backgroundRouteRef.current, true);
  }, [navigate]);

  const syncActiveThreadTabInUrl = useCallback(
    (threadId: string, nextTabId: string, replace = false) => {
      const cur = routeRef.current;
      const tabId = nextTabId !== THREAD_CHAT_TAB_ID ? nextTabId : undefined;
      if (cur.kind === 'threads' && cur.threadId === threadId) {
        navigate(
          {
            kind: 'threads',
            statusMode: cur.statusMode,
            threadId: cur.threadId,
            ...(tabId ? { tabId } : {}),
          },
          replace,
        );
      } else if (cur.kind === 'buddy' && (!cur.threadId || cur.threadId === threadId)) {
        navigate(
          {
            kind: 'buddy',
            buddyId: cur.buddyId,
            threadId,
            ...(tabId ? { tabId } : {}),
          },
          replace,
        );
      }
    },
    [navigate],
  );

  useEffect(() => {
    const loaded = authScopeKey ? loadThreadTabsMap(authScopeKey) : {};
    threadTabsRef.current = loaded;
    setThreadTabsByThread(loaded);
  }, [authScopeKey]);

  const handleChangeSendMode = useCallback((next: ComposerSendMode) => {
    setSendMode(next);
    saveComposerSendMode(next);
  }, []);

  useEffect(() => {
    setDefaultPermissionMode(loadDefaultPermissionMode(authScopeKey));
  }, [authScopeKey]);

  useEffect(() => {
    const loaded = loadThreadFilters(authScopeKey);
    setFiltersState((prev) =>
      prev.scope === authScopeKey && areThreadFiltersEqual(prev.filters, loaded)
        ? prev
        : { scope: authScopeKey, filters: loaded },
    );
  }, [authScopeKey]);

  const handleChangeDefaultPermissionMode = useCallback(
    (next: DefaultPermissionMode) => {
      setDefaultPermissionMode(next);
      saveDefaultPermissionMode(authScopeKey, next);
    },
    [authScopeKey],
  );

  useEffect(() => {
    const permKey = defaultPermissionModeStorageKey(authScopeKey);
    const onStorage = (event: StorageEvent) => {
      if (event.key === null || event.key === SEND_MODE_STORAGE_KEY) {
        setSendMode(isComposerSendMode(event.newValue) ? event.newValue : loadComposerSendMode());
      }
      if (permKey && (event.key === null || event.key === permKey)) {
        setDefaultPermissionMode(
          event.key === permKey
            ? normalizeDefaultPermissionMode(event.newValue)
            : loadDefaultPermissionMode(authScopeKey),
        );
      }
    };
    window.addEventListener('storage', onStorage);
    return () => window.removeEventListener('storage', onStorage);
  }, [authScopeKey]);

  const handleUpdateShortcut = useCallback((actionId: ShortcutActionId, combo: string) => {
    setShortcutOverrides((prev) => {
      const next: ShortcutOverrides = { ...prev, [actionId]: combo };
      saveShortcutOverrides(next);
      return next;
    });
  }, []);

  const handleResetShortcut = useCallback((actionId: ShortcutActionId) => {
    setShortcutOverrides((prev) => {
      const next: ShortcutOverrides = { ...prev };
      delete next[actionId];
      saveShortcutOverrides(next);
      return next;
    });
  }, []);

  const handleResetAllShortcuts = useCallback(() => {
    setShortcutOverrides({});
    saveShortcutOverrides({});
  }, []);

  const handleRecordingChange = useCallback((recording: boolean) => {
    isRecordingShortcutRef.current = recording;
  }, []);

  const activeThreadIdRef = useRef<string | null>(null);
  activeThreadIdRef.current = activeThreadId;
  const threadsRef = useRef<UnifiedThread[]>(threads);
  threadsRef.current = threads;
  const buddiesRef = useRef<BuddyProfile[]>(buddies);
  buddiesRef.current = buddies;
  const authRef = useRef<AuthState | null>(auth);
  authRef.current = auth;
  const liveStreamRevisionRef = useRef<number>(0);
  // Plan rewrites of the running turn, kept so a history read that started before one of them
  // cannot put the older plan back.
  const livePlanRewritesRef = useRef<LivePlanRewrite[]>([]);
  const statusModeRef = useRef<'active' | 'archived'>(statusMode);
  statusModeRef.current = statusMode;
  const [unsentRetryTracker] = useState(createUnsentRetryTracker);
  const settleRetainedCreation = useCallback(
    (threadId: string, pending: PendingThreadCreation) => {
      updatePendingCreations((prev) => {
        if (prev[threadId] !== pending) return prev;
        const next = { ...prev };
        delete next[threadId];
        return next;
      });
      if (statusModeRef.current === 'active') {
        setThreads((prev) => {
          if (prev.some((item) => item.id === threadId)) return prev;
          const next = [{ ...pending.optimisticThread, running: false }, ...prev];
          threadsRef.current = next;
          return next;
        });
      }
    },
    [updatePendingCreations],
  );

  useEffect(() => {
    if (!activeThreadId || !inputProjection?.unsentInputs?.length) return;
    const retained = new Set(inputProjection.unsentInputs.map((entry) => entry.item.clientId));
    const withoutPlaceholders = messagesRef.current.filter(
      (m) => Boolean(m.id) || !m.clientId || !retained.has(m.clientId),
    );
    if (withoutPlaceholders.length !== messagesRef.current.length) {
      messagesRef.current = withoutPlaceholders;
      setMessages(withoutPlaceholders);
    }
    const pending = pendingCreationsById[activeThreadId];
    if (pending && retained.has(pending.clientId)) settleRetainedCreation(activeThreadId, pending);
  }, [activeThreadId, inputProjection, pendingCreationsById, settleRetainedCreation]);
  const limitPerRunnerRef = useRef<number>(limitPerRunner);
  limitPerRunnerRef.current = limitPerRunner;
  const diagSeqRef = useRef<number>(1);
  const threadsSyncSeqRef = useRef<number>(0);
  const heartbeatBackoffRef = useRef<HeartbeatBackoffState>(createHeartbeatBackoffState());
  const messageLoadSeqRef = useRef<number>(0);
  const threadOpenEpochRef = useRef<number>(0);
  const threadFreshRevisionRef = useRef<number>(0);
  const liveSyncedStatusesRef = useRef<Set<'active' | 'archived'>>(new Set());
  const cleanSyncedStatusesRef = useRef<Set<'active' | 'archived'>>(new Set());
  const syncSchedulerRef = useRef<CoalescedSyncScheduler | null>(null);
  const needsThreadResubscribeRef = useRef<boolean>(false);
  const pendingSubscribeThreadIdRef = useRef<string | null>(null);
  const subscribedThreadIdRef = useRef<string | null>(null);
  const controllerStatusRef = useRef<string | null>(null);
  controllerStatusRef.current = controller?.status ?? null;

  // Close Account menu on outside pointer down or Escape
  useEffect(() => {
    if (!accountOpen) return;
    const onPointerDown = (e: PointerEvent) => {
      const target = e.target as Node;
      if (
        accountMenuRef.current?.contains(target) ||
        accountTriggerRef.current?.contains(target) ||
        mobileAccountTriggerRef.current?.contains(target)
      ) {
        return;
      }
      setAccountOpen(false);
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (isImeComposing(e)) return;
      if (
        e.key === 'Escape' &&
        !e.defaultPrevented &&
        !newThreadOpenRef.current &&
        activeAnnouncementRef.current === null &&
        !isOverlayRoute(routeRef.current)
      ) {
        e.preventDefault();
        e.stopPropagation();
        setAccountOpen(false);
      }
    };
    window.addEventListener('pointerdown', onPointerDown);
    document.addEventListener('keydown', onKeyDown, true);
    return () => {
      window.removeEventListener('pointerdown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown, true);
    };
  }, [accountOpen]);

  // Keep mobile account menu closed when the drawer closes
  useEffect(() => {
    if (isMobile && !mobileDrawerOpen) {
      setAccountOpen(false);
    }
  }, [isMobile, mobileDrawerOpen]);

  // Manage keyboard focus handoff when opening/closing the account menu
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
    if (wasOpen && (!isMobile || mobileDrawerOpen)) {
      const trigger = isMobile ? mobileAccountTriggerRef.current : accountTriggerRef.current;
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
  }, [accountOpen, isMobile, mobileDrawerOpen]);

  // Close mobile drawer on Escape (when no higher-layer modal/menu/search is active)
  useEffect(() => {
    if (!isMobile || !mobileDrawerOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (isImeComposing(e)) return;
      if (e.key !== 'Escape' || e.defaultPrevented) return;
      if (newThreadOpen || accountOpen || activeAnnouncement !== null || isOverlayOpen) return;
      if (searchOpen) {
        setSearchQuery('');
        setSearchOpen(false);
        return;
      }
      setMobileDrawerOpen(false);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [isMobile, mobileDrawerOpen, newThreadOpen, accountOpen, activeAnnouncement, isOverlayOpen, searchOpen]);

  // Move keyboard focus into the mobile drawer whenever it is mounted & open, and restore on close
  useEffect(() => {
    const wasOpen = prevMobileDrawerOpenRef.current;
    prevMobileDrawerOpenRef.current = mobileDrawerOpen;
    if (!isMobile || !auth?.authenticated) return;

    if (mobileDrawerOpen) {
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
      if (prev && prev.isConnected && activeAnnouncementRef.current === null && !newThreadOpenRef.current) {
        window.requestAnimationFrame(() => {
          if (activeAnnouncementRef.current === null && !newThreadOpenRef.current && prev.isConnected) {
            prev.focus();
          }
        });
      }
    }
  }, [isMobile, mobileDrawerOpen, auth?.authenticated]);

  const startSidebarResize = useCallback(
    (e: ReactPointerEvent<HTMLDivElement>) => {
      if (isMobile) return;
      e.preventDefault();
      const startX = e.clientX;
      const startWidth = sidebarWidth;
      let latestWidth = startWidth;
      setResizingSidebar(true);

      const onMove = (ev: PointerEvent) => {
        latestWidth = clampSidebarWidth(startWidth + (ev.clientX - startX));
        setSidebarWidth(latestWidth);
      };
      const onUp = () => {
        setResizingSidebar(false);
        saveSidebarWidth(latestWidth);
        window.removeEventListener('pointermove', onMove);
        window.removeEventListener('pointerup', onUp);
        window.removeEventListener('pointercancel', onUp);
      };
      window.addEventListener('pointermove', onMove);
      window.addEventListener('pointerup', onUp);
      window.addEventListener('pointercancel', onUp);
    },
    [isMobile, sidebarWidth],
  );

  const resetSidebarWidth = useCallback(() => {
    setSidebarWidth(SIDEBAR_DEFAULT_WIDTH);
    saveSidebarWidth(SIDEBAR_DEFAULT_WIDTH);
  }, []);

  const handleSidebarResizerKeyDown = useCallback(
    (e: ReactKeyboardEvent<HTMLDivElement>) => {
      if (isMobile) return;
      const next = computeNextSidebarWidthForKey(sidebarWidth, e.key, e.shiftKey);
      if (next === null) return;
      e.preventDefault();
      setSidebarWidth(next);
      saveSidebarWidth(next);
    },
    [isMobile, sidebarWidth],
  );

  const handleShellTouchStart = useCallback(
    (e: ReactTouchEvent<HTMLDivElement>) => {
      if (
        !isMobile ||
        newThreadOpen ||
        accountOpen ||
        activeAnnouncement !== null ||
        isOverlayOpen ||
        e.touches.length !== 1 ||
        isInsideHorizontalScroller(e.target, e.currentTarget)
      ) {
        touchStartRef.current = null;
        return;
      }
      const touch = e.touches[0]!;
      touchStartRef.current = { x: touch.clientX, y: touch.clientY };
    },
    [isMobile, newThreadOpen, accountOpen, activeAnnouncement, isOverlayOpen],
  );

  const handleShellTouchEnd = useCallback(
    (e: ReactTouchEvent<HTMLDivElement>) => {
      const start = touchStartRef.current;
      touchStartRef.current = null;
      if (!isMobile || !start || e.changedTouches.length === 0) return;
      const touch = e.changedTouches[0]!;
      const action = classifyDrawerSwipe({
        startX: start.x,
        startY: start.y,
        endX: touch.clientX,
        endY: touch.clientY,
        drawerOpen: mobileDrawerOpen,
      });
      if (action === 'open') {
        setMobileDrawerOpen(true);
      } else if (action === 'close') {
        setMobileDrawerOpen(false);
      }
    },
    [isMobile, mobileDrawerOpen],
  );

  const handleFiltersChange = useCallback(
    (next: ThreadFiltersState, patch?: Partial<ThreadFiltersState>) => {
      const effectivePatch = patch ?? diffThreadFilters(filtersRef.current, next);
      const storageScope =
        signingOutScopeRef.current && signingOutScopeRef.current === authScopeKey
          ? null
          : authScopeKey;
      saveThreadFiltersPatch(
        effectivePatch,
        storageScope,
        undefined,
        storageScope ? filterSessionGenRef.current.gens : undefined,
      );
      setFiltersState((prev) => {
        const base = prev.scope === authScopeKey ? prev.filters : loadThreadFilters(authScopeKey);
        const updated = { ...base, ...effectivePatch };
        return prev.scope === authScopeKey && areThreadFiltersEqual(prev.filters, updated)
          ? prev
          : { scope: authScopeKey, filters: updated };
      });
    },
    [authScopeKey],
  );

  const handleThemeChange = useCallback((next: ThemeMode) => {
    setTheme(next);
    persistThemeMode(next);
  }, []);

  const handlePaletteChange = useCallback((next: ColorPaletteId) => {
    setPalette(next);
    persistColorPalette(next);
  }, []);

  const handleTextSizeChange = useCallback((next: TextSize) => {
    setTextSize(next);
    persistTextSize(next);
  }, []);

  const handleColorBlindChange = useCallback((next: boolean) => {
    setColorBlind(next);
    persistColorBlind(next);
  }, []);

  useEffect(() => {
    const root = document.documentElement;
    if (theme === 'system') {
      root.removeAttribute('data-theme');
    } else {
      root.setAttribute('data-theme', theme);
    }
    const pal = getColorPalette(palette);
    syncThemeColorMeta(theme, {
      light: isMobile ? pal.lightSurface : pal.lightShell,
      dark: isMobile ? pal.darkSurface : pal.darkShell,
    });
  }, [theme, palette, isMobile]);

  useEffect(() => {
    applyPaletteToRoot(document.documentElement, palette);
  }, [palette]);

  useEffect(() => {
    applyAppleDeviceToRoot(document.documentElement, isMac);
  }, [isMac]);

  useEffect(() => {
    applyTextSizeToRoot(document.documentElement, textSize);
  }, [textSize]);

  useEffect(() => {
    applyColorBlindToRoot(document.documentElement, colorBlind);
  }, [colorBlind]);

  useEffect(() => {
    const onStorage = (e: StorageEvent) => {
      if (e.key === null || e.key === THEME_STORAGE_KEY) {
        setTheme(readThemeMode());
      }
      if (e.key === null || e.key === PALETTE_STORAGE_KEY) {
        setPalette(readColorPalette());
      }
      if (e.key === null || e.key === TEXT_SIZE_STORAGE_KEY) {
        setTextSize(readTextSize());
      }
      if (e.key === null || e.key === COLOR_BLIND_STORAGE_KEY) {
        setColorBlind(readColorBlind());
      }
    };
    window.addEventListener('storage', onStorage);
    return () => window.removeEventListener('storage', onStorage);
  }, []);

  // The thread whose chat the route puts in the main pane, shown or not.
  const getRouteChatThreadId = useCallback((): string | null => {
    const cur = routeRef.current;
    let candidateId: string | null = null;
    if (cur.kind === 'threads') {
      if (cur.tabId && cur.tabId !== THREAD_CHAT_TAB_ID) return null;
      candidateId = cur.threadId ?? null;
    } else if (cur.kind === 'buddy') {
      if (cur.tabId && cur.tabId !== THREAD_CHAT_TAB_ID) return null;
      candidateId = cur.threadId ?? activeThreadIdRef.current ?? null;
    }
    if (!candidateId) return null;
    const tabsEntry = threadTabsRef.current[candidateId];
    if (tabsEntry && tabsEntry.activeTabId !== THREAD_CHAT_TAB_ID) return null;
    return candidateId;
  }, []);
  // Updated later in render: the Lead whose Worker is shown in its place, and that Worker's thread.
  const orcaWorkerViewRef = useRef<{ leadThreadId: string; workerThreadId: string | null } | null>(
    null,
  );
  // The conversation on screen. With a Worker shown in place of its Lead that is the Worker:
  // the Lead stays mounted underneath but is not being read.
  const getViewedThreadId = useCallback((): string | null => {
    const workerView = orcaWorkerViewRef.current;
    const cur = routeRef.current;
    if (workerView && (cur.kind === 'threads' || cur.kind === 'buddy')) {
      // The Worker covers the Lead whichever of the Lead's tabs is open underneath.
      const routeThreadId =
        cur.threadId ?? (cur.kind === 'buddy' ? activeThreadIdRef.current : null);
      if (routeThreadId === workerView.leadThreadId) return workerView.workerThreadId;
    }
    return getRouteChatThreadId();
  }, [getRouteChatThreadId]);

  const syncActiveAttentionSnapshot = useCallback(
    (items: readonly UnifiedThread[], buddyList?: readonly BuddyProfile[]) => {
      const next = new Set<string>();
      for (const item of items) {
        if (!item.isBuddyThread && item.needsYou) {
          next.add(item.id);
        }
      }
      for (const buddy of buddyList ?? buddiesRef.current) {
        if (buddy.needsYou) {
          next.add(buddy.canonicalThreadId ?? `buddy:${buddy.id}`);
        }
      }
      activeAttentionThreadIdsRef.current = next;
      setActiveAttentionCount(next.size);
    },
    [],
  );

  const setThreadActiveAttention = useCallback((threadKey: string, needsAttention: boolean) => {
    const set = activeAttentionThreadIdsRef.current;
    const had = set.has(threadKey);
    if (needsAttention && !had) {
      set.add(threadKey);
      setActiveAttentionCount(set.size);
    } else if (!needsAttention && had) {
      set.delete(threadKey);
      setActiveAttentionCount(set.size);
    }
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
        // Ignore malformed notification URLs
      }
      if (payload.threadId) {
        void closeThreadNotifications(payload.threadId);
      }
    },
    [navigate],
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
      const currentScope = authScopeKeyRef.current;
      const projectFilterKey = threadProjectFilterStorageKey(currentScope);
      if (
        event.key === null ||
        event.key === TIME_RANGE_STORAGE_KEY ||
        event.key === WAITING_ON_STORAGE_KEY ||
        event.key === GROUP_BY_PROJECT_STORAGE_KEY ||
        (projectFilterKey !== null && event.key === projectFilterKey)
      ) {
        setFiltersState((prev) => {
          const base = prev.scope === currentScope ? prev.filters : loadThreadFilters(currentScope);
          const nextFilters = applyThreadFilterStorageEvent(
            base,
            event.key,
            currentScope,
          );
          if (!nextFilters) return prev;
          return prev.scope === currentScope && areThreadFiltersEqual(prev.filters, nextFilters)
            ? prev
            : { scope: currentScope, filters: nextFilters };
        });
      }
      if (event.key === NOTIFICATIONS_ENABLED_KEY) {
        setNotificationsEnabled(readNotificationsEnabled());
      } else if (event.key === 'nara_theme') {
        const nextTheme = event.newValue;
        setTheme(nextTheme === 'light' || nextTheme === 'dark' ? nextTheme : 'system');
      } else if (event.key === 'nara_shortcuts_v1') {
        setShortcutOverrides(loadShortcutOverrides());
      } else if (event.key === 'nara_sidebar_width') {
        setSidebarWidth(loadSidebarWidth());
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
    const viewedId = getViewedThreadId();
    if (viewedId && typeof document !== 'undefined' && document.visibilityState === 'visible') {
      void closeThreadNotifications(viewedId);
    }
  }, [route, activeThreadId, threadTabsByThread, getViewedThreadId]);

  // Read receipt: tell the executing device the user saw this thread, so its unread state clears.
  const readReceiptGateRef = useRef(new ReadReceiptGate());
  const [readReceiptTick, setReadReceiptTick] = useState(0);
  // Thread whose on-screen history came from the runner, not only from the local cache.
  const [freshHistoryThreadId, setFreshHistoryThreadId] = useState<string | null>(null);
  const [freshHistoryRev, setFreshHistoryRev] = useState(0);
  const historyLoadsInFlightRef = useRef(new Map<string, number>());
  const pendingHistoryRefreshRef = useRef<{ threadId: string; reason: string } | null>(null);
  useEffect(() => {
    if (
      pendingHistoryRefreshRef.current &&
      pendingHistoryRefreshRef.current.threadId !== activeThreadId
    ) {
      pendingHistoryRefreshRef.current = null;
    }
  }, [activeThreadId]);
  const loadMessagesForThreadRef = useRef<
    | ((
        threadId: string,
        reason?: string,
        opts?: { silent?: boolean; forceReplace?: boolean },
      ) => Promise<void>)
    | null
  >(null);
  const [historyLoadsRev, setHistoryLoadsRev] = useState(0);
  const [workDetailsInvalidationRev, setWorkDetailsInvalidationRev] = useState(0);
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
  const hasRenderedMessages = useMemo(() => {
    if (messages.length === 0) return false;
    const viewed = activeThreadId
      ? (threads.find((t) => t.id === activeThreadId) ??
        (deepLinkThread?.id === activeThreadId ? deepLinkThread : null) ??
        { id: activeThreadId })
      : null;
    return hasMessageAfterBoundary(
      messages,
      sideChatHistoryBoundary(viewed, sideChatCreatedAtByThreadRef.current),
    );
  }, [messages, activeThreadId, threads, deepLinkThread]);
  // A drawer, modal or overlay on top of the chat means the user is not reading it.
  const chatCovered =
    (isMobile && mobileDrawerOpen) ||
    newThreadOpen ||
    accountOpen ||
    activeAnnouncement !== null ||
    isOverlayOpen ||
    searchOpen;
  const chatCoveredRef = useRef(chatCovered);
  chatCoveredRef.current = chatCovered;
  // Updated later in render once the Worker view / Orca modal state are computed.
  const leadPaneHiddenByCollabRef = useRef(false);
  // Complete deferred scroll handover after a Thin Shell UI hot-swap once the transcript
  // finishes hydrating messages (in case hydration took longer than initial rAF frames).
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

  useEffect(() => {
    const gate = readReceiptGateRef.current;
    // The Lead's visit carries on under a Worker's conversation; being hidden holds its receipt back.
    const viewedId = getRouteChatThreadId();
    // Scrolled up or covered by the mobile drawer / a Worker's conversation, the latest reply is not what the user sees.
    const scroller =
      document.querySelector<HTMLElement>('.nara-thread-primary-pane .nara-thread-scroll') ??
      document.querySelector<HTMLElement>('.nara-thread-scroll');
    const isTailVisible = () =>
      !chatCoveredRef.current &&
      !leadPaneHiddenByCollabRef.current &&
      scroller !== null &&
      scroller.clientHeight > 0 &&
      scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight <= READ_RECEIPT_TAIL_SLACK_PX;
    const tailVisible = isTailVisible();
    const unattendedSwap = isUnattendedSwapPending();
    const threadId = gate.next({
      threadId: viewedId,
      visible: document.visibilityState === 'visible' && !unattendedSwap,
      focused: document.hasFocus(),
      contentReady:
        viewedId !== null &&
        viewedId === activeThreadId &&
        viewedId === freshHistoryThreadId &&
        hasRenderedMessages &&
        !loadingMessages &&
        !historyLoadsInFlightRef.current.has(viewedId) &&
        tailVisible,
      needsAttention: threadsRef.current.some((t) => t.id === viewedId && t.needsYou),
    });
    if (!threadId) {
      // A re-run cancels the previous run's retry timer, so re-arm the wake-up for a pending backoff.
      const retryDelay = gate.pendingRetryDelay();
      const wakeTimer =
        retryDelay === null
          ? undefined
          : setTimeout(() => setReadReceiptTick((n) => n + 1), retryDelay);
      const watchScroll = Boolean(viewedId && scroller && !tailVisible);
      const onScroll = () => {
        if (isTailVisible()) setReadReceiptTick((n) => n + 1);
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
      if (!isTailVisible()) {
        // Scrolled away during the dwell: wait for the tail to come back into view.
        setReadReceiptTick((n) => n + 1);
        return;
      }
      gate.begin(threadId);
      const settle = (delivered: boolean) => {
        const retryDelay = gate.settle(threadId, delivered);
        if (retryDelay !== null) {
          retryTimer = setTimeout(() => setReadReceiptTick((n) => n + 1), retryDelay);
        }
      };
      // Re-checked right before the write leaves: same visit, and still actually reading.
      const stillReading = () =>
        gate.isCurrent(threadId) &&
        document.visibilityState === 'visible' &&
        !isUnattendedSwapPending() &&
        document.hasFocus() &&
        isTailVisible();
      api.clearThreadAttention(threadId, stillReading).then(
        () => settle(true),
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
    freshHistoryThreadId,
    freshHistoryRev,
    chatCovered,
    readReceiptTick,
  ]);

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
  }, []);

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
  }, [getViewedThreadId]);

  const resolveThreadNotificationMeta = useCallback((threadKey: string) => {
    const thread = threadsRef.current.find((item) => item.id === threadKey);
    const buddy =
      buddiesRef.current.find((b) => b.canonicalThreadId === threadKey) ??
      (thread?.isBuddyThread && thread.companionId
        ? buddiesRef.current.find(
            (b) => b.botId === thread.companionId || b.id === `${thread.executorId}::${thread.companionId}`,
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
  }, []);

  const formatInteractionNotificationBody = useCallback((request: InteractionRequest): string => {
    return formatInteractionNotificationSummary(request, tRef.current);
  }, []);

  const appendLog = useCallback((entry: LogEntry) => {
    setLogs((prev) => [...prev.slice(-149), entry]);
  }, []);

  const subscribeActiveThread = useCallback((threadId: string, prevSubId?: string | null) => {
    const previous = prevSubId ?? subscribedThreadIdRef.current;
    const prevToUnsub = previous && previous !== threadId ? previous : undefined;
    if (prevToUnsub && subscribedThreadIdRef.current === prevToUnsub) {
      subscribedThreadIdRef.current = null;
    }
    return api
      .subscribeThread(threadId, prevToUnsub)
      .then(() => {
        if (activeThreadIdRef.current !== threadId) {
          // User switched away while subscribe was in-flight: release the stale subscription.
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
        if (activeThreadIdRef.current === threadId) {
          pendingSubscribeThreadIdRef.current = threadId;
        }
      });
  }, []);

  const runThreadsSyncNow = useCallback(
    async (
      reason: string,
      mode?: 'active' | 'archived',
      limit?: number,
      force = false,
      onlyRunnerIds?: readonly string[] | null,
    ) => {
      const isTargetedRetry = Boolean(onlyRunnerIds && onlyRunnerIds.length > 0);
      if (force) {
        heartbeatBackoffRef.current = createHeartbeatBackoffState();
      }
      if (!isTargetedRetry) {
        syncSchedulerRef.current?.absorbPendingTargeted();
      }
      const targetMode = mode ?? statusModeRef.current;
      const targetLimit = limit ?? limitPerRunnerRef.current;
      const startAuthScope = authScopeKeyRef.current;
      const startAuthSessionGen = authSessionGenRef.current;
      const runId = diagSeqRef.current++;
      const seq = ++threadsSyncSeqRef.current;
      const syncOnlineEpoch = onlineEpochRef.current;
      const syncPresenceEpoch = presenceEpochRef.current;
      const startedAt = Date.now();
      setSyncDiag((prev) =>
        pushSyncRun(prev, {
          id: runId,
          target: 'threads',
          reason,
          startedAt,
          finishedAt: null,
          durationMs: null,
          outcome: 'running',
        }),
      );
      const initialTabRole = api.getTabLeadership();
      const fallbackProvenance = {
        tabRole: initialTabRole,
        ...(initialTabRole === 'standby'
          ? { leaderBuildVersion: api.getLeaderBuildVersion() ?? 'unknown' }
          : {}),
      };
      try {
        const res = await api.listThreads(targetMode, targetLimit, null, force, onlyRunnerIds);
        const finishedAt = Date.now();
        const onlineCount = res.runners.filter((r) => r.online && r.remoteControlEnabled).length;
        if (seq !== threadsSyncSeqRef.current || res.cancelled) {
          if (seq === threadsSyncSeqRef.current) {
            setLoadingStatusSwitch(false);
          }
          if (
            res.cancelledByScopeReset ||
            authSessionGenRef.current !== startAuthSessionGen ||
            authScopeKeyRef.current !== startAuthScope ||
            !authRef.current?.authenticated
          ) {
            setSyncDiag((prev) =>
              prev.runs.some((r) => r.id === runId)
                ? pushSyncRun(prev, {
                    id: runId,
                    target: 'threads',
                    reason,
                    startedAt,
                    finishedAt,
                    durationMs: finishedAt - startedAt,
                    outcome: 'stale-dropped',
                  })
                : prev,
            );
            return;
          }
          setSyncDiag((prev) =>
            pushSyncRun(prev, {
              id: runId,
              target: 'threads',
              reason,
              startedAt,
              finishedAt,
              durationMs: finishedAt - startedAt,
              outcome: 'stale-dropped',
              threadCount: res.threads.length,
              runnerCount: res.runners.length,
              onlineRunnerCount: onlineCount,
            }),
          );
          return;
        }
        if (!isTargetedRetry) {
          if (res.authoritative !== false) {
            liveSyncedStatusesRef.current.add(targetMode);
          }
          if (isCleanThreadsSyncResult(res)) {
            cleanSyncedStatusesRef.current.add(targetMode);
          } else {
            cleanSyncedStatusesRef.current.delete(targetMode);
          }
        } else if (
          res.interruptedBySuspend ||
          res.directoryComplete === false ||
          res.errors.length > 0 ||
          (res.unhealthyRunners?.length ?? 0) > 0
        ) {
          cleanSyncedStatusesRef.current.delete(targetMode);
        }
        setLoadingStatusSwitch(false);
        setThreads(res.threads);
        if (onlineEpochRef.current === syncOnlineEpoch) {
          const reconciledRunners = reconcileRunnersWithNewerPresence(
            res.runners,
            recentPresenceByDeviceRef.current,
            syncPresenceEpoch,
          );
          if (!isTargetedRetry) {
            const reconciledOnlineCount = reconciledRunners.filter(
              (r) => r.online && r.remoteControlEnabled,
            ).length;
            const canMergePartial = runnersFreshRef.current;
            if (!res.runnersUnresolved) {
              setRunners((prev) =>
                res.directoryComplete === false && canMergePartial
                  ? mergePartialRunners(prev, reconciledRunners)
                  : reconciledRunners,
              );
            }
            const isCurrentDirectoryEvidence =
              directoryEvidenceEpochRef.current <= syncPresenceEpoch;
            if (
              controllerStatusRef.current === 'online' &&
              (!res.interruptedBySuspend || res.directoryConfirmed === true) &&
              (res.directoryConfirmed !== false || reconciledOnlineCount > 0)
            ) {
              setRunnersFreshTracked(
                true,
                isCurrentDirectoryEvidence ? isCompleteDirectorySnapshot(res) : undefined,
              );
              setLiveOnlineDeviceIds((prev) => (prev.size > 0 ? new Set() : prev));
              if (!res.runnersUnresolved && isCurrentDirectoryEvidence) {
                const newerPresence = newerPresenceEvidence(
                  recentPresenceByDeviceRef.current,
                  syncPresenceEpoch,
                );
                setPresenceCheck((prev) =>
                  noteDirectory(
                    prev,
                    [...reconciledRunners, ...newerPresence],
                    res.directoryConfirmed !== false && res.directoryComplete !== false,
                  ),
                );
              }
            } else if (isCurrentDirectoryEvidence) {
              setRunnersDirectoryComplete(false);
            }
          } else {
            const targetSet = new Set(onlyRunnerIds!);
            const updatedById = new Map(
              reconciledRunners
                .filter((r) => targetSet.has(r.deviceId))
                .map((r) => [r.deviceId, r]),
            );
            if (updatedById.size > 0) {
              setRunners((prev) => {
                let changed = false;
                const next = prev.map((r) => {
                  const updated = updatedById.get(r.deviceId);
                  if (!updated) return r;
                  if (
                    r.online === updated.online &&
                    r.remoteControlEnabled === updated.remoteControlEnabled &&
                    r.linked === updated.linked &&
                    r.rttMs === updated.rttMs &&
                    r.path === updated.path &&
                    r.transport === updated.transport &&
                    r.busy === updated.busy
                  ) {
                    return r;
                  }
                  changed = true;
                  return { ...r, ...updated };
                });
                return changed ? next : prev;
              });
            }
          }
        }
        const nextBuddies = res.buddies ?? [];
        setBuddies(nextBuddies);
        if (targetMode === 'active') {
          syncActiveAttentionSnapshot(res.threads, nextBuddies);
        } else {
          const cachedActive = api.getCachedThreads('active');
          syncActiveAttentionSnapshot(cachedActive?.threads ?? [], nextBuddies);
        }
        notificationTrackerRef.current.seedThreads([
          ...res.threads,
          ...nextBuddies
            .filter((b): b is BuddyProfile & { canonicalThreadId: string } => Boolean(b.canonicalThreadId))
            .map((b) => ({ id: b.canonicalThreadId, running: b.running, needsYou: b.needsYou })),
        ]);
        const pendingSubId = pendingSubscribeThreadIdRef.current;
        if (
          pendingSubId &&
          pendingSubId === activeThreadIdRef.current &&
          controllerStatusRef.current === 'online'
        ) {
          const parsedPending = parseThreadKey(pendingSubId);
          const runnerNowOnline = parsedPending
            ? res.runners.some(
                (r) => r.deviceId === parsedPending.executorId && r.online && r.remoteControlEnabled,
              )
            : false;
          if (runnerNowOnline) {
            void subscribeActiveThread(pendingSubId);
            void loadMessagesForThread(pendingSubId, 'sync:subscribe', { silent: true });
          }
        }
        if (res.errors.length > 0) {
          for (const e of res.errors) {
            appendLog({ at: finishedAt, level: 'warn', message: `设备同步失败 (${e.executorName}): ${e.error}` });
          }
          if (import.meta.env.DEV) {
            console.warn('[nara:sync] runner errors', { reason, durationMs: finishedAt - startedAt, errors: res.errors });
          }
        } else if (import.meta.env.DEV) {
          console.debug('[nara:sync] ok', {
            reason,
            durationMs: finishedAt - startedAt,
            threads: res.threads.length,
            buddies: nextBuddies.length,
            onlineRunners: onlineCount,
          });
        }
        if (!isTargetedRetry && !res.interruptedBySuspend) {
          heartbeatBackoffRef.current = recordHeartbeatDirectoryOutcome(
            heartbeatBackoffRef.current,
            res.directoryConfirmed !== false,
          );
        }
        setSyncDiag((prev) =>
          pushSyncRun(prev, {
            id: runId,
            target: 'threads',
            reason,
            startedAt,
            finishedAt,
            durationMs: finishedAt - startedAt,
            outcome: resolveThreadsSyncOutcome(res),
            threadCount: res.threads.length,
            runnerCount: res.runners.length,
            onlineRunnerCount: onlineCount,
            ...(res.directoryConfirmed !== undefined ? { directoryConfirmed: res.directoryConfirmed } : {}),
            ...(res.directoryComplete !== undefined ? { directoryComplete: res.directoryComplete } : {}),
            runnerErrors: res.errors,
            unhealthyRunners: res.unhealthyRunners ?? res.errors,
            ...(res.interruptedRunnerIds ? { interruptedRunnerIds: res.interruptedRunnerIds } : {}),
          }),
        );
        if (res.errors && res.errors.length > 0) {
          const provenance = res.syncProvenance ?? fallbackProvenance;
          for (const runnerErr of res.errors) {
            const errorCode = classifySyncErrorCode(runnerErr.error, runnerErr.errorCode);
            diagnosticsReporter.record({
              ts: finishedAt,
              level: 'error',
              category: 'sync-error',
              code: errorCode,
              runnerId: runnerErr.executorId,
              message: `Runner sync failed (${errorCode})`,
              meta: {
                reason,
                durationMs: finishedAt - startedAt,
                tabRole: provenance.tabRole,
                ...(provenance.tabRole === 'standby'
                  ? { leaderBuildVersion: provenance.leaderBuildVersion ?? 'unknown' }
                  : {}),
              },
            });
          }
        }
        if (
          res.interruptedBySuspend &&
          typeof document !== 'undefined' &&
          document.visibilityState === 'visible' &&
          controllerStatusRef.current === 'online'
        ) {
          const retryIds =
            res.interruptedRunnerIds && res.interruptedRunnerIds.length > 0
              ? res.interruptedRunnerIds
              : null;
          syncSchedulerRef.current?.request('suspend-wake', false, retryIds);
        }
      } catch (err) {
        const finishedAt = Date.now();
        if (seq !== threadsSyncSeqRef.current) {
          if (
            authSessionGenRef.current !== startAuthSessionGen ||
            authScopeKeyRef.current !== startAuthScope ||
            !authRef.current?.authenticated
          ) {
            setSyncDiag((prev) =>
              prev.runs.some((r) => r.id === runId)
                ? pushSyncRun(prev, {
                    id: runId,
                    target: 'threads',
                    reason,
                    startedAt,
                    finishedAt,
                    durationMs: finishedAt - startedAt,
                    outcome: 'stale-dropped',
                  })
                : prev,
            );
            return;
          }
          setSyncDiag((prev) =>
            pushSyncRun(prev, {
              id: runId,
              target: 'threads',
              reason,
              startedAt,
              finishedAt,
              durationMs: finishedAt - startedAt,
              outcome: 'stale-dropped',
            }),
          );
          return;
        }
        cleanSyncedStatusesRef.current.delete(targetMode);
        setLoadingStatusSwitch(false);
        if (!isTargetedRetry) {
          heartbeatBackoffRef.current = recordHeartbeatDirectoryOutcome(
            heartbeatBackoffRef.current,
            false,
          );
        }
        const message = err instanceof Error ? err.message : String(err);
        const rawCode =
          err && typeof err === 'object' && typeof (err as { code?: unknown }).code === 'string'
            ? (err as { code: string }).code
            : undefined;
        const errorCode = classifySyncErrorCode(message, rawCode);
        const errProvenance =
          err && typeof err === 'object'
            ? (err as { syncProvenance?: { tabRole: 'leader' | 'standby'; leaderBuildVersion?: string } })
                .syncProvenance
            : undefined;
        const provenance = errProvenance ?? fallbackProvenance;
        appendLog({ at: finishedAt, level: 'error', message: `同步 Thread 失败 (${reason}): ${message}` });
        diagnosticsReporter.record({
          ts: finishedAt,
          level: 'error',
          category: 'sync-error',
          code: errorCode,
          message: `Threads sync failed (${errorCode})`,
          meta: {
            reason,
            durationMs: finishedAt - startedAt,
            tabRole: provenance.tabRole,
            ...(provenance.tabRole === 'standby'
              ? { leaderBuildVersion: provenance.leaderBuildVersion ?? 'unknown' }
              : {}),
          },
        });
        setSyncDiag((prev) =>
          pushSyncRun(prev, {
            id: runId,
            target: 'threads',
            reason,
            startedAt,
            finishedAt,
            durationMs: finishedAt - startedAt,
            outcome: 'error',
            error: message,
          }),
        );
      }
    },
    [appendLog, subscribeActiveThread, syncActiveAttentionSnapshot],
  );

  /** Asks every device for as many threads as it gives, instead of the first page. */
  const showOlderThreads = useCallback(
    (reason: string) => {
      setLimitPerRunner(MAX_THREADS_PER_RUNNER);
      limitPerRunnerRef.current = MAX_THREADS_PER_RUNNER;
      const work = () => runThreadsSyncNow(reason, statusModeRef.current, MAX_THREADS_PER_RUNNER);
      void (syncSchedulerRef.current ? syncSchedulerRef.current.trackExternal(work) : work());
    },
    [runThreadsSyncNow],
  );

  useEffect(() => {
    const scheduler = new CoalescedSyncScheduler({
      debounceMs: 180,
      run: (reason, runnerIds, meta) => {
        if (
          shouldSkipScheduledThreadsSync({
            reason,
            runnerIds,
            visibleOnly: meta?.visibleOnly,
            requirePrimaryOnline: meta?.requirePrimaryOnline,
            visibilityState: typeof document !== 'undefined' ? document.visibilityState : 'visible',
            controllerOnline: controllerStatusRef.current === 'online',
          })
        ) {
          return Promise.resolve();
        }
        if (meta?.heartbeatOnly) {
          const navOnline = typeof navigator === 'undefined' ? true : navigator.onLine !== false;
          const decision = advanceHeartbeatTick(heartbeatBackoffRef.current, navOnline);
          heartbeatBackoffRef.current = decision.nextState;
          if (!decision.shouldRun) {
            return Promise.resolve();
          }
        }
        return runThreadsSyncNow(reason, undefined, undefined, false, runnerIds);
      },
      onCoalesced: (reason) => {
        const now = Date.now();
        const runId = diagSeqRef.current++;
        setSyncDiag((prev) =>
          pushSyncRun(prev, {
            id: runId,
            target: 'threads',
            reason,
            startedAt: now,
            finishedAt: now,
            durationMs: 0,
            outcome: 'coalesced',
          }),
        );
      },
      onQueueChange: (queuedReason) => {
        setSyncDiag((prev) =>
          prev.queuedThreadsReason === queuedReason ? prev : { ...prev, queuedThreadsReason: queuedReason },
        );
      },
    });
    syncSchedulerRef.current = scheduler;
    return () => {
      scheduler.dispose();
      syncSchedulerRef.current = null;
    };
  }, [runThreadsSyncNow]);

  const scheduleThreadsSync = useCallback(
    (reason: string, immediate = false, onlyRunnerIds?: readonly string[] | null) => {
      if (
        shouldSkipScheduledThreadsSync({
          reason,
          runnerIds: onlyRunnerIds,
          visibilityState: typeof document !== 'undefined' ? document.visibilityState : 'visible',
          controllerOnline: controllerStatusRef.current === 'online',
        })
      ) {
        return;
      }
      if (syncSchedulerRef.current) {
        syncSchedulerRef.current.request(reason, immediate, onlyRunnerIds);
      } else {
        void runThreadsSyncNow(reason, undefined, undefined, false, onlyRunnerIds);
      }
    },
    [runThreadsSyncNow],
  );

  const refreshSchedulesNow = useCallback(
    async (force = false, targetDeviceIds?: readonly string[] | null) => {
      if (!authRef.current?.authenticated) return;
      const startAuthScope = authScopeKeyRef.current;
      const startAuthSessionGen = authSessionGenRef.current;
      const isStaleScheduleRun = () =>
        authSessionGenRef.current !== startAuthSessionGen ||
        authScopeKeyRef.current !== startAuthScope ||
        !authRef.current?.authenticated;
      const normalizedTargets =
        targetDeviceIds && targetDeviceIds.length > 0 ? [...new Set(targetDeviceIds)] : null;
      if (schedulesActiveRunIdRef.current !== null) {
        if (normalizedTargets) {
          for (const id of normalizedTargets) pendingScheduleSyncDevicesRef.current.add(id);
        } else {
          pendingScheduleSyncAllRef.current = true;
        }
        return;
      }
      const runId = ++schedulesRunIdRef.current;
      schedulesActiveRunIdRef.current = runId;
      schedulesInFlightRef.current = true;
      setSchedulesLoading(true);
      try {
        const res = await api.listSchedules(force, normalizedTargets);
        if (isStaleScheduleRun()) {
          return;
        }
        if (res.interruptedBySuspend) {
          schedulesLiveSyncedRef.current = false;
          if (
            typeof document !== 'undefined' &&
            document.visibilityState === 'visible' &&
            controllerStatusRef.current === 'online'
          ) {
            if (normalizedTargets) {
              for (const id of normalizedTargets) pendingScheduleSyncDevicesRef.current.add(id);
            } else {
              pendingScheduleSyncAllRef.current = true;
            }
          }
          return;
        }
        setSchedules(res.schedules);
        if (res.errors.length > 0 || res.directoryComplete === false) {
          schedulesLiveSyncedRef.current = false;
        } else if (!normalizedTargets) {
          schedulesLiveSyncedRef.current = true;
          setSchedulesSyncedOnce(true);
        }
        if (res.schedules.length > 0) {
          setSchedulesSyncedOnce(true);
        }
        setFailedScheduleRunnerIds((prev) => {
          const next = new Set(prev);
          if (!normalizedTargets) {
            next.clear();
          } else {
            for (const id of normalizedTargets) next.delete(id);
          }
          for (const err of res.errors) {
            next.add(err.executorId);
          }
          return next;
        });
        if (res.errors.length > 0) {
          setSyncDiag((prev) => {
            let next = prev;
            for (const err of res.errors) {
              next = pushTraceEvent(next, {
                id: diagSeqRef.current++,
                at: Date.now(),
                deviceId: err.executorId,
                channel: 'maker:schedule:list',
                detail: `error: ${err.error}`,
              });
            }
            return next;
          });
        }
      } catch (err) {
        if (isStaleScheduleRun()) {
          return;
        }
        schedulesLiveSyncedRef.current = false;
        setSyncDiag((prev) =>
          pushTraceEvent(prev, {
            id: diagSeqRef.current++,
            at: Date.now(),
            deviceId: normalizedTargets?.join(',') ?? 'all',
            channel: 'maker:schedule:list',
            detail: `error: ${err instanceof Error ? err.message : String(err)}`,
          }),
        );
      } finally {
        if (schedulesActiveRunIdRef.current !== runId) {
          return;
        }
        schedulesActiveRunIdRef.current = null;
        schedulesInFlightRef.current = false;
        setSchedulesLoading(false);
        if (
          authRef.current?.authenticated &&
          (pendingScheduleSyncAllRef.current || pendingScheduleSyncDevicesRef.current.size > 0)
        ) {
          if (scheduleSyncTimerRef.current !== null) {
            window.clearTimeout(scheduleSyncTimerRef.current);
            scheduleSyncTimerRef.current = null;
          }
          if (pendingScheduleSyncAllRef.current) {
            pendingScheduleSyncAllRef.current = false;
            pendingScheduleSyncDevicesRef.current.clear();
            void refreshSchedulesNow(false, null);
          } else {
            const queued = [...pendingScheduleSyncDevicesRef.current];
            pendingScheduleSyncDevicesRef.current.clear();
            void refreshSchedulesNow(false, queued);
          }
        }
      }
    },
    [],
  );

  const scheduleSchedulesSync = useCallback(
    (immediate = false, targetDeviceId?: string | null) => {
      if (targetDeviceId) {
        pendingScheduleSyncDevicesRef.current.add(targetDeviceId);
      } else {
        pendingScheduleSyncAllRef.current = true;
      }
      if (scheduleSyncTimerRef.current !== null) {
        window.clearTimeout(scheduleSyncTimerRef.current);
        scheduleSyncTimerRef.current = null;
      }
      const flush = () => {
        const all = pendingScheduleSyncAllRef.current;
        const devices = [...pendingScheduleSyncDevicesRef.current];
        pendingScheduleSyncAllRef.current = false;
        pendingScheduleSyncDevicesRef.current.clear();
        if (!all && devices.length === 0) return;
        void refreshSchedulesNow(false, all ? null : devices);
      };
      if (immediate) {
        flush();
        return;
      }
      scheduleSyncTimerRef.current = window.setTimeout(() => {
        scheduleSyncTimerRef.current = null;
        flush();
      }, 250);
    },
    [refreshSchedulesNow],
  );

  useEffect(() => {
    return () => {
      if (scheduleSyncTimerRef.current !== null) {
        window.clearTimeout(scheduleSyncTimerRef.current);
        scheduleSyncTimerRef.current = null;
      }
    };
  }, []);

  const loadMessagesForThread = useCallback(
    async (
      threadId: string,
      reason = 'open',
      opts?: { silent?: boolean; forceReplace?: boolean },
    ) => {
      // Ignore stale background reads (e.g. post-send timers from a previous thread)
      // before incrementing the global load sequence so we never invalidate the active load.
      if (activeThreadIdRef.current !== threadId) return;
      const pendingBeforeLoad = pendingCreationsRef.current[threadId];
      if (pendingBeforeLoad && !pendingBeforeLoad.sessionCreated) return;
      const silent = opts?.silent ?? false;
      const forceReplace = opts?.forceReplace ?? false;
      const startRev = liveStreamRevisionRef.current;
      const startAuthScope = authScopeKeyRef.current;
      const startAuthSessionGen = authSessionGenRef.current;
      const loadSeq = ++messageLoadSeqRef.current;
      const runId = diagSeqRef.current++;
      const startedAt = Date.now();
      if (!silent) {
        setLoadingMessages(true);
      }
      // Starting a fresh read subsumes any prior queued history invalidation for this thread;
      // only notifications arriving after this read starts need a follow-up refresh.
      if (pendingHistoryRefreshRef.current?.threadId === threadId) {
        pendingHistoryRefreshRef.current = null;
      }
      historyLoadsInFlightRef.current.set(threadId, (historyLoadsInFlightRef.current.get(threadId) ?? 0) + 1);
      setHistoryLoadsRev((n) => n + 1);
      setSyncDiag((prev) =>
        pushSyncRun(prev, {
          id: runId,
          target: 'messages',
          reason: `${reason} · ${threadId.split('::')[1]?.slice(0, 8) ?? threadId.slice(0, 8)}`,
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
            inputProjectionRef.current === null)
        ) {
          void api
            .getThreadInputProjection(threadId)
            .then((proj) => {
              const accepted = applyInputProjection(threadId, proj);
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
                activeThreadIdRef.current === threadId &&
                modelIntentRevisionRef.current === startIntentRev
              ) {
                modelSwitchIntentsByThreadRef.current.set(threadId, intent);
                modelSwitchIntentRef.current = intent;
                setModelSwitchIntent(intent);
              }
            })
            .catch(() => undefined);
        }
        const startModelPatchRev = sessionModelPatchRevRef.current.get(threadId) ?? 0;
        const data = await api.getThreadMessages(threadId, 80);
        const finishedAt = Date.now();
        if (
          authSessionGenRef.current !== startAuthSessionGen ||
          authScopeKeyRef.current !== startAuthScope ||
          !authRef.current?.authenticated
        ) {
          setSyncDiag((prev) =>
            prev.runs.some((r) => r.id === runId)
              ? pushSyncRun(prev, {
                  id: runId,
                  target: 'messages',
                  reason: `${reason} · ${threadId.split('::')[1]?.slice(0, 8) ?? threadId.slice(0, 8)}`,
                  startedAt,
                  finishedAt,
                  durationMs: finishedAt - startedAt,
                  outcome: 'stale-dropped',
                })
              : prev,
          );
          return;
        }
        if (activeThreadIdRef.current !== threadId || loadSeq !== messageLoadSeqRef.current) {
          setSyncDiag((prev) =>
            pushSyncRun(prev, {
              id: runId,
              target: 'messages',
              reason: `${reason} · ${threadId.split('::')[1]?.slice(0, 8) ?? threadId.slice(0, 8)}`,
              startedAt,
              finishedAt,
              durationMs: finishedAt - startedAt,
              outcome: 'stale-dropped',
            }),
          );
          return;
        }
        const rawList = unwrapMessages(data.messages);
        let pendingNow: PendingThreadCreation | undefined = pendingCreationsRef.current[threadId];
        if (pendingNow && rawList.some((m) => isPendingCreationConfirmedByMessage(pendingNow, m))) {
          const confirmed = pendingNow;
          pendingNow = undefined;
          updatePendingCreations((prev) => {
            if (!prev[threadId]) return prev;
            const next = { ...prev };
            delete next[threadId];
            return next;
          });
          if (statusModeRef.current === 'active') {
            setThreads((prev) => {
              if (prev.some((item) => item.id === threadId)) return prev;
              const next = [{ ...confirmed.optimisticThread, running: Boolean(data.inTurn) }, ...prev];
              threadsRef.current = next;
              return next;
            });
          }
        }
        const prevCursorId = findOldestMessageCursor(messagesRef.current)?.beforeId ?? null;
        const prevClearedAt = activeSessionClearedAtRef.current;
        const freshClearedAt = extractSessionClearedAt(data.session);
        const freshHasMore = Boolean(data.hasMoreOlder);
        const reconciled = forceReplace
          ? { messages: rawList, hasMoreOlder: freshHasMore, preservedOlder: false }
          : mergeFreshLatestPage({
              prevMessages: messagesRef.current,
              prevHasMoreOlder: hasMoreOlderRef.current,
              prevClearedAt,
              freshPage: rawList,
              freshHasMoreOlder: freshHasMore,
              freshClearedAt,
            });
        const nextMessages = replayLivePlanRewrites(
          mergeMessagesWithPendingCreation(reconciled.messages, pendingNow),
          livePlanRewritesRef.current,
          threadId,
          startRev,
        );
        const nextCursorId = findOldestMessageCursor(nextMessages)?.beforeId ?? null;
        const nextInTurn =
          Boolean(data.inTurn) ||
          Boolean(pendingNow && pendingNow.status !== 'error' && pendingNow.optimisticMessage);
        threadFreshRevisionRef.current += 1;
        setFreshHistoryThreadId(threadId);
        // Fresh runner history (first load or reconnect) earns an undelivered receipt a new try.
        readReceiptGateRef.current.resetRetries();
        setFreshHistoryRev((n) => n + 1);
        activeSessionClearedAtRef.current = freshClearedAt;
        // Cancel an in-flight older-page request only if its cursor, clear boundary, or
        // availability actually changed (ordinary tail refreshes with the same oldest row
        // must not discard an active pagination request).
        const olderCursorInvalidated =
          prevClearedAt !== freshClearedAt ||
          !reconciled.hasMoreOlder ||
          (prevCursorId !== null && nextCursorId !== prevCursorId);
        if (olderCursorInvalidated) {
          clearOlderSpinnerTimer();
          olderLoadSeqRef.current += 1;
          loadingOlderThreadRef.current = null;
          setLoadingOlderMessages(false);
        }
        hasMoreOlderRef.current = reconciled.hasMoreOlder;
        setHasMoreOlderMessages(reconciled.hasMoreOlder);
        messagesRef.current = nextMessages;
        if (data.session) {
          applySessionModelFieldsToThread(threadId, data.session, {
            readStartedAtRev: startModelPatchRev,
            freshRead: true,
          });
        }
        setMessages(nextMessages);
        setPendingInteractions(Array.isArray(data.pendingInteractions) ? data.pendingInteractions : []);
        setPendingInteractionsKnown(data.pendingInteractionsKnown !== false);
        if (liveStreamRevisionRef.current === startRev) {
          setInTurn(nextInTurn);
          if (nextInTurn) {
            clearAwaitingTurnStart();
          } else {
            const keepAwaiting =
              awaitingTurnStartRef.current &&
              (reason === 'post-send' || reason === 'queue-resume' || reason === 'input-retry') &&
              inputProjectionRef.current?.turnInProgress === true;
            if (!keepAwaiting) {
              clearAwaitingTurnStart();
              markInputProjectionTurnIdle(threadId);
            }
          }
          setStreaming((prev) => reconcileStreamingWithMessages(prev, nextMessages, nextInTurn));
        } else {
          // Newer live turn/streaming events arrived while this history read was in flight:
          // preserve live turn state and streaming output, only deduplicating persisted blocks.
          setStreaming((prev) => reconcileStreamingWithMessages(prev, nextMessages, true));
        }
        setSyncDiag((prev) =>
          pushSyncRun(prev, {
            id: runId,
            target: 'messages',
            reason: `${reason} · ${threadId.split('::')[1]?.slice(0, 8) ?? threadId.slice(0, 8)}`,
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
          authSessionGenRef.current !== startAuthSessionGen ||
          authScopeKeyRef.current !== startAuthScope ||
          !authRef.current?.authenticated
        ) {
          setSyncDiag((prev) =>
            prev.runs.some((r) => r.id === runId)
              ? pushSyncRun(prev, {
                  id: runId,
                  target: 'messages',
                  reason: `${reason} · ${threadId.split('::')[1]?.slice(0, 8) ?? threadId.slice(0, 8)}`,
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
        // A failed refresh may be hiding a newer result; nothing on screen is proven current.
        setFreshHistoryThreadId((prev) => (prev === threadId ? null : prev));
        appendLog({ at: finishedAt, level: 'error', message: `加载消息失败: ${message}` });
        setSyncDiag((prev) =>
          pushSyncRun(prev, {
            id: runId,
            target: 'messages',
            reason: `${reason} · ${threadId.split('::')[1]?.slice(0, 8) ?? threadId.slice(0, 8)}`,
            startedAt,
            finishedAt,
            durationMs: finishedAt - startedAt,
            outcome: 'error',
            error: message,
          }),
        );
      } finally {
        const loadsLeft = (historyLoadsInFlightRef.current.get(threadId) ?? 1) - 1;
        if (loadsLeft > 0) historyLoadsInFlightRef.current.set(threadId, loadsLeft);
        else historyLoadsInFlightRef.current.delete(threadId);
        setHistoryLoadsRev((n) => n + 1);
        if (activeThreadIdRef.current === threadId && loadSeq === messageLoadSeqRef.current) {
          setLoadingMessages(false);
        }
        if (loadsLeft <= 0) {
          const pending = pendingHistoryRefreshRef.current;
          if (
            pending &&
            pending.threadId === threadId &&
            activeThreadIdRef.current === threadId &&
            !(typeof document !== 'undefined' && document.visibilityState === 'hidden') &&
            getViewedThreadId() === threadId
          ) {
            pendingHistoryRefreshRef.current = null;
            void loadMessagesForThreadRef.current?.(threadId, pending.reason, { silent: true });
          }
        }
      }
    },
    [
      appendLog,
      applyInputProjection,
      clearAwaitingTurnStart,
      clearOlderSpinnerTimer,
      getViewedThreadId,
      markInputProjectionTurnIdle,
      navigate,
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
      if (activeThreadIdRef.current !== threadId) return;
      if (
        !isChatTranscriptVisibleFor(threadId) ||
        (historyLoadsInFlightRef.current.get(threadId) ?? 0) > 0
      ) {
        pendingHistoryRefreshRef.current = { threadId, reason };
        return;
      }
      void loadMessagesForThread(threadId, reason, { silent: true });
    },
    [isChatTranscriptVisibleFor, loadMessagesForThread],
  );

  // A turn's end reconciles the thread's history at once, except for a Lead under a Worker's
  // conversation: nobody is reading it, so it is read when it is shown again.
  const reconcileHistoryOnTurnEnd = useCallback(
    (threadId: string, reason: string) => {
      if (orcaWorkerViewRef.current?.leadThreadId === threadId) {
        scheduleCoalescedHistoryRefresh(threadId, reason);
        return;
      }
      void loadMessagesForThread(threadId, reason, { silent: true });
    },
    [loadMessagesForThread, scheduleCoalescedHistoryRefresh],
  );

  // Flush any history-view invalidation deferred while the chat tab was hidden (e.g. Terminal/Files tab).
  useEffect(() => {
    if (!activeThreadId || !isChatTranscriptVisibleFor(activeThreadId)) return;
    const pending = pendingHistoryRefreshRef.current;
    if (!pending || pending.threadId !== activeThreadId) return;
    if ((historyLoadsInFlightRef.current.get(activeThreadId) ?? 0) > 0) return;
    pendingHistoryRefreshRef.current = null;
    void loadMessagesForThread(activeThreadId, pending.reason, { silent: true });
  }, [
    route,
    activeThreadId,
    threadTabsByThread,
    isChatTranscriptVisibleFor,
    loadMessagesForThread,
  ]);

  const handleLoadOlderMessages = useCallback(
    async (opts?: {
      beforeApply?: () => void;
    }): Promise<{
      loadedCount: number;
      hasMoreOlder: boolean;
      cacheExhaustedOffline?: boolean;
      failed?: boolean;
    }> => {
      const targetThreadId = activeThreadIdRef.current;
      if (!targetThreadId || !hasMoreOlderRef.current) {
        return { loadedCount: 0, hasMoreOlder: false };
      }
      if (loadingOlderThreadRef.current === targetThreadId) {
        return { loadedCount: 0, hasMoreOlder: hasMoreOlderRef.current };
      }
      const cursor = findOldestMessageCursor(messagesRef.current);
      if (!cursor) {
        hasMoreOlderRef.current = false;
        setHasMoreOlderMessages(false);
        return { loadedCount: 0, hasMoreOlder: false };
      }
      const activeT =
        (activeThreadRef.current?.id === targetThreadId ? activeThreadRef.current : null) ??
        threadsRef.current.find((t) => t.id === targetThreadId) ??
        (deepLinkThreadRef.current?.id === targetThreadId ? deepLinkThreadRef.current : null);
      const sideChatBoundary = sideChatHistoryBoundary(activeT, sideChatCreatedAtByThreadRef.current);
      if (historyAfterBoundary(messagesRef.current, sideChatBoundary).reachedBoundary) {
        return { loadedCount: 0, hasMoreOlder: false };
      }
      // Standby windows proxy `loadOlderThreadMessages` through the leader via TabSyncHub,
      // so remote pagination depends on shared connection + runner availability, not leadership.
      const canHitRemote =
        controllerStatusRef.current === 'online' && Boolean(activeT?.executorOnline);

      const loadSeq = ++olderLoadSeqRef.current;
      loadingOlderThreadRef.current = targetThreadId;
      clearOlderSpinnerTimer();
      // Delay showing the top spinner briefly so instant IndexedDB hits & fast LAN fetches stay visually invisible.
      olderSpinnerTimerRef.current = window.setTimeout(() => {
        olderSpinnerTimerRef.current = null;
        if (
          activeThreadIdRef.current === targetThreadId &&
          loadingOlderThreadRef.current === targetThreadId &&
          olderLoadSeqRef.current === loadSeq
        ) {
          setLoadingOlderMessages(true);
        }
      }, 120);

      try {
        const res = await api.loadOlderThreadMessages(targetThreadId, {
          beforeId: cursor.beforeId,
          beforeTs: cursor.beforeTs,
          beforeRowid: cursor.beforeRowid,
          limit: 80,
          clearedAt: activeSessionClearedAtRef.current,
          cacheOnly: !canHitRemote,
        });
        if (activeThreadIdRef.current !== targetThreadId || olderLoadSeqRef.current !== loadSeq) {
          return { loadedCount: 0, hasMoreOlder: hasMoreOlderRef.current };
        }
        if (!canHitRemote && res.messages.length === 0 && res.hasMoreOlder) {
          return {
            loadedCount: 0,
            hasMoreOlder: true,
            cacheExhaustedOffline: true,
          };
        }
        const { merged, addedCount } = mergeOlderMessages(res.messages, messagesRef.current);
        const nextHasMore = addedCount === 0 ? false : res.hasMoreOlder;
        hasMoreOlderRef.current = nextHasMore;
        setHasMoreOlderMessages(nextHasMore);
        if (addedCount > 0) {
          opts?.beforeApply?.();
          olderPagesLoadedRef.current = true;
          messagesRef.current = merged;
          setMessages(merged);
        }
        return {
          loadedCount: addedCount,
          hasMoreOlder:
            nextHasMore && !historyAfterBoundary(merged, sideChatBoundary).reachedBoundary,
        };
      } catch (err) {
        if (activeThreadIdRef.current === targetThreadId && olderLoadSeqRef.current === loadSeq) {
          const message = err instanceof Error ? err.message : String(err);
          appendLog({ at: Date.now(), level: 'warn', message: `加载更早消息失败: ${message}` });
        }
        return {
          loadedCount: 0,
          hasMoreOlder: hasMoreOlderRef.current,
          failed: true,
        };
      } finally {
        if (loadingOlderThreadRef.current === targetThreadId && olderLoadSeqRef.current === loadSeq) {
          clearOlderSpinnerTimer();
          loadingOlderThreadRef.current = null;
          setLoadingOlderMessages(false);
        }
      }
    },
    [appendLog, clearOlderSpinnerTimer],
  );

  const handleLoadWorkDetails = useCallback(
    async (
      ref: HistoryWorkReference & { revision?: string },
      opts?: { signal?: AbortSignal; after?: string },
    ): Promise<{ messages: RawMessage[]; complete: boolean; nextCursor?: string | null }> => {
      const targetThreadId = activeThreadIdRef.current;
      if (!targetThreadId) return { messages: [], complete: true, nextCursor: null };
      const page = await api.loadThreadWorkDetails(targetThreadId, ref, opts);
      const boundary = sideChatHistoryBoundary(
        activeThreadRef.current?.id === targetThreadId ? activeThreadRef.current : null,
        sideChatCreatedAtByThreadRef.current,
      );
      return { ...page, messages: historyAfterBoundary(page.messages, boundary).messages };
    },
    [],
  );

  // Bound mounted transcript DOM after the user pages far back and returns to the latest turn.
  // Older pages remain persisted in IndexedDB so scrolling up again re-hydrates them instantly.
  const handleTrimToRecentWindow = useCallback(() => {
    const targetThreadId = activeThreadIdRef.current;
    if (!targetThreadId || loadingOlderThreadRef.current === targetThreadId) return;
    const current = messagesRef.current;
    if (current.length <= TRANSCRIPT_TRIM_MIN_MESSAGES) return;
    const trimmed = current.slice(current.length - TRANSCRIPT_TRIM_KEEP_MESSAGES);
    messagesRef.current = trimmed;
    hasMoreOlderRef.current = true;
    setHasMoreOlderMessages(true);
    setMessages(trimmed);
  }, []);

  const armAwaitingTurnStart = useCallback(
    (targetThreadId: string) => {
      if (activeThreadIdRef.current !== targetThreadId) return;
      if (awaitingTurnStartTimerRef.current !== null) {
        window.clearTimeout(awaitingTurnStartTimerRef.current);
      }
      awaitingTurnStartRef.current = true;
      setAwaitingTurnStart(true);
      awaitingTurnStartTimerRef.current = window.setTimeout(() => {
        awaitingTurnStartTimerRef.current = null;
        if (activeThreadIdRef.current !== targetThreadId || !awaitingTurnStartRef.current) return;
        awaitingTurnStartRef.current = false;
        setAwaitingTurnStart(false);
        void loadMessagesForThread(targetThreadId, 'awaiting-turn-timeout', { silent: true });
      }, 15_000);
    },
    [loadMessagesForThread],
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
      const prevId = activeThreadIdRef.current;
      const sameThread = prevId === thread.id;
      const isOffline = controllerStatusRef.current !== 'online';
      if (!sameThread && prevId) {
        void api.flushCache();
      }
      activeThreadIdRef.current = thread.id;
      if (!sameThread) {
        liveStreamRevisionRef.current += 1;
        threadOpenEpochRef.current += 1;
        pendingSubscribeThreadIdRef.current = null;
        setFreshHistoryThreadId(null);
      }
      const openRev = liveStreamRevisionRef.current;
      const openEpoch = threadOpenEpochRef.current;
      const startFreshRev = threadFreshRevisionRef.current;
      const openSeq =
        sameThread && isOffline && !opts?.prefetchedData
          ? messageLoadSeqRef.current
          : ++messageLoadSeqRef.current;
      setDeepLinkUnavailableId(null);
      setActiveThreadId(thread.id);

      let hasImmediateCache = false;
      const pendingForThread = pendingCreationsRef.current[thread.id];
      const liveSnapshot = api.peekThreadLiveState(thread.id);
      setLiveModelRetry(liveSnapshot?.modelRetry ? { threadId: thread.id, progress: liveSnapshot.modelRetry } : null);
      setLiveGeneration(liveSnapshot?.generation ? { threadId: thread.id, generation: liveSnapshot.generation } : null);
      if (!sameThread) {
        setPendingInteractionsKnown(false);
        if (!opts?.prefetchedData) {
          // Read before the peek, which counts as opening the thread.
          const warmedByPrefetch = api.hasUnopenedThreadPrefetch(thread.id);
          const memCached = api.peekCachedThreadMessages(thread.id);
          if (pendingForThread && !memCached) {
            hasImmediateCache = true;
            const optimisticList = mergeMessagesWithPendingCreation([], pendingForThread);
            resetOlderMessagesState(false, null);
            messagesRef.current = optimisticList;
            setMessages(optimisticList);
            setPendingInteractions(liveSnapshot?.pendingInteractions ?? []);
            resetInputProjection();
            if (liveSnapshot?.inputProjection) {
              applyInputProjection(thread.id, liveSnapshot.inputProjection);
            }
            setStreaming(liveSnapshot?.streaming ?? EMPTY_STREAMING);
            setInTurn(
              Boolean(liveSnapshot?.inTurn) ||
                (pendingForThread.status !== 'error' && Boolean(pendingForThread.optimisticMessage)),
            );
            setLoadingMessages(false);
          } else if (memCached) {
            hasImmediateCache = true;
            // A prefetched transcript stands in for the IndexedDB read below, which also
            // restores the session's model and permission fields. It was read before this
            // click, so it must not replace a field an authoritative update has set since.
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
            messagesRef.current = cachedMsgs;
            setMessages(cachedMsgs);
            setPendingInteractions(
              liveSnapshot && liveSnapshot.pendingInteractions.length > 0
                ? liveSnapshot.pendingInteractions
                : Array.isArray(memCached.pendingInteractions)
                  ? memCached.pendingInteractions
                  : [],
            );
            resetInputProjection();
            if (liveSnapshot?.inputProjection) {
              applyInputProjection(thread.id, liveSnapshot.inputProjection);
            }
            setStreaming(liveSnapshot?.streaming ?? EMPTY_STREAMING);
            setInTurn(
              Boolean(liveSnapshot?.inTurn) ||
                Boolean(memCached.inTurn) ||
                Boolean(
                  pendingForThread &&
                    pendingForThread.status !== 'error' &&
                    pendingForThread.optimisticMessage,
                ),
            );
            setLoadingMessages(false);
          } else {
            resetOlderMessagesState(false, null);
            messagesRef.current = [];
            setMessages([]);
            setPendingInteractions(liveSnapshot?.pendingInteractions ?? []);
            resetInputProjection();
            if (liveSnapshot?.inputProjection) {
              applyInputProjection(thread.id, liveSnapshot.inputProjection);
            }
            setStreaming(liveSnapshot?.streaming ?? EMPTY_STREAMING);
            setInTurn(Boolean(liveSnapshot?.inTurn) || thread.running);
            if (isOffline) {
              setLoadingMessages(true);
            }
            // Hydrate asynchronously from IndexedDB without clobbering fresher network data or live pushes.
            void api
              .getCachedThreadMessages(thread.id)
              .then((cached) => {
                if (
                  activeThreadIdRef.current !== thread.id ||
                  threadOpenEpochRef.current !== openEpoch ||
                  threadFreshRevisionRef.current !== startFreshRev ||
                  liveStreamRevisionRef.current !== openRev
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
                  resetOlderMessagesState(cachedHasMore, extractSessionClearedAt(cached.session));
                  messagesRef.current = unwrappedCached;
                  setMessages(unwrappedCached);
                  setPendingInteractions(
                    Array.isArray(cached.pendingInteractions) ? cached.pendingInteractions : [],
                  );
                  setInTurn(Boolean(cached.inTurn) || Boolean(api.peekThreadLiveState(thread.id)?.inTurn));
                  setLoadingMessages(false);
                } else if (isOffline) {
                  // End the loading spinner on an offline cache miss while keeping
                  // `needsThreadResubscribeRef` armed to fetch live history on reconnect.
                  setLoadingMessages(false);
                }
              })
              .catch(() => {
                if (
                  isOffline &&
                  activeThreadIdRef.current === thread.id &&
                  threadOpenEpochRef.current === openEpoch
                ) {
                  setLoadingMessages(false);
                }
              });
          }
        } else {
          resetOlderMessagesState(false, null);
          messagesRef.current = [];
          setMessages([]);
          setPendingInteractions(liveSnapshot?.pendingInteractions ?? []);
          resetInputProjection();
          if (liveSnapshot?.inputProjection) {
            applyInputProjection(thread.id, liveSnapshot.inputProjection);
          }
          setStreaming(liveSnapshot?.streaming ?? EMPTY_STREAMING);
          setInTurn(Boolean(liveSnapshot?.inTurn) || thread.running);
        }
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
          const ownerBuddy =
            buddiesRef.current.find(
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
          const targetBuddyId =
            opts?.buddyId ??
            ownerBuddy?.id ??
            (curRoute.kind === 'buddy' ? curRoute.buddyId : activeBuddyId) ??
            'buddy:cindy';
          if (ownerBuddy && activeBuddyId !== ownerBuddy.id) {
            setActiveBuddyId(ownerBuddy.id);
            try {
              localStorage.setItem(LAST_BUDDY_STORAGE_KEY, ownerBuddy.id);
            } catch {
              // Ignore storage errors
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
              statusMode: thread.status === 'archived' ? 'archived' : statusModeRef.current,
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
          // Always clear local hub interest even while offline so reconnect never re-subscribes left threads.
          void api.unsubscribeThread(prevSub).catch(() => undefined);
        }
      };

      if (opts?.prefetchedData) {
        threadFreshRevisionRef.current += 1;
        setFreshHistoryThreadId(thread.id);
        if (opts.prefetchedData.session) {
          applySessionModelFieldsToThread(thread.id, opts.prefetchedData.session, {
            readStartedAtRev: opts.prefetchedModelPatchRev,
            freshRead: true,
          });
        }
        const nextMessages = unwrapMessages(opts.prefetchedData.messages);
        const nextInTurn = Boolean(opts.prefetchedData.inTurn);
        const prefetchedHasMore =
          opts.prefetchedData.hasMoreOlder !== undefined
            ? opts.prefetchedData.hasMoreOlder
            : nextMessages.length >= 80;
        resetOlderMessagesState(
          prefetchedHasMore,
          extractSessionClearedAt(opts.prefetchedData.session),
        );
        messagesRef.current = nextMessages;
        setMessages(nextMessages);
        setPendingInteractions(
          Array.isArray(opts.prefetchedData.pendingInteractions) ? opts.prefetchedData.pendingInteractions : [],
        );
        setPendingInteractionsKnown(opts.prefetchedData.pendingInteractionsKnown !== false);
        void api
          .getThreadInputProjection(thread.id)
          .then((proj) => applyInputProjection(thread.id, proj))
          .catch(() => undefined);
        const startIntentRev = modelIntentRevisionRef.current;
        void api
          .getThreadModelSwitchIntent(thread.id)
          .then((intent) => {
            if (
              activeThreadIdRef.current === thread.id &&
              modelIntentRevisionRef.current === startIntentRev
            ) {
              modelSwitchIntentsByThreadRef.current.set(thread.id, intent);
              modelSwitchIntentRef.current = intent;
              setModelSwitchIntent(intent);
            }
          })
          .catch(() => undefined);
        if (liveStreamRevisionRef.current === openRev && messageLoadSeqRef.current === openSeq) {
          setInTurn(nextInTurn);
          setStreaming((prev) => reconcileStreamingWithMessages(prev, nextMessages, nextInTurn));
        }
        setLoadingMessages(false);
        if (thread.executorOnline && controllerStatusRef.current === 'online') {
          await subscribeActiveThread(thread.id, subscribedThreadIdRef.current ?? prevId);
        } else {
          releasePreviousSubscription();
          pendingSubscribeThreadIdRef.current = thread.id;
        }
        return;
      }

      // If the relay controller is not online yet (e.g. cold reload with IndexedDB cache),
      // show cached messages immediately, release the previous thread's subscription intent,
      // and defer network refresh until `status:online`.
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
        // Unsubscribe any previously active thread immediately so we never leak stale
        // `session:<id>` subscriptions when switching to an offline/unconfirmed cached thread.
        releasePreviousSubscription();
        // Hydrated thread's runner hasn't been confirmed online yet: arm subscription
        // so live streaming starts automatically once presence or directory confirms reachability.
        pendingSubscribeThreadIdRef.current = thread.id;
      }
      if (activeThreadIdRef.current !== thread.id || messageLoadSeqRef.current !== openSeq) {
        return;
      }
      await loadMessagesForThread(thread.id, 'open', { silent: sameThread || hasImmediateCache });
    },
    [
      activeBuddyId,
      applySessionModelFieldsToThread,
      loadMessagesForThread,
      navigate,
      rememberSideChatCreatedAt,
      resetInputProjection,
      resetOlderMessagesState,
      subscribeActiveThread,
    ],
  );

  const selectBuddy = useCallback(
    (buddy: BuddyProfile, availableThreads?: UnifiedThread[], replaceHistory = false) => {
      setActiveBuddyId(buddy.id);
      setDeepLinkUnavailableId(null);
      try {
        localStorage.setItem(LAST_BUDDY_STORAGE_KEY, buddy.id);
      } catch {
        // Ignore storage errors
      }
      const pool = availableThreads ?? threadsRef.current;
      const primary = pickPrimaryThreadForBuddy(pool, buddy) ?? buildBuddyCanonicalStub(buddy);
      if (primary) {
        const rememberedTabId = resolveActiveThreadTabId(
          getThreadTabsState(threadTabsRef.current, primary.id),
        );
        const targetTabId = rememberedTabId !== THREAD_CHAT_TAB_ID ? rememberedTabId : undefined;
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
        activeThreadIdRef.current = null;
        messageLoadSeqRef.current += 1;
        setActiveThreadId(null);
        resetOlderMessagesState(false, null);
        messagesRef.current = [];
        setMessages([]);
        setPendingInteractions([]);
        resetInputProjection();
        setStreaming(EMPTY_STREAMING);
        setInTurn(false);
        setLoadingMessages(false);
        navigate({ kind: 'buddy', buddyId: buddy.id }, replaceHistory);
      }
    },
    [navigate, openThread, resetInputProjection, resetOlderMessagesState],
  );

  const applyHydratedThreadsSnapshot = useCallback((mode: 'active' | 'archived'): boolean => {
    if (liveSyncedStatusesRef.current.has(mode)) return false;
    const cached = api.getCachedThreads(mode);
    if (!cached) {
      return false;
    }
    setThreads(cached.threads);
    setRunners(cached.runners);
    const cachedBuddies = cached.buddies ?? [];
    setBuddies(cachedBuddies);
    if (mode === 'active') {
      syncActiveAttentionSnapshot(cached.threads, cachedBuddies);
    } else {
      const cachedActive = api.getCachedThreads('active');
      syncActiveAttentionSnapshot(cachedActive?.threads ?? [], cachedBuddies);
    }
    notificationTrackerRef.current.seedThreads([
      ...cached.threads,
      ...cachedBuddies
        .filter((b): b is BuddyProfile & { canonicalThreadId: string } => Boolean(b.canonicalThreadId))
        .map((b) => ({ id: b.canonicalThreadId, running: b.running, needsYou: b.needsYou })),
    ]);
    return true;
  }, [syncActiveAttentionSnapshot]);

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
        applyHydratedThreadsSnapshot(statusModeRef.current);
      }
      setBootstrapped(true);
      // Wait for `status:online` when the relay socket is still connecting so bootstrap does not
      // fail with `not connected to relay` before the initial handshake completes.
      if (state.auth.authenticated && state.controller?.status === 'online') {
        scheduleThreadsSync('bootstrap', true);
        if (!schedulesInFlightRef.current && !schedulesLiveSyncedRef.current) {
          scheduleSchedulesSync(true);
        }
      }
    } catch {
      setBootstrapped(true);
    }
  }, [applyHydratedThreadsSnapshot, scheduleThreadsSync, scheduleSchedulesSync]);

  const lastHydratedScopeKeyRef = useRef<string>(threadDraftScope);
  useEffect(() => {
    const prevScope = lastHydratedScopeKeyRef.current;
    lastHydratedScopeKeyRef.current = threadDraftScope;
    if (prevScope && threadDraftScope && prevScope !== threadDraftScope) {
      applyHydratedThreadsSnapshot(statusModeRef.current);
    }
  }, [threadDraftScope, applyHydratedThreadsSnapshot]);

  useEffect(() => {
    void bootstrap();
  }, [bootstrap]);

  // Fetch the split-out view chunks once the first screen is up, while this UI bundle's
  // hashed files are certain to exist, so opening one later neither waits nor hits a stale name.
  useEffect(() => {
    if (!bootstrapped || versionUpdate.updateAvailable) return;
    return preloadLazyViews(LAZY_VIEWS);
  }, [bootstrapped, versionUpdate.updateAvailable]);

  // Reload threads when switching Active / Archived
  const prevStatusModeRef = useRef<'active' | 'archived'>(statusMode);
  useEffect(() => {
    if (prevStatusModeRef.current !== statusMode) {
      prevStatusModeRef.current = statusMode;
      if (authRef.current?.authenticated) {
        // Invalidate any in-flight sync for the previous status mode so its late response
        // cannot overwrite the newly displayed list.
        threadsSyncSeqRef.current += 1;
        const cached = api.getCachedThreads(statusMode);
        if (cached !== null) {
          setThreads(cached.threads);
          setLoadingStatusSwitch(false);
        } else {
          // Clear previous mode's rows immediately on a cache miss so Active threads
          // are never mislabeled under Archived while the target list is loading.
          setThreads([]);
          setLoadingStatusSwitch(controllerStatusRef.current === 'online');
        }
        scheduleThreadsSync(`status-mode:${statusMode}`, true);
      }
    }
  }, [statusMode, scheduleThreadsSync]);

  // Silent background refresh on tab visibility regain, network online, and leader-only 30s heartbeat
  useEffect(() => {
    if (!auth?.authenticated) return;
    const onVisible = () => {
      if (document.visibilityState !== 'visible') return;
      heartbeatBackoffRef.current = createHeartbeatBackoffState();
      scheduleThreadsSync('visibility:visible');
      scheduleSchedulesSync(false);
      const curId = activeThreadIdRef.current;
      if (curId) {
        const curThread = threadsRef.current.find((t) => t.id === curId);
        if (curThread?.executorOnline) {
          void loadMessagesForThread(curId, 'visibility', { silent: true });
        }
      }
    };
    const onOnline = () => {
      heartbeatBackoffRef.current = createHeartbeatBackoffState();
      scheduleThreadsSync('network:online');
    };
    document.addEventListener('visibilitychange', onVisible);
    window.addEventListener('online', onOnline);
    const heartbeat = window.setInterval(() => {
      if (
        document.visibilityState === 'visible' &&
        tabLeadershipRef.current === 'leader' &&
        !syncSchedulerRef.current?.isFullSyncBusy()
      ) {
        scheduleThreadsSync('heartbeat:30s');
      }
    }, 30_000);
    return () => {
      document.removeEventListener('visibilitychange', onVisible);
      window.removeEventListener('online', onOnline);
      window.clearInterval(heartbeat);
    };
  }, [auth?.authenticated, scheduleThreadsSync, loadMessagesForThread]);

  const fragmentScrollCleanupRef = useRef<(() => void) | null>(null);
  useEffect(() => {
    return () => {
      fragmentScrollCleanupRef.current?.();
      fragmentScrollCleanupRef.current = null;
    };
  }, []);

  // Browser Back / Forward URL synchronization
  useEffect(() => {
    const onPopState = (event: PopStateEvent) => {
      fragmentScrollCleanupRef.current?.();
      fragmentScrollCleanupRef.current = null;
      const next = parseNaraUrl(window.location.pathname, window.location.search);
      routeRef.current = next;
      let workspaceTarget: WorkspaceRoute | null = null;
      if (isWorkspaceRoute(next)) {
        workspaceTarget = next;
      } else if (isOverlayRoute(next)) {
        const meta = readOverlayHistoryMeta(event.state ?? window.history.state);
        const restoredBg = meta ? parseBackgroundWorkspaceUrl(meta.backgroundUrl) : null;
        if (restoredBg) {
          workspaceTarget = restoredBg;
        }
      }
      if (workspaceTarget) {
        backgroundRouteRef.current = workspaceTarget;
        setBackgroundRoute((prev) => (routesEqual(prev, workspaceTarget!) ? prev : workspaceTarget!));
      }
      deepLinkFailedKeyRef.current.clear();
      deepLinkCacheCheckedRef.current.clear();
      setRoute(next);
      if (next.kind === 'root') {
        activeThreadIdRef.current = null;
        setActiveThreadId(null);
        setDeepLinkUnavailableId(null);
      } else if (workspaceTarget?.kind === 'threads') {
        setStatusMode(workspaceTarget.statusMode);
        if (!workspaceTarget.threadId) {
          activeThreadIdRef.current = null;
          setActiveThreadId(null);
          setDeepLinkUnavailableId(null);
        } else {
          updateThreadTabs(workspaceTarget.threadId, (prev) =>
            selectThreadTab(prev, workspaceTarget!.threadId!, workspaceTarget!.tabId ?? THREAD_CHAT_TAB_ID),
          );
        }
      } else if (workspaceTarget?.kind === 'buddy') {
        setActiveBuddyId(workspaceTarget.buddyId);
        if (workspaceTarget.threadId) {
          updateThreadTabs(workspaceTarget.threadId, (prev) =>
            selectThreadTab(prev, workspaceTarget!.threadId!, workspaceTarget!.tabId ?? THREAD_CHAT_TAB_ID),
          );
        }
      }
      if (window.location.hash && !window.location.hash.startsWith('#msg=')) {
        fragmentScrollCleanupRef.current = scrollToDomFragment(window.location.hash);
      }
    };
    window.addEventListener('popstate', onPopState);
    return () => window.removeEventListener('popstate', onPopState);
  }, [updateThreadTabs]);

  // Subscribe UI state to diagnostics reporter (global listeners & auth provider are initialized in shell.ts)
  useEffect(() => {
    const unsubStatus = diagnosticsReporter.subscribeStatus(setDiagnosticsStatus);
    setDiagnosticsStatus(diagnosticsReporter.getStatus());
    return unsubStatus;
  }, []);

  useEffect(() => {
    return api.subscribeEvents((event) => {
      if (event.type === 'tab-leadership') {
        const wasLeader = tabLeadershipRef.current === 'leader';
        setTabLeadership(event.data);
        tabLeadershipRef.current = event.data;
        if (wasLeader && event.data !== 'leader') {
          threadsSyncSeqRef.current += 1;
          setLoadingStatusSwitch(false);
        }
        if (event.data === 'leader' && authRef.current?.authenticated) {
          if (controllerStatusRef.current === 'online') {
            scheduleThreadsSync('tab:leader', true);
            const curId = activeThreadIdRef.current;
            if (curId) {
              void subscribeActiveThread(curId);
              void loadMessagesForThread(curId, 'leader:resubscribe', { silent: true });
            }
          }
        }
        return;
      }

      if (event.type === 'thread-live-generation-cleared') {
        const cleared = new Set(event.data.threadIds);
        setLiveGeneration((current) => (current && cleared.has(current.threadId) ? null : current));
        return;
      }

      if (event.type === 'thread-live-state') {
        const snap = event.data;
        const retainedCreation = pendingCreationsRef.current[snap.threadId];
        if (
          retainedCreation &&
          snap.inputProjection?.unsentInputs?.some(
            (entry) => entry.item.clientId === retainedCreation.clientId,
          )
        ) {
          settleRetainedCreation(snap.threadId, retainedCreation);
          scheduleThreadsSync('pending-retained-push', true, [retainedCreation.executorId]);
        }
        if (snap.inputProjection && snap.threadId !== activeThreadIdRef.current) {
          unsentRetryTracker.settle(snap.threadId, snap.inputProjection, () => false);
        }
        if (snap.threadId === activeThreadIdRef.current) {
          liveStreamRevisionRef.current += 1;
          threadFreshRevisionRef.current += 1;
          setStreaming(snap.streaming);
          setInTurn(snap.inTurn);
          setLiveModelRetry(snap.modelRetry ? { threadId: snap.threadId, progress: snap.modelRetry } : null);
          setLiveGeneration(snap.generation ? { threadId: snap.threadId, generation: snap.generation } : null);
          if (snap.inTurn || snap.streaming.text || snap.streaming.thinking || snap.streaming.tools.length > 0) {
            clearAwaitingTurnStart();
          }
          pendingInteractionsRef.current = snap.pendingInteractions;
          setPendingInteractions(snap.pendingInteractions);
          if (snap.inputProjection) {
            applyInputProjection(snap.threadId, snap.inputProjection);
          }
        }
        return;
      }

      if (event.type === 'threads-changed') {
        if (authRef.current?.authenticated && controllerStatusRef.current === 'online') {
          scheduleThreadsSync(`hub:${event.data.reason}`, true);
          if (event.data.reason === 'leader-buffer-overflow') {
            const curId = activeThreadIdRef.current;
            if (curId) {
              const recoveredSnap = api.peekThreadLiveState(curId);
              liveStreamRevisionRef.current += 1;
              threadFreshRevisionRef.current += 1;
              setStreaming(recoveredSnap?.streaming ?? EMPTY_STREAMING);
              setInTurn(Boolean(recoveredSnap?.inTurn));
              setLiveModelRetry(
                recoveredSnap?.modelRetry
                  ? { threadId: curId, progress: recoveredSnap.modelRetry }
                  : null,
              );
              setLiveGeneration(
                recoveredSnap?.generation ? { threadId: curId, generation: recoveredSnap.generation } : null,
              );
              pendingInteractionsRef.current = recoveredSnap?.pendingInteractions ?? [];
              setPendingInteractions(recoveredSnap?.pendingInteractions ?? []);
              if (recoveredSnap?.inputProjection) {
                applyInputProjection(curId, recoveredSnap.inputProjection);
              } else {
                resetInputProjection();
              }
              void loadMessagesForThread(curId, 'hub:buffer-overflow', {
                silent: true,
                forceReplace: true,
              });
            }
          }
        }
        return;
      }

      if (event.type === 'schedules-changed') {
        if (authRef.current?.authenticated) {
          scheduleSchedulesSync(false, event.data.executorId ?? null);
        }
        return;
      }

      if (event.type === 'pending-creations') {
        const payload = event.data;
        const prev = pendingCreationsRef.current;
        let next: Record<string, PendingThreadCreation>;
        if (payload.snapshot) {
          next = { ...payload.snapshot };
          // Preserve any local pending creations and their local `File` handles.
          for (const [id, existing] of Object.entries(prev)) {
            if (next[id] && existing.draftFiles?.some((f) => f.file !== null)) {
              next[id] = { ...next[id]!, draftFiles: existing.draftFiles };
            }
          }
        } else if (payload.patch) {
          next = { ...prev };
          for (const [id, entry] of Object.entries(payload.patch)) {
            if (entry === null) {
              delete next[id];
            } else {
              const existing = prev[id];
              next[id] =
                existing?.draftFiles?.some((f) => f.file !== null)
                  ? { ...entry, draftFiles: existing.draftFiles }
                  : entry;
            }
          }
        } else {
          return;
        }
        pendingCreationsRef.current = next;
        setPendingCreationsById(next);
        const curActiveId = activeThreadIdRef.current;
        if (
          curActiveId &&
          pendingSubscribeThreadIdRef.current === curActiveId &&
          controllerStatusRef.current === 'online'
        ) {
          const prevEntry = prev[curActiveId];
          const nextEntry = next[curActiveId];
          const becameReady =
            (nextEntry?.sessionCreated === true && !prevEntry?.sessionCreated) ||
            (Boolean(prevEntry && !prevEntry.sessionCreated) && !nextEntry);
          if (becameReady) {
            pendingSubscribeThreadIdRef.current = null;
            void subscribeActiveThread(curActiveId, subscribedThreadIdRef.current);
            void loadMessagesForThread(curActiveId, 'pending-created', { silent: true });
          }
        }
        return;
      }

      if (event.type === 'runner-removed') {
        const targetId = event.data.deviceId;
        const activeThreads =
          statusModeRef.current === 'active'
            ? threadsRef.current
            : (api.getCachedThreads('active')?.threads ?? []);
        const nextThreads = activeThreads.filter((th) => th.executorId !== targetId);
        // Merged buddies carry only the primary device's id; drop the obvious ones now and let the
        // resync below return the leader's rebuilt roster.
        const nextBuddies = buddiesRef.current.filter((b) => b.executorId !== targetId);
        setRunners((prev) => prev.filter((r) => r.deviceId !== targetId));
        setThreads((prev) => prev.filter((th) => th.executorId !== targetId));
        setBuddies((prev) => prev.filter((b) => b.executorId !== targetId));
        setSchedules((prev) => prev.filter((s) => s.executorId !== targetId));
        syncActiveAttentionSnapshot(nextThreads, nextBuddies);
        scheduleThreadsSync('runner-removed', true);
        return;
      }

      if (event.type === 'runner-renamed') {
        const { deviceId: targetId, name: nextName } = event.data;
        setRunners((prev) =>
          prev.map((r) => (r.deviceId === targetId ? { ...r, name: nextName } : r)),
        );
        setThreads((prev) =>
          prev.map((th) =>
            th.executorId === targetId ? { ...th, executorName: nextName } : th,
          ),
        );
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
        return;
      }

      const refreshDeepLinkProjectName = (targetDeviceId?: string) => {
        setDeepLinkThread((prev) => {
          if (!prev || !prev.projectDir) return prev;
          if (targetDeviceId && prev.executorId !== targetDeviceId) return prev;
          const cachedAliases = api.peekCachedRunnerProjectAliases(prev.executorId);
          if (!cachedAliases) return prev;
          const parsedAliases = toProjectAliasMap(cachedAliases);
          const nextProjectName = resolveWorkdirDisplayName(prev.projectDir, {
            aliases: parsedAliases.aliases,
            platform: parsedAliases.platform,
            remoteHostId: prev.remoteHostId ?? null,
          });
          if (nextProjectName === prev.projectName) return prev;
          const updated = { ...prev, projectName: nextProjectName };
          deepLinkThreadRef.current = updated;
          return updated;
        });
      };

      if (event.type === 'cache-hydrated') {
        if (
          authRef.current?.authenticated &&
          !liveSyncedStatusesRef.current.has(statusModeRef.current)
        ) {
          applyHydratedThreadsSnapshot(statusModeRef.current);
        }
        refreshDeepLinkProjectName();
        return;
      }

      if (event.type === 'device-config') {
        if (event.data.domains.includes('projectAliases')) {
          refreshDeepLinkProjectName(event.data.deviceId);
        }
        return;
      }

      if (event.type === 'auth') {
        const prevAuth = authRef.current;
        const next = event.data;
        const prevCacheScope =
          prevAuth?.authenticated && prevAuth.user?.id
            ? `${prevAuth.region}:${prevAuth.user.id}`
            : '';
        const nextCacheScope =
          next.authenticated && next.user?.id ? `${next.region}:${next.user.id}` : '';
        const nextScope = next.authenticated
          ? `${next.region}:${next.user?.id ?? ''}:${next.user?.orgId ?? ''}`
          : '';
        const authScopeSwitched =
          prevCacheScope !== '' && nextCacheScope !== '' && prevCacheScope !== nextCacheScope;
        authRef.current = next;
        authScopeKeyRef.current = nextScope;
        setAuth(next);
        const clearAccountScopedUiState = () => {
          authSessionGenRef.current += 1;
          threadsSyncSeqRef.current += 1;
          liveSyncedStatusesRef.current.clear();
          cleanSyncedStatusesRef.current.clear();
          schedulesLiveSyncedRef.current = false;
          schedulesActiveRunIdRef.current = null;
          schedulesInFlightRef.current = false;
          pendingScheduleSyncAllRef.current = false;
          pendingScheduleSyncDevicesRef.current.clear();
          if (scheduleSyncTimerRef.current !== null) {
            window.clearTimeout(scheduleSyncTimerRef.current);
            scheduleSyncTimerRef.current = null;
          }
          setSchedulesLoading(false);
          deepLinkThreadRef.current = null;
          setDeepLinkThread(null);
          setDeepLinkUnavailableId(null);
          deepLinkInFlightRef.current.clear();
          deepLinkFailedKeyRef.current.clear();
          deepLinkCacheCheckedRef.current.clear();
          pendingSubscribeThreadIdRef.current = null;
          subscribedThreadIdRef.current = null;
          threadOpenEpochRef.current += 1;
          threadFreshRevisionRef.current += 1;
          activeThreadIdRef.current = null;
          threadTabsRef.current = {};
          threadsRef.current = [];
          setThreads([]);
          setSchedules([]);
          setSchedulesSyncedOnce(false);
          setFailedScheduleRunnerIds(new Set());
          buddiesRef.current = [];
          setBuddies([]);
          runnersRef.current = [];
          setRunners([]);
          onlineEpochRef.current += 1;
          recentPresenceByDeviceRef.current.clear();
          setRunnersFreshTracked(false);
          setLiveOnlineDeviceIds((prev) => (prev.size > 0 ? new Set() : prev));
          setPresenceCheck(resetPresenceCheck);
          setThreadTabsByThread({});
          setActiveThreadId(null);
          resetOlderMessagesState(false, null);
          messagesRef.current = [];
          setMessages([]);
          setPendingInteractions([]);
          resetInputProjection();
          setStreaming(EMPTY_STREAMING);
          setInTurn(false);
          setLoadingMessages(false);
          setLoadingStatusSwitch(false);
        };
        if (!next.authenticated || authScopeSwitched) {
          diagnosticsReporter.clearPendingQueue();
          lastControllerIssueSigRef.current = null;
          setLogs([]);
          setSyncDiag(INITIAL_SYNC_DIAGNOSTICS);
          clearAccountScopedUiState();
        }
        if (next.authenticated) {
          const controllerOnline = controllerStatusRef.current === 'online';
          if (
            shouldSyncOnAuthEvent({
              prev: prevAuth,
              next,
              controllerOnline,
              hasLiveSynced: cleanSyncedStatusesRef.current.has(statusModeRef.current),
            })
          ) {
            scheduleThreadsSync('event:auth', true);
          }
          if (
            shouldSyncOnAuthEvent({
              prev: prevAuth,
              next,
              controllerOnline,
              hasLiveSynced: schedulesLiveSyncedRef.current,
            })
          ) {
            scheduleSchedulesSync(true);
          }
        }
        return;
      }

      if (event.type === 'status') {
        const next = event.data as ControllerStatus;
        const prevControllerStatus = controllerStatusRef.current;
        setController(next);
        controllerStatusRef.current = next.status;
        const issueDiag = buildControllerIssueDiagnostic(next.issue, {
          status: next.status,
          agentNetActive: next.agentNetActive,
          primaryEncrypted: next.primaryEncrypted,
        });
        if (issueDiag && issueDiag.signature !== lastControllerIssueSigRef.current) {
          diagnosticsReporter.record({
            level: 'warn',
            category: 'transport-issue',
            code: issueDiag.code,
            message: issueDiag.message,
            meta: issueDiag.meta,
          });
        }
        lastControllerIssueSigRef.current = issueDiag?.signature ?? null;
        if (next.issue?.kind !== 'device-removed') {
          setRejoinDeviceError(null);
        }
        if (next.status !== 'online') {
          onlineEpochRef.current += 1;
          recentPresenceByDeviceRef.current.clear();
          setRunnersFreshTracked(false);
          setLiveOnlineDeviceIds((prev) => (prev.size > 0 ? new Set() : prev));
          setPresenceCheck(restartPresenceCheck);
          setRunners((prev) =>
            prev.some((r) => r.rttMs !== null)
              ? prev.map((r) => (r.rttMs !== null ? { ...r, rttMs: null } : r))
              : prev,
          );
          needsThreadResubscribeRef.current = true;
        } else {
          if (prevControllerStatus !== 'online') setPresenceCheck(restartPresenceCheck);
          heartbeatBackoffRef.current = createHeartbeatBackoffState();
          scheduleThreadsSync('status:online', true);
          scheduleSchedulesSync(true);
          const curId = activeThreadIdRef.current;
          if (
            needsThreadResubscribeRef.current ||
            (curId && pendingSubscribeThreadIdRef.current === curId)
          ) {
            needsThreadResubscribeRef.current = false;
            if (curId) {
              void subscribeActiveThread(curId);
              void loadMessagesForThread(curId, 'status:resubscribe', { silent: true });
            }
          }
        }
        return;
      }

      if (event.type === 'issue') {
        const nextIssue =
          event.data &&
          typeof event.data === 'object' &&
          typeof (event.data as { kind?: unknown }).kind === 'string'
            ? {
                kind: (event.data as { kind: string }).kind,
                ...(typeof (event.data as { detail?: unknown }).detail === 'string'
                  ? { detail: (event.data as { detail: string }).detail }
                  : {}),
              }
            : null;
        setController((prev) => (prev ? { ...prev, issue: nextIssue } : prev));
        const issueDiag = buildControllerIssueDiagnostic(nextIssue, {
          status: controllerStatusRef.current,
        });
        if (issueDiag && issueDiag.signature !== lastControllerIssueSigRef.current) {
          diagnosticsReporter.record({
            level: 'warn',
            category: 'transport-issue',
            code: issueDiag.code,
            message: issueDiag.message,
            meta: issueDiag.meta,
          });
        }
        lastControllerIssueSigRef.current = issueDiag?.signature ?? null;
        if (nextIssue?.kind !== 'device-removed') {
          setRejoinDeviceError(null);
        }
        return;
      }

      if (event.type === 'devices') {
        const snap = event.data as
          | { runners?: RunnerDevice[]; directoryConfirmed?: boolean; directoryComplete?: boolean }
          | undefined;
        if (controllerStatusRef.current === 'online' && Array.isArray(snap?.runners)) {
          const snapshotOnlineCount = snap.runners.filter(
            (r) => r.online && r.remoteControlEnabled,
          ).length;
          if (snap.directoryConfirmed !== false || snapshotOnlineCount > 0) {
            const canMergePartial = runnersFreshRef.current;
            setRunners((prev) =>
              snap.directoryComplete === false && canMergePartial
                ? mergePartialRunners(prev, snap.runners!)
                : snap.runners!,
            );
            setRunnersFreshTracked(true, isCompleteDirectorySnapshot(snap));
            setLiveOnlineDeviceIds((prev) => (prev.size > 0 ? new Set() : prev));
            directoryEvidenceEpochRef.current = ++presenceEpochRef.current;
            setPresenceCheck((prev) =>
              noteDirectory(
                prev,
                snap.runners!,
                snap.directoryConfirmed !== false && snap.directoryComplete !== false,
              ),
            );
          } else {
            directoryEvidenceEpochRef.current = ++presenceEpochRef.current;
            setRunnersDirectoryComplete(false);
          }
        }
        return;
      }

      if (event.type === 'presence') {
        const snap = event.data as
          | {
              deviceId?: string;
              online?: boolean;
              remoteControlEnabled?: boolean;
              busy?: boolean;
              lastSeenAt?: number | string | null;
              becameConnectable?: boolean;
              connectivityChanged?: boolean;
            }
          | undefined;
        if (snap?.deviceId) {
          const parsedLastSeen =
            typeof snap.lastSeenAt === 'number' && Number.isFinite(snap.lastSeenAt) && snap.lastSeenAt > 0
              ? snap.lastSeenAt
              : typeof snap.lastSeenAt === 'string' && snap.lastSeenAt.trim()
                ? Date.parse(snap.lastSeenAt) || 0
                : 0;
          const fallbackOfflineAt = !snap.online ? Date.now() : 0;
          const presenceEpoch = ++presenceEpochRef.current;
          recentPresenceByDeviceRef.current.set(snap.deviceId, {
            epoch: presenceEpoch,
            online: Boolean(snap.online),
            remoteControlEnabled:
              typeof snap.remoteControlEnabled === 'boolean'
                ? snap.remoteControlEnabled
                : undefined,
            busy: typeof snap.busy === 'boolean' ? snap.busy : undefined,
            lastSeenAt: Math.max(parsedLastSeen, fallbackOfflineAt),
          });
          const deviceId = snap.deviceId;
          if (controllerStatusRef.current === 'online') {
            setPresenceCheck((prev) =>
              notePresence(prev, deviceId, Boolean(snap.online) && snap.remoteControlEnabled !== false),
            );
          }
          if (
            controllerStatusRef.current === 'online' &&
            snap.online &&
            snap.remoteControlEnabled !== false
          ) {
            setLiveOnlineDeviceIds((prev) => {
              if (prev.has(deviceId)) return prev;
              const next = new Set(prev);
              next.add(deviceId);
              return next;
            });
          } else if (!snap.online || snap.remoteControlEnabled === false) {
            setLiveOnlineDeviceIds((prev) => {
              if (!prev.has(deviceId)) return prev;
              const next = new Set(prev);
              next.delete(deviceId);
              return next;
            });
          }
          setRunners((prev) =>
            prev.map((r) =>
              r.deviceId === snap.deviceId
                ? {
                    ...r,
                    online: Boolean(snap.online),
                    remoteControlEnabled:
                      typeof snap.remoteControlEnabled === 'boolean'
                        ? snap.remoteControlEnabled
                        : r.remoteControlEnabled,
                    busy: typeof snap.busy === 'boolean' ? snap.busy : r.busy,
                    rttMs: snap.online ? r.rttMs : null,
                    lastSeenAt: Math.max(
                      r.lastSeenAt || 0,
                      parsedLastSeen,
                      r.online && !snap.online ? fallbackOfflineAt : 0,
                    ),
                  }
                : r,
            ),
          );
          if (!snap.online || snap.remoteControlEnabled === false) {
            setThreads((prev) =>
              prev.map((t) =>
                t.executorId === snap.deviceId ? { ...t, executorOnline: false, running: false } : t,
              ),
            );
            setSchedules((prev) =>
              prev.map((s) =>
                s.executorId === snap.deviceId ? { ...s, executorOnline: false, running: false } : s,
              ),
            );
          }
        }
        if (snap?.connectivityChanged !== false) {
          setSyncDiag((prev) =>
            pushTraceEvent(prev, {
              id: diagSeqRef.current++,
              at: Date.now(),
              deviceId: snap?.deviceId ?? 'unknown',
              channel: 'presence',
              detail: snap?.online ? 'online' : 'offline',
            }),
          );
        }
        // Only trigger a remote sync when a device newly becomes online & connectable.
        // Going offline and busy-only updates are already reflected in local state above.
        if (snap?.becameConnectable) {
          scheduleThreadsSync('event:presence:online');
          scheduleSchedulesSync(false, snap.deviceId ?? null);
        }
        if (
          snap?.deviceId &&
          snap.online &&
          snap.remoteControlEnabled !== false &&
          controllerStatusRef.current === 'online'
        ) {
          const pendingSubId = pendingSubscribeThreadIdRef.current;
          if (
            pendingSubId &&
            pendingSubId === activeThreadIdRef.current &&
            parseThreadKey(pendingSubId)?.executorId === snap.deviceId
          ) {
            void subscribeActiveThread(pendingSubId);
            void loadMessagesForThread(pendingSubId, 'presence:subscribe', { silent: true });
          }
        }
        return;
      }

      if (event.type === 'link-closed') {
        const info = event.data as { deviceId?: string; payload?: { reason?: unknown } } | undefined;
        const closeReason =
          typeof info?.payload?.reason === 'string' && info.payload.reason.length > 0
            ? info.payload.reason
            : undefined;
        const shouldResync = shouldSyncOnLinkClosed(info?.payload);
        if (info?.deviceId) {
          setRunners((prev) =>
            prev.map((r) =>
              r.deviceId === info.deviceId ? { ...r, linked: false, rttMs: null } : r,
            ),
          );
        }
        setSyncDiag((prev) =>
          pushTraceEvent(prev, {
            id: diagSeqRef.current++,
            at: Date.now(),
            deviceId: info?.deviceId ?? 'unknown',
            channel: 'link-closed',
            detail: closeReason ?? '—',
          }),
        );
        if (shouldResync) {
          scheduleThreadsSync('event:link-closed', false, info?.deviceId ? [info.deviceId] : null);
        } else if (info?.deviceId) {
          syncSchedulerRef.current?.cancelPendingLinkClosedForRunner(info.deviceId);
        }
        return;
      }

      if (event.type === 'log') {
        appendLog(event.data as LogEntry);
        return;
      }

      if (event.type === 'thread-history-revalidated') {
        const reval = event.data;
        if (reval.threadId !== activeThreadIdRef.current) return;
        const applied = applyRevalidatedOlderPage(messagesRef.current, reval);
        if (!applied) return;
        // Capture current scroll height/offset before mutating so ThreadView compensates
        // seamlessly for both insertions and deletions without shifting for changes below viewport.
        captureScrollAnchorRef.current?.();
        messagesRef.current = applied.messages;
        setMessages(applied.messages);
        // If this revalidated slice is now the oldest loaded segment, sync `hasMoreOlder` too.
        if (applied.syncHasMoreOlder) {
          hasMoreOlderRef.current = applied.hasMoreOlder;
          setHasMoreOlderMessages(applied.hasMoreOlder);
        }
        return;
      }

      if (event.type === 'remote-push') {
        const push = event.data as RemotePushEvent;
        const { deviceId, channel, payload } = push;
        const sessionId = typeof payload?.sessionId === 'string' ? payload.sessionId : null;
        const threadKey = sessionId ? `${deviceId}::${sessionId}` : null;

        if (channel !== 'maker:event') {
          setSyncDiag((prev) =>
            pushTraceEvent(prev, {
              id: diagSeqRef.current++,
              at: Date.now(),
              deviceId,
              channel,
              detail: sessionId ? `session:${sessionId.slice(0, 8)}` : 'global',
            }),
          );
        }

        if (channel === 'usage:message-turn-cost') {
          const parsed = buildTurnCostAgentMetaPatch(payload);
          if (parsed) {
            const costThreadKey = `${deviceId}::${parsed.sessionId}`;
            if (costThreadKey === activeThreadIdRef.current) {
              setMessages((prev) => {
                const patched = applyTurnCostPatchToMessages(prev, parsed.clientId, parsed.patch);
                if (patched) {
                  messagesRef.current = patched;
                  return patched;
                }
                return prev;
              });
            }
          }
          return;
        }

        if (channel === 'local-db:task-tags:changed') {
          const catalog = normalizeTaskTags(payload.tags, 256);
          updateCachedTagCatalog(authScopeKeyRef.current, deviceId, catalog);
          setThreads((prev) => {
            let changed = false;
            const next = prev.map((th) => {
              if (th.executorId !== deviceId || !th.tags || th.tags.length === 0) return th;
              const reconciled = reconcileTaskTags(th.tags, catalog);
              changed = true;
              return { ...th, tags: reconciled };
            });
            if (changed) threadsRef.current = next;
            return changed ? next : prev;
          });
          scheduleThreadsSync(`push:${channel}`, false, [deviceId]);
          return;
        }

        if (
          channel === 'local-db:sessions:created' ||
          channel === 'local-db:sessions:patched' ||
          channel === 'local-db:project-aliases:changed' ||
          channel === 'local-db:recent-workdirs:changed' ||
          channel === 'sidebar-settings:project-aliases-changed' ||
          (channel === 'maker:remote-resources:changed' && payload.collectionId === 'teammates')
        ) {
          if (channel === 'local-db:sessions:patched' && threadKey) {
            const patch =
              payload.patch && typeof payload.patch === 'object'
                ? (payload.patch as Record<string, unknown>)
                : null;
            if (patch) {
              applySessionModelFieldsToThread(threadKey, patch, { authoritative: true });
              if ('agentSwitchIntent' in patch) {
                const nextIntent = normalizeThreadModelSwitchIntent(patch.agentSwitchIntent);
                modelSwitchIntentsByThreadRef.current.set(threadKey, nextIntent);
                if (threadKey === activeThreadIdRef.current) {
                  modelIntentRevisionRef.current += 1;
                  modelSwitchIntentRef.current = nextIntent;
                  setModelSwitchIntent(nextIntent);
                }
              }
              if (
                'title' in patch ||
                'pinnedAt' in patch ||
                'snoozedUntil' in patch ||
                'userSendAt' in patch ||
                'tags' in patch ||
                'orcaRole' in patch ||
                'orcaLeadSessionId' in patch ||
                'orcaRemoteLead' in patch
              ) {
                setThreads((prev) => {
                  let changed = false;
                  const next = prev.map((th) => {
                    if (th.id !== threadKey) return th;
                    changed = true;
                    const nextTitle =
                      typeof patch.title === 'string' && patch.title.trim()
                        ? patch.title.trim()
                        : th.title;
                    const nextPinnedAt =
                      'pinnedAt' in patch
                        ? typeof patch.pinnedAt === 'string' && patch.pinnedAt.trim()
                          ? patch.pinnedAt
                          : null
                        : th.pinnedAt;
                    const nextSnoozedUntil =
                      'snoozedUntil' in patch
                        ? typeof patch.snoozedUntil === 'string' && patch.snoozedUntil.trim()
                          ? patch.snoozedUntil
                          : null
                        : th.snoozedUntil;
                    const nextSnoozedAt =
                      'snoozedAt' in patch
                        ? typeof patch.snoozedAt === 'string' && patch.snoozedAt.trim()
                          ? patch.snoozedAt
                          : null
                        : 'snoozedUntil' in patch
                          ? nextSnoozedUntil
                            ? new Date().toISOString()
                            : null
                          : th.snoozedAt;
                    const nextUserSendAt =
                      'userSendAt' in patch
                        ? typeof patch.userSendAt === 'string' && patch.userSendAt.trim()
                          ? patch.userSendAt
                          : typeof patch.userSendAt === 'number' && Number.isFinite(patch.userSendAt)
                            ? new Date(patch.userSendAt).toISOString()
                            : null
                        : th.userSendAt;
                    const nextOrcaRole =
                      'orcaRole' in patch
                        ? typeof patch.orcaRole === 'string' && patch.orcaRole.trim()
                          ? patch.orcaRole.trim()
                          : null
                        : th.orcaRole;
                    const nextOrcaLeadSessionId =
                      'orcaLeadSessionId' in patch
                        ? typeof patch.orcaLeadSessionId === 'string' && patch.orcaLeadSessionId.trim()
                          ? patch.orcaLeadSessionId.trim()
                          : null
                        : th.orcaLeadSessionId;
                    const nextOrcaRemoteLead =
                      'orcaRemoteLead' in patch
                        ? parseOrcaRemoteLead(patch.orcaRemoteLead)
                        : th.orcaRemoteLead;
                    return {
                      ...th,
                      title: nextTitle,
                      pinnedAt: nextPinnedAt,
                      pinned: 'pinnedAt' in patch ? nextPinnedAt !== null : th.pinned,
                      snoozedUntil: nextSnoozedUntil,
                      snoozedAt: nextSnoozedAt,
                      userSendAt: nextUserSendAt,
                      orcaRole: nextOrcaRole,
                      orcaLeadSessionId: nextOrcaLeadSessionId,
                      orcaRemoteLead: nextOrcaRemoteLead,
                      ...('tags' in patch ? { tags: normalizeTaskTags(patch.tags) } : {}),
                    };
                  });
                  if (changed) threadsRef.current = next;
                  return changed ? next : prev;
                });
              }
            }
            const activityTs = parseMessageTimestamp(patch?.lastActivityAt ?? patch?.userSendAt);
            if (activityTs != null) {
              setThreads((prev) =>
                prev.map((t) =>
                  t.id === threadKey
                    ? { ...t, updatedAt: Math.max(t.updatedAt, activityTs) }
                    : t,
                ),
              );
            }
            if (patch && (patch.status === 'archived' || patch.status === 'deleted')) {
              // Apply terminal status locally to UI rows and the PWA attention badge (including
              // Buddy member attention keys) so hidden tabs that skip background refresh RPCs
              // neither keep stale rows nor resurrect previously deleted Buddy members.
              if (
                patch.status === 'deleted' ||
                (patch.status === 'archived' && statusModeRef.current === 'active')
              ) {
                const filtered = threadsRef.current.filter((t) => t.id !== threadKey);
                if (filtered.length !== threadsRef.current.length) {
                  threadsRef.current = filtered;
                  setThreads(filtered);
                }
              }
              setThreadActiveAttention(threadKey, false);
              void closeThreadNotifications(threadKey);
              const cachedActiveThreads = api.getCachedThreads('active')?.threads ?? [];
              const activeThreadsById = new Map<string, UnifiedThread>(
                cachedActiveThreads.map((t) => [t.id, t]),
              );
              if (statusModeRef.current === 'active') {
                for (const t of threadsRef.current) {
                  activeThreadsById.set(t.id, t);
                }
              }
              const reconciled = reconcileBuddyAttentionAfterTerminalThreadPatch(
                buddiesRef.current,
                [...activeThreadsById.values()],
                threadKey,
              );
              if (reconciled.changed) {
                for (const upd of reconciled.badgeUpdates) {
                  setThreadActiveAttention(upd.key, upd.needsAttention);
                }
                buddiesRef.current = reconciled.buddies;
                setBuddies(reconciled.buddies);
              }
            }
            if (patch && 'clearedAt' in patch && threadKey === activeThreadIdRef.current) {
              const nextClearedAt = parseMessageTimestamp(patch.clearedAt);
              if (nextClearedAt !== activeSessionClearedAtRef.current) {
                resetOlderMessagesState(false, nextClearedAt);
                const surviving =
                  nextClearedAt !== null
                    ? messagesRef.current.filter((m) => {
                        const ts = parseMessageTimestamp(m.createdAt);
                        return ts !== null && ts > nextClearedAt;
                      })
                    : messagesRef.current;
                messagesRef.current = surviving;
                setMessages(surviving);
                void loadMessagesForThread(threadKey, 'sessions:cleared', {
                  silent: true,
                  forceReplace: true,
                });
              }
            }
          }
          scheduleThreadsSync(`push:${channel}`, false, [deviceId]);
          return;
        }

        if (channel === 'local-db:sessions:activity' && threadKey) {
          const phase = typeof payload.phase === 'string' ? payload.phase : '';
          const classified = classifyActivityPhase(phase);
          const running = classified === 'running';
          if (running) liveInteractionIds.clear(threadKey);
          const needsInteraction = classified === 'interaction';
          const attention = typeof payload.attention === 'boolean' ? payload.attention : undefined;
          const compactDetail =
            typeof payload.compactDetail === 'string' ? payload.compactDetail.trim() : '';
          const completionNotification =
            typeof payload.completionNotification === 'string'
              ? payload.completionNotification
              : undefined;
          const completionToken =
            typeof payload.completionToken === 'string' && payload.completionToken.trim()
              ? payload.completionToken.trim()
              : undefined;
          const knownThread = threadsRef.current.find((t) => t.id === threadKey);
          const orcaWorker = isOrcaWorkerActivityThread(threadKey, knownThread, orcaRosterWorkerThreadIdsRef.current);
          const sidebarOnly = isSidebarOnlyActivity({
            orcaWorker,
            knownThread: knownThread !== undefined,
            attention,
            fromOrcaWorkerActivityHost: push.orcaWorkerActivityHost === true,
          });
          const capturedScope = authScopeKeyRef.current;
          const meta = resolveThreadNotificationMeta(threadKey);
          const outcome = notificationTrackerRef.current.recordActivityPhase({
            threadId: threadKey,
            phase,
            attention,
            completionNotification,
            completionToken,
            title: meta.title,
            completedBody: compactDetail || tRef.current('notifications.completedBody'),
            errorBody: compactDetail || tRef.current('notifications.errorBody'),
            interactionBody: compactDetail || tRef.current('notifications.interactionBody'),
            url: meta.url,
            accountScope: capturedScope || null,
            context: getNotificationContext(),
          });
          if (outcome.shouldCloseExisting) {
            void closeThreadNotifications(threadKey);
          }
          const activityDescriptor = notifiableActivityDescriptor(outcome.descriptor, sidebarOnly);
          if (activityDescriptor) {
            void showNaraNotification(
              activityDescriptor,
              (openPayload) => handleOpenNotificationRef.current(openPayload),
              () => Boolean(capturedScope) && authScopeKeyRef.current === capturedScope && notificationsEnabledRef.current,
            );
          }
          const listNeedsAttention = needsInteraction || attention === true;
          const attentionRose =
            (listNeedsAttention || attention === false || classified !== 'other') &&
            readReceiptGateRef.current.observeAttention(threadKey, listNeedsAttention);
          const newResult =
            completionToken !== undefined &&
            readReceiptGateRef.current.observeResult(threadKey, completionToken);
          if (attentionRose || newResult) setReadReceiptTick((n) => n + 1);
          if (listNeedsAttention) {
            setThreadActiveAttention(threadKey, true);
          } else if (
            attention === false ||
            classified === 'running' ||
            classified === 'completed' ||
            classified === 'error'
          ) {
            setThreadActiveAttention(threadKey, false);
          }
          const nextThreads = threadsRef.current.map((t) =>
            t.id === threadKey
              ? {
                  ...t,
                  running,
                  needsYou: listNeedsAttention
                    ? true
                    : attention === false ||
                        classified === 'running' ||
                        classified === 'completed' ||
                        classified === 'error'
                      ? false
                      : t.needsYou,
                  unreadAttention: liveInteractionIds.has(threadKey)
                    ? false
                    : nextUnreadAttention(t.unreadAttention, phase, attention),
                  waitingOn: needsInteraction
                    ? 'user'
                    : (classified === 'running' || classified === 'completed' || classified === 'error') &&
                        t.waitingOn === 'user'
                      ? 'none'
                      : t.waitingOn,
                  pendingInteractionCount: needsInteraction
                    ? Math.max(1, t.pendingInteractionCount)
                    : classified === 'running' || classified === 'completed' || classified === 'error'
                      ? 0
                      : t.pendingInteractionCount,
                }
              : t,
          );
          threadsRef.current = nextThreads;
          setThreads(nextThreads);
          setBuddies((prev) => {
            let changed = false;
            const next = prev.map((b) => {
              const members =
                statusModeRef.current === 'active' ? listThreadsForBuddy(nextThreads, b) : [];
              const belongs =
                b.canonicalThreadId === threadKey || members.some((t) => t.id === threadKey);
              if (!belongs) return b;
              let nextRunning = b.running;
              let nextNeedsYou = b.needsYou;
              if (members.length > 0) {
                nextRunning = members.some((t) => t.running);
                nextNeedsYou = members.some((t) => t.needsYou);
              } else {
                if (running) nextRunning = true;
                if (listNeedsAttention) nextNeedsYou = true;
              }
              if (nextRunning === b.running && nextNeedsYou === b.needsYou) return b;
              changed = true;
              return { ...b, running: nextRunning, needsYou: nextNeedsYou };
            });
            return changed ? next : prev;
          });
          if (threadKey === activeThreadIdRef.current) {
            liveStreamRevisionRef.current += 1;
            threadFreshRevisionRef.current += 1;
            clearAwaitingTurnStart();
            setInTurn(running);
            if (!running) {
              markInputProjectionTurnIdle(threadKey);
            }
          }
          return;
        }

        if (channel === SESSION_SYNC_CHANNEL && threadKey && threadKey === activeThreadIdRef.current) {
          const ev =
            payload.event && typeof payload.event === 'object'
              ? (payload.event as { type?: string; data?: Record<string, unknown> })
              : null;
          const persistId =
            typeof payload.persistId === 'string' && payload.persistId.trim()
              ? payload.persistId.trim()
              : null;
          if (ev?.type === 'text' && typeof ev.data?.text === 'string') {
            liveStreamRevisionRef.current += 1;
            threadFreshRevisionRef.current += 1;
            const snapshotText = ev.data.text;
            setStreaming((prev) =>
              applyStreamingText(prev, {
                chunk: snapshotText,
                full: true,
                persistId,
              }),
            );
            const stillRunning = ev.data.isFinal !== true;
            clearAwaitingTurnStart();
            setInTurn(stillRunning);
            if (!stillRunning) {
              markInputProjectionTurnIdle(threadKey);
            }
          } else if (payload.resyncRequired === true) {
            // History-only resync (no active text snapshot on host): clear stale streaming
            // immediately before fetching history so any newer deltas arriving mid-read survive.
            liveStreamRevisionRef.current += 1;
            threadFreshRevisionRef.current += 1;
            setStreaming(EMPTY_STREAMING);
          }
          if (payload.resyncRequired === true) {
            void loadMessagesForThread(threadKey, 'session-sync:resync', { silent: true });
          }
          return;
        }

        if (channel === 'maker:interaction-request' && threadKey && payload.request) {
          const req = payload.request as InteractionRequest;
          const capturedScope = authScopeKeyRef.current;
          const meta = resolveThreadNotificationMeta(threadKey);
          const notificationDescriptor = notificationTrackerRef.current.recordInteractionRequest({
            threadId: threadKey,
            requestId: typeof req.requestId === 'string' ? req.requestId : null,
            title: meta.title,
            body: formatInteractionNotificationBody(req),
            url: meta.url,
            accountScope: capturedScope || null,
            context: getNotificationContext(),
          });
          if (notificationDescriptor) {
            void showNaraNotification(
              notificationDescriptor,
              (openPayload) => handleOpenNotificationRef.current(openPayload),
              () => Boolean(capturedScope) && authScopeKeyRef.current === capturedScope && notificationsEnabledRef.current,
            );
          }
          setThreadActiveAttention(threadKey, true);
          liveInteractionIds.add(threadKey, typeof req.requestId === 'string' ? req.requestId : null);
          const nextThreads = threadsRef.current.map((t) =>
            t.id === threadKey
              ? {
                  ...t,
                  needsYou: true,
                  unreadAttention: false,
                  waitingOn: 'user' as const,
                  pendingInteractionCount: t.pendingInteractionCount + 1,
                }
              : t,
          );
          threadsRef.current = nextThreads;
          setThreads(nextThreads);
          setBuddies((prev) => {
            let changed = false;
            const next = prev.map((b) => {
              const belongs =
                b.canonicalThreadId === threadKey ||
                (statusModeRef.current === 'active' &&
                  listThreadsForBuddy(nextThreads, b).some((t) => t.id === threadKey));
              if (!belongs || b.needsYou) return b;
              changed = true;
              return { ...b, needsYou: true };
            });
            return changed ? next : prev;
          });
          if (threadKey === activeThreadIdRef.current) {
            threadFreshRevisionRef.current += 1;
            const existing = pendingInteractionsRef.current.find(
              (x) => (x.request?.requestId ?? x.requestId) === req.requestId,
            );
            const isStaleRevision =
              existing !== undefined &&
              typeof existing.request?.revision === 'number' &&
              typeof req.revision === 'number' &&
              req.revision < existing.request.revision;
            if (!isStaleRevision) {
              const nextPending = existing
                ? pendingInteractionsRef.current.map((x) =>
                    (x.request?.requestId ?? x.requestId) === req.requestId ? { request: req } : x,
                  )
                : [...pendingInteractionsRef.current, { request: req }];
              pendingInteractionsRef.current = nextPending;
              setPendingInteractions((prev) => {
                const prevMatch = prev.find(
                  (x) => (x.request?.requestId ?? x.requestId) === req.requestId,
                );
                if (!prevMatch) return [...prev, { request: req }];
                if (
                  typeof prevMatch.request?.revision === 'number' &&
                  typeof req.revision === 'number' &&
                  req.revision < prevMatch.request.revision
                ) {
                  return prev;
                }
                return prev.map((x) =>
                  (x.request?.requestId ?? x.requestId) === req.requestId ? { request: req } : x,
                );
              });
            }
            setPendingInteractionsKnown(true);
          }
          return;
        }

        if (channel === 'maker:input:projection' && threadKey && threadKey === activeThreadIdRef.current) {
          const normalized = normalizeInputProjection(payload);
          const accepted = applyInputProjection(threadKey, normalized);
          if (accepted && normalized?.turnInProgress === false) {
            clearAwaitingTurnStart();
            setInTurn(false);
          }
          return;
        }

        if (channel === 'maker:interaction-dismissed' && typeof payload.requestId === 'string') {
          const reqId = payload.requestId;
          liveInteractionIds.dismiss(reqId);
          threadFreshRevisionRef.current += 1;
          const dismissedThreadId = threadKey ?? activeThreadIdRef.current;
          const nextPending = pendingInteractionsRef.current.filter(
            (x) => (x.request?.requestId ?? x.requestId) !== reqId,
          );
          pendingInteractionsRef.current = nextPending;
          setPendingInteractions((prev) =>
            prev.filter((x) => (x.request?.requestId ?? x.requestId) !== reqId),
          );
          let remainingCount = 0;
          if (dismissedThreadId && dismissedThreadId === activeThreadIdRef.current) {
            remainingCount = nextPending.length;
          } else if (dismissedThreadId) {
            const target = threadsRef.current.find((t) => t.id === dismissedThreadId);
            remainingCount = Math.max(0, (target?.pendingInteractionCount ?? 1) - 1);
            if (target) {
              const updatedThreads = threadsRef.current.map((t) =>
                t.id === dismissedThreadId
                  ? { ...t, pendingInteractionCount: remainingCount }
                  : t,
              );
              threadsRef.current = updatedThreads;
              setThreads(updatedThreads);
            }
          }
          if (dismissedThreadId) {
            notificationTrackerRef.current.recordInteractionDismissed(dismissedThreadId, remainingCount);
            if (remainingCount === 0) {
              setThreadActiveAttention(dismissedThreadId, false);
              void closeThreadNotifications(dismissedThreadId);
            } else {
              void closeThreadNotifications(dismissedThreadId, reqId);
            }
          }
          scheduleThreadsSync('push:interaction-dismissed', false, [deviceId]);
          return;
        }

        if (channel === 'local-db:messages:deleted' && threadKey) {
          // Whichever task is on screen, what the rhythm strip remembers of this one is now stale.
          forgetWorkMemory(threadKey);
          if (threadKey === activeThreadIdRef.current) {
            clearOlderSpinnerTimer();
            olderLoadSeqRef.current += 1;
            loadingOlderThreadRef.current = null;
            setLoadingOlderMessages(false);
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
              void loadMessagesForThread(threadKey, 'messages:deleted', { silent: true });
            } else {
              if (deletedIds.size > 0) {
                const filtered = removeDeletedMessages(messagesRef.current, deletedIds);
                if (filtered !== messagesRef.current) {
                  messagesRef.current = filtered;
                  setMessages(filtered);
                }
              }
              void loadMessagesForThread(threadKey, 'messages:deleted', {
                silent: true,
                forceReplace: true,
              });
            }
          }
          return;
        }

        if (channel === HISTORY_WORK_PATCH_CHANNEL && threadKey) {
          if (threadKey === activeThreadIdRef.current && isHistoryWorkPatch(payload)) {
            threadFreshRevisionRef.current += 1;
            const applied = applyHistoryWorkPatchToMessages(messagesRef.current, payload);
            if (applied.matched) {
              messagesRef.current = applied.messages;
              setMessages(applied.messages);
            } else {
              scheduleCoalescedHistoryRefresh(threadKey, 'history-work-patch-resync');
            }
          }
          return;
        }

        if (channel === HISTORY_VIEW_CHANGED_CHANNEL && threadKey) {
          if (threadKey === activeThreadIdRef.current) {
            threadFreshRevisionRef.current += 1;
            scheduleCoalescedHistoryRefresh(threadKey, 'history-view-changed');
          }
          return;
        }

        if (channel === 'local-db:messages:created' && threadKey && payload.message) {
          const msg = payload.message as RawMessage;
          if (msg.role === 'user' && msg.clientId) {
            const createdClientId = msg.clientId;
            unsentRetryTracker.settle(threadKey, null, (clientId) => clientId === createdClientId);
          }
          const pendingForKey = pendingCreationsRef.current[threadKey];
          if (pendingForKey && isPendingCreationConfirmedByMessage(pendingForKey, msg)) {
            updatePendingCreations((prev) => {
              if (!prev[threadKey]) return prev;
              const next = { ...prev };
              delete next[threadKey];
              return next;
            });
            if (statusModeRef.current === 'active') {
              setThreads((prev) => {
                if (prev.some((item) => item.id === threadKey)) return prev;
                const next = [{ ...pendingForKey.optimisticThread, running: true }, ...prev];
                threadsRef.current = next;
                return next;
              });
            }
            scheduleThreadsSync('pending-reconciled-push', true, [deviceId]);
          }
          if ((msg.role === 'user' || msg.role === 'assistant') && typeof msg.content === 'string') {
            const preview = msg.content.replace(/\s+/g, ' ').trim();
            if (preview && !preview.startsWith('{') && !preview.startsWith('[')) {
              const nextPreview = preview.slice(0, 140);
              setThreads((prev) =>
                prev.map((t) => (t.id === threadKey ? { ...t, preview: nextPreview } : t)),
              );
            }
          }
          if (threadKey === activeThreadIdRef.current) {
            threadFreshRevisionRef.current += 1;
            setMessages((prev) => {
              if (isMessageCoveredByHistoryWork(msg, prev)) return prev;
              const next = upsertPushedMessage(prev, msg);
              messagesRef.current = next;
              return next;
            });
            if (msg.role === 'assistant') {
              setStreaming((prev) => reconcileStreamingOnAssistantMessage(prev, msg));
            }
          }
          return;
        }

        if (channel === 'maker:event' && threadKey && threadKey === activeThreadIdRef.current && payload.event) {
          liveStreamRevisionRef.current += 1;
          threadFreshRevisionRef.current += 1;
          const ev = payload.event as { type?: string; turnScope?: unknown; data?: Record<string, unknown> };
          // Live streaming text / thinking / tools / inTurn are applied authoritatively via
          // `thread-live-state` snapshots from `ThreadLiveStateStore` so Leader & Follower windows
          // never double-append deltas. Here we only trigger history reconciliation on turn end.
          if (ev.type === 'tool_use') {
            const data = ev.data;
            if (data && (data.name ?? data.toolName) === 'update_plan') {
              const toolUseId = data.toolUseId ?? data.id ?? data.callId;
              livePlanRewritesRef.current = [
                ...livePlanRewritesRef.current.filter(
                  (held) =>
                    held.threadId === threadKey &&
                    (held.event.toolUseId ?? held.event.id ?? held.event.callId) !== toolUseId,
                ),
                { threadId: threadKey, rev: liveStreamRevisionRef.current, event: data },
              ];
            }
            setMessages((prev) => {
              const next = applyLivePlanRewrite(prev, data) as RawMessage[];
              messagesRef.current = next;
              return next;
            });
          } else if (ev.type === 'status' && settlesMakerTurn(ev)) {
            livePlanRewritesRef.current = [];
            clearAwaitingTurnStart();
            markInputProjectionTurnIdle(threadKey);
            reconcileHistoryOnTurnEnd(threadKey, 'maker:status-idle');
          } else if (endsMakerTurn(ev)) {
            livePlanRewritesRef.current = [];
            clearAwaitingTurnStart();
            markInputProjectionTurnIdle(threadKey);
            reconcileHistoryOnTurnEnd(threadKey, `maker:${ev.type}`);
          }
        }
      }
    });
  }, [
    appendLog,
    applyHydratedThreadsSnapshot,
    applyInputProjection,
    clearAwaitingTurnStart,
    formatInteractionNotificationBody,
    getNotificationContext,
    loadMessagesForThread,
    markInputProjectionTurnIdle,
    reconcileHistoryOnTurnEnd,
    resolveThreadNotificationMeta,
    scheduleCoalescedHistoryRefresh,
    scheduleThreadsSync,
    setThreadActiveAttention,
    subscribeActiveThread,
    syncActiveAttentionSnapshot,
    updatePendingCreations,
  ]);

  const threadById = useMemo(() => {
    const map = new Map<string, UnifiedThread>(threads.map((t) => [t.id, t]));
    for (const entry of Object.values(pendingCreationsById)) {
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
  }, [threads, buddies, deepLinkThread, pendingCreationsById, runners]);
  const scheduleIndex = useMemo(() => buildThreadScheduleIndex(schedules), [schedules]);
  const nonBuddyThreads = useMemo(
    () =>
      projectSidebarThreadsWithOrca(
        applyScheduleBindingsToThreads(
          mergeThreadsWithPendingCreations(
            threads.filter((t) => !t.isBuddyThread),
            pendingCreationsById,
            statusMode,
          ),
          scheduleIndex,
        ),
        statusMode,
      ),
    [threads, pendingCreationsById, statusMode, scheduleIndex],
  );
  const effectiveBackgroundRoute = resolveBackgroundWorkspaceRoute(route, backgroundRoute, statusMode);
  const workspaceNavSection: 'buddy' | 'threads' | 'automations' | 'projects' =
    effectiveBackgroundRoute.kind === 'buddy'
      ? 'buddy'
      : effectiveBackgroundRoute.kind === 'automations'
        ? 'automations'
        : effectiveBackgroundRoute.kind === 'projects'
          ? 'projects'
          : 'threads';
  const selectedProjectId =
    effectiveBackgroundRoute.kind === 'projects' ? (effectiveBackgroundRoute.projectId ?? null) : null;
  const projectOrders = useProjectOrders(runners, authScopeKey);
  const projectsPage = useProjects({
    enabled: workspaceNavSection === 'projects',
    scope: authScopeKey,
    runners,
    threads,
    threadLimit: limitPerRunner,
  });
  const [newProjectOpen, setNewProjectOpen] = useState(false);
  // A project is made of active threads: arriving from the archive would show every project
  // empty, and the sidebar's first page of threads would leave out older ones, so Projects asks
  // each device for as many as it gives.
  useEffect(() => {
    if (workspaceNavSection !== 'projects') return;
    if (statusMode !== 'active') {
      setStatusMode('active');
      return;
    }
    if (limitPerRunnerRef.current < MAX_THREADS_PER_RUNNER) showOlderThreads('projects');
  }, [workspaceNavSection, statusMode, showOlderThreads]);

  const activeBuddy = useMemo(() => {
    if (effectiveBackgroundRoute.kind === 'buddy') {
      const fromRoute = resolveBuddyFromRoute(effectiveBackgroundRoute.buddyId, buddies);
      if (fromRoute) return fromRoute;
    }
    return activeBuddyId ? buddies.find((b) => b.id === activeBuddyId) ?? null : buddies[0] ?? null;
  }, [effectiveBackgroundRoute, activeBuddyId, buddies]);
  const activeBuddyThreads = useMemo(
    () => (activeBuddy ? listThreadsForBuddy(threads, activeBuddy) : []),
    [threads, activeBuddy],
  );
  const activeThread = activeThreadId ? threadById.get(activeThreadId) ?? null : null;
  activeThreadRef.current = activeThread;
  const activeSideChatBoundary = sideChatHistoryBoundary(
    activeThread,
    sideChatCreatedAtByThreadRef.current,
  );
  const visibleHistory = useMemo(
    () => historyAfterBoundary(messages, activeSideChatBoundary),
    [messages, activeSideChatBoundary],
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
      (activeBuddyThreads.some((t) => t.id === activeThread.id) ||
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
    ? getThreadTabsState(threadTabsByThread, activeThread.id)
    : EMPTY_THREAD_TABS_STATE;
  const routeTabIdForActiveThread =
    activeThread &&
    (effectiveBackgroundRoute.kind === 'threads' || effectiveBackgroundRoute.kind === 'buddy') &&
    effectiveBackgroundRoute.threadId === activeThread.id
      ? effectiveBackgroundRoute.tabId ?? THREAD_CHAT_TAB_ID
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

  const [orcaModalMode, setOrcaModalMode] = useState<OrcaWorkerModalMode | null>(null);
  const [orcaEndCollabLeadId, setOrcaEndCollabLeadId] = useState<string | null>(null);
  const [orcaStartPolicy, setOrcaStartPolicy] = useState<{
    threadId: string;
    enabled: boolean;
  } | null>(null);

  const activeIsOrcaLead = isOrcaLeadThread(activeThread);
  const eligibleForOrcaStart = Boolean(
    activeThread &&
      !activeIsOrcaLead &&
      !isOrcaWorkerThread(activeThread) &&
      !activeThread.orcaRemoteLead &&
      !activeThread.isBuddyThread &&
      activeThread.status === 'active' &&
      activeThread.executorOnline &&
      controller?.status === 'online',
  );

  // Check Lead runner's collaboration policy before offering Start Collaboration.
  useEffect(() => {
    if (!eligibleForOrcaStart || !activeThread) {
      setOrcaStartPolicy(null);
      return;
    }
    let cancelled = false;
    const targetId = activeThread.id;
    const workspaceKind: 'project' | 'dialogue' =
      activeThread.workspaceKind === 'dialogue' || !activeThread.workingDir ? 'dialogue' : 'project';
    void api
      .getOrcaCollabPolicy(activeThread.executorId, workspaceKind, activeThread.workingDir)
      .then((policy) => {
        if (!cancelled) {
          setOrcaStartPolicy({ threadId: targetId, enabled: policy.enabled && !policy.unsupported });
        }
      })
      .catch(() => {
        if (!cancelled) setOrcaStartPolicy({ threadId: targetId, enabled: false });
      });
    return () => {
      cancelled = true;
    };
  }, [
    eligibleForOrcaStart,
    activeThread?.id,
    activeThread?.executorId,
    activeThread?.workspaceKind,
    activeThread?.workingDir,
  ]);

  const canStartOrcaCollab = Boolean(
    eligibleForOrcaStart &&
      activeThread &&
      orcaStartPolicy?.threadId === activeThread.id &&
      orcaStartPolicy.enabled,
  );

  // Dismiss any collaboration modal when navigating away from its opening Lead.
  useEffect(() => {
    if (orcaModalMode && orcaModalMode.leadThreadId !== activeThread?.id) {
      setOrcaModalMode(null);
    }
    if (orcaEndCollabLeadId && orcaEndCollabLeadId !== activeThread?.id) {
      setOrcaEndCollabLeadId(null);
    }
  }, [activeThread?.id, orcaModalMode, orcaEndCollabLeadId]);

  // Redirect direct visits to an active Orca worker thread URL to its owning Lead with `?worker=...`.
  // Archived worker transcripts stay directly viewable because archived sessions are omitted from active rosters.
  useEffect(() => {
    if (!activeThread || !auth?.authenticated) return;
    if (activeThread.status !== 'active') return;
    const isDirectWorker =
      isOrcaWorkerThread(activeThread) ||
      Boolean(activeThread.orcaRemoteLead && activeThread.orcaRemoteLead.releasedAt == null);
    if (!isDirectWorker) return;
    let cancelled = false;
    const canOpenLeadCollab = (leadThreadKey: string): boolean => {
      if (controller?.status !== 'online') return false;
      const parsedLead = parseThreadKey(leadThreadKey);
      if (!parsedLead) return false;
      const cachedLead = threadsRef.current.find((t) => t.id === leadThreadKey);
      if (cachedLead && cachedLead.status !== 'active') return false;
      const leadRunner = runners.find((r) => r.deviceId === parsedLead.executorId);
      if (leadRunner) {
        return leadRunner.online;
      }
      return Boolean(cachedLead?.executorOnline);
    };
    const redirectToLead = (leadThreadKey: string) => {
      if (cancelled || !leadThreadKey || leadThreadKey === activeThread.id) return;
      if (!canOpenLeadCollab(leadThreadKey)) return;
      // Preserve `#msg=<clientId>` anchor when redirecting a shared Worker message link.
      navigate(
        {
          kind: 'threads',
          statusMode: 'active',
          threadId: leadThreadKey,
          workerId: activeThread.sessionId,
        },
        true,
        { preserveHash: true },
      );
    };
    const knownLeadKey = resolveOrcaLeadThreadKeyForWorker(activeThread);
    if (knownLeadKey) {
      redirectToLead(knownLeadKey);
      return () => {
        cancelled = true;
      };
    }
    if (controller?.status === 'online' && activeThread.executorOnline) {
      void api
        .getOrcaLeadByWorkerThread(activeThread.id)
        .then((leadKey) => {
          if (leadKey) redirectToLead(leadKey);
        })
        .catch(() => undefined);
    }
    return () => {
      cancelled = true;
    };
  }, [activeThread, auth?.authenticated, controller?.status, navigate, runners]);

  const syncActiveThreadWorkerInUrl = useCallback(
    (workerSessionId: string | null) => {
      const curRoute = routeRef.current;
      const sameWorker =
        (curRoute.kind === 'threads' || curRoute.kind === 'buddy') &&
        curRoute.workerId === (workerSessionId ?? undefined);
      if (curRoute.kind === 'threads' && curRoute.threadId) {
        const nextRoute: NaraRoute = {
          ...curRoute,
          ...(workerSessionId ? { workerId: workerSessionId } : { workerId: undefined }),
        };
        navigate(nextRoute, true, { preserveHash: sameWorker });
      } else if (curRoute.kind === 'buddy' && curRoute.threadId) {
        const nextRoute: NaraRoute = {
          ...curRoute,
          ...(workerSessionId ? { workerId: workerSessionId } : { workerId: undefined }),
        };
        navigate(nextRoute, true, { preserveHash: sameWorker });
      }
    },
    [navigate],
  );

  // A Lead's Worker is on screen, in place of the Lead, for as long as the route names it.
  const orcaWorkerViewOpen = Boolean(activeIsOrcaLead && routeWorkerIdForActiveThread);
  const leadPaneHiddenByCollab = orcaWorkerViewOpen || orcaModalMode !== null;
  leadPaneHiddenByCollabRef.current = leadPaneHiddenByCollab;
  useEffect(() => {
    setReadReceiptTick((n) => n + 1);
  }, [leadPaneHiddenByCollab]);

  const orcaTeam = useOrcaTeam({
    leadThread: activeThread,
    routeWorkerId: routeWorkerIdForActiveThread,
    workerVisible: orcaWorkerViewOpen && !isOverlayOpen,
    controllerOnline: controller?.status === 'online',
    onSyncRouteWorkerId: syncActiveThreadWorkerInUrl,
  });
  const orcaLeadOnline = Boolean(activeThread?.executorOnline && controller?.status === 'online');

  // The open Lead's Workers: its roster once the host has answered, and until then (or while
  // its device cannot be asked) the Worker threads this browser already synced.
  const activeLeadWorkerThreads = useMemo(() => {
    if (!activeThread || !activeIsOrcaLead) return EMPTY_THREADS;
    if (orcaTeam.rosterLoaded) {
      return buildRosterWorkerThreads(
        activeThread,
        orcaTeam.workers,
        (threadId) => threadById.get(threadId),
        runners,
      );
    }
    const synced = listSyncedWorkerThreads(activeThread.id, nonBuddyThreads);
    return synced.length > 0 ? synced : EMPTY_THREADS;
  }, [activeThread, activeIsOrcaLead, orcaTeam.rosterLoaded, orcaTeam.workers, threadById, runners, nonBuddyThreads]);
  useEffect(() => {
    orcaRosterWorkerThreadIdsRef.current = orcaTeam.rosterLoaded
      ? new Set(activeLeadWorkerThreads.map((worker) => worker.id))
      : new Set();
  }, [orcaTeam.rosterLoaded, activeLeadWorkerThreads]);
  const sidebarThreads = useMemo(() => {
    if (!activeThread || !orcaTeam.rosterLoaded || statusMode !== 'active') return nonBuddyThreads;
    const listed = nonBuddyThreads.some((th) => th.id === activeThread.id);
    // A Lead opened from a link can be older than the pages of the list loaded so far. Its row
    // is the only way to its Workers, so it is listed while it is open.
    const appended =
      !listed &&
      activeLeadWorkerThreads.length > 0 &&
      activeThread.status === 'active' &&
      !activeThread.isBuddyThread;
    if (!listed && !appended) return nonBuddyThreads;
    // A Worker on another device is listed on its own while its Lead is offline or not loaded;
    // under the Lead's row it is a child row, and only that.
    const workerIds = new Set(activeLeadWorkerThreads.map((worker) => worker.id));
    const next: UnifiedThread[] = [];
    for (const th of nonBuddyThreads) {
      if (th.id === activeThread.id) next.push(attachOrcaWorkers(th, activeLeadWorkerThreads));
      else if (!workerIds.has(th.id)) next.push(th);
    }
    if (appended) next.push(attachOrcaWorkers(activeThread, activeLeadWorkerThreads));
    return next;
  }, [activeThread, orcaTeam.rosterLoaded, statusMode, nonBuddyThreads, activeLeadWorkerThreads]);
  const orcaWorkerViewThread = useMemo(
    () =>
      orcaWorkerViewOpen && activeThread
        ? resolveWorkerViewThread(
            activeThread,
            activeLeadWorkerThreads,
            orcaTeam.selectedWorker,
            routeWorkerIdForActiveThread,
            !orcaTeam.rosterLoaded && !orcaLeadOnline,
          )
        : null,
    [
      orcaWorkerViewOpen,
      activeThread,
      activeLeadWorkerThreads,
      orcaTeam.selectedWorker,
      orcaTeam.rosterLoaded,
      orcaLeadOnline,
      routeWorkerIdForActiveThread,
    ],
  );
  const orcaWorkerViewThreadId = orcaWorkerViewThread?.id ?? null;
  orcaWorkerViewRef.current =
    orcaWorkerViewOpen && activeThread
      ? { leadThreadId: activeThread.id, workerThreadId: orcaWorkerViewThreadId }
      : null;
  // The route's Worker can turn up after the route did; the route-change pass has run by then.
  useEffect(() => {
    if (
      orcaWorkerViewThreadId &&
      getViewedThreadId() === orcaWorkerViewThreadId &&
      document.visibilityState === 'visible'
    ) {
      void closeThreadNotifications(orcaWorkerViewThreadId);
    }
  }, [orcaWorkerViewThreadId, getViewedThreadId]);

  // A `?worker=` that names nobody on the team, such as a Worker archived since the link was
  // made, falls back to the Lead. The roster here may be the stale one, so that waits for a
  // roster asked for after the link was opened; a request that fails leaves the link alone.
  // Under Settings or Status the URL is the overlay's, so it waits for the workspace to be back.
  const unresolvedWorkerRouteKey =
    orcaWorkerViewOpen &&
    !isOverlayOpen &&
    activeThread &&
    !orcaWorkerViewThread &&
    orcaTeam.rosterLoaded &&
    !orcaTeam.loading &&
    orcaLeadOnline
      ? `${activeThread.id}::${routeWorkerIdForActiveThread}`
      : null;
  const [missingWorkerRouteKey, setMissingWorkerRouteKey] = useState<string | null>(null);
  const recheckingWorkerRouteKeyRef = useRef<string | null>(null);
  const refreshOrcaWorkers = orcaTeam.refreshWorkers;
  const orcaRosterWorkers = orcaTeam.workers;
  useEffect(() => {
    if (!unresolvedWorkerRouteKey) {
      recheckingWorkerRouteKeyRef.current = null;
      setMissingWorkerRouteKey(null);
      return;
    }
    if (missingWorkerRouteKey === unresolvedWorkerRouteKey) {
      syncActiveThreadWorkerInUrl(null);
      return;
    }
    // One look per link; after a failed one, the next roster to arrive (`orcaRosterWorkers`) looks again.
    if (recheckingWorkerRouteKeyRef.current === unresolvedWorkerRouteKey) return;
    recheckingWorkerRouteKeyRef.current = unresolvedWorkerRouteKey;
    const key = unresolvedWorkerRouteKey;
    void refreshOrcaWorkers().then((ok) => {
      if (ok) setMissingWorkerRouteKey(key);
      else if (recheckingWorkerRouteKeyRef.current === key) recheckingWorkerRouteKeyRef.current = null;
    });
  }, [
    unresolvedWorkerRouteKey,
    missingWorkerRouteKey,
    orcaRosterWorkers,
    refreshOrcaWorkers,
    syncActiveThreadWorkerInUrl,
  ]);
  // Why the route's Worker is not on screen yet.
  const orcaWorkerPending: 'loading' | 'unavailable' | 'offline' = !orcaLeadOnline
    ? 'offline'
    : orcaTeam.rosterFailed
      ? 'unavailable'
      : 'loading';

  const orcaAtWorkerLimit =
    orcaWorkerSlotState(orcaTeam.workers, orcaTeam.settings) === 'hard';
  const activeThreadCollabHeaderAction =
    activeThread?.taskMove ? undefined : activeIsOrcaLead && activeThread ? (
      <OrcaLeadMenu
        isMobile={isMobile}
        canAddWorker={orcaLeadOnline && !orcaAtWorkerLimit}
        workerLimit={orcaAtWorkerLimit ? orcaTeam.settings.workerHardLimit : null}
        onAddWorker={() => setOrcaModalMode({ kind: 'create', leadThreadId: activeThread.id })}
        onEndCollab={() => setOrcaEndCollabLeadId(activeThread.id)}
      />
    ) : canStartOrcaCollab && activeThread ? (
      <button
        type="button"
        className="nara-icon-btn"
        onClick={() => setOrcaModalMode({ kind: 'start', leadThreadId: activeThread.id })}
        title={t('orca.action.start')}
        aria-label={t('orca.action.start')}
      >
        <Users size={14} strokeWidth={1.85} />
      </button>
    ) : undefined;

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

  // Persist the last viewed conversation route in IndexedDB so reopening `/` after killing
  // the browser restores the previously viewed session/conversation immediately from local cache.
  useEffect(() => {
    if (!auth?.authenticated) return;
    if (route.kind === 'threads' && route.threadId) {
      void api.saveScopePrefs({
        lastViewedRoute: {
          kind: 'threads',
          statusMode: route.statusMode,
          threadId: route.threadId,
          ...(route.tabId ? { tabId: route.tabId } : {}),
          ...(route.workerId ? { workerId: route.workerId } : {}),
        },
      });
    } else if (route.kind === 'buddy') {
      void api.saveScopePrefs({
        lastViewedRoute: {
          kind: 'buddy',
          buddyId: route.buddyId,
          ...(route.threadId ? { threadId: route.threadId } : {}),
          ...(route.tabId ? { tabId: route.tabId } : {}),
          ...(route.workerId ? { workerId: route.workerId } : {}),
        },
      });
    }
  }, [auth?.authenticated, route]);

  // Hydrate explicit URL routes (/, /buddies/..., /threads/:exec/:sess) on reload, Back/Forward, or shared link
  useEffect(() => {
    if (!auth?.authenticated) return;
    if (route.kind === 'root') {
      const savedRoute = api.getLastScopePrefs()?.lastViewedRoute;
      if (savedRoute?.kind === 'threads' && savedRoute.threadId) {
        const targetStatus = savedRoute.statusMode === 'archived' ? 'archived' : 'active';
        if (isMobile) setMobileDrawerOpen(false);
        navigate(
          {
            kind: 'threads',
            statusMode: targetStatus,
            threadId: savedRoute.threadId,
            ...(savedRoute.tabId ? { tabId: savedRoute.tabId } : {}),
            ...(savedRoute.workerId ? { workerId: savedRoute.workerId } : {}),
          },
          true,
        );
        return;
      }
      if (savedRoute?.kind === 'buddy' && savedRoute.buddyId) {
        if (isMobile) setMobileDrawerOpen(false);
        navigate(
          {
            kind: 'buddy',
            buddyId: savedRoute.buddyId,
            ...(savedRoute.threadId ? { threadId: savedRoute.threadId } : {}),
            ...(savedRoute.tabId ? { tabId: savedRoute.tabId } : {}),
            ...(savedRoute.workerId ? { workerId: savedRoute.workerId } : {}),
          },
          true,
        );
        return;
      }
      navigate(resolveDefaultHomeRoute(statusModeRef.current), true);
      return;
    }
    const reconcileUrlTabForResolvedThread = (threadId: string, urlTabId?: string, urlLine?: number) => {
      const existing = getThreadTabsState(threadTabsRef.current, threadId);
      if (!urlTabId) {
        if (existing.tabs.length > 0 && existing.activeTabId !== THREAD_CHAT_TAB_ID) {
          updateThreadTabs(threadId, (prev) =>
            selectThreadTab(prev, threadId, THREAD_CHAT_TAB_ID),
          );
        }
        return;
      }
      const urlTab = existing.tabs.find((t) => t.id === urlTabId);
      if (urlTab) {
        if (fileTabLine(urlTab) !== urlLine) {
          updateThreadTabs(threadId, (prev) =>
            openThreadFeatureTab(prev, threadId, withFileTabLine(urlTab, urlLine)),
          );
        } else if (existing.activeTabId !== urlTabId) {
          updateThreadTabs(threadId, (prev) => selectThreadTab(prev, threadId, urlTabId));
        }
      } else {
        const parsedTab = parseFeatureTabFromId(urlTabId);
        if (parsedTab) {
          updateThreadTabs(threadId, (prev) => openThreadFeatureTab(prev, threadId, parsedTab));
        }
      }
    };
    const attemptEpochKey = `${syncDiag.lastThreadsSyncAt ?? 0}|${onlineRunnerSignature}`;

    const tryHydrateDeepLink = (targetId: string, navKind: 'buddy' | 'threads') => {
      if (deepLinkInFlightRef.current.has(targetId)) return;

      // Before waiting on a live Desktop sync, check both cached status snapshots and
      // IndexedDB message transcripts so cold browser restarts display the thread right away.
      const otherStatus: 'active' | 'archived' =
        statusModeRef.current === 'archived' ? 'active' : 'archived';
      const cachedInOtherSnapshot = api
        .getCachedThreads(otherStatus)
        ?.threads.find((t) => t.id === targetId);
      if (cachedInOtherSnapshot) {
        deepLinkFailedKeyRef.current.delete(targetId);
        setDeepLinkThread(cachedInOtherSnapshot);
        const cur = routeRef.current;
        if (cur.kind === navKind && cur.threadId === targetId) {
          reconcileUrlTabForResolvedThread(targetId, cur.tabId, cur.line);
        }
        void openThread(cachedInOtherSnapshot, navKind, { syncUrl: false });
        return;
      }

      if (!deepLinkCacheCheckedRef.current.has(targetId)) {
        const startAuthScope = authScopeKeyRef.current;
        const startModelPatchRev = sessionModelPatchRevRef.current.get(targetId) ?? 0;
        deepLinkCacheCheckedRef.current.add(targetId);
        deepLinkInFlightRef.current.add(targetId);
        void api
          .getCachedThreadMessages(targetId)
          .then((cached) => {
            deepLinkInFlightRef.current.delete(targetId);
            if (authScopeKeyRef.current !== startAuthScope) return;
            const cur = routeRef.current;
            if (cur.kind !== navKind || cur.threadId !== targetId) return;
            if (cached) {
              const synth = synthesizeDeepLinkThread(targetId, cached.session, runners);
              if (synth) {
                deepLinkFailedKeyRef.current.delete(targetId);
                if (navKind === 'buddy') synth.isBuddyThread = true;
                deepLinkThreadRef.current = synth;
                setDeepLinkThread(synth);
                if (cached.session) {
                  applySessionModelFieldsToThread(targetId, cached.session, {
                    readStartedAtRev: startModelPatchRev,
                  });
                }
                reconcileUrlTabForResolvedThread(targetId, cur.tabId, cur.line);
                void openThread(deepLinkThreadRef.current ?? synth, navKind, { syncUrl: false });
                return;
              }
            }
            if (syncDiag.lastThreadsSyncAt !== null) {
              tryHydrateDeepLink(targetId, navKind);
            }
          })
          .catch(() => {
            deepLinkInFlightRef.current.delete(targetId);
            if (authScopeKeyRef.current !== startAuthScope) return;
            if (syncDiag.lastThreadsSyncAt !== null) {
              const cur = routeRef.current;
              if (cur.kind === navKind && cur.threadId === targetId) {
                tryHydrateDeepLink(targetId, navKind);
              }
            }
          });
        return;
      }

      if (syncDiag.lastThreadsSyncAt === null) return;
      if (deepLinkFailedKeyRef.current.get(targetId) === attemptEpochKey) return;

      const startAuthScope = authScopeKeyRef.current;
      deepLinkInFlightRef.current.add(targetId);
      setDeepLinkUnavailableId(null);
      setLoadingMessages(true);
      const startModelPatchRev = sessionModelPatchRevRef.current.get(targetId) ?? 0;
      void api
        .getThreadMessages(targetId, 80)
        .then((data) => {
          deepLinkInFlightRef.current.delete(targetId);
          if (authScopeKeyRef.current !== startAuthScope) return;
          const cur = resolveBackgroundWorkspaceRoute(
            routeRef.current,
            backgroundRouteRef.current,
            statusModeRef.current,
          );
          if (cur.kind !== navKind || cur.threadId !== targetId) return;
          const synth = synthesizeDeepLinkThread(targetId, data.session, runners);
          if (!synth) {
            deepLinkFailedKeyRef.current.set(targetId, attemptEpochKey);
            setDeepLinkUnavailableId(targetId);
            setLoadingMessages(false);
            return;
          }
          deepLinkFailedKeyRef.current.delete(targetId);
          if (navKind === 'buddy') synth.isBuddyThread = true;
          setDeepLinkThread(synth);
          reconcileUrlTabForResolvedThread(targetId, cur.tabId, cur.line);
          void openThread(synth, navKind, {
            syncUrl: false,
            prefetchedData: data,
            prefetchedModelPatchRev: startModelPatchRev,
          });
        })
        .catch(() => {
          deepLinkInFlightRef.current.delete(targetId);
          if (authScopeKeyRef.current !== startAuthScope) return;
          const cur = resolveBackgroundWorkspaceRoute(
            routeRef.current,
            backgroundRouteRef.current,
            statusModeRef.current,
          );
          if (cur.kind === navKind && cur.threadId === targetId) {
            deepLinkFailedKeyRef.current.set(targetId, attemptEpochKey);
            setDeepLinkUnavailableId(targetId);
            setLoadingMessages(false);
          }
        });
    };

    const workspace = effectiveBackgroundRoute;

    if (workspace.kind === 'buddy') {
      const targetBuddy = resolveBuddyFromRoute(workspace.buddyId, buddies);
      if (targetBuddy && activeBuddyId !== targetBuddy.id) {
        setActiveBuddyId(targetBuddy.id);
        try {
          localStorage.setItem(LAST_BUDDY_STORAGE_KEY, targetBuddy.id);
        } catch {
          // Ignore storage errors
        }
      }
      if (workspace.threadId) {
        if (activeThreadIdRef.current !== workspace.threadId) {
          const found = threadById.get(workspace.threadId);
          if (found) {
            deepLinkFailedKeyRef.current.delete(workspace.threadId);
            reconcileUrlTabForResolvedThread(workspace.threadId, workspace.tabId, workspace.line);
            void openThread(found, 'buddy', { syncUrl: false });
          } else {
            if (activeThreadIdRef.current !== null) {
              activeThreadIdRef.current = null;
              setActiveThreadId(null);
            }
            tryHydrateDeepLink(workspace.threadId, 'buddy');
          }
        } else {
          reconcileUrlTabForResolvedThread(workspace.threadId, workspace.tabId, workspace.line);
        }
      } else if (targetBuddy) {
        const primary = pickPrimaryThreadForBuddy(threads, targetBuddy) ?? buildBuddyCanonicalStub(targetBuddy);
        if (primary) {
          if (activeThreadIdRef.current !== primary.id) {
            void openThread(primary, 'buddy', { syncUrl: false });
          }
        } else if (activeThreadIdRef.current !== null) {
          activeThreadIdRef.current = null;
          messageLoadSeqRef.current += 1;
          setActiveThreadId(null);
          resetOlderMessagesState(false, null);
          messagesRef.current = [];
          setMessages([]);
          setPendingInteractions([]);
          resetInputProjection();
          setStreaming(EMPTY_STREAMING);
          setInTurn(false);
          setLoadingMessages(false);
        }
      } else if (activeThreadIdRef.current !== null) {
        activeThreadIdRef.current = null;
        messageLoadSeqRef.current += 1;
        setActiveThreadId(null);
        resetOlderMessagesState(false, null);
        messagesRef.current = [];
        setMessages([]);
        setPendingInteractions([]);
        resetInputProjection();
        setStreaming(EMPTY_STREAMING);
        setInTurn(false);
        setLoadingMessages(false);
      }
      return;
    }

    if (workspace.kind === 'threads') {
      if (workspace.statusMode !== statusMode) {
        setStatusMode(workspace.statusMode);
      }
      if (!workspace.threadId) {
        if (activeThreadIdRef.current !== null) {
          activeThreadIdRef.current = null;
          setActiveThreadId(null);
        }
        setDeepLinkUnavailableId(null);
        return;
      }
      if (activeThreadIdRef.current === workspace.threadId) {
        reconcileUrlTabForResolvedThread(workspace.threadId, workspace.tabId, workspace.line);
        return;
      }
      const found = threadById.get(workspace.threadId);
      if (found) {
        deepLinkFailedKeyRef.current.delete(workspace.threadId);
        reconcileUrlTabForResolvedThread(workspace.threadId, workspace.tabId, workspace.line);
        void openThread(found, 'threads', { syncUrl: false });
      } else {
        if (activeThreadIdRef.current !== null) {
          activeThreadIdRef.current = null;
          setActiveThreadId(null);
        }
        tryHydrateDeepLink(workspace.threadId, 'threads');
      }
    }
  }, [
    auth?.authenticated,
    route,
    effectiveBackgroundRoute,
    buddies,
    threads,
    runners,
    onlineRunnerSignature,
    threadById,
    activeBuddyId,
    statusMode,
    isMobile,
    syncDiag.lastThreadsSyncAt,
    navigate,
    openThread,
    applySessionModelFieldsToThread,
    updateThreadTabs,
  ]);

  const handleSelectThreadTab = useCallback(
    (tabId: string) => {
      const threadId = activeThreadIdRef.current;
      if (!threadId) return;
      const nextMap = updateThreadTabs(threadId, (prev) => selectThreadTab(prev, threadId, tabId));
      const resolved = resolveActiveThreadTabId(getThreadTabsState(nextMap, threadId), tabId);
      syncActiveThreadTabInUrl(threadId, resolved);
    },
    [syncActiveThreadTabInUrl, updateThreadTabs],
  );

  const handleOpenFeatureTab = useCallback(
    (tab: ThreadFeatureTab) => {
      const threadId = activeThreadIdRef.current;
      if (!threadId) return;
      updateThreadTabs(threadId, (prev) => openThreadFeatureTab(prev, threadId, tab));
      syncActiveThreadTabInUrl(threadId, tab.id);
    },
    [syncActiveThreadTabInUrl, updateThreadTabs],
  );

  const handleCloseFeatureTab = useCallback(
    (tabId: string) => {
      const threadId = activeThreadIdRef.current;
      if (!threadId || tabId === THREAD_CHAT_TAB_ID) return;
      const curRoute = routeRef.current;
      const displayedTabId =
        (curRoute.kind === 'threads' || curRoute.kind === 'buddy') && curRoute.threadId === threadId
          ? curRoute.tabId ?? THREAD_CHAT_TAB_ID
          : undefined;
      const nextMap = updateThreadTabs(threadId, (prev) =>
        closeThreadFeatureTab(prev, threadId, tabId, Date.now(), displayedTabId),
      );
      const nextActiveTabId = resolveActiveThreadTabId(getThreadTabsState(nextMap, threadId));
      syncActiveThreadTabInUrl(threadId, nextActiveTabId);
    },
    [syncActiveThreadTabInUrl, updateThreadTabs],
  );

  const leaveActiveThread = useCallback(
    (targetThreadId: string, buddyFallback?: UnifiedThread | null) => {
      if (activeThreadIdRef.current !== targetThreadId) return;
      const cur = routeRef.current;
      if (cur.kind === 'buddy' && buddyFallback) {
        void openThread(buddyFallback, 'buddy', { buddyId: cur.buddyId });
        return;
      }
      if (subscribedThreadIdRef.current === targetThreadId) {
        subscribedThreadIdRef.current = null;
        void api.unsubscribeThread(targetThreadId).catch(() => undefined);
      }
      if (pendingSubscribeThreadIdRef.current === targetThreadId) {
        pendingSubscribeThreadIdRef.current = null;
      }
      activeThreadIdRef.current = null;
      messageLoadSeqRef.current += 1;
      setActiveThreadId(null);
      resetOlderMessagesState(false, null);
      messagesRef.current = [];
      setMessages([]);
      setPendingInteractions([]);
      resetInputProjection();
      setStreaming(EMPTY_STREAMING);
      setInTurn(false);
      setLoadingMessages(false);
      if (cur.kind === 'buddy' || cur.kind === 'threads') {
        // Navigate to the threads list when no non-archived Buddy fallback exists so a
        // subsequent sync never re-selects the just-archived Buddy conversation.
        void api.saveScopePrefs({ lastViewedRoute: null });
        navigate({ kind: 'threads', statusMode: statusModeRef.current });
      }
    },
    [navigate, openThread],
  );

  // Version update polling, pre-warming, and guarded idle auto-reload
  useEffect(() => {
    const params =
      typeof window !== 'undefined' ? new URLSearchParams(window.location.search) : null;
    const previewUpdate = params?.get('preview-update') === '1';

    const hasUnsentFormOrModal = () => {
      if (typeof document === 'undefined') return false;
      if (document.querySelector('[data-composer-busy="true"]')) return true;
      if (document.querySelector('[role="dialog"][aria-modal="true"]')) return true;
      for (const el of document.querySelectorAll<HTMLTextAreaElement>('textarea')) {
        if (el.value.trim().length > 0) return true;
      }
      for (const el of document.querySelectorAll<HTMLElement>('[contenteditable="true"]')) {
        if ((el.textContent ?? '').trim().length > 0) return true;
      }
      for (const el of document.querySelectorAll<HTMLInputElement>('input')) {
        if (
          el.disabled ||
          el.type === 'hidden' ||
          el.type === 'checkbox' ||
          el.type === 'radio' ||
          el.type === 'search' ||
          el.type === 'file' ||
          el.classList.contains('nara-search-input') ||
          el.classList.contains('nara-mobile-search-input') ||
          el.classList.contains('nara-diag-filter-input')
        ) {
          continue;
        }
        if (el.value.trim().length > 0) return true;
      }
      return false;
    };

    const hasLiveStream = () => {
      const s = streamingRef.current;
      return Boolean(s.text || s.thinking || s.tools.length > 0);
    };

    // Search text, opened work folds and older history pages do not hold back a reload the user
    // clicked, but an unattended update (auto-reload included) must not wipe them.
    const hasViewStateToLose = () => {
      if (olderPagesLoadedRef.current) return true;
      if (typeof document === 'undefined') return false;
      if (document.querySelector('.nara-fold-header[aria-expanded="true"], .nara-relay-fold-head[aria-expanded="true"], .nara-news-panel')) return true;
      const fields = document.querySelectorAll<HTMLInputElement>(
        'input[type="search"], .nara-search-input, .nara-mobile-search-input, .nara-diag-filter-input',
      );
      for (const el of fields) {
        if (el.value.trim().length > 0) return true;
      }
      return false;
    };

    const controller = createVersionUpdateController({
      previewUpdate,
      wouldLoseUiState: hasViewStateToLose,
      onContentOnlyDeploy: () => setAnnouncementsReloadTick((n) => n + 1),
      isBusy: () =>
        !authRef.current?.authenticated ||
        !syncStatusKnownRef.current ||
        isRecordingShortcutRef.current ||
        newThreadOpenRef.current ||
        newThreadDraftBusyRef.current ||
        Object.keys(pendingCreationsRef.current).length > 0 ||
        activeAnnouncementRef.current !== null ||
        inTurnRef.current ||
        awaitingTurnStartRef.current ||
        hasLiveStream() ||
        pendingInteractionsRef.current.length > 0 ||
        buddiesRef.current.some((buddy) => buddy.running) ||
        threadsRef.current.some((thread) => thread.running) ||
        hasUnsentFormOrModal(),
      onStateChange: (next) => setVersionUpdate(next),
    });
    versionControllerRef.current = controller;
    setVersionUpdate(controller.getState());
    return () => {
      controller.dispose();
      if (versionControllerRef.current === controller) {
        versionControllerRef.current = null;
      }
    };
  }, []);

  // Load release announcements manifest for the active locale and keep dismissed/collapsed state synced across tabs
  useEffect(() => {
    if (!auth?.authenticated) return;
    let cancelled = false;
    void fetchAnnouncementsManifest(fetch, { locale }).then((items) => {
      if (!cancelled) {
        setAnnouncementsByLocale((prev) => ({ ...prev, [locale]: items }));
      }
    });
    return () => {
      cancelled = true;
    };
  }, [auth?.authenticated, locale, announcementsReloadTick]);

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const onStorage = (e: StorageEvent) => {
      if (e.key === null || e.key === ANNOUNCEMENTS_SEEN_KEY) {
        setSeenAnnouncementSlugs(loadSeenAnnouncementSlugs(window.localStorage));
      }
    };
    window.addEventListener('storage', onStorage);
    return () => window.removeEventListener('storage', onStorage);
  }, []);

  const handleSeenAnnouncement = useCallback((slug: string) => {
    const next = persistSeenAnnouncementSlug(typeof window !== 'undefined' ? window.localStorage : null, slug);
    setSeenAnnouncementSlugs(next);
  }, []);

  const handleOpenAnnouncement = useCallback(
    (card: NaraAnnouncement) => {
      if (isMobile) setMobileDrawerOpen(false);
      setActiveAnnouncementSlug(card.slug);
    },
    [isMobile],
  );

  const handleCloseAnnouncement = useCallback(() => {
    setActiveAnnouncementSlug(null);
  }, []);

  const handleNewThreadDraftBusyChange = useCallback((busy: boolean) => {
    newThreadDraftBusyRef.current = busy;
  }, []);

  const reloadShortcutLabel = useMemo(() => {
    const modRClaimed = Object.values(shortcutBindings).some((combo) => combo === 'Mod+R');
    return modRClaimed ? '' : formatShortcutForDisplay('Mod+R', isMac);
  }, [shortcutBindings, isMac]);

  const handleTriggerReload = useCallback(() => {
    void versionControllerRef.current?.triggerReload();
  }, []);

  const handleToggleAutoReload = useCallback((next: boolean) => {
    if (versionControllerRef.current) {
      versionControllerRef.current.setAutoReloadEnabled(next);
      return;
    }
    writeAutoReloadOnUpdate(next, typeof window !== 'undefined' ? window.localStorage : null);
    setVersionUpdate((prev) => ({ ...prev, autoReloadEnabled: next }));
  }, []);

  const allowPwaShortcutAliases = supportsStandaloneWindowShortcuts(pwaEnv);

  // Global keyboard shortcut dispatcher driven by the extensible shortcut registry
  useEffect(() => {
    if (!auth?.authenticated) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (isRecordingShortcutRef.current || activeAnnouncementRef.current !== null) return;
      // Keys typed into a remote desktop belong to that computer, whatever they are bound to here.
      if (e.target instanceof Element && e.target.closest('.nara-rd-content')) return;
      const actionId = matchGlobalShortcutAction(e, shortcutBindings, isMac, {
        inInput: isEditableEventTarget(e.target),
        allowPwaAliases: allowPwaShortcutAliases,
      });
      if (actionId) {
        e.preventDefault();
        switch (actionId) {
          case 'toggleSidebar':
            setSidebarOpen((v) => !v);
            break;
          case 'newThread':
            setAccountOpen(false);
            if (isMobile) setMobileDrawerOpen(false);
            if (isOverlayRoute(routeRef.current)) {
              closeOverlayPanel();
            }
            setNewThreadExecutorId(null);
            setNewThreadWorkingDir(null);
            setNewThreadOpen((v) => !v);
            break;
          case 'searchThreads':
            if (routeRef.current.kind !== 'threads') {
              navigate({ kind: 'threads', statusMode: statusModeRef.current });
            }
            setSidebarOpen(true);
            setSearchOpen(true);
            window.requestAnimationFrame(() => {
              document
                .querySelector<HTMLInputElement>('.nara-mobile-search-input, .nara-search-input')
                ?.focus();
            });
            break;
          case 'goBuddy': {
            const target = activeBuddy ?? pickDefaultBuddy(buddies, activeBuddyId);
            if (target) {
              selectBuddy(target);
              if (isMobile) setMobileDrawerOpen(false);
            }
            break;
          }
          case 'goThreads': {
            const currentNonBuddyId =
              activeThreadIdRef.current && !threadById.get(activeThreadIdRef.current)?.isBuddyThread
                ? activeThreadIdRef.current
                : undefined;
            const rememberedTabId = currentNonBuddyId
              ? resolveActiveThreadTabId(getThreadTabsState(threadTabsRef.current, currentNonBuddyId))
              : THREAD_CHAT_TAB_ID;
            navigate({
              kind: 'threads',
              statusMode: statusModeRef.current,
              threadId: currentNonBuddyId,
              ...(currentNonBuddyId && rememberedTabId !== THREAD_CHAT_TAB_ID
                ? { tabId: rememberedTabId }
                : {}),
            });
            break;
          }
          case 'goStatus':
            setAccountOpen(false);
            if (isMobile) setMobileDrawerOpen(false);
            if (routeRef.current.kind === 'status') {
              closeOverlayPanel();
            } else {
              setNewThreadOpen(false);
              setNewThreadExecutorId(null);
              setNewThreadWorkingDir(null);
              navigate({ kind: 'status', tab: 'devices' });
            }
            break;
          case 'goAutomations':
            setAccountOpen(false);
            if (isMobile) setMobileDrawerOpen(false);
            navigate({ kind: 'automations' });
            break;
          case 'goProjects':
            setAccountOpen(false);
            if (isMobile) setMobileDrawerOpen(false);
            navigate({ kind: 'projects' });
            break;
          case 'openPreferences':
            setAccountOpen(false);
            if (isMobile) setMobileDrawerOpen(false);
            if (routeRef.current.kind === 'settings') {
              closeOverlayPanel();
            } else {
              setNewThreadOpen(false);
              setNewThreadExecutorId(null);
              setNewThreadWorkingDir(null);
              navigate({ kind: 'settings', section: 'general' });
            }
            break;
          case 'openShortcuts':
            setAccountOpen(false);
            if (isMobile) setMobileDrawerOpen(false);
            if (routeRef.current.kind === 'settings' && routeRef.current.section === 'shortcuts') {
              closeOverlayPanel();
            } else {
              setNewThreadOpen(false);
              setNewThreadExecutorId(null);
              setNewThreadWorkingDir(null);
              navigate({ kind: 'settings', section: 'shortcuts' });
            }
            break;
          case 'closeTab': {
            const curThreadId = activeThreadIdRef.current;
            if (!curThreadId) break;
            const curRoute = routeRef.current;
            const requestedTabId =
              (curRoute.kind === 'threads' || curRoute.kind === 'buddy') &&
              curRoute.threadId === curThreadId
                ? curRoute.tabId ?? THREAD_CHAT_TAB_ID
                : undefined;
            const curTabId = resolveActiveThreadTabId(
              getThreadTabsState(threadTabsRef.current, curThreadId),
              requestedTabId,
            );
            if (curTabId !== THREAD_CHAT_TAB_ID) {
              handleCloseFeatureTab(curTabId);
            }
            break;
          }
          case 'cycleTheme': {
            const cur = themeRef.current;
            handleThemeChange(cur === 'system' ? 'light' : cur === 'light' ? 'dark' : 'system');
            break;
          }
        }
        return;
      }
      if (
        versionControllerRef.current?.getState().noticeVisible &&
        matchesShortcut(e, 'Mod+R', isMac)
      ) {
        // Only reflect native browser reload when no app shortcut claimed Mod+R.
        versionControllerRef.current.notifyNativeReloadShortcut();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [
    auth?.authenticated,
    shortcutBindings,
    allowPwaShortcutAliases,
    isMac,
    isMobile,
    setSidebarOpen,
    activeBuddy,
    activeBuddyId,
    buddies,
    selectBuddy,
    navigate,
    closeOverlayPanel,
    threadById,
    handleCloseFeatureTab,
    handleThemeChange,
  ]);

  const handleRefreshRunners = useCallback(() => {
    const startScope = authScopeKeyRef.current;
    if (!startScope) return;
    const syncOnlineEpoch = onlineEpochRef.current;
    const runRefresh = (attempt: number) => {
      const syncPresenceEpoch = presenceEpochRef.current;
      void api
        .listRunners()
        .then((res) => {
          if (authScopeKeyRef.current !== startScope) return;
          if (onlineEpochRef.current !== syncOnlineEpoch) return;
          if (res.interruptedBySuspend) {
            if (
              attempt === 0 &&
              typeof document !== 'undefined' &&
              document.visibilityState === 'visible' &&
              controllerStatusRef.current === 'online'
            ) {
              window.setTimeout(() => {
                if (
                  authScopeKeyRef.current === startScope &&
                  onlineEpochRef.current === syncOnlineEpoch &&
                  typeof document !== 'undefined' &&
                  document.visibilityState === 'visible' &&
                  controllerStatusRef.current === 'online'
                ) {
                  runRefresh(1);
                }
              }, 250);
            }
            return;
          }
          if (Array.isArray(res.runners)) {
            const reconciledRunners = reconcileRunnersWithNewerPresence(
              res.runners,
              recentPresenceByDeviceRef.current,
              syncPresenceEpoch,
            );
            const reconciledOnlineCount = reconciledRunners.filter(
              (r) => r.online && r.remoteControlEnabled,
            ).length;
            const hasReconciledRunners = reconciledRunners.length > 0;
            if (res.directoryConfirmed !== false || reconciledOnlineCount > 0) {
              const canMergePartial = runnersFreshRef.current;
              setRunners((prev) =>
                res.directoryComplete === false && canMergePartial
                  ? mergePartialRunners(prev, reconciledRunners)
                  : reconciledRunners,
              );
            } else if (!runnersFreshRef.current) {
              setRunners((prev) => {
                const demoted = prev.some((r) => r.online || r.rttMs !== null)
                  ? prev.map((r) =>
                      r.online || r.rttMs !== null ? { ...r, online: false, rttMs: null } : r,
                    )
                  : prev;
                const preserved =
                  controllerStatusRef.current === 'online'
                    ? reconcileRunnersWithNewerPresence(
                        demoted,
                        recentPresenceByDeviceRef.current,
                        0,
                      )
                    : demoted;
                return hasReconciledRunners
                  ? mergePartialRunners(preserved, reconciledRunners)
                  : preserved;
              });
            } else if (hasReconciledRunners) {
              setRunners((prev) => mergePartialRunners(prev, reconciledRunners));
            }
            const isCurrentDirectoryEvidence =
              directoryEvidenceEpochRef.current <= syncPresenceEpoch;
            if (
              controllerStatusRef.current === 'online' &&
              (res.directoryConfirmed !== false || reconciledOnlineCount > 0)
            ) {
              setRunnersFreshTracked(
                true,
                isCurrentDirectoryEvidence ? isCompleteDirectorySnapshot(res) : undefined,
              );
              setLiveOnlineDeviceIds((prev) => (prev.size > 0 ? new Set() : prev));
              if (isCurrentDirectoryEvidence) {
                setPresenceCheck((prev) => noteDirectory(prev, reconciledRunners, false));
              }
            } else if (isCurrentDirectoryEvidence) {
              setRunnersDirectoryComplete(false);
            }
          }
        })
        .catch(() => undefined);
    };
    runRefresh(0);
  }, []);

  const runPendingThreadCreation = useCallback(
    async (threadId: string) => {
      const startScope = authScopeKeyRef.current;
      const entry = pendingCreationsRef.current[threadId];
      if (!entry) return;
      const isSamePending = () =>
        authScopeKeyRef.current === startScope &&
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
      if (activeThreadIdRef.current === threadId && entry.optimisticMessage) {
        setInTurn(true);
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
        if (authScopeKeyRef.current !== startScope) return;
        const stillPending = pendingCreationsRef.current[threadId]?.clientId === entry.clientId;
        if (!stillPending) {
          // Even if `local-db:messages:created` already reconciled (or the user dismissed) the
          // pending entry before `createThread` resolved, `createThread` subscribed to
          // `session:<sessionId>` on Desktop — ensure we register or release that subscription.
          if (activeThreadIdRef.current === resolvedThreadId) {
            if (
              subscribedThreadIdRef.current !== resolvedThreadId &&
              controllerStatusRef.current === 'online'
            ) {
              void subscribeActiveThread(resolvedThreadId, subscribedThreadIdRef.current);
            }
          } else if (
            entry.optimisticMessage &&
            subscribedThreadIdRef.current !== resolvedThreadId &&
            controllerStatusRef.current === 'online'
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
        if (statusModeRef.current === 'active') {
          setThreads((prev) => {
            if (prev.some((item) => item.id === finalizedThread.id)) return prev;
            const next = [finalizedThread, ...prev];
            threadsRef.current = next;
            return next;
          });
        }
        updatePendingCreations((prev) => {
          if (!prev[threadId]) return prev;
          const next = { ...prev };
          delete next[threadId];
          return next;
        });

        if (activeThreadIdRef.current === threadId) {
          if (resolvedThreadId !== threadId) {
            activeThreadIdRef.current = resolvedThreadId;
            setActiveThreadId(resolvedThreadId);
            navigate(
              { kind: 'threads', statusMode: 'active', threadId: resolvedThreadId },
              true,
            );
          }
          if (controllerStatusRef.current === 'online') {
            void subscribeActiveThread(resolvedThreadId, subscribedThreadIdRef.current);
          }
          setTimeout(
            () => void loadMessagesForThread(resolvedThreadId, 'post-send', { silent: true }),
            500,
          );
        } else if (
          entry.optimisticMessage &&
          subscribedThreadIdRef.current !== resolvedThreadId &&
          controllerStatusRef.current === 'online'
        ) {
          void api.unsubscribeThread(resolvedThreadId).catch(() => undefined);
        }
        scheduleThreadsSync('thread-created', true, [finalizedThread.executorId]);
      } catch (err) {
        if (authScopeKeyRef.current !== startScope) return;
        const createdThread =
          err && typeof err === 'object'
            ? (err as { createdThread?: { threadId: string; executorId: string; sessionId: string } })
                .createdThread
            : undefined;
        const actualThreadId = createdThread?.threadId || threadId;
        if (!isSamePending()) {
          if (
            createdThread &&
            activeThreadIdRef.current !== actualThreadId &&
            subscribedThreadIdRef.current !== actualThreadId &&
            controllerStatusRef.current === 'online'
          ) {
            void api.unsubscribeThread(actualThreadId).catch(() => undefined);
          } else if (
            (createdThread || entry.sessionCreated) &&
            activeThreadIdRef.current === actualThreadId &&
            subscribedThreadIdRef.current !== actualThreadId &&
            controllerStatusRef.current === 'online'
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
            if (statusModeRef.current === 'active') {
              setThreads((prev) => {
                if (prev.some((item) => item.id === stoppedThread.id)) return prev;
                const next = [stoppedThread, ...prev];
                threadsRef.current = next;
                return next;
              });
            }
            if (activeThreadIdRef.current === threadId) {
              if (actualThreadId !== threadId) {
                activeThreadIdRef.current = actualThreadId;
                setActiveThreadId(actualThreadId);
                navigate({ kind: 'threads', statusMode: 'active', threadId: actualThreadId }, true);
              }
              setMessages((prev) => prev.filter((m) => m.clientId !== entry.clientId || Boolean(m.id)));
              setInTurn(false);
              if (controllerStatusRef.current === 'online') {
                void subscribeActiveThread(actualThreadId, subscribedThreadIdRef.current);
              }
            } else if (
              subscribedThreadIdRef.current !== actualThreadId &&
              controllerStatusRef.current === 'online'
            ) {
              void api.unsubscribeThread(actualThreadId).catch(() => undefined);
            }
            scheduleThreadsSync('thread-created-stopped', true, [
              createdThread?.executorId || entry.optimisticThread.executorId,
            ]);
          } else {
            if (activeThreadIdRef.current === threadId) {
              setInTurn(false);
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
        if (activeThreadIdRef.current === threadId) {
          if (actualThreadId !== threadId) {
            activeThreadIdRef.current = actualThreadId;
            setActiveThreadId(actualThreadId);
            navigate({ kind: 'threads', statusMode: 'active', threadId: actualThreadId }, true);
          }
          setInTurn(false);
          if (
            sessionCreated &&
            subscribedThreadIdRef.current !== actualThreadId &&
            controllerStatusRef.current === 'online'
          ) {
            void subscribeActiveThread(actualThreadId, subscribedThreadIdRef.current);
          }
        } else if (
          sessionCreated &&
          subscribedThreadIdRef.current !== actualThreadId &&
          controllerStatusRef.current === 'online'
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
      scheduleThreadsSync,
      subscribeActiveThread,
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

      // Release any previous thread subscription and enter the new thread view immediately.
      const prevId = activeThreadIdRef.current;
      if (prevId && prevId !== threadId) {
        void api.flushCache();
        const prevSub = subscribedThreadIdRef.current;
        if (prevSub && prevSub !== threadId) {
          subscribedThreadIdRef.current = null;
          void api.unsubscribeThread(prevSub).catch(() => undefined);
        }
      }
      setStatusMode('active');
      statusModeRef.current = 'active';
      activeThreadIdRef.current = threadId;
      liveStreamRevisionRef.current += 1;
      threadOpenEpochRef.current += 1;
      messageLoadSeqRef.current += 1;
      pendingSubscribeThreadIdRef.current = null;
      setDeepLinkUnavailableId(null);
      setActiveThreadId(threadId);
      const initialMsgs = optimisticMessage ? [optimisticMessage] : [];
      resetOlderMessagesState(false, null);
      messagesRef.current = initialMsgs;
      setMessages(initialMsgs);
      setPendingInteractions([]);
      resetInputProjection();
      setStreaming(EMPTY_STREAMING);
      setInTurn(Boolean(optimisticMessage));
      if (optimisticMessage) {
        notificationTrackerRef.current.markRunning(threadId);
      }
      setLoadingMessages(false);
      navigate({ kind: 'threads', statusMode: 'active', threadId });

      void runPendingThreadCreation(threadId);
    },
    [navigate, resetInputProjection, runPendingThreadCreation, t, updatePendingCreations],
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
      } else if (activeThreadIdRef.current === threadId) {
        setMessages((prev) => prev.filter((m) => m.clientId !== entry.clientId || Boolean(m.id)));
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
    [leaveActiveThread, updatePendingCreations],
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
      } else if (activeThreadIdRef.current === threadId) {
        setMessages((prev) => prev.filter((m) => m.clientId !== entry.clientId || Boolean(m.id)));
      }
    },
    [leaveActiveThread, updatePendingCreations],
  );

  const handleThreadCreated = async (
    res: { threadId: string; executorId: string; sessionId: string },
    originAuthScope?: string,
    originAuthSessionGen?: number,
  ) => {
    const startAuthScope = originAuthScope ?? authScopeKeyRef.current;
    const startAuthSessionGen = originAuthSessionGen ?? authSessionGenRef.current;
    if (
      authSessionGenRef.current !== startAuthSessionGen ||
      authScopeKeyRef.current !== startAuthScope ||
      !authRef.current?.authenticated
    ) {
      return;
    }
    setStatusMode('active');
    const syncOnlineEpoch = onlineEpochRef.current;
    const syncPresenceEpoch = presenceEpochRef.current;
    const refreshed = await api.listThreads('active', 80).catch(() => null);
    if (
      refreshed?.cancelledByScopeReset ||
      authSessionGenRef.current !== startAuthSessionGen ||
      authScopeKeyRef.current !== startAuthScope ||
      !authRef.current?.authenticated
    ) {
      return;
    }
    if (refreshed && !refreshed.cancelled) {
      setThreads(refreshed.threads);
      if (onlineEpochRef.current === syncOnlineEpoch) {
        const reconciledRunners = reconcileRunnersWithNewerPresence(
          refreshed.runners,
          recentPresenceByDeviceRef.current,
          syncPresenceEpoch,
        );
        const reconciledOnlineCount = reconciledRunners.filter(
          (r) => r.online && r.remoteControlEnabled,
        ).length;
        if (!refreshed.runnersUnresolved) {
          setRunners((prev) =>
            refreshed.directoryComplete === false && runnersFreshRef.current
              ? mergePartialRunners(prev, reconciledRunners)
              : reconciledRunners,
          );
        }
        const isCurrentDirectoryEvidence =
          directoryEvidenceEpochRef.current <= syncPresenceEpoch;
        if (
          controllerStatusRef.current === 'online' &&
          (!refreshed.interruptedBySuspend || refreshed.directoryConfirmed === true) &&
          (refreshed.directoryConfirmed !== false || reconciledOnlineCount > 0)
        ) {
          setRunnersFreshTracked(
            true,
            isCurrentDirectoryEvidence ? isCompleteDirectorySnapshot(refreshed) : undefined,
          );
          setLiveOnlineDeviceIds((prev) => (prev.size > 0 ? new Set() : prev));
          if (!refreshed.runnersUnresolved && isCurrentDirectoryEvidence) {
            const newerPresence = newerPresenceEvidence(
              recentPresenceByDeviceRef.current,
              syncPresenceEpoch,
            );
            setPresenceCheck((prev) =>
              noteDirectory(
                prev,
                [...reconciledRunners, ...newerPresence],
                refreshed.directoryConfirmed !== false && refreshed.directoryComplete !== false,
              ),
            );
          }
        } else if (isCurrentDirectoryEvidence) {
          setRunnersDirectoryComplete(false);
        }
      }
      const created = refreshed.threads.find((t) => t.id === res.threadId);
      if (created) {
        await openThread(created, 'threads');
        return;
      }
    }
    const fallback = synthesizeDeepLinkThread(res.threadId, null, refreshed?.runners ?? runners);
    if (fallback) {
      setDeepLinkThread(fallback);
      await openThread(fallback, 'threads');
    } else {
      navigate({ kind: 'threads', statusMode: 'active', threadId: res.threadId });
    }
  };

  const handleToggleSchedulePause = useCallback(
    async (schedule: UnifiedSchedule) => {
      if (schedule.status === 'active') {
        await api.pauseSchedule(schedule.id);
        setSchedules((prev) =>
          prev.map((item) =>
            item.id === schedule.id
              ? { ...item, status: 'paused', running: false, unreadCount: 0, unreadFailedCount: 0 }
              : item,
          ),
        );
      } else {
        await api.resumeSchedule(schedule.id);
        setSchedules((prev) =>
          prev.map((item) => (item.id === schedule.id ? { ...item, status: 'active' } : item)),
        );
      }
      scheduleSchedulesSync(false, schedule.executorId);
    },
    [scheduleSchedulesSync],
  );

  const handleRunScheduleNow = useCallback(
    async (schedule: UnifiedSchedule): Promise<RunScheduleNowResult> => {
      const res = await api.runScheduleNow(schedule.id);
      setSchedules((prev) =>
        prev.map((item) => (item.id === schedule.id ? { ...item, running: true } : item)),
      );
      scheduleSchedulesSync(false, schedule.executorId);
      return res;
    },
    [scheduleSchedulesSync],
  );

  const handleDeleteSchedule = useCallback(
    async (
      schedule: Pick<UnifiedSchedule, 'id' | 'executorId' | 'source' | 'workingDir' | 'projectConfigId'>,
    ) => {
      await api.deleteSchedule(schedule.id, {
        source: schedule.source,
        workingDir: schedule.workingDir,
        projectConfigId: schedule.projectConfigId,
      });
      setSchedules((prev) => prev.filter((item) => item.id !== schedule.id));
      if (routeRef.current.kind === 'automations' && routeRef.current.scheduleId === schedule.id) {
        navigate({ kind: 'automations' });
      }
      scheduleSchedulesSync(false, schedule.executorId);
    },
    [navigate, scheduleSchedulesSync],
  );

  const handleScheduleHydrated = useCallback((full: UnifiedSchedule) => {
    setSchedules((prev) => prev.map((item) => (item.id === full.id ? full : item)));
  }, []);

  const handleLatestRunLoaded = useCallback((scheduleId: string, latest: ScheduleRunEntry) => {
    setSchedules((prev) =>
      prev.map((item) =>
        item.id === scheduleId
          ? {
              ...item,
              latestRunStatus: latest.status,
              latestRunAt: latest.firedAt,
              latestRunSessionId: latest.sessionId,
              latestRunThreadId: latest.threadId,
            }
          : item,
      ),
    );
  }, []);

  const handleMarkScheduleRunsRead = useCallback(
    async (schedule: UnifiedSchedule) => {
      if (schedule.unreadCount === 0) return;
      await api.markScheduleRunsRead(schedule.id);
      setSchedules((prev) =>
        prev.map((item) =>
          item.id === schedule.id ? { ...item, unreadCount: 0, unreadFailedCount: 0 } : item,
        ),
      );
    },
    [],
  );

  const handleOpenAutomation = useCallback(
    (schedule: UnifiedSchedule) => {
      setAccountOpen(false);
      if (isMobile) setMobileDrawerOpen(false);
      navigate({ kind: 'automations', scheduleId: schedule.id });
    },
    [isMobile, navigate],
  );

  const handleOpenAutomationById = useCallback(
    (executorId: string, scheduleId: string) => {
      setAccountOpen(false);
      if (isMobile) setMobileDrawerOpen(false);
      navigate({ kind: 'automations', scheduleId: makeThreadKey(executorId, scheduleId) });
    },
    [isMobile, navigate],
  );

  const handleOpenThreadById = useCallback(
    (threadId: string, hash?: string) => {
      const existing = threadById.get(threadId);
      if (existing) {
        void openThread(existing, existing.isBuddyThread ? 'buddy' : 'threads', hash ? { hash } : undefined);
      } else {
        navigate({ kind: 'threads', statusMode: 'active', threadId }, false, hash ? { hash } : undefined);
      }
      if (isMobile) setMobileDrawerOpen(false);
    },
    [isMobile, navigate, openThread, threadById],
  );

  const senderLeadId = activeThread?.id;
  const orcaWorkers = orcaTeam.workers;
  const resolveSenderTarget = useCallback(
    (thread: UnifiedThread, sender: MessageSender) =>
      resolveMessageSenderTarget(thread, sender, thread.id === senderLeadId ? orcaWorkers : []),
    [senderLeadId, orcaWorkers],
  );
  const resolveSenderHome = useCallback(
    (thread: UnifiedThread, sender: MessageSender) =>
      resolveMessageSenderHome(thread, resolveSenderTarget(thread, sender), (threadId) =>
        threadById.get(threadId),
      ),
    [resolveSenderTarget, threadById],
  );
  /** Shows one of `lead`'s Workers in place of the Lead; Back returns to where the user was. */
  const openOrcaWorker = useCallback(
    (lead: UnifiedThread, workerSessionId: string, hash?: string) => {
      if (activeThreadIdRef.current !== lead.id) {
        void openThread(lead, 'threads', { syncUrl: false });
      }
      navigate(
        {
          kind: 'threads',
          statusMode: lead.status === 'archived' ? 'archived' : statusModeRef.current,
          threadId: lead.id,
          workerId: workerSessionId,
        },
        false,
        hash ? { hash } : undefined,
      );
    },
    [navigate, openThread],
  );
  const handleOpenMessageSender = useCallback(
    (thread: UnifiedThread, sender: MessageSender) => {
      const target = resolveSenderTarget(thread, sender);
      if (!target) return;
      if (!target.worker) {
        handleOpenThreadById(target.threadId, target.hash);
        return;
      }
      openOrcaWorker(thread, target.worker.sessionId, target.hash);
    },
    [handleOpenThreadById, openOrcaWorker, resolveSenderTarget],
  );

  const threadsNeedsYouCount = sidebarThreads.filter((th) => th.needsYou).length;
  const buddiesNeedsYouCount = buddies.filter((b) => b.needsYou).length;
  const totalNeedsYouCount = threadsNeedsYouCount + buddiesNeedsYouCount;
  const automationsAlertCount = schedules.filter((s) => s.unreadFailedCount > 0).length;
  const automationsRunningCount = schedules.filter((s) => s.running).length;
  const activeThreadSchedules = activeThread ? getSchedulesForThread(activeThread, scheduleIndex) : [];
  const requestedScheduleId =
    effectiveBackgroundRoute.kind === 'automations'
      ? effectiveBackgroundRoute.scheduleId ?? null
      : null;
  const requestedScheduleExecutorId = requestedScheduleId
    ? parseThreadKey(requestedScheduleId)?.executorId ?? null
    : null;
  // Keep `/automations` read-only until the user explicitly selects an automation, so opening
  // the list never auto-acknowledges unread runs or shifts the sorted order.
  const selectedAutomation =
    effectiveBackgroundRoute.kind === 'automations' && requestedScheduleId
      ? schedules.find((s) => s.id === requestedScheduleId) ?? null
      : null;
  const selectedAutomationNotFound =
    effectiveBackgroundRoute.kind === 'automations' &&
    Boolean(requestedScheduleId) &&
    !selectedAutomation &&
    schedulesSyncedOnce &&
    !schedulesLoading &&
    !(requestedScheduleExecutorId && failedScheduleRunnerIds.has(requestedScheduleExecutorId));

  type ThreadModalState =
    | { kind: 'delete'; threadId: string; preflight: WorktreeRemovalPreflight }
    | {
        kind: 'archive';
        threadId: string;
        preflight: WorktreeRemovalPreflight;
        schedules: ArchiveBoundSchedule[];
        thread: UnifiedThread;
      }
    | { kind: 'custom-snooze'; threadId: string }
    | { kind: 'tags'; threadId: string }
    | {
        kind: 'share';
        threadId: string;
        initialState: SharedTaskHostState | null;
        initialConfirm?: 'close';
      }
    | {
        kind: 'fork';
        threadId: string;
        messageClientId?: string;
        draftText?: string;
      }
    | {
        kind: 'delete-message';
        threadId: string;
        messageClientId: string;
      };

  const [threadContextMenu, setThreadContextMenu] = useState<{
    threadId: string;
    position: { x: number; y: number };
    isMainBuddyThread?: boolean;
  } | null>(null);
  const [renamingThreadId, setRenamingThreadId] = useState<string | null>(null);
  const [threadModal, setThreadModal] = useState<ThreadModalState | null>(null);
  const [forkingMessageClientId, setForkingMessageClientId] = useState<string | null>(null);
  const [toastNotice, setToastNotice] = useState<{
    id: number;
    message: string;
    kind: 'info' | 'error';
  } | null>(null);
  const toastTimerRef = useRef<number | null>(null);

  const showToast = useCallback((message: string, kind: 'info' | 'error' = 'info') => {
    if (toastTimerRef.current !== null) {
      window.clearTimeout(toastTimerRef.current);
      toastTimerRef.current = null;
    }
    const id = Date.now() + Math.random();
    setToastNotice({ id, message, kind });
    toastTimerRef.current = window.setTimeout(() => {
      setToastNotice((cur) => (cur?.id === id ? null : cur));
      toastTimerRef.current = null;
    }, 2800);
  }, []);

  const handleOpenAgentNetSettingsFromStatus = useCallback(
    async (deviceId: string) => {
      const scopeAtStart = authScopeKeyRef.current;
      const target = buildAgentNetSettingsTarget(deviceId);
      if (!target) {
        showToast(t('settingsLink.unavailable'), 'error');
        return;
      }
      try {
        await navigateRemoteSettings(target, () => api.navigateDeviceSettings(target), () => undefined);
        if (authScopeKeyRef.current !== scopeAtStart) return;
        showToast(t('settingsLink.opened'), 'info');
      } catch {
        if (authScopeKeyRef.current !== scopeAtStart) return;
        showToast(t('settingsLink.unavailable'), 'error');
      }
    },
    [showToast, t],
  );

  useEffect(() => {
    return () => {
      if (toastTimerRef.current !== null) {
        window.clearTimeout(toastTimerRef.current);
      }
    };
  }, []);

  const findThreadById = useCallback(
    (threadId: string): UnifiedThread | null => {
      const fromList = threads.find((th) => th.id === threadId);
      if (fromList) return fromList;
      if (deepLinkThread?.id === threadId) return deepLinkThread;
      if (activeBuddy) {
        const stub = buildBuddyCanonicalStub(activeBuddy);
        if (stub && stub.id === threadId) return stub;
      }
      return null;
    },
    [threads, deepLinkThread, activeBuddy],
  );

  const patchThreadInUiState = useCallback(
    (threadId: string, updater: (prev: UnifiedThread) => UnifiedThread) => {
      setThreads((prev) => {
        let changed = false;
        const next = prev.map((th) => {
          if (th.id !== threadId) return th;
          changed = true;
          return updater(th);
        });
        if (changed) threadsRef.current = next;
        return changed ? next : prev;
      });
      setDeepLinkThread((prev) => (prev?.id === threadId ? updater(prev) : prev));
    },
    [],
  );

  const handleTogglePinThread = useCallback(
    async (thread: UnifiedThread) => {
      if (!thread.executorOnline) return;
      const nextPinned = !thread.pinned;
      const nextPinnedAt = nextPinned ? new Date().toISOString() : null;
      const prevPinned = thread.pinned;
      const prevPinnedAt = thread.pinnedAt ?? null;
      patchThreadInUiState(thread.id, (th) => ({
        ...th,
        pinned: nextPinned,
        pinnedAt: nextPinnedAt,
      }));
      try {
        await api.patchThreadMeta(thread.id, { pinnedAt: nextPinnedAt });
        showToast(t(nextPinned ? 'threadMenu.toast.pinned' : 'threadMenu.toast.unpinned'));
      } catch {
        patchThreadInUiState(thread.id, (th) => ({
          ...th,
          pinned: prevPinned,
          pinnedAt: prevPinnedAt,
        }));
        showToast(t('threadMenu.toast.pinFailed'), 'error');
      }
    },
    [patchThreadInUiState, showToast, t],
  );

  const [markReadUnsupportedKeys, setMarkReadUnsupportedKeys] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const handleMarkThreadRead = useCallback(
    async (thread: UnifiedThread) => {
      if (!thread.executorOnline) return;
      const scope = authScopeKeyRef.current;
      const supportKey = markReadSupportKey(thread, runners);
      try {
        const cleared = await api.clearThreadAttention(thread.id);
        if (authScopeKeyRef.current !== scope) return;
        if (cleared === false) {
          setMarkReadUnsupportedKeys((prev) => new Set(prev).add(supportKey));
          showToast(t('threadMenu.toast.markReadUnsupported'), 'error');
          return;
        }
        scheduleThreadsSync('mark-read', true, [thread.executorId]);
      } catch {
        if (authScopeKeyRef.current === scope) showToast(t('threadMenu.toast.markReadFailed'), 'error');
      }
    },
    [runners, scheduleThreadsSync, showToast, t],
  );

  const handleSnoozeThread = useCallback(
    async (thread: UnifiedThread, untilIso: string | null, opts?: { rethrow?: boolean }) => {
      if (!thread.executorOnline) {
        if (opts?.rethrow) throw new Error(t('tags.err.offline'));
        return;
      }
      const prevUntil = thread.snoozedUntil ?? null;
      const prevAt = thread.snoozedAt ?? null;
      const prevWaitingOn = thread.waitingOn;
      const nextAt = untilIso ? new Date().toISOString() : null;
      patchThreadInUiState(thread.id, (th) => ({
        ...th,
        snoozedUntil: untilIso,
        snoozedAt: nextAt,
        waitingOn: untilIso ? 'schedule' : th.needsYou ? 'user' : 'none',
      }));
      try {
        await api.patchThreadMeta(thread.id, { snoozedUntil: untilIso });
        showToast(t(untilIso ? 'threadMenu.toast.snoozed' : 'threadMenu.toast.woken'));
      } catch (err) {
        patchThreadInUiState(thread.id, (th) => ({
          ...th,
          snoozedUntil: prevUntil,
          snoozedAt: prevAt,
          waitingOn: prevWaitingOn,
        }));
        if (opts?.rethrow) throw err;
        showToast(t('threadMenu.toast.snoozeFailed'), 'error');
      }
    },
    [patchThreadInUiState, showToast, t],
  );

  const handleCommitRenameThread = useCallback(
    async (thread: UnifiedThread, rawTitle: string) => {
      setRenamingThreadId((cur) => (cur === thread.id ? null : cur));
      const trimmed = rawTitle.trim();
      if (!trimmed || trimmed === thread.title) return;
      const prevTitle = thread.title;
      patchThreadInUiState(thread.id, (th) => ({ ...th, title: trimmed }));
      try {
        await api.patchThreadMeta(thread.id, { title: trimmed });
        showToast(t('threadMenu.toast.renamed'));
      } catch {
        patchThreadInUiState(thread.id, (th) => ({ ...th, title: prevTitle }));
        showToast(t('threadMenu.toast.renameFailed'), 'error');
      }
    },
    [patchThreadInUiState, showToast, t],
  );

  const handleThreadTagsChanged = useCallback(
    (thread: UnifiedThread, nextTags: TaskTag[], catalog: TaskTag[]) => {
      updateCachedTagCatalog(authScopeKeyRef.current, thread.executorId, catalog);
      setThreads((prev) => {
        const next = prev.map((th) => {
          if (th.id === thread.id) return { ...th, tags: nextTags };
          if (th.executorId === thread.executorId && th.tags && th.tags.length > 0) {
            return { ...th, tags: reconcileTaskTags(th.tags, catalog) };
          }
          return th;
        });
        threadsRef.current = next;
        return next;
      });
      setDeepLinkThread((prev) => (prev?.id === thread.id ? { ...prev, tags: nextTags } : prev));
    },
    [],
  );

  const buildUrlForThread = useCallback(
    (thread: UnifiedThread): string => {
      const buddyId =
        routeRef.current.kind === 'buddy' && thread.isBuddyThread
          ? routeRef.current.buddyId
          : null;
      return buildThreadShareUrl(thread, window.location.origin, buddyId);
    },
    [],
  );

  const handleCopyThreadLink = useCallback(
    async (thread: UnifiedThread) => {
      const url = buildUrlForThread(thread);
      const copied = await copyTextToClipboard(url);
      showToast(
        t(copied ? 'threadMenu.toast.linkCopied' : 'threadMenu.toast.copyFailed'),
        copied ? 'info' : 'error',
      );
    },
    [buildUrlForThread, showToast, t],
  );

  const handleOpenThreadInNewTab = useCallback(
    (thread: UnifiedThread) => {
      const url = buildUrlForThread(thread);
      window.open(url, '_blank', 'noopener,noreferrer');
    },
    [buildUrlForThread],
  );

  const isKnownArchivedThread = useMemo(() => {
    let cachedArchived: Set<string> | null = null;
    return (threadId: string) => {
      const known = threadById.get(threadId);
      if (known) return known.status === 'archived';
      cachedArchived ??= new Set(
        (api.getCachedThreads('archived')?.threads ?? []).filter((t) => t.status === 'archived').map((t) => t.id),
      );
      return cachedArchived.has(threadId);
    };
  }, [threadById]);
  const listedThreadById = useMemo(() => new Map(threads.map((thread) => [thread.id, thread])), [threads]);
  const lookupKnownThread = useCallback(
    (threadId: string) => listedThreadById.get(threadId),
    [listedThreadById],
  );

  const handleNavigateInternalLink = useCallback(
    (target: InternalNaraLink) => {
      fragmentScrollCleanupRef.current?.();
      fragmentScrollCleanupRef.current = null;
      setActiveAnnouncementSlug(null);
      setAccountOpen(false);
      setSearchOpen(false);
      setNewThreadOpen(false);
      setNewThreadExecutorId(null);
      setNewThreadWorkingDir(null);
      setMobileDrawerOpen(shouldAutoOpenMobileDrawer(target.route));
      setThreadModal(null);
      const routed = target.route;
      if ((routed.kind === 'threads' || routed.kind === 'buddy') && routed.threadId && routed.line !== undefined) {
        const tab = getThreadTabsState(threadTabsRef.current, routed.threadId).tabs.find((t) => t.id === routed.tabId);
        if (tab) {
          const reopened = withFileTabLine(tab, routed.line);
          updateThreadTabs(routed.threadId, (prev) =>
            openThreadFeatureTab(prev, routed.threadId!, {
              ...reopened,
              params: { ...reopened.params, opened: String(Date.now()) },
            }),
          );
        }
      }
      navigate(routed, false, { hash: target.hash, exactLine: true });
      if (target.hash && !target.hash.startsWith('#msg=')) {
        fragmentScrollCleanupRef.current = scrollToDomFragment(target.hash);
      }
    },
    [navigate, updateThreadTabs],
  );

  const handleCopyShareInvite = useCallback(
    async (thread: UnifiedThread, sharedTaskId: string, title: string) => {
      try {
        const res = await api.invokeSharedTaskHost<{ invitation: string; invitationLink?: string }>(
          thread.executorId,
          { action: 'invite', sharedTaskId },
        );
        const text = res.invitationLink
          ? `${formatThreadDisplayTitle(title || thread.title, t)}\n${res.invitationLink}`
          : res.invitation;
        const copied = await copyTextToClipboard(text);
        showToast(
          t(copied ? 'threadMenu.share.inviteCopied' : 'threadMenu.toast.copyFailed'),
          copied ? 'info' : 'error',
        );
      } catch {
        showToast(t('threadMenu.share.failed'), 'error');
      }
    },
    [showToast, t],
  );

  const handleOpenForkMessageModal = useCallback(
    (th: UnifiedThread, messageClientId: string, draftText?: string) => {
      setThreadModal({
        kind: 'fork',
        threadId: th.id,
        messageClientId,
        ...(draftText ? { draftText } : {}),
      });
    },
    [],
  );

  const handleOpenDeleteMessageModal = useCallback(
    (th: UnifiedThread, messageClientId: string) => {
      setThreadModal({
        kind: 'delete-message',
        threadId: th.id,
        messageClientId,
      });
    },
    [],
  );

  const handleLoadMessageAroundClientId = useCallback(
    async (
      threadId: string,
      messageClientId: string,
    ): Promise<'found' | 'more' | 'exhausted'> => {
      // Walk contiguous older pages in batches of 6 via handleLoadOlderMessages so history
      // stays strictly gap-free, guarded by `olderLoadSeqRef`, and responsive between batches.
      const batchPages = 6;
      for (let page = 0; page < batchPages; page += 1) {
        if (activeThreadIdRef.current !== threadId) return 'exhausted';
        if (messagesRef.current.some((m) => m.clientId === messageClientId)) return 'found';
        if (!hasMoreOlderRef.current) return 'exhausted';
        const res = await handleLoadOlderMessages();
        if (activeThreadIdRef.current !== threadId) return 'exhausted';
        if (messagesRef.current.some((m) => m.clientId === messageClientId)) return 'found';
        if (
          !res.hasMoreOlder ||
          res.loadedCount === 0 ||
          res.failed ||
          res.cacheExhaustedOffline
        ) {
          return 'exhausted';
        }
      }
      if (messagesRef.current.some((m) => m.clientId === messageClientId)) return 'found';
      return hasMoreOlderRef.current ? 'more' : 'exhausted';
    },
    [handleLoadOlderMessages],
  );

  const executeForkThread = useCallback(
    async (thread: UnifiedThread, messageClientId?: string, draftText?: string) => {
      const startAuthScope = authScopeKeyRef.current;
      const startAuthSessionGen = authSessionGenRef.current;
      if (messageClientId) setForkingMessageClientId(messageClientId);
      try {
        const result = await api.forkThread(
          thread.id,
          messageClientId ? { messageClientId } : undefined,
        );
        if (
          authSessionGenRef.current !== startAuthSessionGen ||
          authScopeKeyRef.current !== startAuthScope ||
          !authRef.current?.authenticated
        ) {
          return;
        }
        if (draftText && draftText.trim() && threadDraftScope) {
          threadDraftSync.updateDraft(
            threadDraftScope,
            result.threadId,
            { text: draftText, attachments: [], stashedDrafts: [] },
            { immediatePersist: true },
          );
        }
        await handleThreadCreated(result, startAuthScope, startAuthSessionGen);
        if (
          authSessionGenRef.current !== startAuthSessionGen ||
          authScopeKeyRef.current !== startAuthScope ||
          !authRef.current?.authenticated
        ) {
          return;
        }
        showToast(t('messageActionBar.forkSuccess'));
      } finally {
        setForkingMessageClientId((cur) => (cur === messageClientId ? null : cur));
      }
    },
    [handleThreadCreated, showToast, t, threadDraftScope],
  );

  const executeDeleteMessage = useCallback(
    async (thread: UnifiedThread, messageClientId: string) => {
      const res = await api.deleteMessage(thread.id, messageClientId);
      const deletedSet = new Set(res.deletedClientIds);
      if (activeThreadIdRef.current === thread.id && deletedSet.size > 0) {
        const filtered = removeDeletedMessages(messagesRef.current, deletedSet);
        if (filtered !== messagesRef.current) {
          messagesRef.current = filtered;
          setMessages(filtered);
        }
      }
      showToast(t('messageActionBar.deleteSuccess'));
    },
    [showToast, t],
  );

  const [runningMovePrompt, setRunningMovePrompt] = useState<{
    threadId: string;
    workingDir: string | null;
    name: string | null;
    members: TaskMoveMembers;
  } | null>(null);
  const [taskMoveNotices, setTaskMoveNotices] = useState<
    { threadId: string; title: string | null; name: string | null; notice: RunningTaskMoveNotice }[]
  >([]);
  const taskActivityListenersRef = useRef(new Set<() => void>());
  const moveRequestSeqRef = useRef(new Map<string, number>());
  const activeLeadWorkersRef = useRef({ leadId: activeThread?.id ?? null, workers: activeLeadWorkerThreads });
  activeLeadWorkersRef.current = { leadId: activeThread?.id ?? null, workers: activeLeadWorkerThreads };
  const runnersRef = useRef(runners);
  runnersRef.current = runners;
  useEffect(() => {
    for (const listener of [...taskActivityListenersRef.current]) listener();
  }, [threads, deepLinkThread, activeLeadWorkerThreads]);
  useEffect(() => {
    setRunningMovePrompt(null);
    return () => cancelAllTaskMoves();
  }, [authScopeKey]);

  const findLatestThread = useCallback(
    (threadId: string): UnifiedThread | null =>
      activeLeadWorkersRef.current.workers.find((th) => th.id === threadId) ??
      threadsRef.current.find((th) => th.id === threadId) ??
      (deepLinkThreadRef.current?.id === threadId ? deepLinkThreadRef.current : null),
    [],
  );
  const createTaskMoveMembers = useCallback(
    (thread: UnifiedThread) =>
      new TaskMoveMembers({
        taskId: thread.id,
        listed: () => {
          const ids = taskMoveMemberIds(threadsRef.current, findLatestThread(thread.id) ?? thread);
          const activeLead = activeLeadWorkersRef.current;
          return activeLead.leadId === thread.id
            ? [...ids, ...activeLead.workers.map((worker) => worker.id)]
            : ids;
        },
        observe: (id): TaskMoveMemberState | null => {
          const latest = findLatestThread(id);
          return latest
            ? {
                running: isThreadTurnRunning(latest),
                online: latest.executorOnline,
                archived: latest.status === 'archived',
              }
            : null;
        },
        loadRoster:
          thread.orcaRole === 'lead'
            ? async () => {
                const lead = findLatestThread(thread.id) ?? thread;
                const workers = await api.listOrcaWorkers(thread.id);
                return buildRosterWorkerThreads(
                  lead,
                  workers,
                  (id) => findLatestThread(id) ?? undefined,
                  runnersRef.current,
                ).map((worker) => ({
                  id: worker.id,
                  running: isThreadTurnRunning(worker),
                  online: worker.executorOnline,
                }));
              }
            : undefined,
      }),
    [findLatestThread],
  );

  const performThreadMove = useCallback(
    async (thread: UnifiedThread, workingDir: string | null) => {
      const scope = authScopeKeyRef.current;
      const moved = await api.moveThreadToProject(thread.id, workingDir);
      if (authScopeKeyRef.current !== scope) return;
      const nextName =
        moved.workspaceKind === 'dialogue'
          ? null
          : moved.projectName ??
            (moved.projectDir ? moved.projectDir.split(/[\\/]/).filter(Boolean).pop() ?? null : null);
      patchThreadInUiState(thread.id, (th) => ({
        ...th,
        workingDir: moved.workingDir,
        projectDir: moved.workspaceKind === 'dialogue' ? null : moved.projectDir,
        projectName: nextName,
        projectIcon: moved.workspaceKind === 'dialogue' ? null : (moved.projectIcon ?? null),
        workspaceKind: moved.workspaceKind,
      }));
      showToast(
        moved.workspaceKind === 'dialogue' || !workingDir
          ? t('threadMenu.toast.movedToChat')
          : t('threadMenu.toast.movedToProject', { project: nextName ?? workingDir }),
      );
      scheduleThreadsSync('move-project', true, [thread.executorId]);
    },
    [patchThreadInUiState, scheduleThreadsSync, showToast, t],
  );

  const performThreadMoveRef = useRef(performThreadMove);
  performThreadMoveRef.current = performThreadMove;

  const reportThreadMoveFailure = useCallback(() => {
    showToast(t('threadMenu.toast.moveFailed'), 'error');
  }, [showToast, t]);
  const reportThreadMoveFailureRef = useRef(reportThreadMoveFailure);
  reportThreadMoveFailureRef.current = reportThreadMoveFailure;

  const handleMoveThreadToProject = useCallback(
    async (thread: UnifiedThread, workingDir: string | null, projectName?: string) => {
      if (!thread.executorOnline) return;
      cancelTaskMove(thread.id);
      const seq = (moveRequestSeqRef.current.get(thread.id) ?? 0) + 1;
      moveRequestSeqRef.current.set(thread.id, seq);
      const scope = authScopeKeyRef.current;
      const members = createTaskMoveMembers(thread);
      if (members.hasRoster) await members.reloadRoster();
      if (moveRequestSeqRef.current.get(thread.id) !== seq || authScopeKeyRef.current !== scope) return;
      if (members.anyBusy()) {
        setRunningMovePrompt({
          threadId: thread.id,
          workingDir,
          name: workingDir ? projectName?.trim() || taskMoveTargetName(workingDir, '') : null,
          members,
        });
        return;
      }
      await moveTaskNow(thread.id, () => performThreadMove(thread, workingDir)).catch(
        reportThreadMoveFailure,
      );
    },
    [createTaskMoveMembers, performThreadMove, reportThreadMoveFailure],
  );

  const handleRunningMoveChoice = useCallback(
    (choice: RunningTaskMoveChoice | null) => {
      const prompt = runningMovePrompt;
      setRunningMovePrompt(null);
      if (!prompt || !choice) return;
      const thread = findLatestThread(prompt.threadId);
      if (!thread) return;
      const scope = authScopeKeyRef.current;
      moveTaskAfterTurn({
        key: thread.id,
        choice,
        members: prompt.members,
        stop: (id) => void api.abortThread(id).catch(() => undefined),
        subscribe: (listener) => {
          taskActivityListenersRef.current.add(listener);
          return () => taskActivityListenersRef.current.delete(listener);
        },
        move: async () => {
          const latest = findLatestThread(thread.id) ?? thread;
          if (latest.taskMove) return;
          await performThreadMoveRef.current(latest, prompt.workingDir);
        },
        onFailed: () => {
          if (authScopeKeyRef.current === scope) reportThreadMoveFailureRef.current();
        },
        onNotice: (notice) =>
          setTaskMoveNotices((prev) => {
            const rest = prev.filter((entry) => entry.threadId !== thread.id);
            return notice
              ? [
                  ...rest,
                  {
                    threadId: thread.id,
                    title: thread.title,
                    name: prompt.name,
                    notice,
                  },
                ]
              : rest;
          }),
      });
    },
    [findLatestThread, runningMovePrompt],
  );

  const scheduleThreadsSyncRef = useRef(scheduleThreadsSync);
  scheduleThreadsSyncRef.current = scheduleThreadsSync;
  useEffect(() => {
    if (!activeThreadId) return;
    unsentRetryTracker.settle(activeThreadId, inputProjection, (clientId) =>
      messages.some((m) => Boolean(m.id) && m.clientId === clientId),
    );
  }, [activeThreadId, inputProjection, messages, unsentRetryTracker]);

  const [unarchiveAfterSend] = useState(() =>
    createUnarchiveAfterSend({
      readThread: (threadId) => findLatestThread(threadId),
      writeActive: (threadId) => api.archiveThread(threadId, 'active').then(() => undefined),
      onActive: (threadId) => patchThreadInUiState(threadId, (th) => ({ ...th, status: 'active' })),
      onSettled: (thread) =>
        scheduleThreadsSyncRef.current('unarchive-after-send', true, [thread.executorId]),
    }),
  );

  const sidebarThreadOrderRef = useRef<readonly string[] | null>(null);
  const sidebarThreadsRef = useRef(sidebarThreads);
  sidebarThreadsRef.current = sidebarThreads;
  const openThreadAfterRemoval = useCallback(
    (removedId: string, orderBefore: readonly string[] | null): boolean => {
      if (routeRef.current.kind !== 'threads') return false;
      const findListed = (key: string) =>
        sidebarThreadsRef.current.find((item) => item.id === parseRowKey(key).threadId);
      const nextKey = pickThreadAfterRemoval(
        orderBefore,
        sidebarThreadOrderRef.current,
        removedId,
        (key) => findListed(key) !== undefined,
      );
      const next = nextKey ? findListed(nextKey) : undefined;
      if (!nextKey || !next) return false;
      const { workerSessionId } = parseRowKey(nextKey);
      if (workerSessionId) openOrcaWorker(next, workerSessionId);
      else void openThread(next, 'threads');
      return true;
    },
    [openOrcaWorker, openThread],
  );

  const executeArchiveThread = useCallback(
    async (
      thread: UnifiedThread,
      nextStatus: 'active' | 'archived',
      opts?: { discardWorktreeChanges?: true },
    ) => {
      const targetId = thread.id;
      const orderBefore = sidebarThreadOrderRef.current;
      const scope = authScopeKeyRef.current;
      const sessionGen = authSessionGenRef.current;
      await unarchiveAfterSend.noteUserArchiveChange(targetId);
      if (authScopeKeyRef.current !== scope || authSessionGenRef.current !== sessionGen) return false;
      try {
        await setThreadArchiveStatus(thread, nextStatus, opts, api);
      } catch (err) {
        if (err instanceof OrcaWorkerArchiveKeptError) {
          scheduleThreadsSync('archive-refused', true, [thread.executorId]);
        }
        throw err;
      }
      if (nextStatus !== statusModeRef.current) {
        setThreads((prev) => {
          const filtered = prev.filter((item) => item.id !== targetId);
          threadsRef.current = filtered;
          return filtered;
        });
        setDeepLinkThread((prev) => (prev?.id === targetId ? null : prev));
      } else {
        patchThreadInUiState(targetId, (th) => ({ ...th, status: nextStatus }));
      }
      if (nextStatus === 'archived') {
        setBuddies((prev) => {
          const updated = prev.map((b) => {
            const touchesCanonical = b.canonicalThreadId === targetId;
            const touchesMember = b.memberThreadIds?.includes(targetId);
            if (!touchesCanonical && !touchesMember) return b;
            return {
              ...b,
              ...(touchesCanonical ? { canonicalThreadId: null, canonicalSessionId: null } : {}),
              ...(touchesMember && b.memberThreadIds
                ? { memberThreadIds: b.memberThreadIds.filter((id) => id !== targetId) }
                : {}),
            };
          });
          buddiesRef.current = updated;
          return updated;
        });
      }
      if (
        activeThreadIdRef.current === targetId &&
        !(nextStatus === 'archived' && openThreadAfterRemoval(targetId, orderBefore))
      ) {
        const buddyFallback =
          routeRef.current.kind === 'buddy' && activeBuddy
            ? listThreadsForBuddy(
                threadsRef.current.filter(
                  (item) => item.id !== targetId && item.status !== 'archived',
                ),
                activeBuddy,
              )[0] ?? null
            : null;
        leaveActiveThread(targetId, buddyFallback);
      }
      showToast(t(nextStatus === 'archived' ? 'threadMenu.toast.archived' : 'threadMenu.toast.restored'));
      scheduleThreadsSync('archive-toggle', true, [thread.executorId]);
      return true;
    },
    [
      activeBuddy,
      leaveActiveThread,
      openThreadAfterRemoval,
      patchThreadInUiState,
      scheduleThreadsSync,
      showToast,
      t,
      unarchiveAfterSend,
    ],
  );

  const scheduleIndexRef = useRef(scheduleIndex);
  scheduleIndexRef.current = scheduleIndex;

  const describeArchiveFailure = useCallback(
    (err: unknown) =>
      err instanceof OrcaWorkerArchiveKeptError
        ? t(ORCA_WORKER_ARCHIVE_REFUSAL_KEYS[err.refusal])
        : t('threadMenu.toast.archiveFailed'),
    [t],
  );

  const handleRequestArchiveToggle = useCallback(
    async (thread: UnifiedThread, preflightHint?: WorktreeRemovalPreflight | null) => {
      if (!thread.executorOnline) return;
      const nextStatus: 'active' | 'archived' =
        thread.status === 'archived' ? 'active' : 'archived';
      if (nextStatus === 'active') {
        try {
          await executeArchiveThread(thread, 'active');
        } catch {
          showToast(t('threadMenu.toast.archiveFailed'), 'error');
        }
        return;
      }
      if (thread.running) {
        showToast(t('threadMenu.archiveRunningBlocked'), 'error');
        return;
      }
      const scope = authScopeKeyRef.current;
      const activeLead = activeLeadWorkersRef.current;
      const readArchiveBindings = async () => {
        const roster = await readLeadRosterWorkerIds(thread, api.listOrcaWorkers);
        const workerIds = listArchiveWorkerThreadIds(
          thread,
          threadsRef.current,
          roster,
          activeLead.leadId === thread.id ? activeLead.workers.map((worker) => worker.id) : [],
        );
        const index = await readArchiveScheduleIndex(
          listArchiveScheduleExecutorIds(thread, workerIds, threadsRef.current),
          scheduleIndexRef.current,
          api.listSchedules,
        );
        return { workerIds, index, roster };
      };
      // Only reuse a cached 'dirty' hint; clean/unknown must be queried fresh (Desktop safety invariant).
      const [preflight, bindings] =
        await Promise.all([
          preflightHint && isDirtyWorktreePreflight(preflightHint)
            ? preflightHint
            : api.getWorktreeRemovalPreview(thread.id),
          readArchiveBindings(),
        ]);
      if (authScopeKeyRef.current !== scope) return;
      const boundSchedules = collectArchiveBoundSchedules(
        thread,
        bindings.workerIds,
        bindings.index,
        bindings.roster,
      );
      if (preflight !== 'clean' || boundSchedules.length > 0) {
        // The preview is async: never replace a dialog the user opened in the meantime.
        setThreadModal(
          (prev) =>
            prev ?? {
              kind: 'archive',
              threadId: thread.id,
              preflight,
              schedules: boundSchedules,
              thread,
            },
        );
        return;
      }
      try {
        await executeArchiveThread(thread, 'archived');
      } catch (err) {
        showToast(describeArchiveFailure(err), 'error');
      }
    },
    [describeArchiveFailure, executeArchiveThread, showToast, t],
  );

  const deleteSchedulesAfterArchive = useCallback(
    async (
      items: readonly ArchiveBoundSchedule[],
      scope: string,
      sessionGen: number,
      alreadyLeftAlone = 0,
    ) => {
      const stillAuthorized = () =>
        authScopeKeyRef.current === scope && authSessionGenRef.current === sessionGen;
      const { failed } = await deleteArchiveBoundSchedules(
        items,
        handleDeleteSchedule,
        (item) => checkArchiveBoundSchedule(item, api.getSchedule),
        stillAuthorized,
      );
      const notDeleted = failed.length + alreadyLeftAlone;
      if (notDeleted === 0 || !stillAuthorized()) return;
      showToast(
        tp(notDeleted, 'threadMenu.toast.scheduleDeleteFailedOne', 'threadMenu.toast.scheduleDeleteFailed'),
        'error',
      );
    },
    [handleDeleteSchedule, showToast, tp],
  );

  // Sidebar quick archive: one flow at a time, so a slow worktree preview can never retarget
  // a confirmation that is already open for another thread.
  const quickArchiveBusyRef = useRef(false);
  const threadModalOpenRef = useRef(false);
  threadModalOpenRef.current = threadModal !== null;
  const handleQuickArchiveToggle = useCallback(
    async (thread: UnifiedThread) => {
      if (quickArchiveBusyRef.current || threadModalOpenRef.current) return;
      if (pendingCreationsRef.current[thread.id]) return;
      quickArchiveBusyRef.current = true;
      try {
        await handleRequestArchiveToggle(thread);
      } finally {
        quickArchiveBusyRef.current = false;
      }
    },
    [handleRequestArchiveToggle],
  );

  const executeDeleteThread = useCallback(
    async (thread: UnifiedThread) => {
      const targetId = thread.id;
      const orderBefore = sidebarThreadOrderRef.current;
      const deleteTarget = thread.sideChatPromoted ? ('task' as const) : undefined;
      await api.deleteThread(targetId, deleteTarget ? { deleteTarget } : undefined);
      setThreads((prev) => {
        const filtered = prev.filter((item) => item.id !== targetId);
        threadsRef.current = filtered;
        return filtered;
      });
      setDeepLinkThread((prev) => (prev?.id === targetId ? null : prev));
      setBuddies((prev) => {
        const updated = prev.map((b) => {
          const touchesCanonical = b.canonicalThreadId === targetId;
          const touchesMember = b.memberThreadIds?.includes(targetId);
          if (!touchesCanonical && !touchesMember) return b;
          return {
            ...b,
            ...(touchesCanonical ? { canonicalThreadId: null, canonicalSessionId: null } : {}),
            ...(touchesMember && b.memberThreadIds
              ? { memberThreadIds: b.memberThreadIds.filter((id) => id !== targetId) }
              : {}),
          };
        });
        buddiesRef.current = updated;
        return updated;
      });
      if (activeThreadIdRef.current === targetId && !openThreadAfterRemoval(targetId, orderBefore)) {
        const buddyFallback =
          routeRef.current.kind === 'buddy' && activeBuddy
            ? listThreadsForBuddy(
                threadsRef.current.filter(
                  (item) => item.id !== targetId && item.status !== 'archived',
                ),
                activeBuddy,
              )[0] ?? null
            : null;
        leaveActiveThread(targetId, buddyFallback);
      }
      showToast(t('threadMenu.toast.deleted'));
      scheduleThreadsSync('delete-thread', true, [thread.executorId]);
    },
    [activeBuddy, leaveActiveThread, openThreadAfterRemoval, scheduleThreadsSync, showToast, t],
  );

  const handleRequestDeleteThread = useCallback(
    async (thread: UnifiedThread, preflightHint?: WorktreeRemovalPreflight | null) => {
      if (!thread.executorOnline) return;
      const preflight =
        preflightHint && isDirtyWorktreePreflight(preflightHint)
          ? preflightHint
          : await api.getWorktreeRemovalPreview(thread.id);
      setThreadModal({ kind: 'delete', threadId: thread.id, preflight });
    },
    [],
  );

  useEffect(() => {
    if (!bootstrapped || tabLeadership !== 'leader') return;
    if (
      auth?.authenticated &&
      notificationsEnabled &&
      notificationCapability === 'granted'
    ) {
      updateAppBadge(activeAttentionCount);
    } else {
      updateAppBadge(0);
    }
  }, [
    bootstrapped,
    tabLeadership,
    auth?.authenticated,
    notificationsEnabled,
    notificationCapability,
    activeAttentionCount,
  ]);

  if (!bootstrapped) {
    return <AppLoadingShell />;
  }

  if (!auth?.authenticated) {
    return (
      <LoginView
        region={auth?.region ?? 'global'}
        onRegionChange={async (next, opts) => {
          liveSyncedStatusesRef.current.clear();
          cleanSyncedStatusesRef.current.clear();
          schedulesLiveSyncedRef.current = false;
          schedulesActiveRunIdRef.current = null;
          schedulesInFlightRef.current = false;
          pendingScheduleSyncAllRef.current = false;
          pendingScheduleSyncDevicesRef.current.clear();
          if (scheduleSyncTimerRef.current !== null) {
            window.clearTimeout(scheduleSyncTimerRef.current);
            scheduleSyncTimerRef.current = null;
          }
          setSchedulesLoading(false);
          setSchedulesSyncedOnce(false);
          const state = await api.setRegion(next, opts);
          authRef.current = state.auth;
          setAuth(state.auth);
          setController(state.controller);
        }}
        onAuthenticated={() => void bootstrap()}
      />
    );
  }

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
  const installHintKind = resolveInstallHintKind(pwaEnv, hasInstallPrompt);
  const themeOptions: ReadonlyArray<{ mode: ThemeMode; label: string; icon: typeof Laptop }> = [
    { mode: 'system', label: t('account.theme.system'), icon: Laptop },
    { mode: 'light', label: t('account.theme.light'), icon: Sun },
    { mode: 'dark', label: t('account.theme.dark'), icon: Moon },
  ];
  const displayShortcuts = {
    toggleSidebar: formatShortcutForDisplay(shortcutBindings.toggleSidebar, isMac),
    searchThreads: formatShortcutForDisplay(shortcutBindings.searchThreads, isMac),
    newThread: formatShortcutForDisplay(shortcutBindings.newThread, isMac),
    goBuddy: formatShortcutForDisplay(shortcutBindings.goBuddy, isMac),
    goThreads: formatShortcutForDisplay(shortcutBindings.goThreads, isMac),
    goAutomations: formatShortcutForDisplay(shortcutBindings.goAutomations, isMac),
    goProjects: formatShortcutForDisplay(shortcutBindings.goProjects, isMac),
    goStatus: formatShortcutForDisplay(shortcutBindings.goStatus, isMac),
    openPreferences: formatShortcutForDisplay(shortcutBindings.openPreferences, isMac),
    openShortcuts: formatShortcutForDisplay(shortcutBindings.openShortcuts, isMac),
    closeTab: formatShortcutForDisplay(shortcutBindings.closeTab, isMac),
    cycleTheme: formatShortcutForDisplay(shortcutBindings.cycleTheme, isMac),
    sendMessage: formatShortcutForDisplay(shortcutBindings.sendMessage, isMac),
  };
  const threadsRailTitle = t('nav.threadsWithShortcut', { shortcut: displayShortcuts.goThreads });
  const automationsRailTitle = t('nav.automationsWithShortcut', { shortcut: displayShortcuts.goAutomations });
  const projectsRailTitle = t('nav.projectsWithShortcut', { shortcut: displayShortcuts.goProjects });
  const statusMenuTitle = `${t('nav.statusWithShortcut', { shortcut: displayShortcuts.goStatus })} · ${
    activeSyncErrors > 0
      ? t('account.statusBadgeError', { count: activeSyncErrors })
      : t('account.statusBadgeOnline', { count: onlineRunnerCount })
  }`;
  const preferencesMenuTitle = t('nav.preferencesWithShortcut', {
    shortcut: displayShortcuts.openPreferences,
  });
  const routeTargetThreadId =
    effectiveBackgroundRoute.kind === 'threads' || effectiveBackgroundRoute.kind === 'buddy'
      ? effectiveBackgroundRoute.threadId ?? null
      : null;
  const isResolvingDeepLink =
    Boolean(routeTargetThreadId) &&
    !activeThread &&
    deepLinkUnavailableId !== routeTargetThreadId;

  const sidebarToggleControl =
    isMobile || !sidebarOpen ? (
      <SidebarToggleButton
        needsYouCount={totalNeedsYouCount}
        shortcutLabel={displayShortcuts.toggleSidebar}
        onClick={() => setSidebarOpen(true)}
      />
    ) : undefined;

  const renderNewsButton = (placement: 'rail' | 'drawer') => (
    <NewsButton
      key={placement === 'drawer' && !mobileDrawerOpen ? 'drawer-closed' : placement}
      announcements={allAnnouncements}
      seenSlugs={seenAnnouncementSlugs}
      placement={placement}
      onSeen={handleSeenAnnouncement}
      onOpen={handleOpenAnnouncement}
    />
  );

  const mobileChrome: MobileDrawerChromeProps = {
    title:
      workspaceNavSection === 'buddy' && activeBuddy
        ? activeBuddy.name
        : workspaceNavSection === 'automations'
          ? t('automations.title')
          : workspaceNavSection === 'projects'
            ? t('projects.title')
            : t('threads.title'),
    navSection,
    buddies,
    activeBuddyId: activeBuddy?.id ?? null,
    initials,
    accountTitle: auth.user?.displayName || t('account.menu'),
    accountOpen,
    accountTriggerRef: mobileAccountTriggerRef,
    connectionAlert,
    serverConnectionState,
    onlineRunnerCount: avatarOnlineRunnerCount,
    threadsNeedsYouCount,
    automationsAlertCount,
    automationsRunningCount,
    canCreateThread: onlineRunnerCount > 0,
    searchOpen,
    searchQuery,
    newsSlot: renderNewsButton('drawer'),
    onSelectBuddy: (buddy) => {
      setSearchQuery('');
      setSearchOpen(false);
      setAccountOpen(false);
      selectBuddy(buddy);
      const buddyThreads = listThreadsForBuddy(threads, buddy);
      if (buddyThreads.length <= 1) {
        setMobileDrawerOpen(false);
      }
    },
    onSelectBuddies: () => {
      setSearchQuery('');
      setSearchOpen(false);
      setAccountOpen(false);
      if (workspaceNavSection === 'buddy' && activeBuddy) return;
      const target = activeBuddy ?? pickDefaultBuddy(buddies, activeBuddyId);
      if (!target) return;
      selectBuddy(target);
    },
    onSelectThreads: () => {
      setAccountOpen(false);
      const currentNonBuddyId =
        activeThreadId && !threadById.get(activeThreadId)?.isBuddyThread
          ? activeThreadId
          : undefined;
      const rememberedTabId = currentNonBuddyId
        ? resolveActiveThreadTabId(getThreadTabsState(threadTabsRef.current, currentNonBuddyId))
        : THREAD_CHAT_TAB_ID;
      navigate({
        kind: 'threads',
        statusMode,
        threadId: currentNonBuddyId,
        ...(currentNonBuddyId && rememberedTabId !== THREAD_CHAT_TAB_ID
          ? { tabId: rememberedTabId }
          : {}),
      });
    },
    onSelectAutomations: () => {
      setSearchQuery('');
      setSearchOpen(false);
      setAccountOpen(false);
      navigate({ kind: 'automations' });
    },
    onSelectProjects: () => {
      setSearchQuery('');
      setSearchOpen(false);
      setAccountOpen(false);
      navigate({ kind: 'projects' });
    },
    onToggleAccount: () => setAccountOpen((v) => !v),
    onCloseDrawer: () => {
      setAccountOpen(false);
      setMobileDrawerOpen(false);
    },
    onToggleSearch: () => {
      if (
        workspaceNavSection !== 'threads' &&
        workspaceNavSection !== 'automations' &&
        workspaceNavSection !== 'projects'
      ) {
        navigate({ kind: 'threads', statusMode });
      }
      setSearchOpen((v) => {
        if (v) setSearchQuery('');
        return !v;
      });
    },
    onSearchChange: setSearchQuery,
    onCloseSearch: () => {
      setSearchQuery('');
      setSearchOpen(false);
    },
    onNewThread: () => {
      setSearchQuery('');
      setSearchOpen(false);
      setMobileDrawerOpen(false);
      setNewThreadExecutorId(null);
      setNewThreadWorkingDir(null);
      setNewThreadOpen(true);
    },
  };

  const sidebarBottomSlot =
    isMobile && versionUpdate.noticeVisible ? (
      <div className="nara-sidebar-notice-slot">
        <UpdateNoticeButton
          variant="bar"
          updating={versionUpdate.updating}
          shortcutLabel={reloadShortcutLabel}
          onTrigger={handleTriggerReload}
        />
      </div>
    ) : null;

  const sidebarContent =
    workspaceNavSection === 'buddy' && activeBuddy ? (
      <BuddySidebar
        buddy={activeBuddy}
        threads={activeBuddyThreads}
        selectedThreadId={activeThreadId}
        toggleSidebarShortcut={displayShortcuts.toggleSidebar}
        isMobile={isMobile}
        mobileChrome={isMobile ? mobileChrome : undefined}
        sidebarBottomSlot={sidebarBottomSlot}
        contextMenuThreadId={threadContextMenu?.threadId ?? null}
        renamingThreadId={renamingThreadId}
        onToggleSidebar={() => setSidebarOpen(false)}
        onSelectThread={(thread) => {
          void openThread(thread, 'buddy', { buddyId: activeBuddy.id });
          if (isMobile) setMobileDrawerOpen(false);
        }}
        onThreadContextMenu={(thread, position, isMain) => {
          setThreadContextMenu({ threadId: thread.id, position, isMainBuddyThread: isMain });
        }}
        onCommitRenameThread={(thread, nextTitle) => {
          void handleCommitRenameThread(thread, nextTitle);
        }}
        onCancelRenameThread={() => setRenamingThreadId(null)}
        onRenameError={(msg) => showToast(msg, 'error')}
      />
    ) : workspaceNavSection === 'projects' ? (
      <ProjectsSidebar
        projects={projectsPage.projects}
        selectedProjectId={selectedProjectId}
        loading={projectsPage.loading}
        canCreate={projectsPage.canCreate}
        shortcuts={{ toggleSidebar: displayShortcuts.toggleSidebar }}
        isMobile={isMobile}
        mobileChrome={isMobile ? mobileChrome : undefined}
        sidebarBottomSlot={sidebarBottomSlot}
        onToggleSidebar={() => setSidebarOpen(false)}
        onShowOverview={() => {
          navigate({ kind: 'projects' });
          if (isMobile) setMobileDrawerOpen(false);
        }}
        onSelectProject={(project) => {
          navigate({ kind: 'projects', projectId: project.id });
          if (isMobile) {
            setSearchQuery('');
            setSearchOpen(false);
            setMobileDrawerOpen(false);
          }
        }}
        onNewProject={() => setNewProjectOpen(true)}
      />
    ) : workspaceNavSection === 'automations' ? (
      <AutomationsSidebar
        schedules={schedules}
        selectedScheduleId={selectedAutomation?.id ?? requestedScheduleId}
        loading={schedulesLoading && !schedulesSyncedOnce}
        shortcuts={{ toggleSidebar: displayShortcuts.toggleSidebar }}
        isMobile={isMobile}
        mobileChrome={isMobile ? mobileChrome : undefined}
        sidebarBottomSlot={sidebarBottomSlot}
        onToggleSidebar={() => setSidebarOpen(false)}
        onSelectSchedule={(schedule) => {
          navigate({ kind: 'automations', scheduleId: schedule.id });
          if (isMobile) {
            setSearchQuery('');
            setSearchOpen(false);
            setMobileDrawerOpen(false);
          }
        }}
      />
    ) : (
      <ThreadSidebar
        threads={sidebarThreads}
        projectOrders={projectOrders}
        scheduleIndex={scheduleIndex}
        selectedThreadId={
          workspaceNavSection === 'threads' ? (orcaWorkerViewThread?.id ?? activeThreadId) : null
        }
        statusMode={statusMode}
        filter={filter}
        filters={filters}
        searchOpen={searchOpen}
        searchQuery={searchQuery}
        initialLoading={
          (syncDiag.lastThreadsSyncAt === null || loadingStatusSwitch) && syncDiag.inFlightThreads
        }
        canCreateThread={onlineRunnerCount > 0}
        onlineRunnerIds={onlineRunnerIds}
        hasMoreOlder={limitPerRunner < MAX_THREADS_PER_RUNNER && nonBuddyThreads.length >= 20}
        shortcuts={{
          toggleSidebar: displayShortcuts.toggleSidebar,
          searchThreads: displayShortcuts.searchThreads,
          newThread: displayShortcuts.newThread,
        }}
        isMobile={isMobile}
        mobileChrome={isMobile ? mobileChrome : undefined}
        sidebarBottomSlot={sidebarBottomSlot}
        contextMenuThreadId={threadContextMenu?.threadId ?? null}
        renamingThreadId={renamingThreadId}
        onArchiveToggleThread={(thread) => void handleQuickArchiveToggle(thread)}
        isThreadPendingCreation={(threadId) => Boolean(pendingCreationsById[threadId])}
        displayedThreadIdsRef={isMobile ? undefined : sidebarThreadOrderRef}
        rememberedTabId={(thread) => {
          const tabId = resolveActiveThreadTabId(getThreadTabsState(threadTabsByThread, thread.id));
          return tabId === THREAD_CHAT_TAB_ID ? undefined : tabId;
        }}
        onToggleSidebar={() => setSidebarOpen(false)}
        onToggleSearch={() =>
          setSearchOpen((v) => {
            if (v) setSearchQuery('');
            return !v;
          })
        }
        onCloseSearch={() => {
          setSearchQuery('');
          setSearchOpen(false);
        }}
        onSearchChange={setSearchQuery}
        onFilterChange={setFilter}
        onFiltersChange={handleFiltersChange}
        onStatusModeChange={(nextMode) => {
          setStatusMode(nextMode);
          navigate({ kind: 'threads', statusMode: nextMode });
        }}
        onShowOlder={() => showOlderThreads('show-older')}
        onPrefetchThread={(thread) => {
          void api.prefetchThreadMessages(thread.id);
        }}
        onSelectThread={(thread) => {
          void openThread(thread, 'threads');
          if (isMobile) {
            setSearchQuery('');
            setSearchOpen(false);
            setMobileDrawerOpen(false);
          }
        }}
        onSelectWorker={(lead, worker) => {
          openOrcaWorker(lead, worker.sessionId);
          if (isMobile) {
            setSearchQuery('');
            setSearchOpen(false);
            setMobileDrawerOpen(false);
          }
        }}
        onNewThread={() => {
          if (isMobile) setMobileDrawerOpen(false);
          setNewThreadExecutorId(null);
          setNewThreadWorkingDir(null);
          setNewThreadOpen(true);
        }}
        onNewThreadForProject={({ executorId, workingDir }) => {
          if (!onlineRunnerIds.has(executorId)) return;
          if (isMobile) {
            setSearchQuery('');
            setSearchOpen(false);
            setMobileDrawerOpen(false);
          }
          setNewThreadExecutorId(executorId);
          setNewThreadWorkingDir(workingDir);
          setNewThreadOpen(true);
        }}
        onThreadContextMenu={(thread, position) => {
          setThreadContextMenu({ threadId: thread.id, position });
        }}
        onStartRenameThread={(thread) => setRenamingThreadId(thread.id)}
        onCommitRenameThread={(thread, nextTitle) => {
          void handleCommitRenameThread(thread, nextTitle);
        }}
        onCancelRenameThread={() => setRenamingThreadId(null)}
        onRenameError={(msg) => showToast(msg, 'error')}
      />
    );

  const accountMenuElement = accountOpen ? (
    <div
      ref={accountMenuRef}
      tabIndex={-1}
      className={`nara-account-menu ${isMobile ? 'is-mobile' : ''}`}
      role="dialog"
      aria-label={t('account.menu')}
    >
      <div className="nara-account-head">
        <div className="nara-account-name">{auth.user?.displayName || t('account.defaultUser')}</div>
        <div className="nara-account-sub">
          {auth.user?.orgName ||
            auth.user?.email ||
            (auth.region === 'cn' ? t('login.regionCn') : t('login.regionGlobal'))}
        </div>
        <div className="nara-account-e2ee">
          <ShieldCheck
            size={12}
            style={{
              color:
                controller?.status === 'online' && controller?.primaryEncrypted
                  ? 'var(--nara-green)'
                  : 'var(--nara-fg-muted)',
            }}
          />
          <span>
            {controller?.status === 'online'
              ? controller.primaryEncrypted
                ? t('account.e2eeLabel')
                : t('account.relayLabel')
              : t('account.connecting')}
          </span>
        </div>
      </div>

      <div className="nara-account-divider" />

      {/* Appearance: icon-only 3-mode selector (no outer border; extensible for future color palettes) */}
      <div className="nara-account-section">
        <div
          className="nara-account-section-label"
          title={t('account.appearanceWithShortcut', { shortcut: displayShortcuts.cycleTheme })}
        >
          {t('account.appearance')}
        </div>
        <div className="nara-theme-segment" role="radiogroup" aria-label={t('account.appearance')}>
          {themeOptions.map(({ mode, label, icon: Icon }) => {
            const selected = theme === mode;
            return (
              <button
                key={mode}
                type="button"
                role="radio"
                aria-checked={selected}
                aria-label={label}
                className={`nara-theme-option ${selected ? 'active' : ''}`}
                onClick={() => handleThemeChange(mode)}
                title={`${label} (${displayShortcuts.cycleTheme})`}
              >
                <Icon size={15} />
              </button>
            );
          })}
        </div>
      </div>

      <div className="nara-account-divider" />

      {/* Unified Status + Settings Entries */}
      <div className="nara-account-list">
        <button
          type="button"
          className={`nara-account-item ${navSection === 'status' ? 'active' : ''}`}
          title={statusMenuTitle}
          onClick={() => {
            setAccountOpen(false);
            setNewThreadOpen(false);
            setNewThreadExecutorId(null);
            setNewThreadWorkingDir(null);
            if (isMobile) {
              setSearchQuery('');
              setSearchOpen(false);
              setMobileDrawerOpen(false);
            }
            navigate({ kind: 'status', tab: statusTab });
          }}
        >
          <Activity size={14} />
          <span className="nara-account-item-label">{t('nav.status')}</span>
          {activeSyncErrors > 0 ? (
            <span className="nara-account-item-badge err">{activeSyncErrors}</span>
          ) : (
            <span className={`nara-account-item-badge ${onlineRunnerCount > 0 ? 'ok' : ''}`}>
              {onlineRunnerCount}
            </span>
          )}
        </button>

        <button
          type="button"
          className={`nara-account-item ${navSection === 'usage' ? 'active' : ''}`}
          onClick={() => {
            setAccountOpen(false);
            setNewThreadOpen(false);
            setNewThreadExecutorId(null);
            setNewThreadWorkingDir(null);
            if (isMobile) setMobileDrawerOpen(false);
            navigate({ kind: 'usage' });
          }}
        >
          <Gauge size={14} />
          <span className="nara-account-item-label">{t('nav.usage')}</span>
        </button>

        <button
          type="button"
          className={`nara-account-item ${navSection === 'settings' ? 'active' : ''}`}
          title={preferencesMenuTitle}
          onClick={() => {
            setAccountOpen(false);
            setNewThreadOpen(false);
            setNewThreadExecutorId(null);
            setNewThreadWorkingDir(null);
            if (isMobile) setMobileDrawerOpen(false);
            navigate({ kind: 'settings', section: 'general' });
          }}
        >
          <Settings size={14} />
          <span className="nara-account-item-label">{t('account.preferences')}</span>
        </button>
      </div>

      <div className="nara-account-divider" />

      <div className="nara-account-list">
        <button
          type="button"
          className="nara-account-item danger"
          disabled={signingOut}
          onClick={async () => {
            if (signingOut) return;
            setSigningOut(true);
            const originSignOutScope = authScopeKeyRef.current || null;
            const originAuthSessionGen = authSessionGenRef.current;
            signingOutScopeRef.current = originSignOutScope;
            try {
              await api.logout();
            } catch (err) {
              const code =
                err && typeof err === 'object' ? (err as { code?: unknown }).code : undefined;
              if (code === 'ACCOUNT_SCOPE_CHANGED') {
                setAccountOpen(false);
                if (isMobile) setMobileDrawerOpen(false);
                return;
              }
              diagnosticsReporter.record({
                level: 'warn',
                category: 'runtime-error',
                code: typeof code === 'string' ? code : 'LOGOUT_FAILED',
                message: err instanceof Error ? err.message : String(err),
              });
              showToast(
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
            if (isMobile) setMobileDrawerOpen(false);
            if (
              authScopeKeyRef.current &&
              (authSessionGenRef.current !== originAuthSessionGen ||
                authScopeKeyRef.current !== originSignOutScope)
            ) {
              return;
            }
            liveSyncedStatusesRef.current.clear();
            cleanSyncedStatusesRef.current.clear();
            schedulesLiveSyncedRef.current = false;
            setSchedulesSyncedOnce(false);
            subscribedThreadIdRef.current = null;
            pendingSubscribeThreadIdRef.current = null;
            diagnosticsReporter.clearPendingQueue();
            clearAllInteractionDrafts();
            lastControllerIssueSigRef.current = null;
            setLogs([]);
            setSyncDiag(INITIAL_SYNC_DIAGNOSTICS);
            await bootstrap();
          }}
        >
          {signingOut ? (
            <Loader2 size={14} className="nara-spin" aria-hidden="true" />
          ) : (
            <LogOut size={14} />
          )}
          <span className="nara-account-item-label">{t('account.signOut')}</span>
        </button>
      </div>
    </div>
  ) : null;

  const shellStyle = !isMobile
    ? ({ '--sidebar-width': `${sidebarWidth}px` } as CSSProperties)
    : undefined;

  return (
    <NaraLinkNavigationProvider onNavigate={handleNavigateInternalLink}>
    <ArchivedThreadLookupContext.Provider value={isKnownArchivedThread}>
    <KnownThreadLookupContext.Provider value={lookupKnownThread}>
    <ExecutorPresenceContext.Provider value={resolvePresence}>
    <ProviderUsageScopeContext.Provider value={providerUsageScope}>
    <div
      className={`nara-shell ${isMobile ? 'is-mobile' : 'is-desktop'} ${resizingSidebar ? 'is-resizing' : ''}`}
      style={shellStyle}
      onTouchStart={handleShellTouchStart}
      onTouchEnd={handleShellTouchEnd}
    >
      {/* Left Icon Rail (Desktop >= 768px only; hidden on mobile in favor of floating drawer chrome) */}
      {!isMobile && (
        <nav className="nara-rail" aria-label={t('nav.primary')} inert={isOverlayOpen}>
          <div className="nara-rail-group">
            {buddies.map((buddy, idx) => {
              const isSelected = workspaceNavSection === 'buddy' && activeBuddy?.id === buddy.id;
              const shortcutSuffix =
                (activeBuddy ? activeBuddy.id === buddy.id : idx === 0)
                  ? ` (${displayShortcuts.goBuddy})`
                  : '';
              return (
                <button
                  key={buddy.id}
                  type="button"
                  className={`nara-rail-buddy-btn ${isSelected ? 'active' : ''}`}
                  onClick={() => selectBuddy(buddy)}
                  title={`${resolveBuddyPresence(resolvePresence, buddy) === 'offline' ? t('buddy.offlineLabel', { name: buddy.name }) : buddy.name}${shortcutSuffix}`}
                  aria-label={t('buddy.ariaLabel', { name: buddy.name })}
                >
                  <BuddyAvatar buddy={buddy} size={32} />
                  {buddy.needsYou ? (
                    <span className="nara-rail-buddy-dot needs" />
                  ) : buddy.running ? (
                    <span className="nara-rail-buddy-dot running" />
                  ) : null}
                </button>
              );
            })}

            {buddies.length > 0 && <div className="nara-rail-divider" aria-hidden="true" />}

            <button
              type="button"
              className={`nara-rail-btn ${workspaceNavSection === 'threads' ? 'active' : ''}`}
              onClick={() => {
                const currentNonBuddyId =
                  activeThreadId && !threadById.get(activeThreadId)?.isBuddyThread
                    ? activeThreadId
                    : undefined;
                const rememberedTabId = currentNonBuddyId
                  ? resolveActiveThreadTabId(getThreadTabsState(threadTabsRef.current, currentNonBuddyId))
                  : THREAD_CHAT_TAB_ID;
                navigate({
                  kind: 'threads',
                  statusMode,
                  threadId: currentNonBuddyId,
                  ...(currentNonBuddyId && rememberedTabId !== THREAD_CHAT_TAB_ID
                    ? { tabId: rememberedTabId }
                    : {}),
                });
              }}
              title={threadsRailTitle}
              aria-label={threadsRailTitle}
            >
              <MessageSquare size={18} />
            </button>

            <button
              type="button"
              className={`nara-rail-btn nara-rail-auto-btn ${workspaceNavSection === 'automations' ? 'active' : ''}`}
              onClick={() => navigate({ kind: 'automations' })}
              title={automationsRailTitle}
              aria-label={automationsRailTitle}
            >
              <Clock size={18} />
              {automationsAlertCount > 0 ? (
                <span className="nara-rail-indicator-dot failed" />
              ) : automationsRunningCount > 0 ? (
                <span className="nara-rail-indicator-dot running" />
              ) : null}
            </button>

            <button
              type="button"
              className={`nara-rail-btn ${workspaceNavSection === 'projects' ? 'active' : ''}`}
              onClick={() => navigate({ kind: 'projects' })}
              title={projectsRailTitle}
              aria-label={projectsRailTitle}
            >
              <Folders size={18} />
            </button>

            <button
              type="button"
              className="nara-rail-btn"
              disabled={onlineRunnerCount === 0}
              onClick={() => {
                setNewThreadExecutorId(null);
                setNewThreadWorkingDir(null);
                setNewThreadOpen(true);
              }}
              title={
                onlineRunnerCount === 0
                  ? t('threads.noOnlineDevices')
                  : t('threads.newThread', { shortcut: displayShortcuts.newThread })
              }
              aria-label={t('newThread.title')}
            >
              <SquarePen size={17} />
            </button>
          </div>

          <div className="nara-rail-group">
            {versionUpdate.noticeVisible && (
              <UpdateNoticeButton
                variant="rail"
                updating={versionUpdate.updating}
                shortcutLabel={reloadShortcutLabel}
                onTrigger={handleTriggerReload}
              />
            )}
            {renderNewsButton('rail')}
            <AccountAvatarButton
              buttonRef={accountTriggerRef}
              initials={initials}
              displayName={auth.user?.displayName || t('account.menu')}
              accountOpen={accountOpen}
              connectionState={serverConnectionState}
              onlineRunnerCount={avatarOnlineRunnerCount}
              partialSyncWarning={connectionAlert === 'warn'}
              onClick={() => setAccountOpen((v) => !v)}
            />
          </div>
        </nav>
      )}

      {/* Amp-style Account, Appearance & System Popover (Desktop; mobile version renders inside drawer dialog) */}
      {!isMobile && accountMenuElement}

      {/* Left Sidebar: Desktop resizable column OR Mobile Amp-style floating slide-over drawer */}
      {isMobile ? (
        <>
          <div
            className={`nara-mobile-scrim ${mobileDrawerOpen ? 'is-open' : ''}`}
            aria-hidden="true"
            onClick={() => {
              setAccountOpen(false);
              setMobileDrawerOpen(false);
            }}
          />
          <div
            ref={mobileDrawerRef}
            tabIndex={-1}
            className={`nara-mobile-drawer ${mobileDrawerOpen ? 'is-open' : ''}`}
            role="dialog"
            aria-modal={mobileDrawerOpen}
            aria-hidden={!mobileDrawerOpen}
            aria-label={t('nav.primary')}
            inert={!mobileDrawerOpen}
          >
            {sidebarContent}
            {accountMenuElement}
          </div>
        </>
      ) : (
        desktopSidebarOpen && (
          <div className="nara-desktop-sidebar-shell" inert={isOverlayOpen}>
            {sidebarContent}
            <div
              className={`nara-sidebar-resizer ${resizingSidebar ? 'is-active' : ''}`}
              role="separator"
              tabIndex={0}
              aria-orientation="vertical"
              aria-valuenow={sidebarWidth}
              aria-valuemin={SIDEBAR_MIN_WIDTH}
              aria-valuemax={SIDEBAR_MAX_WIDTH}
              aria-label={t('sidebar.resize')}
              title={t('sidebar.resize')}
              onPointerDown={startSidebarResize}
              onDoubleClick={resetSidebarWidth}
              onKeyDown={handleSidebarResizerKeyDown}
            />
          </div>
        )
      )}

      {/* Main Inset Surface (Desktop: rounded card; Mobile: full-bleed) */}
      <div className="nara-main-wrap" inert={(isMobile && mobileDrawerOpen) || isOverlayOpen}>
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
                {rejoiningDevice && <Loader2 size={12} className="nara-spin" aria-hidden="true" />}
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
              selectedDevice={projectsPage.deviceState(projectDeviceId(selectedProjectId ?? '') ?? '')}
              loading={projectsPage.loading}
              canCreate={projectsPage.canCreate}
              isMobile={isMobile}
              leadingControl={sidebarToggleControl}
              onShowOverview={() => navigate({ kind: 'projects' })}
              onSelectProject={(project) => navigate({ kind: 'projects', projectId: project.id })}
              onNewProject={() => setNewProjectOpen(true)}
              onOpenThread={(threadId) =>
                navigate({ kind: 'threads', statusMode: 'active', threadId })
              }
              onNewThread={(project) => {
                if (!onlineRunnerIds.has(project.deviceId)) return;
                setNewThreadExecutorId(project.deviceId);
                setNewThreadWorkingDir(project.dir);
                setNewThreadOpen(true);
              }}
              onChanged={projectsPage.reload}
            />
          ) : workspaceNavSection === 'automations' ? (
            <AutomationDetailView
              schedule={selectedAutomation}
              scheduleNotFound={selectedAutomationNotFound}
              loading={schedulesLoading && !schedulesSyncedOnce}
              allowMarkRead={Boolean(requestedScheduleId) && !isOverlayOpen}
              isMobile={isMobile}
              leadingControl={sidebarToggleControl}
              onTogglePause={handleToggleSchedulePause}
              onRunNow={handleRunScheduleNow}
              onDelete={handleDeleteSchedule}
              onMarkRead={handleMarkScheduleRunsRead}
              onScheduleHydrated={handleScheduleHydrated}
              onLatestRunLoaded={handleLatestRunLoaded}
              onOpenThread={handleOpenThreadById}
              onBackToList={() => navigate({ kind: 'automations' })}
            />
          ) : isResolvingDeepLink ? (
            <div className="nara-home-shell">
              {sidebarToggleControl && <div className="nara-home-topbar">{sidebarToggleControl}</div>}
              <div className="nara-home">
                <div className="nara-empty-muted">{t('route.loadingTarget')}</div>
              </div>
            </div>
          ) : deepLinkUnavailableId && deepLinkUnavailableId === routeTargetThreadId && !activeThread ? (
            <div className="nara-home-shell">
              {sidebarToggleControl && <div className="nara-home-topbar">{sidebarToggleControl}</div>}
              <div className="nara-home">
                <div className="nara-route-fallback">
                  <AlertCircle size={18} style={{ color: 'var(--nara-amber)' }} />
                  <div className="nara-route-fallback-title">{t('route.threadUnavailableTitle')}</div>
                  <div className="nara-route-fallback-desc">{t('route.threadUnavailableDesc')}</div>
                  <button
                    type="button"
                    className="nara-btn-secondary"
                    style={{ height: 32, padding: '0 12px', fontSize: 12.5, marginTop: 4 }}
                    onClick={() => {
                      setDeepLinkUnavailableId(null);
                      navigate({ kind: 'threads', statusMode: 'active' });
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
                style={orcaWorkerViewOpen ? { display: 'none' } : undefined}
              >
                <ThreadView
                  accountScope={threadDraftScope}
                  urlAnchorContext={primaryThreadUrlAnchorContext}
                  featureTabs={activeThreadTabsState.tabs}
                  activeTabId={activeThreadTabId}
                  activeThread={activeThread}
                  messages={visibleHistory.messages}
                  streaming={streaming}
                  pendingInteractions={pendingInteractions}
                  pendingInteractionsKnown={pendingInteractionsKnown}
                  inputProjection={inputProjection}
                  modelSwitchIntent={modelSwitchIntent}
                  pendingCreation={pendingCreationsById[activeThread.id] ?? null}
                  inTurn={inTurn}
                  modelRetry={liveModelRetry?.threadId === activeThread.id ? liveModelRetry.progress : null}
                  liveGeneration={liveGeneration?.threadId === activeThread.id ? liveGeneration.generation : null}
                  awaitingTurnStart={awaitingTurnStart}
                  loadingMessages={loadingMessages}
                  hasMoreOlder={hasMoreOlderMessages && !visibleHistory.reachedBoundary}
                  loadingOlder={loadingOlderMessages}
                  canLoadOlderRemote={
                    controller?.status === 'online' && activeThread.executorOnline
                  }
                  onLoadOlder={handleLoadOlderMessages}
                  onLoadWorkDetails={handleLoadWorkDetails}
                  workDetailsInvalidationRev={workDetailsInvalidationRev}
                  onTrimToRecentWindow={handleTrimToRecentWindow}
                  onRegisterScrollAnchorCapture={registerScrollAnchorCapture}
                  isMobile={isMobile}
                  covered={isOverlayOpen || orcaWorkerViewOpen}
                  panelCovered={
                    isOverlayOpen ||
                    orcaWorkerViewOpen ||
                    (isMobile && mobileDrawerOpen) ||
                    newThreadOpen ||
                    newProjectOpen ||
                    accountOpen ||
                    activeAnnouncement !== null ||
                    (threadModal !== null && findThreadById(threadModal.threadId) !== null) ||
                    runningMovePrompt !== null ||
                    orcaModalMode !== null ||
                    orcaEndCollabLeadId !== null
                  }
                  chatHidden={
                    chatCovered ||
                    orcaWorkerViewOpen ||
                    threadModal !== null ||
                    runningMovePrompt !== null ||
                    orcaModalMode !== null ||
                    orcaEndCollabLeadId !== null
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
                  agentNetPromptDismissed={dismissedAgentNetDevices.has(activeThread.executorId)}
                  onDismissAgentNetPrompt={handleDismissAgentNetPrompt}
                  onOpenDeviceStatus={(tab) => navigate({ kind: 'status', tab })}
              shortcuts={{
                newThread: displayShortcuts.newThread,
                sendMessage: displayShortcuts.sendMessage,
                closeTab: displayShortcuts.closeTab,
              }}
              shortcutBindings={shortcutBindings}
              sendMode={sendMode}
              defaultPermissionMode={defaultPermissionMode}
              onSetPermissionMode={async (targetId: string, nextMode: SharedPermissionMode) => {
                const startPermRev =
                  sessionModelFieldRevRef.current.get(targetId)?.get('permissionMode') ?? 0;
                const res = await api.setThreadPermissionMode(targetId, nextMode);
                const hostAlreadyPatched =
                  res.hostPatchedDuringSwitch === true ||
                  (sessionModelFieldRevRef.current.get(targetId)?.get('permissionMode') ?? 0) !==
                    startPermRev;
                if (!hostAlreadyPatched) {
                  applySessionModelFieldsToThread(
                    targetId,
                    { permissionMode: nextMode },
                    { authoritative: true },
                  );
                }
              }}
              onSelectTab={handleSelectThreadTab}
              onCloseTab={handleCloseFeatureTab}
              onOpenFeatureTab={handleOpenFeatureTab}
              onEditPendingCreation={
                pendingCreationsById[activeThread.id]
                  ? () => handleEditPendingCreation(activeThread.id)
                  : undefined
              }
              onRetryPendingCreation={
                pendingCreationsById[activeThread.id]
                  ? () => void runPendingThreadCreation(activeThread.id)
                  : undefined
              }
              onDismissPendingCreation={
                pendingCreationsById[activeThread.id]
                  ? () => handleDismissPendingCreation(activeThread.id)
                  : undefined
              }
              onNewThread={
                onlineRunnerCount > 0
                  ? () => {
                      setNewThreadExecutorId(null);
                      setNewThreadWorkingDir(null);
                      setNewThreadOpen(true);
                    }
                  : undefined
              }
              onSwitchModel={async (targetId: string, payload: SwitchThreadModelPayload) => {
                const currentSnapshot =
                  (activeThreadRef.current?.id === targetId ? activeThreadRef.current : null) ??
                  threadsRef.current.find((item) => item.id === targetId) ??
                  (deepLinkThreadRef.current?.id === targetId ? deepLinkThreadRef.current : null) ??
                  (activeThread.id === targetId ? activeThread : undefined);
                const startPatchRev = sessionModelPatchRevRef.current.get(targetId) ?? 0;
                const isActiveAtStart = activeThreadIdRef.current === targetId;
                const startIntentRev = isActiveAtStart
                  ? ++modelIntentRevisionRef.current
                  : modelIntentRevisionRef.current;
                const pendingIntent =
                  modelSwitchIntentsByThreadRef.current.get(targetId) ??
                  (isActiveAtStart ? modelSwitchIntentRef.current : null);
                const res = await api.switchThreadModel(targetId, payload, {
                  current: currentSnapshot,
                  pendingIntent,
                });
                if (res.superseded) {
                  return res;
                }
                modelSwitchIntentsByThreadRef.current.set(targetId, res.intent);
                if (
                  activeThreadIdRef.current === targetId &&
                  (!isActiveAtStart || modelIntentRevisionRef.current === startIntentRev)
                ) {
                  modelSwitchIntentRef.current = res.intent;
                  setModelSwitchIntent(res.intent);
                }
                const hostAlreadyPatched =
                  res.hostPatchedDuringSwitch === true ||
                  (sessionModelPatchRevRef.current.get(targetId) ?? 0) !== startPatchRev;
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
                                payload.targetAgentKind === 'claude-code'
                                  ? 'cc'
                                  : payload.targetAgentKind,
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
              }}
              onSend={async (text, mode, attachments, opts) => {
                const targetId = activeThread.id;
                const wasInTurn = inTurnRef.current;
                const revBeforeSend = liveStreamRevisionRef.current;
                const threadAtSend = activeThread;
                const archiveRevisionAtSend = unarchiveAfterSend.revisionOf(targetId);
                const scopeAtSend = authScopeKeyRef.current;
                const sessionGenAtSend = authSessionGenRef.current;
                const sameSession = () =>
                  authScopeKeyRef.current === scopeAtSend &&
                  authSessionGenRef.current === sessionGenAtSend;
                const res = await api.sendMessage(targetId, text, mode, attachments, opts);
                if (
                  sameSession() &&
                  threadAtSend.status === 'archived' &&
                  statusModeRef.current === 'archived' &&
                  activeThreadIdRef.current === targetId &&
                  deepLinkThreadRef.current?.id !== targetId
                ) {
                  const pinned = findLatestThread(targetId) ?? threadAtSend;
                  deepLinkThreadRef.current = pinned;
                  setDeepLinkThread(pinned);
                }
                void unarchiveAfterSend.afterSendAccepted(
                  threadAtSend,
                  archiveRevisionAtSend,
                  sameSession,
                );
                const liveEventArrivedDuringSend = liveStreamRevisionRef.current !== revBeforeSend;
                liveStreamRevisionRef.current += 1;
                const accepted = res.inputProjection
                  ? applyInputProjection(targetId, res.inputProjection)
                  : activeThreadIdRef.current === targetId;
                if (accepted) {
                  const rejectedOrPaused = Boolean(
                    res.inputProjection && (isQueueEffectivelyPaused(res.inputProjection) || res.inputProjection.error),
                  );
                  if (rejectedOrPaused) {
                    clearAwaitingTurnStart();
                  } else {
                    notificationTrackerRef.current.markRunning(targetId);
                    if (!wasInTurn && !inTurnRef.current && !liveEventArrivedDuringSend) {
                      armAwaitingTurnStart(targetId);
                    }
                  }
                }
                setTimeout(() => void loadMessagesForThread(targetId, 'post-send', { silent: true }), 600);
              }}
              onAbort={async () => {
                const targetId = activeThread.id;
                const pendingBefore = pendingCreationsRef.current[targetId];
                try {
                  const res = await api.abortThread(targetId);
                  const accepted = res.inputProjection
                    ? applyInputProjection(targetId, res.inputProjection)
                    : activeThreadIdRef.current === targetId;
                  if (accepted) {
                    clearAwaitingTurnStart();
                    const stillRunning = Boolean(res.inputProjection?.turnInProgress);
                    setInTurn(stillRunning);
                    if (!stillRunning) {
                      markInputProjectionTurnIdle(targetId);
                    }
                  }
                } catch (err) {
                  // Only swallow startup NOT_FOUND before Desktop creates the session (in which
                  // case `threadStopGeneration` was already incremented synchronously to cancel
                  // `maker:input:enqueue` before dispatch). Surface all other Stop failures.
                  const errCode =
                    err && typeof err === 'object' ? (err as { code?: unknown }).code : undefined;
                  const errMsg = err instanceof Error ? err.message : String(err);
                  const isNotFound =
                    errCode === 'NOT_FOUND' ||
                    /\bnot[\s_-]?found\b|session.*not\s+exist/i.test(errMsg);
                  const pendingNow = pendingCreationsRef.current[targetId] ?? pendingBefore;
                  if (
                    isNotFound &&
                    pendingNow &&
                    pendingNow.status === 'creating' &&
                    !pendingNow.sessionCreated
                  ) {
                    if (activeThreadIdRef.current === targetId) {
                      clearAwaitingTurnStart();
                      setInTurn(false);
                      markInputProjectionTurnIdle(targetId);
                    }
                    return;
                  }
                  throw err;
                }
              }}
              onResumeQueue={async () => {
                const targetId = activeThread.id;
                const revBefore = liveStreamRevisionRef.current;
                const proj = await api.resumeThreadQueue(targetId);
                const liveEventArrived = liveStreamRevisionRef.current !== revBefore;
                const accepted = proj ? applyInputProjection(targetId, proj) : false;
                if (accepted && proj && !isQueueEffectivelyPaused(proj) && !proj.error && !inTurnRef.current && !liveEventArrived) {
                  armAwaitingTurnStart(targetId);
                }
                setTimeout(() => void loadMessagesForThread(targetId, 'queue-resume', { silent: true }), 600);
              }}
              onRetryInputError={async (confirmedRecoveryClientId) => {
                const targetId = activeThread.id;
                const revBefore = liveStreamRevisionRef.current;
                const proj = await api.retryThreadInputError(targetId, confirmedRecoveryClientId);
                const liveEventArrived = liveStreamRevisionRef.current !== revBefore;
                const accepted = proj ? applyInputProjection(targetId, proj) : false;
                if (accepted && proj && !isQueueEffectivelyPaused(proj) && !proj.error && !inTurnRef.current && !liveEventArrived) {
                  armAwaitingTurnStart(targetId);
                }
                setTimeout(() => void loadMessagesForThread(targetId, 'input-retry', { silent: true }), 600);
              }}
              onClearInputError={async () => {
                const targetId = activeThread.id;
                const proj = await api.clearThreadInputError(targetId);
                applyInputProjection(targetId, proj);
              }}
              onCancelAutoContinue={async () => {
                const targetId = activeThread.id;
                const proj = await api.cancelThreadAutoContinue(targetId);
                applyInputProjection(targetId, proj);
              }}
              onRemoveQueuedInput={async (clientId) => {
                const targetId = activeThread.id;
                const proj = await api.removeQueuedInput(targetId, clientId);
                applyInputProjection(targetId, proj);
              }}
              onMoveQueuedInput={async (clientId, anchorId, direction) => {
                const targetId = activeThread.id;
                const proj = await api.moveQueuedInput(targetId, clientId, anchorId, direction);
                applyInputProjection(targetId, proj);
              }}
              onMutateUnsentInput={async (mutation) => {
                const targetId = activeThread.id;
                const threadAtSend = activeThread;
                const archiveRevisionAtSend = unarchiveAfterSend.revisionOf(targetId);
                const scopeAtSend = authScopeKeyRef.current;
                const sessionGenAtSend = authSessionGenRef.current;
                const sameSession = () =>
                  authScopeKeyRef.current === scopeAtSend &&
                  authSessionGenRef.current === sessionGenAtSend;
                const retryTracking =
                  mutation.action === 'retry'
                    ? unsentRetryTracker.begin(targetId, mutation, () => {
                        if (
                          sameSession() &&
                          threadAtSend.status === 'archived' &&
                          statusModeRef.current === 'archived' &&
                          activeThreadIdRef.current === targetId &&
                          deepLinkThreadRef.current?.id !== targetId
                        ) {
                          const pinned = findLatestThread(targetId) ?? threadAtSend;
                          deepLinkThreadRef.current = pinned;
                          setDeepLinkThread(pinned);
                        }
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
                applyInputProjection(targetId, proj);
                retryTracking?.settle(
                  proj,
                  activeThreadIdRef.current === targetId &&
                    messagesRef.current.some((m) => Boolean(m.id) && m.clientId === mutation.clientId),
                );
              }}
              onWithdrawQueuedInput={async (targetId, clientId, opts) => {
                const res = await api.withdrawQueuedInput(targetId, clientId, opts);
                if (res.inputProjection) {
                  applyInputProjection(targetId, res.inputProjection);
                }
                return res;
              }}
              onGetQueuedInputReceipt={async (targetId, clientId, opts) => {
                const res = await api.getQueuedInputReceipt(targetId, clientId, opts);
                if (res.inputProjection) {
                  applyInputProjection(targetId, res.inputProjection);
                }
                return res;
              }}
              onSetQueuedInputEditLock={async (targetId, clientId, locked) => {
                const proj = await api.setQueuedInputEditLock(targetId, clientId, locked);
                applyInputProjection(targetId, proj);
                return proj;
              }}
              onSteerQueuedInput={async (item) => {
                const targetId = activeThread.id;
                const res = await api.steerQueuedInput(targetId, item);
                if (res.inputProjection) {
                  applyInputProjection(targetId, res.inputProjection);
                }
                return res.steered;
              }}
              onArchiveToggle={async () => {
                await handleRequestArchiveToggle(activeThread);
              }}
              onResolveInteraction={async (requestId, decision) => {
                await api.resolveInteraction(activeThread.executorId, requestId, decision);
                const decisionKind =
                  decision && typeof decision === 'object' && !Array.isArray(decision)
                    ? (decision as { kind?: unknown }).kind
                    : undefined;
                if (decisionKind !== 'plugin_setup') {
                  setPendingInteractions((prev) =>
                    prev.filter((e) => (e.request?.requestId ?? e.requestId) !== requestId),
                  );
                }
                scheduleThreadsSync('interaction-resolved', true, [activeThread.executorId]);
              }}
              threadSchedules={activeThreadSchedules}
              onToggleSchedulePause={handleToggleSchedulePause}
              onRunScheduleNow={handleRunScheduleNow}
              onDeleteSchedule={handleDeleteSchedule}
              onOpenAutomation={handleOpenAutomation}
              onOpenAutomationById={handleOpenAutomationById}
              onOpenMessageSender={handleOpenMessageSender}
              resolveMessageSenderHome={resolveSenderHome}
              onScheduleHydrated={handleScheduleHydrated}
              buddyId={workspaceNavSection === 'buddy' ? (activeBuddy?.id ?? null) : null}
              forkingMessageClientId={forkingMessageClientId}
              onForkMessage={handleOpenForkMessageModal}
              onDeleteMessage={handleOpenDeleteMessageModal}
              onLoadMessageAroundClientId={handleLoadMessageAroundClientId}
              onToast={showToast}
            />
              </div>
              {orcaWorkerViewOpen && (
                <OrcaWorkerPane
                  accountScope={threadDraftScope}
                  leadThread={activeThread}
                  worker={orcaTeam.selectedWorker}
                  workerThread={orcaWorkerViewThread}
                  pending={orcaWorkerPending}
                  threadById={threadById}
                  runners={runners}
                  controllerOnline={controller?.status === 'online'}
                  legacyTransportConfirmed={legacyTransportConfirmed}
                  dismissedAgentNetDevices={dismissedAgentNetDevices}
                  onDismissAgentNetPrompt={handleDismissAgentNetPrompt}
                  isMobile={isMobile}
                  covered={chatCovered || orcaModalMode !== null || orcaEndCollabLeadId !== null}
                  sendMode={sendMode}
                  shortcuts={{
                    sendMessage: displayShortcuts.sendMessage,
                    closeTab: displayShortcuts.closeTab,
                  }}
                  shortcutBindings={shortcutBindings}
                  leadingControl={sidebarToggleControl}
                  onBackToLead={(hash) => void openThread(activeThread, 'threads', hash ? { hash } : undefined)}
                  onOpenMessageSender={handleOpenMessageSender}
                  onOpenEditWorker={(worker) =>
                    setOrcaModalMode({ kind: 'edit', leadThreadId: activeThread.id, worker })
                  }
                  onArchiveWorker={(targetLeadId, worker) =>
                    orcaTeam.archiveWorker(targetLeadId, worker.workerId)
                  }
                  onOpenDeviceStatus={(tab) => navigate({ kind: 'status', tab })}
                  onToast={showToast}
                />
              )}
            </div>
          ) : (
            <HomeView
              onlineRunnerCount={onlineRunnerCount}
              newThreadShortcut={displayShortcuts.newThread}
              leadingControl={sidebarToggleControl}
              onNewThread={() => {
                setNewThreadExecutorId(null);
                setNewThreadWorkingDir(null);
                setNewThreadOpen(true);
              }}
              onOpenRunners={() => navigate({ kind: 'status', tab: 'devices' })}
            />
          )}
        </main>
      </div>

      {orcaModalMode && activeThread && orcaModalMode.leadThreadId === activeThread.id && (
        <OrcaWorkerModal
          mode={orcaModalMode}
          leadThread={activeThread}
          existingWorkers={orcaTeam.workers}
          runners={runners}
          onClose={() => setOrcaModalMode(null)}
          onStartCollab={async (targetLeadId, opts) => {
            const res = await orcaTeam.enableTeam(targetLeadId, opts);
            const taskRequested = Boolean(opts.delegateTask?.trim());
            if (res.dispatchError || (taskRequested && res.dispatched === false)) {
              showToast(
                t('orca.toast.dispatchFailed', { reason: res.dispatchError || '' }).trim(),
                'error',
              );
            }
            scheduleThreadsSync('orca:enable', true);
          }}
          onCreateWorker={async (targetLeadId, opts) => {
            const res = await orcaTeam.createWorker(targetLeadId, opts);
            const taskRequested = Boolean(opts.initialTask?.trim());
            if (res.dispatchError || (taskRequested && res.dispatched === false)) {
              showToast(
                t('orca.toast.dispatchFailed', { reason: res.dispatchError || '' }).trim(),
                'error',
              );
            }
            scheduleThreadsSync('orca:worker-create', true);
          }}
          onUpdateWorker={async (targetLeadId, workerId, patch) => {
            await orcaTeam.updateWorker(targetLeadId, workerId, patch);
          }}
        />
      )}

      {orcaEndCollabLeadId && activeThread && orcaEndCollabLeadId === activeThread.id && (
        <OrcaEndCollabConfirm
          leadThreadId={orcaEndCollabLeadId}
          onClose={() => setOrcaEndCollabLeadId(null)}
          onDisableTeam={orcaTeam.disableTeam}
          onToast={showToast}
        />
      )}

      {/* Floating Amp-style Status Overlay Menu */}
      {route.kind === 'status' && (
        <StatusView
          tab={statusTab}
          onTabChange={(nextTab) => navigate({ kind: 'status', tab: nextTab })}
          onClose={closeOverlayPanel}
          runners={runners}
          controller={controller}
          credentialStorageMode={credentialStorageMode}
          logs={logs}
          diag={syncDiag}
          diagnosticsStatus={diagnosticsStatus}
          canRename={true}
          legacyTransportConfirmed={legacyTransportConfirmed}
          onOpenAgentNetSettings={handleOpenAgentNetSettingsFromStatus}
          rejoiningDevice={rejoiningDevice}
          rejoinDeviceError={rejoinDeviceError}
          onRejoinDevice={handleRejoinDevice}
          onRenameRunner={async (deviceId, name) => {
            const applyRenamedToUi = (targetId: string, nextName: string) => {
              setRunners((prev) =>
                prev.map((r) => (r.deviceId === targetId ? { ...r, name: nextName } : r)),
              );
              setThreads((prev) =>
                prev.map((th) =>
                  th.executorId === targetId ? { ...th, executorName: nextName } : th,
                ),
              );
              setSchedules((prev) =>
                prev.map((s) =>
                  s.executorId === targetId ? { ...s, executorName: nextName } : s,
                ),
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
          }}
          deleteScope={
            auth?.authenticated && auth.user?.id ? { region: auth.region, userId: auth.user.id } : null
          }
          onDeleteRunner={async (deviceId, scope) => {
            const result = await api.deleteRunner(deviceId, scope);
            if (!result.deleted) {
              throw Object.assign(new Error('Device was not deleted'), { code: 'NOT_DELETED' });
            }
            showToast(t('status.devices.deleted'));
            handleRefreshRunners();
          }}
          onForceSync={() => {
            const work = () => runThreadsSyncNow('debug:manual', undefined, undefined, true);
            void (syncSchedulerRef.current ? syncSchedulerRef.current.trackExternal(work) : work());
          }}
          onClearSyncDiag={() => setSyncDiag(INITIAL_SYNC_DIAGNOSTICS)}
          onSendDiagnosticsNow={async () => {
            if (!controller) return;
            await diagnosticsReporter.sendSnapshot({
              controller,
              syncDiag,
              onlineRunners: runners.filter((r) => r.online).length,
              totalRunners: runners.length,
            });
          }}
        />
      )}

      {route.kind === 'usage' && (
        <OverlayPanelModal
          title={t('nav.usage')}
          titleIcon={<Gauge size={16} />}
          navAriaLabel={t('nav.usage')}
          items={[]}
          activeId=""
          activeTitle={t('nav.usage')}
          closeLabel={t('overlay.close')}
          testId="nara-usage-modal"
          onSelect={() => {}}
          onClose={closeOverlayPanel}
        >
          <UsageSettings runners={runners} auth={auth} />
        </OverlayPanelModal>
      )}

      {/* Floating Amp-style Settings Overlay Menu */}
      {route.kind === 'settings' && (
        <SettingsView
          section={settingsSection}
          runners={runners}
          onManageDevice={api.manageDevice}
          theme={theme}
          palette={palette}
          textSize={textSize}
          colorBlind={colorBlind}
          bindings={shortcutBindings}
          overrides={shortcutOverrides}
          allowPwaAliases={allowPwaShortcutAliases}
          sendMode={sendMode}
          defaultPermissionMode={defaultPermissionMode}
          notificationsEnabled={notificationsEnabled}
          notificationCapability={notificationCapability}
          autoReloadOnUpdate={versionUpdate.autoReloadEnabled}
          diagnosticsEnabled={diagnosticsStatus.enabled}
          installHintKind={installHintKind}
          onChangeSendMode={handleChangeSendMode}
          onChangeDefaultPermissionMode={handleChangeDefaultPermissionMode}
          onThemeChange={handleThemeChange}
          onPaletteChange={handlePaletteChange}
          onTextSizeChange={handleTextSizeChange}
          onColorBlindChange={handleColorBlindChange}
          onToggleNotifications={handleToggleNotifications}
          onTestNotification={handleTestNotification}
          onToggleAutoReload={handleToggleAutoReload}
          onToggleDiagnostics={(next) => diagnosticsReporter.setEnabled(next)}
          onInstallApp={handleInstallApp}
          onSectionChange={(nextSection) => navigate({ kind: 'settings', section: nextSection })}
          onUpdateShortcut={handleUpdateShortcut}
          onResetShortcut={handleResetShortcut}
          onResetAllShortcuts={handleResetAllShortcuts}
          onRecordingChange={handleRecordingChange}
          onClose={closeOverlayPanel}
        />
      )}

      {newProjectOpen && (
        <NewProjectModal
          runners={runners}
          catalogs={projectsPage.catalogs}
          initialDeviceId={projectDeviceId(selectedProjectId ?? '')}
          onClose={() => setNewProjectOpen(false)}
          onCreated={(projectId, deviceId) => {
            setNewProjectOpen(false);
            projectsPage.reload(deviceId);
            navigate(projectId ? { kind: 'projects', projectId } : { kind: 'projects' });
          }}
        />
      )}

      {/* Floating Amp-style New Thread Modal */}
      {newThreadModalMounted && (
        <NewThreadModal
          open={newThreadOpen}
          accountScope={authScopeKey}
          runners={runners}
          threads={threads}
          preferredExecutorId={newThreadExecutorId}
          preferredWorkingDir={newThreadWorkingDir}
          restoreDraft={newThreadRestoreDraft}
          sendShortcut={displayShortcuts.sendMessage}
          sendMode={sendMode}
          defaultPermissionMode={defaultPermissionMode}
          onRefreshRunners={handleRefreshRunners}
          onDraftBusyChange={handleNewThreadDraftBusyChange}
          onConsumeRestoreDraft={() => setNewThreadRestoreDraft(null)}
          onClose={() => {
            setNewThreadOpen(false);
            setNewThreadExecutorId(null);
            setNewThreadWorkingDir(null);
            setNewThreadRestoreDraft(null);
          }}
          onCreated={(res) => void handleThreadCreated(res)}
          onSubmitDraft={handleSubmitNewThreadDraft}
        />
      )}

      {/* Lightweight In-App Release Announcement Reader Modal */}
      <AnnouncementModal
        announcement={activeAnnouncement}
        onClose={handleCloseAnnouncement}
      />

      {/* Amp-style Thread Right-Click Context Menu */}
      {threadContextMenu && (() => {
        const target = findThreadById(threadContextMenu.threadId);
        if (!target) return null;
        return (
          <ThreadContextMenu
            thread={target}
            authScopeKey={authScopeKey}
            position={threadContextMenu.position}
            isMainBuddyThread={threadContextMenu.isMainBuddyThread}
            onClose={() => setThreadContextMenu(null)}
            onMarkRead={
              canMarkThreadRead(target, runners, markReadUnsupportedKeys)
                ? (th) => void handleMarkThreadRead(th)
                : undefined
            }
            onTogglePin={(th) => void handleTogglePinThread(th)}
            onSnooze={(th, untilIso) => void handleSnoozeThread(th, untilIso)}
            onOpenCustomSnooze={(th) => setThreadModal({ kind: 'custom-snooze', threadId: th.id })}
            onStartRename={(th) => setRenamingThreadId(th.id)}
            onFork={(th) => setThreadModal({ kind: 'fork', threadId: th.id })}
            onTagsChanged={handleThreadTagsChanged}
            onOpenTagManager={(th) => setThreadModal({ kind: 'tags', threadId: th.id })}
            onCopyLink={(th) => void handleCopyThreadLink(th)}
            onOpenInNewTab={handleOpenThreadInNewTab}
            onOpenShareModal={(th, initialState) =>
              setThreadModal({ kind: 'share', threadId: th.id, initialState })
            }
            onCopyShareInvite={(th, sharedTaskId, title) =>
              void handleCopyShareInvite(th, sharedTaskId, title)
            }
            onRequestStopSharing={(th, initialState) =>
              setThreadModal({
                kind: 'share',
                threadId: th.id,
                initialState,
                initialConfirm: 'close',
              })
            }
            onMoveToProject={(th, workingDir, projectName) =>
              void handleMoveThreadToProject(th, workingDir, projectName)
            }
            onArchiveToggle={(th, hint) => void handleRequestArchiveToggle(th, hint)}
            onRequestDelete={(th, hint) => void handleRequestDeleteThread(th, hint)}
            onError={(msg) => showToast(msg, 'error')}
          />
        );
      })()}

      {/* Thread Action Modals (Delete / Dirty Archive / Custom Snooze / Tags / Share) */}
      {threadModal && (() => {
        const target =
          findThreadById(threadModal.threadId) ??
          (threadModal.kind === 'archive' ? threadModal.thread : null);
        if (!target) return null;
        if (threadModal.kind === 'delete') {
          return (
            <ThreadDeleteConfirmModal
              thread={target}
              preflight={threadModal.preflight}
              onClose={() => setThreadModal(null)}
              onConfirm={() => executeDeleteThread(target)}
            />
          );
        }
        if (threadModal.kind === 'archive') {
          const archiveModal = threadModal;
          const closeArchiveModal = () =>
            setThreadModal((prev) => (prev === archiveModal ? null : prev));
          return (
            <ThreadArchiveConfirmModal
              thread={target}
              preflight={threadModal.preflight}
              schedules={threadModal.schedules}
              onClose={closeArchiveModal}
              onConfirm={async (opts) => {
                const scope = authScopeKeyRef.current;
                const sessionGen = authSessionGenRef.current;
                const { kept: schedulesToDelete, dropped: schedulesLeftAlone } = opts?.deleteSchedules?.length
                  ? await keepCurrentWorkerSchedules(target, opts.deleteSchedules, api.listOrcaWorkers)
                  : { kept: [], dropped: [] };
                if (authScopeKeyRef.current !== scope || authSessionGenRef.current !== sessionGen) return;
                const archived = await executeArchiveThread(
                  target,
                  'archived',
                  opts?.discardWorktreeChanges ? { discardWorktreeChanges: true } : undefined,
                ).catch((err: unknown) => {
                  throw err instanceof OrcaWorkerArchiveKeptError
                    ? new Error(describeArchiveFailure(err))
                    : err;
                });
                if (archived && opts?.deleteSchedules?.length) {
                  await deleteSchedulesAfterArchive(
                    schedulesToDelete,
                    scope,
                    sessionGen,
                    schedulesLeftAlone.length,
                  );
                }
              }}
            />
          );
        }
        if (threadModal.kind === 'custom-snooze') {
          return (
            <ThreadCustomSnoozeModal
              thread={target}
              onClose={() => setThreadModal(null)}
              onConfirm={(untilIso) => handleSnoozeThread(target, untilIso, { rethrow: true })}
            />
          );
        }
        if (threadModal.kind === 'tags') {
          return (
            <ThreadTagManagerModal
              thread={target}
              onClose={() => setThreadModal(null)}
              onTagsUpdated={(nextTags, catalog) => handleThreadTagsChanged(target, nextTags, catalog)}
            />
          );
        }
        if (threadModal.kind === 'fork') {
          return (
            <ForkSessionConfirmModal
              onClose={() => setThreadModal(null)}
              onConfirm={() =>
                executeForkThread(target, threadModal.messageClientId, threadModal.draftText)
              }
            />
          );
        }
        if (threadModal.kind === 'delete-message') {
          return (
            <DeleteMessageConfirmModal
              onClose={() => setThreadModal(null)}
              onConfirm={() => executeDeleteMessage(target, threadModal.messageClientId)}
            />
          );
        }
        return (
          <ThreadShareModal
            thread={target}
            initialState={threadModal.initialState}
            initialConfirm={threadModal.initialConfirm}
            onClose={() => setThreadModal(null)}
            onToast={showToast}
          />
        );
      })()}

      {runningMovePrompt && (
        <RunningTaskMoveModal
          name={runningMovePrompt.name ?? t('threadMove.chat')}
          onChoose={handleRunningMoveChoice}
        />
      )}

      {taskMoveNotices.length > 0 && (
        <div className="nara-task-move-waits">
          {taskMoveNotices.map((entry) => (
            <div key={entry.threadId} className="nara-task-move-wait" role="status" aria-live="polite">
              <span className="nara-working-light" aria-hidden="true" />
              <span className="nara-task-move-wait-title">
                {formatThreadDisplayTitle(entry.title, t)}
              </span>
              <span className="nara-task-move-wait-text">
                {t('threadMove.waiting', { name: entry.name ?? t('threadMove.chat') })}
              </span>
              <button
                type="button"
                className="nara-task-move-wait-cancel"
                aria-label={t('threadMove.cancel')}
                title={t('threadMove.cancel')}
                onClick={() => entry.notice.cancel()}
              >
                <X size={13} />
              </button>
            </div>
          ))}
        </div>
      )}

      {/* Minimal Action Toast */}
      {toastNotice && (
        <div
          key={toastNotice.id}
          className={`nara-toast ${toastNotice.kind === 'error' ? 'error' : ''}`}
          role="status"
          aria-live="polite"
        >
          {toastNotice.message}
        </div>
      )}
    </div>
    </ProviderUsageScopeContext.Provider>
    </ExecutorPresenceContext.Provider>
    </KnownThreadLookupContext.Provider>
    </ArchivedThreadLookupContext.Provider>
    </NaraLinkNavigationProvider>
  );
}
